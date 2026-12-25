/**
 * Material requirements (MR-YY-NNNNN) and shortage indents — round 3, module A3 (reservationsAndMr).
 *
 * The exported names and signatures were fixed by the S0 contract stub (work-order release, issue
 * slips and BOM approval call them inside their own transactions).
 *
 * An MR is the exploded material list one BOM quantity needs: its lines are the leaves of
 * explodeBom (subassemblies with an active BOM are exploded; duplicate leaves are merged; service
 * items are skipped because nothing is stocked). Line figures:
 * - requiredQty: from the explosion (scrap allowance included, stock unit);
 * - reservedQty: open quantity of the MR's ACTIVE reservations of that item (refType MATERIAL_REQUIREMENT);
 * - issuedQty:   material issued against it (recordIssue);
 * - shortQty:    required - issued - reserved (what is neither held nor issued yet).
 *
 * Sources:
 * - MANUAL: raised by stores / planning from the MR screen;
 * - WO_RELEASE: raised when a work order (jobcard) is released (module B6), then reserved;
 * - BOM_APPROVAL: the planning requirement of a project BOM (onBomApproved). It is never reserved
 *   or issued against — reservations wait for the work-order release. Its shortQty is the share
 *   not yet released to work orders of the same project and finished item; once fully released it
 *   is CLOSED automatically (and reopened if such a work-order MR is cancelled).
 *
 * Shortage indents (raiseIndentForShortage): one open PENDING_APPROVAL requisition (source
 * MR_SHORTAGE) per MR. What is indented is the shortage nobody covers yet: across the MRs of the
 * same project and finished item ("family"), short quantities minus free stock (ATP in any store)
 * minus what earlier shortage indents of the family still bring in (pending indent quantity, open
 * PO quantity). The preferred supplier (ItemVendor isPreferred, else Item.preferredVendorId) is
 * pre-filled and APPROVE_INDENT holders are notified.
 */
import type { MrSource, MrStatus, Prisma, Priority } from "@prisma/client";
import type { SessionUser } from "./auth";
import { prisma, type DbClient } from "./db";
import { HttpError, audit } from "./api";
import { explodeBom } from "./bom";
import { nextNumber } from "./numbering";
import { notifyUsers } from "./notify";
import { grantHolders } from "./grants";
import { getControls } from "./controls";
import { assertProjectExecutable } from "./projectGate";
import { businessDay, fmtQty } from "./format";
import { effectiveKind, isNettable } from "./warehouseKindMeta";
import { RES_REF, atpSummary, consume, releaseFor, releaseItemFor, reserve, syncRequirementLines, transferReservation } from "./reservations";

export type BuildRequirementInput = {
  source: MrSource;
  bomId: number;
  /** Finished quantity to explode for. */
  qty: number;
  jobcardId?: number | null;
  projectId?: number | null;
  /** Store to reserve / issue from (null = any nettable warehouse). */
  warehouseId?: number | null;
  notes?: string | null;
};

export type RequirementRef = { id: number; number: string };

export type IndentResult = {
  /** The open shortage requisition (new or existing), or null when nothing is short. */
  requisitionId: number | null;
  number: string | null;
  created: boolean;
  /** Lines on the new indent (0 when none was raised). */
  lines?: number;
  /** Item codes that were short but could not be indented (inactive items). */
  skipped?: string[];
};

export type RecordIssueInput = {
  /** The MR the issue is for; or give `jobcardId` and A3 finds its open MR. */
  mrId?: number | null;
  jobcardId?: number | null;
  itemId: number;
  /** Quantity issued; a negative quantity records a return (issuedQty goes down, never below 0). */
  qty: number;
};

/** The BOM fields onBomApproved reads (a full Bom row fits). */
export type ApprovedBom = { id: number; finishedItemId: number; kind?: string | null; projectId?: number | null };

export type RequirementLineView = {
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  warehouseId: number | null;
  requiredQty: number;
  reservedQty: number;
  issuedQty: number;
  shortQty: number;
};

export const MR_SOURCES = ["MANUAL", "WO_RELEASE", "BOM_APPROVAL"] as const satisfies readonly MrSource[];
export const MR_STATUSES = ["OPEN", "PARTIALLY_ISSUED", "ISSUED", "CLOSED", "CANCELLED"] as const satisfies readonly MrStatus[];
/** Statuses in which an MR still holds or needs material. */
export const OPEN_MR_STATUSES: readonly MrStatus[] = ["OPEN", "PARTIALLY_ISSUED"];
/** Shortage-indent statuses that still bring material in without a PO. */
export const LIVE_INDENT_STATUSES = ["DRAFT", "PENDING_APPROVAL", "APPROVED"] as const;

export const MR_STATUS_LABELS: Record<MrStatus, string> = {
  OPEN: "Open",
  PARTIALLY_ISSUED: "Partially issued",
  ISSUED: "Issued",
  CLOSED: "Closed",
  CANCELLED: "Cancelled",
};

export const MR_SOURCE_LABELS: Record<MrSource, string> = {
  MANUAL: "Manual",
  WO_RELEASE: "Work-order release",
  BOM_APPROVAL: "BOM approval (planning)",
};

/** cancelReason written when a planning MR is closed because work orders took all of it. */
export const PLANNING_RELEASED_REASON = "Fully released to work orders";

/** Sales-order statuses a project BOM approval plans material for (onBomApproved). */
const PLANNABLE_SO_STATUSES = new Set<string>(["CONFIRMED", "PROCESSING"]);

/** Work-order statuses after which its requirement needs no more stock or purchasing. */
export const CLOSED_JOBCARD_STATUSES: readonly string[] = ["COMPLETED", "CANCELLED"];

