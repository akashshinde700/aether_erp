import type { SessionUser } from "../../../src/lib/auth";
import { businessDay } from "../../../src/lib/format";
import { createVendorBillTx, grnLineBilling, postVendorBillTx } from "../../../src/server/api/apMatch";
import type { SeedCtx } from "../types";

const DAY = 86_400_000;
/** Dates here are UTC midnights of IST days (businessDay), so the ISO day is the IST calendar day. */
const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Round 3 · B3 apMatch demo row (fictional data): one vendor bill matched line by line to both lines
 * of the round-1 seed's first accepted, unbilled receipt (GRN-YY-00001, two round bars), carrying a
 * supplier invoice number, and posted — written through the same transaction functions the API uses,
 * so the qtyBilled claims, the GRN Clearing journal and the audit rows match what the app writes.
 * The bill rates equal the GRN rates, so the three-way match is clean.
 *
 * Idempotent: skipped when any bill (live or cancelled) already references those GRN lines, or a live
 * bill is linked to the whole GRN.
 */
export async function seedR3ApMatch(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  const managerId = ctx.users["manager@shreeforge.example.com"];
  if (!managerId) return;
  const u = await prisma.user.findUnique({ where: { id: managerId }, select: { id: true, email: true, name: true, role: true, departmentId: true, isActive: true } });
  if (!u || !u.isActive) return;
  const manager: SessionUser = { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };

  const select = {
    id: true, number: true, date: true, partyId: true,
    lines: { orderBy: { id: "asc" as const }, select: { id: true, qtyAccepted: true, qtyBilled: true } },
  };
  const grn = await prisma.gRN.findFirst({ where: { number: `GRN-${YY}-00001`, status: "ACCEPTED" }, select });
  if (!grn) return;
  // What the API would let us bill: accepted − returned − billed − held on draft bills.
  const billing = await grnLineBilling(prisma, grn.lines.map((l) => l.id));
  const open = grn.lines
    .map((l) => ({ id: l.id, qty: billing.get(l.id)?.billable ?? 0 }))
    .filter((l) => l.qty > 0.0005)
    .slice(0, 2);
  if (open.length < 2) return;
  const [taken, wholeBill] = await Promise.all([
    prisma.vendorBillLine.count({ where: { grnLineId: { in: grn.lines.map((l) => l.id) } } }),
    prisma.vendorBill.count({ where: { grnId: grn.id, status: { not: "CANCELLED" } } }),
  ]);
  if (taken || wholeBill) return;

  // Supplier invoice dated three days after the receipt, booked the day after it arrived.
  const today = businessDay().getTime();
  const invoiceDay = new Date(Math.min(grn.date.getTime() + 3 * DAY, today));
  const billDay = new Date(Math.min(grn.date.getTime() + 4 * DAY, today));
  const party = await prisma.party.findUnique({ where: { id: grn.partyId }, select: { creditDays: true } });
  const dueDay = new Date(billDay.getTime() + (party?.creditDays ?? 30) * DAY);

  await prisma.$transaction(async (tx) => {
    const bill = await createVendorBillTx(tx, {
      partyId: grn.partyId,
      date: iso(billDay),
      dueDate: iso(dueDay),
      supplierInvoiceNo: `MMA/${YY}-${String(Number(YY) + 1).padStart(2, "0")}/0418`,
      supplierInvoiceDate: iso(invoiceDay),
      notes: `Matched line by line to ${grn.number} (three-way match demo)`,
      lines: open.map((l) => ({ grnLineId: l.id, qty: l.qty })),
    }, manager);
    await postVendorBillTx(tx, bill.id, {}, manager);
  }, { timeout: 60_000, maxWait: 30_000 });
}
