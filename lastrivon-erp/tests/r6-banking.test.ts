import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Round 6 banking: chart-of-accounts create / edit guards, bank and cash ledgers with opening
// balances, receipts into a chosen bank ledger with bank charges, one supplier payment across
// several bills (over-allocation / other-party guards, excess to a supplier advance), customer
// excess to an advance, the single-bill pay endpoint, party ledger / aging and the day book.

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

const admin: SessionUser = { id: 1, email: "bank-admin@test", name: "Bank Admin", role: "ADMIN" };
const staff: SessionUser = { id: 3, email: "bank-staff@test", name: "Bank Staff", role: "STAFF" };

const DAY = 86_400_000;
const round = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);

let db: TestDb;
let coa: typeof import("../src/server/api/chartOfAccounts");
let banking: typeof import("../src/server/api/banking");
let ext: typeof import("../src/server/api/ext/banking");
let journalLib: typeof import("../src/lib/journal");
let today: Date;
const ago = (n: number) => new Date(today.getTime() - n * DAY);

const ids = {
  assets: 0, expenses: 0, cash: 0, bank: 0,
  custA: 0, custB: 0, supA: 0, supB: 0,
  invA: 0, invB: 0, invC: 0, billA: 0, billB: 0, billC: 0, billDraft: 0,
  pune: 0, petty: 0, courier: 0,
};

before(async () => {
  db = await setupPrismaTestDb();
  coa = await import("../src/server/api/chartOfAccounts");
  banking = await import("../src/server/api/banking");
  ext = await import("../src/server/api/ext/banking");
  journalLib = await import("../src/lib/journal");
  const { businessDay } = await import("../src/lib/format");
  today = businessDay();
  const { prisma } = db;

  const group = (code: string, name: string, type: "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE") =>
    prisma.account.create({ data: { code, name, type, isGroup: true } });
  const assets = await group("1000", "Assets", "ASSET");
  const liabilities = await group("2000", "Liabilities", "LIABILITY");
  const equity = await group("3000", "Equity", "EQUITY");
  await group("4000", "Income", "INCOME");
  const expenses = await group("5000", "Expenses", "EXPENSE");
  ids.assets = assets.id;
  ids.expenses = expenses.id;
  ids.cash = (await prisma.account.create({ data: { code: "1005", name: "Cash in Hand", type: "ASSET", parentId: assets.id, isCash: true } })).id;
  await prisma.account.create({ data: { code: "1100", name: "Sundry Debtors", type: "ASSET", parentId: assets.id } });
  ids.bank = (await prisma.account.create({ data: { code: "1200", name: "Bank — Deccan Demo Bank A/C 4455", type: "ASSET", parentId: assets.id, isBank: true, bankName: "Deccan Demo Bank" } })).id;
  await prisma.account.create({ data: { code: "2100", name: "Sundry Creditors", type: "LIABILITY", parentId: liabilities.id } });
  await prisma.account.create({ data: { code: "3200", name: "Opening Balance Equity", type: "EQUITY", parentId: equity.id } });

  const party = (code: string, name: string, type: "CUSTOMER" | "SUPPLIER") => prisma.party.create({ data: { code, name, type, stateCode: 27 } });
  ids.custA = (await party("R6-C1", "Banking Customer One", "CUSTOMER")).id;
  ids.custB = (await party("R6-C2", "Banking Customer Two", "CUSTOMER")).id;
  ids.supA = (await party("R6-S1", "Banking Supplier One", "SUPPLIER")).id;
  ids.supB = (await party("R6-S2", "Banking Supplier Two", "SUPPLIER")).id;

  const farDue = new Date("2099-12-31T00:00:00.000Z");
  const invoice = (number: string, partyId: number, total: number) =>
    prisma.salesInvoice.create({ data: { number, date: ago(5), dueDate: farDue, partyId, status: "ISSUED", subtotal: total, total } });
  ids.invA = (await invoice("INV-R6-1", ids.custA, 1000)).id;
  ids.invB = (await invoice("INV-R6-2", ids.custA, 500)).id;
  ids.invC = (await invoice("INV-R6-3", ids.custB, 800)).id;
  const bill = (number: string, partyId: number, total: number, status: "POSTED" | "DRAFT" = "POSTED") =>
    prisma.vendorBill.create({ data: { number, date: ago(4), dueDate: farDue, partyId, status, subtotal: total, total } });
  ids.billA = (await bill("VB-R6-1", ids.supA, 5000)).id;
  ids.billB = (await bill("VB-R6-2", ids.supA, 3000)).id;
  ids.billC = (await bill("VB-R6-3", ids.supB, 2000)).id;
  ids.billDraft = (await bill("VB-R6-4", ids.supA, 700, "DRAFT")).id;
});

