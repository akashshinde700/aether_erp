/**
 * Round 3 · A4 stockTransfers: the inter-warehouse stock transfer document (ST-YY-NNNNN).
 *
 *   GET  /stock-transfers              list (?status=DRAFT|POSTED|CANCELLED|ALL&warehouseId&fromWarehouseId
 *                                      &toWarehouseId&itemId&projectId&jobcardId&q&from&to&take)
 *   GET  /stock-transfers/:id          one transfer: lines with today's stock, ledger rows, allowed actions
 *   POST /stock-transfers              create a DRAFT {fromWarehouseId, toWarehouseId, date?, reason?,
 *                                      projectId?, jobcardId?, lines: [{itemId, qty, notes?}]}
 *   PUT  /stock-transfers/:id          replace a DRAFT (same body)
 *   POST /stock-transfers/:id/post     DRAFT → POSTED: per line TRANSFER_OUT (source) + TRANSFER_IN
 *                                      (destination) on the transfer date; no journal (stock value stays
 *                                      in Stock 1300 whichever store holds it)
 *   POST /stock-transfers/:id/cancel   {reason}: DRAFT → CANCELLED (no stock effect); POSTED → CANCELLED by
 *                                      reversal: TRANSFER_CANCEL_IN (source) + TRANSFER_CANCEL_OUT
 *                                      (destination) mirror movements, never a delete
 *
 * Rules (create, edit and post all re-check them against fresh masters)
 * - The source and destination differ and are both active warehouses.
 * - The shop floor (an effective WIP kind, e.g. WH-BAY) is fed by issue slips: a WIP end is 422.
 * - Stock leaves a QC-hold or rejection store only with the QC sign-off right (assertGrant
 *   QC_SIGNOFF, DB-fresh, 403 when such a draft is created, edited or posted; a draft that already
 *   moves stock out of such a store is edited only by a holder); a reason is required whenever
 *   either end is such a store (422). Moving stock into QC hold needs no grant; cancelling a posted
 *   move into QC hold takes the stock back out of it, so it needs the grant too.
 * - Finished goods waiting in QC hold for their production batch's QC decision
 *   (ProductionBatch.qtyQcPending) stay there: the QC disposition moves them (409).
 * - Lot- and serial-tracked items move from the lot screen (422), so LotMovement stays consistent;
 *   service items have no stock (422); an item appears on one line only.
 * - Stores registered under different GSTINs (own GSTIN, else the company's) are separate GST
 *   persons: moving goods between them is a supply, so a transfer is refused (422).
 * - A linked project must be executable (assertProjectExecutable); a linked work order must be
 *   open, and its project is the transfer's project.
 * - Dates: an IST calendar day, never in the future; posting and reversals run assertBooksOpen.
 * - Reservations (lib/reservations): a transfer between two nettable stores keeps the stock
 *   available to promise, so only reservations pinned to the source store can lose their stock; any
 *   other move checks assertAvailable on the source. A cancel applies the same check to the reverse
 *   move, and refuses with 409 "… was already used" when the moved stock is no longer in the
 *   destination.
 * - Every mutation is audited (entity "StockTransfer") with details.
 */
import type { Prisma, StockTransferStatus } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, isRecord, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { nextNumber } from "@/lib/numbering";
import { postMovement } from "@/lib/stock";
import { assertBooksOpen } from "@/lib/controls";
import { assertGrant, hasGrant } from "@/lib/grants";
import { WAREHOUSE_KIND_LABELS, effectiveKind, isNettable, type WarehouseKindKey } from "@/lib/warehouseKind";
import { assertProjectExecutable } from "@/lib/projectGate";
import { assertAvailable, describeRefs, refInfoKey } from "@/lib/reservations";
import { notifyUsers } from "@/lib/notify";
import { diffFields } from "@/lib/auditTrail";
import { itemUnitValues } from "@/lib/valuation";
import { businessDay, fmtDate, fmtQty, todayISO } from "@/lib/format";
import { isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser } from "@/lib/scoping";
import {
  TRANSFER_LINE_NOTES_MAX,
  TRANSFER_MAX_LINES,
  TRANSFER_MSG,
  TRANSFER_PREFIX,
  TRANSFER_REASON_MAX,
  TRANSFER_REASON_MIN,
  TRANSFER_STATUSES,
  TRANSFER_STATUS_LABELS,
  cancelNeedsSignoff,
  gstinPairError,
  kindPairError,
  reasonRequiredMessage,
  transferNeedsReason,
  transferNeedsSignoff,
} from "@/app/(dashboard)/stock-transfers/_meta";

type Tx = Prisma.TransactionClient;

const MODULE = "stock-transfers";
const ENTITY = "StockTransfer";
const SIGNOFF = "QC_SIGNOFF" as const;
const TX_OPTS = { timeout: 30_000, maxWait: 10_000 } as const;
const EPS = 0.0005;
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Stock-ledger refTypes written by transfers (registered in lib/stockRefTypes). */
export const TRANSFER_REF_TYPES = ["TRANSFER_OUT", "TRANSFER_IN", "TRANSFER_CANCEL_OUT", "TRANSFER_CANCEL_IN"] as const;

/* ───────────────────────── access ───────────────────────── */

function requireModule(user: SessionUser, action: "read" | "write"): void {
  if (!can(user.role, MODULE, action)) {
    throw new HttpError(`Your role (${user.role}) cannot ${action === "write" ? "change" : "view"} stock transfers`, 403);
  }
}

const actorId = (user: SessionUser): number | null => (Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : null);

/* ───────────────────────── input schemas ───────────────────────── */

const isBlank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

const idRequired = (label: string) =>
  z.union([z.number(), z.string(), z.null()]).optional().transform((v, ctx) => {
    if (isBlank(v)) {
      ctx.addIssue({ code: "custom", message: `Select ${label}` });
      return z.NEVER;
    }
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) {
      ctx.addIssue({ code: "custom", message: `Invalid ${label}` });
      return z.NEVER;
    }
    return n;
  });

const idOptional = (label: string) =>
  z.union([z.number(), z.string(), z.null()]).optional().transform((v, ctx) => {
    if (isBlank(v)) return null;
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) {
      ctx.addIssue({ code: "custom", message: `Invalid ${label}` });
      return z.NEVER;
    }
    return n;
  });

const qtyField = z.union([z.number(), z.string(), z.null()]).optional().transform((v, ctx) => {
  const n = isBlank(v) ? Number.NaN : Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    ctx.addIssue({ code: "custom", message: "Quantity must be greater than zero" });
    return z.NEVER;
  }
  if (n > 1e9) {
    ctx.addIssue({ code: "custom", message: "Quantity is too large" });
    return z.NEVER;
  }
  const q = r3(n);
  if (q <= 0) {
    ctx.addIssue({ code: "custom", message: "Quantity must be at least 0.001" });
    return z.NEVER;
  }
  return q;
});

