import type { AdvanceDirection, Prisma } from "@prisma/client";
import type { SessionUser } from "../../src/lib/auth";
import { ACC, autoJournalVendorBill, ensureAccounts } from "../../src/lib/journal";
import { nextNumber } from "../../src/lib/numbering";
import { businessDay } from "../../src/lib/format";
import { OPEN_INVOICE_STATUSES, invoiceOutstanding } from "../../src/lib/invoice";
import { money2, type AdvanceMode } from "../../src/lib/advances";
import {
  adjustAdvanceTx, cancelAdvanceTx, createAdvanceTx, refundAdvanceTx, type AdvanceAllocationInput,
} from "../../src/server/api/advances";
import type { SeedCtx } from "./types";

/*
 * Party advance demo data, written through the real advance logic (src/server/api/advances.ts) so
 * the Payment documents, journals, invoice / bill settlements, statuses and ADV / PAY / JE numbers
 * are exactly what the app writes. Fictional parties from the core seed; dates line up with the
 * core seed's orders and invoices (November–December 2026).
 *
 *   Customers                                                   Suppliers
 *   C-0007  ₹10,000 UPI vs SO, adjusted on its invoice  ADJUSTED   S-0002  ₹20,000 vs PO (part received)   OPEN
 *   C-0008  ₹15,000 bank vs confirmed SO                OPEN       S-0004  ₹40,000, adjusted on a bill     ADJUSTED
 *   C-0012  ₹25,000 cheque, ₹20,000 set off overdue inv PARTIAL    S-0005  ₹30,000, refunded by supplier   REFUNDED
 *   C-0016  ₹8,000 cash, refunded                       REFUNDED
 *   C-0010  ₹12,000 duplicate entry                     CANCELLED
 *   (+ one advance against a proforma invoice when the proforma seed requested one)
 */

type Tx = Prisma.TransactionClient;

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const at = (iso: string, hhmm = "11:00") => new Date(`${iso}T${hhmm}:00+05:30`);
const isoOf = (d: Date) => d.toISOString().slice(0, 10);

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser | null> {
  const u = await ctx.prisma.user.findUnique({ where: { email } });
  return u ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null } : null;
}

/** Audit rows and timestamps carry the business date rather than the moment the seed ran. */
async function backdate(tx: Tx, advanceId: number, events: Partial<Record<"CREATE" | "ADJUST" | "REFUND" | "CANCEL", string>>) {
  for (const [action, iso] of Object.entries(events)) {
    if (iso) await tx.auditLog.updateMany({ where: { entity: "PartyAdvance", entityId: advanceId, action }, data: { createdAt: at(iso, action === "CREATE" ? "11:00" : "15:30") } });
  }
  if (events.CREATE) {
    await tx.partyAdvance.update({ where: { id: advanceId }, data: { createdAt: at(events.CREATE) } });
    await tx.advanceAdjustment.updateMany({ where: { advanceId }, data: { createdAt: at(events.ADJUST ?? events.CREATE, "15:30") } });
    await tx.advanceRefund.updateMany({ where: { advanceId }, data: { createdAt: at(events.REFUND ?? events.CREATE, "15:30") } });
  }
  if (events.ADJUST) {
    // The invoices / bills this advance settled log an ADVANCE_ADJUST row too.
    const docs = await tx.advanceAdjustment.findMany({ where: { advanceId }, select: { invoiceId: true, vendorBillId: true } });
    const ids = (pick: (d: (typeof docs)[number]) => number | null) => docs.map(pick).filter((x): x is number => x !== null);
    const when = { createdAt: at(events.ADJUST, "15:30") };
    const invoiceIds = ids((d) => d.invoiceId);
    const billIds = ids((d) => d.vendorBillId);
    if (invoiceIds.length) await tx.auditLog.updateMany({ where: { action: "ADVANCE_ADJUST", entity: "SalesInvoice", entityId: { in: invoiceIds } }, data: when });
    if (billIds.length) await tx.auditLog.updateMany({ where: { action: "ADVANCE_ADJUST", entity: "VendorBill", entityId: { in: billIds } }, data: when });
  }
}

