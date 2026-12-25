import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Party advances, second pass: the defects found in review and the rules guarding them.
//  - dates: impossible calendar days, non-ISO text and typo years are refused (no silent roll-over)
//  - section 269ST also covers a supplier paying an advance back in cash
//  - the per-order totals the new-advance form shows (one query) stay net of refunds and cancellations
//  - the tax invoice a tagged proforma was converted into counts as the same deal
//  - the invoice / vendor bill an advance settles, or stops settling, gets its own audit row
//  - tagging an advance to an order later re-checks the order value cap
//  - a refund-only advance's stepper skips "Partially adjusted"
//  - party balances and statements agree with the advances after each action

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null> | undefined): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): string {
  assert.equal(result.status, status, JSON.stringify(result.body));
  const message = String(result.body.error ?? "");
  assert.ok(message, "a refusal says why");
  if (pattern) assert.match(message, pattern);
  return message;
}

const staff: SessionUser = { id: 4, email: "adv-review@test", name: "Advance Reviewer", role: "STAFF" };

const DAY = 86_400_000;
const round = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);

let db: TestDb;
let adv: typeof import("../src/server/api/advances");
let lib: typeof import("../src/lib/advances");
let ledgerLib: typeof import("../src/lib/partyLedger");
let today: Date;
const ago = (n: number) => new Date(today.getTime() - n * DAY);

const ids = {
  cust: 0, cust2: 0, sup: 0, custLedger: 0, supLedger: 0, custAudit: 0, supAudit: 0,
  so: 0, soCap: 0, soOther: 0, piSo: 0, piConv: 0, piCap: 0, po: 0, poCap: 0,
  invSo: 0, invPlain: 0, invConv: 0, invLedger: 0, invAudit: 0, billLedger: 0, billAudit: 0,
};

before(async () => {
  db = await setupPrismaTestDb();
  adv = await import("../src/server/api/advances");
  lib = await import("../src/lib/advances");
  ledgerLib = await import("../src/lib/partyLedger");
  const { businessDay } = await import("../src/lib/format");
  today = businessDay();
  const { prisma } = db;

  const assets = await prisma.account.create({ data: { code: "1000", name: "Assets", type: "ASSET", isGroup: true } });
  const liabilities = await prisma.account.create({ data: { code: "2000", name: "Liabilities", type: "LIABILITY", isGroup: true } });
  for (const [code, name, type, parentId] of [
    ["1005", "Cash in Hand", "ASSET", assets.id], ["1100", "Sundry Debtors", "ASSET", assets.id], ["1200", "Bank", "ASSET", assets.id],
    ["2100", "Sundry Creditors", "LIABILITY", liabilities.id],
  ] as const) await prisma.account.create({ data: { code, name, type, parentId } });

  const party = async (code: string, name: string, type: "CUSTOMER" | "SUPPLIER") =>
    (await prisma.party.create({ data: { code, name, type, stateCode: 27 } })).id;
  ids.cust = await party("T-R-C1", "Review Customer One", "CUSTOMER");
  ids.cust2 = await party("T-R-C2", "Review Customer Two", "CUSTOMER");
  ids.custLedger = await party("T-R-C3", "Ledger Customer", "CUSTOMER");
  ids.custAudit = await party("T-R-C4", "Audit Customer", "CUSTOMER");
  ids.sup = await party("T-R-S1", "Review Supplier One", "SUPPLIER");
  ids.supLedger = await party("T-R-S2", "Ledger Supplier", "SUPPLIER");
  ids.supAudit = await party("T-R-S3", "Audit Supplier", "SUPPLIER");

  const so = async (number: string, partyId: number, total: number) =>
    (await prisma.salesOrder.create({ data: { number, date: ago(20), partyId, status: "CONFIRMED", total } })).id;
  ids.so = await so("SO-R-1", ids.cust, 50000);
  ids.soCap = await so("SO-R-2", ids.cust, 10000);
  ids.soOther = await so("SO-R-3", ids.cust2, 40000);
  const pi = async (number: string, salesOrderId: number | null, total: number) =>
    (await prisma.proformaInvoice.create({ data: { number, date: ago(15), partyId: ids.cust, salesOrderId, status: "SENT", total } })).id;
  ids.piSo = await pi("PI-R-1", ids.so, 20000);
  ids.piConv = await pi("PI-R-2", null, 3000);
  ids.piCap = await pi("PI-R-3", null, 3000);
  const po = async (number: string, total: number) =>
    (await prisma.purchaseOrder.create({ data: { number, date: ago(20), partyId: ids.sup, status: "APPROVED", total } })).id;
  ids.po = await po("PO-R-1", 30000);
  ids.poCap = await po("PO-R-2", 20000);

  const farDue = new Date("2099-12-31T00:00:00.000Z");
  const invoice = async (number: string, partyId: number, total: number, salesOrderId: number | null = null) =>
    (await prisma.salesInvoice.create({ data: { number, date: ago(5), dueDate: farDue, partyId, salesOrderId, status: "ISSUED", subtotal: total, total } })).id;
  ids.invSo = await invoice("INV-R-1", ids.cust, 11800, ids.so);
  ids.invPlain = await invoice("INV-R-2", ids.cust, 2000);
  ids.invConv = await invoice("INV-R-3", ids.cust, 3000);
  ids.invLedger = await invoice("INV-R-4", ids.custLedger, 11800);
  ids.invAudit = await invoice("INV-R-5", ids.custAudit, 5000);
  const bill = async (number: string, partyId: number, subtotal: number, gstTotal: number) =>
    (await prisma.vendorBill.create({ data: { number, date: ago(5), partyId, status: "POSTED", subtotal, gstTotal, total: subtotal + gstTotal } })).id;
  ids.billLedger = await bill("VB-R-1", ids.supLedger, 20000, 3600);
  ids.billAudit = await bill("VB-R-2", ids.supAudit, 5000, 900);
});

