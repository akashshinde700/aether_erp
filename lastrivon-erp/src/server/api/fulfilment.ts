/**
 * Round 3 · B9a dispatchFulfilment: the dispatch-challan lifecycle (create / dispatch / cancel),
 * the pre-dispatch inspection, sales-order fulfilment and the delivery-challan hooks that keep
 * sales-order quantities and lot allocations in step.
 *
 * documents.ts (case "dispatch") and actions.ts ("dispatch/dispatch", "dispatch/cancel") delegate
 * here; deliveryChallans.ts calls the challan hooks. This module must not import ./documents,
 * ./actions or ./deliveryChallans (they import it). @/lib/qcGate is loaded lazily.
 *
 * Rules (round 3, B9a):
 * - create: the SO-only path caps at ordered − dispatched − other DRAFT challans (422); the invoice
 *   path keeps its caps (prior challans, billed delivery challans, issued service spares); WIP /
 *   QC-hold / rejected stores refuse (422); per-line stock in the warehouse dispatch will use
 *   (409) and available-to-promise net of other documents' reservations (409); SO lines are linked
 *   (DispatchLine.salesOrderLineId; several lines of one item must be named, 422; an order line
 *   without the challan's sales order is refused, 422); service items never ship (422); under
 *   Company.requireDispatchInspection a PRE_DISPATCH QC is raised.
 * - dispatch: inspection decided (409 while pending; a decided QC is posted lazily first), line
 *   stores re-checked (active, dispatchable kind), ATP re-checked, SALES_ORDER reservations
 *   consumed (each row's share recorded, RES_MARKER), recomputeSalesOrderStatus.
 * - cancel: refused once invoiced (409); lots allocated to the challan are returned to their lots
 *   after the stock comes back; the reservation shares the dispatch consumed are held for the
 *   order again (not for a closed / cancelled order); recomputeSalesOrderStatus.
 * - delivery challans (APPROVAL / SAMPLE against an SO): the order's dispatched quantity, its OPEN
 *   back orders and its status follow issue, return and cancel.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, num, ok, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { currentBalance, postMovement } from "@/lib/stock";
import { ACC, autoJournalStockValue, itemValuationRate } from "@/lib/journal";
import { DISPATCHABLE_INVOICE_STATUSES } from "@/lib/invoice";
import { businessDay } from "@/lib/format";
import { can } from "@/lib/permissions";
import { getControls } from "@/lib/controls";
import { assertGrant, hasGrant } from "@/lib/grants";
import { effectiveKind, WAREHOUSE_KIND_LABELS } from "@/lib/warehouseKindMeta";
import { assertAvailable, consume } from "@/lib/reservations";
import { parseAuditDetails } from "@/lib/auditTrail";
import {
  billedChallanDispatchError,
  billedChallanQtyByItem,
  billedServiceSpareQtyByItem,
  recomputeSalesOrderStatus,
} from "@/lib/fulfilment";
import { resolveDispatchTransactionLink } from "./jobworkTransactions";
import { deallocateLotsTx } from "./lots";
import { defaultShipToAddressId, dispatchTransportFields } from "./dispatchTransport";
import { dispatchWarehouseForItemType, distributeAcrossLines, linesOf, r2, r3, sumQtyByItem, syncBackOrdersForDispatch } from "./helpers";

type Tx = Prisma.TransactionClient;
const EPS = 0.001;
const n = (v: unknown) => Number(v ?? 0);
const SO_RES = "SALES_ORDER" as const;

/* ═════════════════════════ shared guards ═════════════════════════ */

/** WIP (production bay), QC hold and rejected stores never ship goods (422). */
export function assertDispatchableWarehouse(wh: { code: string; name: string; kind?: string | null }): void {
  if (wh.code === "WH-BAY") throw new HttpError("Goods cannot be dispatched from the production bay", 422);
  const kind = effectiveKind(wh);
  if (kind === "WIP" || kind === "QC_HOLD" || kind === "REJECTED") {
    throw new HttpError(`Goods cannot be dispatched from ${wh.name} (${WAREHOUSE_KIND_LABELS[kind]}) — move them to a store first`, 422);
  }
}

/* ═════════════════════════ reservations and back orders of the order ═════════════════════════ */

/** Audit action (entity DispatchChallan) recording, per reservation row, what a dispatch consumed. */
const RES_MARKER = "RESERVATIONS_CONSUMED";

/**
 * Cancel of a dispatched challan: what its dispatch consumed from the order's SALES_ORDER
 * reservations is held for the order again (consumedQty back, status ACTIVE). Nothing is restored
 * for a closed or cancelled order (its holds were released) or for a reservation released since.
 * Returns [reservationId, qty] pairs.
 */
async function restoreConsumedReservationsTx(tx: Tx, dispatchId: number, soId: number): Promise<[number, number][]> {
  const so = await tx.salesOrder.findUnique({ where: { id: soId }, select: { status: true, closedAt: true } });
  if (!so || so.status === "CANCELLED" || so.closedAt) return [];
  const marks = await tx.auditLog.findMany({ where: { entity: "DispatchChallan", entityId: dispatchId, action: RES_MARKER }, orderBy: { id: "asc" }, select: { details: true } });
  const restored: [number, number][] = [];
  for (const mark of marks) {
    const d = parseAuditDetails(mark.details);
    if (!d || typeof d !== "object" || Array.isArray(d)) continue;
    const { salesOrderId, rows } = d as { salesOrderId?: unknown; rows?: unknown };
    if (salesOrderId !== soId || !Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const resId = Number(row[0]);
      const qty = r3(Number(row[1]));
      if (!Number.isInteger(resId) || resId <= 0 || !(qty > EPS)) continue;
      const res = await tx.stockReservation.findFirst({
        where: { id: resId, refType: SO_RES, refId: soId, status: { in: ["ACTIVE", "CONSUMED"] } },
        select: { id: true, status: true, consumedQty: true },
      });
      if (!res) continue;
      const back = r3(Math.min(qty, n(res.consumedQty)));
      if (back <= EPS) continue;
      const claim = await tx.stockReservation.updateMany({
        where: { id: res.id, status: res.status },
        data: { consumedQty: Math.max(0, r3(n(res.consumedQty) - back)), status: "ACTIVE" },
      });
      if (claim.count !== 1) throw new HttpError("A stock reservation changed while the dispatch was being cancelled — refresh and try again", 409);
      restored.push([res.id, back]);
    }
  }
  return restored;
}

/**
 * Bring the order's OPEN back orders in line with its dispatched quantities after a delivery
 * challan moved them (a back order with nothing short is FULFILLED). Never opens a back order:
 * those belong to dispatch challans (syncBackOrdersForDispatch).
 */
async function refreshOpenBackOrdersTx(tx: Tx, soId: number): Promise<void> {
  const open = await tx.backOrder.findMany({ where: { salesOrderId: soId, status: "OPEN", itemId: { not: null } }, select: { id: true, itemId: true } });
  if (!open.length) return;
  const lines = await tx.salesOrderLine.findMany({ where: { salesOrderId: soId }, select: { itemId: true, qty: true, qtyDispatched: true } });
  for (const bo of open) {
    const mine = lines.filter((l) => l.itemId === bo.itemId);
    if (!mine.length) continue;
    const ordered = r3(mine.reduce((s, l) => s + n(l.qty), 0));
    const shipped = r3(mine.reduce((s, l) => s + n(l.qtyDispatched), 0));
    const short = r3(ordered - shipped);
    await tx.backOrder.updateMany({
      where: { id: bo.id, status: "OPEN" },
      data: short <= EPS
        ? { qtyOrdered: ordered, qtyShipped: shipped, qtyShort: 0, status: "FULFILLED", fulfilledAt: new Date() }
        : { qtyOrdered: ordered, qtyShipped: shipped, qtyShort: short },
    });
  }
}

type SoLineRow = { id: number; itemId: number; qty: Prisma.Decimal; qtyDispatched: Prisma.Decimal };

