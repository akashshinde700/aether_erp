/**
 * Round 3 · B8a issueGates — production batch create (createDoc("production") delegates here).
 *
 * Round-2 behaviour kept as it was: item and planned quantity required; scoped roles link a jobcard
 * of theirs (400); a cancelled jobcard takes no batch (409); "Invalid BOM" (422), "BOM not found"
 * (404) and "different item" (422); material lines given explicitly win, else the BOM is exploded
 * to leaf materials; an inactive alternate BOM is recorded in the notes with the round-2 remark.
 *
 * Round-3 gates:
 * - Company.requireWorkOrderRelease: the jobcard must be released (409; IN_PROGRESS grandfathered);
 * - projectId comes from the jobcard (else an explicit projectId), through assertProjectExecutable;
 * - BOM use (issueGates.resolveBomUse): an inactive alternate needs ADMIN / MANAGER or an
 *   `alternateBomReason` (422); a never-approved BOM is refused under requireBomApproval (409); a
 *   project BOM of another project is refused (422);
 * - over-production: per jobcard, its non-cancelled, non-rework batches of the jobcard's item
 *   (planned quantity while open, good + rejected once completed) may not exceed qtyOrdered ×
 *   (1 + Company.productionTolerancePct / 100) unless an ADMIN / MANAGER gives an `overrideReason`
 *   (recorded in the notes and the audit). Rework batches (POST /production/:id/rework) never
 *   count; a batch of another item on the jobcard (a sub-assembly) is outside the cap.
 */
import { z } from "zod";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, ok, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { explodeBom } from "@/lib/bom";
import { getControls } from "@/lib/controls";
import { fmtQty } from "@/lib/format";
import { isJobcardScopedRole, jobcardAccessError } from "@/lib/scoping";
import type { DbClient } from "@/lib/db";
import { linesOf } from "./helpers";
import {
  EPS, assertWorkOrderReleased, num, optId, optText, parseOr422, r3, resolveBomUse, resolveWorkProject, tolerancePct, toleranceFactor,
} from "./issueGates";

const headerSchema = z.object({
  machineName: optText(120),
  notes: optText(2000),
  alternateBomReason: optText(500),
  overrideReason: optText(500),
  projectId: optId("Project"),
});

const LABELS: Record<string, string> = {
  machineName: "Machine", notes: "Notes", alternateBomReason: "Alternate BOM reason", overrideReason: "Over-production reason", projectId: "",
};

export type ProductionCap = {
  jobcardId: number;
  number: string;
  qtyOrdered: number;
  /**
   * Already committed on the work order's non-cancelled, non-rework batches of its own item:
   * qtyPlanned of open batches, what was actually made (good + rejected) on completed ones.
   */
  planned: number;
  /** qtyOrdered × (1 + tolerance). */
  cap: number;
  tolerancePct: number;
  /** cap − planned (may be negative when already over). */
  headroom: number;
};

/**
 * Over-production figures of a jobcard (for the create gate and the production/new hint).
 * - Only batches of the jobcard's own item count (qtyOrdered is in that item's units); a batch of
 *   another item on the same work order (a sub-assembly) is outside the cap. A jobcard without an
 *   item counts every batch.
 * - A completed batch counts what it actually made (good + rejected), not its plan: a short batch
 *   does not use up the cap with pieces that were never made, and an over-run counts in full.
 * - Rework batches (reworkOfBatchId set) and cancelled batches never count.
 */
export async function productionCapFor(
  db: DbClient,
  jobcard: { id: number; number: string; qtyOrdered: unknown; itemId?: number | null },
  controls?: { productionTolerancePct: number },
): Promise<ProductionCap> {
  const c = controls ?? (await getControls(db));
  const rows = await db.productionBatch.findMany({
    where: {
      jobcardId: jobcard.id, status: { not: "CANCELLED" }, reworkOfBatchId: null,
      ...(jobcard.itemId ? { itemId: jobcard.itemId } : {}),
    },
    select: { status: true, qtyPlanned: true, qtyProduced: true, qtyRejected: true },
  });
  const qtyOrdered = r3(num(jobcard.qtyOrdered));
  const planned = r3(rows.reduce(
    (s, b) => s + (b.status === "COMPLETED" ? num(b.qtyProduced) + num(b.qtyRejected) : num(b.qtyPlanned)),
    0,
  ));
  const cap = r3(qtyOrdered * toleranceFactor(c));
  return { jobcardId: jobcard.id, number: jobcard.number, qtyOrdered, planned, cap, tolerancePct: tolerancePct(c), headroom: r3(cap - planned) };
}