const textField = (max: number) =>
  z.union([z.string(), z.number(), z.null()]).optional()
    .transform((v) => (v === null || v === undefined ? "" : String(v).trim()))
    .refine((v) => v.length <= max, `must be at most ${max} characters`);

/** "YYYY-MM-DD" (or any parseable timestamp, read as its IST day); blank = null (today). */
const dayField = z.union([z.string(), z.null()]).optional().transform((v, ctx) => {
  if (isBlank(v)) return null;
  const s = String(v).trim();
  let day: string | null = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) day = s;
  else {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) day = todayISO(d);
  }
  const at = day ? new Date(`${day}T00:00:00.000Z`) : null;
  if (!day || !at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) {
    ctx.addIssue({ code: "custom", message: "Enter a valid date" });
    return z.NEVER;
  }
  return day;
});

const lineSchema = z.object({
  itemId: idRequired("an item"),
  qty: qtyField,
  notes: textField(TRANSFER_LINE_NOTES_MAX),
});

const bodySchema = z.object({
  fromWarehouseId: idRequired("the source warehouse"),
  toWarehouseId: idRequired("the destination warehouse"),
  date: dayField,
  reason: textField(TRANSFER_REASON_MAX),
  projectId: idOptional("project"),
  jobcardId: idOptional("work order"),
});

const reasonSchema = z.object({
  reason: z.union([z.string(), z.null()]).optional()
    .transform((v) => (v ?? "").trim())
    .refine((v) => v.length >= TRANSFER_REASON_MIN, "Give the reason for cancelling this transfer")
    .refine((v) => v.length <= TRANSFER_REASON_MAX, `The reason must be at most ${TRANSFER_REASON_MAX} characters`),
});

function parse<T>(schema: z.ZodType<T>, input: unknown, context = ""): T {
  const res = schema.safeParse(input);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(`${context}${first ? `${where}${first.message}` : "Invalid request"}`, 422);
  }
  return res.data;
}

export type TransferLineInput = { itemId: number; qty: number; notes: string };

export type TransferInput = {
  fromWarehouseId: number;
  toWarehouseId: number;
  /** IST day "YYYY-MM-DD"; null = today. */
  date: string | null;
  reason: string;
  projectId: number | null;
  jobcardId: number | null;
  lines: TransferLineInput[];
};

/** Validate a create / edit body (shape only; the business rules run in `resolveTransfer`). */
export function parseTransferBody(body: unknown): TransferInput {
  if (!isRecord(body)) throw new HttpError("Send the transfer as a JSON object", 422);
  const head = parse(bodySchema, body);
  const raw = body.lines;
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) throw new HttpError("lines must be a list", 422);
  const rows = (Array.isArray(raw) ? raw : []).filter(
    (r) => isRecord(r) && Object.values(r).some((v) => String(v ?? "").trim() !== ""),
  );
  if (rows.length > TRANSFER_MAX_LINES) {
    throw new HttpError(`A transfer can carry at most ${TRANSFER_MAX_LINES} lines — split it`, 422);
  }
  const lines = rows.map((r, i) => parse(lineSchema, r, `Line ${i + 1}: `));
  return { ...head, lines };
}

/* ───────────────────────── business rules ───────────────────────── */

const WH_SELECT = {
  id: true, code: true, name: true, kind: true, isActive: true, gstin: true, address: true, inChargeId: true,
} as const satisfies Prisma.WarehouseSelect;

type WhRow = Prisma.WarehouseGetPayload<{ select: typeof WH_SELECT }>;
export type TransferWarehouse = WhRow & { effKind: WarehouseKindKey };

export type ResolvedLine = { itemId: number; code: string; name: string; qty: number; notes: string | null };

export type ResolvedTransfer = {
  from: TransferWarehouse;
  to: TransferWarehouse;
  day: string;
  date: Date;
  reason: string | null;
  projectId: number | null;
  jobcardId: number | null;
  lines: ResolvedLine[];
};

const withKind = (w: WhRow): TransferWarehouse => ({ ...w, effKind: effectiveKind(w) });
const kindText = (k: WarehouseKindKey) => WAREHOUSE_KIND_LABELS[k] ?? k;

async function loadWarehouse(tx: DbClient, id: number, side: "source" | "destination"): Promise<TransferWarehouse> {
  const w = await tx.warehouse.findUnique({ where: { id }, select: WH_SELECT });
  if (!w) throw new HttpError(`The ${side} warehouse was not found`, 422);
  if (!w.isActive) throw new HttpError(`Warehouse ${w.code} is inactive — pick an active ${side} warehouse`, 422);
  return withKind(w);
}

/**
 * Apply every transfer rule to a (parsed) body against today's masters. Used by create, edit and
 * post, so a draft prepared yesterday still obeys today's warehouse kinds, item tracking and
 * project state when it posts.
 */
