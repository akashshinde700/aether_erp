import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Round-2 finance wrap-up: party statements with advances, TDS on supplier advances, dashboards.
//  - the unallocated rest of a receipt stays on the statement and counts as unapplied
//  - an advance's own receipt / payment counts only the advance balance as unapplied; the TDS
//    settlement of a deduction on an advance counts nothing (the TDS is inside the advance)
//  - a BOTH party keeps an advance's refunds on the advance's ledger side
//  - TDS on a supplier advance: gross-up, Dr 1150 / Cr 2240, settlement payment, register row;
//    reversing it undoes all of that in one transaction
//  - a supplier advance that carries TDS refunds only its cash part
//  - dashboards: cash totals leave out TDS settlements; collections leave out advances and refunds
//  - review fixes: a receipt pairs with its InvoicePayment projection by IST day (one each), the 26Q
//    paid / credited date of TDS on an advance is the advance date, a double-TDS warning

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<unknown> | undefined): Promise<CallResult> {
  try {
    const value = await promise;
    if (value instanceof Response) return { status: value.status, body: await value.clone().json().catch(() => ({})) };
    return { status: 200, body: value };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  const message = String(result.body.error ?? "");
  assert.ok(message, "a refusal says why");
  if (pattern) assert.match(message, pattern);
}

const admin: SessionUser = { id: 1, email: "wrap-admin@test", name: "Wrap Admin", role: "ADMIN" };
const staff: SessionUser = { id: 3, email: "wrap-staff@test", name: "Wrap Staff", role: "STAFF" };

const DAY = 86_400_000;
const round = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);

let db: TestDb;
let prisma: PrismaClient;
let adv: typeof import("../src/server/api/advances");
let tds: typeof import("../src/server/api/tds");
let ext: typeof import("../src/server/api/ext/tds");
let ledgerLib: typeof import("../src/lib/partyLedger");
let lib: typeof import("../src/lib/advances");
let T: typeof import("../src/lib/tds");
let perms: typeof import("../src/lib/permissions");
let accDash: typeof import("../src/lib/dashboards/accounting");
let salesDash: typeof import("../src/lib/dashboards/sales");
let period: typeof import("../src/lib/dashboards/period");
let today: Date;
const ago = (n: number) => new Date(today.getTime() - n * DAY);

const ids = {
  custLedger: 0, supPlain: 0, both: 0, supTds: 0, supNoPan: 0,
  invLedger: 0, billPlain: 0, billTds: 0, sec194C: 0, sec194J: 0,
};
// Advances and TDS deductions created along the way
const A = { s1: 0, s1No: "", ded1: 0, ded1No: "", pay1: 0, s3: 0, ded3: 0, s4: 0, ded4: 0, ded5: 0 };

before(async () => {
  db = await setupPrismaTestDb();
  prisma = db.prisma;
  adv = await import("../src/server/api/advances");
  tds = await import("../src/server/api/tds");
  ext = await import("../src/server/api/ext/tds");
  ledgerLib = await import("../src/lib/partyLedger");
  lib = await import("../src/lib/advances");
  T = await import("../src/lib/tds");
  perms = await import("../src/lib/permissions");
  accDash = await import("../src/lib/dashboards/accounting");
  salesDash = await import("../src/lib/dashboards/sales");
  period = await import("../src/lib/dashboards/period");
  const { businessDay } = await import("../src/lib/format");
  today = businessDay();

  const assets = await prisma.account.create({ data: { code: "1000", name: "Assets", type: "ASSET", isGroup: true } });
  const liabilities = await prisma.account.create({ data: { code: "2000", name: "Liabilities", type: "LIABILITY", isGroup: true } });
  for (const [code, name, type, parentId] of [
    ["1005", "Cash in Hand", "ASSET", assets.id], ["1100", "Sundry Debtors", "ASSET", assets.id], ["1200", "Bank", "ASSET", assets.id],
    ["2100", "Sundry Creditors", "LIABILITY", liabilities.id],
  ] as const) await prisma.account.create({ data: { code, name, type, parentId } });

  const party = async (code: string, name: string, type: "CUSTOMER" | "SUPPLIER" | "BOTH", data: Record<string, unknown> = {}) =>
    (await prisma.party.create({ data: { code, name, type, stateCode: 27, ...data } })).id;
  ids.custLedger = await party("W-C1", "Wrap Customer One", "CUSTOMER");
  ids.supPlain = await party("W-S1", "Wrap Supplier One", "SUPPLIER");
  ids.both = await party("W-B1", "Wrap Trading Both", "BOTH");
  ids.supTds = await party("W-S2", "Wrap Toolroom Contractors Pvt Ltd", "SUPPLIER", { panNo: "AAFCT6789D", tdsApplicable: true, tdsSection: "194C" });
  ids.supNoPan = await party("W-S3", "Wrap Unregistered Fabricator", "SUPPLIER", { tdsApplicable: true, tdsSection: "194C" });

  const farDue = new Date("2099-12-31T00:00:00.000Z");
  ids.invLedger = (await prisma.salesInvoice.create({
    data: { number: "INV-W-1", date: ago(5), dueDate: farDue, partyId: ids.custLedger, status: "ISSUED", subtotal: 11800, total: 11800 },
  })).id;
  ids.billPlain = (await prisma.vendorBill.create({
    data: { number: "VB-W-1", date: ago(6), partyId: ids.supPlain, status: "POSTED", subtotal: 20000, gstTotal: 3600, total: 23600 },
  })).id;
  ids.billTds = (await prisma.vendorBill.create({
    data: { number: "VB-W-2", date: ago(3), partyId: ids.supTds, status: "POSTED", subtotal: 10000, gstTotal: 1800, total: 11800 },
  })).id;
  const sections = await prisma.tdsSection.findMany();
  ids.sec194C = sections.find((s) => s.code === "194C")?.id ?? 0;
  ids.sec194J = sections.find((s) => s.code === "194J(b)")?.id ?? 0;
  assert.ok(ids.sec194C && ids.sec194J, "the migrations seed the section master");
});