/** 409 when the MR's work order is completed or cancelled: reserving or indenting for it would strand stock. */
async function assertWorkOrderLive(tx: DbClient, mr: { number: string; jobcardId: number | null }): Promise<void> {
  if (!mr.jobcardId) return;
  const jc = await tx.jobcard.findUnique({ where: { id: mr.jobcardId }, select: { number: true, status: true } });
  if (jc && CLOSED_JOBCARD_STATUSES.includes(jc.status)) {
    throw new HttpError(`Work order ${jc.number} is ${jc.status.toLowerCase()} — cancel or close ${mr.number} instead`, 409);
  }
}

const EPS = 0.0005;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const isOpen = (s: string) => (OPEN_MR_STATUSES as readonly string[]).includes(s);
const userIdOf = (user: SessionUser) => (Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : null);

function assertQty(v: unknown, label: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(`${label} must be greater than zero`, 422);
  if (n > 1e9) throw new HttpError(`${label} is too large`, 422);
  return r3(n);
}

async function assertStore(tx: DbClient, warehouseId: number): Promise<{ id: number; code: string }> {
  const w = await tx.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true, code: true, kind: true, isActive: true } });
  if (!w) throw new HttpError("Warehouse not found", 404);
  if (!w.isActive) throw new HttpError(`Warehouse ${w.code} is inactive`, 422);
  if (!isNettable(effectiveKind(w))) {
    throw new HttpError(`${w.code} is a shop-floor, QC-hold or rejection store — pick the store the material is issued from`, 422);
  }
  return { id: w.id, code: w.code };
}

/** Open reserved quantity of the MR's ACTIVE reservations, per item. */
async function openReservedByItem(tx: DbClient, mrId: number): Promise<Map<number, number>> {
  const rows = await tx.stockReservation.groupBy({
    by: ["itemId"],
    where: { refType: RES_REF.MR, refId: mrId, status: "ACTIVE" },
    _sum: { qty: true, consumedQty: true },
  });
  return new Map(rows.map((r) => [r.itemId, r3(num(r._sum.qty) - num(r._sum.consumedQty))]));
}

/* ───────────────────────── build ───────────────────────── */

export async function buildRequirement(tx: DbClient, input: BuildRequirementInput, user: SessionUser): Promise<RequirementRef> {
  const source = input.source;
  if (!(MR_SOURCES as readonly string[]).includes(source)) throw new HttpError("Unknown material requirement source", 422);
  const qty = assertQty(input.qty, "Quantity to plan");
  if (!Number.isSafeInteger(input.bomId) || input.bomId <= 0) throw new HttpError("Select a BOM", 422);

  const bom = await tx.bom.findUnique({
    where: { id: input.bomId },
    select: {
      id: true, code: true, isActive: true, status: true, kind: true, projectId: true, finishedItemId: true,
      finishedItem: { select: { code: true } },
    },
  });
  if (!bom) throw new HttpError("BOM not found", 404);
  if (source === "MANUAL" && !bom.isActive) throw new HttpError(`BOM ${bom.code} is inactive — pick the item's active BOM`, 422);
  if (source !== "BOM_APPROVAL" && bom.status !== "APPROVED") {
    const controls = await getControls(tx);
    if (controls.requireBomApproval) {
      throw new HttpError(`BOM ${bom.code} is not approved (${bom.status.toLowerCase().replace(/_/g, " ")})`, 409);
    }
  }

  let jobcard: { id: number; number: string; itemId: number | null; status: string; projectId: number | null } | null = null;
  if (input.jobcardId) {
    jobcard = await tx.jobcard.findUnique({
      where: { id: input.jobcardId },
      select: { id: true, number: true, itemId: true, status: true, projectId: true },
    });
    if (!jobcard) throw new HttpError("Jobcard not found", 404);
    if (jobcard.status === "CANCELLED" || jobcard.status === "COMPLETED") {
      throw new HttpError(`Jobcard ${jobcard.number} is ${jobcard.status.toLowerCase()} — it needs no more material`, 409);
    }
    if (jobcard.itemId && jobcard.itemId !== bom.finishedItemId) {
      throw new HttpError(`BOM ${bom.code} makes ${bom.finishedItem.code}, but jobcard ${jobcard.number} makes another item`, 422);
    }
    const open = await tx.materialRequirement.findFirst({
      where: { jobcardId: jobcard.id, status: { in: [...OPEN_MR_STATUSES] } },
      select: { number: true },
    });
    if (open) {
      throw new HttpError(`Jobcard ${jobcard.number} already has an open material requirement ${open.number} — use it, or cancel it first`, 409);
    }
  } else if (source === "WO_RELEASE") {
    throw new HttpError("A work-order requirement needs its jobcard", 422);
  }

  let projectId = input.projectId ?? null;
  if (jobcard?.projectId) {
    if (projectId && projectId !== jobcard.projectId) throw new HttpError(`Jobcard ${jobcard.number} belongs to another project`, 422);
    projectId = jobcard.projectId;
  }
  if (bom.kind === "PROJECT" && bom.projectId) {
    if (projectId && projectId !== bom.projectId) throw new HttpError(`BOM ${bom.code} is a project BOM of another project`, 422);
    projectId = projectId ?? bom.projectId;
  }
  if (projectId) await assertProjectExecutable(projectId, tx, "raise a material requirement for it");

  const warehouseId = input.warehouseId ?? null;
  if (warehouseId) await assertStore(tx, warehouseId);

  const { leaves } = await explodeBom(bom.id, qty, tx);
  const merged = new Map<number, number>();
  for (const l of leaves) merged.set(l.itemId, r3((merged.get(l.itemId) ?? 0) + Number(l.qtyPlanned)));
  const itemRows = await tx.item.findMany({ where: { id: { in: [...merged.keys()] } }, select: { id: true, type: true } });
  const service = new Set(itemRows.filter((i) => i.type === "SERVICE").map((i) => i.id));
  const lines = [...merged.entries()]
    .filter(([itemId, q]) => !service.has(itemId) && q > EPS)
    .map(([itemId, q]) => ({ itemId, warehouseId, requiredQty: q, shortQty: q }));
  if (!lines.length) throw new HttpError(`BOM ${bom.code} has no stocked materials to plan`, 422);

  const notes = input.notes ? String(input.notes).trim().slice(0, 1000) || null : null;
  const number = await nextNumber("MR", tx);
  const mr = await tx.materialRequirement.create({
    data: {
      number,
      date: businessDay(),
      source,
      status: "OPEN",
      projectId,
      jobcardId: jobcard?.id ?? null,
      bomId: bom.id,
      qty,
      notes,
      createdById: userIdOf(user),
      lines: { create: lines },
    },
    select: { id: true, number: true },
  });
  await audit(user.email, "CREATE", "MaterialRequirement", mr.id, tx, {
    userId: user.id,
    details: { source, bom: bom.code, qty, jobcard: jobcard?.number ?? null, projectId, warehouseId, lines: lines.length },
  });
  if (projectId && jobcard && source !== "BOM_APPROVAL") await syncPlanningRequirements(tx, projectId, bom.finishedItemId, user);
  return mr;
}