export async function resolveTransfer(tx: DbClient, input: TransferInput): Promise<ResolvedTransfer> {
  if (input.fromWarehouseId === input.toWarehouseId) throw new HttpError(TRANSFER_MSG.same, 422);
  const from = await loadWarehouse(tx, input.fromWarehouseId, "source");
  const to = await loadWarehouse(tx, input.toWarehouseId, "destination");
  const kindError = kindPairError(from.effKind, to.effKind);
  if (kindError) throw new HttpError(kindError, 422);

  const company = await tx.company.findFirst({ orderBy: { id: "asc" }, select: { gstin: true } });
  const companyGstin = company?.gstin?.trim() || null;
  const gstError = gstinPairError(
    { code: from.code, gstin: from.gstin?.trim() || companyGstin },
    { code: to.code, gstin: to.gstin?.trim() || companyGstin },
  );
  if (gstError) throw new HttpError(gstError, 422);

  const today = todayISO();
  const day = input.date ?? today;
  if (day > today) throw new HttpError(TRANSFER_MSG.future, 422);
  const date = new Date(`${day}T00:00:00.000Z`);

  const reason = input.reason.trim() || null;
  if (transferNeedsReason(from.effKind, to.effKind) && (reason ?? "").length < TRANSFER_REASON_MIN) {
    throw new HttpError(reasonRequiredMessage(from.effKind, to.effKind), 422);
  }

  if (!input.lines.length) throw new HttpError(TRANSFER_MSG.noLines, 422);
  const ids = [...new Set(input.lines.map((l) => l.itemId))];
  const items = await tx.item.findMany({
    where: { id: { in: ids } },
    select: { id: true, code: true, name: true, type: true, lotTracked: true, serialTracked: true },
  });
  const byId = new Map(items.map((i) => [i.id, i]));
  const seen = new Map<number, number>();
  const lines: ResolvedLine[] = input.lines.map((l, i) => {
    const it = byId.get(l.itemId);
    if (!it) throw new HttpError(`Line ${i + 1}: item not found`, 422);
    if (it.type === "SERVICE") throw new HttpError(`${it.code} is a service item: it has no stock to move`, 422);
    if (it.lotTracked) throw new HttpError(`${it.code} is lot-tracked. ${TRANSFER_MSG.lotTracked}`, 422);
    if (it.serialTracked) throw new HttpError(`${it.code} is serial-tracked. ${TRANSFER_MSG.serialTracked}`, 422);
    const prev = seen.get(it.id);
    if (prev !== undefined) {
      throw new HttpError(`${it.code} is on lines ${prev + 1} and ${i + 1} — put the whole quantity on one line`, 422);
    }
    seen.set(it.id, i);
    return { itemId: it.id, code: it.code, name: it.name, qty: l.qty, notes: l.notes.trim() || null };
  });

  let projectId = input.projectId;
  const jobcardId = input.jobcardId;
  if (jobcardId) {
    const jc = await tx.jobcard.findUnique({
      where: { id: jobcardId },
      select: { id: true, number: true, status: true, projectId: true, project: { select: { code: true } } },
    });
    if (!jc) throw new HttpError("Work order not found", 404);
    if (jc.status === "CANCELLED" || jc.status === "COMPLETED") {
      throw new HttpError(`Work order ${jc.number} is ${jc.status.toLowerCase()} — can't move stock for it`, 409);
    }
    if (jc.projectId && projectId && jc.projectId !== projectId) {
      throw new HttpError(`Work order ${jc.number} belongs to project ${jc.project?.code ?? `#${jc.projectId}`} — pick that project or none`, 422);
    }
    if (!projectId && jc.projectId) projectId = jc.projectId;
  }
  if (projectId) await assertProjectExecutable(projectId, tx, "move stock for it");

  return { from, to, day, date, reason, projectId, jobcardId, lines };
}

/* ───────────────────────── stock helpers ───────────────────────── */

/** Ledger balance of an item in a warehouse at the end of `date` (rows dated on or before it). */
async function balanceOn(tx: DbClient, itemId: number, warehouseId: number, date: Date): Promise<number> {
  const row = await tx.stockLedger.findFirst({
    where: { itemId, warehouseId, date: { lte: date } },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { balance: true },
  });
  return row ? num(row.balance) : 0;
}

async function balanceNow(tx: DbClient, itemId: number, warehouseId: number): Promise<number> {
  const agg = await tx.stockLedger.aggregate({ where: { itemId, warehouseId }, _sum: { qtyIn: true, qtyOut: true } });
  return r3(num(agg._sum.qtyIn) - num(agg._sum.qtyOut));
}

/** Open quantity of ACTIVE reservations pinned to one warehouse, with who holds them. */
async function pinnedReservations(tx: DbClient, itemId: number, warehouseId: number) {
  const rows = await tx.stockReservation.findMany({
    where: { itemId, warehouseId, status: "ACTIVE" },
    select: { refType: true, refId: true, qty: true, consumedQty: true },
  });
  const byRef = new Map<string, { refType: (typeof rows)[number]["refType"]; refId: number; qty: number }>();
  let total = 0;
  for (const r of rows) {
    const open = num(r.qty) - num(r.consumedQty);
    if (open <= EPS) continue;
    total += open;
    const key = refInfoKey(r.refType, r.refId);
    const cur = byRef.get(key) ?? { refType: r.refType, refId: r.refId, qty: 0 };
    cur.qty += open;
    byRef.set(key, cur);
  }
  return { total: r3(total), refs: [...byRef.values()].sort((a, b) => b.qty - a.qty) };
}

/**
 * Finished goods of production batches still waiting in QC hold for their FINAL QC decision
 * (round 3 B8b: gated output is posted into the QC-hold store and recorded as
 * ProductionBatch.qtyQcPending until the disposition is posted). The QC disposition moves that
 * stock out of QC hold itself, so a transfer must leave it there or the disposition finds the
 * store short. Zero for every batch until that gate is used (the column defaults to 0).
 */
async function qcPendingFor(tx: DbClient, itemId: number): Promise<{ total: number; batches: string[] }> {
  const rows = await tx.productionBatch.findMany({
    where: { itemId, qtyQcPending: { gt: 0 }, status: { not: "CANCELLED" }, cancelledAt: null },
    orderBy: { id: "asc" },
    select: { number: true, qtyQcPending: true },
  });
  return { total: r3(rows.reduce((s, r) => s + num(r.qtyQcPending), 0)), batches: rows.map((r) => r.number) };
}

/**
 * The gates of one move (`from` → `to`, either a transfer or a cancel's reverse leg).
 * - Out of QC hold: stock awaiting a production batch's QC decision stays (see `qcPendingFor`).
 * - Between two nettable stores the stock stays available to promise, so only reservations pinned
 *   to `from` can lose their stock; any other move (into QC hold or a rejection store, or out of a
 *   non-nettable store) is checked by lib/reservations assertAvailable on the source.
 */
async function assertMovable(
  tx: DbClient,
  a: { itemId: number; code: string; qty: number; from: TransferWarehouse; to: TransferWarehouse },
): Promise<void> {
  if (a.from.effKind === "QC_HOLD") {
    const pending = await qcPendingFor(tx, a.itemId);
    if (pending.total > EPS) {
      const free = r3((await balanceNow(tx, a.itemId, a.from.id)) - pending.total);
      if (a.qty > free + EPS) {
        const more = pending.batches.length > 3 ? ` +${pending.batches.length - 3} more` : "";
        throw new HttpError(
          `Only ${fmtQty(Math.max(0, free))} of ${a.code} in ${a.from.code} is free to move (${fmtQty(pending.total)} waits for the QC decision of production batch ${pending.batches.slice(0, 3).join(", ")}${more}; record that decision on the quality screen)`,
          409,
        );
      }
    }
  }
  if (isNettable(a.from.effKind) && isNettable(a.to.effKind)) {
    const pinned = await pinnedReservations(tx, a.itemId, a.from.id);
    if (pinned.total <= EPS) return;
    const onHand = await balanceNow(tx, a.itemId, a.from.id);
    const free = r3(onHand - pinned.total);
    if (a.qty <= free + EPS) return;
    const info = await describeRefs(pinned.refs, tx);
    const docs = pinned.refs.slice(0, 3).map((r) => info.get(refInfoKey(r.refType, r.refId))?.label ?? `${r.refType} #${r.refId}`);
    const more = pinned.refs.length > 3 ? ` +${pinned.refs.length - 3} more` : "";
    throw new HttpError(
      `Only ${fmtQty(Math.max(0, free))} of ${a.code} in ${a.from.code} is free to move (${fmtQty(pinned.total)} reserved there for ${docs.join(", ")}${more})`,
      409,
    );
  }
  await assertAvailable(tx, { itemId: a.itemId, warehouseId: a.from.id, qty: a.qty, label: a.code });
}

/** The day a cancel posts its mirror movements on: today (IST), or the transfer date if that is later. */
function reversalDay(transferDate: Date): Date {
  const today = businessDay();
  return transferDate.getTime() > today.getTime() ? transferDate : today;
}

const linesSummary = (lines: { code: string; qty: number }[]) => lines.map((l) => ({ item: l.code, qty: l.qty }));

/* ───────────────────────── load ───────────────────────── */

const TRANSFER_INCLUDE = {
  fromWarehouse: { select: WH_SELECT },
  toWarehouse: { select: WH_SELECT },
  lines: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, name: true } } } },
} as const satisfies Prisma.StockTransferInclude;