/** Name the SO line of each dispatch line: given (must be on the order, same item), else the only line of the item (422 when several). */
function linkSalesOrderLines<T extends { itemId: number; salesOrderLineId: number | null }>(
  lines: T[],
  so: { number: string; lines: SoLineRow[] },
  codes: Map<number, string>,
): void {
  lines.forEach((l, i) => {
    const code = codes.get(l.itemId) ?? `#${l.itemId}`;
    if (l.salesOrderLineId) {
      const sl = so.lines.find((x) => x.id === l.salesOrderLineId);
      if (!sl) throw new HttpError(`Line ${i + 1}: order line #${l.salesOrderLineId} is not on sales order ${so.number}`, 422);
      if (sl.itemId !== l.itemId) throw new HttpError(`Line ${i + 1}: order line #${sl.id} of ${so.number} is for another item than ${code}`, 422);
      return;
    }
    const candidates = so.lines.filter((x) => x.itemId === l.itemId);
    if (candidates.length === 1) l.salesOrderLineId = candidates[0].id;
    else if (candidates.length > 1) {
      throw new HttpError(`Sales order ${so.number} has ${candidates.length} lines for ${code} — choose the order line for dispatch line ${i + 1}`, 422);
    }
  });
}

/* ═════════════════════════ create ═════════════════════════ */

type DraftLine = { itemId: number; qty: number; warehouseId: number | null; salesOrderLineId: number | null };

/** POST /dispatch (createDoc "dispatch"). */
export async function createDispatch(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const partyId = posInt(body.partyId);
  const date = dateOf(body.date);
  if (!partyId) return bad("Select a customer for dispatch");
  const ls: DraftLine[] = linesOf(body)
    .map((l) => ({ itemId: posInt(l.itemId), qty: r3(num(l.qty)), warehouseId: posInt(l.warehouseId), salesOrderLineId: posInt(l.salesOrderLineId) }))
    .filter((l): l is DraftLine => Boolean(l.itemId) && l.qty > 0);
  if (!ls.length) return bad("A dispatch challan needs at least one line with positive quantity");
  const invoiceId = posInt(body.invoiceId);
  let salesOrderId = posInt(body.salesOrderId);
  const transactionId = posInt(body.transactionId);
  const jobcardId = posInt(body.jobcardId);
  const warehouseId = posInt(body.warehouseId);
  const controls = await getControls(prisma);

  const doc = await prisma.$transaction(async (tx) => {
    const party = await tx.party.findUnique({ where: { id: partyId } });
    if (!party || party.type === "SUPPLIER") throw new HttpError("Select a customer for dispatch", 400);
    if (warehouseId) {
      const wh = await tx.warehouse.findFirst({ where: { id: warehouseId, isActive: true }, select: { code: true, name: true, kind: true } });
      if (!wh) throw new HttpError("Select an active dispatch warehouse", 422);
      assertDispatchableWarehouse(wh);
    }
    // An invoice raised from a sales order ships against that order as well, so the
    // SO remaining-quantity guard counts this challan alongside SO-only challans.
    if (invoiceId) {
      const invoiceSo = await tx.salesInvoice.findUnique({ where: { id: invoiceId }, select: { number: true, salesOrderId: true } });
      if (invoiceSo?.salesOrderId) {
        if (salesOrderId && salesOrderId !== invoiceSo.salesOrderId) {
          throw new HttpError(`Invoice ${invoiceSo.number} was raised from a different sales order`, 422);
        }
        salesOrderId = invoiceSo.salesOrderId;
      }
    }
    const transactionLink = await resolveDispatchTransactionLink(tx, {
      transactionId,
      jobcardId,
      inwardMovementId: posInt(body.inwardMovementId),
      partyId,
      lines: ls,
    });

    let so: { id: number; number: string; lines: SoLineRow[] } | null = null;
    if (salesOrderId) {
      const found = await tx.salesOrder.findUnique({
        where: { id: salesOrderId },
        select: { id: true, number: true, partyId: true, status: true, lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true, qtyDispatched: true } } },
      });
      if (!found) throw new HttpError("Sales order not found", 404);
      if (found.partyId !== partyId && !transactionLink) {
        throw new HttpError(`Sales order ${found.number} belongs to another customer`, 400);
      }
      if (transactionLink && found.partyId !== transactionLink.transaction.outwardPartyId) {
        throw new HttpError(`Linked sales order ${found.number} must belong to the transaction Outward Party`, 422);
      }
      if (!["CONFIRMED", "PROCESSING"].includes(found.status)) {
        throw new HttpError(`Dispatch requires a CONFIRMED or PROCESSING sales order (current: ${found.status})`, 409);
      }
      so = found;
    }

    if (invoiceId) {
      const inv = await tx.salesInvoice.findUnique({ where: { id: invoiceId }, include: { lines: true } });
      if (!inv) throw new HttpError("Invoice not found", 404);
      if (!DISPATCHABLE_INVOICE_STATUSES.includes(inv.status)) {
        throw new HttpError(`Dispatch requires an issued invoice (current: ${inv.status})`, 409);
      }
      if (transactionLink && (inv.transactionId !== transactionLink.transactionId || inv.jobcardId !== transactionLink.jobcardId)) {
        throw new HttpError(`Invoice ${inv.number} must share the Dispatch transaction and Jobcard links`, 422);
      }
      if (inv.transactionId && !transactionLink) {
        throw new HttpError("Link this Dispatch to the invoice's transaction and Jobcard; do not bypass inward pending", 422);
      }
      // Different Outward and Bill To parties are valid only inside the
      // same explicit transaction. Legacy documents retain the old guard.
      if (inv.partyId !== partyId && !transactionLink) {
        throw new HttpError(`Invoice ${inv.number} belongs to another customer`, 400);
      }

      const invoiced = new Map<number, number>();
      for (const l of inv.lines) invoiced.set(l.itemId, r3((invoiced.get(l.itemId) ?? 0) + Number(l.qty)));
      const prior = await tx.dispatchChallan.findMany({
        where: { invoiceId, status: { not: "CANCELLED" } },
        include: { lines: true },
      });
      const shipped = new Map<number, number>();
      for (const ch of prior) {
        for (const l of ch.lines) shipped.set(l.itemId, r3((shipped.get(l.itemId) ?? 0) + Number(l.qty)));
      }
      // Goods a delivery challan billed into this invoice already delivered count as shipped.
      const billed = await billedChallanQtyByItem(invoiceId, tx);
      for (const [itemId, kept] of billed.qty) shipped.set(itemId, r3((shipped.get(itemId) ?? 0) + kept));
      // Chargeable service spares already issued (SVC stock-out) and billed here left the store too.
      const spares = await billedServiceSpareQtyByItem(invoiceId, tx);
      for (const [itemId, qty] of spares) shipped.set(itemId, r3((shipped.get(itemId) ?? 0) + qty));
      // Aggregate duplicate itemId lines within the new dispatch payload
      const requestedByItem = sumQtyByItem(ls);
      for (const [itemId, reqQty] of requestedByItem) {
        const invoicedQty = invoiced.get(itemId);
        if (invoicedQty === undefined) {
          throw new HttpError(`Item ${itemId} is not on invoice ${inv.number} — bill it before dispatching`, 400);
        }
        const already = shipped.get(itemId) ?? 0;
        if (reqQty > invoicedQty - already + 0.001) {
          const viaChallan = await billedChallanDispatchError(inv.number, itemId, reqQty, invoicedQty, already, billed, tx);
          if (viaChallan) throw viaChallan;
          throw new HttpError(
            `Dispatch exceeds invoice ${inv.number} for item ${itemId}: invoiced ${invoicedQty}, already dispatched ${already}, requested ${reqQty}` +
              (spares.has(itemId) ? ` (${spares.get(itemId)} issued from stores on its service call)` : ""),
            400,
          );
        }
      }
    }

    const items = await tx.item.findMany({ where: { id: { in: [...new Set(ls.map((l) => l.itemId))] } }, select: { id: true, code: true, type: true } });
    const itemById = new Map(items.map((i) => [i.id, i]));
    const codes = new Map(items.map((i) => [i.id, i.code]));
    for (const l of ls) if (!itemById.has(l.itemId)) throw new HttpError(`Item #${l.itemId} not found`, 400);
    for (const [i, l] of ls.entries()) {
      const it = itemById.get(l.itemId);
      if (it?.type === "SERVICE") throw new HttpError(`Line ${i + 1}: ${it.code} is a service — only goods move on a dispatch challan`, 422);
    }

    if (so) {
      linkSalesOrderLines(ls, so, codes);
      // SO-only challans: never promise more than the order has left after the other drafts.
      if (!invoiceId) await assertSalesOrderRoom(tx, so, ls, codes);
    } else {
      // An order line names a line of the challan's sales order; without one it would be a dangling link.
      const stray = ls.findIndex((l) => l.salesOrderLineId);
      if (stray >= 0) {
        throw new HttpError(`Line ${stray + 1}: an order line is given but the challan has no sales order — select the sales order or clear the order line`, 422);
      }
    }

    // Stock: the warehouse dispatch will use for each line (line, else item-type default / header).
    const need = new Map<string, { itemId: number; warehouseId: number; name: string; qty: number }>();
    for (const [i, l] of ls.entries()) {
      let wh: { id: number; code: string; name: string; kind?: string | null };
      if (l.warehouseId) {
        const found = await tx.warehouse.findFirst({ where: { id: l.warehouseId, isActive: true }, select: { id: true, code: true, name: true, kind: true } });
        if (!found) throw new HttpError(`Line ${i + 1}: select an active warehouse`, 422);
        assertDispatchableWarehouse(found);
        wh = found;
      } else {
        wh = await dispatchWarehouseForItemType(itemById.get(l.itemId)?.type, tx, warehouseId);
      }
      const key = `${l.itemId}:${wh.id}`;
      const cur = need.get(key) ?? { itemId: l.itemId, warehouseId: wh.id, name: wh.name, qty: 0 };
      cur.qty = r3(cur.qty + l.qty);
      need.set(key, cur);
    }
    for (const req of need.values()) {
      const code = codes.get(req.itemId) ?? `#${req.itemId}`;
      const onHand = r3(await currentBalance(req.itemId, req.warehouseId, tx));
      if (req.qty > onHand + EPS) {
        throw new HttpError(`Not enough ${code} in ${req.name}: ${onHand} in stock, this challan needs ${req.qty}`, 409);
      }
      await assertAvailable(tx, {
        itemId: req.itemId, warehouseId: req.warehouseId, qty: req.qty, label: code,
        exclude: so ? { refType: SO_RES, refId: so.id } : undefined,
      });
    }

    // Round 6: transporter (party default), LR and the ship-to address (given, else the invoice's / order's).
    const transport = dispatchTransportFields(body, party);
    const shipToAddressId = await defaultShipToAddressId(tx, body.shipToAddressId, partyId, invoiceId, salesOrderId);
    const number = await nextNumber("DC", tx);
    const created = await tx.dispatchChallan.create({
      data: {
        number,
        date,
        partyId,
        salesOrderId,
        invoiceId,
        warehouseId,
        transactionId: transactionLink?.transactionId ?? null,
        jobcardId: transactionLink?.jobcardId ?? null,
        vehicleNo: optionalStr(body.vehicleNo),
        driverName: optionalStr(body.driverName),
        driverPhone: optionalStr(body.driverPhone),
        ewayBillNo: optionalStr(body.ewayBillNo),
        ...transport,
        shipToAddressId,
        status: "DRAFT",
        notes: optionalStr(body.notes),
        lines: {
          create: ls.map((l) => ({
            itemId: l.itemId,
            qty: l.qty,
            ...(l.warehouseId ? { warehouseId: l.warehouseId } : {}),
            ...(l.salesOrderLineId ? { salesOrderLineId: l.salesOrderLineId } : {}),
          })),
        },
      },
    });
    let qc: { id: number; number: string } | null = null;
    if (controls.requireDispatchInspection) {
      const { createGateCheck } = await import("@/lib/qcGate");
      qc = await createGateCheck(tx, {
        stage: "PRE_DISPATCH", refType: "DISPATCH", refNo: number, dispatchId: created.id, date,
        inspectedQty: r3(ls.reduce((s, l) => s + l.qty, 0)),
      }, user);
    }
    await audit(user.email, "CREATE", "DispatchChallan", created.id, tx, {
      userId: user.id,
      details: { number, partyId, salesOrderId, invoiceId, warehouseId, lines: ls, qualityCheck: qc?.number ?? null },
    });
    return { id: created.id, qc };
  });
  return ok(doc.qc ? { id: doc.id, qualityCheckId: doc.qc.id } : { id: doc.id });
}

