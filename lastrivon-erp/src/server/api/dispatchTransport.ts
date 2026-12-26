/**
 * Round 6 · sales documents: transport details and the ship-to address of a dispatch challan.
 *
 *  - dispatchTransportFields(body, party): transporterName / lrNo / lrDate from a create body;
 *    the transporter defaults to Party.transporterName; an LR date without an LR number is dropped.
 *  - defaultShipToAddressId(db, ...): the challan's ship-to — the one given, else the invoice's,
 *    else the sales order's (only when it belongs to the dispatch party).
 *  - updateDispatchTransport: POST /dispatch/:id/transport {transporterName, lrNo, lrDate,
 *    shipToAddressId} (dispatch write, actions.ts "dispatch/transport"), on any challan that is not
 *    cancelled (the LR number often arrives after the goods left). Audited with the field diff.
 */
import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok, optionalDate, str } from "@/lib/api";
import { resolveShipToAddressId } from "./partyAddresses";

export type DispatchTransport = { transporterName: string | null; lrNo: string | null; lrDate: Date | null };

function textOf(raw: unknown, max: number, label: string): string | null {
  const s = str(raw);
  if (s.length > max) throw new HttpError(`${label} must be at most ${max} characters`, 422);
  return s || null;
}

/** Transport fields of a body; the transporter falls back to the party's preferred one. */
export function dispatchTransportFields(body: Record<string, unknown>, party?: { transporterName: string | null } | null): DispatchTransport {
  const transporterName = textOf(body.transporterName, 100, "Transporter name") ?? (party?.transporterName?.trim() || null);
  const lrNo = textOf(body.lrNo, 30, "LR number");
  let lrDate: Date | null;
  try {
    lrDate = optionalDate(body.lrDate);
  } catch {
    throw new HttpError("Invalid LR date", 422);
  }
  // The create form always posts a date: without an LR number there is no LR date.
  return { transporterName, lrNo, lrDate: lrNo ? lrDate : null };
}

/**
 * The challan's ship-to address: the one in the body (must be an active address of the dispatch
 * party, 422 otherwise), else the linked invoice's, else the sales order's — a default is used only
 * when it is an active address of the dispatch party. Null: ship to the billing address.
 */
export async function defaultShipToAddressId(
  db: DbClient,
  raw: unknown,
  partyId: number,
  invoiceId: number | null,
  salesOrderId: number | null,
): Promise<number | null> {
  if (raw !== undefined && raw !== null && raw !== "") return resolveShipToAddressId(db, raw, partyId);
  const candidates: (number | null | undefined)[] = [];
  if (invoiceId) candidates.push((await db.salesInvoice.findUnique({ where: { id: invoiceId }, select: { shipToAddressId: true } }))?.shipToAddressId);
  if (salesOrderId) candidates.push((await db.salesOrder.findUnique({ where: { id: salesOrderId }, select: { shipToAddressId: true } }))?.shipToAddressId);
  for (const id of candidates) {
    if (!id) continue;
    const a = await db.partyAddress.findUnique({ where: { id }, select: { partyId: true, isActive: true } });
    if (a && a.partyId === partyId && a.isActive) return id;
  }
  return null;
}

/** POST /dispatch/:id/transport */
export async function updateDispatchTransport(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    const dc = await tx.dispatchChallan.findUnique({
      where: { id },
      select: { id: true, number: true, status: true, partyId: true, transporterName: true, lrNo: true, lrDate: true, shipToAddressId: true },
    });
    if (!dc) throw new HttpError("Dispatch challan not found", 404);
    if (dc.status === "CANCELLED") throw new HttpError(`Dispatch challan ${dc.number} is cancelled`, 409);
    const data: Prisma.DispatchChallanUncheckedUpdateInput = {};
    if (body.transporterName !== undefined) data.transporterName = textOf(body.transporterName, 100, "Transporter name");
    if (body.lrNo !== undefined) data.lrNo = textOf(body.lrNo, 30, "LR number");
    if (body.lrDate !== undefined) {
      try {
        data.lrDate = optionalDate(body.lrDate);
      } catch {
        throw new HttpError("Invalid LR date", 422);
      }
    }
    const nextLrNo = data.lrNo !== undefined ? data.lrNo : dc.lrNo;
    const nextLrDate = data.lrDate !== undefined ? data.lrDate : dc.lrDate;
    if (nextLrDate && !nextLrNo) throw new HttpError("Enter the LR number for the LR date", 422);
    if (body.shipToAddressId !== undefined) {
      data.shipToAddressId = await resolveShipToAddressId(tx, body.shipToAddressId, dc.partyId, dc.shipToAddressId);
    }
    if (!Object.keys(data).length) throw new HttpError("Nothing to update", 400);
    const row = await tx.dispatchChallan.update({
      where: { id },
      data,
      select: { transporterName: true, lrNo: true, lrDate: true, shipToAddressId: true },
    });
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    if (row.transporterName !== dc.transporterName) changed.transporterName = { from: dc.transporterName, to: row.transporterName };
    if (row.lrNo !== dc.lrNo) changed.lrNo = { from: dc.lrNo, to: row.lrNo };
    if (iso(row.lrDate) !== iso(dc.lrDate)) changed.lrDate = { from: iso(dc.lrDate), to: iso(row.lrDate) };
    if (row.shipToAddressId !== dc.shipToAddressId) changed.shipToAddressId = { from: dc.shipToAddressId, to: row.shipToAddressId };
    await audit(user.email, "TRANSPORT", "DispatchChallan", id, tx, { userId: user.id, details: changed });
    return { id, ...row, lrDate: iso(row.lrDate) };
  });
  return ok(result);
}

