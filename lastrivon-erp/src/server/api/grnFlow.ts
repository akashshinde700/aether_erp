/**
 * Round 3 · B2 inwardQc: goods receipts (GRN) with the inward QC gate.
 *
 * - createGrn         POST /grn (createDoc "grn"): supplier document + duplicate guard, receipt
 *                     tolerance, bought-out FG on PO lines, line store / batch / mfg / expiry,
 *                     project, and the INCOMING gate QC per qcRequired line (Company.enforceQcGate).
 * - acceptGrn         POST /grn/:id/accept: lazy gate QCs (committed, 409 QC_PENDING), the QC
 *                     decides the default / maximum accepted quantity, tolerance on both PO paths,
 *                     receipt store by line / item type, dispositions posted in the same transaction.
 * - rejectGrn         POST /grn/:id/reject (clears the supplier-document key).
 * - cancelGrn         POST /grn/:id/cancel: reversal-only cancel of an accepted GRN (manager).
 * - recordQualityResult  POST /quality/:id/result (built-in): legacy checks unchanged (plus lot
 *                     release on PASS); gate checks need QC_SIGNOFF and post their disposition.
 * - templateGateDecisionOrNull  qcGateExt: gate checks with a template (round-2 evaluation first).
 * - registers         GET /grn/pending-qc, GET /grn/rejections, GET /grn/:id/qc-status.
 *
 * With every flag off (the default) GRN create / accept / reject behave exactly as in round 2.
 */
import type { NcrDisposition, QcResult } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, errorResponse, num, ok, optionalStr, posInt, isRecord } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { companyStateCode } from "@/lib/tax";
import { postMovement } from "@/lib/stock";
import { ACC, autoJournalGrn, postJournal } from "@/lib/journal";
import { businessDay, fmtDate, todayISO } from "@/lib/format";
import { getControls, assertBooksOpen } from "@/lib/controls";
import { assertProjectExecutable } from "@/lib/projectGate";
import { poLineNetRate } from "@/lib/purchaseOrder";
import { effectiveKind, WAREHOUSE_KIND_LABELS } from "@/lib/warehouseKind";
import { parseBody, qcVerdictSchema } from "@/lib/validation";
import {
  assertCanSignOff,
  assertGrnLineDecided,
  createGateCheck,
  ensureGrnGateChecks,
  finalizeGateDecisionTx,
  gatedGrnLinesDecidedBy,
  grnQcStatus,
  grnQcStatuses,
  isGateCheck,
  isNcrDisposition,
  postQcDisposition,
  qcRejectReason,
  recordGateDecisionTx,
  startInspection,
  type GrnLineQc,
} from "@/lib/qcGate";
import { qualityAccessError } from "./qualitySource";
import { releaseLotsForQualityCheck } from "./lots";
import { evaluateInspection } from "./qualityTemplates";
import { applyVendorGrnLineAcceptance } from "./vendorFlow";
import { dispatchWarehouseForItemType, distributeAcrossLines, itemGstMap, linesOf, r2, r3, requireWarehouse } from "./helpers";

const EPS = 0.001;
/** Kinds that can never receive goods directly (shop floor, QC hold, rejection store). */
const NON_RECEIVING_KINDS = new Set(["WIP", "QC_HOLD", "REJECTED"]);
/** Item types a GRN may receive without a PO; FINISHED goods (bought-out / traded) need a PO line. */
const RECEIPT_TYPES = ["RAW_MATERIAL", "CONSUMABLE", "SEMI_FINISHED"];

/**
 * PO statuses goods can be received / accepted against. A RECEIVED PO with a receipt tolerance still
 * takes the over-receipt it allows (the per-line tolerance cap decides how much): otherwise a GRN
 * created within tolerance could never be accepted once an earlier receipt filled the ordered qty.
 */
export function poAcceptsReceipts(status: string, tolerancePct: number): boolean {
  return status === "APPROVED" || status === "PARTIALLY_RECEIVED" || (status === "RECEIVED" && tolerancePct > 0);
}

/* ═════════════════════════ input helpers ═════════════════════════ */

const optText = (max: number, label: string) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null ? null : String(v).trim() || null))
  .refine((v) => v === null || v.length <= max, `${label} must be at most ${max} characters`);
const optId = (label: string) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, `${label} is not valid`);
const optDay = (label: string) => z.union([z.string(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v.trim() === "" ? null : v.trim()))
  .refine((v) => v === null || (/^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v.slice(0, 10)))), `${label} must be a date (YYYY-MM-DD)`)
  .transform((v) => (v === null ? null : new Date(`${v.slice(0, 10)}T00:00:00.000Z`)));

const grnHeaderSchema = z.object({
  supplierDocNo: optText(60, "Supplier invoice / DC number"),
  supplierDocDate: optDay("Supplier document date"),
  projectId: optId("Project"),
});
const grnLineExtraSchema = z.object({
  warehouseId: optId("Warehouse"),
  batchNo: optText(60, "Batch / heat number"),
  mfgDate: optDay("Mfg date"),
  expiryDate: optDay("Expiry date"),
  notes: optText(500, "Line notes"),
});
const cancelSchema = z.object({ reason: optText(500, "Reason") });
const rejectSchema = z.object({ reason: optText(500, "Reason") });

/** Key of the supplier-document duplicate guard: "partyId|UPPER(docNo)". */
export function supplierDocKey(partyId: number, docNo: string): string {
  return `${partyId}|${docNo.trim().toUpperCase()}`;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002";
}

function recordField(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = body[key];
  return isRecord(v) ? v : {};
}

const dayLabel = (d: Date) => fmtDate(d);

/* ═════════════════════════ POST /grn ═════════════════════════ */

