import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Party advances: receive from customers / pay suppliers, adjust against invoices and vendor bills
// (settled exactly like receipts and bill payments), reverse, refund, cancel — journals balanced,
// caps and status rules enforced server-side, permissions checked.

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

const staff: SessionUser = { id: 3, email: "adv-staff@test", name: "Advance Staff", role: "STAFF" };
const operator: SessionUser = { id: 9, email: "adv-operator@test", name: "Shop Operator", role: "OPERATOR" };
const engineer: SessionUser = { id: 10, email: "adv-engineer@test", name: "Project Engineer", role: "PROJECT_ENGINEER" };

const DAY = 86_400_000;
const round = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);

let db: TestDb;
let adv: typeof import("../src/server/api/advances");
let ext: typeof import("../src/server/api/ext/advances");
let perms: typeof import("../src/lib/permissions");
let lib: typeof import("../src/lib/advances");
let today: Date;
const ago = (n: number) => new Date(today.getTime() - n * DAY);

// Fixtures
const ids = {
  custA: 0, custB: 0, supA: 0, both: 0, inactive: 0,
  soA: 0, soB: 0, poA: 0, poDraft: 0, piA: 0, piB: 0,
  invA: 0, invSmall: 0, invDraft: 0, invB: 0, billA: 0, billDraft: 0,
};
// Advances created along the way
const A = { a1: 0, s1: 0, bothCash: 0, custBUpi: 0, proforma: 0 };

before(async () => {
  db = await setupPrismaTestDb();
  adv = await import("../src/server/api/advances");
  ext = await import("../src/server/api/ext/advances");
  perms = await import("../src/lib/permissions");
  lib = await import("../src/lib/advances");
  const { businessDay } = await import("../src/lib/format");
  today = businessDay();
  const { prisma } = db;

  const assets = await prisma.account.create({ data: { code: "1000", name: "Assets", type: "ASSET", isGroup: true } });
  const liabilities = await prisma.account.create({ data: { code: "2000", name: "Liabilities", type: "LIABILITY", isGroup: true } });
  for (const [code, name, type, parentId] of [
    ["1005", "Cash in Hand", "ASSET", assets.id], ["1100", "Sundry Debtors", "ASSET", assets.id], ["1200", "Bank", "ASSET", assets.id],
    ["2100", "Sundry Creditors", "LIABILITY", liabilities.id],
  ] as const) await prisma.account.create({ data: { code, name, type, parentId } });

  const party = (code: string, name: string, type: "CUSTOMER" | "SUPPLIER" | "BOTH", isActive = true) =>
    prisma.party.create({ data: { code, name, type, isActive, stateCode: 27 } });
  ids.custA = (await party("T-C1", "Test Customer One", "CUSTOMER")).id;
  ids.custB = (await party("T-C2", "Test Customer Two", "CUSTOMER")).id;
  ids.supA = (await party("T-S1", "Test Supplier One", "SUPPLIER")).id;
  ids.both = (await party("T-B1", "Test Trader Both", "BOTH")).id;
  ids.inactive = (await party("T-C9", "Dormant Customer", "CUSTOMER", false)).id;

  ids.soA = (await prisma.salesOrder.create({ data: { number: "SO-T-1", date: ago(20), partyId: ids.custA, status: "CONFIRMED", total: 50000 } })).id;
  ids.soB = (await prisma.salesOrder.create({ data: { number: "SO-T-2", date: ago(20), partyId: ids.custB, status: "CONFIRMED", total: 30000 } })).id;
  ids.poA = (await prisma.purchaseOrder.create({ data: { number: "PO-T-1", date: ago(20), partyId: ids.supA, status: "APPROVED", total: 70800 } })).id;
  ids.poDraft = (await prisma.purchaseOrder.create({ data: { number: "PO-T-2", date: ago(20), partyId: ids.supA, status: "DRAFT", total: 5000 } })).id;
  ids.piA = (await prisma.proformaInvoice.create({ data: { number: "PI-T-1", date: ago(15), partyId: ids.custA, salesOrderId: ids.soA, status: "SENT", total: 20000 } })).id;
  ids.piB = (await prisma.proformaInvoice.create({ data: { number: "PI-T-2", date: ago(15), partyId: ids.custB, status: "SENT", total: 9000 } })).id;

  const farDue = new Date("2099-12-31T00:00:00.000Z");
  const invoice = (number: string, partyId: number, total: number, status: "ISSUED" | "DRAFT") =>
    prisma.salesInvoice.create({ data: { number, date: ago(5), dueDate: farDue, partyId, status, subtotal: total, total } });
  ids.invA = (await invoice("INV-T-1", ids.custA, 11800, "ISSUED")).id;
  ids.invSmall = (await invoice("INV-T-2", ids.custA, 1000, "ISSUED")).id;
  ids.invDraft = (await invoice("INV-T-3", ids.custA, 2000, "DRAFT")).id;
  ids.invB = (await invoice("INV-T-4", ids.custB, 5000, "ISSUED")).id;
  ids.billA = (await prisma.vendorBill.create({ data: { number: "VB-T-1", date: ago(3), partyId: ids.supA, status: "POSTED", subtotal: 50000, gstTotal: 9000, total: 59000 } })).id;
  ids.billDraft = (await prisma.vendorBill.create({ data: { number: "VB-T-2", date: ago(3), partyId: ids.supA, status: "DRAFT", subtotal: 1000, gstTotal: 180, total: 1180 } })).id;
});