after(async () => {
  await db?.cleanup();
});

/** The latest journal whose narration starts with `prefix`: asserts it balances, returns net debit per account. */
async function journal(prefix: string): Promise<Record<string, number>> {
  const j = await prisma.journalEntry.findFirstOrThrow({
    where: { narration: { startsWith: prefix } },
    orderBy: { id: "desc" },
    include: { lines: { include: { account: true } } },
  });
  const dr = round(j.lines.reduce((s, l) => s + Number(l.debit), 0));
  const cr = round(j.lines.reduce((s, l) => s + Number(l.credit), 0));
  assert.equal(dr, cr, `journal "${j.narration}" balances`);
  const net: Record<string, number> = {};
  for (const l of j.lines) net[l.account.code] = round((net[l.account.code] ?? 0) + Number(l.debit) - Number(l.credit));
  return net;
}

/** Ledger balance (debit − credit) of one account across every journal. */
async function ledger(code: string): Promise<number> {
  const lines = await prisma.journalLine.findMany({ where: { account: { code } } });
  return round(lines.reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0));
}

const create = (body: Record<string, unknown>, user: SessionUser = staff) => call(adv.createAdvance(body, user));
const act = (id: number, action: string, body: Record<string, unknown>, user: SessionUser = staff) => call(adv.advanceAction(id, action, body, user));
const advance = (id: number) => prisma.partyAdvance.findUniqueOrThrow({ where: { id } });
const partyRow = (id: number) => prisma.party.findUniqueOrThrow({ where: { id } });
const statement = async (id: number, side: "CUSTOMER" | "SUPPLIER") => ledgerLib.buildPartyStatement(prisma, await partyRow(id), side);
const balance = async (id: number) => {
  const b = (await ledgerLib.computePartyBalances(prisma, [await partyRow(id)])).get(id);
  assert.ok(b);
  return b;
};
const deduct = (id: number, body: Record<string, unknown>, user: SessionUser = admin) => call(tds.deductOnAdvance(id, body, user));
const cancelTds = (id: number, body: Record<string, unknown>, user: SessionUser = admin) => call(tds.cancelDeduction(id, body, user));