export async function createGrn(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const partyId = posInt(body.partyId);
  const date = dateOf(body.date);
  if (!partyId) return bad("Select a supplier");
  const header = parseBody(grnHeaderSchema, body);
  const requested = linesOf(body)
    .map((l) => ({
      raw: l,
      itemId: posInt(l.itemId),
      poLineId: posInt(l.poLineId),
      qty: r3(num(l.qty)),
      rate: l.rate !== undefined && l.rate !== "" && l.rate !== null ? r2(num(l.rate)) : null,
    }))
    .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty > 0)
    .map((l, index) => ({ ...l, index, extra: parseBody(grnLineExtraSchema, l.raw) }));
  if (!requested.length) return bad("Add at least one valid line");
  if (requested.some((l) => l.rate !== null && l.rate < 0)) return bad("Line rates cannot be negative", 422);
  const poId = posInt(body.poId);
  if (!poId && requested.some((line) => line.poLineId)) return bad("poLineId requires a purchase order", 422);
  const today = businessDay();
  if (header.supplierDocDate && header.supplierDocDate.getTime() > date.getTime()) {
    return bad(`The supplier document date (${dayLabel(header.supplierDocDate)}) cannot be after the receipt date (${dayLabel(date)})`, 422);
  }
  for (const line of requested) {
    const { mfgDate, expiryDate } = line.extra;
    const tag = `Line ${line.index + 1}`;
    if (mfgDate && mfgDate.getTime() > Math.min(date.getTime(), today.getTime())) {
      return bad(`${tag}: the mfg date (${dayLabel(mfgDate)}) cannot be after the receipt date or in the future`, 422);
    }
    if (mfgDate && expiryDate && expiryDate.getTime() <= mfgDate.getTime()) return bad(`${tag}: the expiry date must be after the mfg date`, 422);
    if (expiryDate && expiryDate.getTime() <= date.getTime()) return bad(`${tag}: the batch had already expired on the receipt date (${dayLabel(expiryDate)})`, 422);
  }
  const docKey = header.supplierDocNo ? supplierDocKey(partyId, header.supplierDocNo) : null;

  try {
    const doc = await prisma.$transaction(async (tx) => {
      const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, type: true } });
      if (!party || party.type === "CUSTOMER") throw new HttpError("Select a supplier", 400);
      const items = await tx.item.findMany({ where: { id: { in: requested.map((line) => line.itemId) } } });
      if (items.length !== new Set(requested.map((line) => line.itemId)).size) throw new HttpError("One or more receipt items do not exist", 404);
      for (const item of items) {
        if (item.isActive && item.type === "FINISHED" && !poId) {
          throw new HttpError(`Item ${item.code} is a finished good — receive bought-out finished goods against a purchase order`, 422);
        }
        if (!item.isActive || !(RECEIPT_TYPES.includes(item.type) || (item.type === "FINISHED" && poId))) {
          throw new HttpError(`Item ${item.code} is not an active receipt-eligible material`, 422);
        }
      }
      if (docKey) {
        const clash = await tx.gRN.findUnique({ where: { activeSupplierDocKey: docKey }, select: { number: true } });
        if (clash) throw new HttpError(`Supplier document ${header.supplierDocNo} is already on GRN ${clash.number}`, 409);
      }
      // Line stores: active, and never the shop floor, QC hold or rejection store.
      const whIds = [...new Set(requested.map((l) => l.extra.warehouseId).filter((x): x is number => Boolean(x)))];
      const stores = whIds.length ? await tx.warehouse.findMany({ where: { id: { in: whIds } }, select: { id: true, code: true, kind: true, isActive: true } }) : [];
      for (const line of requested) {
        const whId = line.extra.warehouseId;
        if (!whId) continue;
        const wh = stores.find((w) => w.id === whId);
        if (!wh || !wh.isActive) throw new HttpError(`Line ${line.index + 1}: the receiving warehouse is missing or inactive`, 422);
        const kind = effectiveKind(wh);
        if (NON_RECEIVING_KINDS.has(kind)) {
          throw new HttpError(`Line ${line.index + 1}: goods cannot be received into ${wh.code} (${WAREHOUSE_KIND_LABELS[kind]}) — pick a store`, 422);
        }
      }

      type PlannedLine = { itemId: number; poLineId: number | null; qty: number; rate: number | null; index: number };
      let ls: PlannedLine[] = requested.map((line) => ({ itemId: line.itemId, poLineId: null, qty: line.qty, rate: line.rate, index: line.index }));
      let poProjectId: number | null = null;
      if (poId) {
        const po = await tx.purchaseOrder.findUnique({ where: { id: poId }, include: { lines: true } });
        if (!po) throw new HttpError("Purchase order not found", 404);
        if (po.partyId !== partyId) throw new HttpError(`Purchase order ${po.number} belongs to another supplier`, 400);
        const tolerance = Math.max(0, Number(po.receiptTolerancePct ?? 0));
        if (!poAcceptsReceipts(po.status, tolerance)) {
          throw new HttpError(`Cannot receive goods against a ${po.status} purchase order; approval is required`, 409);
        }
        poProjectId = po.projectId ?? null;
        const capOf = (qty: number) => r3(qty * (1 + tolerance / 100));
        const priorGrns = await tx.gRN.findMany({ where: { poId, status: { in: ["PENDING", "ACCEPTED"] } }, include: { lines: true } });
        const reserved = new Map<number, number>();
        for (const grn of priorGrns) for (const line of grn.lines) {
          // Accepted quantity is already represented by POLine.qtyReceived;
          // only pending receipts consume the remaining reservation balance.
          if (grn.status !== "PENDING" || !line.poLineId) continue;
          reserved.set(line.poLineId, r3((reserved.get(line.poLineId) ?? 0) + Number(line.qty)));
        }
        // Legacy pending rows without poLineId still hold quantity. Reserve
        // them across matching lines so a new linked GRN cannot bypass them.
        for (const grn of priorGrns) for (const line of grn.lines) {
          if (grn.status !== "PENDING" || line.poLineId || Number(line.qty) <= 0) continue;
          const matching = po.lines
            .filter((candidate) => candidate.itemId === line.itemId)
            .map((candidate) => ({
              id: candidate.id,
              capacity: Math.max(0, capOf(Number(candidate.qty)) - Number(candidate.qtyReceived) - (reserved.get(candidate.id) ?? 0)),
            }));
          for (const step of distributeAcrossLines(matching, Number(line.qty))) {
            reserved.set(step.id, r3((reserved.get(step.id) ?? 0) + step.delta));
          }
        }
        const requestedByPoLine = new Map<number, number>();
        ls = requested.map((line) => {
          let poLine = line.poLineId ? po.lines.find((candidate) => candidate.id === line.poLineId) : undefined;
          if (line.poLineId && !poLine) throw new HttpError(`PO line ${line.poLineId} does not belong to ${po.number}`, 422);
          if (poLine && poLine.itemId !== line.itemId) throw new HttpError(`GRN item does not match PO line ${poLine.id}`, 422);
          if (!poLine) {
            const candidates = po.lines.filter((candidate) => candidate.itemId === line.itemId);
            if (candidates.length !== 1) {
              throw new HttpError(`Select an explicit poLineId for item ${line.itemId} on ${po.number}; automatic lineage is ambiguous`, 422);
            }
            poLine = candidates[0];
          }
          const alreadyRequested = requestedByPoLine.get(poLine.id) ?? 0;
          requestedByPoLine.set(poLine.id, r3(alreadyRequested + line.qty));
          // Round 6: a line without its own rate is valued at the PO line's net rate (after discounts).
          return { itemId: line.itemId, poLineId: poLine.id, qty: line.qty, rate: line.rate ?? poLineNetRate(poLine), index: line.index };
        });
        for (const poLine of po.lines) {
          const requestedQty = requestedByPoLine.get(poLine.id) ?? 0;
          if (!requestedQty) continue;
          const cap = capOf(Number(poLine.qty));
          const remaining = r3(cap - Number(poLine.qtyReceived) - (reserved.get(poLine.id) ?? 0));
          if (requestedQty > remaining + EPS) {
            throw new HttpError(
              `GRN exceeds PO line ${poLine.id}: ordered ${Number(poLine.qty)}${tolerance > 0 ? ` (+${tolerance}% receipt tolerance = ${cap})` : ""}, ` +
                `received/reserved ${r3(Number(poLine.qtyReceived) + (reserved.get(poLine.id) ?? 0))}, remaining ${remaining}, requested ${requestedQty}`,
              422,
            );
          }
        }
      }
      if (header.projectId && poProjectId && header.projectId !== poProjectId) {
        throw new HttpError("This purchase order is booked to another project — receive it against the PO's project", 422);
      }
      const projectId = header.projectId ?? poProjectId;
      await assertProjectExecutable(projectId, tx, "receive goods against it");

      const number = await nextNumber("GRN", tx);
      const created = await tx.gRN.create({
        data: {
          number,
          date,
          poId,
          partyId,
          status: "PENDING",
          vehicleNo: optionalStr(body.vehicleNo),
          notes: optionalStr(body.notes),
          supplierDocNo: header.supplierDocNo,
          supplierDocDate: header.supplierDocDate,
          activeSupplierDocKey: docKey,
          projectId,
          lines: {
            create: ls.map((l) => {
              const extra = requested[l.index]!.extra;
              return {
                itemId: l.itemId,
                poLineId: l.poLineId,
                qty: l.qty,
                rate: l.rate,
                warehouseId: extra.warehouseId,
                batchNo: extra.batchNo,
                mfgDate: extra.mfgDate,
                expiryDate: extra.expiryDate,
                notes: extra.notes,
              };
            }),
          },
        },
        include: { lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true } } },
      });

      // Inward QC gate: one PENDING INCOMING check per qcRequired line, in the same transaction.
      const qualityChecks: { id: number; number: string; lineId: number }[] = [];
      if ((await getControls(tx)).enforceQcGate) {
        const qcItems = new Set(items.filter((i) => i.qcRequired).map((i) => i.id));
        for (const line of created.lines) {
          if (!qcItems.has(line.itemId)) continue;
          const qc = await createGateCheck(tx, {
            stage: "INCOMING", refType: "GRN", refNo: number, date, grnId: created.id, grnLineId: line.id, inspectedQty: Number(line.qty),
          }, user);
          qualityChecks.push({ ...qc, lineId: line.id });
        }
      }
      await audit(user.email, "CREATE", "GRN", created.id, tx, {
        userId: user.id,
        details: { poId, supplierDocNo: header.supplierDocNo, projectId, lines: created.lines.length, qualityChecks: qualityChecks.map((q) => q.number) },
      });
      return { id: created.id, number, qualityChecks };
    });
    return ok(doc);
  } catch (error) {
    if (docKey && isUniqueViolation(error)) {
      const clash = await prisma.gRN.findUnique({ where: { activeSupplierDocKey: docKey }, select: { number: true } });
      if (clash) return bad(`Supplier document ${header.supplierDocNo} is already on GRN ${clash.number}`, 409);
    }
    throw error;
  }
}