export async function createProductionBatch(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const itemId = posInt(body.itemId);
  if (!itemId) return bad("Select the item to produce");
  const qtyPlanned = r3(num(body.qtyPlanned));
  if (qtyPlanned <= 0) return bad("Planned quantity must be greater than 0");
  const date = dateOf(body.date);
  const ls = linesOf(body)
    .map((l) => ({ itemId: posInt(l.itemId), qtyPlanned: r3(num(l.qty)), qtyConsumed: 0 }))
    .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qtyPlanned > 0);
  let materials: { itemId: number; qtyPlanned: number; qtyConsumed: number; bomItemId?: number; bomPath?: string }[] = ls;
  const jobcardId = posInt(body.jobcardId);
  if (isJobcardScopedRole(user.role) && !jobcardId) {
    return bad("Link this production batch to a jobcard assigned to you", 400);
  }
  const hasBom = body.bomId !== undefined && body.bomId !== null && body.bomId !== "";
  const bomId = hasBom ? posInt(body.bomId) : null;
  if (hasBom && !bomId) return bad("Invalid BOM", 422);
  const header = parseOr422(headerSchema, body, LABELS);

  const doc = await prisma.$transaction(async (tx) => {
    const controls = await getControls(tx);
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
      if (jc.status === "CANCELLED") throw new HttpError("Cannot plan production against a cancelled jobcard", 409);
      assertWorkOrderReleased(jc, controls, "plan production for it");
    }
    const project = await resolveWorkProject(tx, { jobcard: jc, requestedProjectId: header.projectId, what: "plan production for it" });
    const projectId = project?.id ?? null;

    let bomRemark: string | null = null;
    let bomReason: string | null = null;
    if (bomId) {
      const use = await resolveBomUse(tx, {
        bomId,
        itemId,
        itemMismatch: "The selected BOM is for a different item",
        jobcard: jc,
        projectId,
        user,
        controls,
        alternateBomReason: header.alternateBomReason,
        notFoundStatus: 404,
        what: "plan production",
      });
      bomRemark = use.remark;
      bomReason = use.reason;
      // No explicit override: recursively explode every subassembly to leaf
      // materials and retain each source path for actual-consumption audit.
      if (materials.length === 0) {
        const explosion = await explodeBom(use.bom.id, qtyPlanned, tx);
        materials = explosion.leaves.map((leaf) => ({
          itemId: leaf.itemId,
          qtyPlanned: leaf.qtyPlanned,
          qtyConsumed: 0,
          bomItemId: leaf.bomItemId,
          bomPath: leaf.bomPath,
        }));
      }
    }
    const finishedWarehouseId = posInt(body.finishedWarehouseId);
    if (finishedWarehouseId) {
      const warehouse = await tx.warehouse.findFirst({ where: { id: finishedWarehouseId, isActive: true }, select: { id: true } });
      if (!warehouse) throw new HttpError("Select an active finished-goods warehouse", 422);
    }

    // Over-production cap (rework batches excluded; they come from POST /production/:id/rework).
    // It applies to the work order's own item only: a sub-assembly batch on the same jobcard is
    // measured in another item's units.
    let overRemark: string | null = null;
    let over: (ProductionCap & { after: number }) | null = null;
    if (jc && (!jc.itemId || jc.itemId === itemId)) {
      const cap = await productionCapFor(tx, jc, controls);
      const after = r3(cap.planned + qtyPlanned);
      if (after > cap.cap + EPS) {
        const what = `${jc.number} is for ${fmtQty(cap.qtyOrdered)}; with this batch ${fmtQty(after)} would be planned, above the cap of ${fmtQty(cap.cap)}`
          + ` (${fmtQty(cap.tolerancePct)}% tolerance; ${fmtQty(cap.planned)} already planned or made)`;
        if (!isManager(user)) throw new HttpError(`Over-production: ${what} — ask an Admin or Manager to approve it with a reason`, 422);
        if (!header.overrideReason || header.overrideReason.length < 3) {
          throw new HttpError(`Over-production: ${what} — give an over-production reason to override the cap`, 422);
        }
        over = { ...cap, after };
        overRemark = `Over-production approved by ${user.name || user.email}: ${fmtQty(after)} planned against ${fmtQty(cap.qtyOrdered)} ordered (cap ${fmtQty(cap.cap)}). Reason: ${header.overrideReason}`;
      }
    }

    const number = await nextNumber("PB", tx);
    const created = await tx.productionBatch.create({
      data: {
        number,
        date,
        jobcardId,
        itemId,
        bomId,
        finishedWarehouseId,
        projectId,
        status: "PLANNED",
        qtyPlanned,
        machineName: header.machineName,
        notes: [header.notes, bomRemark, overRemark].filter(Boolean).join("\n") || null,
        materials: { create: materials },
      },
    });
    await audit(user.email, "CREATE", "ProductionBatch", created.id, tx, {
      userId: user.id,
      details: {
        number, itemId, qtyPlanned, jobcard: jc?.number ?? null, project: project?.code ?? null, bomId,
        ...(bomRemark ? { alternateBom: bomRemark, alternateBomReason: bomReason } : {}),
        ...(over ? { overProduction: { ordered: over.qtyOrdered, planned: over.after, cap: over.cap, reason: header.overrideReason } } : {}),
      },
    });
    return created;
  });
  return ok({ id: doc.id });
}