describe("party statements with advances", () => {
  it("lists the unallocated rest of a partly applied receipt and counts it as unapplied", () => {
    const rows = ledgerLib.buildPartyLedgerReceiptRows;
    const inv = { id: 7, number: "INV-W-7" };
    const receipt = { id: 1, number: "PAY-W-1", date: new Date("2026-11-02T00:00:00.000Z"), amount: 100, mode: "BANK", reference: "UTR-W-1" };

    const part = rows([], [{ ...receipt, allocations: [{ invoiceId: 7, amount: 60, invoice: inv }] }]);
    assert.deepEqual(part.rows.map((r) => [r.ref, r.credit, r.invoiceId ?? null]), [
      ["Receipt INV-W-7 · PAY-W-1 (BANK)", 60, 7],
      ["On-account receipt PAY-W-1 (BANK) · unallocated", 40, null],
    ]);
    assert.equal(part.unappliedCredits, 40);

    const full = rows([], [{ ...receipt, allocations: [{ invoiceId: 7, amount: 60, invoice: inv }, { invoiceId: 8, amount: 40, invoice: { id: 8, number: "INV-W-8" } }] }]);
    assert.equal(full.rows.length, 2, "a fully allocated receipt has no unallocated line");
    assert.equal(full.unappliedCredits, 0);
    const dust = rows([], [{ ...receipt, amount: 100.004, allocations: [{ invoiceId: 7, amount: 100, invoice: inv }] }]);
    assert.equal(dust.rows.length, 1, "no line for a rounding leftover");

    // The legacy InvoicePayment projection of an allocation still pairs with it (no double count)
    const legacy = rows(
      [{ id: 7, number: "INV-W-7", payments: [{ id: 70, invoiceId: 7, date: receipt.date, amount: 60, mode: "BANK", reference: "UTR-W-1" }] }],
      [{ ...receipt, allocations: [{ invoiceId: 7, amount: 60, invoice: inv }] }],
    );
    assert.equal(legacy.rows.length, 2);
    assert.ok(!legacy.rows.some((r) => r.ref.startsWith("Legacy receipt")));

    // An advance's own receipt: only the advance balance is unapplied (its refunds are their own lines)
    const advanceReceipt = (status: string, adjusted: number, refunded: number) => ({
      ...receipt, partyAdvance: { direction: "RECEIVED", status, amount: 100, adjustedAmount: adjusted, refundedAmount: refunded },
    });
    const adjusted = rows([], [{ ...advanceReceipt("PARTIALLY_ADJUSTED", 60, 30), allocations: [{ invoiceId: 7, amount: 60, invoice: inv }] }]);
    assert.equal(adjusted.rows[1].credit, 40, "the statement shows the whole unallocated part");
    assert.equal(adjusted.unappliedCredits, 10, "100 received − 60 adjusted − 30 refunded");
    assert.equal(rows([], [advanceReceipt("OPEN", 0, 25)]).unappliedCredits, 75);
    assert.equal(rows([], [advanceReceipt("REFUNDED", 0, 100)]).unappliedCredits, 0);
    assert.equal(rows([], [advanceReceipt("CANCELLED", 0, 0)]).unappliedCredits, 0);
    // The TDS settlement of a deduction on an advance adds nothing; other on-account documents count
    assert.equal(rows([], [{ ...receipt, mode: "TDS", tdsDeduction: { refType: "ADVANCE" } }]).unappliedCredits, 0);
    assert.equal(rows([], [{ ...receipt, mode: "TDS" }]).unappliedCredits, 100);
  });

  it("books a BOTH party's advance payments on the advance's side; other parties are unchanged", () => {
    const side = ledgerLib.paymentLedgerSide;
    assert.equal(side("RECEIPT", "BOTH"), "CUSTOMER");
    assert.equal(side("PAYMENT", "BOTH"), "SUPPLIER");
    assert.equal(side("RECEIPT", "BOTH", null), "CUSTOMER");
    assert.equal(side("PAYMENT", "BOTH", "RECEIVED"), "CUSTOMER", "a refund paid back to a customer");
    assert.equal(side("RECEIPT", "BOTH", "PAID"), "SUPPLIER", "a refund received from a supplier");
    assert.equal(side("PAYMENT", "CUSTOMER", "PAID"), "CUSTOMER");
    assert.equal(side("RECEIPT", "SUPPLIER", "RECEIVED"), "SUPPLIER");
    assert.equal(ledgerLib.paymentAdvanceDirection({ partyAdvance: { direction: "RECEIVED" } }), "RECEIVED");
    assert.equal(ledgerLib.paymentAdvanceDirection({ advanceRefund: { advance: { direction: "PAID" } } }), "PAID");
    assert.equal(ledgerLib.paymentAdvanceDirection({ partyAdvance: null, advanceRefund: null }), null);
  });

  it("closes a customer statement at the party balance when an advance is partly adjusted and partly refunded", async () => {
    const a = ok(await create({ direction: "RECEIVED", partyId: ids.custLedger, amount: 10000, mode: "BANK", reference: "UTR-W-10", date: iso(ago(10)) }));
    ok(await act(a.id, "adjust", { invoiceId: ids.invLedger, amount: 6000 }));
    ok(await act(a.id, "refund", { amount: 1000, mode: "BANK", reference: "NEFT-W-11" }));
    assert.equal(lib.advanceBalance(await advance(a.id)), 3000);

    const st = await statement(ids.custLedger, "CUSTOMER");
    assert.equal(st.closing, 2800, "invoice 11,800 − receipt 10,000 + refund 1,000");
    assert.equal((await balance(ids.custLedger)).receivable, 2800);
    assert.equal(st.unapplied, 3000, "the advance balance, not the 4,000 left unallocated (1,000 of it went back)");
    const unallocated = st.lines.filter((l) => l.ref.endsWith("· unallocated"));
    assert.equal(unallocated.length, 1);
    assert.equal(unallocated[0].credit, 4000);
    assert.match(unallocated[0].ref, /^On-account receipt PAY-\S+ \(BANK\) · unallocated$/);
    assert.equal(st.lines.find((l) => l.ref.startsWith("Receipt INV-W-1 ·"))?.credit, 6000);
    assert.equal(st.lines.find((l) => l.kind === "refund")?.debit, 1000);
    assert.ok(!st.lines.some((l) => l.ref.startsWith("Legacy receipt")), "the adjustment's invoice receipt pairs with its allocation");
  });

  it("counts only the open balance of supplier advances as unapplied", async () => {
    const at = async (closing: number, unapplied: number) => {
      const st = await statement(ids.supPlain, "SUPPLIER");
      assert.equal(st.closing, closing, "closing");
      assert.equal(st.unapplied, unapplied, "unapplied");
      assert.equal((await balance(ids.supPlain)).payable, closing, "the party balance agrees");
    };
    const x = ok(await create({ direction: "PAID", partyId: ids.supPlain, amount: 10000, mode: "BANK", reference: "NEFT-W-30", date: iso(ago(5)) }));
    await at(13600, 10000);
    ok(await act(x.id, "adjust", { vendorBillId: ids.billPlain, amount: 10000 }));
    assert.equal((await advance(x.id)).status, "ADJUSTED");
    await at(13600, 0);

    const y = ok(await create({ direction: "PAID", partyId: ids.supPlain, amount: 5000, mode: "BANK", reference: "NEFT-W-31" }));
    await at(8600, 5000);
    ok(await act(y.id, "refund", { amount: 5000, mode: "BANK", reference: "NEFT-W-32" }));
    assert.equal((await advance(y.id)).status, "REFUNDED");
    await at(13600, 0);

    const z = ok(await create({ direction: "PAID", partyId: ids.supPlain, amount: 2000, mode: "BANK", reference: "NEFT-W-33" }));
    ok(await act(z.id, "refund", { amount: 500, mode: "BANK", reference: "NEFT-W-34" }));
    await at(12100, 1500);

    const w = ok(await create({ direction: "PAID", partyId: ids.supPlain, amount: 700, mode: "BANK", reference: "NEFT-W-35" }));
    ok(await act(w.id, "cancel", { reason: "Paid to the wrong account" }));
    await at(12100, 1500);
  });

  it("keeps a BOTH party's advance refunds on the advance's side, in statements and balances alike", async () => {
    const r = ok(await create({ direction: "RECEIVED", partyId: ids.both, amount: 3000, mode: "UPI", reference: "UPI-W-20" }));
    ok(await act(r.id, "refund", { amount: 1000, mode: "BANK", reference: "NEFT-W-21" }));
    const p = ok(await create({ direction: "PAID", partyId: ids.both, amount: 2000, mode: "BANK", reference: "NEFT-W-22" }));
    ok(await act(p.id, "refund", { amount: 500, mode: "BANK", reference: "NEFT-W-23" }));
    // An ordinary receipt on account still books by its direction
    await prisma.payment.create({ data: { number: "PAY-W-PLAIN", date: today, direction: "RECEIPT", partyId: ids.both, amount: 700, mode: "BANK", reference: "UTR-W-24" } });

    const customer = await statement(ids.both, "CUSTOMER");
    assert.equal(customer.closing, -2700, "Cr 2,700: the 2,000 customer advance left and the 700 receipt");
    assert.equal(customer.unapplied, 2700);
    assert.ok(customer.lines.some((l) => l.kind === "refund" && l.debit === 1000), "the customer refund stays on the customer side");
    const supplier = await statement(ids.both, "SUPPLIER");
    assert.equal(supplier.closing, -1500, "Dr 1,500: the supplier advance left");
    assert.equal(supplier.unapplied, 1500);
    assert.ok(supplier.lines.some((l) => l.kind === "refund" && l.credit === 500), "the supplier refund stays on the supplier side");

    const bal = await balance(ids.both);
    assert.deepEqual({ receivable: bal.receivable, payable: bal.payable, net: bal.net }, { receivable: -2700, payable: -1500, net: -1200 });
    // The whole-list path (more than 500 parties) gives the same figures
    const fillers = Array.from({ length: 500 }, (_, i) => ({ id: 900000 + i, type: "BOTH", openingBalance: 0, openingBalanceType: null }));
    const many = await ledgerLib.computePartyBalances(prisma, [await partyRow(ids.both), ...fillers]);
    assert.deepEqual(many.get(ids.both), bal);
  });
});