/* ═════════════════════════ POST /grn/:id/accept ═════════════════════════ */

type AcceptLinePlan = { qty: number; rejected: number; reason: string | null; qc: GrnLineQc | null };

export async function acceptGrn(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const acceptedMap = recordField(body, "accepted");
  const rejectionReasonMap = recordField(body, "rejectionReasons");

  // Gate lines without any QC (seeded, legacy and vendor-portal GRNs) get their INCOMING QC first, in a
  // transaction of its own, so the checks survive the 409 that tells the user to inspect them.
  const head = await prisma.gRN.findUnique({ where: { id }, select: { id: true, status: true } });
  if (head && head.status === "PENDING" && (await getControls()).enforceQcGate) {
    const created = await prisma.$transaction((tx) => ensureGrnGateChecks(tx, id, user));
    if (created.length) {
      return Response.json({
        error: `Inward QC is required before acceptance: ${created.map((c) => `${c.number} (${c.itemCode})`).join(", ")} raised — record the result, then accept`,
        code: "QC_PENDING",
        qualityCheckIds: created.map((c) => c.id),
      }, { status: 409 });
    }
  }

  await prisma.$transaction(async (tx) => {
    const g = await tx.gRN.findUnique({
      where: { id },
      include: { lines: { orderBy: { id: "asc" }, include: { vendorWorkOrderLine: true, vendorDeliveryLine: true, item: { select: { id: true, code: true, type: true, qcRequired: true } } } } },
    });
    if (!g) throw new HttpError("GRN not found", 404);
    if (g.status !== "PENDING") throw new HttpError("Only pending GRNs can be accepted", 409);

    const claim = await tx.gRN.updateMany({
      where: { id, status: "PENDING" },
      data: { status: "ACCEPTED" },
    });
    if (claim.count !== 1) throw new HttpError("GRN was already processed", 409);
    await assertBooksOpen(g.date, tx);

    const qcStatus = await grnQcStatus(g.id, tx);
    const gateOn = qcStatus?.gateOn ?? false;
    const qcByLine = new Map((qcStatus?.lines ?? []).map((l) => [l.lineId, l]));

    let tolerance = 0;
    if (g.poId) {
      const poHead = await tx.purchaseOrder.findUnique({ where: { id: g.poId }, select: { status: true, receiptTolerancePct: true } });
      if (!poHead) throw new HttpError("Linked purchase order not found", 404);
      tolerance = Math.max(0, Number(poHead.receiptTolerancePct ?? 0));
      if (!poAcceptsReceipts(poHead.status, tolerance)) {
        throw new HttpError(`Cannot accept GRN against a ${poHead.status} purchase order; approval is required`, 409);
      }
    }
    const capOf = (qty: number) => r3(qty * (1 + tolerance / 100));
    const poLines = g.poId
      ? await tx.purchaseOrderLine.findMany({ where: { poId: g.poId }, orderBy: { id: "asc" } })
      : [];
    const [receiptParty, receiptCompanyState, receiptItemRates] = await Promise.all([
      tx.party.findUnique({ where: { id: g.partyId }, select: { stateCode: true } }),
      companyStateCode(tx),
      itemGstMap(g.lines.map((line) => line.itemId), tx),
    ]);
    const receiptIntraState = (receiptParty?.stateCode ?? receiptCompanyState) === receiptCompanyState;
    const poRemaining = new Map<number, number>(
      poLines.map((pl) => [pl.id, r3(Math.max(0, capOf(Number(pl.qty)) - Number(pl.qtyReceived)))]),
    );
    if (g.poId) {
      // Other pending receipts hold part of the remaining PO quantity. Do
      // not let accepting this GRN consume the same balance twice.
      const otherPending = await tx.gRN.findMany({
        where: { poId: g.poId, status: "PENDING", id: { not: g.id } },
        include: { lines: true },
      });
      for (const pendingGrn of otherPending) {
        for (const pendingLine of pendingGrn.lines) {
          const quantity = Number(pendingLine.qty);
          if (quantity <= 0) continue;
          if (pendingLine.poLineId) {
            poRemaining.set(pendingLine.poLineId, r3((poRemaining.get(pendingLine.poLineId) ?? 0) - quantity));
          } else {
            const matching = poLines
              .filter((pl) => pl.itemId === pendingLine.itemId)
              .map((pl) => ({ id: pl.id, capacity: Math.max(0, poRemaining.get(pl.id) ?? 0) }));
            for (const step of distributeAcrossLines(matching, quantity)) {
              poRemaining.set(step.id, r3((poRemaining.get(step.id) ?? 0) - step.delta));
            }
          }
        }
      }
    }
    const expectedPoReceived = new Map<number, number>(poLines.map((pl) => [pl.id, Number(pl.qtyReceived)]));
    const acceptancePlan = new Map<number, AcceptLinePlan>();
    const poAllocationPlan = new Map<number, { id: number; delta: number }[]>();

    // Validate the complete receipt before posting any stock or journals. New GRNs
    // carry poLineId; the allocation fallback exists only for legacy unlinked rows.
    for (const [position, line] of g.lines.entries()) {
      const lineQty = Number(line.qty);
      const qc = qcByLine.get(line.id) ?? null;
      const gated = Boolean(qc?.gate);
      if (qc && gated) assertGrnLineDecided(qc, position + 1);
      const qcCap = gated && qc ? qc.maxAccepted : null;
      const rawExplicit = acceptedMap[String(line.id)];
      const explicit = rawExplicit !== undefined && rawExplicit !== "" && rawExplicit !== null;
      const qty = r3(explicit
        ? num(rawExplicit)
        : qcCap !== null
          ? qc!.defaultAccepted
          : Number(line.qtyRejected) > 0
            ? Math.max(0, lineQty - Number(line.qtyRejected))
            : Number(line.qtyAccepted) > 0 ? Number(line.qtyAccepted) : lineQty);
      if (qty < 0 || qty > lineQty + EPS) {
        throw new HttpError(`Accepted quantity (${qty}) must be between 0 and received quantity (${lineQty})`, 422);
      }
      if (qcCap !== null && qty > qcCap + EPS) {
        throw new HttpError(`Accepted quantity ${qty} of ${line.item.code} exceeds the ${qc!.decided?.number ?? "QC"} accepted quantity ${qcCap}`, 422);
      }
      const rejected = r3(Math.max(0, lineQty - qty));
      const explicitReason = optionalStr(rejectionReasonMap[String(line.id)]);
      // Rejected by the inspection itself (implicit) vs. refused on top of it at acceptance (explicit).
      const byQc = qcCap !== null ? r3(Math.max(0, lineQty - qcCap)) : 0;
      const extra = r3(Math.max(0, rejected - byQc));
      // Only a rejection typed at acceptance needs a reason (a quantity left from the line's data is implicit).
      if (gateOn && explicit && extra > EPS && !explicitReason) {
        throw new HttpError(`Give a rejection reason for ${line.item.code}: ${extra} rejected at acceptance`, 422);
      }
      const reason = rejected > 0
        ? explicitReason ?? (qcCap !== null ? line.rejectReason ?? (qc?.decided ? qcRejectReason(qc.decided) : null) : null)
        : null;
      acceptancePlan.set(line.id, { qty, rejected, reason, qc: gated ? qc : null });
      if (!g.poId || qty <= 0) continue;
      if (line.poLineId) {
        const poLine = poLines.find((pl) => pl.id === line.poLineId);
        if (!poLine || poLine.itemId !== line.itemId) throw new HttpError("GRN line does not match its linked PO line", 409);
        const remaining = poRemaining.get(poLine.id) ?? 0;
        if (qty > remaining + EPS) throw new HttpError(`Accepted quantity exceeds PO line remaining quantity ${remaining}`, 422);
        poRemaining.set(poLine.id, r3(remaining - qty));
        poAllocationPlan.set(line.id, [{ id: poLine.id, delta: qty }]);
      } else {
        const matching = poLines
          .filter((pl) => pl.itemId === line.itemId)
          .map((pl) => ({ id: pl.id, capacity: poRemaining.get(pl.id) ?? 0 }));
        const steps = distributeAcrossLines(matching, qty);
        const distributed = r3(steps.reduce((sum, step) => sum + step.delta, 0));
        if (Math.abs(distributed - qty) > EPS) {
          throw new HttpError(`GRN line ${line.id} cannot be fully allocated to ${g.poId ? "its purchase order" : "a PO"}: requested ${qty}, distributable ${distributed}`, 422);
        }
        for (const step of steps) poRemaining.set(step.id, r3((poRemaining.get(step.id) ?? 0) - step.delta));
        poAllocationPlan.set(line.id, steps);
      }
    }

    let rmStore: Awaited<ReturnType<typeof requireWarehouse>> | null = null;
    const defaultStore = async () => (rmStore ??= await requireWarehouse("WH-RM", tx));
    let subtotal = 0;
    let totalAccepted = 0;
    const summary: { lineId: number; accepted: number; rejected: number; warehouse: string; qc: string | null }[] = [];
    for (const l of g.lines) {
      const planned = acceptancePlan.get(l.id);
      if (!planned) throw new HttpError(`GRN line ${l.id} has no validated acceptance plan`, 409);
      const { qty, rejected } = planned;
      totalAccepted = r3(totalAccepted + qty);
      const rate = Number(l.rate ?? 0);
      subtotal = r2(subtotal + qty * rate);
      let wh: { id: number; code: string };
      if (l.vendorWorkOrderLineId) {
        if (!l.vendorWorkOrderLine?.warehouseId) throw new HttpError("Vendor work-order line has no fixed return warehouse", 409);
        const vendorWh = await tx.warehouse.findFirst({ where: { id: l.vendorWorkOrderLine.warehouseId, isActive: true } });
        if (!vendorWh) throw new HttpError("Vendor line's return warehouse is inactive", 409);
        wh = vendorWh;
      } else if (l.warehouseId) {
        const chosen = await tx.warehouse.findFirst({ where: { id: l.warehouseId, isActive: true } });
        if (!chosen) throw new HttpError(`The receiving warehouse of ${l.item.code} is missing or inactive`, 409);
        const kind = effectiveKind(chosen);
        if (NON_RECEIVING_KINDS.has(kind)) throw new HttpError(`${l.item.code} cannot be received into ${chosen.code} (${WAREHOUSE_KIND_LABELS[kind]})`, 409);
        wh = chosen;
      } else if (l.item.type === "FINISHED" || l.item.type === "SEMI_FINISHED") {
        // Bought-out finished / semi-finished goods go where dispatch and assembly pick them up.
        wh = await dispatchWarehouseForItemType(l.item.type, tx);
      } else {
        wh = await defaultStore();
      }

      if (qty > 0) {
        await postMovement(
          { itemId: l.itemId, warehouseId: wh.id, date: dateOf(g.date), refType: "GRN", refId: g.id, refNo: g.number, qtyIn: qty },
          tx,
        );
      }
      const sourcePoLine = l.poLineId ? poLines.find((line) => line.id === l.poLineId) : undefined;
      await tx.grnLine.update({
        where: { id: l.id },
        data: {
          qtyAccepted: qty,
          qtyRejected: rejected,
          warehouseId: wh.id,
          gstRate: l.gstRate ?? (sourcePoLine ? Number(sourcePoLine.gstRate) : receiptItemRates.get(l.itemId) ?? 0),
          intraState: l.intraState ?? receiptIntraState,
          ...(rejected > 0 && planned.reason ? { rejectReason: planned.reason.slice(0, 500) } : {}),
        },
      });

      if (qty > 0 && rate > 0) {
        const it = await tx.item.findUnique({ where: { id: l.itemId } });
        if (it && Number(it.purchaseRate ?? 0) !== rate) {
          await tx.item.update({ where: { id: l.itemId }, data: { purchaseRate: rate } });
          await tx.itemRateHistory.create({
            data: { itemId: l.itemId, purchaseRate: rate, saleRate: it.saleRate ?? null, source: "GRN", refNo: g.number, changedById: user.id },
          });
        }
      }

      if (g.poId && qty > 0) {
        for (const step of poAllocationPlan.get(l.id) ?? []) {
          const expected = expectedPoReceived.get(step.id);
          if (expected === undefined) throw new HttpError(`PO line ${step.id} disappeared during GRN acceptance`, 409);
          const claimLine = await tx.purchaseOrderLine.updateMany({
            where: { id: step.id, qtyReceived: expected },
            data: { qtyReceived: { increment: step.delta } },
          });
          if (claimLine.count !== 1) throw new HttpError(`PO line ${step.id} changed concurrently; refresh and retry`, 409);
          expectedPoReceived.set(step.id, r3(expected + step.delta));
        }
      }
      await applyVendorGrnLineAcceptance(
        tx,
        g.id,
        l,
        qty,
        rejected,
        // Legacy: only the typed reason; behind the gate an implicit QC rejection carries the QC remarks.
        gateOn ? planned.reason : optionalStr(rejectionReasonMap[String(l.id)]),
        user.email,
        user.id,
      );
      summary.push({ lineId: l.id, accepted: qty, rejected, warehouse: wh.code, qc: planned.qc?.decided?.number ?? null });
    }

    if (g.lines.length > 0 && totalAccepted <= 0) {
      await tx.gRN.update({ where: { id }, data: { status: "REJECTED", activeSupplierDocKey: null } });
    }
    // Dr Stock (1300) / Cr GRN Clearing (2110) — cleared when the vendor bill posts
    await autoJournalGrn({ number: g.number, date: dateOf(g.date), subtotal }, tx);

    if (g.poId) {
      const po = await tx.purchaseOrder.findUnique({ where: { id: g.poId }, include: { lines: true } });
      if (po) {
        const allDone = po.lines.every((l) => Number(l.qtyReceived) >= Number(l.qty) - EPS);
        const anyRec = po.lines.some((l) => Number(l.qtyReceived) > 0);
        await tx.purchaseOrder.update({
          where: { id: g.poId },
          data: { status: allDone ? "RECEIVED" : anyRec ? "PARTIALLY_RECEIVED" : po.status },
        });
      }
    }
    // The decided gate QCs of the lines post their disposition now (no-op when already posted).
    const dispositions: string[] = [];
    for (const plan of acceptancePlan.values()) {
      const decided = plan.qc?.decided;
      if (!decided || !decided.gate) continue;
      const outcome = await postQcDisposition(tx, decided.id, user);
      dispositions.push(`${decided.number}:${outcome.status}`);
    }
    await audit(user.email, "ACCEPT", "GRN", id, tx, { userId: user.id, details: { lines: summary, subtotal, dispositions } });
  });
  return ok({ id });
}

