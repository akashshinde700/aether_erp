/**
 * Round 3 · B8a issueGates — material issue to the bay (POST /issue-slips) and bay consumption
 * (POST /issue-slips/:id/consume).
 *
 * Issue (createIssueSlip in misc.ts delegates here):
 * - legacy rules unchanged: issuing store active and not the bay, at least one line, scoped roles
 *   must link a jobcard of theirs (400), a cancelled jobcard takes no material (409);
 * - stores in QC hold or rejection (WH-QC / WH-REJ) are not issued from (422);
 * - under Company.requireWorkOrderRelease a jobcard is required (422) and must be released (409;
 *   IN_PROGRESS is grandfathered);
 * - the BOM is validated (issueGates.resolveBomUse: exists, the jobcard's item, project BOMs only for
 *   their project, approved under requireBomApproval, inactive alternates need ADMIN / MANAGER or a
 *   reason);
 * - projectId comes from the jobcard (or an explicit project without one), through
 *   assertProjectExecutable;
 * - requiredQty per line comes from the jobcard's work-order material requirement (MR), else from
 *   exploding the BOM for the jobcard quantity. Issuing more than required × (1 + production
 *   tolerance %) over the life of the work order — or an item that is not on the requirement —
 *   needs an over-issue reason (422), stored on the line; managers are notified when someone else
 *   over-issues;
 * - stock reserved for other documents is protected: assertAvailable excludes the work order's own
 *   MR, jobcard and project reservations; then the issue is recorded on the MR (recordIssue), which
 *   consumes its reservation.
 *
 * Consume:
 * - each line consumes by default what is still open on it (qty − qtyConsumed − qtyReturned; module
 *   B8b's production completion marks qtyConsumed for bay material it used) and writes both fields;
 * - the unused rest goes back from the bay to the issuing store (ISSUE_SLIP_RETURN_OUT / _RETURN),
 *   is taken off the MR (recordIssue with a negative quantity) and — for lot-tracked items — handed
 *   back to the slip's lots, latest allocation first (lots.deallocateLotsTx), in the same
 *   transaction. Serial-tracked items, or a user without lots write, get 409 and return the lots /
 *   serials at /lots/allocate first.
 */
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { HttpError, audit, bad, dateOf, isRecord, ok, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { postMovement } from "@/lib/stock";
import { notifyRoles } from "@/lib/notify";
import { explodeBom } from "@/lib/bom";
import { getControls } from "@/lib/controls";
import { businessDay, fmtQty, todayISO } from "@/lib/format";
import { effectiveKind } from "@/lib/warehouseKind";
import { isJobcardScopedRole, issueSlipWhereForUser, jobcardAccessError } from "@/lib/scoping";
import { RES_REF, assertAvailable, type ReservationExclude } from "@/lib/reservations";
import { recordIssue } from "@/lib/materialRequirements";
import { deallocateLotsTx } from "./lots";
import { requireWarehouse } from "./helpers";
import {
  EPS, assertWorkOrderReleased, num, optId, optText, parseOr422, r3, resolveBomUse, resolveWorkProject, tolerancePct, toleranceFactor,
} from "./issueGates";
import { createConsumptionSlip, postConsumptionJournal, purposeOf, returnNarration, slipUnitCosts } from "./storeConsumption";

const TX_OPTS = { timeout: 30_000, maxWait: 10_000 };

/* ───────────────────────── requirement of a work order ───────────────────────── */

export type IssueRequirementLine = {
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  /** Required for the whole work order (scrap allowance included). */
  requiredQty: number;
  /** Already issued for the work order (net of material returned from the bay). */
  issuedQty: number;
  /** Still reserved for the work order's MR. */
  reservedQty: number;
  /** requiredQty − issuedQty, never negative. */
  remainingQty: number;
  /** Store the MR line is planned from (MR source only). */
  warehouseId: number | null;
};

export type IssueRequirement = {
  /** MR: the work order's material requirement; BOM: explosion of the BOM for the jobcard quantity. */
  source: "MR" | "BOM";
  /** Label for messages: "MR-26-00004" or "BOM-FG-1 × 50". */
  label: string;
  bomId: number | null;
  /** The jobcard's work-order MR the issue is recorded on (also when the figures come from a BOM). */
  mr: { id: number; number: string; status: string; bomId: number | null } | null;
  lines: Map<number, IssueRequirementLine>;
};

type JobcardForReq = { id: number; number: string; qtyOrdered: unknown; bomId: number | null };

/** The jobcard's work-order MR: the open one (newest), else its fully issued one. */
async function workOrderMr(db: DbClient, jobcardId: number) {
  for (const statuses of [["OPEN", "PARTIALLY_ISSUED"], ["ISSUED"]] as const) {
    const mr = await db.materialRequirement.findFirst({
      where: { jobcardId, status: { in: [...statuses] }, source: { not: "BOM_APPROVAL" } },
      orderBy: { id: "desc" },
      select: { id: true, number: true, status: true, bomId: true },
    });
    if (mr) return mr;
  }
  return null;
}

/**
 * Net quantity issued per item for a jobcard over its non-cancelled slips (issued − returned from
 * the bay). Returns are read from the stock ledger (ISSUE_SLIP_RETURN), which also covers slips
 * consumed before IssueSlipLine.qtyReturned existed (round 2 posted the return but had no column).
 */
export async function issuedForJobcard(db: DbClient, jobcardId: number, excludeSlipId?: number): Promise<Map<number, number>> {
  const slips = await db.issueSlip.findMany({
    where: { jobcardId, status: { not: "CANCELLED" }, ...(excludeSlipId ? { id: { not: excludeSlipId } } : {}) },
    select: { id: true },
  });
  const ids = slips.map((s) => s.id);
  if (!ids.length) return new Map();
  const rows = await db.issueSlipLine.groupBy({ by: ["itemId"], where: { slipId: { in: ids } }, _sum: { qty: true } });
  const slipReturns: Prisma.StockLedgerWhereInput = { refType: "ISSUE_SLIP_RETURN", refId: { in: ids } };
  const back = await db.stockLedger.groupBy({ by: ["itemId"], where: slipReturns, _sum: { qtyIn: true } });
  const returned = new Map(back.map((r) => [r.itemId, num(r._sum.qtyIn)]));
  return new Map(rows.map((r) => [r.itemId, r3(num(r._sum.qty) - (returned.get(r.itemId) ?? 0))]));
}

type WorkOrderMr = NonNullable<Awaited<ReturnType<typeof workOrderMr>>>;

/** The work-order MR as the requirement (its lines summed per item). */
async function mrRequirement(db: DbClient, mr: WorkOrderMr): Promise<IssueRequirement> {
  const lines = new Map<number, IssueRequirementLine>();
  const rows = await db.materialRequirementLine.findMany({
    where: { requirementId: mr.id },
    orderBy: { id: "asc" },
    select: {
      itemId: true, warehouseId: true, requiredQty: true, issuedQty: true, reservedQty: true,
      item: { select: { code: true, name: true, uom: { select: { code: true } } } },
    },
  });
  for (const l of rows) {
    const cur = lines.get(l.itemId);
    const requiredQty = r3((cur?.requiredQty ?? 0) + num(l.requiredQty));
    const issuedQty = r3((cur?.issuedQty ?? 0) + num(l.issuedQty));
    lines.set(l.itemId, {
      itemId: l.itemId, itemCode: l.item.code, itemName: l.item.name, uom: l.item.uom?.code ?? null,
      requiredQty, issuedQty,
      reservedQty: r3((cur?.reservedQty ?? 0) + num(l.reservedQty)),
      remainingQty: Math.max(0, r3(requiredQty - issuedQty)),
      warehouseId: cur ? (cur.warehouseId === l.warehouseId ? cur.warehouseId : null) : l.warehouseId,
    });
  }
  return { source: "MR", label: mr.number, bomId: mr.bomId, mr, lines };
}

/**
 * What a work order needs, item by item: its MR when it has one (and the slip uses the MR's BOM or
 * none), else the explosion of the slip's / jobcard's BOM for the jobcard quantity. Null when there
 * is neither an MR nor a BOM. A BOM that cannot be exploded (no leaf materials, a circular link, two
 * active sub-assembly BOMs) gives no requirement — the work order's MR when it has one, else null —
 * so a BOM data problem never blocks the material issue itself (round-2 behaviour).
 */
export async function issueRequirementFor(
  db: DbClient,
  jobcard: JobcardForReq,
  slipBomId: number | null,
): Promise<IssueRequirement | null> {
  const mr = await workOrderMr(db, jobcard.id);
  const lines = new Map<number, IssueRequirementLine>();
  if (mr && (!slipBomId || slipBomId === mr.bomId)) return mrRequirement(db, mr);
  const bomId = slipBomId ?? jobcard.bomId;
  if (!bomId) return mr ? mrRequirement(db, mr) : null;
  const qty = num(jobcard.qtyOrdered);
  if (!(qty > 0)) return mr ? mrRequirement(db, mr) : null;
  let explosion: Awaited<ReturnType<typeof explodeBom>>;
  try {
    explosion = await explodeBom(bomId, qty, db);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return mr ? mrRequirement(db, mr) : null;
    throw error;
  }
  const issued = await issuedForJobcard(db, jobcard.id);
  for (const leaf of explosion.leaves) {
    const cur = lines.get(leaf.itemId);
    const requiredQty = r3((cur?.requiredQty ?? 0) + num(leaf.qtyPlanned));
    const issuedQty = issued.get(leaf.itemId) ?? 0;
    lines.set(leaf.itemId, {
      itemId: leaf.itemId, itemCode: leaf.itemCode, itemName: leaf.itemName, uom: leaf.uom ?? null,
      requiredQty, issuedQty, reservedQty: 0, remainingQty: Math.max(0, r3(requiredQty - issuedQty)), warehouseId: null,
    });
  }
  const bomCode = explosion.tree.code;
  return { source: "BOM", label: `${bomCode} × ${fmtQty(qty)}`, bomId, mr, lines };
}

/* ───────────────────────── POST /issue-slips ───────────────────────── */

const headerSchema = z.object({
  equipment: optText(120),
  issuedTo: optText(120),
  notes: optText(2000),
  overIssueReason: optText(500),
  alternateBomReason: optText(500),
  projectId: optId("Project"),
});

const lineTextSchema = z.object({ remarks: optText(500), overIssueReason: optText(500) });

const LABELS: Record<string, string> = {
  equipment: "Equipment", issuedTo: "Issued to", notes: "Notes", overIssueReason: "Over-issue reason",
  alternateBomReason: "Alternate BOM reason", remarks: "Remarks", projectId: "",
};

type ParsedLine = { itemId: number; qty: number; remarks: string | null; overIssueReason: string | null };

export async function createIssueSlipGated(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  // Round 6: a CONSUMPTION slip issues to a department and is expensed (storeConsumption.ts).
  if (purposeOf(body.purpose) === "CONSUMPTION") return createConsumptionSlip(body, user);
  const warehouseId = posInt(body.warehouseId);
  if (!warehouseId) return bad("Select the issuing warehouse", 422);
  const bay = typeof body.bay === "string" ? body.bay.trim() : body.bay === undefined || body.bay === null ? "" : String(body.bay).trim();
  if (!bay) return bad("Select the bay", 422);
  if (bay.length > 40) return bad("Bay must be at most 40 characters", 422);
  const header = parseOr422(headerSchema, body, LABELS);
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  const ls: ParsedLine[] = [];
  for (const [i, raw] of rawLines.entries()) {
    if (!isRecord(raw)) continue;
    const itemId = posInt(raw.itemId);
    const qty = r3(num(raw.qty));
    // Blank or zero rows are skipped (as before); negative quantities are refused.
    if (qty < 0) return bad(`Line ${i + 1}: the quantity cannot be negative`, 422);
    if (!itemId || qty <= 0) continue;
    const text = parseOr422(lineTextSchema, raw, LABELS);
    ls.push({ itemId, qty, remarks: text.remarks, overIssueReason: text.overIssueReason });
  }
  if (!ls.length) return bad("An issue slip needs at least one line", 422);
  const date = dateOf(body.date);
  const jobcardId = posInt(body.jobcardId);
  if (isJobcardScopedRole(user.role) && !jobcardId) {
    return bad("Link this issue slip to a Jobcard assigned to you", 400);
  }
  const hasBom = body.bomId !== undefined && body.bomId !== null && body.bomId !== "";
  const bomId = hasBom ? posInt(body.bomId) : null;
  if (hasBom && !bomId) return bad("Invalid BOM", 422);

  const result = await prisma.$transaction(async (tx) => {
    const controls = await getControls(tx);
    const wh = await tx.warehouse.findUnique({ where: { id: warehouseId } });
    if (!wh || !wh.isActive) throw new HttpError("Issuing warehouse not found or inactive", 422);
    const bayWh = await requireWarehouse("WH-BAY", tx);
    if (wh.id === bayWh.id) {
      throw new HttpError("Cannot issue material from the bay warehouse into itself; choose a store warehouse", 422);
    }
    const kind = effectiveKind(wh);
    if (kind === "QC_HOLD" || kind === "REJECTED") {
      throw new HttpError(`${wh.code} holds stock on QC hold or rejected — it cannot be issued; choose a store warehouse`, 422);
    }

    // ── work order ──
    if (!jobcardId && controls.requireWorkOrderRelease) {
      throw new HttpError("Select the work order (jobcard) this material is issued for — material is issued only against released work orders", 422);
    }
    const jc = jobcardId
      ? await tx.jobcard.findUnique({
        where: { id: jobcardId },
        select: {
          id: true, number: true, status: true, assignedOperatorId: true, projectEngineerId: true, releasedAt: true,
          projectId: true, bomId: true, itemId: true, qtyOrdered: true,
        },
      })
      : null;
    if (jobcardId && !jc) throw new HttpError("Jobcard not found", 404);
    if (jc) {
      const denied = await jobcardAccessError(user, jc, tx);
      if (denied) throw denied;
      if (jc.status === "CANCELLED") throw new HttpError("Cannot issue material against a cancelled jobcard", 409);
      assertWorkOrderReleased(jc, controls, "issue material against it");
    }

    // ── project ──
    const project = await resolveWorkProject(tx, { jobcard: jc, requestedProjectId: header.projectId, what: "issue material for it" });
    const projectId = project?.id ?? null;

    // ── BOM ──
    let bomRemark: string | null = null;
    let bomReason: string | null = null;
    if (bomId) {
      const use = await resolveBomUse(tx, {
        bomId,
        itemId: jc?.itemId ?? null,
        itemMismatch: `The selected BOM is for a different item than jobcard ${jc?.number ?? ""}`.trim(),
        jobcard: jc,
        projectId,
        user,
        controls,
        alternateBomReason: header.alternateBomReason,
        notFoundStatus: 422,
        what: "issue material",
      });
      bomRemark = use.remark;
      bomReason = use.reason;
    }

    // ── requirement and over-issue ──
    const requirement = jc ? await issueRequirementFor(tx, jc, bomId) : null;
    const byItem = new Map<number, { qty: number; reason: string | null }>();
    for (const l of ls) {
      const cur = byItem.get(l.itemId) ?? { qty: 0, reason: null };
      cur.qty = r3(cur.qty + l.qty);
      cur.reason = cur.reason ?? l.overIssueReason;
      byItem.set(l.itemId, cur);
    }
    const items = new Map((await tx.item.findMany({
      where: { id: { in: [...byItem.keys()] } },
      select: { id: true, code: true, name: true, type: true, isActive: true },
    })).map((i) => [i.id, i]));
    const factor = toleranceFactor(controls);
    const tol = tolerancePct(controls);
    const required = new Map<number, number | null>();
    const reasons = new Map<number, string | null>();
    const overItems = new Set<number>();
    const overIssues: { item: string; qty: number; total: number; required: number; reason: string }[] = [];
    let jobcardIssued: Map<number, number> | null = null;
    for (const [itemId, agg] of byItem) {
      const item = items.get(itemId);
      if (!item) throw new HttpError(`Item #${itemId} not found`, 422);
      if (item.type === "SERVICE") throw new HttpError(`${item.code} is a service item — there is no stock to issue`, 422);
      if (!requirement || !jc) {
        required.set(itemId, null);
        reasons.set(itemId, agg.reason ?? header.overIssueReason);
        continue;
      }
      const line = requirement.lines.get(itemId);
      const req = line?.requiredQty ?? 0;
      // Off-requirement material: what the work order already drew of it, from its slips.
      if (!line && !jobcardIssued) jobcardIssued = await issuedForJobcard(tx, jc.id);
      const before = line ? line.issuedQty : jobcardIssued?.get(itemId) ?? 0;
      const total = r3(before + agg.qty);
      required.set(itemId, req);
      const reason = agg.reason ?? header.overIssueReason;
      reasons.set(itemId, reason);
      if (total > r3(req * factor) + EPS) {
        if (!reason || reason.length < 3) {
          throw new HttpError(
            line
              ? `Over-issue: ${item.code} — issuing ${fmtQty(agg.qty)} brings ${jc.number} to ${fmtQty(total)} against a requirement of ${fmtQty(req)}`
                + `${tol > 0 ? ` (+${fmtQty(tol)}% tolerance)` : ""} from ${requirement.label} — give an over-issue reason`
              : `${item.code} is not on the requirement of ${jc.number} (${requirement.label}) — give an over-issue reason to issue it`,
            422,
          );
        }
        overItems.add(itemId);
        overIssues.push({ item: item.code, qty: agg.qty, total, required: req, reason });
      }
    }

    // ── available to promise (stock reserved for other documents) ──
    const exclude: ReservationExclude[] = [];
    if (requirement?.mr) exclude.push({ refType: RES_REF.MR, refId: requirement.mr.id });
    if (jc) exclude.push({ refType: RES_REF.JOBCARD, refId: jc.id });
    if (projectId) exclude.push({ refType: RES_REF.PROJECT, refId: projectId });
    for (const [itemId, agg] of byItem) {
      await assertAvailable(tx, { itemId, warehouseId: wh.id, qty: agg.qty, exclude, label: items.get(itemId)?.code });
    }

    // ── create and post ──
    const number = await nextNumber("IS", tx);
    const created = await tx.issueSlip.create({
      data: {
        number,
        date,
        warehouseId,
        bay,
        equipment: header.equipment,
        jobcardId,
        bomId,
        issuedTo: header.issuedTo,
        status: "ISSUED",
        notes: [header.notes, bomRemark].filter(Boolean).join("\n") || null,
        projectId,
        materialRequirementId: requirement?.mr?.id ?? null,
        lines: {
          create: ls.map((l) => ({
            itemId: l.itemId, qty: l.qty, remarks: l.remarks,
            requiredQty: required.get(l.itemId) ?? null,
            overIssueReason: overItems.has(l.itemId) ? reasons.get(l.itemId) ?? null : l.overIssueReason,
          })),
        },
      },
    });
    for (const l of ls) {
      await postMovement(
        { itemId: l.itemId, warehouseId: wh.id, date, refType: "ISSUE_SLIP_OUT", refId: created.id, refNo: number, qtyOut: l.qty, notes: `Issued to ${bay}` },
        tx,
      );
      await postMovement(
        { itemId: l.itemId, warehouseId: bayWh.id, date, refType: "ISSUE_SLIP_IN", refId: created.id, refNo: number, qtyIn: l.qty, notes: `Issued to ${bay}${header.equipment ? " · " + header.equipment : ""}` },
        tx,
      );
    }
    if (requirement?.mr) {
      for (const [itemId, agg] of byItem) await recordIssue(tx, { mrId: requirement.mr.id, itemId, qty: agg.qty });
    }
    await audit(user.email, "CREATE", "IssueSlip", created.id, tx, {
      userId: user.id,
      details: {
        number, warehouse: wh.code, bay,
        jobcard: jc?.number ?? null, project: project?.code ?? null,
        materialRequirement: requirement?.mr?.number ?? null, requirement: requirement?.label ?? null,
        ...(bomRemark ? { alternateBom: bomRemark, alternateBomReason: bomReason } : {}),
        lines: ls.map((l) => ({ itemId: l.itemId, qty: l.qty, requiredQty: required.get(l.itemId) ?? null })),
        ...(overIssues.length ? { overIssues } : {}),
      },
    });
    if (overIssues.length && !isManager(user)) {
      await notifyRoles(["ADMIN", "MANAGER"], {
        type: "APPROVAL",
        title: `Over-issue on ${number}${jc ? ` for ${jc.number}` : ""}`,
        body: overIssues.map((o) => `${o.item}: ${fmtQty(o.total)} issued against ${fmtQty(o.required)} required — ${o.reason}`).join("; ").slice(0, 1000),
        link: `/issue-slips/${created.id}`,
      }, tx);
    }
    return { id: created.id, number, overIssues: overIssues.length };
  }, TX_OPTS);
  return ok(result);
}

/* ───────────────────────── POST /issue-slips/:id/consume ───────────────────────── */

type ConsumedLine = { lineId: number; itemId: number; consumed: number; returned: number };

/**
 * Net quantity per lot allocated to the slip for an item, latest allocation first: ordered by the
 * newest allocating (qtyOut) movement, so an earlier lot that later had a partial return does not
 * count as the latest allocation.
 */
async function slipLotNets(tx: DbClient, slipId: number, itemId: number): Promise<{ lotId: number; qty: number; lastId: number }[]> {
  const slipLots: Prisma.LotMovementWhereInput = { refType: "ISSUE_SLIP", refId: slipId, itemId, lotId: { not: null } };
  const rows = await tx.lotMovement.groupBy({ by: ["lotId"], where: slipLots, _sum: { qtyIn: true, qtyOut: true } });
  const allocations = await tx.lotMovement.groupBy({ by: ["lotId"], where: { AND: [slipLots, { qtyOut: { gt: 0 } }] }, _max: { id: true } });
  const lastAllocation = new Map(allocations.map((a) => [a.lotId, a._max.id ?? 0]));
  return rows
    .filter((r): r is typeof r & { lotId: number } => r.lotId !== null)
    .map((r) => ({ lotId: r.lotId, qty: r3(num(r._sum.qtyOut) - num(r._sum.qtyIn)), lastId: lastAllocation.get(r.lotId) ?? 0 }))
    .filter((r) => r.qty > EPS)
    .sort((a, b) => b.lastId - a.lastId);
}

export async function consumeIssueSlip(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const qtyMap = isRecord(body.qty) ? (body.qty as Record<string, unknown>) : {};
  const result = await prisma.$transaction(async (tx) => {
    const scope = await issueSlipWhereForUser(user, tx);
    const slip = await tx.issueSlip.findFirst({
      where: { AND: [{ id }, scope] },
      include: { lines: { orderBy: { id: "asc" }, include: { item: { select: { code: true, lotTracked: true, serialTracked: true } } } } },
    });
    if (!slip) throw new HttpError("Issue slip not found or not assigned to you", 404);
    if (slip.status !== "ISSUED") throw new HttpError("Only an issued slip can be consumed", 409);
    const claim = await tx.issueSlip.updateMany({ where: { id, status: "ISSUED" }, data: { status: "CONSUMED" } });
    if (claim.count !== 1) throw new HttpError("Issue slip was already consumed", 409);

    const day = businessDay();
    // Round 6: a CONSUMPTION slip's stock already left the store on issue (expensed to 5350); closing
    // it only brings the unused rest back into the store and reverses its expense at the issue cost.
    const consumption = slip.purpose === "CONSUMPTION";
    const bayWh = consumption ? null : await requireWarehouse("WH-BAY", tx);
    const unitCosts = consumption ? await slipUnitCosts(tx, slip.id, [...new Set(slip.lines.map((l) => l.itemId))]) : null;
    let returnValue = 0;
    const done: ConsumedLine[] = [];
    for (const l of slip.lines) {
      const issued = r3(num(l.qty));
      const before = r3(num(l.qtyConsumed));
      const returnedBefore = r3(num(l.qtyReturned));
      const open = Math.max(0, r3(issued - before - returnedBefore));
      const rawQ = qtyMap[String(l.id)];
      const q = rawQ !== undefined && rawQ !== "" && rawQ !== null ? r3(num(rawQ)) : open;
      if (!Number.isFinite(q) || q < 0) throw new HttpError("Consumed quantity cannot be negative", 422);
      if (q > open + 0.001) {
        throw new HttpError(
          before > EPS || returnedBefore > EPS
            ? `Consumed quantity (${q}) of ${l.item.code} cannot exceed what is still open on the line (${open}: issued ${issued}, already consumed ${before}, returned ${returnedBefore})`
            : `Consumed quantity (${q}) cannot exceed issued quantity (${issued})`,
          422,
        );
      }
      if (q > 0 && bayWh) {
        await postMovement(
          { itemId: l.itemId, warehouseId: bayWh.id, date: day, refType: "BAY_CONSUME", refId: slip.id, refNo: slip.number, qtyOut: q, notes: `Consumed at ${slip.bay}` },
          tx,
        );
      }
      // The slip closes here, so whatever was issued but not consumed goes back
      // from the bay to the store it was issued from instead of stranding in WH-BAY.
      const unused = r3(open - q);
      if (unused > EPS) {
        const note = `Unused from ${slip.bay ?? "the department"}: issued ${issued}, consumed ${r3(before + q)}`;
        if (bayWh) {
          await postMovement(
            { itemId: l.itemId, warehouseId: bayWh.id, date: day, refType: "ISSUE_SLIP_RETURN_OUT", refId: slip.id, refNo: slip.number, qtyOut: unused, notes: note },
            tx,
          );
        } else {
          returnValue += unused * (unitCosts?.get(l.itemId) ?? 0);
        }
        await postMovement(
          { itemId: l.itemId, warehouseId: slip.warehouseId, date: day, refType: "ISSUE_SLIP_RETURN", refId: slip.id, refNo: slip.number, qtyIn: unused, notes: note },
          tx,
        );
        if (slip.materialRequirementId) {
          await recordIssue(tx, { mrId: slip.materialRequirementId, itemId: l.itemId, qty: -unused });
        }
      }
      await tx.issueSlipLine.update({
        where: { id: l.id },
        data: { qtyConsumed: r3(before + q), qtyReturned: r3(returnedBefore + Math.max(0, unused)) },
      });
      done.push({ lineId: l.id, itemId: l.itemId, consumed: q, returned: Math.max(0, unused) });
    }

    // Unused lot-tracked material goes back to the slip's lots (latest allocation first) until the
    // lots still allocated no longer exceed what stays consumed.
    const lotReturns: { item: string; lotId: number; qty: number }[] = [];
    const itemIds = [...new Set(slip.lines.map((l) => l.itemId))];
    const dateIso = todayISO(day) >= todayISO(slip.date) ? todayISO(day) : undefined;
    for (const itemId of itemIds) {
      const lines = slip.lines.filter((l) => l.itemId === itemId);
      const stays = r3(lines.reduce((s, l) => s + num(l.qtyConsumed) + (done.find((d) => d.lineId === l.id)?.consumed ?? 0), 0));
      const nets = await slipLotNets(tx, slip.id, itemId);
      let excess = r3(nets.reduce((s, n) => s + n.qty, 0) - stays);
      if (excess <= EPS) continue;
      const item = lines[0].item;
      if (item.serialTracked || !can(user.role, "lots", "write")) {
        throw new HttpError(`Return the unused lots/serials of ${item.code} at /lots/allocate?refType=ISSUE_SLIP&refId=${slip.id} first`, 409);
      }
      for (const n of nets) {
        if (excess <= EPS) break;
        const take = r3(Math.min(n.qty, excess));
        await deallocateLotsTx(tx, {
          refType: "ISSUE_SLIP", refId: slip.id, lotId: n.lotId, qty: take, warehouseId: slip.warehouseId, serialIds: [],
          reason: "Returned unused", ...(dateIso ? { date: dateIso } : {}),
        }, user);
        lotReturns.push({ item: item.code, lotId: n.lotId, qty: take });
        excess = r3(excess - take);
      }
    }

    // Production: issue, consumption and return are transfers within Stock (1300), no journal.
    // Consumption: the unused rest reverses the issue expense (Dr 1300 / Cr 5350) at the issue unit cost.
    const returnJournal = consumption ? await postConsumptionJournal(day, returnNarration(slip.number), -returnValue, tx) : null;
    await audit(user.email, "CONSUME", "IssueSlip", id, tx, {
      userId: user.id,
      details: {
        number: slip.number,
        lines: done.map((d) => ({ lineId: d.lineId, itemId: d.itemId, consumed: d.consumed, returned: d.returned })),
        ...(lotReturns.length ? { lotsReturned: lotReturns } : {}),
        ...(consumption ? { purpose: "CONSUMPTION", returnValue: Math.round(returnValue * 100) / 100, journal: returnJournal?.number ?? null } : {}),
      },
    });
    return {
      id,
      consumed: r3(done.reduce((s, d) => s + d.consumed, 0)),
      returned: r3(done.reduce((s, d) => s + d.returned, 0)),
      lotsReturned: lotReturns.length,
    };
  }, TX_OPTS);
  return ok(result);
}

/** Prisma include for an issue slip with what the gates stored (detail pages / prints). */
export const ISSUE_SLIP_GATE_INCLUDE = {
  project: { select: { id: true, code: true, name: true } },
  materialRequirement: { select: { id: true, number: true, status: true } },
} satisfies Prisma.IssueSlipInclude;