type TransferRow = Prisma.StockTransferGetPayload<{ include: typeof TRANSFER_INCLUDE }>;

async function loadTransfer(tx: DbClient, id: number): Promise<TransferRow> {
  const st = await tx.stockTransfer.findUnique({ where: { id }, include: TRANSFER_INCLUDE });
  if (!st) throw new HttpError("Stock transfer not found", 404);
  return st;
}

const statusText = (s: StockTransferStatus) => TRANSFER_STATUS_LABELS[s]?.toLowerCase() ?? s.toLowerCase();

/** A stored transfer in the shape `resolveTransfer` checks (post re-validates the draft). */
function storedInput(st: TransferRow): TransferInput {
  return {
    fromWarehouseId: st.fromWarehouseId,
    toWarehouseId: st.toWarehouseId,
    date: todayISO(st.date),
    reason: st.reason ?? "",
    projectId: st.projectId,
    jobcardId: st.jobcardId,
    lines: st.lines.map((l) => ({ itemId: l.itemId, qty: r3(num(l.qty)), notes: l.notes ?? "" })),
  };
}

/* ───────────────────────── mutations (transaction level; the seed calls these) ───────────────────────── */

export type CreatedTransfer = { id: number; number: string; status: "DRAFT" };

/** Create a DRAFT transfer inside the caller's transaction. */
export async function createTransferTx(tx: Tx, body: unknown, user: SessionUser): Promise<CreatedTransfer> {
  const input = parseTransferBody(body);
  const r = await resolveTransfer(tx, input);
  if (transferNeedsSignoff(r.from.effKind)) await assertGrant(user, SIGNOFF, tx);
  await assertBooksOpen(r.date, tx);
  const number = await nextNumber(TRANSFER_PREFIX, tx);
  const created = await tx.stockTransfer.create({
    data: {
      number,
      date: r.date,
      fromWarehouseId: r.from.id,
      toWarehouseId: r.to.id,
      status: "DRAFT",
      reason: r.reason,
      projectId: r.projectId,
      jobcardId: r.jobcardId,
      createdById: actorId(user),
      lines: { create: r.lines.map((l) => ({ itemId: l.itemId, qty: l.qty, notes: l.notes })) },
    },
    select: { id: true, number: true },
  });
  await audit(user.email, "CREATE", ENTITY, created.id, tx, {
    userId: user.id,
    details: {
      number,
      fromWarehouse: r.from.code,
      toWarehouse: r.to.code,
      date: r.day,
      reason: r.reason,
      projectId: r.projectId,
      jobcardId: r.jobcardId,
      lines: linesSummary(r.lines),
    },
  });
  return { id: created.id, number: created.number, status: "DRAFT" };
}

/** Replace a DRAFT's header and lines inside the caller's transaction. */
export async function updateTransferTx(tx: Tx, id: number, body: unknown, user: SessionUser): Promise<CreatedTransfer> {
  const input = parseTransferBody(body);
  const st = await loadTransfer(tx, id);
  if (st.status !== "DRAFT") {
    throw new HttpError(`Stock transfer ${st.number} is ${statusText(st.status)} — only a draft can be edited`, 409);
  }
  // A draft that releases stock from QC hold / a rejection store is changed only by a QC sign-off
  // holder, whatever the edit turns it into (the detail page offers Edit on the same terms).
  const storedRelease = transferNeedsSignoff(effectiveKind(st.fromWarehouse));
  if (storedRelease) await assertGrant(user, SIGNOFF, tx);
  const r = await resolveTransfer(tx, input);
  if (!storedRelease && transferNeedsSignoff(r.from.effKind)) await assertGrant(user, SIGNOFF, tx);
  await assertBooksOpen(r.date, tx);
  const claim = await tx.stockTransfer.updateMany({
    where: { id, status: "DRAFT" },
    data: {
      date: r.date,
      fromWarehouseId: r.from.id,
      toWarehouseId: r.to.id,
      reason: r.reason,
      projectId: r.projectId,
      jobcardId: r.jobcardId,
    },
  });
  if (claim.count !== 1) throw new HttpError(`Stock transfer ${st.number} changed — refresh and try again`, 409);
  await tx.stockTransferLine.deleteMany({ where: { transferId: id } });
  await tx.stockTransferLine.createMany({
    data: r.lines.map((l) => ({ transferId: id, itemId: l.itemId, qty: l.qty, notes: l.notes })),
  });
  const lineText = (ls: { code: string; qty: number; notes?: string | null }[]) =>
    ls.map((l) => `${l.code} × ${fmtQty(l.qty)}${l.notes ? ` (${l.notes})` : ""}`).join("; ");
  const before = {
    fromWarehouse: st.fromWarehouse.code,
    toWarehouse: st.toWarehouse.code,
    date: todayISO(st.date),
    reason: st.reason,
    projectId: st.projectId,
    jobcardId: st.jobcardId,
    lines: lineText(st.lines.map((l) => ({ code: l.item.code, qty: r3(num(l.qty)), notes: l.notes }))),
  };
  const after = {
    fromWarehouse: r.from.code,
    toWarehouse: r.to.code,
    date: r.day,
    reason: r.reason,
    projectId: r.projectId,
    jobcardId: r.jobcardId,
    lines: lineText(r.lines),
  };
  await audit(user.email, "UPDATE", ENTITY, id, tx, {
    userId: user.id,
    details: { number: st.number, ...diffFields(before, after, Object.keys(after)) },
  });
  return { id, number: st.number, status: "DRAFT" };
}

export type PostedTransfer = { id: number; number: string; status: "POSTED"; movements: number; date: string };