/* ═════════════════════════ POST /grn/:id/reject ═════════════════════════ */

export async function rejectGrn(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const linked = await prisma.gRN.findUnique({ where: { id }, select: { vendorWorkOrderId: true } });
  if (linked?.vendorWorkOrderId) {
    return bad("Use GRN Accept with accepted quantity 0 for vendor lines so every rejected part gets a traceable disposition", 409);
  }
  const { reason } = parseBody(rejectSchema, body);
  const result = await prisma.$transaction(async (tx) => {
    const claim = await tx.gRN.updateMany({ where: { id, status: "PENDING" }, data: { status: "REJECTED", activeSupplierDocKey: null } });
    if (claim.count !== 1) return claim.count;
    if (reason) await tx.grnLine.updateMany({ where: { grnId: id, rejectReason: null }, data: { rejectReason: reason } });
    await audit(user.email, "REJECT", "GRN", id, tx, { userId: user.id, details: reason ? { reason } : undefined });
    return 1;
  });
  if (result !== 1) {
    const exists = await prisma.gRN.findUnique({ where: { id }, select: { status: true } });
    if (!exists) return bad("GRN not found", 404);
    return bad(`Cannot reject a ${exists.status} GRN`, 409);
  }
  return ok({ id });
}

/* ═════════════════════════ POST /grn/:id/cancel ═════════════════════════ */