/** SO-only create cap: per item and per named line, ordered − dispatched − on other DRAFT challans (422). */
async function assertSalesOrderRoom(
  tx: Tx,
  so: { id: number; number: string; lines: SoLineRow[] },
  ls: DraftLine[],
  codes: Map<number, string>,
): Promise<void> {
  const drafts = await tx.dispatchLine.findMany({
    where: { challan: { salesOrderId: so.id, status: "DRAFT" } },
    select: { itemId: true, qty: true, salesOrderLineId: true, challan: { select: { number: true } } },
  });
  for (const [itemId, reqQty] of sumQtyByItem(ls)) {
    const lines = so.lines.filter((l) => l.itemId === itemId);
    const ordered = r3(lines.reduce((s, l) => s + n(l.qty), 0));
    const dispatched = r3(lines.reduce((s, l) => s + n(l.qtyDispatched), 0));
    const onDrafts = drafts.filter((d) => d.itemId === itemId);
    const draftQty = r3(onDrafts.reduce((s, d) => s + n(d.qty), 0));
    const left = Math.max(0, r3(ordered - dispatched - draftQty));
    if (reqQty > left + EPS) {
      const numbers = [...new Set(onDrafts.map((d) => d.challan.number))];
      throw new HttpError(
        `Dispatch exceeds sales order ${so.number} for ${codes.get(itemId) ?? `item #${itemId}`}: ordered ${ordered}, dispatched ${dispatched}` +
          (draftQty > 0 ? `, on draft challans ${draftQty} (${numbers.join(", ")})` : "") +
          `; ${left} left, requested ${reqQty}`,
        422,
      );
    }
  }
  for (const sl of so.lines) {
    const req = r3(ls.filter((l) => l.salesOrderLineId === sl.id).reduce((s, l) => s + l.qty, 0));
    if (req <= 0) continue;
    const draftQty = r3(drafts.filter((d) => d.salesOrderLineId === sl.id).reduce((s, d) => s + n(d.qty), 0));
    const left = Math.max(0, r3(n(sl.qty) - n(sl.qtyDispatched) - draftQty));
    if (req > left + EPS) {
      throw new HttpError(`Dispatch exceeds order line #${sl.id} of ${so.number} (${codes.get(sl.itemId) ?? `item #${sl.itemId}`}): ${left} left, requested ${req}`, 422);
    }
  }
}

/* ═════════════════════════ dispatch ═════════════════════════ */

const DC_INCLUDE = {
  lines: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, type: true } } } },
} satisfies Prisma.DispatchChallanInclude;

function loadChallan(tx: Tx, id: number) {
  return tx.dispatchChallan.findUnique({ where: { id }, include: DC_INCLUDE });
}