/** DRAFT → POSTED inside the caller's transaction (stock movements, no journal). */
export async function postTransferTx(tx: Tx, id: number, user: SessionUser): Promise<PostedTransfer> {
  const st = await loadTransfer(tx, id);
  if (st.status === "POSTED") throw new HttpError(`Stock transfer ${st.number} is already posted`, 409);
  if (st.status === "CANCELLED") throw new HttpError(`Stock transfer ${st.number} is cancelled`, 409);
  const r = await resolveTransfer(tx, storedInput(st));
  if (transferNeedsSignoff(r.from.effKind)) await assertGrant(user, SIGNOFF, tx);
  await assertBooksOpen(r.date, tx);
  const claim = await tx.stockTransfer.updateMany({
    where: { id, status: "DRAFT" },
    data: { status: "POSTED", postedAt: new Date(), postedById: actorId(user) },
  });
  if (claim.count !== 1) throw new HttpError(`Stock transfer ${st.number} changed — refresh and try again`, 409);

  const outNote = `To ${r.to.code}${r.reason ? `: ${r.reason}` : ""}`.slice(0, 300);
  const inNote = `From ${r.from.code}${r.reason ? `: ${r.reason}` : ""}`.slice(0, 300);
  let movements = 0;
  for (const l of r.lines) {
    await assertMovable(tx, { itemId: l.itemId, code: l.code, qty: l.qty, from: r.from, to: r.to });
    try {
      await postMovement({
        itemId: l.itemId, warehouseId: r.from.id, date: r.date, refType: "TRANSFER_OUT", refId: st.id, refNo: st.number,
        qtyOut: l.qty, notes: outNote,
      }, tx);
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        const onDate = await balanceOn(tx, l.itemId, r.from.id, r.date);
        if (onDate + EPS < l.qty) {
          throw new HttpError(
            `Not enough ${l.code} in ${r.from.code} on ${fmtDate(r.date)}: ${fmtQty(Math.max(0, onDate))} in stock, the transfer moves ${fmtQty(l.qty)}`,
            409,
          );
        }
        throw new HttpError(
          `Moving ${fmtQty(l.qty)} of ${l.code} out of ${r.from.code} on ${fmtDate(r.date)} would leave later issues short — date the transfer today or move less`,
          409,
        );
      }
      throw e;
    }
    await postMovement({
      itemId: l.itemId, warehouseId: r.to.id, date: r.date, refType: "TRANSFER_IN", refId: st.id, refNo: st.number,
      qtyIn: l.qty, notes: inNote,
    }, tx);
    movements += 2;
  }

  await audit(user.email, "POST", ENTITY, id, tx, {
    userId: user.id,
    details: {
      number: st.number,
      status: { from: "DRAFT", to: "POSTED" },
      fromWarehouse: r.from.code,
      toWarehouse: r.to.code,
      date: r.day,
      movements,
      ...(transferNeedsSignoff(r.from.effKind) ? { qcSignoff: true } : {}),
      lines: linesSummary(r.lines),
    },
  });
  const tell = new Set<number>();
  if (r.to.inChargeId) tell.add(r.to.inChargeId);
  if (st.createdById && transferNeedsSignoff(r.from.effKind)) tell.add(st.createdById);
  tell.delete(user.id);
  if (tell.size) {
    await notifyUsers([...tell], {
      type: "STOCK",
      title: `Stock transfer ${st.number} posted`,
      body: `${r.lines.length} item${r.lines.length === 1 ? "" : "s"} moved from ${r.from.code} to ${r.to.code} by ${user.name}`,
      link: `/stock-transfers/${id}`,
    }, tx);
  }
  return { id, number: st.number, status: "POSTED", movements, date: r.day };
}

export type CancelledTransfer = {
  id: number;
  number: string;
  status: "CANCELLED";
  reversed: boolean;
  movements: number;
  mirrorDate: string | null;
};

/** Cancel inside the caller's transaction: a DRAFT simply; a POSTED transfer by mirror movements. */
export async function cancelTransferTx(tx: Tx, id: number, body: unknown, user: SessionUser): Promise<CancelledTransfer> {
  const { reason } = parse(reasonSchema, isRecord(body) ? body : {});
  const st = await loadTransfer(tx, id);
  if (st.status === "CANCELLED") throw new HttpError(`Stock transfer ${st.number} is already cancelled`, 409);

  if (st.status === "DRAFT") {
    const claim = await tx.stockTransfer.updateMany({
      where: { id, status: "DRAFT" },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
    });
    if (claim.count !== 1) throw new HttpError(`Stock transfer ${st.number} changed — refresh and try again`, 409);
    await audit(user.email, "CANCEL", ENTITY, id, tx, {
      userId: user.id,
      details: { number: st.number, status: { from: "DRAFT", to: "CANCELLED" }, reason, reversed: false },
    });
    if (st.createdById && st.createdById !== user.id) {
      await notifyUsers([st.createdById], {
        type: "STOCK", title: `Stock transfer ${st.number} cancelled`, body: `${user.name}: ${reason}`.slice(0, 500), link: `/stock-transfers/${id}`,
      }, tx);
    }
    return { id, number: st.number, status: "CANCELLED", reversed: false, movements: 0, mirrorDate: null };
  }

  // POSTED: reversal only. Stock goes back to the source; it must still be in the destination.
  const from = withKind(st.fromWarehouse);
  const to = withKind(st.toWarehouse);
  for (const w of [from, to]) {
    if (!w.isActive) throw new HttpError(`Warehouse ${w.code} is inactive — reactivate it before cancelling ${st.number}`, 409);
  }
  if (cancelNeedsSignoff(to.effKind)) await assertGrant(user, SIGNOFF, tx);
  const day = reversalDay(st.date);
  await assertBooksOpen(day, tx);
  const claim = await tx.stockTransfer.updateMany({
    where: { id, status: "POSTED" },
    data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
  });
  if (claim.count !== 1) throw new HttpError(`Stock transfer ${st.number} changed — refresh and try again`, 409);

  // The transfer's own posting rows (header warehouses are frozen once posted). refId alone is not
  // unique across documents, so the transfer number pins the rows too.
  const rows = await tx.stockLedger.findMany({
    where: {
      itemId: { in: [...new Set(st.lines.map((l) => l.itemId))] },
      warehouseId: { in: [from.id, to.id] },
      refId: st.id,
      refNo: st.number,
      refType: { in: ["TRANSFER_OUT", "TRANSFER_IN"] },
    },
    orderBy: { id: "asc" },
    select: { itemId: true, warehouseId: true, refType: true, qtyIn: true, qtyOut: true, item: { select: { code: true } } },
  });
  const outs = rows.filter((x) => x.refType === "TRANSFER_OUT" && x.warehouseId === from.id && num(x.qtyOut) > 0);
  const ins = rows.filter((x) => x.refType === "TRANSFER_IN" && x.warehouseId === to.id && num(x.qtyIn) > 0);
  // The reverse move must not take stock another document has reserved in the destination since.
  for (const x of ins) {
    await assertMovable(tx, { itemId: x.itemId, code: x.item.code, qty: r3(num(x.qtyIn)), from: to, to: from });
  }
  const note = `Stock transfer ${st.number} cancelled: ${reason}`.slice(0, 300);
  let movements = 0;
  for (const x of outs) {
    await postMovement({
      itemId: x.itemId, warehouseId: x.warehouseId, date: day, refType: "TRANSFER_CANCEL_IN", refId: st.id, refNo: st.number,
      qtyIn: r3(num(x.qtyOut)), notes: note,
    }, tx);
    movements += 1;
  }
  for (const x of ins) {
    const qty = r3(num(x.qtyIn));
    try {
      await postMovement({
        itemId: x.itemId, warehouseId: x.warehouseId, date: day, refType: "TRANSFER_CANCEL_OUT", refId: st.id, refNo: st.number,
        qtyOut: qty, notes: note,
      }, tx);
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        const left = await balanceNow(tx, x.itemId, x.warehouseId);
        throw new HttpError(
          `Stock moved by ${st.number} was already used: ${x.item.code} has ${fmtQty(Math.max(0, left))} left in ${to.code}, the transfer moved ${fmtQty(qty)}`,
          409,
        );
      }
      throw e;
    }
    movements += 1;
  }
  const mirrorDate = day.toISOString().slice(0, 10);
  await audit(user.email, "CANCEL", ENTITY, id, tx, {
    userId: user.id,
    details: {
      number: st.number,
      status: { from: "POSTED", to: "CANCELLED" },
      reason,
      reversed: true,
      mirrorDate,
      movements,
      fromWarehouse: from.code,
      toWarehouse: to.code,
    },
  });
  const tell = new Set<number>();
  if (st.createdById) tell.add(st.createdById);
  if (from.inChargeId) tell.add(from.inChargeId);
  if (to.inChargeId) tell.add(to.inChargeId);
  tell.delete(user.id);
  if (tell.size) {
    await notifyUsers([...tell], {
      type: "STOCK",
      title: `Stock transfer ${st.number} cancelled`,
      body: `${user.name}: ${reason} (stock moved back from ${to.code} to ${from.code})`.slice(0, 500),
      link: `/stock-transfers/${id}`,
    }, tx);
  }
  return { id, number: st.number, status: "CANCELLED", reversed: true, movements, mirrorDate };
}