describe("TDS on supplier advances", () => {
  it("declares the route permission and refuses what it cannot deduct", async () => {
    const perm = ext.tdsExt.permission;
    assert.ok(perm);
    assert.deepEqual(perm("POST", ["tds", "advances", "5", "deduct"]), { kind: "module", module: "tds", action: "write" });
    assert.equal(perm("GET", ["tds", "advances", "5", "deduct"]), undefined);
    assert.equal(perm("POST", ["tds", "advances", "5"]), undefined);
    assert.equal(perms.can("STAFF", "tds", "write"), false, "staff record advances but do not deduct TDS");
    assert.equal(perms.can("MANAGER", "tds", "write"), true);

    const s1 = ok(await create({ direction: "PAID", partyId: ids.supTds, amount: 9800, mode: "BANK", reference: "NEFT-W-40" }));
    A.s1 = s1.id;
    A.s1No = s1.number;
    const c = ids.sec194C;
    const customer = ok(await create({ direction: "RECEIVED", partyId: ids.custLedger, amount: 1000, mode: "BANK", reference: "UTR-W-41" }));
    rejected(await deduct(customer.id, { sectionId: c }), 409, /supplier advances only/);
    rejected(await deduct(999999, { sectionId: c }), 404);
    rejected(await deduct(A.s1, {}), 400, /Choose the TDS section/);
    rejected(await deduct(A.s1, { sectionId: 999999 }), 404, /does not exist/);
    await prisma.tdsSection.update({ where: { id: ids.sec194J }, data: { isActive: false } });
    rejected(await deduct(A.s1, { sectionId: ids.sec194J }), 422, /inactive/);
    rejected(await deduct(A.s1, { sectionId: c, baseAmount: 10001 }), 422, /base cannot be more than/);
    rejected(await deduct(A.s1, { sectionId: c, date: iso(new Date(today.getTime() + 2 * DAY)) }), 422, /future/);
    rejected(await deduct(A.s1, { sectionId: c, date: iso(ago(1)) }), 422, /before the advance date/);
    rejected(await deduct(A.s1, { sectionId: c, date: "31/12/2026" }), 400, /YYYY-MM-DD/);
    rejected(await deduct(A.s1, { sectionId: c, rate: 1 }), 422, /lower-deduction certificate \(s\.197\)/);
    rejected(await deduct(A.s1, { sectionId: c, rate: 0 }), 422, /more than 0%/);
    rejected(await deduct(A.s1, { sectionId: c, rate: 120 }), 400, /percentage/);
    assert.equal(await prisma.tdsDeduction.count(), 0, "refused requests leave nothing behind");
    assert.equal(await prisma.payment.count({ where: { partyId: ids.supTds } }), 1);
    assert.equal(Number((await advance(A.s1)).amount), 9800);
  });

  it("deducts TDS on a supplier advance: gross-up, 1150 / 2240 journal, settlement payment and register row", async () => {
    const before1150 = await ledger("1150");
    const res = ok(await deduct(A.s1, { sectionId: ids.sec194C, notes: "Tooling advance" }));
    A.ded1 = res.id;
    A.ded1No = res.number;
    A.pay1 = res.paymentId;
    assert.match(res.number, /^TDS-\d{2}-00001$/);
    assert.deepEqual(
      { amount: res.amount, base: res.base, rate: res.rate, cash: res.cash, gross: res.gross },
      { amount: 200, base: 10000, rate: 2, cash: 9800, gross: 10000 },
      "a company PAN (4th letter C) under 194C: 2% of the 9,800 paid grossed up",
    );
    assert.equal(res.dueDate, T.istDay(T.depositDueDate(today)));
    assert.ok(res.warnings.some((w: string) => /single-payment limit/.test(w)), "10,000 is within the 30,000 single limit of 194C");
    assert.ok(!res.warnings.some((w: string) => /interest/.test(w)), "deducted on the day the advance was paid");

    const row = await advance(A.s1);
    assert.equal(Number(row.amount), 10000, "gross: cash 9,800 + TDS 200");
    assert.equal(Number(row.tdsAmount), 200);
    assert.equal(lib.advanceCashAmount(row), 9800);
    assert.equal(lib.advanceBalance(row), 10000);
    assert.equal(row.status, "OPEN");

    assert.deepEqual(await journal(`Advance ${A.s1No} TDS ${res.number} u/s 194C deducted`), { "1150": 200, "2240": -200 });
    assert.equal(await ledger("1150"), round(before1150 + 200));
    assert.equal(iso((await prisma.journalEntry.findUniqueOrThrow({ where: { id: res.journalEntryId } })).date), iso(today));
    assert.equal((await prisma.account.findUniqueOrThrow({ where: { code: "2240" } })).type, "LIABILITY", "TDS Payable is created on first use");

    const pay = await prisma.payment.findUniqueOrThrow({ where: { id: res.paymentId } });
    assert.deepEqual(
      { direction: pay.direction, mode: pay.mode, vendorBillId: pay.vendorBillId, partyId: pay.partyId, amount: Number(pay.amount), reference: pay.reference },
      { direction: "PAYMENT", mode: "TDS", vendorBillId: null, partyId: ids.supTds, amount: 200, reference: res.number },
    );

    const ded = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: res.id } });
    assert.deepEqual({
      refType: ded.refType, refId: ded.refId, refNo: ded.refNo, baseAmount: Number(ded.baseAmount), rate: Number(ded.rate), amount: Number(ded.amount),
      panNo: ded.panNo, deducteeType: ded.deducteeType, status: ded.status, journalEntryId: ded.journalEntryId, paymentId: ded.paymentId,
      financialYear: ded.financialYear, quarter: ded.quarter, lowerDeductionCertNo: ded.lowerDeductionCertNo, createdById: ded.createdById,
    }, {
      refType: "ADVANCE", refId: A.s1, refNo: A.s1No, baseAmount: 10000, rate: 2, amount: 200,
      panNo: "AAFCT6789D", deducteeType: "COMPANY", status: "PENDING_DEPOSIT", journalEntryId: res.journalEntryId, paymentId: res.paymentId,
      financialYear: T.financialYearOf(today), quarter: T.quarterOf(today), lowerDeductionCertNo: null, createdById: admin.id,
    });
    assert.match(ded.notes ?? "", /Tooling advance/);

    const pending = (await tds.pendingDeposits()).find((r) => r.id === res.id);
    assert.ok(pending, "listed for deposit");
    assert.equal(pending.refHref, `/advances/${A.s1}`);
    assert.equal(pending.sectionCode, "194C");
    assert.equal(pending.overdue, false);

    const logs = await prisma.auditLog.findMany({
      where: { OR: [{ entity: "TdsDeduction", entityId: res.id }, { entity: "PartyAdvance", entityId: A.s1, action: "TDS" }] },
    });
    assert.deepEqual(logs.map((l) => l.action).sort(), ["CREATE", "TDS"]);
    for (const l of logs) {
      const details = JSON.parse(l.details ?? "{}");
      assert.equal(details.advance, A.s1No);
      assert.equal(details.amount, 200);
    }

    rejected(await deduct(A.s1, { sectionId: ids.sec194C }), 409, /already deducted on advance/);
  });

  it("keeps the TDS inside the advance on the supplier statement and the advance page", async () => {
    const st = await statement(ids.supTds, "SUPPLIER");
    assert.equal(st.unapplied, 10000, "the advance's gross balance; the TDS settlement adds nothing on top");
    assert.equal(st.closing, 1800, "bill 11,800 − cash 9,800 − TDS 200");
    assert.equal((await balance(ids.supTds)).payable, 1800);
    const line = st.lines.find((l) => l.ref.startsWith("TDS on advance"));
    assert.ok(line, "the settlement line says what it is");
    assert.equal(line.debit, 200);

    const page = await adv.loadAdvance(A.s1);
    assert.ok(page);
    assert.deepEqual(
      { amount: page.amount, tdsAmount: page.tdsAmount, cashAmount: page.cashAmount, balance: page.balance, refundable: page.refundable },
      { amount: 10000, tdsAmount: 200, cashAmount: 9800, balance: 10000, refundable: 9800 },
    );
    assert.deepEqual(page.tds.map((t) => [t.number, t.amount, t.section, t.status, t.challanNo]), [[A.ded1No, 200, "194C", "PENDING_DEPOSIT", null]]);
    assert.ok(page.journals.some((j) => j.narration.includes(`TDS ${A.ded1No} u/s 194C deducted`)), "the TDS journal is listed on the advance");
  });

  it("refunds only the cash part of a supplier advance that carries TDS", async () => {
    rejected(await act(A.s1, "refund", { amount: 10001, mode: "BANK", reference: "NEFT-W-42" }), 422, /more than the unadjusted balance/);
    rejected(
      await act(A.s1, "refund", { amount: 9801, mode: "BANK", reference: "NEFT-W-42" }), 422,
      /^Only the cash part \(₹9,800\.00\) can be refunded — cancel the TDS deduction to reverse the rest$/,
    );
    ok(await act(A.s1, "refund", { amount: 800, mode: "BANK", reference: "NEFT-W-42" }));
    const page = await adv.loadAdvance(A.s1);
    assert.equal(page?.balance, 9200);
    assert.equal(page?.refundable, 9000);
    rejected(await act(A.s1, "refund", { amount: 9000.01, mode: "BANK", reference: "NEFT-W-43" }), 422, /Only the cash part \(₹9,000\.00\)/);
    const st = await statement(ids.supTds, "SUPPLIER");
    assert.equal(st.unapplied, 9200);
    assert.equal(st.closing, 2600);

    // Customer advances carry no TDS; the refundable part is never negative
    assert.equal(adv.advanceRefundable({ direction: "RECEIVED", status: "OPEN", amount: 500, adjustedAmount: 100, refundedAmount: 0, tdsAmount: 0 }), 400);
    assert.equal(adv.advanceRefundable({ direction: "PAID", status: "PARTIALLY_ADJUSTED", amount: 500, adjustedAmount: 400, refundedAmount: 0, tdsAmount: 200 }), 0);
    assert.equal(adv.advanceRefundable({ direction: "PAID", status: "CANCELLED", amount: 500, adjustedAmount: 0, refundedAmount: 0, tdsAmount: 0 }), 0);
  });

  it("rolls a reversal back whole when the advance no longer carries the TDS balance", async () => {
    ok(await act(A.s1, "adjust", { vendorBillId: ids.billTds, amount: 9100 }));
    const journalsBefore = await prisma.journalEntry.count();
    rejected(await cancelTds(A.ded1, { reason: "Wrong section" }), 409, /beyond its cash part/);
    const ded = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: A.ded1 } });
    assert.equal(ded.status, "PENDING_DEPOSIT");
    assert.equal(ded.paymentId, A.pay1);
    assert.ok(await prisma.payment.findUnique({ where: { id: A.pay1 } }), "the settlement payment is still there");
    const row = await advance(A.s1);
    assert.equal(Number(row.amount), 10000);
    assert.equal(Number(row.tdsAmount), 200);
    assert.equal(await prisma.journalEntry.count(), journalsBefore, "no reversal journal");
    assert.equal(await prisma.auditLog.count({ where: { entity: "TdsDeduction", entityId: A.ded1, action: "CANCEL" } }), 0);

    const adj = await prisma.advanceAdjustment.findFirstOrThrow({ where: { advanceId: A.s1, reversedAt: null } });
    ok(await act(A.s1, "reverse-adjustment", { adjustmentId: adj.id, reason: "Bill on hold" }));
    assert.equal(lib.advanceBalance(await advance(A.s1)), 9200);
  });

  it("reverses a TDS deduction on an advance: advance, settlement payment, journal and register", async () => {
    const before2240 = await ledger("2240");
    rejected(await cancelTds(A.ded1, {}), 400);
    ok(await cancelTds(A.ded1, { reason: "Section to be reviewed" }));

    const ded = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: A.ded1 } });
    assert.equal(ded.status, "CANCELLED");
    assert.equal(ded.paymentId, null);
    assert.match(ded.notes ?? "", /Section to be reviewed/);
    assert.equal(await prisma.payment.findUnique({ where: { id: A.pay1 } }), null, "the settlement payment is removed");
    const row = await advance(A.s1);
    assert.deepEqual(
      { amount: Number(row.amount), tds: Number(row.tdsAmount), refunded: Number(row.refundedAmount), adjusted: Number(row.adjustedAmount), status: row.status },
      { amount: 9800, tds: 0, refunded: 800, adjusted: 0, status: "OPEN" },
    );
    assert.deepEqual(await journal(`Advance ${A.s1No} TDS ${A.ded1No} u/s 194C reversed: Section to be reviewed`), { "2240": 200, "1150": -200 });
    assert.equal(await ledger("2240"), round(before2240 + 200));
    assert.equal(await ledger("2240"), 0, "nothing is left payable to the government");
    assert.ok(!(await tds.pendingDeposits()).some((r) => r.id === A.ded1));

    const st = await statement(ids.supTds, "SUPPLIER");
    assert.equal(st.unapplied, 9000);
    assert.equal(st.closing, 2800, "bill 11,800 − cash 9,800 + refund 800");
    assert.equal((await balance(ids.supTds)).payable, 2800);
    assert.equal((await adv.loadAdvance(A.s1))?.refundable, 9000);
    assert.equal(await prisma.auditLog.count({ where: { entity: "TdsDeduction", entityId: A.ded1, action: "CANCEL" } }), 1);
    assert.equal(await prisma.auditLog.count({ where: { entity: "PartyAdvance", entityId: A.s1, action: "TDS_REVERSE" } }), 1);
    rejected(await cancelTds(A.ded1, { reason: "Again" }), 409, /already reversed/);
  });

  it("takes a lower-deduction certificate rate through the API route", async () => {
    const s3 = ok(await create({ direction: "PAID", partyId: ids.supTds, amount: 4950, mode: "BANK", reference: "NEFT-W-50" }));
    A.s3 = s3.id;
    const post = ext.tdsExt.post;
    assert.ok(post);
    const req = (id: string) => new NextRequest(`http://localhost/api/tds/advances/${id}/deduct`, { method: "POST" });
    const badId = await post(req("abc"), ["tds", "advances", "abc", "deduct"], { sectionId: ids.sec194C }, admin);
    assert.equal(badId?.status, 400);
    const res = await post(req(String(A.s3)), ["tds", "advances", String(A.s3), "deduct"], { sectionId: ids.sec194C, rate: 1, lowerDeductionCertNo: "LDC-W-0042" }, admin);
    assert.equal(res?.status, 201);
    const body = await res.json();
    assert.deepEqual({ base: body.base, amount: body.amount, rate: body.rate, gross: body.gross }, { base: 5000, amount: 50, rate: 1, gross: 5000 });
    A.ded3 = body.id;
    const ded = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: body.id } });
    assert.equal(ded.lowerDeductionCertNo, "LDC-W-0042");
    assert.equal(Number(ded.rate), 1);
  });

  it("deducts at the no-PAN rate (s.206AA) and warns about a late deduction", async () => {
    const s4 = ok(await create({ direction: "PAID", partyId: ids.supNoPan, amount: 8000, mode: "BANK", reference: "NEFT-W-60", date: iso(ago(2)) }));
    A.s4 = s4.id;
    rejected(await deduct(A.s4, { sectionId: ids.sec194C, rate: 2 }), 422, /no valid PAN: TDS is deducted at 20% \(s\.206AA\)/);
    const res = ok(await deduct(A.s4, { sectionId: ids.sec194C }));
    A.ded4 = res.id;
    assert.deepEqual({ rate: res.rate, base: res.base, amount: res.amount, gross: res.gross }, { rate: 20, base: 10000, amount: 2000, gross: 10000 });
    assert.ok(res.warnings.some((w: string) => /no valid PAN/.test(w)));
    assert.ok(res.warnings.some((w: string) => /interest/.test(w)), "deducted two days after the advance was paid");
    const ded = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: res.id } });
    assert.equal(ded.panNo, null);
    assert.equal(ded.deducteeType, "OTHER");
    assert.equal((await adv.loadAdvance(A.s4))?.refundable, 8000);
  });

  it("lists an old deduction as overdue for deposit", async () => {
    const s5 = ok(await create({ direction: "PAID", partyId: ids.supTds, amount: 4900, mode: "BANK", reference: "NEFT-W-70", date: iso(ago(90)) }));
    const res = ok(await deduct(s5.id, { sectionId: ids.sec194C, date: iso(ago(90)) }));
    A.ded5 = res.id;
    assert.equal(res.amount, 100);
    assert.ok(!res.warnings.some((w: string) => /interest/.test(w)), "deducted on the advance date");
    const row = (await tds.pendingDeposits()).find((r) => r.id === res.id);
    assert.equal(row?.overdue, true);
  });
});