after(async () => {
  await db?.cleanup();
});

/** The journal (latest first) whose narration starts with `prefix`: asserts it balances, returns net debit per account. */
async function journal(prefix: string): Promise<Record<string, number>> {
  const j = await db.prisma.journalEntry.findFirstOrThrow({
    where: { narration: { startsWith: prefix } },
    orderBy: { id: "desc" },
    include: { lines: { include: { account: true } } },
  });
  const dr = round(j.lines.reduce((s, l) => s + Number(l.debit), 0));
  const cr = round(j.lines.reduce((s, l) => s + Number(l.credit), 0));
  assert.equal(dr, cr, `journal "${j.narration}" balances`);
  assert.equal(round(Number(j.totalDebit)), dr);
  const net: Record<string, number> = {};
  for (const l of j.lines) net[l.account.code] = round((net[l.account.code] ?? 0) + Number(l.debit) - Number(l.credit));
  return net;
}

/** Ledger balance (debit − credit) of one account across every journal. */
async function ledger(code: string): Promise<number> {
  const lines = await db.prisma.journalLine.findMany({ where: { account: { code } } });
  return round(lines.reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0));
}

const create = (body: Record<string, unknown>, user: SessionUser = staff) => call(adv.createAdvance(body, user));
const act = (id: number, action: string, body: Record<string, unknown>, user: SessionUser = staff) => call(adv.advanceAction(id, action, body, user));
const advance = (id: number) => db.prisma.partyAdvance.findUniqueOrThrow({ where: { id }, include: { payment: true } });
const invoiceRow = (id: number) => db.prisma.salesInvoice.findUniqueOrThrow({ where: { id } });
const billRow = (id: number) => db.prisma.vendorBill.findUniqueOrThrow({ where: { id } });