after(async () => {
  await db?.cleanup();
});

/** Net debit per account code of the latest journal whose narration starts with `prefix` (asserts it balances). */
async function journal(prefix: string): Promise<Record<string, number>> {
  const j = await db.prisma.journalEntry.findFirstOrThrow({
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

const account = (code: string) => db.prisma.account.findUniqueOrThrow({ where: { code } });
const pay = (body: Record<string, unknown>, user: SessionUser = staff) => call(banking.createPayment(body, user));
const billRow = (id: number) => db.prisma.vendorBill.findUniqueOrThrow({ where: { id } });
const invoiceRow = (id: number) => db.prisma.salesInvoice.findUniqueOrThrow({ where: { id } });

describe("round 6 banking", () => {
  it("declares the routes it serves and leaves the masters list alone", () => {
    const permission = ext.bankingExt.permission!;
    const accountsWrite = { kind: "module", module: "accounts", action: "write" };
    assert.deepEqual(permission("POST", ["accounts"]), accountsWrite);
    assert.deepEqual(permission("PUT", ["accounts", "7"]), accountsWrite);
    assert.deepEqual(permission("GET", ["accounts", "tree"]), { kind: "module", module: "accounts", action: "read" });
    assert.equal(permission("GET", ["accounts"]), undefined, "the bare list stays with the masters handlers");
    assert.deepEqual(permission("GET", ["bank-accounts"]), { kind: "module", module: "accounts", action: "read" });
    assert.deepEqual(permission("GET", ["bank-accounts", "options"]), { kind: "module", module: "payments", action: "read" });
    assert.deepEqual(permission("POST", ["bank-accounts"]), accountsWrite);
    assert.deepEqual(permission("POST", ["bank-accounts", "4", "opening"]), accountsWrite);
    assert.deepEqual(permission("PUT", ["bank-accounts", "4"]), accountsWrite);
    assert.deepEqual(permission("GET", ["payments", "9"]), { kind: "module", module: "payments", action: "read" });
    assert.deepEqual(permission("GET", ["reports", "day-book"]), { kind: "module", module: "reports", action: "read" });
    assert.equal(permission("DELETE", ["accounts", "7"]), undefined);
    assert.equal(permission("POST", ["accounts", "abc"]), undefined);
  });

  it("creates accounts with unique codes under a group of the same type; Staff cannot", async () => {
    rejected(await call(coa.createAccount({ code: "5800", name: "Courier", type: "EXPENSE", parentId: ids.expenses }, staff)), 403);
    const created = ok(await call(coa.createAccount({ code: "5800", name: "Courier & Postage", type: "EXPENSE", parentId: ids.expenses, description: "Couriers" }, admin)));
    ids.courier = created.id;
    const row = await account("5800");
    assert.equal(row.parentId, ids.expenses);
    assert.equal(row.isGroup, false);
    rejected(await call(coa.createAccount({ code: "5800", name: "Again", type: "EXPENSE" }, admin)), 409, /already used/);
    rejected(await call(coa.createAccount({ code: "5810", name: "Wrong parent", type: "EXPENSE", parentId: ids.assets }, admin)), 422, /expense group/);
    rejected(await call(coa.createAccount({ code: "5820", name: "Under a ledger", type: "EXPENSE", parentId: ids.courier }, admin)), 422, /not a group/);
    rejected(await call(coa.createAccount({ code: "1290", name: "Bank group", type: "ASSET", isGroup: true, isBank: true, parentId: ids.assets }, admin)), 422, /postable asset/);
    rejected(await call(coa.createAccount({ code: "bad code!", name: "X", type: "EXPENSE" }, admin)), 422);
    const audit = await db.prisma.auditLog.findFirst({ where: { entity: "Account", entityId: ids.courier, action: "CREATE" } });
    assert.ok(audit, "the create is audited");
  });

  it("guards system accounts and accounts with postings or a balance", async () => {
    rejected(await call(coa.updateAccount(ids.bank, { code: "1299" }, admin)), 409, /system account/);
    rejected(await call(coa.updateAccount(ids.bank, { type: "EXPENSE" }, admin)), 409, /system account/);
    rejected(await call(coa.updateAccount(ids.bank, { isActive: false }, admin)), 409, /system account/);
    // renaming a system account is fine
    ok(await call(coa.updateAccount(ids.bank, { name: "Bank — Deccan Demo Bank current A/C 4455" }, admin)));
    // only the cash and bank system ledgers may carry the cash / bank flag, each in its own role
    const debtors = await account("1100");
    rejected(await call(coa.updateAccount(debtors.id, { isBank: true }, admin)), 422, /system ledger/);
    rejected(await call(coa.updateAccount(ids.cash, { isCash: false, isBank: true }, admin)), 422, /system ledger/);
    ok(await call(coa.updateAccount(ids.cash, { name: "Cash in Hand" }, admin)));

    await db.prisma.$transaction((tx) => journalLib.postJournal(ago(2), "Courier charges paid", [
      { accountCode: "5800", debit: 120 }, { accountCode: "1005", credit: 120 },
    ], tx));
    rejected(await call(coa.updateAccount(ids.courier, { code: "5801" }, admin)), 409, /journal postings/);
    rejected(await call(coa.updateAccount(ids.courier, { isGroup: true }, admin)), 409, /journal postings/);
    rejected(await call(coa.updateAccount(ids.courier, { isActive: false }, admin)), 409, /balance of ₹120\.00 Dr/);
    rejected(await call(coa.updateAccount(ids.expenses, { isGroup: false }, admin)), 409, /must stay a group/);
    rejected(await call(coa.updateAccount(ids.expenses, { parentId: ids.courier }, admin)), 422);

    const tree = await coa.accountTree(db.prisma);
    const expensesRow = tree.find((r) => r.code === "5000");
    assert.equal(expensesRow?.rollup, 120, "the group rolls up the balances below it");
    assert.equal(tree.find((r) => r.code === "1005")?.net, -120);
  });

  it("creates bank and cash ledgers with an opening balance journal (once per ledger)", async () => {
    const res = ok(await call(coa.createBankLedger({
      kind: "BANK", name: "Bank — Pune Industrial Demo Bank A/C 3321", bankName: "Pune Industrial Demo Bank",
      bankAccountNo: "6011 0003 321", bankIfsc: "dmpi0003321", bankBranch: "Pimpri", openingBalance: 25000, openingDate: iso(ago(10)),
    }, admin)));
    ids.pune = res.id;
    assert.equal(res.code, "1201", "the next free bank code");
    assert.ok(res.journalNumber);
    const pune = await account("1201");
    assert.equal(pune.isBank, true);
    assert.equal(pune.parentId, ids.assets, "under the group of the default bank ledger");
    assert.equal(pune.bankIfsc, "DMPI0003321");
    assert.equal(pune.bankAccountNo, "60110003321");
    assert.deepEqual(await journal("Opening balance 1201 · "), { "1201": 25000, "3200": -25000 });
    rejected(await call(coa.postLedgerOpening(ids.pune, { amount: 100 }, admin)), 409, /already has its opening balance/);

    const cash = ok(await call(coa.createBankLedger({ kind: "CASH", name: "Petty cash — shop floor" }, admin)));
    ids.petty = cash.id;
    assert.equal(cash.code, "1006");
    assert.equal((await account("1006")).isCash, true);
    rejected(await call(coa.createBankLedger({ kind: "BANK", name: "Bad IFSC", bankIfsc: "XX12" }, admin)), 422, /IFSC/);
    rejected(await call(coa.updateBankLedger(ids.courier, { name: "Not a ledger" }, admin)), 404);

    const rows = await coa.bankLedgerRows(db.prisma);
    assert.equal(rows.find((r) => r.code === "1201")?.balance, 25000);
    assert.equal(rows.find((r) => r.code === "1201")?.openingJournal?.number, res.journalNumber);
    rejected(await call(coa.updateBankLedger(ids.pune, { isActive: false }, admin)), 409, /carries a balance/);
  });

  it("receives into a chosen bank ledger with bank charges: Dr ledger amount − charges, Dr Bank Charges, Cr Debtors", async () => {
    rejected(await pay({ direction: "RECEIPT", partyId: ids.custA, mode: "NEFT", accountId: ids.petty, amount: 1000, allocations: [{ invoiceId: ids.invA, amount: 1000 }] }), 422, /not a bank ledger/);
    rejected(await pay({ direction: "RECEIPT", partyId: ids.custA, mode: "CASH", bankCharges: 5, amount: 1000, allocations: [{ invoiceId: ids.invA, amount: 1000 }] }), 422, /no bank charges/);
    rejected(await pay({ direction: "RECEIPT", partyId: ids.custA, mode: "NEFT", chequeNo: "123456", amount: 1000, allocations: [{ invoiceId: ids.invA, amount: 1000 }] }), 422, /CHEQUE/);
    rejected(await pay({ direction: "RECEIPT", partyId: ids.custA, mode: "WIRE", amount: 1000 }), 400, /Invalid payment mode/);

    const res = ok(await pay({
      direction: "RECEIPT", partyId: ids.custA, date: iso(ago(1)), mode: "NEFT", accountId: ids.pune, bankCharges: 15,
      reference: "UTR DEMON26121200871", amount: 1000, allocations: [{ invoiceId: ids.invA, amount: 1000 }],
    }));
    assert.equal(res.advance, null);
    const payment = await db.prisma.payment.findUniqueOrThrow({ where: { id: res.id } });
    assert.equal(payment.accountId, ids.pune);
    assert.equal(Number(payment.bankCharges), 15);
    assert.deepEqual(await journal(`Payment ${res.number} (`), { "1201": 985, "5720": 15, "1100": -1000 });
    assert.equal((await account("5720")).parentId, ids.expenses, "Bank Charges is created under Expenses");
    assert.equal((await invoiceRow(ids.invA)).status, "PAID");

    const cheque = ok(await pay({
      direction: "RECEIPT", partyId: ids.custB, date: iso(ago(1)), mode: "CHEQUE", chequeNo: "004512", chequeDate: iso(ago(2)),
      amount: 300, allocations: [{ invoiceId: ids.invC, amount: 300 }],
    }));
    const chequeRow = await db.prisma.payment.findUniqueOrThrow({ where: { id: cheque.id } });
    assert.equal(chequeRow.chequeNo, "004512");
    assert.equal(iso(chequeRow.chequeDate as Date), iso(ago(2)));
    assert.equal(chequeRow.accountId, ids.bank, "no ledger chosen: the default bank ledger 1200");
    assert.deepEqual(await journal(`Payment ${cheque.number} (`), { "1200": 300, "1100": -300 });
  });

  it("keeps a customer's excess over the allocated invoices as a customer advance", async () => {
    const res = ok(await pay({
      direction: "RECEIPT", partyId: ids.custA, date: iso(ago(1)), mode: "UPI", amount: 800, allocations: [{ invoiceId: ids.invB, amount: 500 }],
    }));
    assert.ok(res.advance, "an advance is created for the excess");
    assert.equal(res.advance.amount, 300);
    assert.equal((await invoiceRow(ids.invB)).status, "PAID");
    const main = await db.prisma.payment.findUniqueOrThrow({ where: { id: res.id } });
    assert.equal(Number(main.amount), 500, "the receipt carries what it settles");
    assert.match(main.notes ?? "", /recorded as customer advance/);
    const advance = await db.prisma.partyAdvance.findUniqueOrThrow({ where: { id: res.advance.id } });
    assert.equal(advance.direction, "RECEIVED");
    assert.equal(advance.partyId, ids.custA);
    assert.equal(Number(advance.amount), 300);
    const loaded = await banking.loadPayment(res.id, db.prisma);
    assert.equal(loaded?.excessAdvance?.amount, 300);
    assert.equal(loaded?.allocatedTotal, 500);
    // an allocation above an invoice's outstanding is still refused
    rejected(await pay({ direction: "RECEIPT", partyId: ids.custB, amount: 900, allocations: [{ invoiceId: ids.invC, amount: 600 }] }), 400, /exceeds outstanding/);
  });

  it("pays one supplier across several bills; over-allocation, other party and draft bills are refused", async () => {
    const before = Number((await billRow(ids.billB)).amountPaid);
    rejected(await pay({ direction: "PAYMENT", partyId: ids.supA, mode: "RTGS", amount: 8100, allocations: [{ vendorBillId: ids.billA, amount: 5000 }, { vendorBillId: ids.billB, amount: 2500 }, { vendorBillId: ids.billB, amount: 600 }] }), 400, /exceeds outstanding on VB-R6-2/);
    assert.equal(Number((await billRow(ids.billA)).amountPaid), 0, "nothing is written when one allocation fails");
    assert.equal(Number((await billRow(ids.billB)).amountPaid), before);
    rejected(await pay({ direction: "PAYMENT", partyId: ids.supA, mode: "RTGS", amount: 2000, allocations: [{ vendorBillId: ids.billC, amount: 2000 }] }), 400, /another party/);
    rejected(await pay({ direction: "PAYMENT", partyId: ids.supA, mode: "RTGS", amount: 700, allocations: [{ vendorBillId: ids.billDraft, amount: 700 }] }), 409, /open posted bills/);
    rejected(await pay({ direction: "RECEIPT", partyId: ids.supA, mode: "RTGS", amount: 100, allocations: [{ vendorBillId: ids.billA, amount: 100 }] }), 400, /supplier payments/);
    rejected(await pay({ direction: "PAYMENT", partyId: ids.supA, amount: 200, allocations: [{ vendorBillId: ids.billA, amount: 100 }, { invoiceId: ids.invC, amount: 100 }] }), 422, /not both/);
    rejected(await pay({ direction: "PAYMENT", partyId: ids.supA, amount: 4000, allocations: [{ vendorBillId: ids.billA, amount: 5000 }] }), 400, /less than the sum/);

    const res = ok(await pay({
      direction: "PAYMENT", partyId: ids.supA, date: iso(ago(1)), mode: "RTGS", accountId: ids.pune, bankCharges: 25,
      reference: "RTGS DEMOR52026120400212", amount: 7000,
      allocations: [{ vendorBillId: ids.billA, amount: 5000 }, { vendorBillId: ids.billB, amount: 1000 }],
    }));
    const a = await billRow(ids.billA);
    const b = await billRow(ids.billB);
    assert.equal(a.status, "PAID");
    assert.equal(b.status, "PARTIALLY_PAID");
    assert.equal(Number(b.amountPaid), 1000);
    const allocations = await db.prisma.paymentAllocation.findMany({ where: { paymentId: res.id }, orderBy: { id: "asc" } });
    assert.deepEqual(allocations.map((x) => [x.vendorBillId, Number(x.amount)]), [[ids.billA, 5000], [ids.billB, 1000]]);
    assert.deepEqual(await journal(`Payment ${res.number} (`), { "2100": 6000, "5720": 25, "1201": -6025 });
    assert.ok(res.advance, "the excess is a supplier advance");
    assert.equal(res.advance.amount, 1000);
    const advance = await db.prisma.partyAdvance.findUniqueOrThrow({ where: { id: res.advance.id }, include: { payment: true } });
    assert.equal(advance.direction, "PAID");
    assert.equal(advance.payment?.accountId, ids.pune, "the advance leaves the same bank ledger");

    const loaded = await banking.loadPayment(res.id, db.prisma);
    assert.deepEqual(loaded?.documents.map((d) => [d.kind, d.number, d.amount]), [["bill", "VB-R6-1", 5000], ["bill", "VB-R6-2", 1000]]);

    // party ledger and payables aging read the allocations: nothing of the payment is on account
    const party = await db.prisma.party.findUniqueOrThrow({ where: { id: ids.supA } });
    const { buildPartyStatement } = await import("../src/lib/partyLedger");
    const statement = await buildPartyStatement(db.prisma, party, "SUPPLIER");
    const line = statement.lines.find((l) => l.ref.includes(res.number));
    assert.ok(line, "the payment is on the statement");
    assert.match(line.ref, /^Payment .* · VB-R6-1, VB-R6-2/);
    assert.equal(line.href, `/payments/${res.id}`);
    assert.equal(statement.unapplied, 1000, "only the supplier advance is unapplied");
    const { loadLedgerAging } = await import("../src/lib/aging");
    const aging = await loadLedgerAging(db.prisma, "SUPPLIER");
    assert.equal(aging.rows.some((r) => r.key === `PAY:${res.id}`), false, "the multi-bill payment is not on account");
    const open = aging.rows.filter((r) => r.partyId === ids.supA && r.kind === "BILL");
    assert.deepEqual(open.map((r) => [r.number, r.outstanding]), [["VB-R6-2", 2000]]);
  });

  it("still pays a single bill through POST /vendor-bills/:id/pay, with cheque details", async () => {
    rejected(await call(banking.payVendorBill(ids.billB, { amount: 2500, mode: "BANK" }, staff)), 400, /exceeds outstanding/);
    const res = ok(await call(banking.payVendorBill(ids.billB, { amount: 2000, mode: "CHEQUE", chequeNo: "778812", chequeDate: iso(ago(1)), date: iso(ago(1)) }, staff)));
    const payment = await db.prisma.payment.findUniqueOrThrow({ where: { id: res.paymentId } });
    assert.equal(payment.vendorBillId, ids.billB);
    assert.equal(payment.chequeNo, "778812");
    assert.equal((await billRow(ids.billB)).status, "PAID");
    assert.deepEqual(await journal(`Payment ${payment.number} (`), { "2100": 2000, "1200": -2000 });
  });

  it("lists every posted voucher in the day book with its type and source document", async () => {
    const { resolvePeriod } = await import("../src/server/api/reports");
    const { dayBookData, dayBookCsv } = await import("../src/server/api/dayBook");
    const period = await resolvePeriod({ from: iso(ago(20)), to: iso(today) }, db.prisma, "month");
    const book = await dayBookData(db.prisma, period);
    assert.ok(book.rows.length >= 8);
    for (let i = 1; i < book.rows.length; i++) assert.ok(book.rows[i - 1].day <= book.rows[i].day, "date order");
    assert.equal(round(book.totals.debit), round(book.totals.credit));
    const receipt = book.rows.find((r) => r.type === "RECEIPT");
    assert.ok(receipt?.source?.href?.startsWith("/payments/"), "a receipt links to its payment");
    assert.ok(book.rows.some((r) => r.type === "PAYMENT"));
    assert.ok(book.rows.some((r) => r.type === "OPENING"));
    assert.ok(book.rows.some((r) => r.type === "ADVANCE" && r.source?.href?.startsWith("/advances/")));
    const payments = await dayBookData(db.prisma, period, "PAYMENT");
    assert.ok(payments.rows.length > 0 && payments.rows.every((r) => r.type === "PAYMENT"));
    const csv = dayBookCsv(book);
    assert.match(csv.split(/\r?\n/)[0], /Date/);

    const res = await ext.bankingExt.get!(new NextRequest(`http://localhost/api/reports/day-book?from=${iso(ago(20))}&to=${iso(today)}&type=NOPE`), ["reports", "day-book"], admin);
    assert.equal(res?.status, 400);
  });
});