after(async () => {
  await db?.cleanup();
});

const create = (body: Record<string, unknown>) => call(adv.createAdvance(body, staff));
const act = (id: number, action: string, body: Record<string, unknown>) => call(adv.advanceAction(id, action, body, staff));
const update = (id: number, body: Record<string, unknown>) => call(adv.updateAdvance(id, body, staff));
const advance = (id: number) => db.prisma.partyAdvance.findUniqueOrThrow({ where: { id } });

/** Captured while the ledger customer's advance was partly adjusted (checked by the next test). */
let partlyAdjusted: { closing: number; expected: number } | null = null;

describe("party advances (review)", () => {
  it("refuses impossible, non-ISO and out-of-range dates instead of rolling them over", async () => {
    const refuses = (value: string, pattern: RegExp) => assert.throws(
      () => adv.dayValue(value, "advance date"),
      (e: Json) => e.status === 422 && pattern.test(e.message),
      value,
    );
    refuses("2026-02-30", /not a calendar date/); // new Date() would silently make this 2 March
    refuses("2026-02-29", /not a calendar date/); // 2026 is not a leap year
    refuses("2026-04-31", /not a calendar date/);
    refuses("2026-13-01", /not a calendar date/);
    refuses("2026-00-10", /not a calendar date/);
    refuses("12/24/2026", /YYYY-MM-DD/); // would parse in the server's local time zone
    refuses("24-12-2026", /YYYY-MM-DD/);
    refuses("2026-1-5", /YYYY-MM-DD/);
    refuses("Dec 24 2026", /YYYY-MM-DD/);
    refuses("0202-01-05", /out of range/);
    refuses("2206-01-05", /out of range/);
    assert.equal(adv.dayValue("", "advance date"), null);
    assert.equal(adv.dayValue("2028-02-29", "advance date")?.toISOString(), "2028-02-29T00:00:00.000Z");
    // A timestamp keeps its calendar day, stored as UTC midnight like every date-only document
    assert.equal(adv.dayValue("2026-12-20T18:45:00.000Z", "advance date")?.toISOString(), "2026-12-20T00:00:00.000Z");

    const before = await db.prisma.partyAdvance.count();
    rejected(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 100, date: "2026-02-30" }), 422, /not a calendar date/);
    rejected(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 100, date: "12/01/2026" }), 422, /YYYY-MM-DD/);
    assert.equal(await db.prisma.partyAdvance.count(), before, "nothing is recorded on a bad date");
    const a = ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 500, date: iso(ago(3)) }));
    rejected(await act(a.id, "adjust", { date: "2026-13-01", invoiceId: ids.invPlain, amount: 100 }), 422, /adjustment date/);
    rejected(await act(a.id, "refund", { date: "31/12/2026", amount: 100 }), 422, /refund date/);
    const row = await advance(a.id);
    assert.equal(Number(row.adjustedAmount) + Number(row.refundedAmount), 0);
    ok(await act(a.id, "cancel", { reason: "Date checks done" }));
  });

  it("applies the section 269ST cash limit to an advance the supplier pays back in cash", async () => {
    const s = ok(await create({ direction: "PAID", partyId: ids.sup, amount: 300000, mode: "BANK", reference: "NEFT-R-1", date: iso(ago(3)) }));
    const day = iso(ago(1));
    rejected(await act(s.id, "refund", { amount: 200000, mode: "CASH", date: day }), 422, /269ST/);
    ok(await act(s.id, "refund", { amount: 150000, mode: "CASH", date: day }));
    // 1,50,000 already received in cash from this supplier that day: 50,000 more reaches the limit
    rejected(await act(s.id, "refund", { amount: 50000, mode: "CASH", date: day }), 422, /269ST/);
    ok(await act(s.id, "refund", { amount: 49999, mode: "CASH", date: day }));
    ok(await act(s.id, "refund", { amount: 50000, mode: "BANK", reference: "NEFT-R-2", date: day }));
    ok(await act(s.id, "refund", { amount: 30000, mode: "CASH", date: iso(today) }));
    const row = await advance(s.id);
    assert.equal(Number(row.refundedAmount), 279999);
    assert.equal(lib.advanceBalance(row), 20001);
    assert.equal(row.status, "OPEN");
    const refunds = await db.prisma.advanceRefund.findMany({ where: { advanceId: s.id }, include: { payment: true } });
    assert.equal(refunds.length, 4, "refused refunds leave nothing behind");
    for (const r of refunds) {
      assert.equal(r.accountCode, r.mode === "CASH" ? "1005" : "1200");
      assert.equal(r.payment?.direction, "RECEIPT");
    }
  });

  it("keeps party balances and statements equal to the advances after every action", async () => {
    const { computePartyBalances, buildPartyStatement } = ledgerLib;
    const party = (id: number) => db.prisma.party.findUniqueOrThrow({ where: { id } });
    const balances = async (id: number) => (await computePartyBalances(db.prisma, [await party(id)])).get(id)!;
    const statement = async (id: number, side: "CUSTOMER" | "SUPPLIER") => buildPartyStatement(db.prisma, await party(id), side);

    // Customer: invoice 11,800; advance 10,000 received on account
    const a = ok(await create({ direction: "RECEIVED", partyId: ids.custLedger, amount: 10000, mode: "BANK", reference: "UTR-L-1", date: iso(ago(10)) }));
    assert.equal((await balances(ids.custLedger)).receivable, 1800);
    let st = await statement(ids.custLedger, "CUSTOMER");
    assert.equal(st.closing, 1800, "an open advance is an on-account receipt");
    assert.equal(st.unapplied, 10000);

    // Part adjusted: the total owed does not move, the advance only moves onto the invoice
    ok(await act(a.id, "adjust", { invoiceId: ids.invLedger, amount: 6000 }));
    const bal = await balances(ids.custLedger);
    assert.equal(bal.receivable, 1800);
    const inv = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: ids.invLedger } });
    assert.equal(round(Number(inv.total) - Number(inv.amountPaid)) - lib.advanceBalance(await advance(a.id)), 1800, "outstanding 5,800 less 4,000 unadjusted");
    st = await statement(ids.custLedger, "CUSTOMER");
    partlyAdjusted = { closing: st.closing, expected: bal.receivable };

    // Fully adjusted: the whole receipt shows against the invoice, paired with its invoice receipts
    ok(await act(a.id, "adjust", { invoiceId: ids.invLedger, amount: 4000 }));
    assert.equal((await balances(ids.custLedger)).receivable, 1800);
    st = await statement(ids.custLedger, "CUSTOMER");
    assert.equal(st.closing, 1800);
    assert.equal(st.unapplied, 0);
    assert.ok(!st.lines.some((l) => l.ref.startsWith("Legacy receipt")), "invoice receipts pair with the advance's allocations (no double count)");
    assert.equal(round(st.lines.filter((l) => l.kind === "receipt").reduce((s, l) => s + l.credit, 0)), 10000);

    // A second advance refunded in full: receipt and refund cancel out
    const b = ok(await create({ direction: "RECEIVED", partyId: ids.custLedger, amount: 2000, mode: "UPI", reference: "UPI-L-2", date: iso(ago(4)) }));
    ok(await act(b.id, "refund", { amount: 2000, mode: "BANK", reference: "NEFT-L-3", date: iso(ago(1)) }));
    assert.equal((await advance(b.id)).status, "REFUNDED");
    assert.equal((await balances(ids.custLedger)).receivable, 1800);
    assert.equal((await statement(ids.custLedger, "CUSTOMER")).closing, 1800);

    // Supplier: bill 23,600; advance 10,000 paid, 6,000 adjusted, 1,000 refunded back
    const s = ok(await create({ direction: "PAID", partyId: ids.supLedger, amount: 10000, mode: "BANK", reference: "NEFT-L-4", date: iso(ago(8)) }));
    const supplierAt = async (payable: number) => {
      assert.equal((await balances(ids.supLedger)).payable, payable);
      assert.equal((await statement(ids.supLedger, "SUPPLIER")).closing, payable);
    };
    await supplierAt(13600);
    ok(await act(s.id, "adjust", { vendorBillId: ids.billLedger, amount: 6000 }));
    await supplierAt(13600);
    ok(await act(s.id, "refund", { amount: 1000, mode: "BANK", reference: "NEFT-L-5" }));
    await supplierAt(14600);
    const billRow = await db.prisma.vendorBill.findUniqueOrThrow({ where: { id: ids.billLedger } });
    assert.equal(round(Number(billRow.total) - Number(billRow.amountPaid)) - lib.advanceBalance(await advance(s.id)), 14600, "outstanding 17,600 less 3,000 unadjusted");
  });

  it("shows the unadjusted part of a partly adjusted customer advance on the party statement", () => {
    assert.ok(partlyAdjusted, "captured by the previous test");
    assert.equal(partlyAdjusted.closing, partlyAdjusted.expected);
  });

  it("totals the advances on each order net of refunds and cancellations", async () => {
    ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 5000, salesOrderId: ids.so }));
    ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 2000, mode: "UPI", reference: "UPI-R-2", proformaId: ids.piSo }));
    const dropped = ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 1000, salesOrderId: ids.so }));
    ok(await act(dropped.id, "cancel", { reason: "Entered twice" }));
    const part = ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 3000, salesOrderId: ids.so }));
    ok(await act(part.id, "refund", { amount: 500 }));
    ok(await create({ direction: "RECEIVED", partyId: ids.cust2, amount: 4000, salesOrderId: ids.soOther }));
    ok(await create({ direction: "PAID", partyId: ids.sup, amount: 7000, purchaseOrderId: ids.po }));

    const ctx = await adv.partyAdvanceContext("RECEIVED", ids.cust);
    assert.ok(ctx);
    const order = (kind: string, id: number) => ctx.orders.find((o) => o.kind === kind && o.id === id);
    assert.equal(order("SO", ids.so)?.advanced, 9500, "5,000 + 2,000 through its proforma + 3,000 less 500 refunded; the cancelled 1,000 is left out");
    assert.equal(order("PI", ids.piSo)?.advanced, 2000);
    assert.equal(order("PI", ids.piSo)?.salesOrderId, ids.so);
    assert.equal(order("SO", ids.soCap)?.advanced, 0);
    assert.equal(order("PI", ids.piConv)?.advanced, 0);
    assert.equal(order("SO", ids.soOther), undefined, "another customer's order is not offered");
    const other = await adv.partyAdvanceContext("RECEIVED", ids.cust2);
    assert.equal(other?.orders.find((o) => o.kind === "SO" && o.id === ids.soOther)?.advanced, 4000);
    const supplier = await adv.partyAdvanceContext("PAID", ids.sup);
    assert.equal(supplier?.orders.find((o) => o.kind === "PO" && o.id === ids.po)?.advanced, 7000);
    assert.equal(supplier?.orders.find((o) => o.kind === "PO" && o.id === ids.poCap)?.advanced, 0);
    assert.ok(supplier?.orders.every((o) => o.kind === "PO"));

    // The figure the form shows is the one the server caps on: 40,500 is left on the 50,000 order
    rejected(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 40501, salesOrderId: ids.so }), 422, /more than its value/);
  });

  it("marks the invoice a tagged proforma was converted into as the same deal", async () => {
    const viaPi = ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 1500, mode: "UPI", reference: "UPI-R-3", proformaId: ids.piConv }));
    const before = await adv.adjustTargets(viaPi.id);
    assert.ok(before?.targets.every((t) => !t.sameOrder), "no tax invoice yet");
    // The proforma has no sales order; it is converted into its tax invoice later
    await db.prisma.proformaInvoice.update({ where: { id: ids.piConv }, data: { status: "CONVERTED", invoiceId: ids.invConv, convertedAt: new Date() } });
    const targets = await adv.adjustTargets(viaPi.id);
    assert.ok(targets);
    const flag = (id: number) => targets.targets.find((t) => t.id === id)?.sameOrder;
    assert.equal(flag(ids.invConv), true);
    assert.equal(flag(ids.invPlain), false);
    assert.equal(flag(ids.invSo), false);

    // Against a sales order: the invoices raised on that order
    const viaSo = ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 1000, salesOrderId: ids.so }));
    const soTargets = await adv.adjustTargets(viaSo.id);
    assert.equal(soTargets?.targets.find((t) => t.id === ids.invSo)?.sameOrder, true);
    assert.equal(soTargets?.targets.find((t) => t.id === ids.invConv)?.sameOrder, false);
  });

  it("records the settlement and its reversal in the invoice's and the bill's own history", async () => {
    const logs = (entity: string, entityId: number, action: string) => db.prisma.auditLog.count({ where: { entity, entityId, action } });

    const c = ok(await create({ direction: "RECEIVED", partyId: ids.custAudit, amount: 3000 }));
    // The second row fails after the first invoice was settled: the whole adjustment, its trail included, rolls back
    rejected(await act(c.id, "adjust", { allocations: [{ invoiceId: ids.invAudit, amount: 1000 }, { invoiceId: ids.invPlain, amount: 500 }] }), 422, /another customer/);
    assert.equal(await logs("SalesInvoice", ids.invAudit, "ADVANCE_ADJUST"), 0);
    assert.equal(Number((await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: ids.invAudit } })).amountPaid), 0);

    ok(await act(c.id, "adjust", { invoiceId: ids.invAudit, amount: 2000 }));
    assert.equal(await logs("SalesInvoice", ids.invAudit, "ADVANCE_ADJUST"), 1, "like a receipt against the invoice (PAYMENT)");
    const entry = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "SalesInvoice", entityId: ids.invAudit, action: "ADVANCE_ADJUST" } });
    assert.equal(entry.userEmail, staff.email);
    assert.equal(await logs("PartyAdvance", c.id, "ADJUST"), 1);
    const adj = await db.prisma.advanceAdjustment.findFirstOrThrow({ where: { advanceId: c.id } });
    ok(await act(c.id, "reverse-adjustment", { adjustmentId: adj.id, reason: "Wrong invoice" }));
    assert.equal(await logs("SalesInvoice", ids.invAudit, "ADVANCE_REVERSE"), 1);
    assert.equal(await logs("PartyAdvance", c.id, "REVERSE_ADJUSTMENT"), 1);

    const s = ok(await create({ direction: "PAID", partyId: ids.supAudit, amount: 3000 }));
    ok(await act(s.id, "adjust", { vendorBillId: ids.billAudit, amount: 1000 }));
    assert.equal(await logs("VendorBill", ids.billAudit, "ADVANCE_ADJUST"), 1, "like a bill payment (PAY)");
    const sAdj = await db.prisma.advanceAdjustment.findFirstOrThrow({ where: { advanceId: s.id } });
    ok(await act(s.id, "reverse-adjustment", { adjustmentId: sAdj.id, reason: "Bill on hold" }));
    assert.equal(await logs("VendorBill", ids.billAudit, "ADVANCE_REVERSE"), 1);
  });

  it("re-checks the order value cap when an advance is tagged to an order later", async () => {
    ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 6000, salesOrderId: ids.soCap }));
    const x = ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 5000 }));
    rejected(await update(x.id, { salesOrderId: ids.soCap }), 422, /sales order SO-R-2 would total .* more than its value/);
    assert.equal((await advance(x.id)).salesOrderId, null, "the refused tag is not saved");
    // 1,000 refunded: the 4,000 left fits the 10,000 order exactly
    ok(await act(x.id, "refund", { amount: 1000 }));
    ok(await update(x.id, { salesOrderId: ids.soCap }));
    assert.equal((await advance(x.id)).salesOrderId, ids.soCap);
    ok(await update(x.id, { salesOrderId: ids.soCap, notes: "Saved again with the same order" }));
    const y = ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 1 }));
    rejected(await update(y.id, { salesOrderId: ids.soCap }), 422, /more than its value/);

    const z = ok(await create({ direction: "RECEIVED", partyId: ids.cust, amount: 3500 }));
    rejected(await update(z.id, { proformaInvoiceId: ids.piCap }), 422, /proforma PI-R-3 would total .* more than its value/);
    const p = ok(await create({ direction: "PAID", partyId: ids.sup, amount: 25000 }));
    rejected(await update(p.id, { purchaseOrderId: ids.poCap }), 422, /purchase order PO-R-2 would total .* more than its value/);
    assert.equal((await advance(p.id)).purchaseOrderId, null);
  });

  it("shows a refund-only advance as recorded then refunded, without a partial-adjustment step", async () => {
    const keys = (status: Parameters<typeof lib.advanceSteps>[0], adjusted?: number) => lib.advanceSteps(status, adjusted).map((s) => s.key);
    assert.deepEqual(keys("REFUNDED", 0), ["OPEN", "REFUNDED"]);
    assert.deepEqual(keys("REFUNDED"), ["OPEN", "REFUNDED"]);
    assert.deepEqual(keys("REFUNDED", 9000), ["OPEN", "PARTIALLY_ADJUSTED", "REFUNDED"]);
    assert.deepEqual(keys("ADJUSTED", 10000), ["OPEN", "PARTIALLY_ADJUSTED", "ADJUSTED"]);
    assert.deepEqual(keys("PARTIALLY_ADJUSTED", 10), ["OPEN", "PARTIALLY_ADJUSTED", "ADJUSTED"]);
    assert.deepEqual(keys("OPEN"), ["OPEN", "PARTIALLY_ADJUSTED", "ADJUSTED"]);

    // What the detail page passes for the ledger customer's refunded advance
    const refunded = await db.prisma.partyAdvance.findFirstOrThrow({ where: { partyId: ids.custLedger, status: "REFUNDED" } });
    assert.equal(Number(refunded.adjustedAmount), 0);
    assert.deepEqual(keys(refunded.status, Number(refunded.adjustedAmount)), ["OPEN", "REFUNDED"]);
  });
});