/** POST /dispatch/:id/dispatch: DRAFT → DISPATCHED with stock out, COGS and the SO quantities. */
export async function dispatchChallan(id: number, user: SessionUser): Promise<Response> {
  const controls = await getControls(prisma);
  if (controls.requireDispatchInspection) {
    // A challan drafted before the gate was switched on gets its inspection now (committed), then waits for it.
    const pre = await prisma.dispatchChallan.findUnique({ where: { id }, select: { id: true, number: true, date: true, status: true, lines: { select: { qty: true } } } });
    if (pre?.status === "DRAFT" && !(await prisma.qualityCheck.count({ where: { dispatchId: id, stage: "PRE_DISPATCH" } }))) {
      const qc = await prisma.$transaction(async (tx) => {
        const { createGateCheck } = await import("@/lib/qcGate");
        return createGateCheck(tx, {
          stage: "PRE_DISPATCH", refType: "DISPATCH", refNo: pre.number, dispatchId: pre.id, date: pre.date,
          inspectedQty: r3(pre.lines.reduce((s, l) => s + n(l.qty), 0)),
        }, user);
      });
      return Response.json(
        { error: `Dispatch ${pre.number} needs its pre-dispatch inspection first — ${qc.number} was raised; record it before dispatching`, qualityCheckIds: [qc.id] },
        { status: 409 },
      );
    }
  }

  const result = await prisma.$transaction(async (tx) => {
    let dc = await loadChallan(tx, id);
    if (!dc) throw new HttpError("Dispatch challan not found", 404);
    if (dc.status !== "DRAFT") throw new HttpError("Already dispatched or cancelled", 409);
    if (dc.transactionId || dc.jobcardId) {
      await resolveDispatchTransactionLink(tx, {
        transactionId: dc.transactionId,
        jobcardId: dc.jobcardId,
        partyId: dc.partyId,
        lines: dc.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })),
        excludeDispatchId: dc.id,
      });
    }

    if (controls.requireDispatchInspection) {
      const qc = await tx.qualityCheck.findFirst({
        where: { dispatchId: dc.id, stage: "PRE_DISPATCH" },
        orderBy: { id: "desc" },
        select: { id: true, number: true, result: true, dispositionPostedAt: true },
      });
      if (!qc) throw new HttpError(`Dispatch ${dc.number} has no pre-dispatch inspection — refresh and try again`, 409);
      if (qc.result === "PENDING") {
        throw new HttpError(`Pre-dispatch inspection ${qc.number} is not recorded yet — inspect the goods before dispatching`, 409);
      }
      if (!qc.dispositionPostedAt) {
        const { postQcDisposition } = await import("@/lib/qcGate");
        const outcome = await postQcDisposition(tx, qc.id, user);
        if (outcome.status === "PENDING") throw new HttpError(outcome.reason, 409);
        dc = await loadChallan(tx, id);
        if (!dc || dc.status !== "DRAFT") return { rejectedBy: qc.number, number: dc?.number ?? "" };
      }
    }

    const claim = await tx.dispatchChallan.updateMany({
      where: { id, status: "DRAFT" },
      data: { status: "DISPATCHED" },
    });
    if (claim.count !== 1) throw new HttpError("Dispatch changed before this action completed; refresh and try again", 409);

    const live = dc.lines.filter((l) => Number(l.qty) > 0);
    const byItemReq = sumQtyByItem(live.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })));
    let soLines: SoLineRow[] = [];
    let soNumber = "";
    if (dc.invoiceId) {
      const inv = await tx.salesInvoice.findUnique({ where: { id: dc.invoiceId }, include: { lines: true } });
      if (!inv || !DISPATCHABLE_INVOICE_STATUSES.includes(inv.status)) {
        throw new HttpError("Linked invoice is missing, draft or cancelled", 409);
      }
      if (dc.transactionId && (inv.transactionId !== dc.transactionId || inv.jobcardId !== dc.jobcardId)) {
        throw new HttpError("Dispatch and invoice must share transaction and Jobcard links", 422);
      }
      if (inv.transactionId && !dc.transactionId) {
        throw new HttpError("A transaction-linked invoice cannot be dispatched through an unlinked challan", 422);
      }
      if (inv.partyId !== dc.partyId && !dc.transactionId) {
        throw new HttpError("Legacy dispatch and invoice parties must match", 422);
      }
      const invoiced = sumQtyByItem(inv.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })));
      const prior = await tx.dispatchChallan.findMany({
        where: { invoiceId: inv.id, id: { not: dc.id }, status: { not: "CANCELLED" } },
        include: { lines: true },
      });
      // Goods a delivery challan billed into this invoice already delivered count as shipped too,
      // and so do chargeable service spares already issued on service calls billed here.
      const billed = await billedChallanQtyByItem(inv.id, tx);
      const spares = await billedServiceSpareQtyByItem(inv.id, tx);
      const shipped = sumQtyByItem([
        ...prior.flatMap((challan) => challan.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) }))),
        ...[...billed.qty].map(([itemId, qty]) => ({ itemId, qty })),
        ...[...spares].map(([itemId, qty]) => ({ itemId, qty })),
      ]);
      for (const [itemId, requested] of byItemReq) {
        const invoicedQty = invoiced.get(itemId);
        if (invoicedQty === undefined) throw new HttpError(`Item ${itemId} is not on invoice ${inv.number}`, 422);
        const already = shipped.get(itemId) ?? 0;
        if (requested > invoicedQty - already + 0.001) {
          const viaChallan = await billedChallanDispatchError(inv.number, itemId, requested, invoicedQty, already, billed, tx);
          if (viaChallan) throw viaChallan;
          throw new HttpError(
            `Dispatch exceeds issued invoice ${inv.number} for item ${itemId}` +
              (spares.has(itemId) ? ` (${spares.get(itemId)} issued from stores on its service call)` : ""),
            422,
          );
        }
      }
      // An invoice raised from a sales order ships against that order too, so the
      // SO remaining-quantity guard sees invoice-linked and SO-linked challans alike.
      if (inv.salesOrderId) {
        if (dc.salesOrderId && dc.salesOrderId !== inv.salesOrderId) {
          throw new HttpError(`Invoice ${inv.number} belongs to a different sales order than this dispatch`, 422);
        }
        if (!dc.salesOrderId) {
          await tx.dispatchChallan.update({ where: { id: dc.id }, data: { salesOrderId: inv.salesOrderId } });
          dc.salesOrderId = inv.salesOrderId;
        }
      }
    }
    if (dc.salesOrderId) {
      const so = await tx.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { lines: { orderBy: { id: "asc" } } } });
      if (!so) throw new HttpError("Linked sales order not found", 404);
      if (so.partyId !== dc.partyId) {
        throw new HttpError("Dispatch and sales order parties must match; Bill To is carried only by the linked invoice", 422);
      }
      if (!["CONFIRMED", "PROCESSING"].includes(so.status)) {
        throw new HttpError(`Dispatch requires a CONFIRMED or PROCESSING sales order (current: ${so.status})`, 409);
      }
      soLines = so.lines;
      soNumber = so.number;
      const remainingByItem = new Map<number, number>();
      for (const sl of so.lines) {
        const rem = r3(Number(sl.qty) - Number(sl.qtyDispatched));
        remainingByItem.set(sl.itemId, r3((remainingByItem.get(sl.itemId) ?? 0) + rem));
      }
      for (const [itemId, reqQty] of byItemReq) {
        const remaining = remainingByItem.get(itemId) ?? 0;
        if (reqQty > remaining + 0.001) {
          throw new HttpError(
            `Dispatch exceeds sales order ${so.number} for item #${itemId}: remaining ${remaining}, shipping ${reqQty}`,
            400,
          );
        }
      }
      for (const sl of so.lines) {
        const shipping = r3(live.filter((l) => l.salesOrderLineId === sl.id).reduce((s, l) => s + Number(l.qty), 0));
        const rem = r3(Number(sl.qty) - Number(sl.qtyDispatched));
        if (shipping > rem + 0.001) {
          throw new HttpError(`Dispatch exceeds sales order ${so.number} line #${sl.id} for item #${sl.itemId}: remaining ${rem}, shipping ${shipping}`, 400);
        }
      }
    }

    // Warehouse per line: the line's own, else the item-type default / challan header (as created).
    // Re-checked now: a store deactivated or turned into a WIP / QC-hold / rejected store since the
    // draft was made does not ship goods.
    const whOf = new Map<number, { id: number }>();
    for (const [i, l] of dc.lines.entries()) {
      let wh: { id: number; code: string; name: string; kind?: string | null };
      if (l.warehouseId) {
        const found = await tx.warehouse.findFirst({ where: { id: l.warehouseId, isActive: true }, select: { id: true, code: true, name: true, kind: true } });
        if (!found) throw new HttpError(`Line ${i + 1}: its dispatch warehouse is missing or inactive — cancel this draft and raise a new challan`, 409);
        wh = found;
      } else {
        wh = await dispatchWarehouseForItemType(l.item?.type, tx, dc.warehouseId);
      }
      if (Number(l.qty) > 0) assertDispatchableWarehouse(wh);
      whOf.set(l.id, wh);
    }
    // Available to promise: other documents' reservations hold their stock (this order's do not).
    const atp = new Map<string, { itemId: number; warehouseId: number; qty: number; code: string }>();
    for (const l of live) {
      const wh = whOf.get(l.id)!;
      const key = `${l.itemId}:${wh.id}`;
      const cur = atp.get(key) ?? { itemId: l.itemId, warehouseId: wh.id, qty: 0, code: l.item?.code ?? `#${l.itemId}` };
      cur.qty = r3(cur.qty + Number(l.qty));
      atp.set(key, cur);
    }
    for (const a of atp.values()) {
      await assertAvailable(tx, {
        itemId: a.itemId, warehouseId: a.warehouseId, qty: a.qty, label: a.code,
        exclude: dc.salesOrderId ? { refType: SO_RES, refId: dc.salesOrderId } : undefined,
      });
    }

    // Perpetual inventory: relieve Stock (1300) into COGS (5050) at the valuation
    // rate; the per-line unit cost snapshot lets cancel/returns reverse it exactly.
    const valuation = new Map<number, number>();
    let cogsValue = 0;
    for (const l of dc.lines) {
      const wh = whOf.get(l.id)!;
      if (!valuation.has(l.itemId)) valuation.set(l.itemId, await itemValuationRate(l.itemId, tx));
      const unitCost = valuation.get(l.itemId) ?? 0;
      cogsValue = r2(cogsValue + Number(l.qty) * unitCost);
      await tx.dispatchLine.update({ where: { id: l.id }, data: { warehouseId: wh.id, unitCost } });
      if (Number(l.qty) <= 0) continue;
      await postMovement(
        { itemId: l.itemId, warehouseId: wh.id, date: dateOf(dc.date), refType: "DISPATCH", refId: dc.id, refNo: dc.number, qtyOut: Number(l.qty) },
        tx,
      );
    }
    await autoJournalStockValue(dateOf(dc.date), `Dispatch ${dc.number} cost of goods sold`, -cogsValue, ACC.Cogs, tx);

    const consumed: Record<number, number> = {};
    if (dc.salesOrderId) {
      const room = new Map(soLines.map((sl) => [sl.id, r3(Math.max(0, Number(sl.qty) - Number(sl.qtyDispatched)))]));
      const loose = new Map<number, number>();
      for (const l of live) {
        if (l.salesOrderLineId && room.has(l.salesOrderLineId)) {
          await tx.salesOrderLine.update({ where: { id: l.salesOrderLineId }, data: { qtyDispatched: { increment: Number(l.qty) } } });
          room.set(l.salesOrderLineId, r3((room.get(l.salesOrderLineId) ?? 0) - Number(l.qty)));
        } else {
          loose.set(l.itemId, r3((loose.get(l.itemId) ?? 0) + Number(l.qty)));
        }
      }
      for (const [itemId, reqQty] of loose) {
        const matching = soLines
          .filter((sl) => sl.itemId === itemId)
          .map((sl) => ({ id: sl.id, capacity: Math.max(0, room.get(sl.id) ?? 0) }));
        for (const step of distributeAcrossLines(matching, reqQty)) {
          await tx.salesOrderLine.update({
            where: { id: step.id },
            data: { qtyDispatched: { increment: step.delta } },
          });
        }
      }
      await syncBackOrdersForDispatch(dc, tx);
      // The order's own reservations become the shipment. Each reservation row's share is
      // recorded (RES_MARKER) so a cancel holds exactly that stock for the order again.
      const rows: [number, number][] = [];
      for (const [itemId, qty] of byItemReq) {
        const before = await tx.stockReservation.findMany({ where: { refType: SO_RES, refId: dc.salesOrderId, itemId, status: "ACTIVE" }, select: { id: true, consumedQty: true } });
        const used = await consume(tx, { refType: SO_RES, refId: dc.salesOrderId, itemId, qty });
        if (used <= EPS) continue;
        consumed[itemId] = used;
        const after = await tx.stockReservation.findMany({ where: { id: { in: before.map((b) => b.id) } }, select: { id: true, consumedQty: true } });
        for (const a of after) {
          const delta = r3(n(a.consumedQty) - n(before.find((b) => b.id === a.id)?.consumedQty));
          if (delta > EPS) rows.push([a.id, delta]);
        }
      }
      if (rows.length) {
        await audit(user.email, RES_MARKER, "DispatchChallan", id, tx, { userId: user.id, details: { salesOrderId: dc.salesOrderId, rows } });
      }
      await recomputeSalesOrderStatus(tx, dc.salesOrderId);
    }
    await audit(user.email, "DISPATCH", "DispatchChallan", id, tx, {
      userId: user.id,
      details: {
        number: dc.number, salesOrder: soNumber || null, invoiceId: dc.invoiceId, cogs: cogsValue, reservationsConsumed: consumed,
        lines: live.map((l) => ({ itemId: l.itemId, qty: Number(l.qty), warehouseId: whOf.get(l.id)?.id ?? null, salesOrderLineId: l.salesOrderLineId })),
      },
    });
    return { rejectedBy: null, number: dc.number };
  });
  if (result.rejectedBy) {
    return bad(`Dispatch ${result.number} was rejected at pre-dispatch inspection ${result.rejectedBy} and is cancelled — nothing was dispatched`, 409);
  }
  return ok({ id });
}