/**
 * Cancel an ACCEPTED GRN by reversal (Admin / Manager, with a reason): GRN_CANCEL stock out of each
 * receiving store (409 when that stock was already used), Dr GRN Clearing 2110 / Cr Stock 1300 for
 * the receipt journal, PO received quantities and status rolled back, the supplier-document key
 * cleared. Refused while any non-cancelled vendor bill (draft included), purchase return or lot
 * refers to the GRN, for vendor work-order receipts and for short-closed POs.
 */
export async function cancelGrn(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!isManager(user)) return bad("Only Admin or Manager can cancel an accepted GRN", 403);
  const { reason } = parseBody(cancelSchema, body);
  if (!reason || reason.length < 3) return bad("Give a reason (at least 3 characters) to cancel the GRN", 422);
  const day = businessDay();
  const out = await prisma.$transaction(async (tx) => {
    const g = await tx.gRN.findUnique({
      where: { id },
      include: {
        po: { select: { id: true, number: true, status: true } },
        lines: { orderBy: { id: "asc" }, include: { item: { select: { code: true } } } },
      },
    });
    if (!g) throw new HttpError("GRN not found", 404);
    if (g.status === "PENDING") throw new HttpError(`${g.number} is still pending — reject it instead of cancelling`, 409);
    if (g.status !== "ACCEPTED") throw new HttpError(`Only an accepted GRN can be cancelled — ${g.number} is ${g.status.toLowerCase()}`, 409);
    if (g.vendorWorkOrderId) {
      throw new HttpError(`${g.number} is a vendor work-order receipt — correct it through the work order's rejection / return flow`, 409);
    }
    await assertBooksOpen(day, tx);
    const bill = await tx.vendorBill.findFirst({
      where: { status: { not: "CANCELLED" }, OR: [{ grnId: id }, { lines: { some: { grnLine: { grnId: id } } } }] },
      select: { number: true, status: true },
    });
    if (bill) throw new HttpError(`${g.number} is on vendor bill ${bill.number} (${bill.status.toLowerCase()}) — cancel the bill first`, 409);
    const ret = await tx.purchaseReturn.findFirst({ where: { grnId: id, status: { not: "CANCELLED" } }, select: { number: true } });
    if (ret) throw new HttpError(`${g.number} has purchase return ${ret.number} — cancel the return first`, 409);
    // Lots (and their serials) of the receipt: linked by line, or by source document.
    const lot = await tx.inventoryLot.findFirst({
      where: { OR: [{ grnLine: { grnId: id } }, { sourceType: "GRN", sourceId: id }] },
      select: { lotNo: true },
    });
    if (lot) throw new HttpError(`Lots were recorded against ${g.number} (lot ${lot.lotNo}) — void its lots first`, 409);
    if (g.po && (g.po.status === "SHORT_CLOSED" || g.po.status === "CANCELLED")) {
      throw new HttpError(`Purchase order ${g.po.number} is ${g.po.status === "SHORT_CLOSED" ? "short-closed" : "cancelled"} — the receipt can no longer be reversed against it`, 409);
    }

    const claim = await tx.gRN.updateMany({
      where: { id, status: "ACCEPTED" },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason, cancelledById: user.id, activeSupplierDocKey: null },
    });
    if (claim.count !== 1) throw new HttpError(`${g.number} changed while cancelling — reload it`, 409);

    // 1. Stock out of the store each line was received into.
    const reversed: { lineId: number; item: string; qty: number; warehouseId: number }[] = [];
    for (const l of g.lines) {
      const qty = r3(Number(l.qtyAccepted));
      if (qty <= 0) continue;
      let warehouseId = l.warehouseId;
      if (!warehouseId) {
        const row = await tx.stockLedger.findFirst({ where: { refType: "GRN", refId: g.id, itemId: l.itemId, qtyIn: { gt: 0 } }, select: { warehouseId: true } });
        warehouseId = row?.warehouseId ?? null;
      }
      if (!warehouseId) throw new HttpError(`The receiving store of ${l.item.code} on ${g.number} is unknown`, 409);
      try {
        await postMovement({
          itemId: l.itemId, warehouseId, date: day, refType: "GRN_CANCEL", refId: g.id, refNo: g.number, qtyOut: qty,
          notes: `GRN ${g.number} cancelled: ${reason}`.slice(0, 500),
        }, tx);
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) {
          throw new HttpError(`${g.number} cannot be cancelled: ${error.message} — the received stock was already used`, 409);
        }
        throw error;
      }
      reversed.push({ lineId: l.id, item: l.item.code, qty, warehouseId });
    }

    // 2. The receipt journal, reversed (exactly, when the original entry is found).
    const original = await tx.journalEntry.findFirst({
      where: { status: "POSTED", narration: { startsWith: `Goods receipt ${g.number} accepted` } },
      orderBy: { id: "asc" },
      include: { lines: { include: { account: { select: { code: true } } } }, reversedBy: { select: { id: true, number: true } } },
    });
    let journalNo: string | null = null;
    if (original && original.reversedBy) {
      journalNo = original.reversedBy.number;
    } else {
      const lines = original
        ? original.lines.map((l) => ({ accountCode: l.account.code, debit: Number(l.credit), credit: Number(l.debit) }))
        : (() => {
          const value = r2(g.lines.reduce((s, l) => s + Number(l.qtyAccepted) * Number(l.rate ?? 0), 0));
          return value > 0 ? [{ accountCode: ACC.GrnClearing, debit: value }, { accountCode: ACC.Stock, credit: value }] : [];
        })();
      if (lines.some((l) => (l.debit ?? 0) > 0 || (l.credit ?? 0) > 0)) {
        const entry = await postJournal(day, `Goods receipt ${g.number} cancelled (reversal)`, lines, tx);
        journalNo = entry.number;
        if (original) {
          await tx.journalEntry.update({ where: { id: entry.id }, data: { reversalOfId: original.id, reverseReason: `GRN ${g.number} cancelled: ${reason}`.slice(0, 500) } });
        }
      }
    }

    // 3. PO received quantities and status.
    if (g.poId) {
      const poLines = await tx.purchaseOrderLine.findMany({ where: { poId: g.poId }, orderBy: { id: "desc" } });
      const received = new Map(poLines.map((pl) => [pl.id, Number(pl.qtyReceived)]));
      for (const l of g.lines) {
        const qty = r3(Number(l.qtyAccepted));
        if (qty <= 0) continue;
        const steps = l.poLineId
          ? [{ id: l.poLineId, delta: Math.min(qty, received.get(l.poLineId) ?? 0) }]
          : distributeAcrossLines(poLines.filter((pl) => pl.itemId === l.itemId).map((pl) => ({ id: pl.id, capacity: received.get(pl.id) ?? 0 })), qty);
        for (const step of steps) {
          if (step.delta <= 0) continue;
          const expected = received.get(step.id) ?? 0;
          const done = await tx.purchaseOrderLine.updateMany({ where: { id: step.id, qtyReceived: expected }, data: { qtyReceived: r3(expected - step.delta) } });
          if (done.count !== 1) throw new HttpError(`PO line ${step.id} changed concurrently; refresh and retry`, 409);
          received.set(step.id, r3(expected - step.delta));
        }
      }
      const po = await tx.purchaseOrder.findUnique({ where: { id: g.poId }, include: { lines: true } });
      if (po && (po.status === "RECEIVED" || po.status === "PARTIALLY_RECEIVED")) {
        const allDone = po.lines.every((l) => Number(l.qtyReceived) >= Number(l.qty) - EPS);
        const anyRec = po.lines.some((l) => Number(l.qtyReceived) > EPS);
        await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: allDone ? "RECEIVED" : anyRec ? "PARTIALLY_RECEIVED" : "APPROVED" } });
      }
    }
    await audit(user.email, "CANCEL", "GRN", id, tx, { userId: user.id, details: { reason, reversed, journal: journalNo, date: todayISO() } });
    return { id, number: g.number, journal: journalNo, reversed };
  });
  return ok(out);
}