describe("dashboards", () => {
  it("accounting: cash totals leave out TDS settlements; TDS pending and open-advance tiles", async () => {
    const now = new Date();
    // TDS a customer withheld from us: a settlement document, no money in
    await prisma.payment.create({ data: { number: "PAY-W-TDSR", date: today, direction: "RECEIPT", partyId: ids.custLedger, amount: 50, mode: "TDS", reference: "TDSR-W-1" } });
    const d = await accDash.loadAccountingDashboard(now, { tds: true, advances: true });

    const { start, end } = period.monthBounds(now);
    const month = await prisma.payment.findMany({ where: { date: { gte: start, lt: end } } });
    const sum = (direction: string, tdsMode: boolean) =>
      round(month.filter((p) => p.direction === direction && (p.mode === "TDS") === tdsMode).reduce((s, p) => s + Number(p.amount), 0));
    const count = (direction: string) => month.filter((p) => p.direction === direction && p.mode !== "TDS").length;
    assert.ok(sum("PAYMENT", true) >= 2050, "this month's TDS settlements on advances (2,000 + 50)");
    assert.equal(sum("RECEIPT", true), 50);
    assert.deepEqual(d.paymentsOut, { amount: sum("PAYMENT", false), count: count("PAYMENT") });
    assert.deepEqual(d.receipts, { amount: sum("RECEIPT", false), count: count("RECEIPT") });
    assert.ok(d.payments.some((p) => p.mode === "TDS" && p.direction === "PAYMENT"), "the recent-payments list still shows TDS documents");

    const tile = d.tdsPending;
    assert.ok(tile);
    const pending = await tds.pendingDeposits(now);
    assert.deepEqual(pending.map((r) => r.id).sort((a, b) => a - b), [A.ded3, A.ded4, A.ded5].sort((a, b) => a - b));
    assert.equal(tile.count, 3);
    assert.equal(tile.amount, 2150, "50 + 2,000 + 100");
    assert.equal(tile.overdueCount, 1);
    assert.equal(tile.overdue, 100);
    assert.equal(tile.nextDue, T.istDay(T.depositDueDate(today)));
    const kpis = await tds.tdsKpis(now);
    assert.equal(tile.amount, kpis.pendingDeposit, "the same figures as the TDS dashboard");
    assert.equal(tile.overdue, kpis.overdue);
    assert.equal(tile.interest, kpis.overdueInterest);
    assert.ok(tile.interest > 0, "interest runs on the overdue deduction");
    const gl = await tds.glCheck();
    assert.deepEqual({ ledger: gl.payable.ledger, register: gl.payable.register, difference: gl.payable.difference }, { ledger: 2150, register: 2150, difference: 0 },
      "TDS Payable (2240) agrees with the register after deductions on advances and a reversal");

    const open = d.openAdvances;
    assert.ok(open);
    // Customers: 3,000 (partly adjusted and refunded) + 2,000 (BOTH, part refunded) + 1,000.
    // Suppliers: 1,500 + 1,500 (BOTH) + 9,000 + 5,000, 10,000 and 5,000 (gross of their TDS).
    assert.deepEqual(open, { customer: 6000, customerCount: 3, supplier: 32000, supplierCount: 6 });
    assert.equal(open.supplier, await ledger("1150"), "equal to Advances to Suppliers in the books");
    assert.equal(open.customer, -(await ledger("2150")), "equal to Advances from Customers in the books");

    const plain = await accDash.loadAccountingDashboard(now);
    assert.equal(plain.tdsPending, null, "the tiles load only when asked for");
    assert.equal(plain.openAdvances, null);
  });

  it("sales: collections leave out advances, advance refunds and TDS documents", async () => {
    const d = await salesDash.loadSalesDashboard(new Date());
    const collected = d.trend[d.trend.length - 1].values[1];
    assert.equal(collected, 700, "only the ordinary 700 receipt counts this month");
  });
});