type Spec = {
  direction: AdvanceDirection;
  partyId: number;
  date: string;
  amount: number;
  mode: AdvanceMode;
  reference: string | null;
  notes: string;
  salesOrderId?: number | null;
  purchaseOrderId?: number | null;
  proformaInvoiceId?: number | null;
};

export async function seedAdvances(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  await ensureAccounts([ACC.CustomerAdvances, ACC.SupplierAdvances], prisma);
  if (await prisma.partyAdvance.count()) return;
  const staff = await sessionUser(ctx, "staff@shreeforge.example.com");
  if (!staff) {
    console.warn("seedAdvances: staff user missing — demo advances skipped");
    return;
  }
  // Validations compare against "today"; the demo dates are fixed, so never treat them as future.
  const today = new Date(Math.max(businessDay().getTime(), day("2026-12-20").getTime()));
  const party = (code: string) => ctx.partyIds[code] ?? 0;

  const create = (tx: Tx, s: Spec) => createAdvanceTx(tx, {
    direction: s.direction,
    partyId: s.partyId,
    date: day(s.date),
    amount: s.amount,
    mode: s.mode,
    reference: s.reference,
    salesOrderId: s.salesOrderId ?? null,
    purchaseOrderId: s.purchaseOrderId ?? null,
    proformaInvoiceId: s.proformaInvoiceId ?? null,
    notes: s.notes,
  }, staff);
  const adjust = (tx: Tx, id: number, date: string, allocations: AdvanceAllocationInput[], notes: string | null = null) =>
    adjustAdvanceTx(tx, id, { date: day(date), notes, allocations }, staff, today);

  /** One scenario per transaction; a scenario whose core data is missing is skipped with a warning. */
  async function scenario(label: string, run: (tx: Tx) => Promise<void>) {
    try {
      await prisma.$transaction(run, { timeout: 30_000 });
    } catch (e) {
      console.warn(`seedAdvances: ${label} skipped — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const salesOrderOf = (partyId: number, status: "PROCESSING" | "CONFIRMED" | "DRAFT") =>
    prisma.salesOrder.findFirst({ where: { partyId, status }, orderBy: { id: "asc" }, select: { id: true } });

  // ── C-0007 Siddhi Steel Traders: advance with the order, adjusted when the invoice went out ──
  if (party("C-0007")) {
    const so = await salesOrderOf(party("C-0007"), "PROCESSING");
    const inv = await prisma.salesInvoice.findFirst({
      where: { partyId: party("C-0007"), status: { in: OPEN_INVOICE_STATUSES }, date: { gte: day("2026-11-21"), lte: day("2026-11-23") } },
      orderBy: { id: "asc" },
    });
    await scenario("C-0007 adjusted advance", async (tx) => {
      const a = await create(tx, {
        direction: "RECEIVED", partyId: party("C-0007"), date: "2026-11-21", amount: 10000, mode: "UPI", reference: "UPI 633412907781",
        salesOrderId: so?.id, notes: "Advance with the order for 30 stud bolt kits",
      });
      if (inv && invoiceOutstanding(inv) >= 10000) {
        await adjust(tx, a.id, "2026-11-23", [{ invoiceId: inv.id, vendorBillId: null, amount: 10000 }], "Adjusted when the invoice was issued");
        await backdate(tx, a.id, { CREATE: "2026-11-21", ADJUST: "2026-11-23" });
      } else {
        await backdate(tx, a.id, { CREATE: "2026-11-21" });
      }
    });
  }

  // ── C-0008 Anand Marine Engineering: advance against a confirmed order, still open ──
  if (party("C-0008")) {
    const so = await salesOrderOf(party("C-0008"), "CONFIRMED");
    await scenario("C-0008 open advance", async (tx) => {
      const a = await create(tx, {
        direction: "RECEIVED", partyId: party("C-0008"), date: "2026-11-30", amount: 15000, mode: "BANK", reference: "NEFT DMCC226113000417",
        salesOrderId: so?.id, notes: "35% advance on the gear blank order as per their PO terms",
      });
      await backdate(tx, a.id, { CREATE: "2026-11-30" });
    });
  }

  // ── C-0012 Mumbai Port Fabricators: cheque advance, part set off against the overdue invoice ──
  if (party("C-0012")) {
    const so = await salesOrderOf(party("C-0012"), "DRAFT");
    const overdue = await prisma.salesInvoice.findFirst({
      where: { partyId: party("C-0012"), status: { in: OPEN_INVOICE_STATUSES } },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    });
    await scenario("C-0012 partly adjusted advance", async (tx) => {
      const a = await create(tx, {
        direction: "RECEIVED", partyId: party("C-0012"), date: "2026-12-13", amount: 25000, mode: "CHEQUE", reference: "Chq 004512 / Western Ghats Demo Bank, Fort",
        salesOrderId: so?.id, notes: "Advance for the flange order — cheque deposited the same day",
      });
      if (overdue && invoiceOutstanding(overdue) >= 20000 && isoOf(overdue.date) <= "2026-12-15") {
        await adjust(tx, a.id, "2026-12-15", [{ invoiceId: overdue.id, vendorBillId: null, amount: 20000 }], "Customer asked to set ₹20,000 against the overdue invoice");
        await backdate(tx, a.id, { CREATE: "2026-12-13", ADJUST: "2026-12-15" });
      } else {
        await backdate(tx, a.id, { CREATE: "2026-12-13" });
      }
    });
  }

  // ── C-0016 Aurangabad Auto Ancillaries: cash advance, order dropped, refunded by bank ──
  if (party("C-0016")) {
    await scenario("C-0016 refunded advance", async (tx) => {
      const a = await create(tx, {
        direction: "RECEIVED", partyId: party("C-0016"), date: "2026-12-05", amount: 8000, mode: "CASH", reference: "Cash receipt CR-118",
        notes: "Token advance for sample machining",
      });
      await refundAdvanceTx(tx, a.id, { date: day("2026-12-12"), amount: 8000, mode: "BANK", reference: "NEFT DEMON26121200871", notes: "Order dropped by the customer" }, staff, today);
      await backdate(tx, a.id, { CREATE: "2026-12-05", REFUND: "2026-12-12" });
    });
  }

  // ── C-0010 Shakti Gearboxes: entered twice by mistake, cancelled the next day ──
  if (party("C-0010")) {
    await scenario("C-0010 cancelled advance", async (tx) => {
      const a = await create(tx, {
        direction: "RECEIVED", partyId: party("C-0010"), date: "2026-12-08", amount: 12000, mode: "BANK", reference: "NEFT DMMM226120800193",
        notes: "Advance for the next flange batch",
      });
      await cancelAdvanceTx(tx, a.id, { reason: "Duplicate entry — the same NEFT was already recorded as a receipt against the invoice" }, staff, day("2026-12-09"));
      await backdate(tx, a.id, { CREATE: "2026-12-08", CANCEL: "2026-12-09" });
    });
  }

  // ── Advance against a proforma invoice that asked for one (when the proforma seed made one) ──
  {
    const pi = await prisma.proformaInvoice.findFirst({
      where: { status: { in: ["SENT", "ACCEPTED"] }, advanceRequestedAmount: { gt: 0 }, advances: { none: {} } },
      orderBy: { id: "asc" },
      include: { party: { select: { type: true, isActive: true } } },
    });
    if (pi && pi.party.isActive && pi.party.type !== "SUPPLIER" && pi.date.getTime() <= today.getTime()) {
      const requested = money2(Math.min(Number(pi.advanceRequestedAmount), Number(pi.total) || Number(pi.advanceRequestedAmount)));
      // Received two days after the proforma went out (never later than today).
      const date = isoOf(new Date(Math.max(pi.date.getTime(), Math.min(pi.date.getTime() + 2 * 86_400_000, businessDay().getTime()))));
      if (requested > 0) {
        await scenario("proforma advance", async (tx) => {
          const a = await create(tx, {
            direction: "RECEIVED", partyId: pi.partyId, date, amount: requested, mode: "BANK", reference: "RTGS DEMOR52026120400212",
            proformaInvoiceId: pi.id, salesOrderId: pi.salesOrderId, notes: `Advance requested on proforma ${pi.number}`,
          });
          await backdate(tx, a.id, { CREATE: date });
        });
      }
    }
  }

  // ── S-0002 Jejuri Steel Distribution: advance against the part-received pipe order ──
  if (party("S-0002")) {
    const po = await prisma.purchaseOrder.findFirst({
      where: { partyId: party("S-0002"), status: { in: ["APPROVED", "PARTIALLY_RECEIVED", "RECEIVED"] } },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    await scenario("S-0002 open advance", async (tx) => {
      const a = await create(tx, {
        direction: "PAID", partyId: party("S-0002"), date: "2026-11-12", amount: 20000, mode: "BANK", reference: "RTGS DEMOR52026111200381",
        purchaseOrderId: po?.id, notes: "Advance to release the SS pipe lot",
      });
      await backdate(tx, a.id, { CREATE: "2026-11-12" });
    });
  }

  // ── S-0004 Venkateswara Steels: advance, then their bill arrives and the advance is set off ──
  if (party("S-0004")) {
    await scenario("S-0004 adjusted advance", async (tx) => {
      const a = await create(tx, {
        direction: "PAID", partyId: party("S-0004"), date: "2026-12-01", amount: 40000, mode: "BANK", reference: "NEFT DEMON26120100455",
        notes: "Mill booking advance for SS-316 bar off-cuts",
      });
      const number = await nextNumber("VB", tx);
      const bill = await tx.vendorBill.create({
        data: {
          number,
          date: day("2026-12-10"),
          dueDate: day("2027-01-09"),
          partyId: party("S-0004"),
          status: "POSTED",
          subtotal: 50000,
          gstTotal: 9000,
          total: 59000,
          notes: "SS-316 bar off-cuts for trial jobs (their invoice VS/2026/1187)",
          lines: { create: [{ description: "SS-316 bar off-cuts, 40 mm — 125 kg", qty: 125, rate: 400, amount: 50000, gstRate: 18 }] },
        },
      });
      await autoJournalVendorBill({ number, date: day("2026-12-10"), subtotal: 50000, gstTotal: 9000, total: 59000 }, tx);
      await adjust(tx, a.id, "2026-12-11", [{ invoiceId: null, vendorBillId: bill.id, amount: 40000 }], "Advance set off against the bill");
      await tx.auditLog.create({ data: { userEmail: staff.email, action: "POST", entity: "VendorBill", entityId: bill.id, createdAt: at("2026-12-10", "12:00") } });
      await backdate(tx, a.id, { CREATE: "2026-12-01", ADJUST: "2026-12-11" });
    });
  }

  // ── S-0005 Kundalika Ispat: the mill could not supply and returned the advance ──
  if (party("S-0005")) {
    await scenario("S-0005 refunded advance", async (tx) => {
      const a = await create(tx, {
        direction: "PAID", partyId: party("S-0005"), date: "2026-12-02", amount: 30000, mode: "BANK", reference: "RTGS DEMOR52026120200118",
        notes: "Advance for EN19 bar booking",
      });
      await refundAdvanceTx(tx, a.id, { date: day("2026-12-16"), amount: 30000, mode: "BANK", reference: "RTGS DMWGR52026121600077", notes: "Mill could not roll the size this month" }, staff, today);
      await backdate(tx, a.id, { CREATE: "2026-12-02", REFUND: "2026-12-16" });
    });
  }
}