/* ═════════════════════════ cancel ═════════════════════════ */

const cancelSchema = z.object({
  reason: z.string("Give the cancel reason as text").max(500, "Keep the cancel reason within 500 characters").nullish(),
});

/** POST /dispatch/:id/cancel: DRAFT / DISPATCHED → CANCELLED; a dispatched challan's stock, COGS, lots and SO quantities are reversed. */
export async function cancelDispatch(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const parsed = cancelSchema.safeParse(body ?? {});
  if (!parsed.success) return bad(parsed.error.issues[0]?.message ?? "Invalid cancel reason", 422);
  const reason = optionalStr(parsed.data.reason);
  await prisma.$transaction(async (tx) => {
    const dc = await tx.dispatchChallan.findUnique({
      where: { id },
      include: { lines: { orderBy: { id: "asc" }, include: { item: { select: { type: true } } } } },
    });
    if (!dc) throw new HttpError("Dispatch challan not found", 404);
    if (dc.status !== "DRAFT" && dc.status !== "DISPATCHED") {
      throw new HttpError(`Cannot cancel a ${dc.status} challan`, 409);
    }
    const wasDispatched = dc.status === "DISPATCHED";
    if (wasDispatched) {
      const linkedReturns = await tx.salesReturn.count({
        where: {
          status: { not: "CANCELLED" },
          lines: { some: { sourceDispatchLineId: { in: dc.lines.map((line) => line.id) } } },
        },
      });
      if (linkedReturns) throw new HttpError("Cannot cancel a dispatch with linked sales returns", 409);
    }
    // Billed from this challan (invoice from dispatch): the invoice must go first. A challan
    // shipped against an earlier invoice (DispatchChallan.invoiceId) is not billed by it.
    const billedLines = dc.lines.some((l) => n(l.invoicedQty) > EPS);
    const billingInvoices = await tx.salesInvoice.count({ where: { dispatchId: dc.id, status: { not: "CANCELLED" } } });
    if (billedLines || billingInvoices) throw new HttpError("Dispatch is invoiced — cancel or credit the invoice first", 409);
    if (wasDispatched) await assertLotsReturnable(tx, "DISPATCH", dc.id, dc.number, user);

    const claim = await tx.dispatchChallan.updateMany({
      where: { id, status: dc.status },
      data: { status: "CANCELLED", ...(reason ? { notes: dc.notes ? `${dc.notes}\nCancelled: ${reason}` : `Cancelled: ${reason}` } : {}) },
    });
    if (claim.count !== 1) throw new HttpError("Dispatch status changed concurrently; refresh and retry", 409);

    let lotsReturned: string[] = [];
    let reservationsRestored: [number, number][] = [];
    if (wasDispatched) {
      for (const l of dc.lines) {
        const qty = Number(l.qty);
        if (qty <= 0) continue;
        if (!l.warehouseId) throw new HttpError(`Dispatch line ${l.id} has no original warehouse snapshot; repair it before cancellation`, 409);
        const wh = await tx.warehouse.findUnique({ where: { id: l.warehouseId } });
        if (!wh) throw new HttpError(`Dispatch line ${l.id} source warehouse no longer exists`, 409);
        await postMovement(
          { itemId: l.itemId, warehouseId: wh.id, date: businessDay(), refType: "DISPATCH_CANCEL", refId: dc.id, refNo: dc.number, qtyIn: qty, notes: `Dispatch ${dc.number} cancelled` },
          tx,
        );
      }
      // Lots allocated to the challan go back to their lots, dated from the DISPATCH_CANCEL rows above.
      lotsReturned = await returnAllocatedLotsTx(tx, "DISPATCH", dc.id, dc.number, `Dispatch ${dc.number} cancelled`, user);
      // Reverse exactly the COGS this dispatch posted (legacy lines without a unit-cost
      // snapshot never posted COGS, so they contribute nothing).
      const cogsReversal = r2(dc.lines.reduce((sum, l) => sum + Number(l.qty) * Number(l.unitCost ?? 0), 0));
      await autoJournalStockValue(businessDay(), `Dispatch ${dc.number} cancelled (COGS reversal)`, cogsReversal, ACC.Cogs, tx);
      if (dc.salesOrderId) {
        const soLines = await tx.salesOrderLine.findMany({
          where: { salesOrderId: dc.salesOrderId },
          orderBy: { id: "asc" },
        });
        const held = new Map(soLines.map((sl) => [sl.id, r3(Math.max(0, Number(sl.qtyDispatched)))]));
        const loose = new Map<number, number>();
        for (const l of dc.lines) {
          const qty = Number(l.qty);
          if (qty <= 0) continue;
          const own = l.salesOrderLineId ? held.get(l.salesOrderLineId) : undefined;
          if (l.salesOrderLineId && own !== undefined) {
            const back = r3(Math.min(qty, own));
            if (back > 0) await tx.salesOrderLine.update({ where: { id: l.salesOrderLineId }, data: { qtyDispatched: { decrement: back } } });
            held.set(l.salesOrderLineId, r3(own - back));
            if (qty - back > EPS) loose.set(l.itemId, r3((loose.get(l.itemId) ?? 0) + qty - back));
          } else {
            loose.set(l.itemId, r3((loose.get(l.itemId) ?? 0) + qty));
          }
        }
        for (const [itemId, qtyToRevert] of loose) {
          const matching = soLines
            .filter((sl) => sl.itemId === itemId)
            .map((sl) => ({ id: sl.id, capacity: Math.max(0, held.get(sl.id) ?? 0) }));
          for (const step of distributeAcrossLines(matching, qtyToRevert)) {
            await tx.salesOrderLine.update({
              where: { id: step.id },
              data: { qtyDispatched: { decrement: step.delta } },
            });
          }
        }
        // Cancel open back orders solely opened by this cancelled dispatch, or resync remaining ones
        const otherActive = await tx.dispatchChallan.count({
          where: { salesOrderId: dc.salesOrderId, id: { not: dc.id }, status: { in: ["DISPATCHED", "DELIVERED"] } },
        });
        if (otherActive === 0) {
          await tx.backOrder.updateMany({
            where: { dispatchId: dc.id, status: "OPEN" },
            data: { status: "CANCELLED", notes: `Cancelled with dispatch ${dc.number}` },
          });
        } else {
          await syncBackOrdersForDispatch(dc, tx);
        }
        // The order's reservations this dispatch consumed hold the returned stock for it again.
        reservationsRestored = await restoreConsumedReservationsTx(tx, dc.id, dc.salesOrderId);
        await recomputeSalesOrderStatus(tx, dc.salesOrderId);
      }
    }
    await audit(user.email, "CANCEL", "DispatchChallan", id, tx, {
      userId: user.id,
      details: { number: dc.number, from: dc.status, reason: reason ?? null, stockReversed: wasDispatched, lotsReturned, reservationsRestored },
    });
  });
  return ok({ id });
}