/* ───────────────────────── line figures ───────────────────────── */

/**
 * Line figures (reservedQty from the MR's ACTIVE reservations, shortQty = required - issued -
 * reserved; 0 once cancelled or closed; planning MRs keep the shortQty syncPlanningRequirements
 * sets). One implementation in lib/reservations, so releaseFor / consume / hand-over of an MR ref
 * keep the lines in step whoever calls them; re-exported here for the callers that import it from
 * this module.
 */
export { syncRequirementLines };

/**
 * Keep the project's current planning MR (BOM_APPROVAL) for a finished item in step with the
 * work-order MRs of the same project and item: its lines' shortQty is the share not yet released,
 * and it is CLOSED when work orders cover all of it (reopened if one is cancelled again).
 */
export async function syncPlanningRequirements(tx: DbClient, projectId: number, finishedItemId: number, user: SessionUser): Promise<void> {
  const planning = await tx.materialRequirement.findMany({
    where: { source: "BOM_APPROVAL", projectId, status: { in: ["OPEN", "CLOSED"] }, bom: { is: { finishedItemId } } },
    orderBy: { id: "desc" },
    take: 1,
    select: { id: true, number: true, qty: true, status: true, cancelReason: true, lines: { select: { id: true, requiredQty: true, shortQty: true } } },
  });
  const current = planning[0];
  if (!current) return;
  if (current.status === "CLOSED" && current.cancelReason !== PLANNING_RELEASED_REASON) return;
  const released = await tx.materialRequirement.aggregate({
    where: {
      projectId,
      source: { not: "BOM_APPROVAL" },
      jobcardId: { not: null },
      status: { not: "CANCELLED" },
      bom: { is: { finishedItemId } },
    },
    _sum: { qty: true },
  });
  const planned = num(current.qty);
  const unreleased = Math.max(0, r3(planned - num(released._sum.qty)));
  const share = planned > EPS ? unreleased / planned : 0;
  for (const l of current.lines) {
    const shortQty = r3(num(l.requiredQty) * share);
    if (Math.abs(shortQty - num(l.shortQty)) > EPS) await tx.materialRequirementLine.update({ where: { id: l.id }, data: { shortQty } });
  }
  if (unreleased <= EPS && current.status === "OPEN") {
    const claim = await tx.materialRequirement.updateMany({
      where: { id: current.id, status: "OPEN" },
      data: { status: "CLOSED", cancelledAt: new Date(), cancelReason: PLANNING_RELEASED_REASON },
    });
    if (claim.count === 1) {
      await audit(user.email, "CLOSE", "MaterialRequirement", current.id, tx, { userId: user.id, details: { reason: PLANNING_RELEASED_REASON } });
    }
  } else if (unreleased > EPS && current.status === "CLOSED") {
    const claim = await tx.materialRequirement.updateMany({
      where: { id: current.id, status: "CLOSED", cancelReason: PLANNING_RELEASED_REASON },
      data: { status: "OPEN", cancelledAt: null, cancelReason: null },
    });
    if (claim.count === 1) {
      await audit(user.email, "REOPEN", "MaterialRequirement", current.id, tx, { userId: user.id, details: { unreleased } });
    }
  }
}

/* ───────────────────────── reserve ───────────────────────── */

export async function reserveForRequirement(tx: DbClient, mrId: number, user: SessionUser): Promise<{ reserved: number; short: number }> {
  const mr = await tx.materialRequirement.findUnique({
    where: { id: mrId },
    select: {
      id: true, number: true, status: true, source: true, projectId: true, jobcardId: true,
      lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, warehouseId: true, requiredQty: true, issuedQty: true } },
    },
  });
  if (!mr) throw new HttpError("Material requirement not found", 404);
  if (!isOpen(mr.status)) {
    throw new HttpError(`${mr.number} is ${MR_STATUS_LABELS[mr.status].toLowerCase()} — nothing to reserve`, 409);
  }
  if (mr.source === "BOM_APPROVAL") {
    throw new HttpError(`${mr.number} is a planning requirement from BOM approval — stock is reserved when the work order is released`, 409);
  }
  await assertWorkOrderLive(tx, mr);
  const openNow = await openReservedByItem(tx, mr.id);
  let reserved = 0;
  const perLine: { itemId: number; qty: number; handedOver: number }[] = [];
  for (const line of mr.lines) {
    let need = r3(num(line.requiredQty) - num(line.issuedQty) - (openNow.get(line.itemId) ?? 0));
    if (need <= EPS) continue;
    let handedOver = 0;
    if (mr.projectId) {
      // Stock already held for the project is handed to its work order first.
      const held = await tx.stockReservation.findMany({
        where: { refType: RES_REF.PROJECT, refId: mr.projectId, itemId: line.itemId, status: "ACTIVE" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true },
      });
      for (const h of held) {
        if (need <= EPS) break;
        const moved = await transferReservation(
          tx, h.id, need,
          { refType: RES_REF.MR, refId: mr.id, projectId: mr.projectId, notes: `${mr.number} (handed over from the project hold)` },
          `handed to ${mr.number}`, user,
        );
        need = r3(need - moved);
        handedOver = r3(handedOver + moved);
      }
    }
    let got = handedOver;
    if (need > EPS) {
      try {
        const r = await reserve(tx, {
          itemId: line.itemId, warehouseId: line.warehouseId, qty: need,
          refType: RES_REF.MR, refId: mr.id, projectId: mr.projectId, notes: mr.number, allowShort: true,
        }, user);
        got = r3(got + r.reserved);
      } catch (e) {
        // An inactive item or a store that was deactivated stays short; the rest is still reserved.
        if (!(e instanceof HttpError) || e.status !== 422) throw e;
      }
    }
    if (got > EPS) {
      reserved = r3(reserved + got);
      perLine.push({ itemId: line.itemId, qty: got, handedOver });
    }
  }
  await syncRequirementLines(tx, mr.id);
  const after = await tx.materialRequirementLine.aggregate({ where: { requirementId: mr.id }, _sum: { shortQty: true } });
  const short = r3(num(after._sum.shortQty));
  if (reserved > EPS) {
    await audit(user.email, "RESERVE", "MaterialRequirement", mr.id, tx, { userId: user.id, details: { reserved, short, lines: perLine } });
  }
  return { reserved, short };
}