describe("party advances", () => {
  it("declares permissions for every route and refuses roles without access", async () => {
    const { can } = perms;
    for (const role of ["ADMIN", "MANAGER", "STAFF"] as const) assert.equal(can(role, "advances", "write"), true, role);
    for (const role of ["PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR", "VENDOR"] as const) assert.equal(can(role, "advances", "read"), false, role);
    const permission = ext.advancesExt.permission!;
    const read = { kind: "module", module: "advances", action: "read" };
    const write = { kind: "module", module: "advances", action: "write" };
    assert.equal(ext.advancesExt.name, "advances");
    assert.deepEqual(permission("GET", ["advances"]), read);
    assert.deepEqual(permission("GET", ["advances", "summary"]), read);
    assert.deepEqual(permission("GET", ["advances", "party-context"]), read);
    assert.deepEqual(permission("GET", ["advances", "7"]), read);
    assert.deepEqual(permission("GET", ["advances", "7", "targets"]), read);
    assert.deepEqual(permission("POST", ["advances"]), write);
    for (const action of ["adjust", "refund", "cancel", "reverse-adjustment"]) assert.deepEqual(permission("POST", ["advances", "7", action]), write);
    assert.deepEqual(permission("PUT", ["advances", "7"]), write);
    assert.equal(permission("POST", ["advances", "7", "delete"]), undefined);
    assert.equal(permission("POST", ["advances", "abc", "adjust"]), undefined);
    assert.equal(permission("DELETE", ["advances", "7"]), undefined);
    assert.equal(permission("GET", ["payments"]), undefined);

    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 100 }, operator), 403);
    rejected(await call(ext.advancesExt.get!(new NextRequest("http://localhost/api/advances"), ["advances"], engineer)), 403);
  });

  it("receives a customer advance: on-account receipt + Dr Bank / Cr Advances from Customers", async () => {
    const res = ok(await create({
      direction: "RECEIVED", partyId: ids.custA, date: iso(ago(10)), amount: "10,000", mode: "BANK",
      reference: "UTR-1001", salesOrderId: ids.soA, notes: "Advance against the order",
    }));
    A.a1 = res.id;
    const a1 = await advance(A.a1);
    assert.match(a1.number, /^ADV-\d{2}-00001$/);
    assert.equal(a1.status, "OPEN");
    assert.equal(Number(a1.amount), 10000);
    assert.equal(a1.accountCode, "1200");
    assert.equal(a1.salesOrderId, ids.soA);
    assert.equal(a1.createdById, staff.id);
    assert.ok(a1.payment, "every advance has its receipt document");
    assert.equal(a1.payment.direction, "RECEIPT");
    assert.equal(a1.payment.partyId, ids.custA);
    assert.equal(a1.payment.invoiceId, null);
    assert.equal(Number(a1.payment.amount), 10000);
    assert.equal(a1.payment.mode, "BANK");
    assert.equal(a1.payment.reference, `${a1.number} / UTR-1001`);
    assert.deepEqual(await journal(`Advance ${a1.number} received`), { "1200": 10000, "2150": -10000 });
    const created = await db.prisma.journalEntry.findUniqueOrThrow({ where: { id: a1.journalEntryId! } });
    assert.equal(iso(created.date), iso(ago(10)));
    const acc2150 = await db.prisma.account.findUniqueOrThrow({ where: { code: "2150" } });
    assert.equal(acc2150.type, "LIABILITY", "Advances from Customers is created on first use");

    // Proforma tag: the proforma's sales order is picked up
    const viaPi = ok(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 1000, mode: "UPI", proformaId: ids.piA }));
    A.proforma = viaPi.id;
    const piAdv = await advance(A.proforma);
    assert.equal(piAdv.proformaInvoiceId, ids.piA);
    assert.equal(piAdv.salesOrderId, ids.soA);
    assert.equal(piAdv.accountCode, "1200", "UPI moves through the bank ledger");
  });

  it("validates customer advances: party, amount, date, mode, links and caps", async () => {
    rejected(await create({ partyId: ids.custA, amount: 100 }), 422, /received from a customer or paid to a supplier/);
    rejected(await create({ direction: "RECEIVED", amount: 100 }), 422, /select the customer/i);
    rejected(await create({ direction: "RECEIVED", partyId: ids.supA, amount: 100 }), 422, /not a customer/);
    rejected(await create({ direction: "RECEIVED", partyId: ids.inactive, amount: 100 }), 422, /inactive/);
    rejected(await create({ direction: "RECEIVED", partyId: 999999, amount: 100 }), 404);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 0 }), 422, /more than zero/);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: -5 }), 422, /more than zero/);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: "abc" }), 422);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA }), 422, /enter the advance amount/i);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 100, date: iso(new Date(today.getTime() + 2 * DAY)) }), 422, /future/);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 100, mode: "CHEQUE" }), 422, /cheque number/);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 100, mode: "CARD" }), 422);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 100, purchaseOrderId: ids.poA }), 422, /purchase order/);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 100, salesOrderId: ids.soB }), 422, /another customer/);
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 100, proformaId: ids.piB }), 422, /another customer/);
    // soA is worth 50,000 and carries 11,000 already
    rejected(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 39500, salesOrderId: ids.soA }), 422, /more than its value/);

    // Section 269ST: cash from one person in a day must stay below 2,00,000
    const day = iso(ago(2));
    ok(await create({ direction: "RECEIVED", partyId: ids.custB, amount: 150000, mode: "CASH", date: day }));
    rejected(await create({ direction: "RECEIVED", partyId: ids.custB, amount: 50000, mode: "CASH", date: day }), 422, /269ST/);
    const upi = ok(await create({ direction: "RECEIVED", partyId: ids.custB, amount: 50000, mode: "UPI", reference: "UPI-55", date: day }));
    A.custBUpi = upi.id;
    assert.deepEqual(await journal(`Advance ${upi.number} received`), { "1200": 50000, "2150": -50000 });
    const cashAdv = await db.prisma.partyAdvance.findFirstOrThrow({ where: { partyId: ids.custB, mode: "CASH" } });
    assert.equal(cashAdv.accountCode, "1005");
    assert.deepEqual(await journal(`Advance ${cashAdv.number} received`), { "1005": 150000, "2150": -150000 });
    assert.equal(await db.prisma.partyAdvance.count({ where: { partyId: ids.custA } }), 2, "refused requests leave nothing behind");
  });

  it("pays a supplier advance against an approved purchase order: Dr Advances to Suppliers / Cr Bank", async () => {
    rejected(await create({ direction: "PAID", partyId: ids.supA, amount: 1000, purchaseOrderId: ids.poDraft }), 409, /Approve purchase order/);
    rejected(await create({ direction: "PAID", partyId: ids.custA, amount: 1000 }), 422, /not a supplier/);
    rejected(await create({ direction: "PAID", partyId: ids.supA, amount: 1000, salesOrderId: ids.soA }), 422, /sales order/);
    rejected(await create({ direction: "PAID", partyId: ids.supA, amount: 80000, purchaseOrderId: ids.poA }), 422, /more than its value/);
    const res = ok(await create({ direction: "PAID", partyId: ids.supA, date: iso(ago(8)), amount: 40000, mode: "BANK", reference: "NEFT-77", purchaseOrderId: ids.poA }));
    A.s1 = res.id;
    const s1 = await advance(A.s1);
    assert.equal(s1.direction, "PAID");
    assert.equal(s1.purchaseOrderId, ids.poA);
    assert.equal(s1.payment?.direction, "PAYMENT");
    assert.equal(s1.payment?.vendorBillId, null);
    assert.deepEqual(await journal(`Advance ${s1.number} paid`), { "1150": 40000, "1200": -40000 });
    assert.equal((await db.prisma.account.findUniqueOrThrow({ where: { code: "1150" } })).type, "ASSET");

    // A party set up as both can take either direction; cash goes through Cash in Hand
    const both = ok(await create({ direction: "PAID", partyId: ids.both, amount: 500, mode: "CASH" }));
    A.bothCash = both.id;
    assert.deepEqual(await journal(`Advance ${both.number} paid`), { "1150": 500, "1005": -500 });
  });

  it("adjusts a customer advance against invoices exactly like a receipt", async () => {
    const a1 = await advance(A.a1);
    rejected(await act(A.a1, "adjust", { allocations: [{ vendorBillId: ids.billA, amount: 100 }] }), 422, /sales invoices only/);
    rejected(await act(A.a1, "adjust", { allocations: [{ invoiceId: ids.invB, amount: 100 }] }), 422, /another customer/);
    rejected(await act(A.a1, "adjust", { allocations: [{ invoiceId: ids.invDraft, amount: 100 }] }), 409, /not open/);
    rejected(await act(A.a1, "adjust", { allocations: [{ invoiceId: ids.invSmall, amount: 1500 }] }), 422, /outstanding/);
    rejected(await act(A.a1, "adjust", { allocations: [{ invoiceId: ids.invA, amount: 6000 }, { invoiceId: ids.invA, amount: 6000 }] }), 422, /only .* unadjusted/);
    rejected(await act(A.a1, "adjust", { date: iso(ago(12)), allocations: [{ invoiceId: ids.invA, amount: 100 }] }), 422, /before the advance date/);
    rejected(await act(A.a1, "adjust", { date: iso(ago(7)), allocations: [{ invoiceId: ids.invA, amount: 100 }] }), 422, /before invoice/);
    rejected(await act(A.a1, "adjust", { allocations: [] }), 422, /at least one document/);
    rejected(await act(A.a1, "adjust", { allocations: [{ invoiceId: ids.invA, amount: 100 }] }, operator), 403);
    assert.equal(Number((await advance(A.a1)).adjustedAmount), 0, "failed adjustments roll back");
    assert.equal(Number((await invoiceRow(ids.invA)).amountPaid), 0);

    const res = ok(await act(A.a1, "adjust", { date: iso(ago(4)), notes: "Part adjustment", allocations: [{ invoiceId: ids.invA, amount: 6000 }] }));
    assert.equal(res.status, "PARTIALLY_ADJUSTED");
    const invA = await invoiceRow(ids.invA);
    assert.equal(Number(invA.amountPaid), 6000);
    assert.equal(invA.status, "PARTIALLY_PAID");
    const allocations = await db.prisma.paymentAllocation.findMany({ where: { paymentId: a1.paymentId! } });
    assert.equal(allocations.length, 1);
    assert.equal(allocations[0].invoiceId, ids.invA);
    assert.equal(Number(allocations[0].amount), 6000);
    const receipts = await db.prisma.invoicePayment.findMany({ where: { invoiceId: ids.invA } });
    assert.equal(receipts.length, 1);
    // Same date, mode and reference as the advance's Payment, so statements pair them.
    assert.equal(receipts[0].date.toISOString(), a1.payment!.date.toISOString());
    assert.equal(receipts[0].mode, a1.payment!.mode);
    assert.equal(receipts[0].reference, a1.payment!.reference);
    assert.equal(Number(receipts[0].amount), 6000);
    const adjustment = await db.prisma.advanceAdjustment.findFirstOrThrow({ where: { advanceId: A.a1 } });
    assert.equal(adjustment.paymentAllocationId, allocations[0].id);
    assert.equal(adjustment.invoicePaymentId, receipts[0].id);
    assert.equal(iso(adjustment.date), iso(ago(4)));
    assert.deepEqual(await journal(`Advance ${a1.number} adjusted against invoice INV-T-1`), { "2150": 6000, "1100": -6000 });
    let row = await advance(A.a1);
    assert.equal(Number(row.adjustedAmount), 6000);
    assert.equal(row.status, "PARTIALLY_ADJUSTED");
    assert.equal(lib.advanceBalance(row), 4000);

    // The rest across two invoices in one go
    ok(await act(A.a1, "adjust", { allocations: [{ invoiceId: ids.invA, amount: 3000 }, { invoiceId: ids.invSmall, amount: 1000 }] }));
    row = await advance(A.a1);
    assert.equal(row.status, "ADJUSTED");
    assert.equal(lib.advanceBalance(row), 0);
    assert.equal(Number((await invoiceRow(ids.invA)).amountPaid), 9000);
    const small = await invoiceRow(ids.invSmall);
    assert.equal(small.status, "PAID");
    assert.equal(Number(small.amountPaid), 1000);
    rejected(await act(A.a1, "adjust", { allocations: [{ invoiceId: ids.invA, amount: 100 }] }), 409, /nothing is left to adjust/);
    rejected(await act(A.a1, "refund", { amount: 100 }), 409, /nothing is left to refund/);
  });

  it("reverses an adjustment: the invoice reopens and the journal is reversed", async () => {
    const a1 = await advance(A.a1);
    const adjSmall = await db.prisma.advanceAdjustment.findFirstOrThrow({ where: { advanceId: A.a1, invoiceId: ids.invSmall } });
    rejected(await act(A.a1, "reverse-adjustment", { adjustmentId: adjSmall.id }), 422, /reason/);
    rejected(await act(A.a1, "reverse-adjustment", { adjustmentId: 999999, reason: "x" }), 404);
    rejected(await act(A.s1, "reverse-adjustment", { adjustmentId: adjSmall.id, reason: "x" }), 404, /not found on this advance/);
    ok(await act(A.a1, "reverse-adjustment", { adjustmentId: adjSmall.id, reason: "Wrong invoice" }));
    const small = await invoiceRow(ids.invSmall);
    assert.equal(Number(small.amountPaid), 0);
    assert.equal(small.status, "ISSUED");
    assert.equal(await db.prisma.invoicePayment.count({ where: { invoiceId: ids.invSmall } }), 0);
    assert.equal(await db.prisma.paymentAllocation.count({ where: { invoiceId: ids.invSmall } }), 0);
    const reversed = await db.prisma.advanceAdjustment.findUniqueOrThrow({ where: { id: adjSmall.id } });
    assert.ok(reversed.reversedAt);
    assert.equal(reversed.reversalReason, "Wrong invoice");
    assert.equal(reversed.invoicePaymentId, null);
    assert.equal(reversed.paymentAllocationId, null);
    assert.deepEqual(await journal(`Advance ${a1.number} adjustment against invoice INV-T-2 reversed`), { "1100": 1000, "2150": -1000 });
    const row = await advance(A.a1);
    assert.equal(Number(row.adjustedAmount), 9000);
    assert.equal(row.status, "PARTIALLY_ADJUSTED");
    rejected(await act(A.a1, "reverse-adjustment", { adjustmentId: adjSmall.id, reason: "again" }), 409, /already reversed/);
  });

  it("refunds the unadjusted balance to the customer through a payment document", async () => {
    const a1 = await advance(A.a1);
    rejected(await act(A.a1, "refund", { amount: 1500 }), 422, /more than the unadjusted balance/);
    rejected(await act(A.a1, "refund", { amount: 500, mode: "CHEQUE" }), 422, /cheque number/);
    rejected(await act(A.a1, "refund", { amount: 500, date: iso(ago(11)) }), 422, /before the advance date/);
    const res = ok(await act(A.a1, "refund", { amount: 1000, mode: "BANK", reference: "NEFT-RF-1", date: iso(ago(1)) }));
    assert.equal(res.status, "REFUNDED");
    const row = await advance(A.a1);
    assert.equal(Number(row.refundedAmount), 1000);
    assert.equal(row.status, "REFUNDED", "adjusted 9,000 + refunded 1,000 closes the advance");
    const refund = await db.prisma.advanceRefund.findFirstOrThrow({ where: { advanceId: A.a1 }, include: { payment: true } });
    assert.equal(refund.accountCode, "1200");
    assert.equal(refund.payment?.direction, "PAYMENT");
    assert.equal(refund.payment?.partyId, ids.custA);
    assert.equal(Number(refund.payment?.amount), 1000);
    assert.match(refund.payment?.reference ?? "", new RegExp(`^${a1.number} refund`));
    assert.deepEqual(await journal(`Advance ${a1.number} refunded to`), { "2150": 1000, "1200": -1000 });
    rejected(await act(A.a1, "refund", { amount: 1 }), 409);
    rejected(await act(A.a1, "cancel", { reason: "Mistake" }), 409, /reverse those adjustments/);
  });

  it("adjusts, refunds and reverses a supplier advance against a vendor bill", async () => {
    const s1 = await advance(A.s1);
    rejected(await act(A.s1, "adjust", { allocations: [{ invoiceId: ids.invA, amount: 100 }] }), 422, /vendor bills only/);
    rejected(await act(A.s1, "adjust", { allocations: [{ vendorBillId: ids.billDraft, amount: 100 }] }), 409, /not open/);
    ok(await act(A.s1, "adjust", { vendorBillId: ids.billA, amount: 30000 }));
    let bill = await billRow(ids.billA);
    assert.equal(Number(bill.amountPaid), 30000);
    assert.equal(bill.status, "PARTIALLY_PAID");
    assert.deepEqual(await journal(`Advance ${s1.number} adjusted against vendor bill VB-T-1`), { "2100": 30000, "1150": -30000 });
    let row = await advance(A.s1);
    assert.equal(row.status, "PARTIALLY_ADJUSTED");
    assert.equal(lib.advanceBalance(row), 10000);
    rejected(await act(A.s1, "adjust", { vendorBillId: ids.billA, amount: 29000 }), 422, /unadjusted/);

    // Refund received back from the supplier: a receipt document, Dr Bank / Cr Advances to Suppliers
    ok(await act(A.s1, "refund", { amount: 4000, mode: "UPI", reference: "UPI-REF-9" }));
    const refund = await db.prisma.advanceRefund.findFirstOrThrow({ where: { advanceId: A.s1 }, include: { payment: true } });
    assert.equal(refund.payment?.direction, "RECEIPT");
    assert.equal(refund.payment?.partyId, ids.supA);
    assert.deepEqual(await journal(`Advance ${s1.number} refund received from`), { "1200": 4000, "1150": -4000 });
    row = await advance(A.s1);
    assert.equal(lib.advanceBalance(row), 6000);
    assert.equal(row.status, "PARTIALLY_ADJUSTED");

    const adjustment = await db.prisma.advanceAdjustment.findFirstOrThrow({ where: { advanceId: A.s1 } });
    ok(await act(A.s1, "reverse-adjustment", { adjustmentId: adjustment.id, reason: "Bill disputed" }));
    bill = await billRow(ids.billA);
    assert.equal(Number(bill.amountPaid), 0);
    assert.equal(bill.status, "POSTED");
    assert.deepEqual(await journal(`Advance ${s1.number} adjustment against vendor bill VB-T-1 reversed`), { "1150": 30000, "2100": -30000 });
    row = await advance(A.s1);
    assert.equal(Number(row.adjustedAmount), 0);
    assert.equal(lib.advanceBalance(row), 36000);
    assert.equal(row.status, "OPEN");
  });

  it("cancels only while nothing is adjusted, refunded or TDS-deducted, reversing the journal exactly", async () => {
    const bothAdv = await advance(A.bothCash);
    rejected(await act(A.bothCash, "cancel", {}), 422, /reason/);
    ok(await act(A.bothCash, "cancel", { reason: "Entered twice" }));
    const cancelled = await advance(A.bothCash);
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.cancelReason, "Entered twice");
    assert.ok(cancelled.cancelledAt);
    assert.equal(cancelled.paymentId, null);
    assert.equal(await db.prisma.payment.findUnique({ where: { id: bothAdv.paymentId! } }), null, "the advance's payment document is removed");
    assert.deepEqual(await journal(`Advance ${bothAdv.number} cancelled`), { "1005": 500, "1150": -500 });
    rejected(await act(A.bothCash, "cancel", { reason: "again" }), 409, /already cancelled/);
    rejected(await act(A.bothCash, "adjust", { vendorBillId: ids.billA, amount: 100 }), 409, /cancelled/);
    rejected(await act(A.bothCash, "refund", { amount: 100 }), 409, /cancelled/);
    rejected(await call(adv.updateAdvance(A.bothCash, { notes: "x" }, staff)), 409, /cancelled/);

    // Adjusted, then reversed: may be cancelled
    const a2 = ok(await create({ direction: "RECEIVED", partyId: ids.custA, amount: 2000, mode: "BANK" }));
    ok(await act(a2.id, "adjust", { invoiceId: ids.invA, amount: 2000 }));
    assert.equal(Number((await invoiceRow(ids.invA)).amountPaid), 11000);
    rejected(await act(a2.id, "cancel", { reason: "Wrong party" }), 409, /reverse those adjustments/);
    const adj = await db.prisma.advanceAdjustment.findFirstOrThrow({ where: { advanceId: a2.id } });
    ok(await act(a2.id, "reverse-adjustment", { adjustmentId: adj.id, reason: "Wrong party" }));
    ok(await act(a2.id, "cancel", { reason: "Wrong party" }));
    assert.equal(Number((await invoiceRow(ids.invA)).amountPaid), 9000);
    assert.deepEqual(await journal(`Advance ${a2.number} cancelled`), { "2150": 2000, "1200": -2000 });

    // Refunded: can no longer be cancelled
    ok(await act(A.custBUpi, "refund", { amount: 50000, mode: "BANK" }));
    assert.equal((await advance(A.custBUpi)).status, "REFUNDED");
    rejected(await act(A.custBUpi, "cancel", { reason: "x" }), 409, /refund/);

    // TDS recorded on the advance blocks cancelling until the TDS is undone
    const s2 = ok(await create({ direction: "PAID", partyId: ids.supA, amount: 10000, mode: "BANK" }));
    await db.prisma.$transaction((tx) => adv.applyAdvanceTdsTx(tx, s2.id, 200));
    let row = await advance(s2.id);
    assert.equal(Number(row.amount), 10200);
    assert.equal(Number(row.tdsAmount), 200);
    assert.equal(lib.advanceCashAmount(row), 10000);
    assert.equal(Number(row.payment?.amount), 10000, "the payment document carries the cash part");
    rejected(await act(s2.id, "cancel", { reason: "Order dropped" }), 409, /TDS/);
    await assert.rejects(db.prisma.$transaction((tx) => adv.applyAdvanceTdsTx(tx, A.proforma, 50)), /supplier advances only/);
    await db.prisma.$transaction((tx) => adv.removeAdvanceTdsTx(tx, s2.id, 200));
    row = await advance(s2.id);
    assert.equal(Number(row.amount), 10000);
    assert.equal(Number(row.tdsAmount), 0);
    ok(await act(s2.id, "cancel", { reason: "Order dropped" }));
    assert.deepEqual(await journal(`Advance ${s2.number} cancelled`), { "1150": -10000, "1200": 10000 });
  });

  it("edits the reference and order tag, keeping the payment and invoice receipts in step", async () => {
    ok(await call(adv.updateAdvance(A.a1, { reference: "UTR-CHANGED" }, staff)));
    const a1 = await advance(A.a1);
    assert.equal(a1.reference, "UTR-CHANGED");
    assert.equal(a1.payment?.reference, `${a1.number} / UTR-CHANGED`);
    const live = await db.prisma.advanceAdjustment.findMany({ where: { advanceId: A.a1, reversedAt: null }, include: { invoicePayment: true } });
    assert.ok(live.length >= 2);
    for (const adjustment of live) assert.equal(adjustment.invoicePayment?.reference, a1.payment?.reference);
    rejected(await call(adv.updateAdvance(A.a1, { salesOrderId: ids.soB }, staff)), 422, /another customer/);
    ok(await call(adv.updateAdvance(A.a1, { salesOrderId: null }, staff)));
    assert.equal((await advance(A.a1)).salesOrderId, null);
    rejected(await call(adv.updateAdvance(A.a1, {}, staff)), 422, /Nothing to update/);
    rejected(await call(adv.updateAdvance(A.a1, { notes: "x" }, operator)), 403);
  });

  it("serves the list, detail, targets and party summary, and the books agree with the advances", async () => {
    const { advancesExt } = ext;
    const get = (path: string[], query = "") => call(advancesExt.get!(new NextRequest(`http://localhost/api/${path.join("/")}${query}`), path, staff));
    const list = ok(await get(["advances"], "?direction=RECEIVED"));
    assert.ok(list.rows.length >= 4);
    assert.ok(list.rows.every((r: Json) => r.direction === "RECEIVED"));
    const liveBalance = round(list.rows.filter((r: Json) => r.status !== "CANCELLED").reduce((s: number, r: Json) => s + r.balance, 0));
    assert.equal(list.totals.balance, liveBalance);
    const open = ok(await get(["advances"], `?direction=PAID&open=1&partyId=${ids.supA}`));
    assert.deepEqual(open.rows.map((r: Json) => r.id), [A.s1]);
    const search = ok(await get(["advances"], `?q=${(await advance(A.a1)).number}`));
    assert.deepEqual(search.rows.map((r: Json) => r.id), [A.a1]);

    const detail = ok(await get(["advances", String(A.a1)]));
    assert.equal(detail.number, (await advance(A.a1)).number);
    assert.equal(detail.adjustments.length, 3);
    assert.equal(detail.refunds.length, 1);
    // receipt, three adjustments, one reversal, one refund
    assert.equal(detail.journals.length, 6);
    for (const j of detail.journals) assert.equal(round(j.lines.reduce((s: number, l: Json) => s + l.debit - l.credit, 0)), 0);
    assert.ok(detail.history.some((h: Json) => h.action === "ADJUST"));
    rejected(await get(["advances", "999999"]), 404);

    const targets = ok(await get(["advances", String(A.s1), "targets"]));
    assert.deepEqual(targets.targets.map((t: Json) => [t.number, t.outstanding]), [["VB-T-1", 59000]]);
    assert.equal(targets.balance, 36000);

    const summary = ok(await get(["advances", "summary"]));
    const sup = summary.parties.find((p: Json) => p.partyId === ids.supA && p.direction === "PAID");
    assert.equal(sup.balance, 36000);
    assert.equal(sup.openDocsOutstanding, 59000);
    assert.equal(sup.adjustableNow, 36000);

    const context = ok(await get(["advances", "party-context"], `?direction=RECEIVED&partyId=${ids.custA}`));
    assert.ok(context.orders.some((o: Json) => o.kind === "SO" && o.id === ids.soA));
    assert.ok(context.orders.some((o: Json) => o.kind === "PI" && o.id === ids.piA));
    rejected(await get(["advances", "party-context"], `?partyId=${ids.custA}`), 422);

    // Create through the extension router, as the API does
    const viaApi = ok(await call(advancesExt.post!(new NextRequest("http://localhost/api/advances", { method: "POST" }), ["advances"], { direction: "PAID", partyId: ids.supA, amount: 750, mode: "UPI" }, staff)));
    assert.match(viaApi.number, /^ADV-/);
    assert.equal(await advancesExt.post!(new NextRequest("http://localhost/api/other", { method: "POST" }), ["other"], {}, staff), null, "other routes are left to the next handler");
    assert.equal(await advancesExt.get!(new NextRequest("http://localhost/api/advances/1/nope"), ["advances", "1", "nope"], staff), null);

    // Every journal balances, and the advance ledgers equal the open balances
    const journals = await db.prisma.journalEntry.findMany({ include: { lines: true } });
    for (const j of journals) {
      assert.equal(round(j.lines.reduce((s, l) => s + Number(l.debit), 0)), round(j.lines.reduce((s, l) => s + Number(l.credit), 0)), j.narration ?? "");
    }
    const all = await db.prisma.partyAdvance.findMany({ where: { status: { not: "CANCELLED" } } });
    const sum = (direction: "RECEIVED" | "PAID") => round(all.filter((a) => a.direction === direction).reduce((s, a) => s + lib.advanceBalance(a), 0));
    assert.equal(-(await ledger("2150")), sum("RECEIVED"), "Advances from Customers = unadjusted customer advances");
    assert.equal(await ledger("1150"), sum("PAID"), "Advances to Suppliers = unadjusted supplier advances");
    // Invoices settled by advances keep amountPaid = sum of their receipts
    for (const id of [ids.invA, ids.invSmall]) {
      const inv = await invoiceRow(id);
      const receipts = await db.prisma.invoicePayment.findMany({ where: { invoiceId: id } });
      assert.equal(Number(inv.amountPaid), round(receipts.reduce((s, r) => s + Number(r.amount), 0)));
    }
    // Debtors moved only by adjustments (no invoice journals in this test): credit = live invoice adjustments
    const liveInvoiceAdj = await db.prisma.advanceAdjustment.findMany({ where: { invoiceId: { not: null }, reversedAt: null } });
    assert.equal(-(await ledger("1100")), round(liveInvoiceAdj.reduce((s, a) => s + Number(a.amount), 0)));
  });
});