/* ═════════════════════════ lots allocated to a document ═════════════════════════ */

type LotRef = "DISPATCH" | "DLC";

async function netLotAllocations(tx: Tx, refType: LotRef, refId: number) {
  const rows = await tx.lotMovement.groupBy({
    by: ["lotId", "warehouseId", "itemId"],
    where: { refType, refId, lotId: { not: null } },
    _sum: { qtyIn: true, qtyOut: true },
    _max: { id: true },
  });
  return rows
    .map((r) => ({ lotId: r.lotId as number, warehouseId: r.warehouseId, itemId: r.itemId, net: r3(n(r._sum.qtyOut) - n(r._sum.qtyIn)), lastId: r._max.id ?? 0 }))
    .filter((r) => r.lotId && r.net > EPS);
}

async function allocatedSerialIds(tx: Tx, refType: LotRef, refId: number, lotId: number, warehouseId: number | null): Promise<number[]> {
  const rows = await tx.lotMovement.groupBy({
    by: ["serialId"],
    where: { refType, refId, lotId, warehouseId, serialId: { not: null } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  return rows.filter((r) => r.serialId && n(r._sum.qtyOut) - n(r._sum.qtyIn) > EPS).map((r) => r.serialId as number);
}

function lotsHint(refType: LotRef, refId: number, refNo: string): string {
  return `Lots are allocated to ${refNo} — return them at /lots/allocate?refType=${refType}&refId=${refId} first`;
}

/** 409 when lots are allocated to the document and the user may not change lot allocations. */
async function assertLotsReturnable(tx: Tx, refType: LotRef, refId: number, refNo: string, user: SessionUser): Promise<void> {
  if (can(user.role, "lots", "write")) return;
  if ((await netLotAllocations(tx, refType, refId)).length) throw new HttpError(lotsHint(refType, refId, refNo), 409);
}

/** Return every net lot allocation of a cancelled document to its lot (after its stock came back). */
export async function returnAllocatedLotsTx(tx: Tx, refType: LotRef, refId: number, refNo: string, reason: string, user: SessionUser): Promise<string[]> {
  const allocs = await netLotAllocations(tx, refType, refId);
  if (!allocs.length) return [];
  if (!can(user.role, "lots", "write")) throw new HttpError(lotsHint(refType, refId, refNo), 409);
  const done: string[] = [];
  for (const a of allocs) {
    const serialIds = await allocatedSerialIds(tx, refType, refId, a.lotId, a.warehouseId);
    const res = await deallocateLotsTx(tx, { refType, refId, lotId: a.lotId, qty: a.net, warehouseId: a.warehouseId ?? undefined, serialIds, reason }, user);
    done.push(`lot #${res.lotId}: ${res.returned}`);
  }
  return done;
}

/* ═════════════════════════ delivery challans (APPROVAL / SAMPLE against an SO) ═════════════════════════ */

const SO_QTY_PURPOSES = ["APPROVAL", "SAMPLE"];
const dlcMarker = (dcNumber: string) => `DLC_QTY_OUT ${dcNumber}`;

async function challanForSo(tx: Tx, dcId: number) {
  const dc = await tx.deliveryChallan.findUnique({
    where: { id: dcId },
    select: { id: true, number: true, purpose: true, salesOrderId: true, warehouseId: true, lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true, returnedQty: true } } },
  });
  if (!dc || !dc.salesOrderId || !SO_QTY_PURPOSES.includes(String(dc.purpose))) return null;
  return dc;
}

/** Issue hook: an APPROVAL / SAMPLE challan against an open SO counts as dispatched on the order (422 past what is left). */
export async function challanSoQtyOnIssueTx(tx: Tx, dcId: number, user: SessionUser): Promise<void> {
  const dc = await challanForSo(tx, dcId);
  if (!dc?.salesOrderId) return;
  const so = await tx.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { lines: { orderBy: { id: "asc" }, include: { item: { select: { code: true } } } } } });
  if (!so || so.status === "DRAFT" || so.status === "CANCELLED" || so.closedAt) return;
  const onOrder = new Set(so.lines.map((l) => l.itemId));
  const byItem = sumQtyByItem(dc.lines.filter((l) => l.itemId && onOrder.has(l.itemId)).map((l) => ({ itemId: l.itemId as number, qty: n(l.qty) })));
  if (!byItem.size) return;
  const moved: { itemId: number; qty: number }[] = [];
  for (const [itemId, qty] of byItem) {
    const lines = so.lines.filter((l) => l.itemId === itemId);
    const left = r3(lines.reduce((s, l) => s + Math.max(0, n(l.qty) - n(l.qtyDispatched)), 0));
    if (qty > left + EPS) {
      throw new HttpError(
        `Delivery challan ${dc.number} sends ${qty} of ${lines[0].item.code} against sales order ${so.number}, which has only ${left} left to deliver` +
          ` — reduce the quantity, or send goods beyond the order on a challan without the sales-order link`,
        422,
      );
    }
    for (const step of distributeAcrossLines(lines.map((l) => ({ id: l.id, capacity: r3(Math.max(0, n(l.qty) - n(l.qtyDispatched))) })), qty)) {
      await tx.salesOrderLine.update({ where: { id: step.id }, data: { qtyDispatched: { increment: step.delta } } });
    }
    moved.push({ itemId, qty });
  }
  await refreshOpenBackOrdersTx(tx, so.id);
  const status = await recomputeSalesOrderStatus(tx, so.id);
  await audit(user.email, dlcMarker(dc.number), "SalesOrder", so.id, tx, { userId: user.id, details: { deliveryChallanId: dc.id, purpose: dc.purpose, moved, status } });
}