/* ───────────────────────── shortage indent ───────────────────────── */

type CoverageLine = {
  itemId: number;
  qty: unknown;
  orderedQty: unknown;
  purchaseOrderLines: { qty: unknown; qtyReceived: unknown; qtyShortClosed: unknown; po: { status: string } }[];
};

const DEAD_PO = new Set(["CANCELLED", "REJECTED"]);
const CLOSED_PO = new Set(["CANCELLED", "REJECTED", "RECEIVED", "SHORT_CLOSED"]);
const openPoQty = (l: { qty: unknown; qtyReceived: unknown; qtyShortClosed: unknown }) =>
  Math.max(0, num(l.qty) - num(l.qtyReceived) - num(l.qtyShortClosed));

/**
 * What earlier shortage indents of these MRs still bring in, per item: the unordered part of live
 * indents plus the open quantity of the POs raised from them. An ORDERED legacy indent whose PO
 * lines carry no indent link counts its header PO's open quantity, else its own quantity.
 */
async function indentCoverage(tx: DbClient, mrIds: number[], itemIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!mrIds.length || !itemIds.length) return out;
  const reqs = await tx.purchaseRequisition.findMany({
    where: { materialRequirementId: { in: mrIds }, source: "MR_SHORTAGE", status: { in: [...LIVE_INDENT_STATUSES, "ORDERED"] } },
    select: {
      status: true,
      purchaseOrder: { select: { status: true, lines: { where: { itemId: { in: itemIds } }, select: { itemId: true, qty: true, qtyReceived: true, qtyShortClosed: true } } } },
      lines: {
        where: { itemId: { in: itemIds } },
        select: {
          itemId: true, qty: true, orderedQty: true,
          purchaseOrderLines: { select: { qty: true, qtyReceived: true, qtyShortClosed: true, po: { select: { status: true } } } },
        },
      },
    },
  });
  const add = (itemId: number, q: number) => out.set(itemId, r3((out.get(itemId) ?? 0) + Math.max(0, q)));
  for (const req of reqs) {
    for (const l of req.lines as CoverageLine[]) {
      const linked = l.purchaseOrderLines.filter((p) => !DEAD_PO.has(p.po.status));
      const onOrder = linked.filter((p) => !CLOSED_PO.has(p.po.status)).reduce((s, p) => s + openPoQty(p), 0);
      if (req.status === "ORDERED") {
        if (linked.length) add(l.itemId, onOrder);
        else if (req.purchaseOrder && !DEAD_PO.has(req.purchaseOrder.status)) {
          const header = req.purchaseOrder.lines.filter((p) => p.itemId === l.itemId);
          add(l.itemId, header.length ? (CLOSED_PO.has(req.purchaseOrder.status) ? 0 : header.reduce((s, p) => s + openPoQty(p), 0)) : num(l.qty));
        } else if (!req.purchaseOrder) add(l.itemId, num(l.qty));
      } else {
        add(l.itemId, num(l.qty) - num(l.orderedQty) + onOrder);
      }
    }
  }
  return out;
}

/** MRs that share shortage cover with `mr`: the same project and finished item (else just itself). */
async function requirementFamily(
  tx: DbClient,
  mr: { id: number; projectId: number | null; bom: { finishedItemId: number } | null },
): Promise<{ all: number[]; open: number[] }> {
  if (!mr.projectId || !mr.bom) return { all: [mr.id], open: [mr.id] };
  const rows = await tx.materialRequirement.findMany({
    where: { projectId: mr.projectId, bom: { is: { finishedItemId: mr.bom.finishedItemId } } },
    select: { id: true, status: true },
  });
  const all = [...new Set([mr.id, ...rows.map((r) => r.id)])];
  const open = [...new Set([mr.id, ...rows.filter((r) => isOpen(r.status)).map((r) => r.id)])];
  return { all, open };
}

/** Preferred supplier per item: the preferred ItemVendor row, else Item.preferredVendorId (active suppliers only). */
async function preferredVendors(tx: DbClient, items: { id: number; preferredVendorId: number | null }[]): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>();
  if (!items.length) return out;
  const today = businessDay();
  const ivRows = await tx.itemVendor.findMany({
    where: {
      itemId: { in: items.map((i) => i.id) },
      isActive: true,
      isPreferred: true,
      OR: [{ validUntil: null }, { validUntil: { gte: today } }],
      party: { isActive: true, type: { not: "CUSTOMER" } },
    },
    orderBy: { id: "asc" },
    select: { itemId: true, partyId: true },
  });
  const prefIds = [...new Set(items.map((i) => i.preferredVendorId).filter((x): x is number => Boolean(x)))];
  const okParties = prefIds.length
    ? new Set((await tx.party.findMany({ where: { id: { in: prefIds }, isActive: true, type: { not: "CUSTOMER" } }, select: { id: true } })).map((p) => p.id))
    : new Set<number>();
  for (const i of items) {
    const iv = ivRows.find((r) => r.itemId === i.id);
    out.set(i.id, iv?.partyId ?? (i.preferredVendorId && okParties.has(i.preferredVendorId) ? i.preferredVendorId : null));
  }
  return out;
}