/* ═════════════════════════ quality results ═════════════════════════ */

const qtyIn = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || (typeof v === "string" && v.trim() === "") ? null : Number(v)))
  .refine((v) => v === null || Number.isFinite(v), "must be a number");
const gateResultSchema = z.object({
  acceptedQty: qtyIn,
  rejectedQty: qtyIn,
  remarks: z.union([z.string(), z.null()]).optional().transform((v) => (v === undefined ? undefined : v === null ? null : v.trim().slice(0, 2000) || null)),
  rejectDisposition: z.union([z.string(), z.null()]).optional()
    .refine((v) => v === undefined || v === null || v === "" || isNcrDisposition(v), "rejectDisposition must be REWORK, SCRAP, USE_AS_IS or RETURN_TO_VENDOR")
    .transform((v) => (v === undefined || v === null || v === "" ? null : (v as NcrDisposition))),
});

/**
 * POST /quality/:id/result (built-in handler; template checks are taken earlier by qcGateExt /
 * qualityTemplatesExt). Legacy checks keep the round-1 rules, and a PASS now also releases the
 * quarantined lots of their source. Gate checks need QC_SIGNOFF, take accepted / rejected
 * quantities (sum = inspected) and a reject disposition, and post their disposition in the same
 * transaction.
 */