/* ───────────────────────── API entry points (ext/stockTransfers.ts) ───────────────────────── */

export async function createTransfer(body: unknown, user: SessionUser): Promise<Response> {
  requireModule(user, "write");
  const created = await prisma.$transaction((tx) => createTransferTx(tx, body, user), TX_OPTS);
  return ok(created, 201);
}

export async function updateTransfer(id: number, body: unknown, user: SessionUser): Promise<Response> {
  requireModule(user, "write");
  return ok(await prisma.$transaction((tx) => updateTransferTx(tx, id, body, user), TX_OPTS));
}

export async function postTransfer(id: number, user: SessionUser): Promise<Response> {
  requireModule(user, "write");
  return ok(await prisma.$transaction((tx) => postTransferTx(tx, id, user), TX_OPTS));
}

export async function cancelTransfer(id: number, body: unknown, user: SessionUser): Promise<Response> {
  requireModule(user, "write");
  return ok(await prisma.$transaction((tx) => cancelTransferTx(tx, id, body, user), TX_OPTS));
}

export const TRANSFER_ACTIONS = ["post", "cancel"] as const;
export type TransferAction = (typeof TRANSFER_ACTIONS)[number];

export function isTransferAction(v: unknown): v is TransferAction {
  return typeof v === "string" && (TRANSFER_ACTIONS as readonly string[]).includes(v);
}

export async function transferAction(id: number, action: TransferAction, body: unknown, user: SessionUser): Promise<Response> {
  return action === "post" ? postTransfer(id, user) : cancelTransfer(id, body, user);
}

/* ───────────────────────── reads ───────────────────────── */

/** Row scope: jobcard-scoped roles (project engineers) do not see transfers of work orders outside their scope. */
async function scopeWhere(user: SessionUser, db: DbClient): Promise<Prisma.StockTransferWhereInput> {
  if (!isJobcardScopedRole(user.role)) return {};
  return { OR: [{ jobcardId: null }, { jobcard: { is: await jobcardWhereForUser(user, db) } }] };
}

const STATUS_FILTERS = [...TRANSFER_STATUSES, "ALL"] as const;

const takeField = z.union([z.string(), z.number(), z.null()]).optional().transform((v) => {
  const n = isBlank(v) ? 200 : Math.trunc(Number(v));
  return Number.isFinite(n) ? Math.min(500, Math.max(1, n)) : 200;
});

const listQuery = z.object({
  status: z.union([z.enum(STATUS_FILTERS), z.literal("")]).optional().transform((v) => v || "ALL"),
  warehouseId: idOptional("warehouse"),
  fromWarehouseId: idOptional("source warehouse"),
  toWarehouseId: idOptional("destination warehouse"),
  itemId: idOptional("item"),
  projectId: idOptional("project"),
  jobcardId: idOptional("work order"),
  q: textField(100),
  from: dayField,
  to: dayField,
  take: takeField,
});

function queryObject(params: URLSearchParams | Record<string, unknown> | undefined): Record<string, unknown> {
  if (!params) return {};
  if (params instanceof URLSearchParams) {
    const o: Record<string, string> = {};
    for (const [k, v] of params.entries()) o[k] = v;
    return o;
  }
  return params;
}

const LIST_SELECT = {
  id: true, number: true, date: true, status: true, reason: true, createdById: true, createdAt: true,
  postedAt: true, cancelledAt: true, cancelReason: true, projectId: true, jobcardId: true,
  fromWarehouse: { select: { id: true, code: true, name: true, kind: true } },
  toWarehouse: { select: { id: true, code: true, name: true, kind: true } },
  project: { select: { code: true, name: true } },
  jobcard: { select: { number: true } },
  lines: { orderBy: { id: "asc" }, select: { qty: true, item: { select: { code: true, name: true } } } },
} as const satisfies Prisma.StockTransferSelect;

type ListRow = Prisma.StockTransferGetPayload<{ select: typeof LIST_SELECT }>;

export type TransferListRow = {
  id: number;
  number: string;
  date: Date;
  status: StockTransferStatus;
  from: { id: number; code: string; name: string; kind: WarehouseKindKey };
  to: { id: number; code: string; name: string; kind: WarehouseKindKey };
  reason: string | null;
  projectId: number | null;
  projectCode: string | null;
  jobcardId: number | null;
  jobcardNumber: string | null;
  lineCount: number;
  totalQty: number;
  /** "HW-BOLT-M16 × 100, HW-NUT-M16 × 50 +1 more" */
  itemsText: string;
  createdById: number | null;
  createdAt: Date;
  postedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  /** A draft out of QC hold / a rejection store: only a QC sign-off holder may post it. */
  needsSignoff: boolean;
};