export async function raiseIndentForShortage(tx: DbClient, mrId: number, user: SessionUser): Promise<IndentResult> {
  const head = await tx.materialRequirement.findUnique({ where: { id: mrId }, select: { id: true, status: true, number: true, jobcardId: true } });
  if (!head) throw new HttpError("Material requirement not found", 404);
  if (!isOpen(head.status)) {
    throw new HttpError(`${head.number} is ${MR_STATUS_LABELS[head.status].toLowerCase()} — there is no shortage to indent`, 409);
  }
  await assertWorkOrderLive(tx, head);
  await syncRequirementLines(tx, mrId);

  const live = await tx.purchaseRequisition.findFirst({
    where: { materialRequirementId: mrId, source: "MR_SHORTAGE", status: { in: [...LIVE_INDENT_STATUSES] } },
    orderBy: { id: "desc" },
    select: { id: true, number: true },
  });
  if (live) return { requisitionId: live.id, number: live.number, created: false, lines: 0 };

  const mr = await tx.materialRequirement.findUniqueOrThrow({
    where: { id: mrId },
    select: {
      id: true, number: true, projectId: true, jobcardId: true,
      bom: { select: { finishedItemId: true } },
      jobcard: { select: { number: true, priority: true, startDate: true } },
      lines: {
        orderBy: { id: "asc" },
        select: {
          id: true, itemId: true, shortQty: true, requiredQty: true, reservedQty: true, issuedQty: true,
          item: { select: { id: true, code: true, name: true, isActive: true, purchaseRate: true, standardCost: true, preferredVendorId: true } },
        },
      },
    },
  });
  const shortLines = mr.lines.filter((l) => num(l.shortQty) > EPS);
  if (!shortLines.length) return { requisitionId: null, number: null, created: false, lines: 0 };
  const itemIds = [...new Set(shortLines.map((l) => l.itemId))];

  const family = await requirementFamily(tx, mr);
  const familyNeed = new Map<number, number>();
  const famLines = await tx.materialRequirementLine.findMany({
    where: { requirementId: { in: family.open }, itemId: { in: itemIds } },
    select: { itemId: true, shortQty: true },
  });
  for (const l of famLines) familyNeed.set(l.itemId, r3((familyNeed.get(l.itemId) ?? 0) + num(l.shortQty)));
  const covered = await indentCoverage(tx, family.all, itemIds);
  const atp = await atpSummary(itemIds, tx);

  const skipped: string[] = [];
  const raise: { line: (typeof shortLines)[number]; qty: number }[] = [];
  for (const l of shortLines) {
    const free = Math.max(0, atp.get(l.itemId)?.atp ?? 0);
    const uncovered = Math.max(0, r3((familyNeed.get(l.itemId) ?? num(l.shortQty)) - free - (covered.get(l.itemId) ?? 0)));
    const qty = r3(Math.min(num(l.shortQty), uncovered));
    if (qty <= EPS) continue;
    if (!l.item.isActive) {
      skipped.push(l.item.code);
      continue;
    }
    raise.push({ line: l, qty });
  }
  if (!raise.length) return { requisitionId: null, number: null, created: false, lines: 0, skipped };

  const vendors = await preferredVendors(tx, raise.map((r) => r.line.item));
  const date = businessDay();
  const uid = userIdOf(user);
  const requester = uid ? await tx.user.findUnique({ where: { id: uid }, select: { id: true, departmentId: true } }) : null;
  let departmentId: number | null = null;
  if (requester?.departmentId) {
    const dept = await tx.department.findFirst({ where: { id: requester.departmentId, isActive: true }, select: { id: true } });
    departmentId = dept?.id ?? null;
  }
  const startDate = mr.jobcard?.startDate ?? null;
  const requiredBy = startDate && startDate.getTime() >= date.getTime() ? startDate : null;
  const priority: Priority = mr.jobcard?.priority ?? "MEDIUM";
  const number = await nextNumber("REQ", tx);
  const purpose = `Shortage for ${mr.number}${mr.jobcard ? ` (work order ${mr.jobcard.number})` : ""}`;
  const req = await tx.purchaseRequisition.create({
    data: {
      number, date, requiredBy, departmentId, priority, purpose,
      requestedById: requester?.id ?? null,
      status: "PENDING_APPROVAL",
      source: "MR_SHORTAGE",
      materialRequirementId: mr.id,
      projectId: mr.projectId,
      jobcardId: mr.jobcardId,
      lines: {
        create: raise.map(({ line, qty }) => {
          const est = num(line.item.purchaseRate) || num(line.item.standardCost);
          return {
            itemId: line.itemId,
            qty,
            estRate: est > 0 ? Math.round(est * 100) / 100 : null,
            vendorId: vendors.get(line.itemId) ?? null,
            remarks: `${mr.number}: required ${fmtQty(num(line.requiredQty))}, reserved ${fmtQty(num(line.reservedQty))}, issued ${fmtQty(num(line.issuedQty))}`.slice(0, 300),
          };
        }),
      },
    },
    select: { id: true, number: true, lines: { select: { id: true, itemId: true } } },
  });
  for (const { line } of raise) {
    const created = req.lines.find((x) => x.itemId === line.itemId);
    if (created) await tx.materialRequirementLine.update({ where: { id: line.id }, data: { requisitionLineId: created.id } });
  }
  const approvers = (await grantHolders("APPROVE_INDENT", tx)).filter((id) => id !== user.id);
  await notifyUsers(approvers, {
    type: "APPROVAL",
    title: `Shortage indent ${req.number} awaits approval`,
    body: `${purpose} — ${raise.length} item${raise.length === 1 ? "" : "s"} short`,
    link: `/requisitions/${req.id}`,
  }, tx);
  const detailLines = raise.map(({ line, qty }) => ({ item: line.item.code, qty }));
  await audit(user.email, "CREATE", "PurchaseRequisition", req.id, tx, {
    userId: user.id,
    details: { source: "MR_SHORTAGE", materialRequirement: mr.number, lines: detailLines },
  });
  await audit(user.email, "SUBMIT", "PurchaseRequisition", req.id, tx, { userId: user.id, details: { automatic: true } });
  await audit(user.email, "RAISE_INDENT", "MaterialRequirement", mr.id, tx, {
    userId: user.id,
    details: { requisition: req.number, lines: detailLines, skipped },
  });
  return { requisitionId: req.id, number: req.number, created: true, lines: raise.length, skipped };
}