export async function recordQualityResult(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const verdictParsed = qcVerdictSchema.safeParse(body.result);
  if (!verdictParsed.success) {
    return bad("Explicit result ('PASS' or 'FAIL') is required", 400);
  }
  const verdict: QcResult = verdictParsed.data;

  const existing = await prisma.qualityCheck.findUnique({ where: { id } });
  if (!existing) return bad("Quality check not found", 404);
  const accessDenied = await qualityAccessError(user, existing);
  if (accessDenied) return accessDenied;
  const gate = isGateCheck(existing);
  const gateInput = gate ? parseBody(gateResultSchema, body) : null;
  // A legacy check that decides a gated line of a pending GRN is that line's inward QC decision
  // (qcStatusForGrnLine counts it), so it signs off like a gate QC; its recording stays legacy.
  if (gate || (await gatedGrnLinesDecidedBy(id)).length) await assertCanSignOff(existing, user);

  const extra = await prisma.$transaction(async (tx) => {
    const qc = await tx.qualityCheck.findUnique({ where: { id }, include: { lines: { select: { id: true } } } });
    const lineResults = recordField(body, "lineResults");
    if (!qc) throw new HttpError("Quality check not found", 404);
    const denied = await qualityAccessError(user, qc, tx);
    if (denied) throw denied;
    if (qc.result !== "PENDING") throw new HttpError(`Quality check is already recorded as ${qc.result}`, 409);
    const preparedLines: { id: number; result: QcResult; actual?: string | null }[] = [];
    if (qc.lines.length) {
      if (body.lineResult !== undefined || !Object.keys(lineResults).length) {
        throw new HttpError("Submit lineResults keyed by every QC line ID; bulk line verdicts are not allowed", 422);
      }
      const requestedIds = new Set(Object.keys(lineResults));
      if (requestedIds.size !== qc.lines.length || qc.lines.some((line) => !requestedIds.has(String(line.id)))) {
        throw new HttpError("lineResults must contain exactly one result for every QC line", 422);
      }
      for (const line of qc.lines) {
        const raw = lineResults[String(line.id)];
        const rawResult = isRecord(raw) ? raw.result : raw;
        const parsed = qcVerdictSchema.safeParse(rawResult);
        if (!parsed.success) throw new HttpError(`A PASS or FAIL result is required for QC line ${line.id}`, 422);
        preparedLines.push({
          id: line.id,
          result: parsed.data,
          ...(isRecord(raw) && raw.actual !== undefined ? { actual: optionalStr(raw.actual) } : {}),
        });
      }
      const derived = preparedLines.some((line) => line.result === "FAIL") ? "FAIL" : "PASS";
      if (derived !== verdict) throw new HttpError(`Header result ${verdict} does not match the line results (${derived})`, 422);
    }

    if (gate && gateInput) {
      const decided = await recordGateDecisionTx(tx, id, {
        result: verdict as "PASS" | "FAIL",
        acceptedQty: gateInput.acceptedQty,
        rejectedQty: gateInput.rejectedQty,
        remarks: gateInput.remarks,
        rejectDisposition: gateInput.rejectDisposition,
      }, user);
      for (const line of preparedLines) {
        await tx.qualityCheckLine.update({
          where: { id: line.id },
          data: { result: line.result, ...(line.actual !== undefined ? { actual: line.actual } : {}) },
        });
      }
      await audit(user.email, "RESULT", "QualityCheck", id, tx, {
        userId: user.id,
        details: { result: verdict, acceptedQty: decided.accepted, rejectedQty: decided.rejected, rejectDisposition: decided.disposition, disposition: decided.outcome.status },
      });
      return {
        acceptedQty: decided.accepted,
        rejectedQty: decided.rejected,
        rejectDisposition: decided.disposition,
        disposition: decided.outcome.status,
        lotsReleased: decided.outcome.status === "POSTED" ? decided.outcome.lotsReleased : [],
      };
    }

    const claim = await tx.qualityCheck.updateMany({
      where: { id, result: "PENDING" },
      data: { result: verdict },
    });
    if (claim.count !== 1) throw new HttpError("Quality check already recorded", 409);
    for (const line of preparedLines) {
      await tx.qualityCheckLine.update({
        where: { id: line.id },
        data: { result: line.result, ...(line.actual !== undefined ? { actual: line.actual } : {}) },
      });
    }
    // Legacy checks have no disposition step: a PASS releases the quarantined lots of its source here.
    const lotsReleased = verdict === "PASS" ? await releaseLotsForQualityCheck(tx, id, user) : [];
    await audit(user.email, "RESULT", "QualityCheck", id, tx, { userId: user.id, details: { result: verdict, legacy: true, lotsReleased } });
    return lotsReleased.length ? { lotsReleased } : {};
  });
  return ok({ id, result: verdict, ...extra });
}

const flagIn = (v: unknown) => v === true || v === "true" || v === 1 || v === "1" || v === "on" || v === "yes";

/**
 * qcGateExt: POST /quality/:id/result | evaluate for a pending gate QC that has a template. Signs off
 * (QC_SIGNOFF + independence), lets the round-2 evaluation record the result and quantities (its own
 * transaction), then stamps the decision and posts the disposition in a second transaction. If that
 * second step fails the QC stays decided with "disposition pending" (retried lazily) and the response
 * says so. Returns null for everything else (legacy and template-less checks, previews, decided QCs);
 * a legacy template check that decides a gated GRN line must pass the same sign-off first (403).
 */