export function toListRow(s: ListRow): TransferListRow {
  const fromKind = effectiveKind(s.fromWarehouse);
  const toKind = effectiveKind(s.toWarehouse);
  const shown = s.lines.slice(0, 2).map((l) => `${l.item.code} × ${fmtQty(num(l.qty))}`);
  const more = s.lines.length > 2 ? ` +${s.lines.length - 2} more` : "";
  return {
    id: s.id,
    number: s.number,
    date: s.date,
    status: s.status,
    from: { id: s.fromWarehouse.id, code: s.fromWarehouse.code, name: s.fromWarehouse.name, kind: fromKind },
    to: { id: s.toWarehouse.id, code: s.toWarehouse.code, name: s.toWarehouse.name, kind: toKind },
    reason: s.reason,
    projectId: s.projectId,
    projectCode: s.project?.code ?? null,
    jobcardId: s.jobcardId,
    jobcardNumber: s.jobcard?.number ?? null,
    lineCount: s.lines.length,
    totalQty: r3(s.lines.reduce((sum, l) => sum + num(l.qty), 0)),
    itemsText: `${shown.join(", ")}${more}`,
    createdById: s.createdById,
    createdAt: s.createdAt,
    postedAt: s.postedAt,
    cancelledAt: s.cancelledAt,
    cancelReason: s.cancelReason,
    needsSignoff: s.status === "DRAFT" && transferNeedsSignoff(fromKind),
  };
}

/** The list rows a user may see (newest first), for the API and the list page. */
export async function transferRows(
  filters: Partial<{
    status: "DRAFT" | "POSTED" | "CANCELLED" | "ALL";
    warehouseId: number | null;
    fromWarehouseId: number | null;
    toWarehouseId: number | null;
    itemId: number | null;
    projectId: number | null;
    jobcardId: number | null;
    q: string;
    from: string | null;
    to: string | null;
    take: number;
  }>,
  user: SessionUser,
  db: DbClient = prisma,
): Promise<{ rows: TransferListRow[]; total: number }> {
  const and: Prisma.StockTransferWhereInput[] = [await scopeWhere(user, db)];
  if (filters.status && filters.status !== "ALL") and.push({ status: filters.status });
  if (filters.warehouseId) and.push({ OR: [{ fromWarehouseId: filters.warehouseId }, { toWarehouseId: filters.warehouseId }] });
  if (filters.fromWarehouseId) and.push({ fromWarehouseId: filters.fromWarehouseId });
  if (filters.toWarehouseId) and.push({ toWarehouseId: filters.toWarehouseId });
  if (filters.itemId) and.push({ lines: { some: { itemId: filters.itemId } } });
  if (filters.projectId) and.push({ projectId: filters.projectId });
  if (filters.jobcardId) and.push({ jobcardId: filters.jobcardId });
  if (filters.from) and.push({ date: { gte: new Date(`${filters.from}T00:00:00.000Z`) } });
  if (filters.to) and.push({ date: { lte: new Date(`${filters.to}T00:00:00.000Z`) } });
  const q = (filters.q ?? "").trim();
  if (q) {
    and.push({
      OR: [
        { number: { contains: q } },
        { reason: { contains: q } },
        { lines: { some: { item: { OR: [{ code: { contains: q } }, { name: { contains: q } }] } } } },
      ],
    });
  }
  const where: Prisma.StockTransferWhereInput = { AND: and };
  const [rows, total] = [
    await db.stockTransfer.findMany({ where, orderBy: [{ date: "desc" }, { id: "desc" }], take: filters.take ?? 500, select: LIST_SELECT }),
    await db.stockTransfer.count({ where }),
  ];
  return { rows: rows.map(toListRow), total };
}

export async function listTransfers(params: URLSearchParams | Record<string, unknown> | undefined, user: SessionUser): Promise<Response> {
  requireModule(user, "read");
  const q = parse(listQuery, queryObject(params));
  return ok(await transferRows(q, user));
}

export type TransferViewLine = {
  id: number;
  itemId: number;
  code: string;
  name: string;
  uom: string | null;
  qty: number;
  notes: string | null;
  /** Today's stock in the source / destination (shown for drafts). */
  onHandFrom: number;
  onHandTo: number;
  /** Reservations pinned to the source store (other documents' stock). */
  reservedFrom: number;
  rate: number;
  value: number;
};

export type TransferLedgerRow = {
  id: number;
  date: Date;
  refType: string;
  itemId: number;
  itemCode: string;
  warehouseId: number;
  warehouseCode: string;
  qtyIn: number;
  qtyOut: number;
  balance: number;
};

type ViewWarehouse = { id: number; code: string; name: string; kind: WarehouseKindKey; kindLabel: string; isActive: boolean; gstin: string | null; address: string | null };

export type TransferView = {
  id: number;
  number: string;
  date: Date;
  status: StockTransferStatus;
  reason: string | null;
  from: ViewWarehouse;
  to: ViewWarehouse;
  project: { id: number; code: string; name: string } | null;
  jobcard: { id: number; number: string; status: string } | null;
  createdById: number | null;
  createdByName: string | null;
  createdAt: Date;
  postedAt: Date | null;
  postedById: number | null;
  postedByName: string | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  lines: TransferViewLine[];
  ledger: TransferLedgerRow[];
  totals: { lines: number; qty: number; value: number };
  /** Lines of a draft the source cannot cover today ("ITEM: 5 on hand, moves 8"). */
  shortages: string[];
  flags: {
    canEdit: boolean;
    canPost: boolean;
    canCancel: boolean;
    /** Posting takes stock out of QC hold / a rejection store. */
    needsSignoff: boolean;
    /** Cancelling the posted transfer takes stock back out of QC hold / a rejection store. */
    cancelNeedsSignoff: boolean;
    hasSignoff: boolean;
  };
};

const viewWh = (w: WhRow): ViewWarehouse => {
  const kind = effectiveKind(w);
  return { id: w.id, code: w.code, name: w.name, kind, kindLabel: kindText(kind), isActive: w.isActive, gstin: w.gstin, address: w.address };
};

/**
 * One transfer as the detail page and GET /stock-transfers/:id show it; null when it does not
 * exist. Throws a 403 Response for a project engineer outside the linked work order's scope.
 */