/** Revert hook (cancel / return): give back what the issue counted on the order, capped at what is still counted. */
async function challanSoQtyBackTx(tx: Tx, dcId: number, qtyByLine: Map<number, number>, why: string, user: SessionUser): Promise<void> {
  const dc = await challanForSo(tx, dcId);
  if (!dc?.salesOrderId) return;
  const counted = await tx.auditLog.count({ where: { entity: "SalesOrder", entityId: dc.salesOrderId, action: dlcMarker(dc.number) } });
  if (!counted) return;
  const soLines = await tx.salesOrderLine.findMany({ where: { salesOrderId: dc.salesOrderId }, orderBy: { id: "asc" } });
  const byItem = sumQtyByItem(
    dc.lines
      .filter((l) => l.itemId && soLines.some((sl) => sl.itemId === l.itemId) && (qtyByLine.get(l.id) ?? 0) > 0)
      .map((l) => ({ itemId: l.itemId as number, qty: qtyByLine.get(l.id) ?? 0 })),
  );
  if (!byItem.size) return;
  const back: { itemId: number; qty: number }[] = [];
  for (const [itemId, qty] of byItem) {
    const matching = soLines.filter((sl) => sl.itemId === itemId).map((sl) => ({ id: sl.id, capacity: r3(Math.max(0, n(sl.qtyDispatched))) }));
    for (const step of distributeAcrossLines(matching, qty)) {
      await tx.salesOrderLine.update({ where: { id: step.id }, data: { qtyDispatched: { decrement: step.delta } } });
    }
    back.push({ itemId, qty });
  }
  await refreshOpenBackOrdersTx(tx, dc.salesOrderId);
  const status = await recomputeSalesOrderStatus(tx, dc.salesOrderId);
  await audit(user.email, `DLC_QTY_BACK ${dc.number}`, "SalesOrder", dc.salesOrderId, tx, { userId: user.id, details: { deliveryChallanId: dc.id, why, back, status } });
}

/** Cancel hook (after the DLC_CANCEL stock-in): lots back to their lots, the order's quantities back. */
export async function challanCancelledTx(tx: Tx, dcId: number, user: SessionUser): Promise<void> {
  const dc = await tx.deliveryChallan.findUnique({ where: { id: dcId }, select: { id: true, number: true, lines: { select: { id: true, qty: true, returnedQty: true } } } });
  if (!dc) return;
  await returnAllocatedLotsTx(tx, "DLC", dc.id, dc.number, `Delivery challan ${dc.number} cancelled`, user);
  await challanSoQtyBackTx(tx, dc.id, new Map(dc.lines.map((l) => [l.id, Math.max(0, r3(n(l.qty) - n(l.returnedQty)))])), "cancelled", user);
}

/**
 * Return hook (after the DLR stock-in and the returnedQty update): lot allocations above what is
 * still out go back to their lots, latest allocation first; the order's quantities come back.
 * Serial-tracked lots and returns into another warehouse are refused (409): return those lots on
 * the allocation page first.
 */
export async function challanReturnedTx(
  tx: Tx,
  dcId: number,
  returned: { lineId: number; qty: number }[],
  returnWarehouseId: number,
  returnNo: string,
  user: SessionUser,
): Promise<void> {
  const dc = await tx.deliveryChallan.findUnique({
    where: { id: dcId },
    select: { id: true, number: true, lines: { select: { id: true, itemId: true, qty: true, returnedQty: true } } },
  });
  if (!dc) return;
  const allocs = await netLotAllocations(tx, "DLC", dc.id);
  if (allocs.length) {
    const outstanding = new Map<number, number>();
    for (const l of dc.lines) if (l.itemId) outstanding.set(l.itemId, r3((outstanding.get(l.itemId) ?? 0) + Math.max(0, n(l.qty) - n(l.returnedQty))));
    const returnedItems = new Set(returned.map((r) => dc.lines.find((l) => l.id === r.lineId)?.itemId).filter((id): id is number => Boolean(id)));
    for (const itemId of returnedItems) {
      const mine = allocs.filter((a) => a.itemId === itemId).sort((a, b) => b.lastId - a.lastId);
      let excess = r3(mine.reduce((s, a) => s + a.net, 0) - (outstanding.get(itemId) ?? 0));
      if (excess <= EPS) continue;
      if (!can(user.role, "lots", "write")) throw new HttpError(lotsHint("DLC", dc.id, dc.number), 409);
      for (const a of mine) {
        if (excess <= EPS) break;
        if (a.warehouseId !== returnWarehouseId) {
          throw new HttpError(`Lot-tracked goods of ${dc.number} were allocated from another warehouse — receive them there, or ${lotsHint("DLC", dc.id, dc.number).replace(/^Lots are allocated to [^ ]+ — /, "")}`, 409);
        }
        if ((await allocatedSerialIds(tx, "DLC", dc.id, a.lotId, a.warehouseId)).length) {
          throw new HttpError(`Serial-tracked lots are allocated to ${dc.number} — return the serials at /lots/allocate?refType=DLC&refId=${dc.id} first`, 409);
        }
        const take = r3(Math.min(a.net, excess));
        await deallocateLotsTx(tx, { refType: "DLC", refId: dc.id, lotId: a.lotId, qty: take, warehouseId: a.warehouseId ?? undefined, serialIds: [], reason: `Returned on ${returnNo}` }, user);
        excess = r3(excess - take);
      }
    }
  }
  await challanSoQtyBackTx(tx, dc.id, new Map(returned.map((r) => [r.lineId, r.qty])), `returned on ${returnNo}`, user);
}

/* ═════════════════════════ pre-dispatch inspection ═════════════════════════ */

const inspectionSchema = z.object({
  remarks: z.string().max(1000).optional().nullable(),
  lines: z.array(z.object({
    lineId: z.coerce.number().int().positive(),
    accepted: z.coerce.number().min(0),
    rejected: z.coerce.number().min(0),
    notes: z.string().max(500).optional().nullable(),
  })).min(1).max(500),
});