/* ───────────────────────── cancel ───────────────────────── */

/**
 * Cancel an OPEN MR (a PARTIALLY_ISSUED one is CLOSED: what was issued stays issued). Releases its
 * reservations and cancels its live shortage indents (an ORDERED indent is left to purchasing).
 * `close: true` closes an OPEN MR as well (its work is finished, not withdrawn), so it still counts as
 * released against the project's planning MR.
 */
export async function cancelRequirement(
  tx: DbClient, id: number, reason: string, user: SessionUser, opts: { close?: boolean } = {},
): Promise<void> {
  const why = String(reason ?? "").trim();
  if (why.length < 3) throw new HttpError("Give a reason for cancelling the material requirement", 422);
  const mr = await tx.materialRequirement.findUnique({
    where: { id },
    select: { id: true, number: true, status: true, source: true, projectId: true, jobcardId: true, bom: { select: { finishedItemId: true } } },
  });
  if (!mr) throw new HttpError("Material requirement not found", 404);
  if (!isOpen(mr.status)) throw new HttpError(`${mr.number} is already ${MR_STATUS_LABELS[mr.status].toLowerCase()}`, 409);
  const next: MrStatus = opts.close || mr.status === "PARTIALLY_ISSUED" ? "CLOSED" : "CANCELLED";
  const claim = await tx.materialRequirement.updateMany({
    where: { id, status: mr.status },
    data: { status: next, cancelledAt: new Date(), cancelReason: why.slice(0, 500) },
  });
  if (claim.count !== 1) throw new HttpError("The material requirement changed — refresh and try again", 409);
  const released = await releaseFor(tx, "MATERIAL_REQUIREMENT", id, `${mr.number} ${next === "CLOSED" ? "closed" : "cancelled"}: ${why}`);
  await syncRequirementLines(tx, id);

  const indents = await tx.purchaseRequisition.findMany({
    where: { materialRequirementId: id, source: "MR_SHORTAGE", status: { in: [...LIVE_INDENT_STATUSES] } },
    select: { id: true, number: true, status: true, requestedById: true, lines: { select: { orderedQty: true } } },
  });
  const msg = `${mr.number} ${next === "CLOSED" ? "closed" : "cancelled"} — ${why}`.slice(0, 500);
  const cancelledIndents: string[] = [];
  const closedIndents: string[] = [];
  for (const r of indents) {
    // As the requisition's own cancel does: an approved indent already partly on order is closed
    // (ORDERED with what is on order, the rest dropped), never cancelled under its purchase order.
    const partlyOrdered = r.status === "APPROVED" && r.lines.some((l) => num(l.orderedQty) > EPS);
    const c = await tx.purchaseRequisition.updateMany({
      where: { id: r.id, status: r.status },
      data: partlyOrdered
        ? { status: "ORDERED", cancelReason: msg }
        : { status: "CANCELLED", rejectReason: `Cancelled: ${msg}`.slice(0, 1000), cancelReason: msg },
    });
    if (c.count !== 1) continue;
    (partlyOrdered ? closedIndents : cancelledIndents).push(r.number);
    if (r.requestedById && r.requestedById !== user.id) {
      const title = partlyOrdered ? `Requisition ${r.number} closed (the rest is not needed)` : `Requisition ${r.number} cancelled`;
      await notifyUsers([r.requestedById], { type: "INFO", title, body: msg, link: `/requisitions/${r.id}` }, tx);
    }
    await audit(user.email, partlyOrdered ? "CLOSE" : "CANCEL", "PurchaseRequisition", r.id, tx, {
      userId: user.id,
      details: { from: r.status, reason: msg, materialRequirement: mr.number },
    });
  }
  await audit(user.email, next === "CLOSED" ? "CLOSE" : "CANCEL", "MaterialRequirement", id, tx, {
    userId: user.id,
    details: {
      reason: why, reservationsReleased: released, indentsCancelled: cancelledIndents,
      ...(closedIndents.length ? { indentsClosed: closedIndents } : {}),
    },
  });
  if (mr.projectId && mr.jobcardId && mr.bom && mr.source !== "BOM_APPROVAL") {
    await syncPlanningRequirements(tx, mr.projectId, mr.bom.finishedItemId, user);
  }
}

/**
 * For a work order that is unreleased or cancelled (B6, and project cancel in C1): cancel each of
 * its open requirements through cancelRequirement (OPEN -> CANCELLED, PARTIALLY_ISSUED -> CLOSED),
 * which releases the reservations, withdraws live shortage indents and refreshes the project's
 * planning MR. Prefer it to releaseFor alone, which leaves the MR open. Returns the MR numbers.
 */