// Review fixes (kept after the dashboards: they add receipts, bills and deductions of their own).
describe("review fixes", () => {
  it("pairs a receipt with its InvoicePayment projection by IST day, one projection per receipt", () => {
    const rows = ledgerLib.buildPartyLedgerReceiptRows;
    const inv = { id: 7, number: "INV-W-7" };
    const at = (s: string) => new Date(s);
    // Written a few milliseconds apart (as scripts and older code did): still the same receipt
    const paired = rows(
      [{ id: 7, number: "INV-W-7", payments: [{ id: 71, invoiceId: 7, date: at("2026-12-23T15:12:12.959Z"), amount: 60, mode: "BANK", reference: "UTR-W-9" }] }],
      [{ id: 2, number: "PAY-W-2", date: at("2026-12-23T15:12:12.943Z"), amount: 60, mode: "BANK", reference: "UTR-W-9", allocations: [{ invoiceId: 7, amount: 60, invoice: inv }] }],
    );
    assert.equal(paired.rows.length, 1, "no legacy double of the allocation");
    assert.equal(paired.rows[0].credit, 60);
    // A second, identical legacy row is a receipt of its own; another IST day never pairs
    const extra = rows(
      [{ id: 7, number: "INV-W-7", payments: [
        { id: 71, invoiceId: 7, date: at("2026-12-23T15:12:12.959Z"), amount: 60, mode: "BANK", reference: "UTR-W-9" },
        { id: 72, invoiceId: 7, date: at("2026-12-23T04:00:00.000Z"), amount: 60, mode: "BANK", reference: "UTR-W-9" },
        { id: 73, invoiceId: 7, date: at("2026-12-23T19:00:00.000Z"), amount: 60, mode: "BANK", reference: "UTR-W-9" },
      ] }],
      [{ id: 2, number: "PAY-W-2", date: at("2026-12-23T15:12:12.943Z"), amount: 60, mode: "BANK", reference: "UTR-W-9", allocations: [{ invoiceId: 7, amount: 60, invoice: inv }] }],
    );
    assert.deepEqual(extra.rows.map((r) => r.ref.startsWith("Legacy receipt")), [false, true, true],
      "one projection pairs; the identical one and the one on 24 Dec IST (19:00 UTC) stay visible");
    assert.equal(round(extra.rows.reduce((s, r) => s + r.credit, 0)), 180);
  });

  it("keeps a statement equal to the party balance when a receipt's projection was written a moment later", async () => {
    const partyId = (await prisma.party.create({ data: { code: "W-C9", name: "Wrap Customer Nine", type: "CUSTOMER", stateCode: 27 } })).id;
    const invA = await prisma.salesInvoice.create({ data: { number: "INV-W-9A", date: ago(3), partyId, status: "ISSUED", subtotal: 1000, total: 1000 } });
    const invB = await prisma.salesInvoice.create({ data: { number: "INV-W-9B", date: ago(3), partyId, status: "ISSUED", subtotal: 500, total: 500 } });
    const stamp = new Date(ago(1).getTime() + 9.5 * 3_600_000 + 943); // 15:00:00.943 IST yesterday
    const pay = await prisma.payment.create({
      data: { number: "PAY-W-9", date: stamp, direction: "RECEIPT", partyId, amount: 900, mode: "BANK", reference: "UTR-W-90" },
    });
    for (const [inv, amt, ms] of [[invA, 600, 16], [invB, 300, 36]] as const) {
      await prisma.paymentAllocation.create({ data: { paymentId: pay.id, invoiceId: inv.id, amount: amt } });
      await prisma.invoicePayment.create({ data: { invoiceId: inv.id, date: new Date(stamp.getTime() + ms), amount: amt, mode: "BANK", reference: "UTR-W-90" } });
      await prisma.salesInvoice.update({ where: { id: inv.id }, data: { amountPaid: amt, status: "PARTIALLY_PAID" } });
    }
    const st = await statement(partyId, "CUSTOMER");
    assert.equal(st.closing, 600, "1,500 invoiced − 900 received, counted once");
    assert.equal((await balance(partyId)).receivable, st.closing);
    assert.ok(!st.lines.some((l) => l.ref.startsWith("Legacy receipt")));
  });

  it("reports the advance date as the 26Q paid / credited date of TDS on an advance", async () => {
    const ded = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: A.ded4 } });
    const ret = await tds.quarterlyReturn(ded.financialYear, ded.quarter);
    const row = ret.rows.find((r) => r.id === A.ded4);
    assert.ok(row, "listed in its quarter");
    assert.equal(row.date, iso(today), "deducted today");
    assert.equal(row.creditDate, iso((await advance(A.s4)).date), "the advance was paid two days earlier");
    assert.equal(row.creditDate, iso(ago(2)));
  });

  it("warns when the advance is already adjusted against a bill that carries TDS of its own", async () => {
    const bill = await prisma.vendorBill.create({
      data: { number: "VB-W-3", date: ago(1), partyId: ids.supTds, status: "PARTIALLY_PAID", subtotal: 5000, gstTotal: 900, total: 5900, amountPaid: 100, tdsAmount: 100 },
    });
    const s6 = ok(await create({ direction: "PAID", partyId: ids.supTds, amount: 2000, mode: "BANK", reference: "NEFT-W-80" }));
    ok(await act(s6.id, "adjust", { vendorBillId: bill.id, amount: 1000 }));
    const res = ok(await deduct(s6.id, { sectionId: ids.sec194C }));
    assert.ok(res.warnings.some((w: string) => /adjusted against vendor bill VB-W-3 that already carries TDS/.test(w)), JSON.stringify(res.warnings));
    ok(await cancelTds(res.id, { reason: "Already taxed on the bill" }));
    assert.equal(Number((await advance(s6.id)).amount), 2000, "back to its cash part");
  });
});