export async function transferView(id: number, user: SessionUser, db: DbClient = prisma): Promise<TransferView | null> {
  const st = await db.stockTransfer.findUnique({
    where: { id },
    include: {
      fromWarehouse: { select: WH_SELECT },
      toWarehouse: { select: WH_SELECT },
      project: { select: { id: true, code: true, name: true } },
      jobcard: { select: { id: true, number: true, status: true, assignedOperatorId: true, projectEngineerId: true } },
      lines: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, name: true, uom: { select: { code: true } } } } } },
    },
  });
  if (!st) return null;
  if (st.jobcard && isJobcardScopedRole(user.role)) {
    const denied = await jobcardAccessError(user, st.jobcard, db);
    if (denied) throw denied;
  }
  const from = viewWh(st.fromWarehouse);
  const to = viewWh(st.toWarehouse);
  const itemIds = [...new Set(st.lines.map((l) => l.itemId))];

  const balances = new Map<string, number>();
  const pinned = new Map<number, number>();
  if (itemIds.length) {
    const sums = await db.stockLedger.groupBy({
      by: ["itemId", "warehouseId"],
      where: { itemId: { in: itemIds }, warehouseId: { in: [from.id, to.id] } },
      _sum: { qtyIn: true, qtyOut: true },
    });
    for (const s of sums) balances.set(`${s.warehouseId}:${s.itemId}`, r3(num(s._sum.qtyIn) - num(s._sum.qtyOut)));
    const res = await db.stockReservation.findMany({
      where: { itemId: { in: itemIds }, warehouseId: from.id, status: "ACTIVE" },
      select: { itemId: true, qty: true, consumedQty: true },
    });
    for (const r of res) pinned.set(r.itemId, r3((pinned.get(r.itemId) ?? 0) + Math.max(0, num(r.qty) - num(r.consumedQty))));
  }
  // Informational value (no journal is posted for a transfer); a costing failure never hides the document.
  let rates = new Map<number, { rate: number }>();
  if (itemIds.length) {
    try {
      rates = await itemUnitValues(itemIds, db);
    } catch (e) {
      console.warn("[stock-transfers] unit values unavailable:", e instanceof Error ? e.message : e);
    }
  }

  const lines: TransferViewLine[] = st.lines.map((l) => {
    const qty = r3(num(l.qty));
    const rate = num(rates.get(l.itemId)?.rate);
    return {
      id: l.id,
      itemId: l.itemId,
      code: l.item.code,
      name: l.item.name,
      uom: l.item.uom?.code ?? null,
      qty,
      notes: l.notes,
      onHandFrom: balances.get(`${from.id}:${l.itemId}`) ?? 0,
      onHandTo: balances.get(`${to.id}:${l.itemId}`) ?? 0,
      reservedFrom: pinned.get(l.itemId) ?? 0,
      rate,
      value: r2(qty * rate),
    };
  });

  const ledgerRows = !itemIds.length ? [] : await db.stockLedger.findMany({
    where: {
      itemId: { in: itemIds }, warehouseId: { in: [from.id, to.id] }, refId: st.id, refNo: st.number, refType: { in: [...TRANSFER_REF_TYPES] },
    },
    orderBy: [{ id: "asc" }],
    select: {
      id: true, date: true, refType: true, itemId: true, warehouseId: true, qtyIn: true, qtyOut: true, balance: true,
      item: { select: { code: true } }, warehouse: { select: { code: true } },
    },
  });
  const ledger: TransferLedgerRow[] = ledgerRows.map((r) => ({
    id: r.id,
    date: r.date,
    refType: r.refType,
    itemId: r.itemId,
    itemCode: r.item.code,
    warehouseId: r.warehouseId,
    warehouseCode: r.warehouse.code,
    qtyIn: r3(num(r.qtyIn)),
    qtyOut: r3(num(r.qtyOut)),
    balance: r3(num(r.balance)),
  }));

  const userIds = [st.createdById, st.postedById].filter((x): x is number => typeof x === "number");
  const people = new Map(
    (userIds.length ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [])
      .map((u) => [u.id, u.name]),
  );

  const writer = can(user.role, MODULE, "write");
  const hasSignoff = writer ? await hasGrant(user, SIGNOFF, db) : false;
  const needsSignoff = transferNeedsSignoff(from.kind);
  const cancelSignoff = st.status === "POSTED" && cancelNeedsSignoff(to.kind);
  // Out of QC hold, finished goods awaiting their batch's QC decision cannot move (see assertMovable).
  const qcPending = new Map<number, number>();
  if (st.status === "DRAFT" && from.kind === "QC_HOLD" && itemIds.length) {
    const pend = await db.productionBatch.groupBy({
      by: ["itemId"],
      where: { itemId: { in: itemIds }, qtyQcPending: { gt: 0 }, status: { not: "CANCELLED" }, cancelledAt: null },
      _sum: { qtyQcPending: true },
    });
    for (const p of pend) qcPending.set(p.itemId, r3(num(p._sum.qtyQcPending)));
  }
  const shortages: string[] = [];
  if (st.status === "DRAFT") {
    for (const l of lines) {
      const pending = qcPending.get(l.itemId) ?? 0;
      if (l.onHandFrom + EPS < l.qty) {
        shortages.push(`${l.code}: ${fmtQty(l.onHandFrom)} on hand in ${from.code}, moves ${fmtQty(l.qty)}`);
      } else if (pending > EPS && l.onHandFrom - pending + EPS < l.qty) {
        shortages.push(`${l.code}: ${fmtQty(pending)} of the ${fmtQty(l.onHandFrom)} in ${from.code} waits for a production batch's QC decision, moves ${fmtQty(l.qty)}`);
      }
    }
  }

  return {
    id: st.id,
    number: st.number,
    date: st.date,
    status: st.status,
    reason: st.reason,
    from,
    to,
    project: st.project ? { id: st.project.id, code: st.project.code, name: st.project.name } : null,
    jobcard: st.jobcard ? { id: st.jobcard.id, number: st.jobcard.number, status: st.jobcard.status } : null,
    createdById: st.createdById,
    createdByName: st.createdById ? people.get(st.createdById) ?? `User #${st.createdById}` : null,
    createdAt: st.createdAt,
    postedAt: st.postedAt,
    postedById: st.postedById,
    postedByName: st.postedById ? people.get(st.postedById) ?? `User #${st.postedById}` : null,
    cancelledAt: st.cancelledAt,
    cancelReason: st.cancelReason,
    lines,
    ledger,
    totals: {
      lines: lines.length,
      qty: r3(lines.reduce((s, l) => s + l.qty, 0)),
      value: r2(lines.reduce((s, l) => s + l.value, 0)),
    },
    shortages,
    flags: {
      canEdit: writer && st.status === "DRAFT" && (!needsSignoff || hasSignoff),
      canPost: writer && st.status === "DRAFT" && (!needsSignoff || hasSignoff),
      canCancel: writer && (st.status === "DRAFT" || (st.status === "POSTED" && (!cancelSignoff || hasSignoff))),
      needsSignoff,
      cancelNeedsSignoff: cancelSignoff,
      hasSignoff,
    },
  };
}

export async function getTransfer(id: number, user: SessionUser): Promise<Response> {
  requireModule(user, "read");
  const view = await transferView(id, user);
  if (!view) throw new HttpError("Stock transfer not found", 404);
  return ok(view);
}
