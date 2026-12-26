import type { DeliveryChallanStatus, DispatchStatus, LotSourceType, LotStatus, Prisma, SerialStatus } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { businessDay, fmtDate, todayISO } from "@/lib/format";
import { issueSlipWhereForUser, productionBatchAccessError, productionBatchWhereForUser } from "@/lib/scoping";
import {
  ALLOC_META, ALLOC_REF_TYPES, EXPIRY_WARN_DAYS, LOT_NO_RE, LOT_STATUSES, LOT_STATUS_LABEL, MAX_SERIALS_PER_REQUEST,
  SERIAL_NO_RE, SERIAL_STATUSES, SHOP_FLOOR_WAREHOUSE, SOURCE_LABEL,
  addDays, dayStart, expiryFrom, fefoCompare, fefoSuggest, findDuplicates, isExpiredOn, isPickable, isWholeNumber,
  listPreview, lotNoPrefix, movementLabel, normalizeCode, round3, visibleHref,
  type AllocRefType, type LotStatusName,
} from "@/lib/lots";
import { isGateCheck } from "@/lib/qcGate/meta";
import { dispatchWarehouseForItemType } from "./helpers";

/*
 * Lot / batch and serial number traceability — an overlay on the item + warehouse stock ledger.
 *
 * StockLedger stays the source of truth for on-hand stock and nothing here posts to it. Every lot
 * quantity lives in LotMovement rows (Σ qtyIn − Σ qtyOut, per warehouse); InventoryLot.qtyAvailable is
 * a cache of that sum, rewritten in the same transaction as every movement (syncLotCache). Serial
 * lots move one row per serial (qty 1), so a lot never carries both serial and lot-level rows.
 *
 *  - Receipt: GRN line (accepted qty) → lots (+ serials); qcRequired items start in QUARANTINE.
 *  - Production: output lot (FG) + consumed component lots → genealogy edges parent → child.
 *  - Allocation: issue slips, dispatches, delivery challans and service calls draw from released,
 *    unexpired lots (FEFO suggestions), never more than the line or the lot holds on that date.
 *  - Status machine: QUARANTINE → RELEASED (needs a PASS quality check when the item needs QC) →
 *    CONSUMED (automatic at zero); side exits ON_HOLD (reason, optional downstream recall),
 *    REJECTED (reason) and EXPIRED. Status changes leave zero-quantity STATUS rows ("FROM>TO").
 */

const r3 = round3;
const EPS = 0.0005;
const MAX_TRACE_DEPTH = 8;
const TX_OPTS = { timeout: 30_000, maxWait: 10_000 };

function fail(message: string, status = 422): never {
  throw new HttpError(message, status);
}

async function throwDenied(denied: Response | null): Promise<void> {
  if (!denied) return;
  const body = (await denied.json().catch(() => ({}))) as { error?: string };
  fail(body.error ?? "You cannot access this record", denied.status);
}

function requireModule(user: SessionUser, module: string, action: "read" | "write", what: string): void {
  if (!can(user.role, module, action)) fail(`Your role (${user.role}) cannot ${what}`, 403);
}

const pretty = (s: string) => s.replace(/_/g, " ").toLowerCase();
const statusLabel = (s: string) => (LOT_STATUS_LABEL[s as LotStatusName] ?? pretty(s)).toLowerCase();
/** Prisma Decimal / number / null → rounded number. */
const qn = (v: unknown) => r3(Number(v ?? 0));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/* ───────── input parsing ───────── */

const text = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? "" : String(v).trim()))
  .refine((v) => v.length <= max, `must be at most ${max} characters`);

const idReq = (what: string) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    const n = Number(v ?? Number.NaN);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  })
  .refine((n) => n > 0, `select ${what}`);

const idOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : -1;
  })
  .refine((v) => v !== -1, "invalid id");

const qtyReq = (what: string) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? Number.NaN : Number(v)))
  .refine((n) => Number.isFinite(n), `enter the ${what}`);

const qtyOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? null : Number(v)))
  .refine((v) => v === null || Number.isFinite(v), "must be a number");

const flag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => v === true || v === "true" || v === 1 || v === "1" || v === "on");

const flagOpt = z.union([z.boolean(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? undefined : v === true || v === "true"));

const idList = z.array(z.union([z.number(), z.string()])).max(MAX_SERIALS_PER_REQUEST, `at most ${MAX_SERIALS_PER_REQUEST} serials at a time`).optional()
  .transform((v) => (v ?? []).map((x) => Number(x)))
  .refine((v) => v.every((n) => Number.isSafeInteger(n) && n > 0), "invalid serial id");

const codeList = z.array(z.union([z.string(), z.number()])).max(MAX_SERIALS_PER_REQUEST, `at most ${MAX_SERIALS_PER_REQUEST} serial numbers per lot`).optional()
  .transform((v) => (v ?? []).map((s) => normalizeCode(String(s))).filter(Boolean));

export function parseInput<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body ?? {});
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    fail(first ? `${where}${first.message}` : "Invalid request");
  }
  return res.data;
}

/** "YYYY-MM-DD" (or an ISO timestamp) → UTC midnight of that calendar day, like every date-only document. */
function dayValue(v: string, label: string): Date | null {
  if (!v) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(v);
  const d = new Date(m ? `${m[1]}T00:00:00.000Z` : v);
  if (Number.isNaN(d.getTime())) fail(`Invalid ${label}`);
  return m ? d : dayStart(d);
}

function addMonths(d: Date, months: number): Date {
  const x = new Date(d.getTime());
  x.setUTCMonth(x.getUTCMonth() + months);
  return x;
}

/* ───────── items, warehouses ───────── */

const ITEM_SELECT = {
  id: true, code: true, name: true, type: true, lotTracked: true, serialTracked: true, shelfLifeDays: true, qcRequired: true,
  standardCost: true, categoryId: true, uom: { select: { code: true } },
} satisfies Prisma.ItemSelect;
type ItemInfo = Prisma.ItemGetPayload<{ select: typeof ITEM_SELECT }>;

const isTracked = (i: { lotTracked: boolean; serialTracked: boolean }) => i.lotTracked || i.serialTracked;
const uomOf = (i: { uom: { code: string } | null }) => i.uom?.code ?? "";

function assertTracked(item: ItemInfo): void {
  if (item.type === "SERVICE") fail(`${item.code} is a service item; services carry no lots or serial numbers`);
  if (!isTracked(item)) fail(`${item.code} is not lot- or serial-tracked. Turn tracking on in Lot settings first`);
}

async function trackedItems(db: DbClient, ids: (number | null)[]): Promise<Map<number, ItemInfo>> {
  const uniq = [...new Set(ids.filter((x): x is number => typeof x === "number"))];
  if (!uniq.length) return new Map();
  const items = await db.item.findMany({
    where: { id: { in: uniq }, type: { not: "SERVICE" }, OR: [{ lotTracked: true }, { serialTracked: true }] },
    select: ITEM_SELECT,
  });
  return new Map(items.map((i) => [i.id, i]));
}

async function requireWarehouseId(db: DbClient, code: string): Promise<number> {
  const wh = await db.warehouse.findUnique({ where: { code }, select: { id: true } });
  if (!wh) fail(`Warehouse ${code} is not configured`, 500);
  return wh.id;
}

async function warehouseCode(db: DbClient, id: number | null | undefined): Promise<string> {
  if (!id) return "-";
  return (await db.warehouse.findUnique({ where: { id }, select: { code: true } }))?.code ?? `#${id}`;
}

async function activeWarehouse(db: DbClient, id: number): Promise<{ id: number; code: string }> {
  const wh = await db.warehouse.findUnique({ where: { id }, select: { id: true, code: true, isActive: true } });
  if (!wh || !wh.isActive) fail("Select an active warehouse");
  return { id: wh.id, code: wh.code };
}

/** Warehouse a document actually moved an item through, read back from its StockLedger row. */
async function ledgerWarehouse(
  db: DbClient, refTypes: string[] | null, ref: { refId?: number | null; refNo?: string | null }, itemId: number, dir: "in" | "out",
): Promise<number | null> {
  if (!ref.refId && !ref.refNo) return null;
  const where: Prisma.StockLedgerWhereInput = { itemId, ...(dir === "in" ? { qtyIn: { gt: 0 } } : { qtyOut: { gt: 0 } }) };
  if (refTypes) where.refType = { in: refTypes };
  if (ref.refId) where.refId = ref.refId;
  else where.refNo = ref.refNo ?? "";
  const row = await db.stockLedger.findFirst({ where, orderBy: { id: "asc" }, select: { warehouseId: true } });
  return row?.warehouseId ?? null;
}

/* ───────── balances ───────── */

type SumLike = { qtyIn?: unknown; qtyOut?: unknown } | null | undefined;
const netOf = (sum: SumLike) => r3(Number(sum?.qtyIn ?? 0) - Number(sum?.qtyOut ?? 0));

/** Σ qtyIn − Σ qtyOut of a lot (optionally in one warehouse). */
export async function lotBalance(db: DbClient, lotId: number, warehouseId?: number | null): Promise<number> {
  const agg = await db.lotMovement.aggregate({
    where: { lotId, ...(warehouseId ? { warehouseId } : {}) },
    _sum: { qtyIn: true, qtyOut: true },
  });
  return netOf(agg._sum);
}

/**
 * What a lot can give from one warehouse on `day` without any later balance dropping below zero:
 * min(balance at the end of `day`, every running balance after it). A lot received after the
 * document date therefore offers nothing to it.
 */