export async function templateGateDecisionOrNull(
  qcId: number,
  action: "result" | "evaluate",
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response | null> {
  const qc = await prisma.qualityCheck.findUnique({
    where: { id: qcId },
    select: { id: true, refType: true, refNo: true, grnId: true, jobcardId: true, productionBatchId: true, autoCreated: true, stage: true, templateId: true, result: true, operationId: true },
  });
  if (!qc || !qc.templateId || qc.result !== "PENDING") return null;
  if (action === "evaluate" && flagIn(body.preview)) return null;
  if (!isGateCheck(qc)) {
    // A legacy template check that decides a gated line of a pending GRN signs off like a gate QC
    // (see recordQualityResult); the round-2 evaluation then records it unchanged.
    try {
      if (!(await gatedGrnLinesDecidedBy(qc.id)).length) return null;
      const denied = await qualityAccessError(user, qc);
      if (denied) return denied;
      await assertCanSignOff(qc, user);
      return null;
    } catch (error) {
      return errorResponse(error);
    }
  }
  try {
    const denied = await qualityAccessError(user, qc);
    if (denied) return denied;
    await assertCanSignOff(qc, user);
    const { rejectDisposition } = parseBody(gateResultSchema.pick({ rejectDisposition: true }), body);
    let payload: Record<string, unknown> = body;
    if (action === "result") {
      const verdict = qcVerdictSchema.safeParse(body.result);
      if (!verdict.success) return bad("Explicit result ('PASS' or 'FAIL') is required", 400);
      payload = { result: verdict.data, overrideReason: body.overrideReason ?? body.reason, acceptedQty: body.acceptedQty, rejectedQty: body.rejectedQty, remarks: body.remarks };
    }
    const evaluated = await evaluateInspection(qcId, payload, user);
    if (!evaluated.ok) return evaluated;
    const data = (await evaluated.json()) as Record<string, unknown>;
    try {
      const fin = await prisma.$transaction((tx) => finalizeGateDecisionTx(tx, qcId, { rejectDisposition }, user));
      return ok({
        ...data,
        rejectDisposition: fin.disposition,
        disposition: fin.outcome.status,
        ...(fin.outcome.status === "PENDING" ? { dispositionPending: true, dispositionReason: fin.outcome.reason } : {}),
      });
    } catch (error) {
      console.error("[qcGate] disposition after template evaluation failed:", error);
      return ok({
        ...data,
        dispositionPending: true,
        dispositionError: error instanceof HttpError ? error.message : "The disposition could not be posted yet; it is retried when the source document is processed",
      });
    }
  } catch (error) {
    return errorResponse(error);
  }
}

/* ═════════════════════════ start inspection ═════════════════════════ */

/** POST /quality/:id/start-inspection — marks a pending QC as under inspection (row access applies). */
export async function startInspectionApi(qcId: number, user: SessionUser): Promise<Response> {
  const existing = await prisma.qualityCheck.findUnique({ where: { id: qcId } });
  if (!existing) return bad("Quality check not found", 404);
  const denied = await qualityAccessError(user, existing);
  if (denied) return denied;
  const out = await prisma.$transaction((tx) => startInspection(tx, qcId, user));
  return ok(out);
}

/* ═════════════════════════ registers ═════════════════════════ */

export async function grnQcStatusApi(grnId: number): Promise<Response> {
  const status = await grnQcStatus(grnId);
  if (!status) return bad("GRN not found", 404);
  return ok(status);
}

export type PendingQcRow = {
  id: string;
  grnId: number;
  grnNo: string;
  date: Date;
  supplier: string;
  po: string;
  itemCode: string;
  itemName: string;
  qty: number;
  state: string;
  qcId: number | null;
  qcNo: string | null;
  ageDays: number;
  ready: boolean;
};

/**
 * Lines of PENDING GRNs that inward QC holds (qcRequired items), with their QC state as the gate
 * sees it (shown even while the gate is off, flagged by `gateOn`).
 */
export async function pendingQcRows(db: DbClient = prisma): Promise<{ gateOn: boolean; rows: PendingQcRow[] }> {
  const [controls, grns] = await Promise.all([
    getControls(db),
    db.gRN.findMany({
      where: { status: "PENDING", lines: { some: { item: { qcRequired: true } } } },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      take: 500,
      select: { id: true, number: true, date: true, party: { select: { name: true } }, po: { select: { number: true } } },
    }),
  ]);
  const statuses = await grnQcStatuses(grns.map((g) => g.id), db, { gateOn: true });
  const today = businessDay().getTime();
  const rows: PendingQcRow[] = [];
  for (const g of grns) {
    const st = statuses.get(g.id);
    if (!st) continue;
    for (const line of st.lines) {
      if (!line.qcRequired) continue;
      const qc = line.state === "PASS" || line.state === "FAIL" ? line.decided : line.pending;
      rows.push({
        id: `${g.id}-${line.lineId}`,
        grnId: g.id,
        grnNo: g.number,
        date: g.date,
        supplier: g.party.name,
        po: g.po?.number ?? "-",
        itemCode: line.itemCode,
        itemName: line.itemName,
        qty: line.qty,
        state: line.state,
        qcId: qc?.id ?? null,
        qcNo: qc?.number ?? null,
        ageDays: Math.max(0, Math.round((today - new Date(g.date).getTime()) / 86_400_000)),
        ready: line.state === "PASS" || line.state === "FAIL",
      });
    }
  }
  return { gateOn: controls.enforceQcGate, rows };
}

export type RejectionRow = {
  id: number;
  grnId: number;
  grnNo: string;
  grnStatus: string;
  date: Date;
  partyId: number;
  supplier: string;
  po: string;
  itemCode: string;
  itemName: string;
  received: number;
  accepted: number;
  rejected: number;
  rate: number;
  value: number;
  reason: string;
  qcId: number | null;
  qcNo: string | null;
  disposition: string;
  vendorRejection: string | null;
};

export const rejectionFilterSchema = z.object({
  from: optDay("From date"),
  to: optDay("To date"),
  partyId: optId("Supplier"),
});

/** Rejected GRN quantities (accepted, rejected or cancelled GRNs) with reason, QC and disposition. */
export async function rejectionRows(
  filters: { from?: Date | null; to?: Date | null; partyId?: number | null } = {},
  db: DbClient = prisma,
): Promise<RejectionRow[]> {
  const lines = await db.grnLine.findMany({
    where: {
      qtyRejected: { gt: 0 },
      grn: {
        status: { in: ["ACCEPTED", "REJECTED", "CANCELLED"] },
        ...(filters.partyId ? { partyId: filters.partyId } : {}),
        ...(filters.from || filters.to ? { date: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) } } : {}),
      },
    },
    orderBy: [{ grn: { date: "desc" } }, { id: "desc" }],
    take: 1000,
    include: {
      item: { select: { code: true, name: true } },
      rejection: { select: { number: true, status: true, reason: true } },
      grn: { select: { id: true, number: true, status: true, date: true, partyId: true, party: { select: { name: true } }, po: { select: { number: true } } } },
    },
  });
  const statuses = await grnQcStatuses([...new Set(lines.map((l) => l.grnId))], db, { gateOn: true });
  return lines.map((l) => {
    const qc = statuses.get(l.grnId)?.lines.find((x) => x.lineId === l.id)?.decided ?? null;
    const rejected = r3(Number(l.qtyRejected));
    const rate = Number(l.rate ?? 0);
    return {
      id: l.id,
      grnId: l.grnId,
      grnNo: l.grn.number,
      grnStatus: l.grn.status,
      date: l.grn.date,
      partyId: l.grn.partyId,
      supplier: l.grn.party.name,
      po: l.grn.po?.number ?? "-",
      itemCode: l.item.code,
      itemName: l.item.name,
      received: r3(Number(l.qty)),
      accepted: r3(Number(l.qtyAccepted)),
      rejected,
      rate,
      value: r2(rejected * rate),
      reason: l.rejectReason ?? l.rejection?.reason ?? qc?.remarks ?? "-",
      qcId: qc?.id ?? null,
      qcNo: qc?.number ?? null,
      disposition: qc?.rejectDisposition ?? (l.rejection ? `VENDOR_${l.rejection.status}` : "-"),
      vendorRejection: l.rejection?.number ?? null,
    };
  });
}

export async function pendingQcApi(): Promise<Response> {
  return ok(await pendingQcRows());
}

export async function rejectionsApi(params: URLSearchParams): Promise<Response> {
  const f = parseBody(rejectionFilterSchema, {
    from: params.get("from") ?? undefined,
    to: params.get("to") ?? undefined,
    partyId: params.get("partyId") ?? undefined,
  });
  const rows = await rejectionRows(f);
  return ok({
    rows,
    totals: { lines: rows.length, rejectedQty: r3(rows.reduce((s, r) => s + r.rejected, 0)), value: r2(rows.reduce((s, r) => s + r.value, 0)) },
  });
}
