import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { AGING_BUCKETS, agingOf, bucketOf, buildAging } from "../src/lib/aging";
import { buildReceivablesAging, RECEIVABLES_AGING_BUCKETS } from "../src/lib/receivablesAging";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const admin: SessionUser = { id: 1, email: "fin-admin@test", name: "Finance Admin", role: "ADMIN" };
const operator: SessionUser = { id: 2, email: "fin-op@test", name: "Finance Operator", role: "OPERATOR" };
const req = (path: string) => new NextRequest(`http://localhost/api/${path}`);
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const sum = (xs: number[]) => Math.round(xs.reduce((s, x) => s + x, 0) * 100) / 100;

// One database for the whole file: the API modules bind the Prisma client when first imported.
// Each test uses its own party / document codes, and the tests run in order.
let db: TestDb;
before(async () => {
  db = await setupPrismaTestDb();
  await db.prisma.company.create({ data: { name: "Finance Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
});
after(async () => {
  await db?.cleanup();
});

it("ages receivables and payables with one bucket set and flags documents not yet due", () => {
  assert.deepEqual([...RECEIVABLES_AGING_BUCKETS], [...AGING_BUCKETS]);
  assert.deepEqual([...AGING_BUCKETS], ["0-30", "31-60", "61-90", "90+"]);
  assert.deepEqual([0, 30, 31, 60, 61, 90, 91, -5].map(bucketOf), ["0-30", "0-30", "31-60", "31-60", "61-90", "61-90", "90+", "0-30"]);
  assert.deepEqual(agingOf("2026-02-10", "2026-01-31"), { age: -10, bucket: "0-30", notDue: true });
  assert.deepEqual(agingOf("2026-01-31", "2026-01-31"), { age: 0, bucket: "0-30", notDue: false });
  // IST calendar days: 23:30 IST on 30 Jan is still 30 Jan.
  assert.equal(agingOf(new Date("2026-01-30T18:00:00.000Z"), "2026-01-31").age, 1);

  const fixed = buildReceivablesAging([
    { id: 1, number: "NOT-DUE", date: "2026-01-01", dueDate: "2026-02-01", total: 100, amountPaid: 0, amountReturned: 0, party: { name: "A" } },
    { id: 2, number: "LATE", date: "2025-12-01", dueDate: "2025-12-31", total: 200, amountPaid: 50, amountReturned: 25, party: { name: "A" } },
  ], new Date("2026-01-31T00:00:00.000Z"));
  const notDue = fixed.rows.find((r) => r.number === "NOT-DUE")!;
  assert.equal(notDue.notDue, true);
  assert.equal(notDue.bucket, "0-30", "a document not yet due stays in the first bucket");
  assert.equal(fixed.rows.find((r) => r.number === "LATE")!.notDue, false);
  assert.equal(fixed.totals.notDue, 100);
  assert.equal(fixed.totals["0-30"], 100);
  assert.equal(fixed.totals["31-60"], 125);
  assert.equal(fixed.grand, 225, "grand is the sum of the buckets; not-due is a part of 0-30");

  const both = buildAging([
    { party: "S", partyId: 9, outstanding: 300, bucket: "61-90", notDue: false },
    { party: "S", partyId: 9, outstanding: -50, bucket: "0-30", notDue: false },
  ]);
  assert.equal(both.byParty[0].total, 250, "credits reduce their bucket");
  assert.equal(both.grand, 250);
});

it("receivables and payables aging include openings, advances and bill notes and match the party ledger", async () => {
  const { prisma } = db;
  {
    const { receivablesAging, payablesAging, receivablesAgingData, payablesAgingData } = await import("../src/server/api/reports");
    const { computePartyBalances } = await import("../src/lib/partyLedger");
    const { openInvoices, openVendorBills } = await import("../src/lib/dashboards/common");

    const customer = await prisma.party.create({ data: { code: "C-AG", name: "Aging Customer", type: "CUSTOMER", stateCode: 27, openingBalance: 1000, openingBalanceType: "DR" } });
    const supplier = await prisma.party.create({ data: { code: "S-AG", name: "Aging Supplier", type: "SUPPLIER", stateCode: 27, creditDays: 30, openingBalance: 800, openingBalanceType: "CR" } });

    // Customer: invoice 5000 with 2000 received against it, and an open advance of 500.
    const inv = await prisma.salesInvoice.create({ data: {
      number: "INV-AG-1", date: day("2026-10-01"), dueDate: day("2026-10-31"), partyId: customer.id, status: "PARTIALLY_PAID",
      subtotal: 5000, total: 5000, amountPaid: 2000,
    } });
    await prisma.payment.create({ data: { number: "RCT-AG-1", date: day("2026-10-15"), direction: "RECEIPT", partyId: customer.id, invoiceId: inv.id, amount: 2000, mode: "BANK" } });
    await prisma.invoicePayment.create({ data: { invoiceId: inv.id, date: day("2026-10-15"), amount: 2000, mode: "BANK" } });
    const advPay = await prisma.payment.create({ data: { number: "RCT-AG-2", date: day("2026-11-01"), direction: "RECEIPT", partyId: customer.id, amount: 500, mode: "BANK" } });
    await prisma.partyAdvance.create({ data: { number: "ADV-AG-1", date: day("2026-11-01"), partyId: customer.id, direction: "RECEIVED", accountCode: "1200", amount: 500, paymentId: advPay.id } });

    // Supplier: bill 1180 (due date from credit days), 500 paid on it, a debit note (+118) and a
    // credit note (−236) raised on the bill, and an advance of 300 paid.
    const bill = await prisma.vendorBill.create({ data: {
      number: "VB-AG-1", date: day("2026-11-01"), partyId: supplier.id, status: "PARTIALLY_PAID",
      subtotal: 1000, gstTotal: 180, total: 1180, amountPaid: 500, supplierInvoiceNo: "SUP-INV-9",
    } });
    await prisma.payment.create({ data: { number: "PAY-AG-1", date: day("2026-11-20"), direction: "PAYMENT", partyId: supplier.id, vendorBillId: bill.id, amount: 500, mode: "BANK" } });
    await prisma.creditDebitNote.create({ data: {
      number: "DN-AG-1", kind: "DEBIT", date: day("2026-11-10"), partyId: supplier.id, refType: "VENDOR_BILL", refId: bill.id, side: "SUPPLIER",
      amount: 118, subtotal: 100, cgst: 9, sgst: 9, status: "POSTED",
    } });
    await prisma.creditDebitNote.create({ data: {
      number: "CN-AG-1", kind: "CREDIT", date: day("2026-11-12"), partyId: supplier.id, refType: "VENDOR_BILL", refId: bill.id, side: "SUPPLIER",
      amount: 236, subtotal: 200, cgst: 18, sgst: 18, status: "POSTED",
    } });
    const supPay = await prisma.payment.create({ data: { number: "PAY-AG-2", date: day("2026-11-25"), direction: "PAYMENT", partyId: supplier.id, amount: 300, mode: "BANK" } });
    await prisma.partyAdvance.create({ data: { number: "ADV-AG-2", date: day("2026-11-25"), partyId: supplier.id, direction: "PAID", accountCode: "1200", amount: 300, paymentId: supPay.id } });
    // A DRAFT bill never ages.
    await prisma.vendorBill.create({ data: { number: "VB-AG-DRAFT", date: day("2026-11-02"), partyId: supplier.id, status: "DRAFT", subtotal: 50, total: 50 } });

    const parties = await prisma.party.findMany();
    const ledger = await computePartyBalances(prisma, parties, new Date("2026-12-15T00:00:00.000Z"));
    const ledgerReceivable = sum([...ledger.values()].map((b) => b.receivable));
    const ledgerPayable = sum([...ledger.values()].map((b) => b.payable));
    assert.equal(ledgerReceivable, 3500);
    assert.equal(ledgerPayable, 1062);

    // ── Receivables ──
    const recRes = await receivablesAging(req("reports/receivables-aging?asOf=2026-12-15"), admin);
    assert.equal(recRes.status, 200);
    const rec = await recRes.json() as Json;
    assert.equal(rec.asOf, "2026-12-15");
    assert.equal(rec.grand, ledgerReceivable, "receivables aging equals computePartyBalances().receivable");
    assert.equal(rec.ledger.difference, 0);
    assert.deepEqual(rec.warnings, []);
    const recByKind = Object.fromEntries(rec.rows.map((r: Json) => [r.kind, r]));
    assert.equal(recByKind.INVOICE.outstanding, 3000);
    assert.equal(recByKind.INVOICE.age, 45);
    assert.equal(recByKind.INVOICE.bucket, "31-60");
    assert.equal(recByKind.INVOICE.status, "OVERDUE", "overdue is derived");
    assert.equal(recByKind.OPENING.outstanding, 1000);
    assert.equal(recByKind.ADVANCE.outstanding, -500, "an unapplied advance is a negative row");
    assert.equal(recByKind.ADVANCE.href, "/advances/" + (await prisma.partyAdvance.findFirstOrThrow({ where: { number: "ADV-AG-1" } })).id);

    // Not yet due on an earlier aging day.
    const early = await receivablesAgingData(prisma, "2026-10-20");
    const earlyInv = early.rows.find((r) => r.kind === "INVOICE")!;
    assert.equal(earlyInv.notDue, true);
    assert.equal(earlyInv.bucket, "0-30");
    // The opening (dated the day the party was created) and the November advance are also later than 20 Oct.
    assert.equal(early.totals.notDue, 3000 + 1000 - 500);

    // ── Payables ──
    const payRes = await payablesAging(req("reports/payables-aging?asOf=2026-12-15"), admin);
    assert.equal(payRes.status, 200);
    const pay = await payRes.json() as Json;
    assert.equal(pay.grand, ledgerPayable, "payables aging equals computePartyBalances().payable");
    assert.equal(pay.ledger.difference, 0);
    const billRow = pay.rows.find((r: Json) => r.kind === "BILL");
    assert.equal(billRow.number, "VB-AG-1");
    assert.equal(billRow.noted, -118, "debit note +118, credit note −236 on the bill");
    assert.equal(billRow.outstanding, 562);
    assert.equal(billRow.dueDate, "2026-12-01", "no due date: bill date + the supplier's 30 credit days");
    assert.equal(billRow.age, 14);
    assert.equal(billRow.status, "OVERDUE");
    assert.equal(billRow.ref, "SUP-INV-9");
    assert.equal(pay.rows.find((r: Json) => r.kind === "OPENING").outstanding, 800);
    assert.equal(pay.rows.find((r: Json) => r.kind === "ADVANCE").outstanding, -300);
    assert.equal(pay.rows.some((r: Json) => r.number === "VB-AG-DRAFT" || r.number === "DN-AG-1" || r.number === "CN-AG-1"), false, "bill notes are netted into the bill, not listed twice");
    const notYet = await payablesAgingData(prisma, "2026-11-20");
    assert.equal(notYet.rows.find((r) => r.kind === "BILL")!.notDue, true);
    assert.equal(notYet.rows.find((r) => r.kind === "BILL")!.status, "PARTIALLY_PAID");

    const csv = await payablesAging(req("reports/payables-aging?asOf=2026-12-15&format=csv"), admin);
    assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
    assert.match(csv.headers.get("content-disposition") ?? "", /payables-aging-2026-12-15\.csv/);
    const text = await csv.text();
    assert.ok(text.startsWith('"Document","Type","Supplier","Supplier invoice"'));
    assert.ok(text.includes("VB-AG-1") && text.includes("Overdue"));

    assert.equal((await payablesAging(req("reports/payables-aging?format=xml"), admin)).status, 400);
    assert.equal((await payablesAging(req("reports/payables-aging?asOf=2026-13-40"), admin)).status, 400);
    assert.equal((await payablesAging(req("reports/payables-aging"), operator)).status, 403);

    // ── Dashboards: to-receive / to-pay include the openings ──
    const toReceive = await openInvoices(prisma, new Date("2026-12-15T00:00:00.000Z"));
    assert.equal(sum(toReceive.map((r) => r.outstanding)), 4000, "invoice 3000 + opening 1000");
    assert.ok(toReceive.some((r) => r.kind === "OPENING" && r.partyId === customer.id));
    const toPay = await openVendorBills(prisma, new Date("2026-12-15T00:00:00.000Z"));
    assert.ok(toPay.some((r) => r.kind === "OPENING" && r.partyId === supplier.id && r.outstanding === 800));
  }
});

it("GSTR-3B Table 4 splits ITC intra/inter-state, nets supplier notes and returns, and reports reverse charge", async () => {
  const { prisma } = db;
  {
    const { gstr3b } = await import("../src/server/api/reports");
    const intra = await prisma.party.create({ data: { code: "S-MH", name: "Pune Supplier", type: "SUPPLIER", stateCode: 27 } });
    const inter = await prisma.party.create({ data: { code: "S-KA", name: "Bengaluru Supplier", type: "SUPPLIER", stateCode: 29 } });
    const gstinOnly = await prisma.party.create({ data: { code: "S-GJ", name: "Surat Supplier", type: "SUPPLIER", gstin: "24CCCCC0000C1Z1" } });
    const item = await prisma.item.create({ data: { code: "ITC-ITEM", name: "ITC item", type: "RAW_MATERIAL", gstRate: 18 } });
    const date = day("2026-12-10");

    const bill1 = await prisma.vendorBill.create({ data: { number: "VB-ITC-1", date, partyId: intra.id, status: "POSTED", subtotal: 1000, gstTotal: 180, total: 1180 } });
    await prisma.vendorBill.create({ data: { number: "VB-ITC-2", date, partyId: inter.id, status: "PARTIALLY_PAID", subtotal: 2000, gstTotal: 360, total: 2360, amountPaid: 100 } });
    await prisma.vendorBill.create({ data: { number: "VB-ITC-3", date, partyId: gstinOnly.id, status: "POSTED", subtotal: 100, gstTotal: 18, total: 118 } });
    // The GRN says inter-state although the supplier's state matches: the GRN lines win.
    const grn = await prisma.gRN.create({ data: { number: "GRN-ITC-1", date, partyId: intra.id, status: "ACCEPTED", lines: { create: [
      { itemId: item.id, qty: 5, qtyAccepted: 5, rate: 100, intraState: false },
      { itemId: item.id, qty: 1, qtyAccepted: 1, rate: 0, intraState: false },
    ] } } });
    await prisma.vendorBill.create({ data: { number: "VB-ITC-4", date, partyId: intra.id, grnId: grn.id, status: "POSTED", subtotal: 500, gstTotal: 50, total: 550 } });
    // Not in the period / not posted.
    await prisma.vendorBill.create({ data: { number: "VB-ITC-NOV", date: day("2026-11-10"), partyId: intra.id, status: "POSTED", subtotal: 900, gstTotal: 162, total: 1062 } });
    await prisma.vendorBill.create({ data: { number: "VB-ITC-CXL", date, partyId: intra.id, status: "CANCELLED", subtotal: 900, gstTotal: 162, total: 1062 } });
    // Reverse charge: no GST on the bill, tax computed from the line rate.
    await prisma.vendorBill.create({ data: {
      number: "VB-ITC-RCM", date, partyId: intra.id, status: "POSTED", subtotal: 1000, gstTotal: 0, total: 1000, isReverseCharge: true,
      lines: { create: [{ description: "Freight (GTA)", qty: 1, rate: 1000, amount: 1000, gstRate: 18 }] },
    } });

    // Expenses: payee's state decides; no payee → intra-state.
    await prisma.expense.create({ data: { number: "EXP-ITC-1", date, category: "Office", description: "Stationery", amount: 200, taxAmount: 36 } });
    await prisma.expense.create({ data: { number: "EXP-ITC-2", date, category: "Travel", description: "Cab", partyId: inter.id, amount: 1000, taxAmount: 100 } });
    await prisma.expense.create({ data: { number: "EXP-ITC-3", date, category: "Other", description: "No GST", amount: 50 } });

    // Supplier notes: credit note reverses ITC, debit note adds it; purchase-return notes are left to the return.
    await prisma.creditDebitNote.create({ data: { number: "CN-ITC-1", kind: "CREDIT", date, partyId: intra.id, refType: "VENDOR_BILL", refId: bill1.id, side: "SUPPLIER", amount: 118, subtotal: 100, cgst: 9, sgst: 9, status: "POSTED" } });
    await prisma.creditDebitNote.create({ data: { number: "DN-ITC-1", kind: "DEBIT", date, partyId: inter.id, refType: "OTHER", side: "SUPPLIER", amount: 110, subtotal: 100, igst: 10, status: "POSTED" } });
    await prisma.creditDebitNote.create({ data: { number: "CN-ITC-PR", kind: "CREDIT", date, partyId: intra.id, refType: "PURCHASE_RETURN", amount: 59, subtotal: 50, cgst: 4.5, sgst: 4.5, status: "POSTED" } });
    await prisma.creditDebitNote.create({ data: { number: "CN-ITC-CXL", kind: "CREDIT", date, partyId: intra.id, refType: "VENDOR_BILL", refId: bill1.id, side: "SUPPLIER", amount: 590, subtotal: 500, cgst: 45, sgst: 45, status: "CANCELLED" } });
    await prisma.purchaseReturn.create({ data: { number: "PR-ITC-1", date, grnId: grn.id, vendorBillId: bill1.id, partyId: intra.id, status: "PROCESSED", subtotal: 50, cgst: 4.5, sgst: 4.5, total: 59 } });
    await prisma.purchaseReturn.create({ data: { number: "PR-ITC-NET", date, grnId: grn.id, vendorBillId: bill1.id, partyId: intra.id, status: "PROCESSED", billedNet: true, subtotal: 50, cgst: 4.5, sgst: 4.5, total: 59 } });

    const res = await gstr3b(req("reports/gstr-3b?period=122026"), admin);
    assert.equal(res.status, 200);
    const g3 = await res.json() as Json;
    const avl = Object.fromEntries(g3.worksheet.itc_elg.itc_avl.map((r: Json) => [r.ty, r]));
    assert.deepEqual(Object.keys(avl), ["IMPG", "IMPS", "ISRC", "ISD", "OTH"]);
    // OTH: IGST 360 (inter bill) + 18 (GSTIN state 24) + 50 (inter GRN) + 100 (expense) + 10 (debit note);
    // CGST/SGST 90 (bill) + 18 (expense) − 9 (credit note) − 4.5 (billed return).
    assert.deepEqual(avl.OTH, { ty: "OTH", iamt: 538, camt: 94.5, samt: 94.5, csamt: 0 });
    assert.deepEqual(avl.ISRC, { ty: "ISRC", iamt: 0, camt: 90, samt: 90, csamt: 0 });
    assert.deepEqual(g3.worksheet.sup_details.isup_rev, { txval: 1000, iamt: 0, camt: 90, samt: 90, csamt: 0 });
    assert.deepEqual(g3.worksheet.itc_elg.itc_net, { iamt: 538, camt: 184.5, samt: 184.5, csamt: 0 });
    assert.deepEqual(g3.worksheet.itc_elg.itc_rev.map((r: Json) => r.ty), ["RUL", "OTH"]);
    assert.equal(g3.itc.bills.count, 4);
    assert.equal(g3.itc.bills.txval, 3600);
    assert.equal(g3.itc.expenses.count, 2);
    assert.deepEqual([g3.itc.expenses.camt, g3.itc.expenses.samt, g3.itc.expenses.iamt], [18, 18, 100]);
    assert.equal(g3.itc.supplierCreditNotes.count, 1, "purchase-return and cancelled notes are not counted");
    assert.equal(g3.itc.purchaseReturns.count, 1, "returns netted into the bill (billedNet) do not reverse ITC again");
    assert.equal(g3.itc.reverseCharge.count, 1);
    assert.match(g3.worksheet.note, /credit notes are netted using their stored taxable value/i);
    assert.equal(g3.worksheet.note, "Draft worksheet only: customer outward credit notes are netted using their stored taxable value and CGST/SGST/IGST split (debit notes are added the same way), and unregistered outward supplies are adjusted by notes issued to unregistered buyers. Input tax credit, reverse charge, interest, and prior-period adjustments must be verified by an accountant before filing.");
    // Outward supplies are untouched by inward documents.
    assert.deepEqual(g3.worksheet.sup_details.osup_det, { txval: 0, iamt: 0, camt: 0, samt: 0 });
    assert.equal(g3.creditNoteValue, 0, "supplier credit notes never net outward supplies");

    // Reductions above the period's ITC go to 4(B)(2).
    const jan = await (await gstr3b(req("reports/gstr-3b?period=012027"), admin)).json() as Json;
    assert.deepEqual(jan.worksheet.itc_elg.itc_net, { iamt: 0, camt: 0, samt: 0, csamt: 0 });
    await prisma.creditDebitNote.create({ data: { number: "CN-ITC-JAN", kind: "CREDIT", date: day("2027-01-05"), partyId: intra.id, refType: "OTHER", side: "SUPPLIER", amount: 236, subtotal: 200, cgst: 18, sgst: 18, status: "POSTED" } });
    const jan2 = await (await gstr3b(req("reports/gstr-3b?period=012027"), admin)).json() as Json;
    assert.deepEqual(jan2.worksheet.itc_elg.itc_rev[1], { ty: "OTH", iamt: 0, camt: 18, samt: 18, csamt: 0 });
    assert.deepEqual(jan2.worksheet.itc_elg.itc_net, { iamt: 0, camt: -18, samt: -18, csamt: 0 });
  }
});

it("period trial balance, P&L, balance sheet, cash book and general ledger balance and bring balances forward", async () => {
  const { prisma } = db;
  {
    const r = await import("../src/server/api/reports");
    const group = async (code: string, name: string, type: "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE") =>
      prisma.account.create({ data: { code, name, type, isGroup: true } });
    const gA = await group("1000", "Assets", "ASSET");
    const gE = await group("3000", "Equity", "EQUITY");
    const gI = await group("4000", "Income", "INCOME");
    const gX = await group("5000", "Expenses", "EXPENSE");
    await group("2000", "Liabilities", "LIABILITY");
    const acc = async (code: string, name: string, type: "ASSET" | "EQUITY" | "INCOME" | "EXPENSE", parentId: number) =>
      (await prisma.account.create({ data: { code, name, type, parentId } })).id;
    const cash = await acc("1005", "Cash in Hand", "ASSET", gA.id);
    const bank = await acc("1200", "Bank", "ASSET", gA.id);
    const debtors = await acc("1100", "Debtors", "ASSET", gA.id);
    const capital = await acc("3100", "Share Capital", "EQUITY", gE.id);
    const sales = await acc("4100", "Sales", "INCOME", gI.id);
    const rent = await acc("5200", "Rent", "EXPENSE", gX.id);
    let n = 0;
    const journal = async (date: Date, dr: number, cr: number, amount: number, status: "POSTED" | "DRAFT" = "POSTED") =>
      prisma.journalEntry.create({ data: {
        number: `JV-${++n}`, date, status, narration: `Entry ${n}`, totalDebit: amount, totalCredit: amount,
        lines: { create: [{ accountId: dr, debit: amount }, { accountId: cr, credit: amount }] },
      } });
    await journal(day("2025-06-01"), cash, capital, 10000);
    await journal(day("2025-08-01"), debtors, sales, 5000);
    await journal(day("2025-09-01"), rent, cash, 1000);
    await journal(day("2026-04-10"), bank, debtors, 3000);
    await journal(day("2026-05-15"), debtors, sales, 7000);
    await journal(day("2026-06-20"), rent, bank, 2000);
    await journal(day("2026-06-25"), bank, cash, 500);
    await journal(day("2026-06-26"), rent, cash, 999, "DRAFT");
    // 20:00 UTC on 30 Jun is 01:30 IST on 1 Jul: it belongs to July.
    await journal(new Date("2026-06-30T20:00:00.000Z"), cash, sales, 100);

    // ── Trial balance for May–June 2026 ──
    const tb = await r.trialBalanceData(prisma, await r.resolvePeriod({ from: "2026-05-01", to: "2026-06-30" }, prisma));
    assert.equal(tb.period.fy, "2026-27");
    assert.equal(tb.period.fyStart, "2026-04-01");
    assert.equal(tb.balanced, true);
    assert.deepEqual(tb.totals, { openingDr: 14000, openingCr: 14000, debit: 9500, credit: 9500, closingDr: 21000, closingCr: 21000 });
    const row = (name: string) => tb.rows.find((x) => x.name === name)!;
    assert.deepEqual([row("Cash in Hand").openingDr, row("Cash in Hand").closingDr], [9000, 8500]);
    assert.deepEqual([row("Sales").openingCr, row("Sales").credit, row("Sales").closingCr], [0, 7000, 7000], "income restarts at the FY start");
    assert.deepEqual([row(r.PL_BROUGHT_FORWARD).openingCr, row(r.PL_BROUGHT_FORWARD).closingCr], [4000, 4000]);
    assert.equal(tb.rows.some((x) => x.name === "Assets"), false, "untouched group accounts are not listed");

    const fyRes = await r.trialBalance(req("reports/trial-balance?fy=2026-27"), admin);
    assert.equal(fyRes.status, 200);
    const fyTb = await fyRes.json() as Json;
    assert.equal(fyTb.period.from, "2026-04-01");
    assert.equal(fyTb.period.to, "2027-03-31");
    assert.equal(fyTb.balanced, true);
    assert.equal(fyTb.rows.find((x: Json) => x.name === "Sales").credit, 7100, "the IST-July entry is in the FY");
    const tbCsv = await (await r.trialBalance(req("reports/trial-balance?fy=2026-27&format=csv"), admin)).text();
    assert.ok(tbCsv.startsWith('"Code","Account","Type","Group","Opening Dr"'));
    assert.ok(tbCsv.includes(r.PL_BROUGHT_FORWARD));
    assert.equal((await r.trialBalance(req("reports/trial-balance?from=2026-06-30&to=2026-05-01"), admin)).status, 422);
    assert.equal((await r.trialBalance(req("reports/trial-balance?fy=2026-28"), admin)).status, 422);
    assert.equal((await r.trialBalance(req("reports/trial-balance?fy=2026-27&from=2026-05-01"), admin)).status, 400);

    // ── P&L ──
    const pl = await r.profitAndLossData(prisma, await r.resolvePeriod({ fy: "2026-27" }, prisma));
    assert.equal(pl.income.total, 7100);
    assert.equal(pl.expenses.total, 2000);
    assert.equal(pl.netProfit, 5100);
    assert.equal(pl.income.groups[0].group, "Income");
    const prior = await r.profitAndLossData(prisma, await r.resolvePeriod({ fy: "2025-26" }, prisma));
    assert.equal(prior.netProfit, 4000);
    const plCsv = await (await r.profitAndLoss(req("reports/pnl?fy=2026-27&format=csv"), admin)).text();
    assert.ok(plCsv.includes("Net profit"));

    // ── Balance sheet ──
    const bs = await r.balanceSheetData(prisma, "2026-06-30");
    assert.equal(bs.balanced, true);
    assert.equal(bs.totalAssets, 19000);
    assert.equal(bs.totalLiabilitiesEquity, 19000);
    assert.equal(bs.priorProfit, 4000);
    assert.equal(bs.currentProfit, 5000, "FY 2026-27 profit to 30 Jun is in equity");
    assert.equal(bs.liabilities.total, 0);
    const bsRes = await r.balanceSheet(req("reports/balance-sheet?asOf=2026-07-01"), admin);
    const bsJson = await bsRes.json() as Json;
    assert.equal(bsJson.balanced, true);
    assert.equal(bsJson.totalAssets, 19100);

    // ── Cash / bank book ──
    const june = await r.resolvePeriod({ from: "2026-06-01", to: "2026-06-30" }, prisma);
    const cashBook = await r.cashBookData(prisma, june, "1005");
    assert.equal(cashBook.opening, 9000);
    assert.deepEqual(cashBook.rows.map((x) => [x.number, x.receipt, x.payment, x.balance, x.contra]), [["JV-7", 0, 500, 8500, "Bank"]]);
    assert.equal(cashBook.closing, 8500);
    const all = await r.cashBookData(prisma, june, null);
    assert.deepEqual(all.accounts.map((a) => a.code), ["1005", "1200"]);
    assert.equal(all.opening, 12000);
    assert.equal(all.closing, 10000);
    assert.equal(all.rows.find((x) => x.number === "JV-7")!.contra, "Transfer between cash / bank accounts");
    assert.equal((await r.cashBook(req("reports/cash-book?account=4100"), admin)).status, 404);

    // ── General ledger: opening brought forward, IST bounds, paging ──
    const gl = await r.generalLedgerData(prisma, { accountId: cash, from: "2026-05-01", to: "2026-06-30" });
    assert.equal(gl.opening, 9000);
    assert.deepEqual(gl.rows.map((x) => [x.number, x.credit, x.balance]), [["JV-7", 500, 8500]]);
    assert.equal(gl.closing, 8500);
    const page1 = await r.generalLedgerData(prisma, { from: "2026-04-01", page: 1, pageSize: 3 });
    const page2 = await r.generalLedgerData(prisma, { from: "2026-04-01", page: 2, pageSize: 3 });
    assert.equal(page1.count, 10);
    assert.equal(page1.pages, 4);
    assert.equal(page1.rows.length, 3);
    const lastOfPage1 = page1.rows[2];
    const firstOfPage2 = page2.rows[0];
    assert.equal(firstOfPage2.balance, Math.round((lastOfPage1.balance + firstOfPage2.debit - firstOfPage2.credit) * 100) / 100, "the running balance continues across pages");
    const glRes = await r.generalLedger(req(`reports/general-ledger?accountId=${cash}&from=2026-05-01&format=csv`), admin);
    const glCsv = await glRes.text();
    assert.ok(glCsv.includes("Opening balance brought forward"));
    assert.equal((await r.generalLedger(req("reports/general-ledger?from=2026-02-30"), admin)).status, 400);
    assert.equal((await r.generalLedger(req("reports/general-ledger?accountId=99999"), admin)).status, 404);

    for (const handler of [r.trialBalance, r.profitAndLoss, r.balanceSheet, r.cashBook, r.generalLedger]) {
      assert.equal((await handler(req("reports/x"), operator)).status, 403);
    }
  }
});

it("ranks suppliers by vendor scorecard, routes the new report endpoints and suggests MR shortages", async () => {
  const { prisma } = db;
  {
    const { supplierPerformance, supplierPerformanceData, purchaseSuggestionRows } = await import("../src/server/api/reports");
    const { vendorScorecard } = await import("../src/lib/vendorScore");
    const { financeReportsExt } = await import("../src/server/api/ext/financeReports");
    const item = await prisma.item.create({ data: { code: "RANK-ITEM", name: "Rank item", type: "RAW_MATERIAL" } });
    const mk = (code: string, isActive = true) => prisma.party.create({ data: { code, name: `Supplier ${code}`, type: "SUPPLIER", isActive } });
    const good = await mk("SUP-GOOD");
    const fair = await mk("SUP-FAIR");
    const few = await mk("SUP-FEW");
    const inactive = await mk("SUP-OFF", false);
    const now = new Date();
    let g = 0;
    const grn = (partyId: number, accepted: number, rejected: number) =>
      prisma.gRN.create({ data: {
        number: `GRN-R-${++g}`, date: new Date(now.getTime() - (10 + g) * 86_400_000), partyId, status: "ACCEPTED",
        lines: { create: [{ itemId: item.id, qty: accepted + rejected, qtyAccepted: accepted, qtyRejected: rejected, rate: 100 }] },
      } });
    for (let i = 0; i < 3; i++) await grn(good.id, 10, 0);
    for (let i = 0; i < 3; i++) await grn(fair.id, 7, 3);
    await grn(few.id, 10, 0);
    for (let i = 0; i < 3; i++) await grn(inactive.id, 10, 0);

    const perf = await supplierPerformanceData(prisma, { asOf: now });
    const mine = perf.rows.filter((x) => x.code.startsWith("SUP-"));
    assert.deepEqual(mine.map((x) => x.code), ["SUP-GOOD", "SUP-FAIR", "SUP-FEW"], "scored suppliers by score, unscored last, inactive excluded");
    assert.deepEqual(mine.map((x) => x.rank), [1, 2, null]);
    assert.ok(perf.rows.every((x) => x.code !== "SUP-OFF"));
    for (const row of perf.rows) {
      const card = await vendorScorecard(prisma, row.partyId, now);
      assert.equal(row.score, card.score);
      assert.equal(row.receipts, card.receipts);
      assert.equal(row.risk, card.risk);
    }
    const res = await supplierPerformance(req("reports/supplier-performance?days=90&format=csv"), admin);
    assert.match(res.headers.get("content-disposition") ?? "", /supplier-performance-.*\.csv/);
    assert.ok((await res.text()).includes("SUP-GOOD"));
    assert.equal((await supplierPerformance(req("reports/supplier-performance?days=5"), admin)).status, 400);
    assert.equal((await supplierPerformance(req("reports/supplier-performance"), operator)).status, 403);

    // The extension declares reports:read for exactly its six GET routes and serves them.
    const read = { kind: "module", module: "reports", action: "read" };
    for (const route of ["payables-aging", "trial-balance", "pnl", "balance-sheet", "cash-book", "supplier-performance"]) {
      assert.deepEqual(financeReportsExt.permission!("GET", ["reports", route]), read, route);
      assert.equal(financeReportsExt.permission!("POST", ["reports", route]), undefined);
    }
    for (const other of [["reports", "receivables-aging"], ["reports", "three-way-match"], ["reports", "pnl", "1"], ["reports", "toString"], ["parties"]]) {
      assert.equal(financeReportsExt.permission!("GET", other), undefined, other.join("/"));
    }
    const served = await financeReportsExt.get!(req("reports/supplier-performance"), ["reports", "supplier-performance"], admin);
    assert.equal(served?.status, 200);
    assert.equal(await financeReportsExt.get!(req("reports/receivables-aging"), ["reports", "receivables-aging"], admin), null);

    // Purchase suggestions: an open MR shortage with no indent is suggested even with no minimum stock.
    const mr = await prisma.materialRequirement.create({ data: { number: "MR-R-1", date: now, source: "MANUAL", qty: 1 } });
    await prisma.materialRequirementLine.create({ data: { requirementId: mr.id, itemId: item.id, requiredQty: 4, shortQty: 4 } });
    const closed = await prisma.materialRequirement.create({ data: { number: "MR-R-2", date: now, source: "MANUAL", qty: 1, status: "CLOSED" } });
    await prisma.materialRequirementLine.create({ data: { requirementId: closed.id, itemId: item.id, requiredQty: 9, shortQty: 9 } });
    const sugg = await purchaseSuggestionRows(prisma);
    assert.equal(sugg.length, 1);
    assert.equal(sugg[0].code, "RANK-ITEM");
    assert.equal(sugg[0].mrShort, 4, "only OPEN / PARTIALLY_ISSUED requirements count");
    assert.deepEqual(sugg[0].mrNumbers, ["MR-R-1"]);
    assert.equal(sugg[0].suggestedQty, 4);
  }
});

it("review fixes: ITC return timing, P&L ledger opening, ledger paging, bank book children, supplier as-of, print styles", async () => {
  const { prisma } = db;
  {
    const r = await import("../src/server/api/reports");

    // ── GSTR-3B: a return processed before its bill reverses ITC in the bill's month ──
    const supplier = await prisma.party.create({ data: { code: "S-ITC-R", name: "Return Timing Supplier", type: "SUPPLIER", stateCode: 27 } });
    const item = await prisma.item.create({ data: { code: "ITC-R-ITEM", name: "Return timing item", type: "RAW_MATERIAL" } });
    const grn = await prisma.gRN.create({ data: { number: "GRN-ITC-R1", date: day("2027-02-15"), partyId: supplier.id, status: "ACCEPTED", lines: { create: [
      { itemId: item.id, qty: 10, qtyAccepted: 10, rate: 100, intraState: true },
    ] } } });
    const bill = await prisma.vendorBill.create({ data: { number: "VB-ITC-R1", date: day("2027-03-10"), partyId: supplier.id, grnId: grn.id, status: "POSTED", subtotal: 1000, gstTotal: 180, total: 1180 } });
    // Returned in February, before the bill: the bill's reconciliation journal (March) reverses the ITC.
    await prisma.purchaseReturn.create({ data: { number: "PR-ITC-EARLY", date: day("2027-02-20"), grnId: grn.id, vendorBillId: bill.id, partyId: supplier.id, status: "PROCESSED", subtotal: 100, cgst: 9, sgst: 9, total: 118 } });
    // Returned after the bill: its own journal reverses the ITC in April.
    await prisma.purchaseReturn.create({ data: { number: "PR-ITC-LATE", date: day("2027-04-05"), grnId: grn.id, vendorBillId: bill.id, partyId: supplier.id, status: "PROCESSED", subtotal: 50, cgst: 4.5, sgst: 4.5, total: 59 } });
    const itcOf = async (period: string) => (await (await r.gstr3b(req(`reports/gstr-3b?period=${period}`), admin)).json() as Json).itc;
    const feb = await itcOf("022027");
    assert.equal(feb.purchaseReturns.count, 0, "no ITC is reversed before the bill claims it");
    const mar = await itcOf("032027");
    assert.deepEqual([mar.purchaseReturns.count, mar.purchaseReturns.camt, mar.purchaseReturns.samt], [1, 9, 9]);
    assert.deepEqual([mar.oth.camt, mar.oth.samt], [81, 81], "bill ITC 90 / 90 less the early return");
    const apr = await itcOf("042027");
    assert.deepEqual([apr.purchaseReturns.count, apr.purchaseReturns.camt], [1, 4.5]);

    // ── General ledger: an income account opens at the FY start, as in the trial balance ──
    const sales = (await prisma.account.findUnique({ where: { code: "4100" } }))!.id;
    const glSales = await r.generalLedgerData(prisma, { accountId: sales, from: "2026-06-01", to: "2026-07-31" });
    assert.equal(glSales.opening, -7000, "FY 2025-26 sales are not brought into FY 2026-27");
    assert.equal(glSales.openingSince, "2026-04-01");
    assert.equal(glSales.closing, -7100);
    const tbJuneJuly = await r.trialBalanceData(prisma, await r.resolvePeriod({ from: "2026-06-01", to: "2026-07-31" }, prisma));
    const tbSales = tbJuneJuly.rows.find((x) => x.accountId === sales)!;
    assert.deepEqual([tbSales.openingCr, tbSales.closingCr], [-glSales.opening, -glSales.closing], "the ledger drill-down matches the trial balance row");
    const cash = (await prisma.account.findUnique({ where: { code: "1005" } }))!.id;
    const glCash = await r.generalLedgerData(prisma, { accountId: cash, from: "2026-05-01" });
    assert.equal(glCash.openingSince, null);
    assert.equal(glCash.opening, 9000, "balance-sheet accounts still bring every earlier year forward");

    // ── General ledger: a page past the end is served as the last page ──
    const past = await r.generalLedgerData(prisma, { from: "2026-04-01", page: 99, pageSize: 3 });
    assert.equal(past.page, past.pages);
    assert.ok(past.rows.length > 0);
    assert.deepEqual(past.rows, (await r.generalLedgerData(prisma, { from: "2026-04-01", page: past.pages, pageSize: 3 })).rows);

    // ── Bank book: choosing a parent bank account covers its child accounts ──
    const bank = (await prisma.account.findUnique({ where: { code: "1200" } }))!.id;
    const capital = (await prisma.account.findUnique({ where: { code: "3100" } }))!.id;
    const childBank = (await prisma.account.create({ data: { code: "1210", name: "Sinhagad Current Account", type: "ASSET", parentId: bank } })).id;
    await prisma.journalEntry.create({ data: {
      number: "JV-CB-1", date: day("2026-06-10"), status: "POSTED", narration: "Capital into Sinhagad", totalDebit: 400, totalCredit: 400,
      lines: { create: [{ accountId: childBank, debit: 400 }, { accountId: capital, credit: 400 }] },
    } });
    const june = await r.resolvePeriod({ from: "2026-06-01", to: "2026-06-30" }, prisma);
    const bankBook = await r.cashBookData(prisma, june, "1200");
    assert.equal(bankBook.opening, 3000);
    assert.deepEqual(bankBook.rows.map((x) => [x.number, x.receipt, x.payment, x.balance]), [["JV-CB-1", 400, 0, 3400], ["JV-6", 0, 2000, 1400], ["JV-7", 500, 0, 1900]]);
    assert.equal(bankBook.closing, 1900);
    const childBook = await r.cashBookData(prisma, june, "1210");
    assert.deepEqual(childBook.rows.map((x) => x.number), ["JV-CB-1"], "a child account alone is still its own book");

    // ── Supplier performance: nothing after the as-of IST day counts ──
    const asOfSupplier = await prisma.party.create({ data: { code: "SUP-ASOF", name: "As-of Supplier", type: "SUPPLIER" } });
    const dates = ["2026-03-01", "2026-03-02", "2026-06-30", "2026-09-01", "2026-09-02"];
    for (const [i, d] of dates.entries()) {
      await prisma.gRN.create({ data: {
        number: `GRN-ASOF-${i}`, date: day(d), partyId: asOfSupplier.id, status: "ACCEPTED",
        lines: { create: [{ itemId: item.id, qty: 10, qtyAccepted: i < 3 ? 10 : 5, qtyRejected: i < 3 ? 0 : 5, rate: 100 }] },
      } });
    }
    // 01:30 IST on 30 Jun: the GRN dated 30 Jun (stored 05:30 IST) is on the as-of day and counts.
    const perf = await r.supplierPerformanceData(prisma, { asOf: new Date("2026-06-29T20:00:00.000Z"), windowDays: 365 });
    const asOfRow = perf.rows.find((x) => x.code === "SUP-ASOF")!;
    assert.equal(perf.asOf, "2026-06-30");
    assert.equal(asOfRow.receipts, 3, "September receipts are after the as-of day");
    assert.equal(asOfRow.rejectedQty, 0);
    const perfApi = await (await r.supplierPerformance(req("reports/supplier-performance?asOf=2026-06-30&days=365"), admin)).json() as Json;
    assert.equal(perfApi.rows.find((x: Json) => x.code === "SUP-ASOF").receipts, 3);

    // ── Print: report pages hide the app shell and un-clip the scrolling content when printed ──
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { ReportFilter, REPORT_PRINT_CSS } = await import("../src/app/(dashboard)/reports/trial-balance/PeriodFilter");
    const printable = renderToStaticMarkup(React.createElement(ReportFilter, { fields: [{ name: "asOf", label: "As of", type: "date", value: "2026-06-30" }], print: true }));
    assert.ok(printable.includes(`<style>${REPORT_PRINT_CSS}</style>`), "the print CSS is written raw (child combinators intact)");
    assert.match(REPORT_PRINT_CSS, /^@media print/);
    assert.match(REPORT_PRINT_CSS, /div:has\(> main\.dashboard-main\) > :not\(main\) \{ display: none !important; \}/);
    assert.match(REPORT_PRINT_CSS, /main\.dashboard-main \{[^}]*overflow: visible !important;/);
    const plain = renderToStaticMarkup(React.createElement(ReportFilter, { fields: [{ name: "asOf", label: "As of", type: "date", value: "2026-06-30" }] }));
    assert.equal(plain.includes("<style>"), false, "no print styles without a print button");
  }
});