export async function cancelRequirementsForJobcard(tx: DbClient, jobcardId: number, reason: string, user: SessionUser): Promise<string[]> {
  const open = await tx.materialRequirement.findMany({
    where: { jobcardId, status: { in: [...OPEN_MR_STATUSES] }, source: { not: "BOM_APPROVAL" } },
    orderBy: { id: "asc" },
    select: { id: true, number: true },
  });
  for (const m of open) await cancelRequirement(tx, m.id, reason, user);
  return open.map((m) => m.number);
}

/**
 * For a work order that is completed: close each of its open requirements (OPEN and PARTIALLY_ISSUED
 * -> CLOSED; what was issued stays issued), which releases their reservations and withdraws live
 * shortage indents. Closed, not cancelled: a CLOSED work-order MR still counts as released, so the
 * project's planning MR does not reopen for finished work. Returns the MR numbers.
 */
export async function closeRequirementsForJobcard(tx: DbClient, jobcardId: number, reason: string, user: SessionUser): Promise<string[]> {
  const open = await tx.materialRequirement.findMany({
    where: { jobcardId, status: { in: [...OPEN_MR_STATUSES] }, source: { not: "BOM_APPROVAL" } },
    orderBy: { id: "asc" },
    select: { id: true, number: true },
  });
  for (const m of open) await cancelRequirement(tx, m.id, reason, user, { close: true });
  return open.map((m) => m.number);
}

/* ───────────────────────── issue ───────────────────────── */

/**
 * Record material issued against an MR (by id, or the jobcard's open MR): adds to the line's
 * issuedQty, consumes the MR's reservation FIFO and moves the MR to PARTIALLY_ISSUED / ISSUED.
 * A negative qty records a return. A no-op when the jobcard has no open MR or the item is not on
 * it (material outside the requirement).
 * A closed or cancelled MR refuses new issues (409) but always accepts returns: they lower the
 * line's issuedQty and change neither its status nor any reservation (material that comes back to
 * stores must never be blocked).
 */
export async function recordIssue(tx: DbClient, input: RecordIssueInput): Promise<void> {
  const qty = Number(input.qty);
  if (!Number.isFinite(qty) || Math.abs(qty) <= EPS) return;
  let mr: { id: number; number: string; status: MrStatus; source: MrSource } | null = null;
  if (input.mrId) {
    mr = await tx.materialRequirement.findUnique({ where: { id: input.mrId }, select: { id: true, number: true, status: true, source: true } });
    if (!mr) throw new HttpError("Material requirement not found", 404);
    if (mr.status === "CANCELLED" || mr.status === "CLOSED") {
      if (qty > 0) {
        throw new HttpError(`${mr.number} is ${MR_STATUS_LABELS[mr.status].toLowerCase()} — issue against an open requirement`, 409);
      }
      const back = await tx.materialRequirementLine.findFirst({
        where: { requirementId: mr.id, itemId: input.itemId },
        orderBy: { id: "asc" },
        select: { id: true, issuedQty: true },
      });
      if (back) {
        await tx.materialRequirementLine.update({ where: { id: back.id }, data: { issuedQty: Math.max(0, r3(num(back.issuedQty) + qty)) } });
      }
      return;
    }
  } else if (input.jobcardId) {
    // The jobcard's open requirement; else its fully issued one (an over-issue or a return).
    for (const statuses of [[...OPEN_MR_STATUSES], ["ISSUED"]] as MrStatus[][]) {
      mr = await tx.materialRequirement.findFirst({
        where: { jobcardId: input.jobcardId, status: { in: statuses }, source: { not: "BOM_APPROVAL" } },
        orderBy: { id: "desc" },
        select: { id: true, number: true, status: true, source: true },
      });
      if (mr) break;
    }
    if (!mr) return;
  } else {
    return;
  }
  if (mr.source === "BOM_APPROVAL") {
    throw new HttpError(`${mr.number} is a planning requirement — issue against the work order's requirement`, 409);
  }
  const line = await tx.materialRequirementLine.findFirst({
    where: { requirementId: mr.id, itemId: input.itemId },
    orderBy: { id: "asc" },
    select: { id: true, requiredQty: true, issuedQty: true },
  });
  if (!line) return;
  let issued: number;
  if (qty > 0) {
    await consume(tx, { refType: RES_REF.MR, refId: mr.id, itemId: input.itemId, qty });
    issued = r3(num(line.issuedQty) + qty);
  } else {
    issued = Math.max(0, r3(num(line.issuedQty) + qty));
  }
  await tx.materialRequirementLine.update({ where: { id: line.id }, data: { issuedQty: issued } });
  if (issued >= num(line.requiredQty) - EPS) {
    await releaseItemFor(tx, "MATERIAL_REQUIREMENT", mr.id, input.itemId, `${mr.number}: fully issued`);
  }
  await syncRequirementLines(tx, mr.id);
  const lines = await tx.materialRequirementLine.findMany({ where: { requirementId: mr.id }, select: { requiredQty: true, issuedQty: true } });
  const all = lines.every((l) => num(l.issuedQty) >= num(l.requiredQty) - EPS);
  const any = lines.some((l) => num(l.issuedQty) > EPS);
  const status: MrStatus = all ? "ISSUED" : any ? "PARTIALLY_ISSUED" : "OPEN";
  if (status !== mr.status) {
    await tx.materialRequirement.updateMany({ where: { id: mr.id, status: mr.status }, data: { status } });
    if (status === "ISSUED") await releaseFor(tx, "MATERIAL_REQUIREMENT", mr.id, `${mr.number}: fully issued`);
  }
}

/* ───────────────────────── BOM approval trigger ───────────────────────── */

/**
 * For an approved PROJECT BOM whose project's sales order has a line for the finished item, create
 * the planning MR (BOM_APPROVAL) for the quantity still to dispatch. A previous OPEN planning MR of
 * the same project and item (an earlier revision) is cancelled. Returns null when not applicable.
 */
