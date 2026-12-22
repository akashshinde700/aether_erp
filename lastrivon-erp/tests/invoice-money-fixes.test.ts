import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { effectiveInvoiceStatus } from "../src/lib/invoice";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok<T = Json>(result: CallResult): T {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body as T;
}
function rejected(result: CallResult, status?: number): void {
  if (status) assert.equal(result.status, status, JSON.stringify(result.body));
  else assert.ok(result.status >= 400, `Expected rejection: ${JSON.stringify(result.body)}`);
  assert.ok(result.body.error, "Expected a useful domain error");
}

const admin: SessionUser = { id: 1, email: "money-admin@test", name: "Money Admin", role: "ADMIN" };

it("quotation GST, credit-day due dates, vendor-bill payment links and OVERDUE are derived correctly", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { recalcInvoiceStatus } = await import("../src/server/api/helpers");
    const { listResource } = await import("../src/server/api/masters");
    const { runReminderEngine } = await import("../src/server/api/misc");
    const date = new Date("2026-12-10T00:00:00.000Z");
    await prisma.company.create({ data: { name: "Money Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const customer = await prisma.party.create({ data: { code: "M-CUS", name: "Money Customer", type: "CUSTOMER", stateCode: 27 } });
    const net15 = await prisma.party.create({ data: { code: "NET15", name: "Net 15", type: "CUSTOMER", stateCode: 27, creditDays: 15 } });
    const cash = await prisma.party.create({ data: { code: "CASH", name: "Cash Customer", type: "CUSTOMER", stateCode: 27, creditDays: 0 } });
    const item = await prisma.item.create({ data: { code: "M-ITEM", name: "Priced at 12", type: "FINISHED", gstRate: 12, saleRate: 100 } });
    for (const [code, name, type] of [
      ["1200", "Bank", "ASSET"], ["2100", "Creditors", "LIABILITY"],
    ] as const) await prisma.account.create({ data: { code, name, type } });

    // ── Finding 1: quotation lines keep the GST rate they were priced at ──
    const qtn = ok<{ id: number }>(await call(createDoc("quotations", {
      partyId: customer.id, date,
      lines: [{ itemId: item.id, description: "Priced at 12", qty: 10, rate: 100, gstRate: 12 }],
    }, admin)));
    const stored = await prisma.quotation.findUniqueOrThrow({ where: { id: qtn.id }, include: { lines: true } });
    assert.equal(Number(stored.lines[0].gstRate), 12, "quotation line persists its GST rate");
    assert.equal(Number(stored.cgst), 60);

    // The item master changes after the quote was priced.
    await prisma.item.update({ where: { id: item.id }, data: { gstRate: 18 } });
    const converted = ok<{ id: number }>(await call(runAction("quotations", qtn.id, "convert", undefined, {}, admin)));
    const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: converted.id }, include: { lines: true } });
    assert.equal(Number(order.lines[0].gstRate), 12, "converted sales order line keeps the quoted GST rate");
    assert.equal(Number(order.cgst), 60, "CGST is recomputed at the quoted rate, not the changed item rate");
    assert.equal(Number(order.sgst), 60);
    assert.equal(Number(order.total), 1120);

    // A quotation with a free-text line cannot be converted (SalesOrderLine needs an item).
    const freeQuote = ok<{ id: number }>(await call(createDoc("quotations", {
      partyId: customer.id, date,
      lines: [{ description: "Custom fabrication job", qty: 1, rate: 500 }],
    }, admin)));
    rejected(await call(runAction("quotations", freeQuote.id, "convert", undefined, {}, admin)), 422);
    assert.equal((await prisma.quotation.findUniqueOrThrow({ where: { id: freeQuote.id } })).status, "SENT",
      "a rejected conversion rolls back the CONVERTED claim");

    // ── Finding 5: due date defaults from credit days, explicit date wins ──
    const invLines = [{ itemId: item.id, description: "Priced at 12", qty: 1, rate: 100, gstRate: 18 }];
    const defaulted = ok<{ id: number }>(await call(createDoc("invoices", { partyId: net15.id, date, lines: invLines }, admin)));
    assert.equal(
      (await prisma.salesInvoice.findUniqueOrThrow({ where: { id: defaulted.id } })).dueDate?.toISOString().slice(0, 10),
      "2026-12-25", "date + creditDays",
    );
    const explicit = ok<{ id: number }>(await call(createDoc("invoices", {
      partyId: net15.id, date, dueDate: new Date("2026-12-15T00:00:00.000Z"), lines: invLines,
    }, admin)));
    assert.equal(
      (await prisma.salesInvoice.findUniqueOrThrow({ where: { id: explicit.id } })).dueDate?.toISOString().slice(0, 10),
      "2026-12-15",
    );
    const noCredit = ok<{ id: number }>(await call(createDoc("invoices", { partyId: cash.id, date, lines: invLines }, admin)));
    assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: noCredit.id } })).dueDate, null);

    // ── Finding 3: vendor-bill payments link back to the bill ──
    const supplier = await prisma.party.create({ data: { code: "VB-SUP", name: "Bill Supplier", type: "SUPPLIER" } });
    const bill = await prisma.vendorBill.create({
      data: { number: "VB-MONEY-1", date, partyId: supplier.id, status: "POSTED", subtotal: 1000, gstTotal: 0, total: 1000 },
    });
    ok(await call(runAction("vendor-bills", bill.id, "pay", undefined, { amount: 400, mode: "BANK" }, admin)));
    const payment = await prisma.payment.findFirstOrThrow({ where: { vendorBillId: bill.id }, include: { vendorBill: true } });
    assert.equal(payment.direction, "PAYMENT");
    assert.equal(payment.partyId, supplier.id);
    assert.equal(Number(payment.amount), 400);
    assert.ok(payment.createdAt instanceof Date, "Payment.createdAt is populated");
    assert.equal(payment.vendorBill?.number, "VB-MONEY-1");
    const updatedBill = await prisma.vendorBill.findUniqueOrThrow({ where: { id: bill.id } });
    assert.equal(Number(updatedBill.amountPaid), 400);
    assert.equal(updatedBill.status, "PARTIALLY_PAID");
    const listedPayments = ok<Json[]>(await call(listResource("payments", admin)));
    assert.equal(listedPayments.length, 1);
    assert.equal(listedPayments[0].vendorBillId, bill.id);
    assert.equal(listedPayments[0].vendorBill.number, "VB-MONEY-1");

    // ── Finding 2: OVERDUE from a lapsed due date (read path, recalc, sweep) ──
    const past = new Date("2026-01-01T00:00:00.000Z");
    const future = new Date(Date.now() + 86_400_000);
    assert.equal(effectiveInvoiceStatus({ status: "ISSUED", dueDate: past }), "OVERDUE");
    assert.equal(effectiveInvoiceStatus({ status: "PARTIALLY_PAID", dueDate: past }), "OVERDUE");
    assert.equal(effectiveInvoiceStatus({ status: "ISSUED", dueDate: future }), "ISSUED");
    assert.equal(effectiveInvoiceStatus({ status: "ISSUED", dueDate: null }), "ISSUED");
    assert.equal(effectiveInvoiceStatus({ status: "PAID", dueDate: past }), "PAID");
    assert.equal(effectiveInvoiceStatus({ status: "PARTIALLY_RETURNED", dueDate: past }), "PARTIALLY_RETURNED");

    const stale = await prisma.salesInvoice.create({
      data: { number: "INV-OVD-STALE", date: past, dueDate: past, partyId: customer.id, status: "ISSUED", subtotal: 100, total: 100 },
    });
    const listedInvoices = ok<Json[]>(await call(listResource("invoices", admin)));
    assert.equal(listedInvoices.find((row) => row.id === stale.id)?.status, "OVERDUE");
    assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: stale.id } })).status, "ISSUED",
      "read path must not mutate the stored status");

    await runReminderEngine(new Date());
    assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: stale.id } })).status, "OVERDUE",
      "the reminder sweep persists OVERDUE");

    const partial = await prisma.salesInvoice.create({
      data: {
        number: "INV-OVD-PART", date: past, dueDate: past, partyId: customer.id, status: "PARTIALLY_PAID",
        subtotal: 100, total: 100, amountPaid: 40,
        payments: { create: { date: past, amount: 40, mode: "BANK" } },
      },
    });
    await recalcInvoiceStatus(partial.id, prisma);
    const recalculated = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: partial.id } });
    assert.equal(recalculated.status, "OVERDUE", "partly paid but past due is OVERDUE");
    assert.equal(Number(recalculated.amountPaid), 40);
  } finally {
    await db.cleanup();
  }
});