/** GET /dispatch/:id/inspection: lines with their accepted / rejected split and the PRE_DISPATCH QC. */
export async function getDispatchInspection(id: number, user: SessionUser, db: DbClient = prisma): Promise<Response> {
  const dc = await db.dispatchChallan.findUnique({
    where: { id },
    select: {
      id: true, number: true, status: true, inspectedAt: true, inspectedById: true,
      lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true, acceptedQty: true, rejectedQty: true, rejectionNotes: true, item: { select: { code: true, name: true, uom: { select: { code: true } } } } } },
    },
  });
  if (!dc) return bad("Dispatch challan not found", 404);
  const [qcs, controls, canSignOff] = await Promise.all([
    db.qualityCheck.findMany({ where: { dispatchId: id }, orderBy: { id: "desc" }, select: { id: true, number: true, stage: true, result: true, acceptedQty: true, rejectedQty: true, decidedAt: true, dispositionPostedAt: true } }),
    getControls(db),
    hasGrant(user, "QC_SIGNOFF", db),
  ]);
  return ok({
    id: dc.id, number: dc.number, status: dc.status, inspectedAt: dc.inspectedAt, inspectedById: dc.inspectedById,
    required: controls.requireDispatchInspection, canSignOff,
    lines: dc.lines.map((l) => ({
      id: l.id, itemId: l.itemId, itemCode: l.item.code, itemName: l.item.name, uom: l.item.uom?.code ?? "", qty: n(l.qty),
      acceptedQty: l.acceptedQty === null ? null : n(l.acceptedQty), rejectedQty: n(l.rejectedQty), rejectionNotes: l.rejectionNotes,
    })),
    qualityChecks: qcs.map((q) => ({ ...q, acceptedQty: q.acceptedQty === null ? null : n(q.acceptedQty), rejectedQty: q.rejectedQty === null ? null : n(q.rejectedQty) })),
  });
}

/**
 * POST /dispatch/:id/inspection {lines[{lineId, accepted, rejected, notes}], remarks?} (QC_SIGNOFF).
 * Every line: accepted + rejected = challan qty, notes when anything is rejected. All rejected →
 * the challan is cancelled; otherwise each line ships its accepted quantity. Decides the
 * PRE_DISPATCH QC (raised now when missing) and posts its disposition.
 */
export async function recordDispatchInspection(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const parsed = inspectionSchema.safeParse(body);
  if (!parsed.success) return bad(parsed.error.issues[0]?.message ? `Inspection: ${parsed.error.issues[0].message}` : "Enter accepted and rejected quantities for every line", 422);
  await assertGrant(user, "QC_SIGNOFF", prisma);
  const input = parsed.data;
  const out = await prisma.$transaction(async (tx) => {
    const dc = await tx.dispatchChallan.findUnique({ where: { id }, select: { id: true, number: true, date: true, status: true, notes: true, lines: { orderBy: { id: "asc" }, select: { id: true, qty: true } } } });
    if (!dc) throw new HttpError("Dispatch challan not found", 404);
    if (dc.status !== "DRAFT") throw new HttpError(`Only a draft challan can be inspected (current: ${dc.status})`, 409);
    const given = new Map<number, (typeof input.lines)[number]>();
    for (const l of input.lines) {
      if (given.has(l.lineId)) throw new HttpError(`Line #${l.lineId} appears twice in the inspection`, 422);
      if (!dc.lines.some((x) => x.id === l.lineId)) throw new HttpError(`Line #${l.lineId} is not on ${dc.number}`, 422);
      given.set(l.lineId, l);
    }
    let accepted = 0;
    let rejected = 0;
    const plan = dc.lines.map((line, i) => {
      const g = given.get(line.id);
      if (!g) throw new HttpError(`Record the inspection of every line (line ${i + 1} is missing)`, 422);
      const qty = r3(n(line.qty));
      const a = r3(g.accepted);
      const r = r3(g.rejected);
      if (Math.abs(a + r - qty) > EPS) throw new HttpError(`Line ${i + 1}: accepted ${a} + rejected ${r} must equal the challan quantity ${qty}`, 422);
      const notes = g.notes?.trim() || null;
      if (r > 0 && !notes) throw new HttpError(`Line ${i + 1}: give the reason for the rejected quantity`, 422);
      accepted = r3(accepted + a);
      rejected = r3(rejected + r);
      return { id: line.id, qty, accepted: a, rejected: r, notes };
    });
    const allRejected = accepted <= EPS;

    let qc = await tx.qualityCheck.findFirst({
      where: { dispatchId: dc.id, stage: "PRE_DISPATCH" },
      orderBy: { id: "desc" },
      select: { id: true, number: true, result: true, inspectedQty: true, acceptedQty: true, rejectedQty: true, dispositionPostedAt: true },
    });
    if (qc?.dispositionPostedAt) throw new HttpError(`Inspection ${qc.number} is already recorded for ${dc.number}`, 409);
    if (!qc) {
      const { createGateCheck } = await import("@/lib/qcGate");
      const made = await createGateCheck(tx, { stage: "PRE_DISPATCH", refType: "DISPATCH", refNo: dc.number, dispatchId: dc.id, date: dc.date, inspectedQty: r3(accepted + rejected) }, user);
      qc = { id: made.id, number: made.number, result: "PENDING", inspectedQty: null, acceptedQty: null, rejectedQty: null, dispositionPostedAt: null };
    }
    if (qc.result !== "PENDING") {
      // Decided on the quality screen without the per-line split: the split must match its totals
      // (a result without quantities: PASS = all inspected accepted, FAIL = all rejected, as decidedQuantities).
      const inspected = qc.inspectedQty === null ? null : r3(n(qc.inspectedQty));
      const qa = qc.acceptedQty !== null ? r3(n(qc.acceptedQty)) : qc.result === "PASS" ? inspected ?? accepted : 0;
      const qr = qc.rejectedQty !== null ? r3(n(qc.rejectedQty)) : qc.result === "FAIL" ? inspected ?? rejected : 0;
      if (Math.abs(qa - accepted) > EPS || Math.abs(qr - rejected) > EPS) {
        throw new HttpError(`${qc.number} was decided as ${qa} accepted / ${qr} rejected — the per-line split must add up to that`, 422);
      }
    } else {
      // inspectionStartedAt is kept when the inspection was started on the quality screen
      // (finalizeGateDecisionTx below stamps it when missing).
      const claim = await tx.qualityCheck.updateMany({
        where: { id: qc.id, result: "PENDING" },
        data: {
          result: rejected > 0 ? "FAIL" : "PASS",
          inspectedQty: r3(accepted + rejected), acceptedQty: accepted, rejectedQty: rejected,
          inspector: user.name, inspectorId: user.id,
          ...(input.remarks ? { remarks: input.remarks } : {}),
        },
      });
      if (claim.count !== 1) throw new HttpError("The inspection changed while saving — refresh and try again", 409);
    }
    // Claim the draft first: a challan dispatched or cancelled meanwhile keeps its lines.
    const draft = await tx.dispatchChallan.updateMany({ where: { id: dc.id, status: "DRAFT" }, data: { inspectedById: user.id, inspectedAt: new Date() } });
    if (draft.count !== 1) throw new HttpError(`${dc.number} changed while the inspection was being saved — refresh and try again`, 409);
    for (const p of plan) {
      await tx.dispatchLine.update({
        where: { id: p.id },
        data: { acceptedQty: p.accepted, rejectedQty: p.rejected, rejectionNotes: p.notes, ...(allRejected ? {} : { qty: p.accepted }) },
      });
    }
    const { finalizeGateDecisionTx } = await import("@/lib/qcGate");
    const { outcome } = await finalizeGateDecisionTx(tx, qc.id, {}, user);
    if (outcome.status === "PENDING") throw new HttpError(outcome.reason, 409);
    await audit(user.email, "INSPECT", "DispatchChallan", dc.id, tx, {
      userId: user.id,
      details: { number: dc.number, qualityCheck: qc.number, accepted, rejected, cancelled: allRejected, lines: plan },
    });
    const after = await tx.dispatchChallan.findUnique({ where: { id: dc.id }, select: { status: true } });
    return { qualityCheckId: qc.id, qualityCheck: qc.number, accepted, rejected, status: after?.status ?? dc.status };
  });
  return ok({ id, ...out });
}