export async function onBomApproved(tx: DbClient, bom: ApprovedBom, user: SessionUser): Promise<RequirementRef | null> {
  if (!bom?.id) return null;
  const row = await tx.bom.findUnique({ where: { id: bom.id }, select: { id: true, code: true, kind: true, projectId: true, finishedItemId: true } });
  if (!row || row.kind !== "PROJECT" || !row.projectId) return null;
  const project = await tx.project.findUnique({
    where: { id: row.projectId },
    select: { id: true, code: true, status: true, closedAt: true, salesOrderId: true },
  });
  if (!project || !project.salesOrderId || project.closedAt || project.status === "CANCELLED" || project.status === "COMPLETED") return null;
  const so = await tx.salesOrder.findUnique({
    where: { id: project.salesOrderId },
    select: { number: true, status: true, closedAt: true, lines: { where: { itemId: row.finishedItemId }, select: { qty: true, qtyDispatched: true } } },
  });
  // Only a live order is planned for: not a draft (not promised yet), and not a cancelled,
  // completed or short-closed one (it will deliver nothing more).
  if (!so || !PLANNABLE_SO_STATUSES.has(so.status) || so.closedAt || !so.lines.length) return null;
  const qty = r3(so.lines.reduce((s, l) => s + Math.max(0, num(l.qty) - num(l.qtyDispatched)), 0));
  if (qty <= EPS) return null;

  const previous = await tx.materialRequirement.findMany({
    where: { source: "BOM_APPROVAL", projectId: project.id, status: "OPEN", bom: { is: { finishedItemId: row.finishedItemId } } },
    orderBy: { id: "asc" },
    select: { id: true, number: true },
  });

  const mr = await buildRequirement(tx, {
    source: "BOM_APPROVAL",
    bomId: row.id,
    qty,
    projectId: project.id,
    notes: `Planned at the approval of BOM ${row.code} for ${so.number} (${project.code})`,
  }, user);
  if (previous.length) {
    // Live shortage indents of the replaced planning MR move to the new one: purchasing may already be
    // working on long-lead items, and a BOM revision must not withdraw their indent behind their back.
    const carried = await tx.purchaseRequisition.findMany({
      where: { materialRequirementId: { in: previous.map((p) => p.id) }, source: "MR_SHORTAGE", status: { in: [...LIVE_INDENT_STATUSES] } },
      orderBy: { id: "asc" },
      select: { id: true, number: true, lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true } } },
    });
    if (carried.length) {
      await tx.purchaseRequisition.updateMany({ where: { id: { in: carried.map((r) => r.id) } }, data: { materialRequirementId: mr.id } });
      const reqLines = carried.flatMap((r) => r.lines);
      const newLines = await tx.materialRequirementLine.findMany({ where: { requirementId: mr.id }, select: { id: true, itemId: true } });
      for (const nl of newLines) {
        const hit = reqLines.find((l) => l.itemId === nl.itemId);
        if (hit) await tx.materialRequirementLine.update({ where: { id: nl.id }, data: { requisitionLineId: hit.id } });
      }
      await audit(user.email, "CARRY_INDENT", "MaterialRequirement", mr.id, tx, {
        userId: user.id,
        details: { from: previous.map((p) => p.number), requisitions: carried.map((r) => r.number) },
      });
    }
    for (const p of previous) await cancelRequirement(tx, p.id, `Replaced by ${mr.number} at the approval of BOM ${row.code}`, user);
  }
  await syncPlanningRequirements(tx, project.id, row.finishedItemId, user);
  return mr;
}

/* ───────────────────────── read helpers for other modules ───────────────────────── */

/** The jobcard's open work-order MR (OPEN or PARTIALLY_ISSUED, newest), with its lines; null when none. */
export async function requirementForJobcard(
  jobcardId: number,
  db: DbClient = prisma,
): Promise<{ id: number; number: string; status: MrStatus; lines: RequirementLineView[] } | null> {
  const mr = await db.materialRequirement.findFirst({
    where: { jobcardId, status: { in: [...OPEN_MR_STATUSES] }, source: { not: "BOM_APPROVAL" } },
    orderBy: { id: "desc" },
    select: { id: true, number: true, status: true },
  });
  if (!mr) return null;
  return { ...mr, lines: await requirementLines(mr.id, db) };
}

/** The MR's lines with item labels. */
export async function requirementLines(mrId: number, db: DbClient = prisma): Promise<RequirementLineView[]> {
  const rows = await db.materialRequirementLine.findMany({
    where: { requirementId: mrId },
    orderBy: { id: "asc" },
    select: {
      itemId: true, warehouseId: true, requiredQty: true, reservedQty: true, issuedQty: true, shortQty: true,
      item: { select: { code: true, name: true, uom: { select: { code: true } } } },
    },
  });
  return rows.map((l) => ({
    itemId: l.itemId,
    itemCode: l.item.code,
    itemName: l.item.name,
    uom: l.item.uom?.code ?? null,
    warehouseId: l.warehouseId,
    requiredQty: num(l.requiredQty),
    reservedQty: num(l.reservedQty),
    issuedQty: num(l.issuedQty),
    shortQty: num(l.shortQty),
  }));
}

/** Lines still short (for a "material short" reply on work-order release). */
export async function requirementShortages(mrId: number, db: DbClient = prisma): Promise<RequirementLineView[]> {
  return (await requirementLines(mrId, db)).filter((l) => l.shortQty > EPS);
}

/** Sum of open MR shortQty per item (purchase suggestions, planning). */
export async function openShortageByItem(db: DbClient = prisma, where: Prisma.MaterialRequirementWhereInput = {}): Promise<Map<number, number>> {
  const rows = await db.materialRequirementLine.groupBy({
    by: ["itemId"],
    where: { requirement: { is: { ...where, status: { in: [...OPEN_MR_STATUSES] } } }, shortQty: { gt: 0 } },
    _sum: { shortQty: true },
  });
  return new Map(rows.map((r) => [r.itemId, r3(num(r._sum.shortQty))]));
}