export async function issuableOn(db: DbClient, lotId: number, warehouseId: number, day: Date): Promise<number> {
  const rows = await db.lotMovement.findMany({
    where: { lotId, warehouseId },
    select: { date: true, qtyIn: true, qtyOut: true },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  const t = day.getTime();
  let bal = 0;
  let i = 0;
  for (; i < rows.length && rows[i].date.getTime() <= t; i++) bal += Number(rows[i].qtyIn) - Number(rows[i].qtyOut);
  let min = bal;
  for (; i < rows.length; i++) {
    bal += Number(rows[i].qtyIn) - Number(rows[i].qtyOut);
    if (bal < min) min = bal;
  }
  return r3(Math.max(0, min));
}

export async function warehouseBalances(db: DbClient, lotIds: number[]): Promise<Map<number, { warehouseId: number; qty: number }[]>> {
  const out = new Map<number, { warehouseId: number; qty: number }[]>();
  if (!lotIds.length) return out;
  const rows = await db.lotMovement.groupBy({
    by: ["lotId", "warehouseId"],
    where: { lotId: { in: lotIds } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  for (const r of rows) {
    if (!r.lotId || !r.warehouseId) continue;
    const qty = netOf(r._sum);
    if (Math.abs(qty) <= EPS) continue;
    const list = out.get(r.lotId) ?? [];
    list.push({ warehouseId: r.warehouseId, qty });
    out.set(r.lotId, list);
  }
  return out;
}

/**
 * Rewrite the cached balance from the movement ledger (same transaction as the movement):
 * RELEASED ↔ CONSUMED follows the balance; a negative balance aborts the transaction.
 */
export async function syncLotCache(db: DbClient, lotId: number): Promise<{ qtyAvailable: number; status: LotStatus }> {
  const lot = await db.inventoryLot.findUnique({ where: { id: lotId }, select: { lotNo: true, status: true } });
  if (!lot) fail("Lot not found", 404);
  const bal = await lotBalance(db, lotId);
  if (bal < -EPS) fail(`Lot ${lot.lotNo} would go below zero (${bal})`, 409);
  let status: LotStatus = lot.status;
  if (status === "RELEASED" && bal <= EPS) status = "CONSUMED";
  else if (status === "CONSUMED" && bal > EPS) status = "RELEASED";
  const qtyAvailable = Math.max(0, bal);
  await db.inventoryLot.update({ where: { id: lotId }, data: { qtyAvailable, status } });
  return { qtyAvailable, status };
}

/* ───────── movement + status rows ───────── */

type MoveRow = {
  itemId: number; lotId: number; serialId?: number | null; warehouseId: number | null; date: Date; refType: string;
  refId?: number | null; refNo?: string | null; qtyIn?: number; qtyOut?: number; remarks?: string | null; createdById?: number | null;
};

async function writeMoves(db: DbClient, rows: MoveRow[]): Promise<void> {
  if (!rows.length) return;
  await db.lotMovement.createMany({
    data: rows.map((m) => ({
      itemId: m.itemId, lotId: m.lotId, serialId: m.serialId ?? null, warehouseId: m.warehouseId, date: m.date,
      refType: m.refType, refId: m.refId ?? null, refNo: m.refNo ?? null, qtyIn: r3(m.qtyIn ?? 0), qtyOut: r3(m.qtyOut ?? 0),
      remarks: m.remarks ?? null, createdById: m.createdById ?? null,
    })),
  });
}

/** Zero-quantity history row: refType STATUS, refNo "FROM>TO", remarks = reason. */
async function statusEvent(
  db: DbClient, lot: { id: number; itemId: number; warehouseId: number | null }, from: LotStatus, to: LotStatus,
  reason: string | null, user: SessionUser, date: Date = businessDay(),
): Promise<void> {
  await db.lotMovement.create({
    data: {
      itemId: lot.itemId, lotId: lot.id, warehouseId: lot.warehouseId, date, refType: "STATUS", refNo: `${from}>${to}`,
      qtyIn: 0, qtyOut: 0, remarks: reason, createdById: user.id,
    },
  });
}

/* ───────── numbering ───────── */

/** LOT-YYMMDD-NNN from the receipt's IST day; NNN continues after the highest number used that day. */
async function nextLotNo(db: DbClient, day: Date): Promise<string> {
  const prefix = `${lotNoPrefix(day)}-`;
  const rows = await db.inventoryLot.findMany({ where: { lotNo: { startsWith: prefix } }, select: { lotNo: true } });
  let max = 0;
  for (const r of rows) {
    const n = Number(r.lotNo.slice(prefix.length));
    if (Number.isSafeInteger(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

/**
 * A block of auto serial numbers SN-YY-00001… (same sequence key as nextNumber("SN")). Numbers the
 * item already carries (typed in by hand earlier) are skipped, so auto-numbering never collides.
 */
async function serialBlock(db: DbClient, itemId: number, count: number): Promise<string[]> {
  const yy = todayISO().slice(2, 4);
  const key = `SN-${yy}`;
  const out: string[] = [];
  let need = count;
  for (let round = 0; need > 0 && round < 10; round++) {
    const seq = await db.numberSequence.upsert({
      where: { key },
      update: { current: { increment: need } },
      create: { key, current: need },
    });
    const first = seq.current - need + 1;
    const block = Array.from({ length: need }, (_, i) => `SN-${yy}-${String(first + i).padStart(5, "0")}`);
    const taken = new Set<string>();
    for (let i = 0; i < block.length; i += 400) {
      const rows = await db.serialNumber.findMany({ where: { itemId, serialNo: { in: block.slice(i, i + 400) } }, select: { serialNo: true } });
      for (const r of rows) taken.add(r.serialNo);
    }
    const free = block.filter((s) => !taken.has(s));
    out.push(...free);
    need -= free.length;
  }
  if (need > 0) fail("Could not reserve free automatic serial numbers; enter the serial numbers instead", 409);
  return out;
}

async function assertSerialsFree(db: DbClient, item: { id: number; code: string }, serials: string[]): Promise<void> {
  if (!serials.length) return;
  const dups = findDuplicates(serials);
  if (dups.length) fail(`Duplicate serial numbers in this entry: ${listPreview(dups)}`);
  const taken: string[] = [];
  for (let i = 0; i < serials.length; i += 400) {
    const rows = await db.serialNumber.findMany({
      where: { itemId: item.id, serialNo: { in: serials.slice(i, i + 400) } },
      select: { serialNo: true },
    });
    taken.push(...rows.map((r) => r.serialNo));
  }
  if (taken.length) fail(`Serial numbers already exist for ${item.code}: ${listPreview(taken)}`, 409);
}

function checkSerialFormat(serials: string[], tag = ""): void {
  const badFormat = serials.filter((s) => !SERIAL_NO_RE.test(s));
  if (badFormat.length) fail(`${tag}invalid serial number${badFormat.length > 1 ? "s" : ""} ${listPreview(badFormat)} (letters, digits and . _ / # - only)`);
}

/* ───────── lot creation (receipt, opening, production output) ───────── */

const lotEntrySchema = z.object({
  lotNo: text(60),
  supplierLotNo: text(60),
  qty: qtyReq("lot quantity"),
  mfgDate: text(30),
  expiryDate: text(30),
  remarks: text(500),
  serialNos: codeList,
  autoSerials: flag,
});
type LotEntryInput = z.infer<typeof lotEntrySchema>;

type PreparedLot = {
  lotNo: string; supplierLotNo: string | null; qty: number; mfgDate: Date | null; expiryDate: Date | null;
  remarks: string | null; serialNos: string[];
};

/** Validates new lots of one item: quantities, serial lists, mfg / expiry dates and lot-number uniqueness. */
async function prepareLots(
  db: DbClient, item: ItemInfo, entries: LotEntryInput[], receiptDay: Date, opts: { defaultMfg?: Date | null } = {},
): Promise<PreparedLot[]> {
  const out: PreparedLot[] = [];
  const many = entries.length > 1;
  for (const [i, e] of entries.entries()) {
    const tag = many ? `Lot ${i + 1}: ` : "";
    const qty = r3(e.qty);
    if (qty <= 0) fail(`${tag}enter a quantity greater than zero`);
    let serialNos: string[] = [];
    if (item.serialTracked) {
      if (!isWholeNumber(qty)) fail(`${tag}${item.code} is serial-tracked, so the quantity must be a whole number`);
      const units = Math.round(qty);
      serialNos = e.serialNos;
      if (!serialNos.length && e.autoSerials) serialNos = await serialBlock(db, item.id, units);
      if (serialNos.length !== units) fail(`${tag}${units} unit${units === 1 ? "" : "s"} need${units === 1 ? "s" : ""} ${units} serial number${units === 1 ? "" : "s"}; ${serialNos.length} entered`);
      checkSerialFormat(serialNos, tag);
    } else if (e.serialNos.length) {
      fail(`${tag}${item.code} is not serial-tracked; remove the serial numbers`);
    }
    const mfgDate = dayValue(e.mfgDate, "mfg date") ?? opts.defaultMfg ?? null;
    if (mfgDate && mfgDate.getTime() > receiptDay.getTime()) fail(`${tag}the mfg date cannot be after the receipt date (${fmtDate(receiptDay)})`);
    const expiryDate = dayValue(e.expiryDate, "expiry date") ?? expiryFrom(mfgDate, item.shelfLifeDays);
    if (item.shelfLifeDays && !mfgDate && !expiryDate) fail(`${tag}${item.code} has a ${item.shelfLifeDays}-day shelf life: enter the mfg date or the expiry date`);
    if (mfgDate && expiryDate && expiryDate.getTime() <= mfgDate.getTime()) fail(`${tag}the expiry date must be after the mfg date`);
    if (expiryDate && isExpiredOn(expiryDate, receiptDay)) fail(`${tag}the lot had already expired on the receipt date (${fmtDate(receiptDay)})`);
    const lotNo = e.lotNo ? normalizeCode(e.lotNo) : "";
    if (lotNo && !LOT_NO_RE.test(lotNo)) fail(`${tag}invalid lot number "${lotNo}" (letters, digits, space and . _ / # -, up to 60 characters)`);
    out.push({
      lotNo, supplierLotNo: e.supplierLotNo ? normalizeCode(e.supplierLotNo) : null, qty, mfgDate, expiryDate,
      remarks: e.remarks || null, serialNos,
    });
  }
  const dupLots = findDuplicates(out.map((p) => p.lotNo).filter(Boolean));
  if (dupLots.length) fail(`The same lot number is entered twice: ${listPreview(dupLots)}`);
  await assertSerialsFree(db, item, out.flatMap((p) => p.serialNos));
  const explicit = out.map((p) => p.lotNo).filter(Boolean);
  if (explicit.length) {
    const taken = await db.inventoryLot.findMany({ where: { itemId: item.id, lotNo: { in: explicit } }, select: { lotNo: true } });
    if (taken.length) fail(`Lot number${taken.length > 1 ? "s" : ""} already used for ${item.code}: ${listPreview(taken.map((t) => t.lotNo))}`, 409);
  }
  return out;
}

type LotOrigin = {
  status: LotStatus; sourceType: LotSourceType; sourceId: number | null; sourceNo: string | null; warehouseId: number; day: Date;
  grnLineId?: number | null; productionBatchId?: number | null; partyId?: number | null; unitCost?: number | null;
  qualityCheckId?: number | null; moveRefType: string; moveRefId: number | null; moveRefNo: string | null;
  /** Why a lot starts REJECTED (round 3: the decided gate check of its source rejected that quantity). */
  holdReason?: string | null;
  /** Round 3: the decided gate check the starting status comes from (audited with the lot). */
  gateCheckNo?: string | null;
};

export type CreatedLot = { id: number; lotNo: string; status: LotStatus; qty: number; serials: number };

async function insertLot(db: DbClient, item: ItemInfo, p: PreparedLot, o: LotOrigin, user: SessionUser): Promise<CreatedLot> {
  const lotNo = p.lotNo || (await nextLotNo(db, o.day));
  const clash = await db.inventoryLot.findUnique({ where: { itemId_lotNo: { itemId: item.id, lotNo } }, select: { id: true } });
  if (clash) fail(`Lot ${lotNo} already exists for ${item.code}`, 409);
  const lot = await db.inventoryLot.create({
    data: {
      lotNo, itemId: item.id, warehouseId: o.warehouseId, supplierLotNo: p.supplierLotNo, mfgDate: p.mfgDate, expiryDate: p.expiryDate,
      status: o.status, qtyReceived: p.qty, qtyAvailable: 0, unitCost: o.unitCost ?? null, sourceType: o.sourceType,
      sourceId: o.sourceId, sourceNo: o.sourceNo, grnLineId: o.grnLineId ?? null, productionBatchId: o.productionBatchId ?? null,
      partyId: o.partyId ?? null, qualityCheckId: o.qualityCheckId ?? null, remarks: p.remarks, createdById: user.id,
      ...(o.holdReason ? { holdReason: o.holdReason.slice(0, 500) } : {}),
    },
    select: { id: true, lotNo: true },
  });
  const base = {
    itemId: item.id, lotId: lot.id, warehouseId: o.warehouseId, date: o.day, refType: o.moveRefType, refId: o.moveRefId,
    refNo: o.moveRefNo, remarks: p.remarks, createdById: user.id,
  };
  if (p.serialNos.length) {
    await db.serialNumber.createMany({
      data: p.serialNos.map((serialNo) => ({
        serialNo, itemId: item.id, lotId: lot.id, warehouseId: o.warehouseId, status: "IN_STOCK" as const,
        sourceType: o.sourceType, sourceId: o.sourceId, sourceNo: o.sourceNo, createdById: user.id,
      })),
    });
    const serials = await db.serialNumber.findMany({ where: { lotId: lot.id }, select: { id: true }, orderBy: { id: "asc" } });
    await writeMoves(db, serials.map((s) => ({ ...base, serialId: s.id, qtyIn: 1 })));
  } else {
    await writeMoves(db, [{ ...base, qtyIn: p.qty }]);
  }
  const after = await syncLotCache(db, lot.id);
  await audit(user.email, "CREATE", "InventoryLot", lot.id, db, o.gateCheckNo
    ? { userId: user.id, details: { status: o.status, qualityCheck: o.gateCheckNo, qty: p.qty, ...(o.holdReason ? { reason: o.holdReason } : {}) } }
    : undefined);
  return { id: lot.id, lotNo: lot.lotNo, status: after.status, qty: p.qty, serials: p.serialNos.length };
}

/* ───────── POST /lots/receive — lots for an accepted GRN line ───────── */

const receiveSchema = z.object({
  grnLineId: idReq("the GRN line"),
  lots: z.array(lotEntrySchema).min(1, "add at least one lot").max(50, "at most 50 lots at a time"),
});

export async function receiveLotsTx(tx: DbClient, body: unknown, user: SessionUser) {
  requireModule(user, "lots", "write", "record lots");
  requireModule(user, "grn", "write", "record GRN receipts");
  const input = parseInput(receiveSchema, body);
  const line = await tx.grnLine.findUnique({
    where: { id: input.grnLineId },
    select: {
      id: true, grnId: true, itemId: true, qtyAccepted: true, rate: true, warehouseId: true,
      grn: { select: { id: true, number: true, date: true, status: true, partyId: true } },
      item: { select: ITEM_SELECT },
    },
  });
  if (!line) fail("GRN line not found", 404);
  const grn = line.grn;
  if (grn.status !== "ACCEPTED") fail(`GRN ${grn.number} is ${pretty(grn.status)}; record lots once it has been accepted`, 409);
  assertTracked(line.item);
  const accepted = qn(line.qtyAccepted);
  if (accepted <= 0) fail(`Nothing of ${line.item.code} was accepted on GRN ${grn.number}`, 409);
  const received = qn((await tx.inventoryLot.aggregate({ where: { grnLineId: line.id }, _sum: { qtyReceived: true } }))._sum.qtyReceived);
  // A vendor-return GRN put (part of) its accepted quantity back into the lots it left on job work.
  const sameItem = await tx.grnLine.findMany({ where: { grnId: grn.id, itemId: line.itemId }, select: { id: true, grnId: true, itemId: true, qtyAccepted: true } });
  const returned = (await jobworkReturnsByLine(tx, sameItem)).get(line.id)?.qty ?? 0;
  const already = r3(received + returned);
  const day = dayStart(grn.date);
  const prepared = await prepareLots(tx, line.item, input.lots, day);
  const adding = r3(prepared.reduce((s, p) => s + p.qty, 0));
  const uom = uomOf(line.item);
  if (already + adding > accepted + EPS) {
    fail(`Lots for ${line.item.code} on GRN ${grn.number} would total ${r3(already + adding)} ${uom}, but only ${accepted} ${uom} were accepted (${already} ${uom} already in lots${returned > EPS ? `, ${returned} ${uom} of it back from job work` : ""})`);
  }
  const warehouseId = line.warehouseId
    ?? (await ledgerWarehouse(tx, ["GRN"], { refId: grn.id }, line.itemId, "in"))
    ?? (await requireWarehouseId(tx, "WH-RM"));
  // qcRequired items start in quarantine, unless the decided check grn/accept went by (a QC-gate check of
  // the line, or a re-inspection after it) already passed / rejected it.
  const gate = line.item.qcRequired ? await governingGrnCheck(tx, line, grn) : null;
  const starts = initialLotStatuses(line.item, gate, already, prepared.map((p) => p.qty));
  const lots: CreatedLot[] = [];
  for (const [i, p] of prepared.entries()) {
    lots.push(await insertLot(tx, line.item, p, {
      ...starts[i], sourceType: "GRN", sourceId: grn.id, sourceNo: grn.number, warehouseId, day, grnLineId: line.id,
      partyId: grn.partyId, unitCost: line.rate === null ? null : Number(line.rate),
      moveRefType: "GRN", moveRefId: grn.id, moveRefNo: grn.number,
    }, user));
  }
  return { grnId: grn.id, grnLineId: line.id, lots, remaining: r3(accepted - already - adding) };
}

export async function receiveLots(body: unknown, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => receiveLotsTx(tx, body, user), TX_OPTS);
  return ok(result, 201);
}

/* ───────── POST /lots/opening — put existing untracked stock into lots ───────── */

const openingSchema = z.object({
  itemId: idReq("an item"),
  warehouseId: idReq("a warehouse"),
  date: text(30),
  quarantine: flag,
  unitCost: qtyOpt,
  lots: z.array(lotEntrySchema).min(1, "add at least one lot").max(50, "at most 50 lots at a time"),
});

/**
 * Stock ledger on hand vs the lot balances of one item in one warehouse — now, or at the end of `day`
 * (opening lots dated back cover the stock that was outside lots then; later documents are allocated).
 */
export async function untrackedQty(db: DbClient, itemId: number, warehouseId: number, day?: Date | null): Promise<{ ledger: number; lots: number; untracked: number }> {
  const until = day ? { date: { lt: addDays(day, 1) } } : {};
  const ledgerAgg = await db.stockLedger.aggregate({ where: { itemId, warehouseId, ...until }, _sum: { qtyIn: true, qtyOut: true } });
  const lotAgg = await db.lotMovement.aggregate({ where: { itemId, warehouseId, lotId: { not: null }, ...until }, _sum: { qtyIn: true, qtyOut: true } });
  const ledger = netOf(ledgerAgg._sum);
  const lots = netOf(lotAgg._sum);
  return { ledger, lots, untracked: r3(ledger - lots) };
}

export async function openingLotsTx(tx: DbClient, body: unknown, user: SessionUser) {
  requireModule(user, "lots", "write", "record lots");
  const input = parseInput(openingSchema, body);
  const item = await tx.item.findUnique({ where: { id: input.itemId }, select: ITEM_SELECT });
  if (!item) fail("Item not found", 404);
  assertTracked(item);
  const wh = await activeWarehouse(tx, input.warehouseId);
  const today = businessDay();
  const day = dayValue(input.date, "date") ?? today;
  if (day.getTime() > today.getTime()) fail("The opening date cannot be in the future");
  if (input.unitCost !== null && input.unitCost < 0) fail("unitCost: cannot be negative");
  const prepared = await prepareLots(tx, item, input.lots, day);
  const adding = r3(prepared.reduce((s, p) => s + p.qty, 0));
  const bal = await untrackedQty(tx, item.id, wh.id, day);
  const uom = uomOf(item);
  if (adding > bal.untracked + EPS) {
    fail(`Only ${Math.max(0, bal.untracked)} ${uom} of ${item.code} in ${wh.code} was outside lots on ${fmtDate(day)} (stock ${bal.ledger} ${uom}, in lots ${bal.lots} ${uom})`);
  }
  const status: LotStatus = input.quarantine ? "QUARANTINE" : "RELEASED";
  const unitCost = input.unitCost ?? (item.standardCost === null ? null : Number(item.standardCost));
  const lots: CreatedLot[] = [];
  for (const p of prepared) {
    lots.push(await insertLot(tx, item, p, {
      status, sourceType: "OPENING", sourceId: null, sourceNo: "OPENING", warehouseId: wh.id, day, unitCost,
      moveRefType: "OPENING", moveRefId: null, moveRefNo: "OPENING",
    }, user));
  }
  return { itemId: item.id, warehouseId: wh.id, lots };
}

export async function openingLots(body: unknown, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => openingLotsTx(tx, body, user), TX_OPTS);
  return ok(result, 201);
}

/* ───────── using lots (allocation, consumption, adjustment) ───────── */

const LOT_USE_SELECT = {
  id: true, lotNo: true, itemId: true, status: true, expiryDate: true, holdReason: true, warehouseId: true,
  item: { select: ITEM_SELECT },
} satisfies Prisma.InventoryLotSelect;

/** Only released, unexpired lots may be issued, consumed or dispatched. */
function assertUsable(lot: { lotNo: string; status: LotStatus; expiryDate: Date | null; holdReason: string | null }, day: Date): void {
  if (lot.status === "QUARANTINE") fail(`Lot ${lot.lotNo} is in quarantine (awaiting quality release) and cannot be used`, 409);
  if (lot.status === "ON_HOLD") fail(`Lot ${lot.lotNo} is on hold${lot.holdReason ? `: ${lot.holdReason}` : ""}`, 409);
  if (lot.status === "REJECTED") fail(`Lot ${lot.lotNo} was rejected and cannot be used`, 409);
  if (lot.status === "EXPIRED") fail(`Lot ${lot.lotNo} has expired${lot.expiryDate ? ` (${fmtDate(lot.expiryDate)})` : ""}`, 409);
  if (isExpiredOn(lot.expiryDate, day)) fail(`Lot ${lot.lotNo} expired on ${fmtDate(lot.expiryDate)} and cannot be used on ${fmtDate(day)}`, 409);
}

type TakeInput = {
  lot: { id: number; lotNo: string; itemId: number }; warehouseId: number; day: Date; qty: number; serialIds: number[];
  refType: string; refId: number | null; refNo: string | null; serialStatus: SerialStatus; partyId: number | null;
  dispatchedAt?: Date | null; warrantyUntil?: Date | null; remarks: string | null;
};

/** OUT of a lot in one warehouse, checked against what the lot holds on that date; serial lots move per serial. */
async function takeFromLot(db: DbClient, t: TakeInput, user: SessionUser): Promise<void> {
  const available = await issuableOn(db, t.lot.id, t.warehouseId, t.day);
  if (t.qty > available + EPS) {
    fail(`Lot ${t.lot.lotNo} has only ${available} available in ${await warehouseCode(db, t.warehouseId)} on ${fmtDate(t.day)}`, 409);
  }
  const serialCount = await db.serialNumber.count({ where: { lotId: t.lot.id } });
  const base = {
    itemId: t.lot.itemId, lotId: t.lot.id, warehouseId: t.warehouseId, date: t.day, refType: t.refType, refId: t.refId,
    refNo: t.refNo, remarks: t.remarks, createdById: user.id,
  };
  if (serialCount > 0) {
    if (!isWholeNumber(t.qty)) fail(`Lot ${t.lot.lotNo} is serial-tracked: use whole units`);
    const ids = [...new Set(t.serialIds)];
    const units = Math.round(t.qty);
    if (ids.length !== units) fail(`Lot ${t.lot.lotNo}: select ${units} serial number${units === 1 ? "" : "s"} (${ids.length} selected)`);
    const claimed = await db.serialNumber.updateMany({
      where: { id: { in: ids }, lotId: t.lot.id, status: "IN_STOCK", warehouseId: t.warehouseId },
      data: {
        status: t.serialStatus, warehouseId: null, partyId: t.partyId,
        ...(t.dispatchedAt !== undefined ? { dispatchedAt: t.dispatchedAt } : {}),
        ...(t.warrantyUntil !== undefined ? { warrantyUntil: t.warrantyUntil } : {}),
      },
    });
    if (claimed.count !== ids.length) {
      fail(`Some selected serials of lot ${t.lot.lotNo} are not in stock in ${await warehouseCode(db, t.warehouseId)}; refresh and select again`, 409);
    }
    await writeMoves(db, ids.map((serialId) => ({ ...base, serialId, qtyOut: 1 })));
  } else {
    if (t.serialIds.length) fail(`Lot ${t.lot.lotNo} has no serial numbers; enter a quantity only`);
    await writeMoves(db, [{ ...base, qtyOut: t.qty }]);
  }
  if ((await lotBalance(db, t.lot.id, t.warehouseId)) < -EPS) fail(`Lot ${t.lot.lotNo} would go below zero in this warehouse`, 409);
  await syncLotCache(db, t.lot.id);
}

/** Σ out − Σ in of lot movements on one document for one item (optionally in one warehouse). */
async function netOutOnRef(db: DbClient, refType: string, refId: number, itemId: number, warehouseId?: number | null): Promise<number> {
  const agg = await db.lotMovement.aggregate({
    where: { refType, refId, itemId, lotId: { not: null }, ...(warehouseId ? { warehouseId } : {}) },
    _sum: { qtyIn: true, qtyOut: true },
  });
  return r3(-netOf(agg._sum));
}

/** parent (input) → child (output) with a cycle check; repeated links add up. */
async function linkGenealogy(
  db: DbClient, parentLotId: number, childLotId: number, qty: number, productionBatchId: number | null, jobcardId: number | null,
): Promise<void> {
  if (parentLotId === childLotId) fail("A lot cannot be made from itself");
  const seen = new Set<number>([parentLotId]);
  let frontier = [parentLotId];
  while (frontier.length) {
    const edges = await db.lotGenealogy.findMany({ where: { childLotId: { in: frontier } }, select: { parentLotId: true } });
    const next: number[] = [];
    for (const e of edges) {
      if (e.parentLotId === childLotId) fail("This link would make the output lot its own ancestor");
      if (!seen.has(e.parentLotId)) {
        seen.add(e.parentLotId);
        next.push(e.parentLotId);
      }
    }
    frontier = next;
  }
  await db.lotGenealogy.upsert({
    where: { parentLotId_childLotId: { parentLotId, childLotId } },
    create: { parentLotId, childLotId, qty, productionBatchId, jobcardId },
    update: { qty: { increment: qty } },
  });
}

/** Lots made (directly or further down) from this lot. */
async function descendantLotIds(db: DbClient, lotId: number): Promise<number[]> {
  const seen = new Set<number>([lotId]);
  const out: number[] = [];
  let frontier = [lotId];
  while (frontier.length) {
    const edges = await db.lotGenealogy.findMany({ where: { parentLotId: { in: frontier } }, select: { childLotId: true } });
    const next: number[] = [];
    for (const e of edges) {
      if (seen.has(e.childLotId)) continue;
      seen.add(e.childLotId);
      out.push(e.childLotId);
      next.push(e.childLotId);
    }
    frontier = next;
  }
  return out;
}

/** Net quantity of each lot consumed by a production batch (PRODUCTION_CONSUME movements). */
async function batchConsumption(db: DbClient, batchId: number): Promise<{ lotId: number; qty: number }[]> {
  const rows = await db.lotMovement.groupBy({
    by: ["lotId"],
    where: { refType: "PRODUCTION_CONSUME", refId: batchId, lotId: { not: null } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  return rows
    .map((r) => ({ lotId: r.lotId as number, qty: r3(-netOf(r._sum)) }))
    .filter((r) => r.lotId && r.qty > EPS);
}

/* ───────── POST /lots/produce — output lot + consumed lots of a completed batch ───────── */

const produceSchema = z.object({
  batchId: idReq("a production batch"),
  output: z.object({
    lotId: idOpt,
    lotNo: text(60),
    supplierLotNo: text(60),
    qty: qtyOpt,
    mfgDate: text(30),
    expiryDate: text(30),
    remarks: text(500),
    serialNos: codeList,
    autoSerials: flag,
  }).nullable().optional(),
  consumed: z.array(z.object({
    lotId: idReq("a consumed lot"),
    qty: qtyReq("consumed quantity"),
    warehouseId: idOpt,
    serialIds: idList,
  })).max(200, "at most 200 consumed lots at a time").optional().transform((v) => v ?? []),
});

export async function produceLotsTx(tx: DbClient, body: unknown, user: SessionUser) {
  requireModule(user, "lots", "write", "record lots");
  requireModule(user, "production", "write", "record production");
  const input = parseInput(produceSchema, body);
  const batch = await tx.productionBatch.findUnique({
    where: { id: input.batchId },
    select: {
      id: true, number: true, date: true, status: true, completedAt: true, itemId: true, qtyProduced: true, jobcardId: true,
      finishedWarehouseId: true, item: { select: ITEM_SELECT },
      jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } },
      materials: { select: { itemId: true, qtyConsumed: true, warehouseId: true } },
    },
  });
  if (!batch) fail("Production batch not found", 404);
  await throwDenied(await productionBatchAccessError(user, batch, tx));
  if (batch.status !== "COMPLETED") fail(`Production batch ${batch.number} is ${pretty(batch.status)}; record lots once it is completed`, 409);
  const day = dayStart(batch.completedAt ?? batch.date);

  let outputLot: { id: number; lotNo: string } | null = null;
  let outputCreated: CreatedLot | null = null;
  const out = input.output;
  if (out?.lotId) {
    const existing = await tx.inventoryLot.findUnique({
      where: { id: out.lotId },
      select: { id: true, lotNo: true, productionBatchId: true, itemId: true },
    });
    if (!existing || existing.productionBatchId !== batch.id || existing.itemId !== batch.itemId) fail("The selected output lot does not belong to this batch");
    outputLot = { id: existing.id, lotNo: existing.lotNo };
  } else if (out && out.qty !== null && out.qty !== 0) {
    assertTracked(batch.item);
    const prepared = await prepareLots(tx, batch.item, [{ ...out, qty: out.qty }], day, { defaultMfg: day });
    // Output the QC gate already sent to rework / scrap has left the store: it cannot go into lots.
    const disposed = qn((await tx.stockLedger.aggregate({
      where: { refId: batch.id, itemId: batch.itemId, refType: { in: ["QC_REWORK_OUT", "QC_SCRAP_OUT"] } },
      _sum: { qtyOut: true },
    }))._sum.qtyOut);
    const produced = r3(qn(batch.qtyProduced) - disposed);
    const already = qn((await tx.inventoryLot.aggregate({
      where: { productionBatchId: batch.id, itemId: batch.itemId, sourceType: "PRODUCTION" },
      _sum: { qtyReceived: true },
    }))._sum.qtyReceived);
    const uom = uomOf(batch.item);
    if (already + prepared[0].qty > produced + EPS) {
      fail(`Output lots for ${batch.number} would total ${r3(already + prepared[0].qty)} ${uom}, but the batch produced ${produced} ${uom}${disposed > EPS ? ` after ${disposed} ${uom} went to QC rework / scrap` : ""} (${already} ${uom} already in lots)`);
    }
    const warehouseId = batch.finishedWarehouseId
      ?? (await ledgerWarehouse(tx, ["PRODUCTION_IN", "PRODUCTION_REWORK_IN"], { refId: batch.id }, batch.itemId, "in"))
      ?? (await requireWarehouseId(tx, "WH-FG"));
    // qcRequired output starts in quarantine, unless the batch's decided final QC-gate check already settled it.
    const gate = batch.item.qcRequired
      ? await governingGateCheck(tx, { productionBatchId: batch.id, OR: [{ stage: "FINAL" }, { stage: null }] }, batch.item)
      : null;
    const [start] = initialLotStatuses(batch.item, gate, already, [prepared[0].qty]);
    outputCreated = await insertLot(tx, batch.item, prepared[0], {
      ...start, sourceType: "PRODUCTION", sourceId: batch.id,
      sourceNo: batch.number, warehouseId, day, productionBatchId: batch.id, unitCost: null,
      moveRefType: "PRODUCTION_OUTPUT", moveRefId: batch.id, moveRefNo: batch.number,
    }, user);
    outputLot = { id: outputCreated.id, lotNo: outputCreated.lotNo };
  }
  if (!outputLot && !input.consumed.length) fail("Enter the output lot or at least one consumed lot");
  if (outputCreated) {
    // Consumption recorded before the batch had an output lot goes into the first output lot made.
    const linked = new Set((await tx.lotGenealogy.findMany({ where: { productionBatchId: batch.id }, select: { parentLotId: true } })).map((e) => e.parentLotId));
    for (const u of await batchConsumption(tx, batch.id)) {
      if (!linked.has(u.lotId) && u.lotId !== outputCreated.id) await linkGenealogy(tx, u.lotId, outputCreated.id, u.qty, batch.id, batch.jobcardId);
    }
  }
  // Consumption alone is linked to the batch's output lot when it has exactly one.
  let linkTo = outputLot;
  if (!linkTo && input.consumed.length) {
    const outs = await tx.inventoryLot.findMany({
      where: { productionBatchId: batch.id, itemId: batch.itemId, sourceType: "PRODUCTION" },
      select: { id: true, lotNo: true },
      orderBy: { id: "asc" },
    });
    if (outs.length === 1) linkTo = outs[0];
    else if (outs.length > 1) fail(`${batch.number} has ${outs.length} output lots (${listPreview(outs.map((o) => o.lotNo))}); pick the output lot these materials went into`);
  }

  const materialQty = new Map<number, number>();
  const materialWh = new Map<number, number>();
  // What each material item was consumed from, per warehouse (0 = a material line without a store).
  const consumedFrom = new Map<number, Map<number, number>>();
  for (const m of batch.materials) {
    materialQty.set(m.itemId, r3((materialQty.get(m.itemId) ?? 0) + Number(m.qtyConsumed)));
    if (m.warehouseId && !materialWh.has(m.itemId)) materialWh.set(m.itemId, m.warehouseId);
    const per = consumedFrom.get(m.itemId) ?? new Map<number, number>();
    per.set(m.warehouseId ?? 0, r3((per.get(m.warehouseId ?? 0) ?? 0) + Number(m.qtyConsumed)));
    consumedFrom.set(m.itemId, per);
  }
  const consumed: { lotId: number; lotNo: string; qty: number }[] = [];
  for (const [i, c] of input.consumed.entries()) {
    const tag = `Consumed lot ${i + 1}: `;
    const q = r3(c.qty);
    if (q <= 0) fail(`${tag}enter a quantity greater than zero`);
    const lot = await tx.inventoryLot.findUnique({ where: { id: c.lotId }, select: LOT_USE_SELECT });
    if (!lot) fail(`${tag}lot not found`, 404);
    if (!materialQty.has(lot.itemId)) fail(`${tag}${lot.item.code} is not a material of ${batch.number}`);
    if (linkTo && lot.id === linkTo.id) fail(`${tag}a lot cannot be consumed into itself`);
    assertUsable(lot, day);
    const warehouseId = c.warehouseId
      ?? materialWh.get(lot.itemId)
      ?? (await ledgerWarehouse(tx, ["PRODUCTION_CONSUME", "PRODUCTION_REWORK_CONSUME"], { refId: batch.id }, lot.itemId, "out"))
      ?? (await requireWarehouseId(tx, "WH-RM"));
    const uom = uomOf(lot.item);
    // The lot quantity must leave the store the batch actually consumed the material from, or the
    // lot balances drift away from the stock ledger (one store over, the other under).
    const per = consumedFrom.get(lot.itemId);
    const perStore = per && !per.has(0) ? per : null;
    if (perStore && !perStore.has(warehouseId)) {
      const stores = await Promise.all([...perStore.keys()].map((w) => warehouseCode(tx, w)));
      fail(`${tag}${batch.number} consumed ${lot.item.code} from ${stores.join(", ")}, not ${await warehouseCode(tx, warehouseId)}; pick a lot held there`);
    }
    const cap = perStore ? perStore.get(warehouseId) ?? 0 : materialQty.get(lot.itemId) ?? 0;
    const used = await netOutOnRef(tx, "PRODUCTION_CONSUME", batch.id, lot.itemId, perStore ? warehouseId : null);
    if (used + q > cap + EPS) {
      const from = perStore && perStore.size > 1 ? ` from ${await warehouseCode(tx, warehouseId)}` : "";
      fail(`${tag}${lot.item.code} lots would total ${r3(used + q)} ${uom}, but ${batch.number} consumed ${cap} ${uom}${from} (${used} ${uom} already recorded)`);
    }
    await takeFromLot(tx, {
      lot, warehouseId, day, qty: q, serialIds: c.serialIds, refType: "PRODUCTION_CONSUME", refId: batch.id, refNo: batch.number,
      serialStatus: "ISSUED", partyId: null, remarks: linkTo ? `Made into lot ${linkTo.lotNo}` : null,
    }, user);
    if (linkTo) await linkGenealogy(tx, lot.id, linkTo.id, q, batch.id, batch.jobcardId);
    await audit(user.email, "CONSUME", "InventoryLot", lot.id, tx);
    consumed.push({ lotId: lot.id, lotNo: lot.lotNo, qty: q });
  }
  return { batchId: batch.id, outputLot: outputLot ?? linkTo, outputCreated, consumed };
}

export async function produceLots(body: unknown, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => produceLotsTx(tx, body, user), TX_OPTS);
  return ok(result, 201);
}

/* ───────── panels on the GRN and production batch pages ───────── */

async function warehouseIdByCode(db: DbClient, code: string): Promise<number | null> {
  return (await db.warehouse.findUnique({ where: { code }, select: { id: true } }))?.id ?? null;
}

export type GrnLotLine = {
  grnLineId: number; itemId: number; itemCode: string; itemName: string; uom: string; serialTracked: boolean;
  shelfLifeDays: number | null; qcRequired: boolean; received: number; accepted: number; lotted: number; remaining: number;
  warehouseCode: string;
  /** Lots of the line: those received on it, then those its job-work material went back into (jobworkReturn). */
  lots: { id: number; lotNo: string; supplierLotNo: string | null; qty: number; available: number; status: string; serials: number; expiryDate: string | null; jobworkReturn: boolean }[];
};
export type GrnLotView = { grnId: number; grnNo: string; status: string; day: string; supplier: string; nextLotNo: string; lines: GrnLotLine[] };

/** Lot- / serial-tracked lines of a GRN with the lots recorded against each. */
export async function grnLotView(grnId: number, db: DbClient = prisma): Promise<GrnLotView | null> {
  const grn = await db.gRN.findUnique({
    where: { id: grnId },
    select: {
      id: true, number: true, date: true, status: true, party: { select: { name: true } },
      lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true, qtyAccepted: true, warehouseId: true } },
    },
  });
  if (!grn) return null;
  const day = dayStart(grn.date);
  const items = await trackedItems(db, grn.lines.map((l) => l.itemId));
  const tracked = grn.lines.filter((l) => items.has(l.itemId));
  const lots = tracked.length ? await db.inventoryLot.findMany({
    where: { grnLineId: { in: tracked.map((l) => l.id) } },
    orderBy: { id: "asc" },
    select: {
      id: true, lotNo: true, supplierLotNo: true, qtyReceived: true, qtyAvailable: true, status: true, expiryDate: true, grnLineId: true,
      _count: { select: { serials: true } },
    },
  }) : [];
  const fallback = await warehouseIdByCode(db, "WH-RM");
  // Job-work material back from the vendor went into the lots it left from, not into new lots.
  const backs = grn.status === "ACCEPTED"
    ? await jobworkReturnsByLine(db, tracked.map((l) => ({ id: l.id, grnId: grn.id, itemId: l.itemId, qtyAccepted: l.qtyAccepted })))
    : new Map<number, JobworkBack>();
  const backLotIds = [...new Set([...backs.values()].flatMap((b) => b.lots.map((x) => x.lotId)))];
  const backLots = new Map((backLotIds.length ? await db.inventoryLot.findMany({
    where: { id: { in: backLotIds } },
    select: { id: true, supplierLotNo: true, qtyAvailable: true, status: true, expiryDate: true, _count: { select: { serials: true } } },
  }) : []).map((x) => [x.id, x]));
  const lines: GrnLotLine[] = [];
  for (const l of tracked) {
    const item = items.get(l.itemId)!;
    const mine = lots.filter((x) => x.grnLineId === l.id);
    const back = backs.get(l.id);
    const lotted = r3(mine.reduce((sum, x) => sum + qn(x.qtyReceived), 0) + (back?.qty ?? 0));
    const accepted = grn.status === "ACCEPTED" ? qn(l.qtyAccepted) : 0;
    const whId = l.warehouseId ?? (await ledgerWarehouse(db, ["GRN"], { refId: grn.id }, l.itemId, "in")) ?? fallback;
    lines.push({
      grnLineId: l.id, itemId: item.id, itemCode: item.code, itemName: item.name, uom: uomOf(item), serialTracked: item.serialTracked,
      shelfLifeDays: item.shelfLifeDays, qcRequired: item.qcRequired, received: qn(l.qty), accepted, lotted,
      remaining: r3(Math.max(0, accepted - lotted)), warehouseCode: await warehouseCode(db, whId),
      lots: [
        ...mine.map((x) => ({
          id: x.id, lotNo: x.lotNo, supplierLotNo: x.supplierLotNo, qty: qn(x.qtyReceived), available: qn(x.qtyAvailable), status: x.status,
          serials: x._count.serials, expiryDate: iso(x.expiryDate), jobworkReturn: false,
        })),
        ...(back?.lots ?? []).map((b) => {
          const x = backLots.get(b.lotId);
          return {
            id: b.lotId, lotNo: b.lotNo, supplierLotNo: x?.supplierLotNo ?? null, qty: b.qty, available: qn(x?.qtyAvailable), status: x?.status ?? "RELEASED",
            serials: x?._count.serials ?? 0, expiryDate: iso(x?.expiryDate), jobworkReturn: true,
          };
        }),
      ],
    });
  }
  return {
    grnId: grn.id, grnNo: grn.number, status: grn.status, day: todayISO(day), supplier: grn.party.name,
    nextLotNo: await nextLotNo(db, day), lines,
  };
}

export type ProductionLotView = {
  batchId: number; batchNo: string; status: string; day: string;
  output: null | {
    itemId: number; itemCode: string; itemName: string; uom: string; serialTracked: boolean; shelfLifeDays: number | null;
    qcRequired: boolean; produced: number; lotted: number; remaining: number; warehouseCode: string; nextLotNo: string;
    lots: { id: number; lotNo: string; qty: number; available: number; status: string; serials: number; inputs: number }[];
  };
  materials: {
    /** itemId:warehouseId — one row per material item and consumption store. */
    key: string;
    itemId: number; itemCode: string; itemName: string; uom: string; serialTracked: boolean; consumed: number; recorded: number;
    remaining: number; warehouseId: number | null; warehouseCode: string;
    lots: { lotId: number; lotNo: string; qty: number }[];
    candidates: (LotCandidate & { suggested: number })[];
  }[];
};

/** A batch's output lots and the component lots it consumed, with FEFO candidates for what is still unrecorded. */
export async function productionLotView(batchId: number, user: SessionUser, db: DbClient = prisma): Promise<ProductionLotView | null> {
  if (!can(user.role, "lots", "read")) return null;
  const batch = await db.productionBatch.findUnique({
    where: { id: batchId },
    select: {
      id: true, number: true, date: true, status: true, completedAt: true, itemId: true, qtyProduced: true, finishedWarehouseId: true,
      jobcardId: true, item: { select: ITEM_SELECT },
      jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } },
      materials: { orderBy: { id: "asc" }, select: { itemId: true, qtyConsumed: true, warehouseId: true } },
    },
  });
  if (!batch) return null;
  if (await productionBatchAccessError(user, batch, db)) return null;
  const day = dayStart(batch.completedAt ?? batch.date);
  const fgTracked = batch.item.type !== "SERVICE" && isTracked(batch.item);
  let output: ProductionLotView["output"] = null;
  if (fgTracked) {
    const outs = await db.inventoryLot.findMany({
      where: { productionBatchId: batch.id, itemId: batch.itemId, sourceType: "PRODUCTION" },
      orderBy: { id: "asc" },
      select: { id: true, lotNo: true, qtyReceived: true, qtyAvailable: true, status: true, _count: { select: { serials: true, producedFrom: true } } },
    });
    const lotted = r3(outs.reduce((sum, o) => sum + qn(o.qtyReceived), 0));
    const produced = batch.status === "COMPLETED" ? qn(batch.qtyProduced) : 0;
    const whId = batch.finishedWarehouseId
      ?? (await ledgerWarehouse(db, ["PRODUCTION_IN", "PRODUCTION_REWORK_IN"], { refId: batch.id }, batch.itemId, "in"))
      ?? (await warehouseIdByCode(db, "WH-FG"));
    output = {
      itemId: batch.item.id, itemCode: batch.item.code, itemName: batch.item.name, uom: uomOf(batch.item),
      serialTracked: batch.item.serialTracked, shelfLifeDays: batch.item.shelfLifeDays, qcRequired: batch.item.qcRequired,
      produced, lotted, remaining: r3(Math.max(0, produced - lotted)), warehouseCode: await warehouseCode(db, whId),
      nextLotNo: await nextLotNo(db, day),
      lots: outs.map((o) => ({
        id: o.id, lotNo: o.lotNo, qty: qn(o.qtyReceived), available: qn(o.qtyAvailable), status: o.status,
        serials: o._count.serials, inputs: o._count.producedFrom,
      })),
    };
  }
  // What each material item was consumed from, per store (0 = a material line without a store). When
  // every line of an item names its store, the item gets one row per store, so each part is picked
  // from lots held where the batch took it (produceLotsTx enforces the same split).
  const perItem = new Map<number, Map<number, number>>();
  for (const m of batch.materials) {
    const per = perItem.get(m.itemId) ?? new Map<number, number>();
    per.set(m.warehouseId ?? 0, r3((per.get(m.warehouseId ?? 0) ?? 0) + Number(m.qtyConsumed)));
    perItem.set(m.itemId, per);
  }
  const items = await trackedItems(db, [...perItem.keys()]);
  const consumedRows = await db.lotMovement.groupBy({
    by: ["lotId", "itemId", "warehouseId"],
    where: { refType: "PRODUCTION_CONSUME", refId: batch.id, lotId: { not: null } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const lotNos = new Map((await db.inventoryLot.findMany({
    where: { id: { in: [...new Set(consumedRows.map((r) => r.lotId as number))] } },
    select: { id: true, lotNo: true },
  })).map((l) => [l.id, l.lotNo]));
  const fallback = await warehouseIdByCode(db, "WH-RM");
  const materials: ProductionLotView["materials"] = [];
  for (const [itemId, per] of perItem) {
    const item = items.get(itemId);
    if (!item) continue;
    const split = !per.has(0);
    const rows: [number | null, number][] = split ? [...per.entries()] : [[null, r3([...per.values()].reduce((s, v) => s + v, 0))]];
    for (const [storeId, consumed] of rows) {
      const byLot = new Map<number, number>();
      for (const r of consumedRows) {
        if (r.itemId !== itemId || !r.lotId || (storeId !== null && r.warehouseId !== storeId)) continue;
        byLot.set(r.lotId, r3((byLot.get(r.lotId) ?? 0) - netOf(r._sum)));
      }
      const lots = [...byLot]
        .map(([lotId, q]) => ({ lotId, lotNo: lotNos.get(lotId) ?? `#${lotId}`, qty: q }))
        .filter((r) => r.qty > EPS);
      const recorded = r3(lots.reduce((sum, r) => sum + r.qty, 0));
      const remaining = r3(Math.max(0, consumed - recorded));
      const whId = storeId
        ?? [...per.keys()].find((w) => w !== 0)
        ?? (await ledgerWarehouse(db, ["PRODUCTION_CONSUME", "PRODUCTION_REWORK_CONSUME"], { refId: batch.id }, itemId, "out"))
        ?? fallback;
      let candidates: (LotCandidate & { suggested: number })[] = [];
      if (whId && batch.status === "COMPLETED") {
        const list = await lotCandidates(db, itemId, whId, day);
        const picks = fefoSuggest(
          list.filter((c) => c.pickable).map((c) => ({ id: c.lotId, status: c.status, expiryDate: c.expiryDate, receivedAt: c.receivedAt, available: c.available })),
          remaining,
          day,
        );
        const suggested = new Map(picks.map((p) => [p.lot.id, p.qty]));
        candidates = list.map((c) => ({ ...c, suggested: suggested.get(c.lotId) ?? 0 }));
      }
      materials.push({
        key: `${itemId}:${storeId ?? 0}`,
        itemId, itemCode: item.code, itemName: item.name, uom: uomOf(item), serialTracked: item.serialTracked, consumed, recorded,
        remaining, warehouseId: whId, warehouseCode: await warehouseCode(db, whId), lots, candidates,
      });
    }
  }
  return { batchId: batch.id, batchNo: batch.number, status: batch.status, day: todayISO(day), output, materials };
}

/* ───────── allocation documents (issue slip, dispatch, delivery challan, service call) ───────── */

export type AllocLine = {
  key: string; itemId: number; itemCode: string; itemName: string; uom: string; serialTracked: boolean;
  warehouseId: number; warehouseCode: string; date: Date; required: number; allocated: number; remaining: number; over: number;
  allocations: { lotId: number; lotNo: string; qty: number; serials: { id: number; serialNo: string }[] }[];
  /** First day a lot of this item entered this warehouse; lines dated earlier predate lot tracking. */
  trackedSince: Date | null;
};

export type AllocDoc = {
  refType: AllocRefType; refId: number; refNo: string; date: Date; status: string; partyId: number | null; partyName: string | null;
  href: string; allocatable: boolean; blockedReason: string | null; lines: AllocLine[];
};

type Req = { itemId: number; warehouseId: number; qty: number; date: Date };
type DocReqs = { head: Omit<AllocDoc, "lines">; reqs: Req[]; items: Map<number, ItemInfo> };

const DISPATCH_MOVED: DispatchStatus[] = ["DISPATCHED", "DELIVERED"];
const DLC_MOVED: DeliveryChallanStatus[] = ["ISSUED", "PARTIALLY_RETURNED", "RETURNED", "CLOSED", "INVOICED"];

async function issueSlipReqs(db: DbClient, refId: number, user: SessionUser): Promise<DocReqs> {
  const scope = await issueSlipWhereForUser(user, db);
  const slip = await db.issueSlip.findFirst({
    where: { AND: [{ id: refId }, scope] },
    select: { id: true, number: true, date: true, status: true, warehouseId: true, lines: { select: { itemId: true, qty: true } } },
  });
  if (!slip) fail("Issue slip not found", 404);
  const day = dayStart(slip.date);
  const cancelled = slip.status === "CANCELLED";
  const items = await trackedItems(db, slip.lines.map((l) => l.itemId));
  const reqs: Req[] = [];
  // A cancelled slip needs no lot: whatever is still allocated to it shows as over, to be returned.
  for (const l of slip.lines) if (items.has(l.itemId)) reqs.push({ itemId: l.itemId, warehouseId: slip.warehouseId, qty: cancelled ? 0 : Number(l.qty), date: day });
  if (slip.status === "CONSUMED" && reqs.length) {
    // unused material that came back to the store on consumption no longer needs a lot
    const back = await db.stockLedger.groupBy({
      by: ["itemId"],
      where: { refType: "ISSUE_SLIP_RETURN", refId: slip.id, itemId: { in: [...items.keys()] } },
      _sum: { qtyIn: true },
    });
    for (const b of back) reqs.push({ itemId: b.itemId, warehouseId: slip.warehouseId, qty: -Number(b._sum.qtyIn ?? 0), date: day });
  }
  return {
    head: {
      refType: "ISSUE_SLIP", refId: slip.id, refNo: slip.number, date: day, status: slip.status, partyId: null, partyName: null,
      href: `/issue-slips/${slip.id}`, allocatable: !cancelled,
      blockedReason: cancelled ? `Issue slip ${slip.number} is cancelled; return any lots still allocated to it` : null,
    },
    reqs, items,
  };
}

async function dispatchReqs(db: DbClient, refId: number): Promise<DocReqs> {
  const dc = await db.dispatchChallan.findUnique({
    where: { id: refId },
    select: {
      id: true, number: true, date: true, status: true, warehouseId: true, partyId: true, party: { select: { name: true } },
      lines: { select: { itemId: true, qty: true, warehouseId: true } },
    },
  });
  if (!dc) fail("Dispatch challan not found", 404);
  const day = dayStart(dc.date);
  const moved = DISPATCH_MOVED.includes(dc.status);
  const cancelled = dc.status === "CANCELLED";
  const items = await trackedItems(db, dc.lines.map((l) => l.itemId));
  const reqs: Req[] = [];
  for (const l of dc.lines) {
    const item = items.get(l.itemId);
    if (!item) continue;
    const warehouseId = l.warehouseId
      ?? (await ledgerWarehouse(db, ["DISPATCH"], { refId: dc.id }, l.itemId, "out"))
      ?? dc.warehouseId
      ?? (await dispatchWarehouseForItemType(item.type, db, null)).id;
    // cancelling a dispatched challan puts the stock back: its lots are owed back too
    reqs.push({ itemId: l.itemId, warehouseId, qty: cancelled ? 0 : Number(l.qty), date: day });
  }
  return {
    head: {
      refType: "DISPATCH", refId: dc.id, refNo: dc.number, date: day, status: dc.status, partyId: dc.partyId, partyName: dc.party.name,
      href: `/dispatch/${dc.id}`, allocatable: moved,
      blockedReason: moved ? null : cancelled
        ? `Dispatch ${dc.number} is cancelled; return any lots still allocated to it`
        : `Dispatch ${dc.number} is still a draft; allocate lots once it has been dispatched`,
    },
    reqs, items,
  };
}

async function dlcReqs(db: DbClient, refId: number): Promise<DocReqs> {
  const dc = await db.deliveryChallan.findUnique({
    where: { id: refId },
    select: {
      id: true, number: true, date: true, status: true, warehouseId: true, partyId: true, party: { select: { name: true } },
      lines: { select: { itemId: true, qty: true, returnedQty: true } },
    },
  });
  if (!dc) fail("Delivery challan not found", 404);
  const day = dayStart(dc.date);
  const moved = DLC_MOVED.includes(dc.status);
  const cancelled = dc.status === "CANCELLED";
  const items = await trackedItems(db, dc.lines.map((l) => l.itemId));
  const reqs: Req[] = [];
  for (const l of dc.lines) {
    if (!l.itemId || !items.has(l.itemId)) continue;
    const warehouseId = dc.warehouseId
      ?? (await ledgerWarehouse(db, ["DLC"], { refId: dc.id }, l.itemId, "out"))
      ?? (await requireWarehouseId(db, "WH-MAIN"));
    reqs.push({ itemId: l.itemId, warehouseId, qty: cancelled ? 0 : Number(l.qty) - Number(l.returnedQty), date: day });
  }
  return {
    head: {
      refType: "DLC", refId: dc.id, refNo: dc.number, date: day, status: dc.status, partyId: dc.partyId, partyName: dc.party.name,
      href: `/delivery-challans/${dc.id}`, allocatable: moved,
      blockedReason: moved ? null : cancelled
        ? `Delivery challan ${dc.number} is cancelled; return any lots still allocated to it`
        : `Delivery challan ${dc.number} is still a draft; allocate lots once it has been issued`,
    },
    reqs, items,
  };
}

async function serviceReqs(db: DbClient, refId: number): Promise<DocReqs> {
  const call = await db.serviceCall.findUnique({
    where: { id: refId },
    select: {
      id: true, number: true, openedAt: true, status: true, partyId: true, party: { select: { name: true } },
      spareParts: { select: { itemId: true, qty: true, warehouseId: true, issuedAt: true, stockRefNo: true } },
    },
  });
  if (!call) fail("Service call not found", 404);
  const day = dayStart(call.openedAt);
  const cancelled = call.status === "CANCELLED";
  const issued = call.spareParts.filter((p) => p.issuedAt || p.stockRefNo);
  const items = await trackedItems(db, issued.map((p) => p.itemId));
  const reqs: Req[] = [];
  for (const p of issued) {
    if (!items.has(p.itemId)) continue;
    const warehouseId = p.warehouseId
      ?? (await ledgerWarehouse(db, null, { refNo: p.stockRefNo }, p.itemId, "out"))
      ?? (await requireWarehouseId(db, "WH-MAIN"));
    reqs.push({ itemId: p.itemId, warehouseId, qty: cancelled ? 0 : Number(p.qty), date: dayStart(p.issuedAt ?? call.openedAt) });
  }
  return {
    head: {
      refType: "SERVICE", refId: call.id, refNo: call.number, date: day, status: call.status, partyId: call.partyId,
      partyName: call.party.name, href: `/service-calls/${call.id}`, allocatable: !cancelled,
      blockedReason: cancelled ? `Service call ${call.number} is cancelled; return any lots still allocated to it` : null,
    },
    reqs, items,
  };
}

async function buildAllocLines(db: DbClient, d: DocReqs): Promise<AllocLine[]> {
  const byKey = new Map<string, Req>();
  for (const r of d.reqs) {
    const key = `${r.itemId}:${r.warehouseId}`;
    const cur = byKey.get(key);
    if (cur) {
      cur.qty = r3(cur.qty + r.qty);
      if (r.date.getTime() > cur.date.getTime()) cur.date = r.date;
    } else {
      byKey.set(key, { ...r, qty: r3(r.qty) });
    }
  }
  const moves = await db.lotMovement.findMany({
    where: { refType: d.head.refType, refId: d.head.refId, lotId: { not: null } },
    select: {
      itemId: true, lotId: true, serialId: true, warehouseId: true, qtyIn: true, qtyOut: true,
      lot: { select: { lotNo: true } }, serial: { select: { serialNo: true } },
    },
    orderBy: { id: "asc" },
  });
  type LotAcc = { lotId: number; lotNo: string; qty: number; serials: Map<number, { serialNo: string; net: number }> };
  const acc = new Map<string, Map<number, LotAcc>>();
  const items = new Map(d.items);
  const missing = new Set<number>();
  for (const m of moves) {
    if (!m.lotId || !m.warehouseId) continue;
    const key = `${m.itemId}:${m.warehouseId}`;
    if (!byKey.has(key)) {
      // allocation on an item / store the document no longer needs (line removed or returned)
      byKey.set(key, { itemId: m.itemId, warehouseId: m.warehouseId, qty: 0, date: d.head.date });
      if (!items.has(m.itemId)) missing.add(m.itemId);
    }
    const lots = acc.get(key) ?? new Map<number, LotAcc>();
    const a = lots.get(m.lotId) ?? { lotId: m.lotId, lotNo: m.lot?.lotNo ?? `#${m.lotId}`, qty: 0, serials: new Map() };
    const delta = Number(m.qtyOut) - Number(m.qtyIn);
    a.qty = r3(a.qty + delta);
    if (m.serialId) {
      const s = a.serials.get(m.serialId) ?? { serialNo: m.serial?.serialNo ?? `#${m.serialId}`, net: 0 };
      s.net += delta;
      a.serials.set(m.serialId, s);
    }
    lots.set(m.lotId, a);
    acc.set(key, lots);
  }
  if (missing.size) {
    for (const it of await db.item.findMany({ where: { id: { in: [...missing] } }, select: ITEM_SELECT })) items.set(it.id, it);
  }
  const whIds = [...new Set([...byKey.values()].map((r) => r.warehouseId))];
  const whs = new Map((await db.warehouse.findMany({ where: { id: { in: whIds } }, select: { id: true, code: true } })).map((w) => [w.id, w.code]));
  const starts = await trackingStarts(db, [...new Set([...byKey.values()].map((r) => r.itemId))]);
  const lines: AllocLine[] = [];
  for (const [key, r] of byKey) {
    const item = items.get(r.itemId);
    if (!item) continue;
    const allocations = [...(acc.get(key)?.values() ?? [])]
      .filter((a) => a.qty > EPS)
      .map((a) => ({
        lotId: a.lotId, lotNo: a.lotNo, qty: a.qty,
        serials: [...a.serials.entries()].filter(([, s]) => s.net > 0).map(([id, s]) => ({ id, serialNo: s.serialNo })),
      }));
    const required = r3(Math.max(0, r.qty));
    const allocated = r3(allocations.reduce((s, a) => s + a.qty, 0));
    if (required <= EPS && allocated <= EPS) continue;
    lines.push({
      key, itemId: item.id, itemCode: item.code, itemName: item.name, uom: uomOf(item), serialTracked: item.serialTracked,
      warehouseId: r.warehouseId, warehouseCode: whs.get(r.warehouseId) ?? `#${r.warehouseId}`, date: r.date,
      required, allocated, remaining: r3(Math.max(0, required - allocated)), over: r3(Math.max(0, allocated - required)), allocations,
      trackedSince: starts.get(`${r.itemId}:${r.warehouseId}`) ?? null,
    });
  }
  return lines.sort((a, b) => a.itemCode.localeCompare(b.itemCode) || a.warehouseCode.localeCompare(b.warehouseCode));
}

/** First day a lot quantity of each item entered each warehouse ("itemId:warehouseId" → day), and per item ("itemId"). */
async function trackingStarts(db: DbClient, itemIds: number[]): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  if (!itemIds.length) return out;
  const rows = await db.lotMovement.groupBy({
    by: ["itemId", "warehouseId"],
    where: { itemId: { in: itemIds }, lotId: { not: null }, qtyIn: { gt: 0 } },
    _min: { date: true },
  });
  for (const r of rows) {
    if (!r._min.date) continue;
    const day = dayStart(r._min.date);
    if (r.warehouseId) out.set(`${r.itemId}:${r.warehouseId}`, day);
    const cur = out.get(String(r.itemId));
    if (!cur || day.getTime() < cur.getTime()) out.set(String(r.itemId), day);
  }
  return out;
}

/** A document's lot- / serial-tracked lines with what is already allocated to them. */
export async function allocationDoc(refType: AllocRefType, refId: number, user: SessionUser, db: DbClient = prisma): Promise<AllocDoc> {
  const meta = ALLOC_META[refType];
  requireModule(user, meta.module, "read", `view ${meta.docLabel}s`);
  const d = refType === "ISSUE_SLIP" ? await issueSlipReqs(db, refId, user)
    : refType === "DISPATCH" ? await dispatchReqs(db, refId)
    : refType === "DLC" ? await dlcReqs(db, refId)
    : await serviceReqs(db, refId);
  return { ...d.head, lines: await buildAllocLines(db, d) };
}

async function receiptDates(db: DbClient, lotIds: number[]): Promise<Map<number, Date>> {
  if (!lotIds.length) return new Map();
  const rows = await db.lotMovement.groupBy({
    by: ["lotId"],
    where: { lotId: { in: lotIds }, qtyIn: { gt: 0 } },
    _min: { date: true },
  });
  const out = new Map<number, Date>();
  for (const r of rows) if (r.lotId && r._min.date) out.set(r.lotId, r._min.date);
  return out;
}

export type LotCandidate = {
  lotId: number; lotNo: string; supplierLotNo: string | null; status: string; expiryDate: string | null; mfgDate: string | null;
  receivedAt: string; available: number; pickable: boolean; blocked: string | null; serials: { id: number; serialNo: string }[];
};

/** Lots of an item holding stock in a warehouse, FEFO-sorted, with what each can give on `day`. */
export async function lotCandidates(db: DbClient, itemId: number, warehouseId: number, day: Date): Promise<LotCandidate[]> {
  const sums = await db.lotMovement.groupBy({
    by: ["lotId"],
    where: { itemId, warehouseId, lotId: { not: null } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const ids = sums.filter((s) => s.lotId && netOf(s._sum) > EPS).map((s) => s.lotId as number);
  if (!ids.length) return [];
  const lots = await db.inventoryLot.findMany({
    where: { id: { in: ids } },
    select: { id: true, lotNo: true, supplierLotNo: true, status: true, expiryDate: true, mfgDate: true, holdReason: true },
  });
  const received = await receiptDates(db, ids);
  const serials = await db.serialNumber.findMany({
    where: { lotId: { in: ids }, status: "IN_STOCK", warehouseId },
    select: { id: true, serialNo: true, lotId: true },
    orderBy: { serialNo: "asc" },
  });
  const out: LotCandidate[] = [];
  for (const lot of lots) {
    const available = await issuableOn(db, lot.id, warehouseId, day);
    const receivedAt = received.get(lot.id) ?? day;
    let blocked: string | null = null;
    if (lot.status === "QUARANTINE") blocked = "In quarantine (awaiting QC)";
    else if (lot.status === "ON_HOLD") blocked = `On hold${lot.holdReason ? `: ${lot.holdReason}` : ""}`;
    else if (lot.status === "REJECTED") blocked = "Rejected";
    else if (lot.status === "EXPIRED" || isExpiredOn(lot.expiryDate, day)) blocked = `Expired ${fmtDate(lot.expiryDate)}`;
    else if (available <= EPS) blocked = receivedAt.getTime() > day.getTime() ? `Received after ${fmtDate(day)}` : `Nothing available on ${fmtDate(day)}`;
    const pickable = !blocked && isPickable({ id: lot.id, status: lot.status, expiryDate: lot.expiryDate, receivedAt, available }, day);
    out.push({
      lotId: lot.id, lotNo: lot.lotNo, supplierLotNo: lot.supplierLotNo, status: lot.status, expiryDate: iso(lot.expiryDate),
      mfgDate: iso(lot.mfgDate), receivedAt: receivedAt.toISOString(), available, pickable, blocked,
      serials: serials.filter((s) => s.lotId === lot.id).map((s) => ({ id: s.id, serialNo: s.serialNo })),
    });
  }
  const asFefo = (c: LotCandidate) => ({ id: c.lotId, status: c.status, expiryDate: c.expiryDate, receivedAt: c.receivedAt, available: c.available });
  return out.sort((a, b) => fefoCompare(asFefo(a), asFefo(b)));
}

export type AllocationView = {
  doc: Omit<AllocDoc, "lines" | "date"> & { date: string };
  lines: (Omit<AllocLine, "date" | "trackedSince"> & { date: string; trackedSince: string | null; candidates: (LotCandidate & { suggested: number })[] })[];
};

/** Everything the allocation screen needs: lines, current allocations and FEFO suggestions. */
export async function allocationView(refType: AllocRefType, refId: number, user: SessionUser, db: DbClient = prisma): Promise<AllocationView> {
  const doc = await allocationDoc(refType, refId, user, db);
  const lines: AllocationView["lines"] = [];
  for (const line of doc.lines) {
    const candidates = await lotCandidates(db, line.itemId, line.warehouseId, line.date);
    const picks = fefoSuggest(
      candidates.filter((c) => c.pickable).map((c) => ({ id: c.lotId, status: c.status, expiryDate: c.expiryDate, receivedAt: c.receivedAt, available: c.available })),
      line.remaining,
      line.date,
    );
    const suggested = new Map(picks.map((p) => [p.lot.id, p.qty]));
    lines.push({
      ...line, date: line.date.toISOString(), trackedSince: iso(line.trackedSince),
      candidates: candidates.map((c) => ({ ...c, suggested: suggested.get(c.lotId) ?? 0 })),
    });
  }
  const { lines: _omit, date, ...head } = doc;
  void _omit;
  return { doc: { ...head, date: date.toISOString() }, lines };
}

/* ───────── POST /lots/allocate ───────── */

const allocateSchema = z.object({
  refType: z.enum(ALLOC_REF_TYPES),
  refId: idReq("a document"),
  lines: z.array(z.object({
    itemId: idReq("an item"),
    warehouseId: idOpt,
    lotId: idReq("a lot"),
    qty: qtyReq("quantity"),
    serialIds: idList,
  })).min(1, "pick at least one lot").max(300, "at most 300 lots at a time"),
  warrantyMonths: qtyOpt,
  remarks: text(500),
});

export async function allocateLotsTx(tx: DbClient, body: unknown, user: SessionUser) {
  const input = parseInput(allocateSchema, body);
  const meta = ALLOC_META[input.refType];
  requireModule(user, "lots", "write", "allocate lots");
  requireModule(user, meta.module, "write", `change ${meta.docLabel}s`);
  const doc = await allocationDoc(input.refType, input.refId, user, tx);
  if (!doc.allocatable) fail(doc.blockedReason ?? `${meta.label} ${doc.refNo} cannot take lots now`, 409);
  const months = input.warrantyMonths;
  if (months !== null && (!Number.isInteger(months) || months < 0 || months > 120)) fail("warrantyMonths: enter whole months between 0 and 120");
  const added = new Map<string, number>();
  const touched = new Set<number>();
  let total = 0;
  for (const [i, l] of input.lines.entries()) {
    const tag = input.lines.length > 1 ? `Line ${i + 1}: ` : "";
    const q = r3(l.qty);
    if (q <= 0) fail(`${tag}enter a quantity greater than zero`);
    const matches = doc.lines.filter((d) => d.itemId === l.itemId && (!l.warehouseId || d.warehouseId === l.warehouseId));
    if (!matches.length) fail(`${tag}this item is not a lot-tracked line of ${meta.docLabel} ${doc.refNo}`);
    if (matches.length > 1) fail(`${tag}pick the warehouse (the item leaves from more than one store on ${doc.refNo})`);
    const dl = matches[0];
    const sofar = r3(dl.allocated + (added.get(dl.key) ?? 0));
    if (sofar + q > dl.required + EPS) {
      fail(`${tag}${dl.itemCode}: allocating ${q} would exceed the line quantity ${dl.required} ${dl.uom} (${sofar} ${dl.uom} already allocated)`);
    }
    const lot = await tx.inventoryLot.findUnique({ where: { id: l.lotId }, select: LOT_USE_SELECT });
    if (!lot || lot.itemId !== l.itemId) fail(`${tag}lot not found for ${dl.itemCode}`, 404);
    assertUsable(lot, dl.date);
    await takeFromLot(tx, {
      lot, warehouseId: dl.warehouseId, day: dl.date, qty: q, serialIds: l.serialIds, refType: input.refType, refId: doc.refId,
      refNo: doc.refNo, serialStatus: meta.serialStatus, partyId: meta.toCustomer ? doc.partyId : null,
      dispatchedAt: meta.toCustomer ? dl.date : undefined,
      warrantyUntil: months ? addMonths(dl.date, months) : undefined,
      remarks: input.remarks || null,
    }, user);
    added.set(dl.key, r3((added.get(dl.key) ?? 0) + q));
    touched.add(lot.id);
    total = r3(total + q);
  }
  for (const id of touched) await audit(user.email, `ALLOCATE_${input.refType}`, "InventoryLot", id, tx);
  return { refType: input.refType, refId: doc.refId, refNo: doc.refNo, allocated: total, lots: touched.size };
}

export async function allocateLots(body: unknown, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => allocateLotsTx(tx, body, user), TX_OPTS);
  return ok(result);
}

/* ───────── POST /lots/deallocate — give allocated quantity back to the lot ───────── */

const deallocateSchema = z.object({
  refType: z.enum(ALLOC_REF_TYPES),
  refId: idReq("a document"),
  lotId: idReq("a lot"),
  qty: qtyReq("quantity"),
  warehouseId: idOpt,
  serialIds: idList,
  reason: text(500),
  date: text(30),
});

/** Stock-ledger rows that bring a document's stock back (cancellation, return): the natural date of a lot return. */
const RETURN_LEDGER_REFS: Record<AllocRefType, string[]> = {
  ISSUE_SLIP: ["ISSUE_SLIP_RETURN"],
  DISPATCH: ["DISPATCH_CANCEL"],
  DLC: ["DLC_CANCEL", "DLR"],
  SERVICE: ["SVC_RETURN"],
};

export async function deallocateLotsTx(tx: DbClient, body: unknown, user: SessionUser) {
  const input = parseInput(deallocateSchema, body);
  const meta = ALLOC_META[input.refType];
  requireModule(user, "lots", "write", "change lot allocations");
  requireModule(user, meta.module, "write", `change ${meta.docLabel}s`);
  if (!input.reason) fail("Give the reason for returning the quantity to the lot");
  const doc = await allocationDoc(input.refType, input.refId, user, tx);
  const lot = await tx.inventoryLot.findUnique({ where: { id: input.lotId }, select: { id: true, lotNo: true, itemId: true } });
  if (!lot) fail("Lot not found", 404);
  const rows = await tx.lotMovement.groupBy({
    by: ["warehouseId"],
    where: { lotId: lot.id, refType: input.refType, refId: doc.refId },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const nets = rows
    .map((r) => ({ warehouseId: r.warehouseId, qty: r3(-netOf(r._sum)) }))
    .filter((r): r is { warehouseId: number; qty: number } => r.warehouseId !== null && r.qty > EPS);
  const pick = input.warehouseId ? nets.find((r) => r.warehouseId === input.warehouseId) : nets.length === 1 ? nets[0] : undefined;
  if (!pick) fail(nets.length ? "Pick the warehouse the quantity goes back to" : `Lot ${lot.lotNo} has nothing allocated to ${doc.refNo}`);
  const q = r3(input.qty);
  if (q <= 0) fail("Enter a quantity greater than zero");
  if (q > pick.qty + EPS) fail(`Only ${pick.qty} of lot ${lot.lotNo} is allocated to ${doc.refNo}`);
  // The quantity comes back on the day it physically came back: the given date, else the day the
  // stock ledger took it back (cancellation / return of the document), else the document line date.
  const lineDay = doc.lines.find((l) => l.itemId === lot.itemId && l.warehouseId === pick.warehouseId)?.date ?? doc.date;
  const today = businessDay();
  let day = dayValue(input.date, "date");
  if (day) {
    if (day.getTime() < lineDay.getTime()) fail(`The return cannot be dated before ${doc.refNo} (${fmtDate(lineDay)})`);
    if (day.getTime() > today.getTime()) fail("The return date cannot be in the future");
  } else {
    const back = await tx.stockLedger.findFirst({
      where: { refType: { in: RETURN_LEDGER_REFS[input.refType] }, refId: doc.refId, itemId: lot.itemId, warehouseId: pick.warehouseId, qtyIn: { gt: 0 } },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      select: { date: true },
    });
    const backDay = back ? dayStart(back.date) : null;
    day = backDay && backDay.getTime() > lineDay.getTime() ? backDay : lineDay;
  }
  const base = {
    itemId: lot.itemId, lotId: lot.id, warehouseId: pick.warehouseId, date: day, refType: input.refType, refId: doc.refId,
    refNo: doc.refNo, remarks: `Returned to lot: ${input.reason}`, createdById: user.id,
  };
  const serialMoves = await tx.lotMovement.groupBy({
    by: ["serialId"],
    where: { lotId: lot.id, refType: input.refType, refId: doc.refId, serialId: { not: null } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const allocatedSerials = new Set(serialMoves.filter((s) => s.serialId && -netOf(s._sum) > 0).map((s) => s.serialId as number));
  if (allocatedSerials.size) {
    if (!isWholeNumber(q)) fail(`Lot ${lot.lotNo} is serial-tracked: return whole units`);
    const ids = [...new Set(input.serialIds)];
    if (ids.length !== Math.round(q)) fail(`Select the ${Math.round(q)} serial number(s) coming back (${ids.length} selected)`);
    if (ids.some((id) => !allocatedSerials.has(id))) fail(`Some selected serials are not allocated to ${doc.refNo}`);
    const back = await tx.serialNumber.updateMany({
      where: { id: { in: ids }, lotId: lot.id, status: meta.serialStatus },
      data: { status: "IN_STOCK", warehouseId: pick.warehouseId, partyId: null, dispatchedAt: null, warrantyUntil: null },
    });
    if (back.count !== ids.length) fail("Some selected serials have moved on since; refresh and try again", 409);
    await writeMoves(tx, ids.map((serialId) => ({ ...base, serialId, qtyIn: 1 })));
  } else {
    if (input.serialIds.length) fail(`Lot ${lot.lotNo} has no serials on ${doc.refNo}; enter a quantity only`);
    await writeMoves(tx, [{ ...base, qtyIn: q }]);
  }
  const after = await syncLotCache(tx, lot.id);
  await audit(user.email, `DEALLOCATE_${input.refType}`, "InventoryLot", lot.id, tx);
  return { lotId: lot.id, returned: q, date: iso(day), status: after.status, qtyAvailable: after.qtyAvailable };
}

export async function deallocateLots(body: unknown, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => deallocateLotsTx(tx, body, user), TX_OPTS);
  return ok(result);
}

/* ───────── job work: lots follow material sent to a vendor and back ───────── */

/*
 * The job-work flows move lots themselves, inside the transaction that posts the stock ledger, so
 * the lot balances never run ahead of the ledger and nothing waits in an allocation list:
 *  - out (drawJobworkLotsTx, JOBWORK_OUT on the jobwork challan): FEFO from the store's released,
 *    unexpired lots (fefoSuggest over lotCandidates, assertUsable + takeFromLot per lot). What the
 *    released lots do not cover may come only from stock outside lots (ledger − lots, on the issue
 *    day and now); anything beyond that is refused with both quantities named. Serial lots move
 *    only the serial numbers named on the line: lots are fungible, units are not, so the system
 *    never guesses which serial went to the vendor (the same rule as every allocation).
 *  - back (returnJobworkLotsTx, JOBWORK_RETURN on the vendor-return GRN, JOBWORK_IN on a stand-alone
 *    challan receipt): the accepted quantity goes back into the lots it left from for the same work,
 *    latest draw first and net of earlier returns, never more than was drawn. The rest stays outside
 *    lots (no lot is invented); rejected, used or scrapped quantity at the vendor moves no lot.
 */

export type JobworkLotPick = { lotId: number; lotNo: string; qty: number; serials: number };
export type JobworkLotDraw = { tracked: boolean; fromLots: number; fromUntracked: number; lots: JobworkLotPick[] };
export type JobworkLotReturn = { tracked: boolean; toLots: number; untracked: number; lots: JobworkLotPick[] };

export type JobworkDrawInput = {
  itemId: number; warehouseId: number; date: Date; qty: number;
  /** The jobwork challan the material leaves on (the stock ledger's JOBWORK_OUT row). */
  challanId: number; challanNo: string;
  /** The vendor that holds the serial numbers while they are out. */
  partyId: number | null;
  /** Serial numbers sent (serial lots only move named units). */
  serialIds?: number[];
  remarks?: string | null;
  /** Prefix of every error, e.g. "Line 2: ". */
  tag?: string;
  /**
   * Draw only what the released lots cover and leave the rest to the caller, without the
   * stock-outside-lots check (the seed aligns lots with job work the ledger already posted).
   */
  lotsOnly?: boolean;
};

/** Lots (among `lotIds`) that carry serial numbers: they move one serial at a time. */
async function serialLotIds(db: DbClient, lotIds: number[]): Promise<Set<number>> {
  if (!lotIds.length) return new Set();
  const rows = await db.serialNumber.groupBy({ by: ["lotId"], where: { lotId: { in: lotIds } }, _count: { _all: true } });
  return new Set(rows.filter((r) => r.lotId && r._count._all > 0).map((r) => r.lotId as number));
}

/**
 * JOBWORK_OUT lot rows for material leaving on a jobwork challan. Call it in the issue transaction
 * before the ledger's JOBWORK_OUT row of the same quantity is posted. Items without lot / serial
 * tracking pass through untouched.
 */
export async function drawJobworkLotsTx(tx: DbClient, input: JobworkDrawInput, user: SessionUser): Promise<JobworkLotDraw> {
  const qty = r3(input.qty);
  const named = [...new Set(input.serialIds ?? [])];
  const tag = input.tag ?? "";
  const item = (await trackedItems(tx, [input.itemId])).get(input.itemId);
  if (!item) {
    if (named.length) fail(`${tag}this item carries no serial numbers; send the quantity only`);
    return { tracked: false, fromLots: 0, fromUntracked: qty, lots: [] };
  }
  if (qty <= EPS) return { tracked: true, fromLots: 0, fromUntracked: 0, lots: [] };
  const day = dayStart(input.date);
  const uom = uomOf(item);
  const wh = await warehouseCode(tx, input.warehouseId);
  const candidates = await lotCandidates(tx, item.id, input.warehouseId, day);
  const serialLots = await serialLotIds(tx, candidates.map((c) => c.lotId));
  const picks = new Map<number, { lotNo: string; qty: number; serialIds: number[] }>();

  // 1. the serial numbers named on the line
  if (named.length) {
    if (named.length > qty + EPS) fail(`${tag}${named.length} serial numbers named for ${qty} ${uom} of ${item.code}`);
    const rows = await tx.serialNumber.findMany({
      where: { id: { in: named } },
      select: { id: true, serialNo: true, itemId: true, lotId: true, status: true, warehouseId: true },
    });
    const foreign = named.filter((id) => rows.find((r) => r.id === id)?.itemId !== item.id);
    if (foreign.length) fail(`${tag}serial number${foreign.length === 1 ? "" : "s"} #${listPreview(foreign.map(String))} ${foreign.length === 1 ? "is" : "are"} not ${item.code}`);
    const away = rows.filter((r) => r.status !== "IN_STOCK" || r.warehouseId !== input.warehouseId || !r.lotId);
    if (away.length) fail(`${tag}serial${away.length === 1 ? "" : "s"} ${listPreview(away.map((r) => r.serialNo))} of ${item.code} ${away.length === 1 ? "is" : "are"} not in stock in ${wh}`, 409);
    for (const r of rows) {
      const c = candidates.find((x) => x.lotId === r.lotId);
      if (!c) fail(`${tag}serial ${r.serialNo}: its lot holds nothing in ${wh} on ${fmtDate(day)}`, 409);
      if (!c.pickable) fail(`${tag}serial ${r.serialNo}: lot ${c.lotNo} cannot be issued (${c.blocked ?? statusLabel(c.status)})`, 409);
      const p = picks.get(c.lotId) ?? { lotNo: c.lotNo, qty: 0, serialIds: [] };
      p.qty = r3(p.qty + 1);
      p.serialIds.push(r.id);
      picks.set(c.lotId, p);
    }
  }

  // 2. FEFO over the released lots for the rest
  const rest = r3(qty - named.length);
  const fefo = fefoSuggest(
    candidates.filter((c) => c.pickable).map((c) => ({
      id: c.lotId, lotNo: c.lotNo, status: c.status, expiryDate: c.expiryDate, receivedAt: c.receivedAt,
      available: r3(c.available - (picks.get(c.lotId)?.qty ?? 0)),
    })),
    rest,
    day,
  );
  const unnamed = fefo.filter((p) => serialLots.has(p.lot.id));
  if (unnamed.length) {
    const units = r3(unnamed.reduce((s, p) => s + p.qty, 0));
    fail(`${tag}${item.code} is serial-tracked: ${units} ${uom} would leave from serial lot${unnamed.length === 1 ? "" : "s"} ${listPreview(unnamed.map((p) => p.lot.lotNo))} in ${wh}. Name the serial numbers going to the vendor (serialIds on the issue line)`);
  }
  for (const p of fefo) {
    const cur = picks.get(p.lot.id) ?? { lotNo: p.lot.lotNo, qty: 0, serialIds: [] };
    cur.qty = r3(cur.qty + p.qty);
    picks.set(p.lot.id, cur);
  }
  const fromLots = r3([...picks.values()].reduce((s, p) => s + p.qty, 0));
  const fromUntracked = r3(qty - fromLots);

  // 3. the rest only from stock outside lots
  if (fromUntracked > EPS && !input.lotsOnly) {
    const [now, then] = await Promise.all([untrackedQty(tx, item.id, input.warehouseId), untrackedQty(tx, item.id, input.warehouseId, day)]);
    const outside = r3(Math.max(0, Math.min(now.untracked, then.untracked)));
    if (fromUntracked > outside + EPS) {
      const blocked = r3(candidates.filter((c) => !c.pickable).reduce((s, c) => s + c.available, 0));
      fail(`${tag}Cannot send ${qty} ${uom} of ${item.code} from ${wh} for job work on ${fmtDate(day)}: released lots cover ${fromLots} ${uom} and stock outside lots is ${outside} ${uom} (${r3(fromUntracked - outside)} ${uom} short)${blocked > EPS ? `; ${blocked} ${uom} more is in lots that cannot be issued (quarantine, hold, rejected or expired)` : ""}. Release or receive the lots first, or send less`);
    }
  }

  // 4. move the lots (FEFO order: the latest draw is the first to come back)
  const lots: JobworkLotPick[] = [];
  for (const [lotId, p] of picks) {
    const lot = await tx.inventoryLot.findUnique({ where: { id: lotId }, select: LOT_USE_SELECT });
    if (!lot || lot.itemId !== item.id) fail(`${tag}lot ${p.lotNo} not found for ${item.code}`, 404);
    assertUsable(lot, day);
    await takeFromLot(tx, {
      lot, warehouseId: input.warehouseId, day, qty: p.qty, serialIds: p.serialIds, refType: "JOBWORK_OUT", refId: input.challanId,
      refNo: input.challanNo, serialStatus: "ISSUED", partyId: input.partyId, remarks: input.remarks ?? null,
    }, user);
    await audit(user.email, "JOBWORK_OUT", "InventoryLot", lot.id, tx);
    lots.push({ lotId, lotNo: lot.lotNo, qty: p.qty, serials: p.serialIds.length });
  }
  return { tracked: true, fromLots, fromUntracked, lots };
}

export type JobworkReturnInput = {
  itemId: number; warehouseId: number; date: Date; qty: number;
  /** The jobwork challans of the work: their JOBWORK_OUT lot rows are what can come back. */
  drawRefIds: number[];
  /** How the work's returns are recorded (JOBWORK_RETURN on GRNs, JOBWORK_IN on challans) and on which documents. */
  returnRefType: "JOBWORK_RETURN" | "JOBWORK_IN";
  /** Every document of the work that returns material, this one included (earlier returns are netted first). */
  returnRefIds: number[];
  /** The document bringing the material back now. */
  refId: number; refNo: string;
  remarks?: string | null;
};

/**
 * Accepted job-work quantity back into the lots it left from (see the section comment). Call it in
 * the receipt transaction with the quantity the stock ledger takes back in.
 */
export async function returnJobworkLotsTx(
  tx: DbClient, input: JobworkReturnInput, actor: { id: number | null; email: string },
): Promise<JobworkLotReturn> {
  const qty = r3(input.qty);
  const item = (await trackedItems(tx, [input.itemId])).get(input.itemId);
  if (!item) return { tracked: false, toLots: 0, untracked: qty, lots: [] };
  if (qty <= EPS || !input.drawRefIds.length) return { tracked: true, toLots: 0, untracked: Math.max(0, qty), lots: [] };
  const where = { itemId: item.id, warehouseId: input.warehouseId, lotId: { not: null } } satisfies Prisma.LotMovementWhereInput;
  const select = { lotId: true, serialId: true, qtyIn: true, qtyOut: true } as const;
  const draws = await tx.lotMovement.findMany({ where: { ...where, refType: "JOBWORK_OUT", refId: { in: input.drawRefIds } }, orderBy: { id: "asc" }, select });
  if (!draws.length) return { tracked: true, toLots: 0, untracked: qty, lots: [] };
  const backs = input.returnRefIds.length
    ? await tx.lotMovement.findMany({ where: { ...where, refType: input.returnRefType, refId: { in: input.returnRefIds } }, select })
    : [];
  // What is still at the vendor, oldest draw first; earlier returns come off the latest draws of
  // their lot (of their serial for serial rows).
  const out = draws
    .map((d) => ({ lotId: d.lotId as number, serialId: d.serialId, qty: r3(Number(d.qtyOut) - Number(d.qtyIn)) }))
    .filter((o) => o.qty > EPS);
  const backByLot = new Map<number, number>();
  const backBySerial = new Map<number, number>();
  for (const b of backs) {
    const q = Number(b.qtyIn) - Number(b.qtyOut);
    if (b.serialId) backBySerial.set(b.serialId, r3((backBySerial.get(b.serialId) ?? 0) + q));
    else backByLot.set(b.lotId as number, r3((backByLot.get(b.lotId as number) ?? 0) + q));
  }
  for (let i = out.length - 1; i >= 0; i--) {
    const o = out[i];
    const pool = o.serialId ? backBySerial : backByLot;
    const key = o.serialId ?? o.lotId;
    const n = pool.get(key) ?? 0;
    if (n <= EPS) continue;
    const take = r3(Math.min(n, o.qty));
    o.qty = r3(o.qty - take);
    pool.set(key, r3(n - take));
  }
  // A serial comes back only while it is still out with the vendor (one that moved on since stays put).
  const serialOut = [...new Set(out.filter((o) => o.serialId && o.qty > EPS).map((o) => o.serialId as number))];
  const atVendor = new Set(serialOut.length
    ? (await tx.serialNumber.findMany({ where: { id: { in: serialOut }, status: "ISSUED", warehouseId: null }, select: { id: true } })).map((s) => s.id)
    : []);
  let left = qty;
  const back = new Map<number, { qty: number; serialIds: number[] }>();
  for (let i = out.length - 1; i >= 0 && left > EPS; i--) {
    const o = out[i];
    if (o.qty <= EPS) continue;
    let take: number;
    if (o.serialId) {
      if (!atVendor.has(o.serialId) || left < 1 - EPS) continue;
      atVendor.delete(o.serialId);
      take = 1;
    } else {
      take = r3(Math.min(left, o.qty));
    }
    const b = back.get(o.lotId) ?? { qty: 0, serialIds: [] };
    b.qty = r3(b.qty + take);
    if (o.serialId) b.serialIds.push(o.serialId);
    back.set(o.lotId, b);
    left = r3(left - take);
  }
  const day = dayStart(input.date);
  const lots: JobworkLotPick[] = [];
  for (const [lotId, b] of back) {
    const lot = await tx.inventoryLot.findUnique({ where: { id: lotId }, select: { id: true, lotNo: true } });
    if (!lot) continue;
    const base = {
      itemId: item.id, lotId, warehouseId: input.warehouseId, date: day, refType: input.returnRefType, refId: input.refId,
      refNo: input.refNo, remarks: input.remarks ?? null, createdById: actor.id,
    };
    if (b.serialIds.length) {
      const claimed = await tx.serialNumber.updateMany({
        where: { id: { in: b.serialIds }, lotId, status: "ISSUED", warehouseId: null },
        data: { status: "IN_STOCK", warehouseId: input.warehouseId, partyId: null },
      });
      if (claimed.count !== b.serialIds.length) fail(`Some serials of lot ${lot.lotNo} moved on while coming back from job work; refresh and try again`, 409);
      await writeMoves(tx, b.serialIds.map((serialId) => ({ ...base, serialId, qtyIn: 1 })));
    }
    const lotQty = r3(b.qty - b.serialIds.length);
    if (lotQty > EPS) await writeMoves(tx, [{ ...base, qtyIn: lotQty }]);
    await syncLotCache(tx, lotId);
    await audit(actor.email, input.returnRefType, "InventoryLot", lotId, tx);
    lots.push({ lotId, lotNo: lot.lotNo, qty: b.qty, serials: b.serialIds.length });
  }
  return { tracked: true, toLots: r3(qty - left), untracked: left, lots };
}

type GrnLineRef = { id: number; grnId: number; itemId: number; qtyAccepted: unknown };
type JobworkBack = { qty: number; lots: { lotId: number; lotNo: string; qty: number }[] };

/**
 * What each GRN line put back into job-work lots on acceptance (JOBWORK_RETURN rows carry the GRN):
 * a GRN's rows of an item are shared out over its lines of that item in line order, each up to its
 * accepted quantity, the order in which the acceptance wrote them.
 */
async function jobworkReturnsByLine(db: DbClient, lines: GrnLineRef[]): Promise<Map<number, JobworkBack>> {
  const result = new Map<number, JobworkBack>();
  if (!lines.length) return result;
  const rows = await db.lotMovement.findMany({
    where: { refType: "JOBWORK_RETURN", refId: { in: [...new Set(lines.map((l) => l.grnId))] }, itemId: { in: [...new Set(lines.map((l) => l.itemId))] }, lotId: { not: null } },
    orderBy: { id: "asc" },
    select: { refId: true, itemId: true, lotId: true, qtyIn: true, qtyOut: true, lot: { select: { lotNo: true } } },
  });
  if (!rows.length) return result;
  const queues = new Map<string, { lotId: number; lotNo: string; qty: number }[]>();
  for (const r of rows) {
    const key = `${r.refId}:${r.itemId}`;
    const q = queues.get(key) ?? [];
    const qty = r3(Number(r.qtyIn) - Number(r.qtyOut));
    const last = q[q.length - 1];
    if (last && last.lotId === r.lotId) last.qty = r3(last.qty + qty);
    else q.push({ lotId: r.lotId as number, lotNo: r.lot?.lotNo ?? `#${r.lotId}`, qty });
    queues.set(key, q);
  }
  for (const l of [...lines].sort((a, b) => a.id - b.id)) {
    const q = queues.get(`${l.grnId}:${l.itemId}`);
    if (!q?.length) continue;
    let room = qn(l.qtyAccepted);
    const mine: JobworkBack = { qty: 0, lots: [] };
    while (room > EPS && q.length) {
      const head = q[0];
      const take = r3(Math.min(room, head.qty));
      if (take > EPS) {
        const same = mine.lots.find((x) => x.lotId === head.lotId);
        if (same) same.qty = r3(same.qty + take);
        else mine.lots.push({ lotId: head.lotId, lotNo: head.lotNo, qty: take });
        mine.qty = r3(mine.qty + take);
        room = r3(room - take);
      }
      head.qty = r3(head.qty - take);
      if (head.qty <= EPS) q.shift();
    }
    if (mine.qty > EPS) result.set(l.id, mine);
  }
  return result;
}

/* ───────── lot actions: release / reject / hold / unhold / adjust / transfer / void ───────── */

const QC_SELECT = {
  id: true, number: true, result: true, date: true, grnId: true, productionBatchId: true, jobcardId: true, refType: true, refNo: true,
  grnLineId: true, autoCreated: true, stage: true, acceptedQty: true, rejectedQty: true, rejectDisposition: true,
  template: { select: { code: true, itemId: true, categoryId: true } },
} satisfies Prisma.QualityCheckSelect;
type QcRow = Prisma.QualityCheckGetPayload<{ select: typeof QC_SELECT }>;

const LOT_ACTION_SELECT = {
  id: true, lotNo: true, itemId: true, warehouseId: true, status: true, expiryDate: true, mfgDate: true, holdReason: true,
  qualityCheckId: true, sourceType: true, sourceNo: true, qtyAvailable: true, supplierLotNo: true, remarks: true, grnLineId: true,
  qtyReceived: true,
  item: { select: ITEM_SELECT },
  grnLine: { select: { grnId: true, grn: { select: { number: true } } } },
  productionBatch: { select: { id: true, number: true, jobcardId: true, jobcard: { select: { number: true } } } },
  qualityCheck: { select: QC_SELECT },
} satisfies Prisma.InventoryLotSelect;
type LotForAction = Prisma.InventoryLotGetPayload<{ select: typeof LOT_ACTION_SELECT }>;

export const LOT_ACTIONS = ["release", "reject", "hold", "unhold", "adjust", "transfer", "void"] as const;
export type LotActionName = (typeof LOT_ACTIONS)[number];
export function isLotAction(v: string | undefined): v is LotActionName {
  return typeof v === "string" && (LOT_ACTIONS as readonly string[]).includes(v);
}

/**
 * Quality checks that inspect the lot's own source (GRN, production batch or its jobcard). A jobcard
 * counts only for checks raised on the jobcard itself: an incoming check of a job-work GRN carries the
 * jobcard id too, but it inspected the received goods, not the batch output.
 */
function qcSourceWhere(lot: LotForAction): Prisma.QualityCheckWhereInput[] {
  const or: Prisma.QualityCheckWhereInput[] = [];
  if (lot.grnLine) {
    or.push({ grnId: lot.grnLine.grnId }, { refType: "GRN", refNo: lot.grnLine.grn.number });
  }
  if (lot.productionBatch) {
    const pb = lot.productionBatch;
    or.push({ productionBatchId: pb.id }, { refType: "PRODUCTION", refNo: pb.number });
    if (pb.jobcardId) or.push({ refType: "JOBCARD", jobcardId: pb.jobcardId });
    if (pb.jobcard) or.push({ refType: "JOBCARD", refNo: pb.jobcard.number });
  }
  return or;
}

/**
 * A check inspected this item when its template is the item's own, its category's, or a general one
 * (or the check has no template). A GRN / batch can carry several items: a PASS for one of them must
 * not release the others.
 */
function qcFitsItem(qc: Pick<QcRow, "template">, item: { id: number; categoryId: number | null }): boolean {
  const t = qc.template;
  if (!t) return true;
  if (t.itemId && t.itemId !== item.id) return false;
  if (t.categoryId && t.categoryId !== item.categoryId) return false;
  return true;
}

function qcMatchesSource(qc: QcRow, lot: LotForAction): boolean {
  // A check of one GRN line (round-3 inward QC, or a template inspection of a line) covers only that line's lots.
  if (qc.grnLineId) return lot.grnLineId === qc.grnLineId;
  if (!lot.grnLine && !lot.productionBatch) return true;
  if (lot.grnLine && (qc.grnId === lot.grnLine.grnId || (qc.refType === "GRN" && qc.refNo === lot.grnLine.grn.number))) return true;
  const pb = lot.productionBatch;
  if (pb) {
    if (qc.productionBatchId === pb.id || (qc.refType === "PRODUCTION" && qc.refNo === pb.number)) return true;
    if (qc.refType === "JOBCARD" && pb.jobcardId && qc.jobcardId === pb.jobcardId) return true;
    if (qc.refType === "JOBCARD" && pb.jobcard && qc.refNo === pb.jobcard.number) return true;
  }
  return false;
}

function qcMatchesLot(qc: QcRow, lot: LotForAction): boolean {
  return qcFitsItem(qc, lot.item) && qcMatchesSource(qc, lot);
}

function qcMismatch(qc: QcRow, lot: LotForAction): string {
  if (!qcFitsItem(qc, lot.item)) {
    return `Quality check ${qc.number} inspected another item (template ${qc.template?.code ?? "-"} does not cover ${lot.item.code})`;
  }
  return `Quality check ${qc.number} is not for ${lot.sourceNo ?? "this lot's source"}`;
}

/** Checks the lot detail page offers for release / rejection (its source's checks that fit the item). */
export async function lotQcOptions(lotId: number, db: DbClient = prisma): Promise<QcRow[]> {
  const lot = await db.inventoryLot.findUnique({ where: { id: lotId }, select: LOT_ACTION_SELECT });
  if (!lot) return [];
  const or = qcSourceWhere(lot);
  const rows = await db.qualityCheck.findMany({
    where: or.length ? { OR: or } : { result: "PASS" },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: 120,
    select: QC_SELECT,
  });
  return rows.filter((qc) => qcMatchesLot(qc, lot)).slice(0, 30);
}

/** The rejection a REJECTED lot is in: its day, and the check that was on the lot when it was rejected. */
async function lastRejection(tx: DbClient, lot: LotForAction): Promise<{ day: Date | null; qcId: number | null }> {
  const row = await tx.lotMovement.findFirst({
    where: { lotId: lot.id, refType: "STATUS", refNo: { endsWith: ">REJECTED" } },
    orderBy: { id: "desc" },
    select: { date: true },
  });
  return { day: row ? dayStart(row.date) : null, qcId: lot.qualityCheckId };
}

/* ───────── round 3: lots and decided QC-gate checks ───────── */

/**
 * What a decided check lets out of quarantine: everything on PASS; on a FAIL of a QC-gate check its
 * accepted quantity, plus the rejected quantity when the disposition is USE_AS_IS (a concession).
 * Null when it releases nothing (a legacy FAIL, or a gate FAIL that accepted nothing).
 */
function gateReleasable(qc: QcRow): number | null {
  if (qc.result === "PASS") return Number.POSITIVE_INFINITY;
  if (qc.result !== "FAIL" || !isGateCheck(qc)) return null;
  const qty = r3(qn(qc.acceptedQty) + (qc.rejectDisposition === "USE_AS_IS" ? qn(qc.rejectedQty) : 0));
  return qty > EPS ? qty : null;
}

/**
 * Lot quantity already let out of quarantine on the strength of a check: what each lot carrying it
 * (not rejected) held when it was released — its balance at its last release from quarantine /
 * rejection, or its received quantity when it started released. Units adjusted out of a lot before
 * its release (the rejected part of a gate FAIL) therefore do not count against the check.
 */
async function releasedWith(tx: DbClient, qcId: number, exceptLotId?: number): Promise<number> {
  const lots = await tx.inventoryLot.findMany({
    where: { qualityCheckId: qcId, status: { in: ["RELEASED", "CONSUMED", "ON_HOLD", "EXPIRED"] }, ...(exceptLotId ? { id: { not: exceptLotId } } : {}) },
    select: { id: true, qtyReceived: true },
  });
  let total = 0;
  for (const lot of lots) {
    const release = await tx.lotMovement.findFirst({
      where: { lotId: lot.id, refType: "STATUS", refNo: { in: ["QUARANTINE>RELEASED", "REJECTED>RELEASED"] } },
      orderBy: { id: "desc" },
      select: { id: true },
    });
    const held = release
      ? netOf((await tx.lotMovement.aggregate({ where: { lotId: lot.id, id: { lt: release.id } }, _sum: { qtyIn: true, qtyOut: true } }))._sum)
      : qn(lot.qtyReceived);
    total += Math.max(0, held);
  }
  return r3(total);
}

/** Room a gate FAIL leaves for releasing `lot` (fails with the legacy message when it releases nothing). */
async function assertGateRoom(tx: DbClient, qc: QcRow, lot: LotForAction): Promise<void> {
  const releasable = gateReleasable(qc);
  if (releasable === null) fail(`Quality check ${qc.number} is ${pretty(qc.result)}; only a passed check can release a lot`);
  if (!Number.isFinite(releasable)) return;
  const used = await releasedWith(tx, qc.id, lot.id);
  const qty = r3(Math.max(0, await lotBalance(tx, lot.id)));
  if (used + qty > releasable + EPS) {
    const uom = uomOf(lot.item);
    fail(`Quality check ${qc.number} accepted ${releasable} ${uom}${used > EPS ? ` and ${used} ${uom} is already released with it` : ""}; lot ${lot.lotNo} (${qty} ${uom}) does not fit — reject it, or split the accepted quantity into its own lot`);
  }
}

function releaseNote(qc: QcRow): string {
  if (qc.result === "PASS") return `Quality check ${qc.number} passed`;
  return qc.rejectDisposition === "USE_AS_IS"
    ? `Quality check ${qc.number}: accepted under concession (use as is)`
    : `Quality check ${qc.number}: within the accepted quantity`;
}

/**
 * The decided QC-gate check that governs new lots of a source: the newest gate check matching
 * `where` that fits the item. Null when there is none or the newest one is still pending (new lots
 * then start in quarantine, as before round 3).
 */
async function governingGateCheck(tx: DbClient, where: Prisma.QualityCheckWhereInput, item: ItemInfo): Promise<QcRow | null> {
  const rows = await tx.qualityCheck.findMany({ where, orderBy: { id: "desc" }, take: 25, select: QC_SELECT });
  const latest = rows.find((qc) => isGateCheck(qc) && qcFitsItem(qc, item));
  return latest && latest.result !== "PENDING" ? latest : null;
}

/**
 * The decided check that governs new lots of a GRN line — the one grn/accept went by
 * (qcStatusForGrnLine): the newest check of the GRN covering the line, a manual re-inspection after
 * the gate decision included, unless a newer one is still pending. Null (new lots start in
 * quarantine, as before round 3) when no covering check is a QC-gate check or the newest is pending.
 */
async function governingGrnCheck(tx: DbClient, line: { id: number; item: ItemInfo }, grn: { id: number; number: string }): Promise<QcRow | null> {
  const rows = await tx.qualityCheck.findMany({
    where: { OR: [{ grnLineId: line.id }, { grnId: grn.id, grnLineId: null }, { refType: "GRN", refNo: grn.number, grnLineId: null }] },
    orderBy: { id: "desc" },
    take: 50,
    select: QC_SELECT,
  });
  const covering = rows.filter((qc) => (qc.grnLineId ? qc.grnLineId === line.id : qcFitsItem(qc, line.item)));
  if (!covering.some((qc) => isGateCheck(qc))) return null;
  const latest = covering[0];
  return latest.result !== "PENDING" ? latest : null;
}

type LotStart ={ status: LotStatus; qualityCheckId: number | null; holdReason: string | null; gateCheckNo: string | null };

/**
 * Starting status of new lots of one source, in entry order. Items without QC start RELEASED and
 * qcRequired items QUARANTINE (unchanged) unless a decided check governs the source (governingGrnCheck /
 * governingGateCheck): PASS → RELEASED; FAIL → the lots within its accepted quantity (counting `existing`, the lot
 * quantity the source already has) start RELEASED and the lots beyond it REJECTED once a reject
 * disposition other than USE_AS_IS is on the check (still QUARANTINE while none is). A lot that
 * straddles the accepted quantity is refused: record the accepted and the rejected part as separate lots.
 */
function initialLotStatuses(item: ItemInfo, gate: QcRow | null, existing: number, qtys: number[]): LotStart[] {
  const plain = (status: LotStatus): LotStart => ({ status, qualityCheckId: null, holdReason: null, gateCheckNo: null });
  if (!item.qcRequired) return qtys.map(() => plain("RELEASED"));
  if (!gate) return qtys.map(() => plain("QUARANTINE"));
  const released: LotStart = { status: "RELEASED", qualityCheckId: gate.id, holdReason: null, gateCheckNo: gate.number };
  const releasable = gateReleasable(gate) ?? 0;
  if (!Number.isFinite(releasable)) return qtys.map(() => released);
  const disposition = gate.rejectDisposition;
  const beyond: LotStart = disposition && disposition !== "USE_AS_IS"
    ? { status: "REJECTED", qualityCheckId: gate.id, holdReason: `Rejected by quality check ${gate.number} (${pretty(disposition)})`, gateCheckNo: gate.number }
    : plain("QUARANTINE");
  const uom = uomOf(item);
  let pos = existing;
  return qtys.map((q, i) => {
    const start = pos;
    pos = r3(pos + q);
    if (pos <= releasable + EPS) return released;
    if (start + EPS >= releasable) return beyond;
    return fail(`Lot ${i + 1}: quality check ${gate.number} accepted ${releasable} ${uom} of ${item.code}${existing > EPS ? ` (${existing} ${uom} already in lots)` : ""}; this lot runs past it — record the accepted ${r3(releasable - start)} ${uom} and the rejected rest as separate lots`);
  });
}

const statusActionSchema = z.object({ reason: text(500), qualityCheckId: idOpt, downstream: flag });
type StatusActionInput = z.infer<typeof statusActionSchema>;

async function releaseLot(tx: DbClient, lot: LotForAction, input: StatusActionInput, user: SessionUser) {
  if (lot.status !== "QUARANTINE" && lot.status !== "REJECTED") {
    fail(`Lot ${lot.lotNo} is ${statusLabel(lot.status)}; only lots in quarantine, or rejected lots after re-inspection, can be released`, 409);
  }
  if (isExpiredOn(lot.expiryDate, businessDay())) {
    fail(`Lot ${lot.lotNo} expired on ${fmtDate(lot.expiryDate)}; correct the expiry date first if the lot was re-validated`, 409);
  }
  // A rejected lot comes back only on a re-inspection: a check newer than the one it was rejected
  // with, dated on or after the rejection, never the old pass that preceded it.
  const rejection = lot.status === "REJECTED" ? await lastRejection(tx, lot) : null;
  const reinspects = (c: QcRow) => !rejection
    || ((!rejection.qcId || c.id > rejection.qcId) && (!rejection.day || dayStart(c.date).getTime() >= rejection.day.getTime()));
  let qc: QcRow | null = null;
  if (input.qualityCheckId) {
    const picked = await tx.qualityCheck.findUnique({ where: { id: input.qualityCheckId }, select: QC_SELECT });
    if (!picked) fail("Quality check not found", 404);
    // A legacy check releases on PASS only; a decided gate check also within what it accepted (round 3).
    if (picked.result !== "PASS") await assertGateRoom(tx, picked, lot);
    if (!qcMatchesLot(picked, lot)) fail(qcMismatch(picked, lot));
    if (!reinspects(picked)) {
      fail(`Quality check ${picked.number} is not a re-inspection: lot ${lot.lotNo} was rejected${rejection?.day ? ` on ${fmtDate(rejection.day)}` : ""} after it; record a new passed check first`);
    }
    qc = picked;
  } else if (lot.status === "QUARANTINE" && lot.qualityCheck?.result === "PASS" && qcMatchesLot(lot.qualityCheck, lot)) {
    qc = lot.qualityCheck;
  } else if (lot.status === "QUARANTINE" && lot.item.qcRequired) {
    const or = qcSourceWhere(lot);
    if (or.length) {
      const passed = await tx.qualityCheck.findMany({
        where: { result: "PASS", OR: or },
        orderBy: [{ date: "desc" }, { id: "desc" }],
        take: 100,
        select: QC_SELECT,
      });
      qc = passed.find((c) => qcMatchesLot(c, lot)) ?? null;
    }
  }
  if (lot.item.qcRequired && !qc) {
    fail(lot.status === "REJECTED"
      ? `${lot.item.code} needs a passed re-inspection: select the quality check that passed the lot`
      : `${lot.item.code} needs a passed quality check before release: record a PASS check against ${lot.sourceNo ?? "the lot's source"}, then release`);
  }
  if (lot.status === "REJECTED" && !qc && !input.reason) fail("Give a reason to release a rejected lot");
  await tx.inventoryLot.update({
    where: { id: lot.id },
    data: { status: "RELEASED", holdReason: null, qualityCheckId: qc?.id ?? lot.qualityCheckId },
  });
  await statusEvent(tx, lot, lot.status, "RELEASED", input.reason || (qc ? releaseNote(qc) : null), user);
  const after = await syncLotCache(tx, lot.id);
  await audit(user.email, "RELEASE", "InventoryLot", lot.id, tx);
  return { id: lot.id, lotNo: lot.lotNo, status: after.status, qualityCheck: qc?.number ?? null };
}

async function rejectLot(tx: DbClient, lot: LotForAction, input: StatusActionInput, user: SessionUser) {
  if (!["QUARANTINE", "RELEASED", "ON_HOLD", "EXPIRED"].includes(lot.status)) fail(`Lot ${lot.lotNo} is ${statusLabel(lot.status)} and cannot be rejected`, 409);
  if (!input.reason) fail("Give the reason for rejecting the lot");
  let qcId = lot.qualityCheckId;
  if (input.qualityCheckId) {
    const picked = await tx.qualityCheck.findUnique({ where: { id: input.qualityCheckId }, select: QC_SELECT });
    if (!picked) fail("Quality check not found", 404);
    if (!qcMatchesLot(picked, lot)) fail(qcMismatch(picked, lot));
    qcId = picked.id;
  }
  await tx.inventoryLot.update({ where: { id: lot.id }, data: { status: "REJECTED", holdReason: input.reason, qualityCheckId: qcId } });
  await statusEvent(tx, lot, lot.status, "REJECTED", input.reason, user);
  await audit(user.email, "REJECT", "InventoryLot", lot.id, tx);
  return { id: lot.id, lotNo: lot.lotNo, status: "REJECTED" as const };
}

async function holdLot(tx: DbClient, lot: LotForAction, input: StatusActionInput, user: SessionUser) {
  if (!input.reason) fail("Give the reason for the hold");
  const holdable = (s: LotStatus) => s === "RELEASED" || s === "QUARANTINE";
  if (!holdable(lot.status) && !(input.downstream && lot.status !== "REJECTED")) {
    fail(`Lot ${lot.lotNo} is ${statusLabel(lot.status)}; only released or quarantined lots can be put on hold`, 409);
  }
  const held: string[] = [];
  if (holdable(lot.status)) {
    await tx.inventoryLot.update({ where: { id: lot.id }, data: { status: "ON_HOLD", holdReason: input.reason } });
    await statusEvent(tx, lot, lot.status, "ON_HOLD", input.reason, user);
    await audit(user.email, "HOLD", "InventoryLot", lot.id, tx);
    held.push(lot.lotNo);
  }
  if (input.downstream) {
    const ids = await descendantLotIds(tx, lot.id);
    if (ids.length) {
      const rows = await tx.inventoryLot.findMany({
        where: { id: { in: ids } },
        select: { id: true, lotNo: true, itemId: true, warehouseId: true, status: true },
      });
      for (const d of rows) {
        if (!holdable(d.status)) continue;
        const why = `Recall of lot ${lot.lotNo}: ${input.reason}`;
        await tx.inventoryLot.update({ where: { id: d.id }, data: { status: "ON_HOLD", holdReason: why } });
        await statusEvent(tx, d, d.status, "ON_HOLD", why, user);
        await audit(user.email, "HOLD", "InventoryLot", d.id, tx);
        held.push(d.lotNo);
      }
    }
  }
  if (!held.length) fail("Nothing to hold: neither this lot nor the lots made from it can be put on hold", 409);
  return { id: lot.id, lotNo: lot.lotNo, held };
}

async function unholdLot(tx: DbClient, lot: LotForAction, input: StatusActionInput, user: SessionUser) {
  if (lot.status !== "ON_HOLD") fail(`Lot ${lot.lotNo} is ${statusLabel(lot.status)}; only lots on hold can be taken off hold`, 409);
  if (!input.reason) fail("Give the reason for lifting the hold");
  const last = await tx.lotMovement.findFirst({
    where: { lotId: lot.id, refType: "STATUS", refNo: { endsWith: ">ON_HOLD" } },
    orderBy: { id: "desc" },
    select: { refNo: true },
  });
  const before = last?.refNo?.split(">")[0];
  let next: LotStatus = before === "QUARANTINE" ? "QUARANTINE" : "RELEASED";
  if (isExpiredOn(lot.expiryDate, businessDay())) next = "EXPIRED";
  await tx.inventoryLot.update({ where: { id: lot.id }, data: { status: next, holdReason: null } });
  await statusEvent(tx, lot, "ON_HOLD", next, input.reason, user);
  const after = await syncLotCache(tx, lot.id);
  await audit(user.email, "UNHOLD", "InventoryLot", lot.id, tx);
  return { id: lot.id, lotNo: lot.lotNo, status: after.status };
}

/** Warehouse to act in: the requested one, else the only one holding the lot, else the lot's home store. */
async function pickWarehouse(tx: DbClient, lot: { id: number; lotNo: string; warehouseId: number | null }, requested: number | null, needStock: boolean): Promise<number> {
  if (requested) return (await activeWarehouse(tx, requested)).id;
  const held = ((await warehouseBalances(tx, [lot.id])).get(lot.id) ?? []).filter((b) => b.qty > EPS);
  if (held.length === 1) return held[0].warehouseId;
  if (held.length > 1) fail(`Lot ${lot.lotNo} is in more than one warehouse; pick the warehouse`);
  if (needStock) fail(`Lot ${lot.lotNo} has no stock to take from`, 409);
  if (!lot.warehouseId) fail("Pick the warehouse");
  return lot.warehouseId;
}

const adjustSchema = z.object({
  qty: qtyReq("adjustment quantity"),
  reason: text(500),
  warehouseId: idOpt,
  date: text(30),
  serialNos: codeList,
  autoSerials: flag,
  serialIds: idList,
});

async function adjustLot(tx: DbClient, lot: LotForAction, body: unknown, user: SessionUser) {
  const input = parseInput(adjustSchema, body);
  if (!input.reason) fail("Give the reason for the adjustment");
  const q = r3(input.qty);
  if (q === 0) fail("Enter a quantity: positive adds to the lot, negative removes from it");
  const today = businessDay();
  const day = dayValue(input.date, "date") ?? today;
  if (day.getTime() > today.getTime()) fail("The adjustment date cannot be in the future");
  const warehouseId = await pickWarehouse(tx, lot, input.warehouseId, q < 0);
  const serialCount = await tx.serialNumber.count({ where: { lotId: lot.id } });
  const lotLevelRows = await tx.lotMovement.count({ where: { lotId: lot.id, serialId: null, refType: { not: "STATUS" } } });
  const serialMode = serialCount > 0 || (lot.item.serialTracked && lotLevelRows === 0);
  if (q > 0) {
    const base = {
      itemId: lot.itemId, lotId: lot.id, warehouseId, date: day, refType: "ADJUSTMENT", refId: null, refNo: null,
      remarks: input.reason, createdById: user.id,
    };
    if (serialMode) {
      if (!isWholeNumber(q)) fail(`Lot ${lot.lotNo} is serial-tracked: add whole units`);
      const units = Math.round(q);
      let serialNos = input.serialNos;
      if (!serialNos.length && input.autoSerials) serialNos = await serialBlock(tx, lot.itemId, units);
      if (serialNos.length !== units) fail(`Adding ${units} unit(s) needs ${units} new serial number(s); ${serialNos.length} entered`);
      checkSerialFormat(serialNos);
      await assertSerialsFree(tx, lot.item, serialNos);
      await tx.serialNumber.createMany({
        data: serialNos.map((serialNo) => ({
          serialNo, itemId: lot.itemId, lotId: lot.id, warehouseId, status: "IN_STOCK" as const, sourceType: "ADJUSTMENT" as const,
          sourceId: lot.id, sourceNo: lot.lotNo, remarks: input.reason, createdById: user.id,
        })),
      });
      const created = await tx.serialNumber.findMany({ where: { lotId: lot.id, serialNo: { in: serialNos } }, select: { id: true } });
      await writeMoves(tx, created.map((s) => ({ ...base, serialId: s.id, qtyIn: 1 })));
    } else {
      if (input.serialNos.length) fail(`Lot ${lot.lotNo} carries no serial numbers; enter a quantity only`);
      await writeMoves(tx, [{ ...base, qtyIn: q }]);
    }
  } else {
    await takeFromLot(tx, {
      lot, warehouseId, day, qty: -q, serialIds: input.serialIds, refType: "ADJUSTMENT", refId: null, refNo: null,
      serialStatus: "SCRAPPED", partyId: null, remarks: input.reason,
    }, user);
  }
  const after = await syncLotCache(tx, lot.id);
  await audit(user.email, "ADJUST", "InventoryLot", lot.id, tx);
  return { id: lot.id, lotNo: lot.lotNo, adjusted: q, qtyAvailable: after.qtyAvailable, status: after.status };
}

const transferSchema = z.object({
  fromWarehouseId: idOpt,
  toWarehouseId: idReq("the destination warehouse"),
  qty: qtyReq("quantity"),
  date: text(30),
  reason: text(500),
  serialIds: idList,
});

async function transferLot(tx: DbClient, lot: LotForAction, body: unknown, user: SessionUser) {
  const input = parseInput(transferSchema, body);
  const from = await pickWarehouse(tx, lot, input.fromWarehouseId, true);
  const to = await activeWarehouse(tx, input.toWarehouseId);
  if (from === to.id) fail("Pick a different destination warehouse");
  const q = r3(input.qty);
  if (q <= 0) fail("Enter a quantity greater than zero");
  const today = businessDay();
  const day = dayValue(input.date, "date") ?? today;
  if (day.getTime() > today.getTime()) fail("The transfer date cannot be in the future");
  const available = await issuableOn(tx, lot.id, from, day);
  if (q > available + EPS) fail(`Lot ${lot.lotNo} has only ${available} available in ${await warehouseCode(tx, from)} on ${fmtDate(day)}`, 409);
  const remarks = input.reason || `Transfer to ${to.code}`;
  const out = { itemId: lot.itemId, lotId: lot.id, warehouseId: from, date: day, refType: "TRANSFER", refNo: to.code, remarks, createdById: user.id };
  const inn = { ...out, warehouseId: to.id, refNo: await warehouseCode(tx, from) };
  const serialCount = await tx.serialNumber.count({ where: { lotId: lot.id } });
  if (serialCount > 0) {
    if (!isWholeNumber(q)) fail(`Lot ${lot.lotNo} is serial-tracked: move whole units`);
    const ids = [...new Set(input.serialIds)];
    if (ids.length !== Math.round(q)) fail(`Select the ${Math.round(q)} serial number(s) to move (${ids.length} selected)`);
    const moved = await tx.serialNumber.updateMany({
      where: { id: { in: ids }, lotId: lot.id, status: "IN_STOCK", warehouseId: from },
      data: { warehouseId: to.id },
    });
    if (moved.count !== ids.length) fail("Some selected serials are not in stock in the source warehouse", 409);
    await writeMoves(tx, ids.flatMap((serialId) => [{ ...out, serialId, qtyOut: 1 }, { ...inn, serialId, qtyIn: 1 }]));
  } else {
    if (input.serialIds.length) fail(`Lot ${lot.lotNo} carries no serial numbers; enter a quantity only`);
    await writeMoves(tx, [{ ...out, qtyOut: q }, { ...inn, qtyIn: q }]);
  }
  if (lot.warehouseId === from && (await lotBalance(tx, lot.id, from)) <= EPS) {
    await tx.inventoryLot.update({ where: { id: lot.id }, data: { warehouseId: to.id } });
  }
  const after = await syncLotCache(tx, lot.id);
  await audit(user.email, "TRANSFER", "InventoryLot", lot.id, tx);
  return { id: lot.id, lotNo: lot.lotNo, moved: q, to: to.code, qtyAvailable: after.qtyAvailable };
}

async function voidLot(tx: DbClient, lot: LotForAction, input: StatusActionInput, user: SessionUser) {
  if (!input.reason) fail("Give the reason for voiding the lot");
  const other = await tx.lotMovement.findFirst({
    where: { lotId: lot.id, refType: { notIn: ["GRN", "OPENING", "PRODUCTION_OUTPUT", "STATUS"] } },
    select: { refType: true, refNo: true },
  });
  if (other) {
    fail(`Lot ${lot.lotNo} already has movements (${movementLabel(other.refType)}${other.refNo ? ` ${other.refNo}` : ""}); reverse them before voiding the lot`, 409);
  }
  const links = await tx.lotGenealogy.count({ where: { OR: [{ parentLotId: lot.id }, { childLotId: lot.id }] } });
  if (links) fail(`Lot ${lot.lotNo} is part of a production genealogy and cannot be voided`, 409);
  const ncrs = await tx.qualityNcr.count({ where: { lotId: lot.id } });
  if (ncrs) fail(`Lot ${lot.lotNo} has ${ncrs} NCR${ncrs === 1 ? "" : "s"} and cannot be voided`, 409);
  const serials = await tx.serialNumber.findMany({
    where: { lotId: lot.id },
    select: { status: true, _count: { select: { serviceCalls: true, serviceContracts: true } } },
  });
  if (serials.some((s) => s.status !== "IN_STOCK" || s._count.serviceCalls > 0 || s._count.serviceContracts > 0)) {
    fail(`Some serial numbers of lot ${lot.lotNo} are in use, so the lot cannot be voided`, 409);
  }
  await tx.lotMovement.deleteMany({ where: { lotId: lot.id } });
  await tx.serialNumber.deleteMany({ where: { lotId: lot.id } });
  await tx.inventoryLot.delete({ where: { id: lot.id } });
  await audit(user.email, "VOID", "InventoryLot", lot.id, tx);
  return { id: lot.id, lotNo: lot.lotNo, voided: true };
}

export async function lotActionTx(tx: DbClient, id: number, action: LotActionName, body: unknown, user: SessionUser) {
  requireModule(user, "lots", "write", "change lots");
  const lot = await tx.inventoryLot.findUnique({ where: { id }, select: LOT_ACTION_SELECT });
  if (!lot) fail("Lot not found", 404);
  switch (action) {
    case "release": return releaseLot(tx, lot, parseInput(statusActionSchema, body), user);
    case "reject": return rejectLot(tx, lot, parseInput(statusActionSchema, body), user);
    case "hold": return holdLot(tx, lot, parseInput(statusActionSchema, body), user);
    case "unhold": return unholdLot(tx, lot, parseInput(statusActionSchema, body), user);
    case "adjust": return adjustLot(tx, lot, body, user);
    case "transfer": return transferLot(tx, lot, body, user);
    case "void": return voidLot(tx, lot, parseInput(statusActionSchema, body), user);
  }
}

export async function lotAction(id: number, action: LotActionName, body: unknown, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => lotActionTx(tx, id, action, body, user), TX_OPTS);
  return ok(result);
}

/**
 * Integration hook for the quality module: when a check passes, release the quarantined lots of its
 * GRN / production batch / jobcard. Returns the lot numbers released.
 */
export async function releaseLotsForQualityCheck(tx: DbClient, qcId: number, user: SessionUser): Promise<string[]> {
  const qc = await tx.qualityCheck.findUnique({ where: { id: qcId }, select: QC_SELECT });
  if (!qc || qc.result !== "PASS") return [];
  const or: Prisma.InventoryLotWhereInput[] = [];
  if (qc.grnId) or.push({ grnLine: { grnId: qc.grnId } });
  if (qc.grnLineId) or.push({ grnLineId: qc.grnLineId });
  if (qc.productionBatchId) or.push({ productionBatchId: qc.productionBatchId });
  // only a check of the jobcard itself covers its batches (a job-work GRN check carries the jobcard too)
  if (qc.jobcardId && qc.refType === "JOBCARD") or.push({ productionBatch: { jobcardId: qc.jobcardId } });
  if (qc.refType === "GRN") or.push({ sourceType: "GRN", sourceNo: qc.refNo });
  if (qc.refType === "PRODUCTION") or.push({ sourceType: "PRODUCTION", sourceNo: qc.refNo });
  if (!or.length) return [];
  const lots = await tx.inventoryLot.findMany({ where: { status: "QUARANTINE", OR: or }, select: LOT_ACTION_SELECT });
  const today = businessDay();
  const released: string[] = [];
  for (const lot of lots) {
    if (isExpiredOn(lot.expiryDate, today) || !qcMatchesLot(qc, lot)) continue;
    await releaseLot(tx, lot, { reason: "", qualityCheckId: qc.id, downstream: false }, user);
    released.push(lot.lotNo);
  }
  return released;
}

/**
 * Round-3 hook for the quality module: bring the quarantined lots of a decided check in line with
 * its decision. Idempotent; only QUARANTINE lots of the check's source that fit its item change.
 * - PASS: released (releaseLotsForQualityCheck).
 * - FAIL of a gate check with a USE_AS_IS disposition: released as a concession, within what it accepted.
 * - FAIL that accepted nothing: rejected with the check, when the user may change lots (lots write);
 *   a gate check only once its reject disposition is chosen (USE_AS_IS is a concession, not a rejection).
 * - Anything else (a partial result): left in quarantine — which lot holds the rejected units is the
 *   store's call (Lots → release within the accepted quantity / reject).
 */
export async function settleLotsForQualityCheck(tx: DbClient, qcId: number, user: SessionUser): Promise<{ released: string[]; rejected: string[] }> {
  const none = { released: [] as string[], rejected: [] as string[] };
  const qc = await tx.qualityCheck.findUnique({ where: { id: qcId }, select: QC_SELECT });
  if (!qc || qc.result === "PENDING") return none;
  if (qc.result === "PASS") return { released: await releaseLotsForQualityCheck(tx, qc.id, user), rejected: [] };
  if (qc.result !== "FAIL") return none;
  const gate = isGateCheck(qc);
  const concession = gate && qc.rejectDisposition === "USE_AS_IS";
  const nothingAccepted = qn(qc.acceptedQty) <= EPS;
  const rejects = !concession && nothingAccepted && (!gate || Boolean(qc.rejectDisposition)) && can(user.role, "lots", "write");
  if (!concession && !rejects) return none;
  const or: Prisma.InventoryLotWhereInput[] = [];
  if (qc.grnLineId) or.push({ grnLineId: qc.grnLineId });
  else if (qc.grnId) or.push({ grnLine: { grnId: qc.grnId } });
  if (qc.productionBatchId) or.push({ productionBatchId: qc.productionBatchId });
  if (qc.jobcardId && qc.refType === "JOBCARD") or.push({ productionBatch: { jobcardId: qc.jobcardId } });
  if (qc.refType === "GRN") or.push({ sourceType: "GRN", sourceNo: qc.refNo });
  if (qc.refType === "PRODUCTION") or.push({ sourceType: "PRODUCTION", sourceNo: qc.refNo });
  if (!or.length) return none;
  const lots = (await tx.inventoryLot.findMany({ where: { status: "QUARANTINE", OR: or }, select: LOT_ACTION_SELECT, orderBy: { id: "asc" } }))
    .filter((lot) => qcMatchesLot(qc, lot));
  const out = { released: [] as string[], rejected: [] as string[] };
  if (concession) {
    const releasable = gateReleasable(qc) ?? 0;
    let used = await releasedWith(tx, qc.id);
    const today = businessDay();
    for (const lot of lots) {
      const qty = r3(Math.max(0, await lotBalance(tx, lot.id)));
      if (isExpiredOn(lot.expiryDate, today) || used + qty > releasable + EPS) continue;
      await releaseLot(tx, lot, { reason: "", qualityCheckId: qc.id, downstream: false }, user);
      used = r3(used + qty);
      out.released.push(lot.lotNo);
    }
    return out;
  }
  for (const lot of lots) {
    await lotActionTx(tx, lot.id, "reject", { qualityCheckId: qc.id, reason: `QC ${qc.number} failed` }, user);
    out.rejected.push(lot.lotNo);
  }
  return out;
}

/* ───────── PUT /lots/:id — supplier lot no, mfg / expiry dates, remarks ───────── */

const UPDATE_FIELDS = ["supplierLotNo", "mfgDate", "expiryDate", "remarks"] as const;
const updateSchema = z.object({ supplierLotNo: text(60), mfgDate: text(30), expiryDate: text(30), remarks: text(500) });

/** Partial update: only the fields sent change; an empty value or null clears one. */
export async function updateLotTx(tx: DbClient, id: number, body: unknown, user: SessionUser) {
  requireModule(user, "lots", "write", "edit lots");
  const input = parseInput(updateSchema, body);
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const has = (k: (typeof UPDATE_FIELDS)[number]) => raw[k] !== undefined;
  if (!UPDATE_FIELDS.some(has)) fail(`Send at least one of ${UPDATE_FIELDS.join(", ")}`);
  const lot = await tx.inventoryLot.findUnique({ where: { id }, select: LOT_ACTION_SELECT });
  if (!lot) fail("Lot not found", 404);
  const mfg = has("mfgDate") ? dayValue(input.mfgDate, "mfg date") : lot.mfgDate;
  let expiry = has("expiryDate") ? dayValue(input.expiryDate, "expiry date") : lot.expiryDate;
  if (!expiry && mfg && lot.item.shelfLifeDays) expiry = expiryFrom(mfg, lot.item.shelfLifeDays);
  if (mfg && expiry && expiry.getTime() <= mfg.getTime()) fail("The expiry date must be after the mfg date");
  if (lot.item.shelfLifeDays && !expiry) fail(`${lot.item.code} has a shelf life: keep an mfg date or an expiry date`);
  const received = (await receiptDates(tx, [lot.id])).get(lot.id);
  if (mfg && received && mfg.getTime() > received.getTime()) fail(`The mfg date cannot be after the receipt date (${fmtDate(received)})`);
  const supplierLotNo = has("supplierLotNo") ? (input.supplierLotNo ? normalizeCode(input.supplierLotNo) : null) : lot.supplierLotNo;
  if (has("supplierLotNo") && supplierLotNo && !LOT_NO_RE.test(supplierLotNo)) fail("Invalid supplier lot number (letters, digits, space and . _ / # -)");
  const remarks = has("remarks") ? input.remarks || null : lot.remarks;
  let next: LotStatus | null = null;
  if (lot.status === "EXPIRED" && !isExpiredOn(expiry, businessDay())) {
    // back to what the lot was before it expired: a hold or a quarantine is not lifted by a date fix
    const last = await tx.lotMovement.findFirst({
      where: { lotId: lot.id, refType: "STATUS", refNo: { endsWith: ">EXPIRED" } },
      orderBy: { id: "desc" },
      select: { refNo: true },
    });
    const before = last?.refNo?.split(">")[0];
    if (before === "ON_HOLD" || before === "QUARANTINE") next = before;
    else next = lot.item.qcRequired && !(lot.qualityCheck?.result === "PASS" && qcMatchesLot(lot.qualityCheck, lot)) ? "QUARANTINE" : "RELEASED";
  }
  await tx.inventoryLot.update({
    where: { id },
    data: { supplierLotNo, mfgDate: mfg, expiryDate: expiry, remarks, ...(next ? { status: next } : {}) },
  });
  if (next) {
    await statusEvent(tx, lot, "EXPIRED", next, `Expiry corrected to ${expiry ? fmtDate(expiry) : "none"}`, user);
    await syncLotCache(tx, id);
  }
  await audit(user.email, "UPDATE", "InventoryLot", id, tx);
  return { id, lotNo: lot.lotNo, status: next ?? lot.status, expiryDate: iso(expiry) };
}

export async function updateLot(id: number, body: unknown, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => updateLotTx(tx, id, body, user), TX_OPTS);
  return ok(result);
}

/* ───────── POST /lots/expire-due ───────── */

export async function expireDueLotsTx(tx: DbClient, user: SessionUser) {
  requireModule(user, "lots", "write", "change lots");
  const today = businessDay();
  const due = await tx.inventoryLot.findMany({
    where: { status: { in: ["RELEASED", "QUARANTINE", "ON_HOLD"] }, expiryDate: { lt: today }, qtyAvailable: { gt: 0 } },
    select: { id: true, lotNo: true, itemId: true, warehouseId: true, status: true, expiryDate: true },
  });
  for (const lot of due) {
    await tx.inventoryLot.update({ where: { id: lot.id }, data: { status: "EXPIRED" } });
    await statusEvent(tx, lot, lot.status, "EXPIRED", `Expired on ${fmtDate(lot.expiryDate)}`, user);
    await audit(user.email, "EXPIRE", "InventoryLot", lot.id, tx);
  }
  return { expired: due.length, lots: due.map((l) => l.lotNo) };
}

export async function expireDueLots(user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => expireDueLotsTx(tx, user), TX_OPTS);
  return ok(result);
}

/* ───────── item tracking settings ───────── */

const settingsSchema = z.object({
  lotTracked: flagOpt,
  serialTracked: flagOpt,
  shelfLifeDays: z.union([z.number(), z.string(), z.null()]).optional(),
});

export async function updateTrackingTx(tx: DbClient, itemId: number, body: unknown, user: SessionUser) {
  requireModule(user, "lots", "write", "change lot settings");
  requireModule(user, "items", "write", "change item settings");
  const input = parseInput(settingsSchema, body);
  const item = await tx.item.findUnique({ where: { id: itemId }, select: ITEM_SELECT });
  if (!item) fail("Item not found", 404);
  const lotTracked = input.lotTracked ?? item.lotTracked;
  const serialTracked = input.serialTracked ?? item.serialTracked;
  let shelfLifeDays = item.shelfLifeDays;
  if (input.shelfLifeDays !== undefined) {
    if (input.shelfLifeDays === null || input.shelfLifeDays === "") shelfLifeDays = null;
    else {
      const n = Number(input.shelfLifeDays);
      if (!Number.isInteger(n) || n < 1 || n > 36500) fail("shelfLifeDays: enter whole days between 1 and 36500, or leave it blank");
      shelfLifeDays = n;
    }
  }
  if ((lotTracked || serialTracked) && item.type === "SERVICE") fail(`${item.code} is a service item; services cannot be lot or serial tracked`);
  if (!lotTracked && !serialTracked && isTracked(item)) {
    const holding = await tx.inventoryLot.count({ where: { itemId, qtyAvailable: { gt: 0 } } });
    if (holding) fail(`${holding} lot${holding === 1 ? "" : "s"} of ${item.code} still hold stock; consume, adjust or void them before turning tracking off`, 409);
  }
  if (!serialTracked && item.serialTracked) {
    const inStock = await tx.serialNumber.count({ where: { itemId, status: "IN_STOCK" } });
    if (inStock) fail(`${inStock} serial number${inStock === 1 ? "" : "s"} of ${item.code} ${inStock === 1 ? "is" : "are"} still in stock; turn serial tracking off once they have left`, 409);
  }
  await tx.item.update({ where: { id: itemId }, data: { lotTracked, serialTracked, shelfLifeDays } });
  await audit(user.email, "UPDATE_TRACKING", "Item", itemId, tx);
  return { id: itemId, code: item.code, lotTracked, serialTracked, shelfLifeDays };
}

export async function updateTracking(itemId: number, body: unknown, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction((tx) => updateTrackingTx(tx, itemId, body, user), TX_OPTS);
  return ok(result);
}

export type TrackingRow = {
  id: number; code: string; name: string; type: string; isActive: boolean; uom: string; category: string | null;
  lotTracked: boolean; serialTracked: boolean; shelfLifeDays: number | null; qcRequired: boolean;
  lots: number; lotQty: number; serialsInStock: number;
};

export async function trackingSettings(db: DbClient = prisma): Promise<TrackingRow[]> {
  const items = await db.item.findMany({
    orderBy: { code: "asc" },
    select: {
      id: true, code: true, name: true, type: true, isActive: true, lotTracked: true, serialTracked: true, shelfLifeDays: true,
      qcRequired: true, uom: { select: { code: true } }, category: { select: { name: true } },
    },
  });
  const lots = await db.inventoryLot.groupBy({ by: ["itemId"], _count: { _all: true }, _sum: { qtyAvailable: true } });
  const serials = await db.serialNumber.groupBy({ by: ["itemId"], where: { status: "IN_STOCK" }, _count: { _all: true } });
  const lotMap = new Map(lots.map((l) => [l.itemId, { n: l._count._all, qty: qn(l._sum.qtyAvailable) }]));
  const serialMap = new Map(serials.map((s) => [s.itemId, s._count._all]));
  return items.map((i) => ({
    id: i.id, code: i.code, name: i.name, type: i.type, isActive: i.isActive, uom: i.uom?.code ?? "", category: i.category?.name ?? null,
    lotTracked: i.lotTracked, serialTracked: i.serialTracked, shelfLifeDays: i.shelfLifeDays, qcRequired: i.qcRequired,
    lots: lotMap.get(i.id)?.n ?? 0, lotQty: lotMap.get(i.id)?.qty ?? 0, serialsInStock: serialMap.get(i.id) ?? 0,
  }));
}

/* ───────── reads: lists, detail, overview ───────── */

export type LotListFilters = {
  status?: string | null; itemId?: number | null; warehouseId?: number | null; expiry?: string | null; q?: string | null;
  source?: string | null; withStock?: boolean;
};

export async function listLots(f: LotListFilters = {}, db: DbClient = prisma) {
  const today = businessDay();
  const and: Prisma.InventoryLotWhereInput[] = [];
  if (f.status && (LOT_STATUSES as readonly string[]).includes(f.status)) and.push({ status: f.status as LotStatus });
  if (f.itemId) and.push({ itemId: f.itemId });
  if (f.source && ["GRN", "PRODUCTION", "OPENING", "CUSTOMER", "RETURN", "ADJUSTMENT"].includes(f.source)) and.push({ sourceType: f.source as LotSourceType });
  if (f.withStock) and.push({ qtyAvailable: { gt: 0 } });
  if (f.expiry === "30") {
    and.push({ expiryDate: { gte: today, lte: addDays(today, EXPIRY_WARN_DAYS) }, qtyAvailable: { gt: 0 }, status: { notIn: ["CONSUMED", "REJECTED"] } });
  } else if (f.expiry === "expired") {
    and.push({ expiryDate: { lt: today }, qtyAvailable: { gt: 0 } });
  } else if (f.expiry === "none") {
    and.push({ expiryDate: null });
  }
  const q = f.q?.trim();
  if (q) {
    const up = normalizeCode(q);
    and.push({
      OR: [
        { lotNo: { contains: up } }, { supplierLotNo: { contains: up } }, { sourceNo: { contains: up } },
        { item: { code: { contains: up } } }, { item: { name: { contains: q } } },
      ],
    });
  }
  let lots = await db.inventoryLot.findMany({
    where: and.length ? { AND: and } : {},
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 3000,
    select: {
      id: true, lotNo: true, supplierLotNo: true, status: true, holdReason: true, qtyReceived: true, qtyAvailable: true, unitCost: true,
      mfgDate: true, expiryDate: true, sourceType: true, sourceId: true, sourceNo: true, createdAt: true, warehouseId: true,
      item: { select: { id: true, code: true, name: true, uom: { select: { code: true } } } },
      warehouse: { select: { code: true } },
      party: { select: { id: true, name: true } },
      _count: { select: { serials: true } },
    },
  });
  const balances = await warehouseBalances(db, lots.map((l) => l.id));
  if (f.warehouseId) {
    const wh = f.warehouseId;
    lots = lots.filter((l) => (balances.get(l.id) ?? []).some((b) => b.warehouseId === wh && b.qty > EPS) || l.warehouseId === wh);
  }
  const whIds = [...new Set([...balances.values()].flat().map((b) => b.warehouseId))];
  const codes = new Map((await db.warehouse.findMany({ where: { id: { in: whIds } }, select: { id: true, code: true } })).map((w) => [w.id, w.code]));
  return lots.map((l) => ({
    ...l,
    stores: (balances.get(l.id) ?? []).filter((b) => b.qty > EPS).map((b) => ({ warehouseId: b.warehouseId, code: codes.get(b.warehouseId) ?? `#${b.warehouseId}`, qty: b.qty })),
  }));
}

export async function lotOverview(db: DbClient = prisma) {
  const today = businessDay();
  const open: LotStatus[] = ["RELEASED", "QUARANTINE", "ON_HOLD"];
  const byStatus = await db.inventoryLot.groupBy({ by: ["status"], where: { qtyAvailable: { gt: 0 } }, _count: { _all: true } });
  const allByStatus = await db.inventoryLot.groupBy({ by: ["status"], _count: { _all: true } });
  const statusCounts: Record<string, number> = {};
  for (const s of allByStatus) statusCounts[s.status] = s._count._all;
  const withStockByStatus: Record<string, number> = {};
  for (const s of byStatus) withStockByStatus[s.status] = s._count._all;
  const withStock = await db.inventoryLot.count({ where: { qtyAvailable: { gt: 0 } } });
  const expiring = await db.inventoryLot.count({
    where: { qtyAvailable: { gt: 0 }, status: { in: open }, expiryDate: { gte: today, lte: addDays(today, EXPIRY_WARN_DAYS) } },
  });
  const expiredDue = await db.inventoryLot.count({ where: { qtyAvailable: { gt: 0 }, status: { in: open }, expiryDate: { lt: today } } });
  const serialsInStock = await db.serialNumber.count({ where: { status: "IN_STOCK" } });
  const trackedItemCount = await db.item.count({ where: { OR: [{ lotTracked: true }, { serialTracked: true }] } });
  return { statusCounts, withStockByStatus, withStock, expiring, expiredDue, serialsInStock, trackedItems: trackedItemCount };
}

export async function lotDetail(id: number, db: DbClient = prisma) {
  const lot = await db.inventoryLot.findUnique({
    where: { id },
    select: {
      id: true, lotNo: true, itemId: true, warehouseId: true, supplierLotNo: true, mfgDate: true, expiryDate: true, status: true,
      holdReason: true, qtyReceived: true, qtyAvailable: true, unitCost: true, sourceType: true, sourceId: true, sourceNo: true,
      grnLineId: true, productionBatchId: true, qualityCheckId: true, partyId: true, remarks: true, createdById: true,
      createdAt: true, updatedAt: true,
      item: { select: ITEM_SELECT },
      warehouse: { select: { id: true, code: true, name: true } },
      party: { select: { id: true, code: true, name: true } },
      grnLine: { select: { id: true, qtyAccepted: true, grn: { select: { id: true, number: true, date: true } } } },
      productionBatch: { select: { id: true, number: true, date: true, completedAt: true, qtyProduced: true, jobcard: { select: { id: true, number: true } } } },
      qualityCheck: { select: { id: true, number: true, result: true, date: true } },
      consumedInto: {
        orderBy: { id: "asc" },
        select: {
          id: true, qty: true, productionBatch: { select: { id: true, number: true } },
          childLot: { select: { id: true, lotNo: true, status: true, item: { select: { code: true, name: true } } } },
        },
      },
      producedFrom: {
        orderBy: { id: "asc" },
        select: {
          id: true, qty: true, productionBatch: { select: { id: true, number: true } },
          parentLot: { select: { id: true, lotNo: true, status: true, supplierLotNo: true, item: { select: { code: true, name: true } } } },
        },
      },
      ncrs: { orderBy: { date: "desc" }, select: { id: true, number: true, status: true, date: true, description: true } },
    },
  });
  if (!lot) return null;
  const rawMoves = await db.lotMovement.findMany({
    where: { lotId: id },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: {
      id: true, date: true, refType: true, refId: true, refNo: true, qtyIn: true, qtyOut: true, remarks: true, createdAt: true,
      createdById: true, warehouseId: true, warehouse: { select: { code: true } }, serial: { select: { id: true, serialNo: true } },
    },
  });
  let running = 0;
  const movements = rawMoves.map((m) => {
    running = r3(running + Number(m.qtyIn) - Number(m.qtyOut));
    return { ...m, qtyIn: qn(m.qtyIn), qtyOut: qn(m.qtyOut), balance: running };
  });
  const serials = await db.serialNumber.findMany({
    where: { lotId: id },
    orderBy: { serialNo: "asc" },
    take: 1000,
    select: {
      id: true, serialNo: true, status: true, dispatchedAt: true, warrantyUntil: true,
      warehouse: { select: { code: true } }, party: { select: { id: true, name: true } },
    },
  });
  const serialTotal = await db.serialNumber.count({ where: { lotId: id } });
  const serialStatus = await db.serialNumber.groupBy({ by: ["status"], where: { lotId: id }, _count: { _all: true } });
  const balanceRows = (await warehouseBalances(db, [id])).get(id) ?? [];
  const whCodes = new Map((await db.warehouse.findMany({ where: { id: { in: balanceRows.map((b) => b.warehouseId) } }, select: { id: true, code: true } })).map((w) => [w.id, w.code]));
  const balances = balanceRows.map((b) => ({ ...b, code: whCodes.get(b.warehouseId) ?? `#${b.warehouseId}` }));
  const userIds = [...new Set([lot.createdById, ...rawMoves.map((m) => m.createdById)].filter((x): x is number => typeof x === "number"))];
  const users = new Map((await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const qcOptions = await lotQcOptions(id, db);
  const receivedAt = (await receiptDates(db, [id])).get(id) ?? lot.createdAt;
  return {
    lot, movements, serials, serialTotal, balances, qcOptions, receivedAt,
    serialCounts: Object.fromEntries(serialStatus.map((s) => [s.status, s._count._all])) as Record<string, number>,
    userName: (uid: number | null) => (uid ? users.get(uid) ?? null : null),
  };
}

export type SerialFilters = { status?: string | null; itemId?: number | null; lotId?: number | null; q?: string | null; warranty?: string | null };

export async function listSerials(f: SerialFilters = {}, db: DbClient = prisma) {
  const and: Prisma.SerialNumberWhereInput[] = [];
  if (f.status && (SERIAL_STATUSES as readonly string[]).includes(f.status)) and.push({ status: f.status as SerialStatus });
  if (f.itemId) and.push({ itemId: f.itemId });
  if (f.lotId) and.push({ lotId: f.lotId });
  const today = businessDay();
  if (f.warranty === "active") and.push({ warrantyUntil: { gte: today } });
  if (f.warranty === "expired") and.push({ warrantyUntil: { lt: today } });
  const q = f.q?.trim();
  if (q) {
    const up = normalizeCode(q);
    and.push({ OR: [{ serialNo: { contains: up } }, { lot: { lotNo: { contains: up } } }, { item: { code: { contains: up } } }, { party: { name: { contains: q } } }] });
  }
  return db.serialNumber.findMany({
    where: and.length ? { AND: and } : {},
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: 5000,
    select: {
      id: true, serialNo: true, status: true, dispatchedAt: true, warrantyUntil: true, sourceType: true, sourceId: true, sourceNo: true,
      createdAt: true, item: { select: { id: true, code: true, name: true } }, lot: { select: { id: true, lotNo: true } },
      warehouse: { select: { code: true } }, party: { select: { id: true, name: true } }, _count: { select: { serviceCalls: true } },
    },
  });
}

export async function serialDetail(id: number, db: DbClient = prisma) {
  const serial = await db.serialNumber.findUnique({
    where: { id },
    select: {
      id: true, serialNo: true, status: true, dispatchedAt: true, warrantyUntil: true, sourceType: true, sourceId: true, sourceNo: true,
      remarks: true, createdAt: true, item: { select: { id: true, code: true, name: true } }, lot: { select: { id: true, lotNo: true, status: true } },
      warehouse: { select: { id: true, code: true } }, party: { select: { id: true, code: true, name: true } },
      serviceCalls: { orderBy: { openedAt: "desc" }, select: { id: true, number: true, status: true, openedAt: true } },
    },
  });
  if (!serial) return null;
  return { serial, movements: await listMovements({ serialId: id }, db) };
}

export type MovementFilters = {
  lotId?: number | null; serialId?: number | null; itemId?: number | null; refType?: string | null; refId?: number | null;
  warehouseId?: number | null; take?: number | null;
};

export async function listMovements(f: MovementFilters = {}, db: DbClient = prisma) {
  const where: Prisma.LotMovementWhereInput = {};
  if (f.lotId) where.lotId = f.lotId;
  if (f.serialId) where.serialId = f.serialId;
  if (f.itemId) where.itemId = f.itemId;
  if (f.refType) where.refType = f.refType;
  if (f.refId) where.refId = f.refId;
  if (f.warehouseId) where.warehouseId = f.warehouseId;
  const take = Math.min(Math.max(1, f.take ?? 500), 2000);
  const rows = await db.lotMovement.findMany({
    where,
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take,
    select: {
      id: true, date: true, refType: true, refId: true, refNo: true, qtyIn: true, qtyOut: true, remarks: true, itemId: true,
      lotId: true, serialId: true, item: { select: { code: true } }, lot: { select: { lotNo: true } },
      serial: { select: { serialNo: true } }, warehouse: { select: { code: true } },
    },
  });
  return rows.map((r) => ({ ...r, qtyIn: qn(r.qtyIn), qtyOut: qn(r.qtyOut) }));
}

/* ───────── reconciliation: stock ledger vs lot balances ───────── */

export type ReconRow = {
  key: string; itemId: number; itemCode: string; itemName: string; uom: string; serialTracked: boolean;
  shelfLifeDays: number | null; qcRequired: boolean;
  warehouseId: number; warehouseCode: string; ledgerQty: number; lotQty: number; untracked: number; serialsInStock: number;
  state: "MATCHED" | "UNTRACKED" | "OVER" | "SHOP_FLOOR"; serialGap: boolean;
  /** First stock ledger day of the item in the warehouse (YYYY-MM-DD): the natural date for opening lots. */
  firstLedgerDay: string | null;
};

export async function lotReconciliation(db: DbClient = prisma): Promise<{ rows: ReconRow[]; counts: Record<ReconRow["state"], number> }> {
  const counts: Record<ReconRow["state"], number> = { MATCHED: 0, UNTRACKED: 0, OVER: 0, SHOP_FLOOR: 0 };
  const items = await db.item.findMany({
    where: { OR: [{ lotTracked: true }, { serialTracked: true }] },
    select: { id: true, code: true, name: true, serialTracked: true, shelfLifeDays: true, qcRequired: true, uom: { select: { code: true } } },
    orderBy: { code: "asc" },
  });
  if (!items.length) return { rows: [], counts };
  const ids = items.map((i) => i.id);
  const ledger = await db.stockLedger.groupBy({ by: ["itemId", "warehouseId"], where: { itemId: { in: ids } }, _sum: { qtyIn: true, qtyOut: true }, _min: { date: true } });
  const lots = await db.lotMovement.groupBy({ by: ["itemId", "warehouseId"], where: { itemId: { in: ids }, lotId: { not: null } }, _sum: { qtyIn: true, qtyOut: true } });
  const serials = await db.serialNumber.groupBy({ by: ["itemId", "warehouseId"], where: { itemId: { in: ids }, status: "IN_STOCK" }, _count: { _all: true } });
  const whs = new Map((await db.warehouse.findMany({ select: { id: true, code: true } })).map((w) => [w.id, w.code]));
  const cells = new Map<string, { itemId: number; warehouseId: number; ledger: number; lots: number; serials: number; first: Date | null }>();
  const cell = (itemId: number, warehouseId: number) => {
    const key = `${itemId}:${warehouseId}`;
    const c = cells.get(key) ?? { itemId, warehouseId, ledger: 0, lots: 0, serials: 0, first: null };
    cells.set(key, c);
    return c;
  };
  for (const r of ledger) {
    const c = cell(r.itemId, r.warehouseId);
    c.ledger = netOf(r._sum);
    c.first = r._min.date ?? null;
  }
  for (const r of lots) if (r.warehouseId) cell(r.itemId, r.warehouseId).lots = netOf(r._sum);
  for (const r of serials) if (r.warehouseId) cell(r.itemId, r.warehouseId).serials = r._count._all;
  const itemMap = new Map(items.map((i) => [i.id, i]));
  const rows: ReconRow[] = [];
  for (const [key, c] of cells) {
    if (Math.abs(c.ledger) <= EPS && Math.abs(c.lots) <= EPS && c.serials === 0) continue;
    const item = itemMap.get(c.itemId);
    if (!item) continue;
    const code = whs.get(c.warehouseId) ?? `#${c.warehouseId}`;
    const untracked = r3(c.ledger - c.lots);
    const state: ReconRow["state"] = code === SHOP_FLOOR_WAREHOUSE && c.lots <= EPS ? "SHOP_FLOOR"
      : Math.abs(untracked) <= EPS ? "MATCHED" : untracked > 0 ? "UNTRACKED" : "OVER";
    counts[state] += 1;
    rows.push({
      key, itemId: c.itemId, itemCode: item.code, itemName: item.name, uom: item.uom?.code ?? "", serialTracked: item.serialTracked,
      shelfLifeDays: item.shelfLifeDays, qcRequired: item.qcRequired, warehouseId: c.warehouseId, warehouseCode: code, ledgerQty: c.ledger, lotQty: c.lots, untracked, serialsInStock: c.serials,
      state, serialGap: item.serialTracked && c.serials > 0 && Math.abs(c.serials - c.lots) > EPS,
      firstLedgerDay: c.first ? todayISO(c.first) : null,
    });
  }
  rows.sort((a, b) => a.itemCode.localeCompare(b.itemCode) || a.warehouseCode.localeCompare(b.warehouseCode));
  return { rows, counts };
}

/* ───────── work waiting for lots ───────── */

export type PendingDoc = {
  refType: AllocRefType; refId: number; refNo: string; date: Date; status: string; party: string | null; items: string[];
  required: number; allocated: number; remaining: number; over: number;
};

export async function pendingLotWork(user: SessionUser, db: DbClient = prisma) {
  const tracked = await db.item.findMany({
    where: { type: { not: "SERVICE" }, OR: [{ lotTracked: true }, { serialTracked: true }] },
    select: { id: true, code: true, name: true, uom: { select: { code: true } } },
  });
  const ids = tracked.map((i) => i.id);
  const itemMap = new Map(tracked.map((i) => [i.id, i]));
  const receipts: { grnId: number; grnNo: string; date: Date; supplier: string; grnLineId: number; itemCode: string; itemName: string; uom: string; accepted: number; lotted: number; remaining: number }[] = [];
  const production: { batchId: number; batchNo: string; date: Date; itemCode: string; itemName: string; uom: string; produced: number; lotted: number; remaining: number }[] = [];
  const allocations: PendingDoc[] = [];
  if (!ids.length) return { receipts, production, allocations, trackedItems: 0 };

  if (can(user.role, "grn", "read")) {
    const lines = await db.grnLine.findMany({
      where: { itemId: { in: ids }, qtyAccepted: { gt: 0 }, grn: { status: "ACCEPTED" } },
      orderBy: { id: "desc" },
      take: 500,
      select: { id: true, grnId: true, itemId: true, qtyAccepted: true, grn: { select: { id: true, number: true, date: true, party: { select: { name: true } } } } },
    });
    const lotted = await db.inventoryLot.groupBy({ by: ["grnLineId"], where: { grnLineId: { in: lines.map((l) => l.id) } }, _sum: { qtyReceived: true } });
    const lottedMap = new Map(lotted.map((l) => [l.grnLineId, qn(l._sum.qtyReceived)]));
    // A vendor-return GRN's job-work material went back into its lots on acceptance: nothing to record.
    const backs = await jobworkReturnsByLine(db, lines);
    for (const l of lines) {
      const item = itemMap.get(l.itemId);
      if (!item) continue;
      const accepted = qn(l.qtyAccepted);
      const done = r3((lottedMap.get(l.id) ?? 0) + (backs.get(l.id)?.qty ?? 0));
      if (accepted - done <= EPS) continue;
      receipts.push({
        grnId: l.grn.id, grnNo: l.grn.number, date: l.grn.date, supplier: l.grn.party.name, grnLineId: l.id, itemCode: item.code,
        itemName: item.name, uom: item.uom?.code ?? "", accepted, lotted: done, remaining: r3(accepted - done),
      });
    }
  }

  if (can(user.role, "production", "read")) {
    const scope = await productionBatchWhereForUser(user, db);
    const batches = await db.productionBatch.findMany({
      where: { AND: [scope, { status: "COMPLETED", itemId: { in: ids } }] },
      orderBy: { id: "desc" },
      take: 300,
      select: { id: true, number: true, date: true, completedAt: true, itemId: true, qtyProduced: true },
    });
    const lotted = await db.inventoryLot.groupBy({
      by: ["productionBatchId"],
      where: { productionBatchId: { in: batches.map((b) => b.id) }, sourceType: "PRODUCTION" },
      _sum: { qtyReceived: true },
    });
    const lottedMap = new Map(lotted.map((l) => [l.productionBatchId, qn(l._sum.qtyReceived)]));
    for (const b of batches) {
      const item = itemMap.get(b.itemId);
      if (!item) continue;
      const produced = qn(b.qtyProduced);
      const done = lottedMap.get(b.id) ?? 0;
      if (produced - done <= EPS) continue;
      production.push({
        batchId: b.id, batchNo: b.number, date: b.completedAt ?? b.date, itemCode: item.code, itemName: item.name,
        uom: item.uom?.code ?? "", produced, lotted: done, remaining: r3(produced - done),
      });
    }
  }

  type DocAcc = {
    refType: AllocRefType; refId: number; refNo: string; date: Date; status: string; party: string | null;
    items: Set<string>; need: Map<number, number>;
  };
  const docs = new Map<string, DocAcc>();
  // Documents dated before an item's first lot (tracking start) are not expected to carry lots.
  const starts = await trackingStarts(db, ids);
  const need = (refType: AllocRefType, refId: number, refNo: string, date: Date, status: string, party: string | null, itemId: number, qty: number) => {
    const start = starts.get(String(itemId));
    if (!start || dayStart(date).getTime() < start.getTime()) return;
    const key = `${refType}:${refId}`;
    const d = docs.get(key) ?? { refType, refId, refNo, date, status, party, items: new Set<string>(), need: new Map<number, number>() };
    d.need.set(itemId, r3((d.need.get(itemId) ?? 0) + qty));
    const code = itemMap.get(itemId)?.code;
    if (code && qty > 0) d.items.add(code);
    docs.set(key, d);
  };
  const readable = (t: AllocRefType) => can(user.role, ALLOC_META[t].module, "read");
  const slipScope = readable("ISSUE_SLIP") ? await issueSlipWhereForUser(user, db) : null;
  if (slipScope) {
    const lines = await db.issueSlipLine.findMany({
      where: { itemId: { in: ids }, slip: { AND: [slipScope, { status: { in: ["ISSUED", "CONSUMED"] } }] } },
      select: { slipId: true, itemId: true, qty: true, slip: { select: { number: true, date: true, status: true } } },
    });
    for (const l of lines) need("ISSUE_SLIP", l.slipId, l.slip.number, l.slip.date, l.slip.status, null, l.itemId, Number(l.qty));
    const consumedIds = [...new Set(lines.filter((l) => l.slip.status === "CONSUMED").map((l) => l.slipId))];
    if (consumedIds.length) {
      const back = await db.stockLedger.groupBy({
        by: ["refId", "itemId"],
        where: { refType: "ISSUE_SLIP_RETURN", refId: { in: consumedIds }, itemId: { in: ids } },
        _sum: { qtyIn: true },
      });
      for (const b of back) {
        const slip = lines.find((l) => l.slipId === b.refId);
        if (slip && b.refId) need("ISSUE_SLIP", b.refId, slip.slip.number, slip.slip.date, slip.slip.status, null, b.itemId, -Number(b._sum.qtyIn ?? 0));
      }
    }
  }
  if (readable("DISPATCH")) {
    const lines = await db.dispatchLine.findMany({
      where: { itemId: { in: ids }, challan: { status: { in: DISPATCH_MOVED } } },
      select: { challanId: true, itemId: true, qty: true, challan: { select: { number: true, date: true, status: true, party: { select: { name: true } } } } },
    });
    for (const l of lines) need("DISPATCH", l.challanId, l.challan.number, l.challan.date, l.challan.status, l.challan.party.name, l.itemId, Number(l.qty));
  }
  if (readable("DLC")) {
    const lines = await db.deliveryChallanLine.findMany({
      where: { itemId: { in: ids }, challan: { status: { in: DLC_MOVED } } },
      select: { challanId: true, itemId: true, qty: true, returnedQty: true, challan: { select: { number: true, date: true, status: true, party: { select: { name: true } } } } },
    });
    for (const l of lines) {
      if (l.itemId) need("DLC", l.challanId, l.challan.number, l.challan.date, l.challan.status, l.challan.party.name, l.itemId, Number(l.qty) - Number(l.returnedQty));
    }
  }
  if (readable("SERVICE")) {
    const parts = await db.serviceSparePart.findMany({
      where: { itemId: { in: ids }, OR: [{ issuedAt: { not: null } }, { stockRefNo: { not: null } }], serviceCall: { status: { not: "CANCELLED" } } },
      select: { callId: true, itemId: true, qty: true, issuedAt: true, serviceCall: { select: { number: true, openedAt: true, status: true, party: { select: { name: true } } } } },
    });
    for (const p of parts) {
      need("SERVICE", p.callId, p.serviceCall.number, p.issuedAt ?? p.serviceCall.openedAt, p.serviceCall.status, p.serviceCall.party.name, p.itemId, Number(p.qty));
    }
  }

  // What is allocated, per document and item (net of returns to the lot).
  const alloc = await db.lotMovement.groupBy({
    by: ["refType", "refId", "itemId"],
    where: { refType: { in: [...ALLOC_REF_TYPES] }, itemId: { in: ids }, lotId: { not: null }, refId: { not: null } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const allocMap = new Map<string, Map<number, number>>();
  for (const a of alloc) {
    const net = r3(-netOf(a._sum));
    if (!a.refId || net <= EPS) continue;
    const key = `${a.refType}:${a.refId}`;
    const perItem = allocMap.get(key) ?? new Map<number, number>();
    perItem.set(a.itemId, net);
    allocMap.set(key, perItem);
  }
  // Lots still allocated to documents that no longer need them (cancelled, fully returned) are owed back.
  const orphanIds = (t: AllocRefType) => [...allocMap.keys()]
    .filter((k) => !docs.has(k) && k.startsWith(`${t}:`))
    .map((k) => Number(k.slice(t.length + 1)));
  const orphan = (refType: AllocRefType, refId: number, refNo: string, date: Date, status: string, party: string | null) => {
    docs.set(`${refType}:${refId}`, { refType, refId, refNo, date, status, party, items: new Set<string>(), need: new Map<number, number>() });
  };
  const slipOrphans = orphanIds("ISSUE_SLIP");
  if (slipScope && slipOrphans.length) {
    const rows = await db.issueSlip.findMany({ where: { AND: [{ id: { in: slipOrphans } }, slipScope] }, select: { id: true, number: true, date: true, status: true } });
    for (const s of rows) orphan("ISSUE_SLIP", s.id, s.number, s.date, s.status, null);
  }
  const dispatchOrphans = orphanIds("DISPATCH");
  if (readable("DISPATCH") && dispatchOrphans.length) {
    const rows = await db.dispatchChallan.findMany({ where: { id: { in: dispatchOrphans } }, select: { id: true, number: true, date: true, status: true, party: { select: { name: true } } } });
    for (const c of rows) orphan("DISPATCH", c.id, c.number, c.date, c.status, c.party.name);
  }
  const dlcOrphans = orphanIds("DLC");
  if (readable("DLC") && dlcOrphans.length) {
    const rows = await db.deliveryChallan.findMany({ where: { id: { in: dlcOrphans } }, select: { id: true, number: true, date: true, status: true, party: { select: { name: true } } } });
    for (const c of rows) orphan("DLC", c.id, c.number, c.date, c.status, c.party.name);
  }
  const callOrphans = orphanIds("SERVICE");
  if (readable("SERVICE") && callOrphans.length) {
    const rows = await db.serviceCall.findMany({ where: { id: { in: callOrphans } }, select: { id: true, number: true, openedAt: true, status: true, party: { select: { name: true } } } });
    for (const c of rows) orphan("SERVICE", c.id, c.number, c.openedAt, c.status, c.party.name);
  }

  // Compared item by item: 10 over on one item does not hide 10 missing on another.
  for (const [key, d] of docs) {
    const got = allocMap.get(key) ?? new Map<number, number>();
    let required = 0;
    let allocated = 0;
    let remaining = 0;
    let over = 0;
    for (const itemId of new Set([...d.need.keys(), ...got.keys()])) {
      const req = Math.max(0, d.need.get(itemId) ?? 0);
      const has = got.get(itemId) ?? 0;
      required += req;
      allocated += has;
      remaining += Math.max(0, req - has);
      over += Math.max(0, has - req);
      const code = itemMap.get(itemId)?.code;
      if (code && has - req > EPS) d.items.add(code);
    }
    remaining = r3(remaining);
    over = r3(over);
    if (remaining <= EPS && over <= EPS) continue;
    allocations.push({
      refType: d.refType, refId: d.refId, refNo: d.refNo, date: d.date, status: d.status, party: d.party, items: [...d.items],
      required: r3(required), allocated: r3(allocated), remaining, over,
    });
  }
  allocations.sort((a, b) => b.date.getTime() - a.date.getTime() || b.refId - a.refId);
  return { receipts, production, allocations, trackedItems: ids.length };
}

/* ───────── trace (backward: where it came from; forward: where it went) ───────── */

export type TraceKind =
  | "LOT" | "SERIAL" | "GRN" | "SUPPLIER" | "CUSTOMER" | "PRODUCTION" | "ISSUE_SLIP" | "JOBCARD" | "DISPATCH" | "DLC"
  | "SERVICE" | "SERVICE_CALL" | "CONTRACT" | "OPENING" | "ADJUSTMENT" | "SOURCE" | "QC" | "STOCK" | "JOBWORK" | "VWO";

export type TraceNode = {
  key: string; kind: TraceKind; label: string; sub?: string | null; href?: string | null; qty?: number | null;
  uom?: string | null; date?: string | null; status?: string | null; note?: string | null; children: TraceNode[];
};

export type TraceHit = { kind: "LOT" | "SERIAL"; id: number; label: string; itemCode: string; itemName: string; status: string; sub: string | null };

export type TraceResult = {
  term: string; hits: TraceHit[]; exact: boolean; focus: TraceHit | null; backward: TraceNode | null; forward: TraceNode | null;
};

type TraceCtx = { db: DbClient; seq: number; seen: Set<string> };
const nodeKey = (ctx: TraceCtx, p: string) => `${p}-${++ctx.seq}`;
type PartyRef = { id: number; code: string; name: string } | null;

function partyNode(ctx: TraceCtx, p: PartyRef, kind: "SUPPLIER" | "CUSTOMER"): TraceNode | null {
  if (!p) return null;
  return { key: nodeKey(ctx, kind), kind, label: p.name, sub: p.code, href: `/parties/${p.id}`, children: [] };
}

async function traceBack(ctx: TraceCtx, lotId: number, depth: number, qty: number | null): Promise<TraceNode | null> {
  const lot = await ctx.db.inventoryLot.findUnique({
    where: { id: lotId },
    select: {
      id: true, lotNo: true, status: true, qtyReceived: true, supplierLotNo: true, sourceType: true, sourceNo: true, mfgDate: true,
      item: { select: { code: true, name: true, uom: { select: { code: true } } } },
      party: { select: { id: true, code: true, name: true } },
      grnLine: { select: { grn: { select: { id: true, number: true, date: true, party: { select: { id: true, code: true, name: true } } } } } },
      productionBatch: { select: { id: true, number: true, date: true, completedAt: true, jobcard: { select: { id: true, number: true } } } },
      qualityCheck: { select: { id: true, number: true, result: true, date: true } },
      producedFrom: { orderBy: { id: "asc" }, select: { parentLotId: true, qty: true } },
    },
  });
  if (!lot) return null;
  const uom = lot.item.uom?.code ?? null;
  const node: TraceNode = {
    key: nodeKey(ctx, `lot${lot.id}`), kind: "LOT", label: lot.lotNo,
    sub: `${lot.item.code} · ${lot.item.name}${lot.supplierLotNo ? ` · supplier lot ${lot.supplierLotNo}` : ""}`,
    href: `/lots/${lot.id}`, qty: qty ?? qn(lot.qtyReceived), uom, status: lot.status, date: iso(lot.mfgDate), children: [],
  };
  const seenKey = `b${lot.id}`;
  if (ctx.seen.has(seenKey)) return { ...node, note: "Shown above" };
  if (depth >= MAX_TRACE_DEPTH) return { ...node, note: "Trace depth limit reached" };
  ctx.seen.add(seenKey);
  if (lot.sourceType === "GRN" && lot.grnLine) {
    const g = lot.grnLine.grn;
    const supplier = partyNode(ctx, g.party, "SUPPLIER");
    node.children.push({
      key: nodeKey(ctx, "grn"), kind: "GRN", label: g.number, sub: "Goods receipt", href: `/grn/${g.id}`,
      qty: qn(lot.qtyReceived), uom, date: iso(g.date), children: supplier ? [supplier] : [],
    });
  } else if (lot.sourceType === "PRODUCTION" && lot.productionBatch) {
    const pb = lot.productionBatch;
    const prod: TraceNode = {
      key: nodeKey(ctx, "pb"), kind: "PRODUCTION", label: pb.number, sub: pb.jobcard ? `Jobcard ${pb.jobcard.number}` : "Production batch",
      href: `/production/${pb.id}`, qty: qn(lot.qtyReceived), uom, date: iso(pb.completedAt ?? pb.date), children: [],
    };
    for (const edge of lot.producedFrom) {
      const child = await traceBack(ctx, edge.parentLotId, depth + 1, qn(edge.qty));
      if (child) prod.children.push(child);
    }
    if (!lot.producedFrom.length) {
      // No lot-to-lot links: fall back to everything the batch consumed.
      const used = await batchConsumption(ctx.db, pb.id);
      for (const u of used) {
        const child = await traceBack(ctx, u.lotId, depth + 1, u.qty);
        if (child) prod.children.push(child);
      }
      prod.note = used.length ? "Lots consumed by this batch (not linked to one output lot)" : "No consumed lots recorded for this batch";
    }
    node.children.push(prod);
  } else if (lot.sourceType === "OPENING") {
    node.children.push({ key: nodeKey(ctx, "open"), kind: "OPENING", label: "Opening stock", sub: "Stock that was on hand when tracking started", children: [] });
  } else {
    const party = partyNode(ctx, lot.party, "SUPPLIER");
    node.children.push({ key: nodeKey(ctx, "src"), kind: "SOURCE", label: SOURCE_LABEL[lot.sourceType], sub: lot.sourceNo, children: party ? [party] : [] });
  }
  if (lot.qualityCheck) {
    node.children.push({
      key: nodeKey(ctx, "qc"), kind: "QC", label: lot.qualityCheck.number, sub: "Quality check", href: `/quality/${lot.qualityCheck.id}`,
      status: lot.qualityCheck.result, date: iso(lot.qualityCheck.date), children: [],
    });
  }
  return node;
}

type MoveForTrace = {
  refType: string; refId: number | null; refNo: string | null; date: Date; qtyIn: unknown; qtyOut: unknown; remarks: string | null;
  serial: { serialNo: string } | null;
};
type Group = { refType: string; refId: number | null; refNo: string | null; date: Date; out: number; serials: Map<string, number>; remarks: string[] };

const RECEIPT_REFS = new Set(["GRN", "OPENING", "PRODUCTION_OUTPUT"]);

function groupMoves(moves: MoveForTrace[]): Group[] {
  const groups = new Map<string, Group>();
  for (const m of moves) {
    const qIn = Number(m.qtyIn);
    const qOut = Number(m.qtyOut);
    if (RECEIPT_REFS.has(m.refType) && qOut === 0) continue;
    const key = m.refType === "ADJUSTMENT" ? "ADJUSTMENT" : `${m.refType}:${m.refId ?? m.refNo ?? "-"}`;
    const g = groups.get(key) ?? { refType: m.refType, refId: m.refId, refNo: m.refNo, date: m.date, out: 0, serials: new Map<string, number>(), remarks: [] };
    g.out = r3(g.out + qOut - qIn);
    if (m.serial) g.serials.set(m.serial.serialNo, (g.serials.get(m.serial.serialNo) ?? 0) + (qOut - qIn));
    if (m.remarks && g.refType === "ADJUSTMENT" && g.remarks.length < 3) g.remarks.push(m.remarks);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** Document nodes (with the customer under dispatches, challans and service calls) for grouped OUT movements. */
async function docNodes(ctx: TraceCtx, groups: Group[], uom: string | null): Promise<{ nodes: TraceNode[]; production: Map<number, TraceNode> }> {
  const ids = (t: string) => [...new Set(groups.filter((g) => g.refType === t && g.refId).map((g) => g.refId as number))];
  const party = { select: { id: true, code: true, name: true } } as const;
  const slips = new Map((await ctx.db.issueSlip.findMany({ where: { id: { in: ids("ISSUE_SLIP") } }, select: { id: true, number: true, date: true, bay: true, jobcard: { select: { id: true, number: true } } } })).map((x) => [x.id, x]));
  const dispatches = new Map((await ctx.db.dispatchChallan.findMany({ where: { id: { in: ids("DISPATCH") } }, select: { id: true, number: true, status: true, party } })).map((x) => [x.id, x]));
  const dlcs = new Map((await ctx.db.deliveryChallan.findMany({ where: { id: { in: ids("DLC") } }, select: { id: true, number: true, status: true, purpose: true, party } })).map((x) => [x.id, x]));
  const calls = new Map((await ctx.db.serviceCall.findMany({ where: { id: { in: ids("SERVICE") } }, select: { id: true, number: true, status: true, party } })).map((x) => [x.id, x]));
  const batches = new Map((await ctx.db.productionBatch.findMany({ where: { id: { in: ids("PRODUCTION_CONSUME") } }, select: { id: true, number: true, status: true, item: { select: { code: true } } } })).map((x) => [x.id, x]));
  const vwoSelect = { select: { id: true, number: true } } as const;
  const challanIds = [...new Set([...ids("JOBWORK_OUT"), ...ids("JOBWORK_IN")])];
  const challans = new Map((challanIds.length ? await ctx.db.jobworkChallan.findMany({
    where: { id: { in: challanIds } }, select: { id: true, number: true, status: true, party, vendorWorkOrder: vwoSelect },
  }) : []).map((x) => [x.id, x]));
  const returnGrnIds = ids("JOBWORK_RETURN");
  const returnGrns = new Map((returnGrnIds.length ? await ctx.db.gRN.findMany({
    where: { id: { in: returnGrnIds } }, select: { id: true, number: true, status: true, vendorWorkOrder: vwoSelect },
  }) : []).map((x) => [x.id, x]));
  const vwoNode = (v: { id: number; number: string } | null | undefined): TraceNode[] =>
    v ? [{ key: nodeKey(ctx, "vwo"), kind: "VWO", label: v.number, sub: "Vendor work order", href: `/vendor-work-orders/${v.id}`, children: [] }] : [];
  const nodes: TraceNode[] = [];
  const production = new Map<number, TraceNode>();
  for (const g of groups) {
    const serialList = [...g.serials.entries()].filter(([, n]) => n > 0).map(([s]) => s);
    const serialText = serialList.length ? `Serials ${listPreview(serialList, 6)}` : null;
    const date = iso(g.date);
    if (g.refType === "ADJUSTMENT") {
      if (Math.abs(g.out) <= EPS) continue;
      nodes.push({ key: nodeKey(ctx, "adj"), kind: "ADJUSTMENT", label: g.out > 0 ? "Adjusted out" : "Adjusted in", sub: g.remarks.join(" · ") || null, qty: Math.abs(g.out), uom, date, children: [] });
      continue;
    }
    if (g.refType === "JOBWORK_RETURN" || g.refType === "JOBWORK_IN") {
      // Job-work material that came back into this lot (the vendor-return GRN, or a stand-alone challan's receipt).
      if (g.out >= -EPS) continue;
      const backSerials = [...g.serials.entries()].filter(([, n]) => n < 0).map(([s]) => s);
      const backText = backSerials.length ? `Serials ${listPreview(backSerials, 6)}` : null;
      const id = g.refId ?? 0;
      if (g.refType === "JOBWORK_RETURN") {
        const grn = returnGrns.get(id);
        nodes.push({
          key: nodeKey(ctx, "jwr"), kind: "GRN", label: grn?.number ?? g.refNo ?? "GRN", sub: ["Back from job work", backText].filter(Boolean).join(" · "),
          href: grn ? `/grn/${grn.id}` : null, qty: r3(-g.out), uom, date, status: grn?.status ?? null, children: vwoNode(grn?.vendorWorkOrder),
        });
      } else {
        const c = challans.get(id);
        nodes.push({
          key: nodeKey(ctx, "jwi"), kind: "JOBWORK", label: c?.number ?? g.refNo ?? "Job work", sub: ["Back from job work", backText].filter(Boolean).join(" · "),
          href: c ? `/jobwork/${c.id}` : null, qty: r3(-g.out), uom, date, status: c?.status ?? null, children: [],
        });
      }
      continue;
    }
    if (g.out <= EPS) continue;
    const id = g.refId ?? 0;
    if (g.refType === "ISSUE_SLIP") {
      const s = slips.get(id);
      const jc = s?.jobcard ? [{ key: nodeKey(ctx, "jc"), kind: "JOBCARD" as const, label: s.jobcard.number, sub: "Jobcard", href: `/jobcards/${s.jobcard.id}`, children: [] }] : [];
      nodes.push({ key: nodeKey(ctx, "is"), kind: "ISSUE_SLIP", label: s?.number ?? g.refNo ?? "Issue slip", sub: [s ? `Issued to ${s.bay}` : null, serialText].filter(Boolean).join(" · ") || null, href: s ? `/issue-slips/${s.id}` : null, qty: g.out, uom, date, children: jc });
    } else if (g.refType === "DISPATCH" || g.refType === "DLC" || g.refType === "SERVICE") {
      const doc = g.refType === "DISPATCH" ? dispatches.get(id) : g.refType === "DLC" ? dlcs.get(id) : calls.get(id);
      const customer = partyNode(ctx, doc?.party ?? null, "CUSTOMER");
      const base = g.refType === "DISPATCH" ? "/dispatch" : g.refType === "DLC" ? "/delivery-challans" : "/service-calls";
      const kind: TraceKind = g.refType === "DISPATCH" ? "DISPATCH" : g.refType === "DLC" ? "DLC" : "SERVICE";
      const what = g.refType === "DISPATCH" ? "Dispatch" : g.refType === "DLC" ? "Delivery challan" : "Service call spare";
      nodes.push({
        key: nodeKey(ctx, kind), kind, label: doc?.number ?? g.refNo ?? what, sub: [what, serialText].filter(Boolean).join(" · "),
        href: doc ? `${base}/${doc.id}` : null, qty: g.out, uom, date, status: doc?.status ?? null, children: customer ? [customer] : [],
      });
    } else if (g.refType === "PRODUCTION_CONSUME") {
      const b = batches.get(id);
      const node: TraceNode = { key: nodeKey(ctx, "pb"), kind: "PRODUCTION", label: b?.number ?? g.refNo ?? "Production", sub: b ? `Consumed making ${b.item.code}` : "Consumed in production", href: b ? `/production/${b.id}` : null, qty: g.out, uom, date, children: [] };
      if (b) production.set(b.id, node);
      nodes.push(node);
    } else if (g.refType === "JOBWORK_OUT") {
      const c = challans.get(id);
      const vendor = partyNode(ctx, c?.party ?? null, "SUPPLIER");
      nodes.push({
        key: nodeKey(ctx, "jw"), kind: "JOBWORK", label: c?.number ?? g.refNo ?? "Job work", sub: ["Sent for job work", serialText].filter(Boolean).join(" · "),
        href: c ? `/jobwork/${c.id}` : null, qty: g.out, uom, date, status: c?.status ?? null,
        children: [...(vendor ? [vendor] : []), ...vwoNode(c?.vendorWorkOrder)],
      });
    } else {
      nodes.push({ key: nodeKey(ctx, "mv"), kind: "SOURCE", label: g.refNo ?? movementLabel(g.refType), sub: movementLabel(g.refType), qty: g.out, uom, date, children: [] });
    }
  }
  return { nodes, production };
}

async function traceForward(ctx: TraceCtx, lotId: number, depth: number, qty: number | null): Promise<TraceNode | null> {
  const lot = await ctx.db.inventoryLot.findUnique({
    where: { id: lotId },
    select: {
      id: true, lotNo: true, status: true, qtyReceived: true, qtyAvailable: true, supplierLotNo: true, mfgDate: true,
      item: { select: { code: true, name: true, uom: { select: { code: true } } } },
      consumedInto: { orderBy: { id: "asc" }, select: { childLotId: true, qty: true, productionBatchId: true, productionBatch: { select: { id: true, number: true } } } },
    },
  });
  if (!lot) return null;
  const uom = lot.item.uom?.code ?? null;
  const node: TraceNode = {
    key: nodeKey(ctx, `lot${lot.id}`), kind: "LOT", label: lot.lotNo,
    sub: `${lot.item.code} · ${lot.item.name}${lot.supplierLotNo ? ` · supplier lot ${lot.supplierLotNo}` : ""}`,
    href: `/lots/${lot.id}`, qty: qty ?? qn(lot.qtyReceived), uom, status: lot.status, date: iso(lot.mfgDate), children: [],
  };
  const seenKey = `f${lot.id}`;
  if (ctx.seen.has(seenKey)) return { ...node, note: "Shown above" };
  if (depth >= MAX_TRACE_DEPTH) return { ...node, note: "Trace depth limit reached" };
  ctx.seen.add(seenKey);
  const moves = await ctx.db.lotMovement.findMany({
    where: { lotId: lot.id, refType: { notIn: ["STATUS", "TRANSFER"] } },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: { refType: true, refId: true, refNo: true, date: true, qtyIn: true, qtyOut: true, remarks: true, serial: { select: { serialNo: true } } },
  });
  const { nodes, production } = await docNodes(ctx, groupMoves(moves), uom);
  for (const edge of lot.consumedInto) {
    let parent = edge.productionBatchId ? production.get(edge.productionBatchId) : undefined;
    if (!parent) {
      parent = {
        key: nodeKey(ctx, "pb"), kind: "PRODUCTION", label: edge.productionBatch?.number ?? "Production", sub: "Used in production",
        href: edge.productionBatch ? `/production/${edge.productionBatch.id}` : null, qty: qn(edge.qty), uom, children: [],
      };
      nodes.push(parent);
      if (edge.productionBatchId) production.set(edge.productionBatchId, parent);
    }
    const child = await traceForward(ctx, edge.childLotId, depth + 1, null);
    if (child) parent.children.push(child);
  }
  for (const [batchId, pnode] of production) {
    if (pnode.children.length) continue;
    // Consumed without a lot-to-lot link: the batch's output lots are what it went into.
    const outs = await ctx.db.inventoryLot.findMany({
      where: { productionBatchId: batchId, sourceType: "PRODUCTION" },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    for (const o of outs) {
      const child = await traceForward(ctx, o.id, depth + 1, null);
      if (child) pnode.children.push(child);
    }
    if (outs.length) pnode.note = "Output lots of this batch";
  }
  node.children.push(...nodes);
  const onHand = qn(lot.qtyAvailable);
  if (onHand > EPS) {
    const bal = ((await warehouseBalances(ctx.db, [lot.id])).get(lot.id) ?? []).filter((b) => b.qty > EPS);
    const codes = new Map((await ctx.db.warehouse.findMany({ where: { id: { in: bal.map((b) => b.warehouseId) } }, select: { id: true, code: true } })).map((w) => [w.id, w.code]));
    node.children.push({
      key: nodeKey(ctx, "stock"), kind: "STOCK", label: "Still in stock", sub: bal.map((b) => `${codes.get(b.warehouseId) ?? b.warehouseId} ${b.qty}`).join(" · ") || null,
      qty: onHand, uom, children: [],
    });
  }
  if (!node.children.length) node.note = "No issues, consumption or dispatches recorded yet";
  return node;
}

async function traceSerial(ctx: TraceCtx, serialId: number): Promise<{ backward: TraceNode; forward: TraceNode } | null> {
  const s = await ctx.db.serialNumber.findUnique({
    where: { id: serialId },
    select: {
      id: true, serialNo: true, status: true, warrantyUntil: true, dispatchedAt: true, sourceType: true, sourceNo: true,
      item: { select: { code: true, name: true } }, lot: { select: { id: true } }, warehouse: { select: { code: true } },
      party: { select: { id: true, code: true, name: true } },
      serviceCalls: { orderBy: { openedAt: "desc" }, select: { id: true, number: true, openedAt: true, status: true, issue: true, callType: true } },
      serviceContracts: { orderBy: { startDate: "desc" }, select: { id: true, number: true, contractType: true, startDate: true, endDate: true, status: true } },
    },
  });
  if (!s) return null;
  const head = (): TraceNode => ({
    key: nodeKey(ctx, "sn"), kind: "SERIAL", label: s.serialNo,
    sub: `${s.item.code} · ${s.item.name}${s.warrantyUntil ? ` · warranty until ${fmtDate(s.warrantyUntil)}` : ""}`,
    href: `/lots/trace?serialId=${s.id}`, qty: 1, status: s.status, children: [],
  });
  const backward = head();
  if (s.lot) {
    const lotNode = await traceBack(ctx, s.lot.id, 1, 1);
    if (lotNode) backward.children.push(lotNode);
  } else {
    backward.children.push({ key: nodeKey(ctx, "src"), kind: "SOURCE", label: SOURCE_LABEL[s.sourceType], sub: s.sourceNo, children: [] });
  }
  const forward = head();
  const moves = await ctx.db.lotMovement.findMany({
    where: { serialId: s.id, refType: { notIn: ["STATUS", "TRANSFER"] } },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: { refType: true, refId: true, refNo: true, date: true, qtyIn: true, qtyOut: true, remarks: true, serial: { select: { serialNo: true } } },
  });
  const { nodes } = await docNodes(ctx, groupMoves(moves), null);
  forward.children.push(...nodes);
  for (const c of s.serviceCalls) {
    forward.children.push({
      key: nodeKey(ctx, "call"), kind: "SERVICE_CALL", label: c.number, sub: `${pretty(c.callType)} · ${c.issue}`.slice(0, 140),
      href: `/service-calls/${c.id}`, status: c.status, date: iso(c.openedAt), children: [],
    });
  }
  for (const c of s.serviceContracts) {
    forward.children.push({
      key: nodeKey(ctx, "amc"), kind: "CONTRACT", label: c.number, sub: `${c.contractType} · ${fmtDate(c.startDate)} – ${fmtDate(c.endDate)}`,
      status: c.status, date: iso(c.startDate), children: [],
    });
  }
  if (s.status === "IN_STOCK") {
    forward.children.push({ key: nodeKey(ctx, "stock"), kind: "STOCK", label: "In stock", sub: s.warehouse?.code ?? null, qty: 1, children: [] });
  } else if (s.party && !nodes.length) {
    const holder = partyNode(ctx, s.party, "CUSTOMER");
    if (holder) forward.children.push(holder);
  }
  if (!forward.children.length) forward.note = "No movements recorded yet";
  return { backward, forward };
}

const HIT_LOT_SELECT = {
  id: true, lotNo: true, status: true, supplierLotNo: true, item: { select: { code: true, name: true } },
} satisfies Prisma.InventoryLotSelect;
const HIT_SERIAL_SELECT = {
  id: true, serialNo: true, status: true, lot: { select: { lotNo: true } }, item: { select: { code: true, name: true } },
} satisfies Prisma.SerialNumberSelect;

function lotHit(l: Prisma.InventoryLotGetPayload<{ select: typeof HIT_LOT_SELECT }>): TraceHit {
  return { kind: "LOT", id: l.id, label: l.lotNo, itemCode: l.item.code, itemName: l.item.name, status: l.status, sub: l.supplierLotNo ? `Supplier lot ${l.supplierLotNo}` : null };
}
function serialHit(s: Prisma.SerialNumberGetPayload<{ select: typeof HIT_SERIAL_SELECT }>): TraceHit {
  return { kind: "SERIAL", id: s.id, label: s.serialNo, itemCode: s.item.code, itemName: s.item.name, status: s.status, sub: s.lot ? `Lot ${s.lot.lotNo}` : null };
}

export type TraceQuery = {
  q?: string | null; lot?: string | null; serial?: string | null; item?: string | null; lotId?: number | null; serialId?: number | null;
  /** The viewer's role: links to pages it cannot open (another module's documents, parties) are left out. */
  role?: string | null;
  /**
   * The viewer: a node keeps its link only when that viewer can open that very record — the page's
   * module and, for row-scoped pages (jobcards, production batches, issue slips, quality checks,
   * vendor work orders …), the record inside the viewer's row scope (openableHrefs, the rules of
   * the detail pages). The node itself stays, as plain text, so the trace is still complete.
   */
  user?: SessionUser | null;
};

function eachNode(node: TraceNode | null, fn: (n: TraceNode) => void): void {
  if (!node) return;
  fn(node);
  for (const c of node.children) eachNode(c, fn);
}

function pruneLinks(node: TraceNode | null, role: string | null | undefined): TraceNode | null {
  eachNode(node, (n) => { n.href = visibleHref(role, n.href); });
  return node;
}

/** Keep only the links `user` can open (one batched scope query per kind of record, not per node). */
async function pruneLinksFor(result: TraceResult, user: SessionUser, db: DbClient): Promise<void> {
  const hrefs: string[] = [];
  for (const root of [result.backward, result.forward]) eachNode(root, (n) => { if (n.href) hrefs.push(n.href); });
  // Loaded on use: openableLinks reaches the requisition / vendor / quality modules, several of which
  // import this file (a static import would close an import cycle at module load).
  const { openableHrefs } = await import("@/lib/openableLinks");
  const open = await openableHrefs(user, hrefs, db);
  for (const root of [result.backward, result.forward]) eachNode(root, (n) => { n.href = n.href && open.has(n.href) ? n.href : null; });
}

/** Resolve ?lot= / ?serial= / ?q= (lot no, supplier lot no or serial no) and build both trace trees. */
export async function traceLookup(params: TraceQuery, db: DbClient = prisma): Promise<TraceResult> {
  const result = await buildTrace(params, db);
  if (params.user) {
    await pruneLinksFor(result, params.user, db);
  } else if (params.role !== undefined) {
    pruneLinks(result.backward, params.role);
    pruneLinks(result.forward, params.role);
  }
  return result;
}

async function buildTrace(params: TraceQuery, db: DbClient): Promise<TraceResult> {
  let itemId: number | null = null;
  if (params.item) {
    const n = Number(params.item);
    itemId = Number.isSafeInteger(n) && n > 0 ? n
      : (await db.item.findUnique({ where: { code: normalizeCode(params.item) }, select: { id: true } }))?.id ?? null;
  }
  const itemWhere = itemId ? { itemId } : {};
  let focus: TraceHit | null = null;
  let hits: TraceHit[] = [];
  let exact = true;
  const term = normalizeCode(params.lot || params.serial || params.q || "");
  if (params.lotId) {
    const l = await db.inventoryLot.findUnique({ where: { id: params.lotId }, select: HIT_LOT_SELECT });
    if (l) focus = lotHit(l);
  } else if (params.serialId) {
    const s = await db.serialNumber.findUnique({ where: { id: params.serialId }, select: HIT_SERIAL_SELECT });
    if (s) focus = serialHit(s);
  } else if (term) {
    const lots = params.serial ? [] : await db.inventoryLot.findMany({
      where: { ...itemWhere, OR: [{ lotNo: term }, { supplierLotNo: term }] }, take: 50, orderBy: { id: "asc" }, select: HIT_LOT_SELECT,
    });
    const serials = params.lot ? [] : await db.serialNumber.findMany({
      where: { ...itemWhere, serialNo: term }, take: 50, orderBy: { id: "asc" }, select: HIT_SERIAL_SELECT,
    });
    hits = [...lots.map(lotHit), ...serials.map(serialHit)];
    if (!hits.length) {
      exact = false;
      const fuzzyLots = params.serial ? [] : await db.inventoryLot.findMany({
        where: { ...itemWhere, OR: [{ lotNo: { contains: term } }, { supplierLotNo: { contains: term } }] }, take: 25, orderBy: { id: "desc" }, select: HIT_LOT_SELECT,
      });
      const fuzzySerials = params.lot ? [] : await db.serialNumber.findMany({
        where: { ...itemWhere, serialNo: { contains: term } }, take: 25, orderBy: { id: "desc" }, select: HIT_SERIAL_SELECT,
      });
      hits = [...fuzzyLots.map(lotHit), ...fuzzySerials.map(serialHit)];
    }
    if (exact && hits.length === 1) focus = hits[0];
  }
  if (!focus) return { term, hits, exact, focus: null, backward: null, forward: null };
  const ctx: TraceCtx = { db, seq: 0, seen: new Set() };
  if (focus.kind === "LOT") {
    const backward = await traceBack(ctx, focus.id, 0, null);
    ctx.seen.clear();
    const forward = await traceForward(ctx, focus.id, 0, null);
    return { term, hits, exact, focus, backward, forward };
  }
  const trees = await traceSerial(ctx, focus.id);
  return { term, hits, exact, focus, backward: trees?.backward ?? null, forward: trees?.forward ?? null };
}
