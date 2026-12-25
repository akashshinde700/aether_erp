import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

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
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, message?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message");
  if (message) assert.match(String(result.body.error), message);
}
function rejectsWith(status: number, message?: RegExp) {
  return (err: unknown) => {
    const e = err as { status?: number; message?: string };
    assert.equal(e.status, status, String(e.message));
    if (message) assert.match(String(e.message), message);
    return true;
  };
}

const user = (id: number, role: SessionUser["role"], name: string = role): SessionUser => ({ id, email: `${role.toLowerCase()}@books.test`, name, role });
const admin = user(1, "ADMIN", "Books Admin");
const manager = user(2, "MANAGER", "Books Manager");
const staff = user(3, "STAFF");
const operator = user(4, "OPERATOR");
const vendor = user(5, "VENDOR");

/** YYYY-MM-DD shifted by whole days. */
function shift(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
const dmy = (day: string) => day.split("-").reverse().join("-");
const at = (day: string) => new Date(`${day}T00:00:00.000Z`);

// One migrated database for the whole file: src/lib/db.ts binds the first client it sees, so the
// scenarios share it (each starts with open books; codes are unique per scenario).
let db: TestDb;
let prisma: PrismaClient;
const accounts: Record<string, number> = {};

before(async () => {
  db = await setupPrismaTestDb();
  prisma = db.prisma;
  for (const u of [admin, manager, staff, operator]) {
    await prisma.user.create({ data: { id: u.id, email: u.email, name: u.name, role: u.role, passwordHash: "x" } });
  }
  for (const [code, name, type] of [
    ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
    ["2100", "Creditors", "LIABILITY"], ["2110", "GRN Clearing", "LIABILITY"], ["2240", "TDS Payable", "LIABILITY"],
    ["4100", "Sales", "INCOME"], ["5100", "Purchases", "EXPENSE"], ["5790", "Round Off", "EXPENSE"],
  ] as const) accounts[code] = (await prisma.account.create({ data: { code, name, type } })).id;
});

after(async () => {
  await db?.cleanup();
});

/** The books lock is global state: every scenario starts with open books. */
async function fresh(): Promise<void> {
  await prisma.company.updateMany({ data: { booksLockedUntil: null, booksLockedById: null, booksLockedAt: null, booksLockReason: null } });
}

async function ensureCompany() {
  return (await prisma.company.findFirst({ orderBy: { id: "asc" } }))
    ?? prisma.company.create({ data: { name: "Books Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
}

it("books lock: before today, only later, Admin/Manager; reopen Admin with a 10-character reason; route rules", async () => {
  await fresh();
  {
    const books = await import("../src/server/api/books");
    const { booksExt } = await import("../src/server/api/ext/books");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { assertBooksOpen } = await import("../src/lib/controls");
    const { todayISO } = await import("../src/lib/format");
    const today = todayISO();
    const lockA = shift(today, -40);
    const lockB = shift(today, -10);

    // ── route rules (declared by booksExt, enforced by authorizeRoute) ──
    const route = (m: "GET" | "POST", s: string[], u: SessionUser) => authorizeRoute(m, s, u)?.status ?? 200;
    assert.equal(route("GET", ["books", "status"], operator), 200);
    assert.equal(route("GET", ["books", "status"], vendor), 200);
    assert.equal(route("POST", ["books", "lock"], manager), 200);
    assert.equal(route("POST", ["books", "lock"], staff), 403);
    assert.equal(route("POST", ["books", "close-fy"], manager), 200);
    assert.equal(route("POST", ["books", "close-fy"], staff), 403);
    assert.equal(route("POST", ["books", "reopen"], admin), 200);
    assert.equal(route("POST", ["books", "reopen"], manager), 403);
    assert.equal(route("POST", ["books", "elsewhere"], admin), 404);
    assert.equal(route("POST", ["journals", "7", "reverse"], manager), 200);
    assert.equal(route("POST", ["journals", "7", "reverse"], staff), 403, "journals read-only for Staff");
    assert.equal(route("POST", ["journals", "x", "reverse"], admin), 404);
    assert.equal(route("GET", ["stock-valuation", "preview"], manager), 200);
    assert.equal(route("GET", ["stock-valuation", "preview"], staff), 403);
    assert.equal(route("POST", ["stock-valuation", "revalue"], admin), 200);
    assert.equal(route("POST", ["stock-valuation", "revalue"], manager), 403);
    assert.equal(booksExt.permission?.("GET", ["reports", "trial-balance"]), undefined, "other routes untouched");
    assert.equal(booksExt.permission?.("POST", ["journals", "7", "post"]), undefined, "the built-in post rule stays");

    // ── no company row yet ──
    rejected(await call(books.lockBooks({ upTo: lockA, reason: "Quarter filed" }, admin)), 409, /company profile/);
    const company = await ensureCompany();

    // ── validation and handler-level roles ──
    rejected(await call(books.lockBooks({ upTo: today, reason: "Quarter filed" }, admin)), 422, /before today/);
    rejected(await call(books.lockBooks({ upTo: shift(today, 5), reason: "Quarter filed" }, admin)), 422, /before today/);
    rejected(await call(books.lockBooks({ upTo: "2026-02-30", reason: "Quarter filed" }, admin)), 422, /valid date/);
    rejected(await call(books.lockBooks({ upTo: lockA }, admin)), 422, /reason/);
    rejected(await call(books.lockBooks({ upTo: lockA, reason: "ok" }, admin)), 422, /at least 3/);
    rejected(await call(books.lockBooks({ upTo: lockA, reason: "Quarter filed" }, staff)), 403);

    // ── Manager locks ──
    const first = ok(await call(books.lockBooks({ upTo: lockA, reason: "GST return filed" }, manager)));
    assert.equal(first.lockedUntil, lockA);
    assert.equal(first.previous, null);
    let row = await prisma.company.findUniqueOrThrow({ where: { id: company.id } });
    assert.equal(row.booksLockedUntil?.toISOString(), `${lockA}T00:00:00.000Z`, "stored like a date-only document");
    assert.equal(row.booksLockedById, manager.id);
    assert.equal(row.booksLockReason, "GST return filed");
    assert.ok(row.booksLockedAt);
    const lockAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "BOOKS_LOCK", entity: "Company", entityId: company.id } });
    assert.equal(lockAudit.userId, manager.id);
    assert.deepEqual(JSON.parse(lockAudit.details ?? "{}"), { from: null, to: lockA, reason: "GST return filed", unpostedLeft: 0 });

    // The lock is the one assertBooksOpen enforces (on or before the day, IST).
    await assert.rejects(assertBooksOpen(lockA), rejectsWith(409, new RegExp(`Books are locked up to ${dmy(lockA)}`)));
    await assert.rejects(assertBooksOpen(at(shift(lockA, -100))), rejectsWith(409));
    await assertBooksOpen(shift(lockA, 1));

    const status = await books.booksStatus(manager);
    assert.equal(status.locked, true);
    assert.equal(status.lockedUntil, lockA);
    assert.deepEqual(status.lockedBy, { id: manager.id, name: manager.name });
    assert.equal(status.reason, "GST return filed");
    assert.equal(status.history?.length, 1);
    assert.equal(status.history?.[0].action, "BOOKS_LOCK");
    const opStatus = await books.booksStatus(operator);
    assert.equal(opStatus.lockedUntil, lockA);
    assert.equal(opStatus.history, undefined, "history only for Admin / Manager");
    const vendorStatus = await books.booksStatus(vendor);
    assert.equal(vendorStatus.lockedUntil, lockA, "the lock day is there for posting hints");
    assert.deepEqual([vendorStatus.reason, vendorStatus.lockedBy, vendorStatus.lockedAt], [null, null, null], "no internal lock details for the vendor portal");

    // ── the lock never moves earlier ──
    rejected(await call(books.lockBooks({ upTo: shift(lockA, -1), reason: "Earlier lock" }, admin)), 409, /cannot move earlier/);
    rejected(await call(books.lockBooks({ upTo: lockA, reason: "Same lock" }, admin)), 409, /already locked/);
    // through the extension (the route handler)
    const viaExt = await call(booksExt.post!(new NextRequest("http://localhost/api/books/lock"), ["books", "lock"], { upTo: lockB, reason: "Month closed" }, admin));
    assert.equal(ok(viaExt).lockedUntil, lockB);
    const viaGet = ok(await call(booksExt.get!(new NextRequest("http://localhost/api/books/status"), ["books", "status"], staff)));
    assert.equal(viaGet.lockedUntil, lockB);
    assert.equal(viaGet.history, undefined);

    // ── reopen: Admin only, reason ≥ 10, only earlier ──
    rejected(await call(books.reopenBooks({ upTo: null, reason: "Correct a wrong invoice" }, manager)), 403);
    rejected(await call(books.reopenBooks({ upTo: null, reason: "too short" }, admin)), 422, /at least 10/);
    rejected(await call(books.reopenBooks({ upTo: lockB, reason: "Correct a wrong invoice" }, admin)), 422, /earlier/);
    rejected(await call(books.reopenBooks({ upTo: shift(lockB, 3), reason: "Correct a wrong invoice" }, admin)), 422, /earlier/);
    const partial = ok(await call(books.reopenBooks({ upTo: lockA, reason: "Correct a wrong invoice" }, admin)));
    assert.equal(partial.lockedUntil, lockA);
    assert.equal(partial.previous, lockB);
    row = await prisma.company.findUniqueOrThrow({ where: { id: company.id } });
    assert.equal(row.booksLockedUntil?.toISOString(), `${lockA}T00:00:00.000Z`);
    assert.equal(row.booksLockedById, admin.id);
    assert.match(row.booksLockReason ?? "", /^Reopened after .*Correct a wrong invoice$/);
    await assertBooksOpen(lockB);
    const full = ok(await call(books.reopenBooks({ reason: "Audit adjustments pending" }, admin)));
    assert.equal(full.lockedUntil, null);
    row = await prisma.company.findUniqueOrThrow({ where: { id: company.id } });
    assert.equal(row.booksLockedUntil, null);
    assert.equal(row.booksLockReason, null);
    assert.equal(row.booksLockedById, null);
    await assertBooksOpen(lockA);
    rejected(await call(books.reopenBooks({ reason: "Audit adjustments pending" }, admin)), 409, /not locked/);
    assert.equal(await prisma.auditLog.count({ where: { action: "BOOKS_LOCK" } }), 2);
    const reopenAudits = await prisma.auditLog.findMany({ where: { action: "BOOKS_REOPEN" }, orderBy: { id: "asc" } });
    assert.equal(reopenAudits.length, 2);
    assert.deepEqual(JSON.parse(reopenAudits[1].details ?? "{}"), { from: lockA, to: null, reason: "Audit adjustments pending" });
    assert.equal((await books.booksStatus(admin)).locked, false);
  }
});

it("close-fy: finished FY only, 409 with the unposted documents of the span, then locked to its last day", async () => {
  await fresh();
  {
    const books = await import("../src/server/api/books");
    const { fyOf, fyRange, fyLabel } = await import("../src/lib/controls");
    const { todayISO } = await import("../src/lib/format");
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const company = await ensureCompany();
    const customer = await prisma.party.create({ data: { code: "CF-CUS", name: "Close Customer", type: "CUSTOMER", stateCode: 27 } });
    const supplier = await prisma.party.create({ data: { code: "CF-SUP", name: "Close Supplier", type: "SUPPLIER", stateCode: 27 } });
    const wh = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main" } });

    const today = todayISO();
    const current = fyOf(today);
    const currentRange = fyRange(current);
    const prev = fyLabel(currentRange.from.getUTCFullYear() - 1);
    const older = fyLabel(currentRange.from.getUTCFullYear() - 2);
    const prevRange = fyRange(prev);
    const prevLast = prevRange.to.toISOString().slice(0, 10);
    const inPrev = shift(prevRange.from.toISOString().slice(0, 10), 40);
    const inCurrent = currentRange.from.toISOString().slice(0, 10);

    rejected(await call(books.closeFinancialYear({ fy: current }, admin)), 422, /has not ended yet/);
    rejected(await call(books.closeFinancialYear({ fy: "2025-27" }, admin)), 422, /not a financial year/);
    rejected(await call(books.closeFinancialYear({}, admin)), 422, /financial year/);
    rejected(await call(books.closeFinancialYear({ fy: prev }, staff)), 403);

    // Unposted documents dated in the FY block the close; ones after it do not.
    const draftJe = ok(await call(createDoc("journals", {
      date: inPrev, narration: "Year-end accrual", lines: [{ accountId: accounts["1200"], debit: 500 }, { accountId: accounts["4100"], credit: 500 }],
    }, admin)));
    ok(await call(createDoc("journals", {
      date: inCurrent, narration: "This year", lines: [{ accountId: accounts["1200"], debit: 10 }, { accountId: accounts["4100"], credit: 10 }],
    }, admin)));
    const inv = await prisma.salesInvoice.create({ data: { number: "INV-CF-1", date: at(inPrev), partyId: customer.id } });
    const bill = await prisma.vendorBill.create({ data: { number: "VB-CF-1", date: at(prevLast), partyId: supplier.id } });
    const se = await prisma.stockEntry.create({ data: { number: "SE-CF-1", date: at(inPrev), warehouseId: wh.id, status: "PENDING_APPROVAL" } });
    await prisma.salesInvoice.create({ data: { number: "INV-CF-2", date: at(inCurrent), partyId: customer.id } });
    await prisma.salesInvoice.create({ data: { number: "INV-CF-3", date: at(inPrev), partyId: customer.id, status: "CANCELLED" } });

    const blocked = await call(books.closeFinancialYear({ fy: prev }, manager));
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.match(blocked.body.error, new RegExp(`FY ${prev} cannot be closed: 4 documents`));
    assert.equal(blocked.body.total, 4);
    assert.equal(blocked.body.fy, prev);
    assert.deepEqual(
      (blocked.body.blockers as { kind: string; id: number }[]).map((b) => `${b.kind}:${b.id}`).sort(),
      [`INVOICE:${inv.id}`, `JOURNAL:${draftJe.id}`, `STOCK_ENTRY:${se.id}`, `VENDOR_BILL:${bill.id}`].sort(),
    );
    assert.equal(blocked.body.counts.JOURNAL, 1);
    assert.equal(blocked.body.counts.GRN, 0);
    const billRow = (blocked.body.blockers as { kind: string; href: string; date: string }[]).find((b) => b.kind === "VENDOR_BILL");
    assert.equal(billRow?.href, `/vendor-bills/${bill.id}`);
    assert.equal(billRow?.date, prevLast, "the FY's last day is inside the span");
    assert.equal((await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).booksLockedUntil, null, "nothing locked on refusal");

    // Resolve them: post the journal, cancel the others.
    ok(await call(runAction("journals", draftJe.id, "post", undefined, {}, admin)));
    await prisma.salesInvoice.update({ where: { id: inv.id }, data: { status: "CANCELLED" } });
    await prisma.vendorBill.update({ where: { id: bill.id }, data: { status: "CANCELLED" } });
    await prisma.stockEntry.update({ where: { id: se.id }, data: { status: "REJECTED" } });

    const closed = ok(await call(books.closeFinancialYear({ fy: prev, note: "Audited accounts" }, manager)));
    assert.equal(closed.fy, prev);
    assert.equal(closed.lockedUntil, prevLast);
    const row = await prisma.company.findUniqueOrThrow({ where: { id: company.id } });
    assert.equal(row.booksLockedUntil?.toISOString(), prevRange.to.toISOString());
    assert.equal(row.booksLockReason, `FY ${prev} closed: Audited accounts`);
    assert.equal(row.booksLockedById, manager.id);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "FY_CLOSE" } });
    assert.deepEqual(JSON.parse(audit.details ?? "{}"), { fy: prev, from: null, to: prevLast, note: "Audited accounts" });
    if (prevRange.to.getUTCMonth() === 2) assert.equal(prevLast.slice(5), "03-31", "an April FY closes on 31 March");

    rejected(await call(books.closeFinancialYear({ fy: prev }, admin)), 409, /already closed/);
    rejected(await call(books.closeFinancialYear({ fy: older }, admin)), 409, /already closed/);
    const status = await books.booksStatus(admin);
    assert.equal(status.currentFy, current);
    assert.deepEqual(status.closableFys, [], "every ended FY is locked");

    // The span starts after the current lock: after reopening part of the year, a draft there blocks
    // again, while drafts before the remaining lock are not listed twice.
    ok(await call(books.reopenBooks({ upTo: shift(inPrev, 10), reason: "Late supplier bill to book" }, admin)));
    assert.deepEqual((await books.booksStatus(admin)).closableFys.map((f) => f.label), [prev]);
    await prisma.vendorBill.create({ data: { number: "VB-CF-2", date: at(shift(inPrev, 20)), partyId: supplier.id } });
    await prisma.vendorBill.create({ data: { number: "VB-CF-OLD", date: at(shift(inPrev, -5)), partyId: supplier.id } });
    const again = await call(books.closeFinancialYear({ fy: prev }, admin));
    assert.equal(again.status, 409);
    assert.deepEqual((again.body.blockers as { number: string }[]).map((b) => b.number), ["VB-CF-2"]);
  }
});

it("journal reversal: posted manual journals only, once, mirrored on an open date; round-2 links refused", async () => {
  await fresh();
  {
    const books = await import("../src/server/api/books");
    const { booksExt } = await import("../src/server/api/ext/books");
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { postJournal } = await import("../src/lib/journal");
    const { todayISO } = await import("../src/lib/format");
    await ensureCompany();
    const today = todayISO();
    const jeDay = shift(today, -20);

    const manualJournal = async (narration: string, amount: number, debit = "1200", credit = "4100") => {
      const created = ok(await call(createDoc("journals", {
        date: jeDay, narration,
        lines: [{ accountId: accounts[debit], debit: amount, notes: "bank leg" }, { accountId: accounts[credit], credit: amount }],
      }, admin)));
      ok(await call(runAction("journals", created.id, "post", undefined, {}, admin)));
      return created.id as number;
    };
    const manual = await manualJournal("Accrued sales", 1000);
    const draft = ok(await call(createDoc("journals", {
      date: jeDay, narration: "Still a draft", lines: [{ accountId: accounts["1200"], debit: 5 }, { accountId: accounts["4100"], credit: 5 }],
    }, admin)));
    const system = await postJournal(at(jeDay), "Goods receipt GRN-X accepted", [
      { accountCode: "1300", debit: 300 }, { accountCode: "2110", credit: 300 },
    ], prisma);
    const tdsJe = await manualJournal("TDS deposit", 200, "2240", "1200");
    await prisma.tdsChallan.create({
      data: { number: "TDSC-T-1", depositDate: at(jeDay), financialYear: "2026-27", quarter: 3, accountCode: "1200", journalEntryId: tdsJe },
    });
    const party = await prisma.party.create({ data: { code: "RV-CUS", name: "Reverse Customer", type: "CUSTOMER", stateCode: 27 } });
    const advJe = await manualJournal("Advance received", 150);
    const advance = await prisma.partyAdvance.create({
      data: { number: "ADV-T-1", date: at(jeDay), partyId: party.id, direction: "RECEIVED", accountCode: "1200", amount: 150, journalEntryId: advJe },
    });

    assert.deepEqual(await books.journalOrigin({ id: manual, reversalOfId: null }), { kind: "MANUAL" });
    assert.deepEqual(await books.journalOrigin({ id: system.id, reversalOfId: null }), { kind: "SYSTEM" });
    assert.deepEqual(await books.journalOrigin({ id: tdsJe, reversalOfId: null }), { kind: "LINKED", what: "a TDS challan", href: "/tds/challans" });
    assert.deepEqual(await books.journalOrigin({ id: advJe, reversalOfId: null }), { kind: "LINKED", what: "a party advance", href: `/advances/${advance.id}` });

    rejected(await call(books.reverseJournal(999_999, { reason: "Wrong account" }, admin)), 404);
    rejected(await call(books.reverseJournal(draft.id, { reason: "Wrong account" }, admin)), 409, /Only posted journals/);
    rejected(await call(books.reverseJournal(system.id, { reason: "Wrong account" }, admin)), 409, /system journal/);
    rejected(await call(books.reverseJournal(tdsJe, { reason: "Wrong account" }, admin)), 409, /TDS challan/);
    rejected(await call(books.reverseJournal(advJe, { reason: "Wrong account" }, admin)), 409, /party advance/);
    rejected(await call(books.reverseJournal(manual, {}, admin)), 422, /reason/);
    rejected(await call(books.reverseJournal(manual, { reason: "Wrong account" }, staff)), 403);
    rejected(await call(books.reverseJournal(manual, { reason: "Wrong account", date: shift(jeDay, -1) }, admin)), 422, /cannot be dated before/);
    rejected(await call(books.reverseJournal(manual, { reason: "Wrong account", date: "31-12-2026" }, admin)), 422, /valid date/);

    // Created and posted before the lock: the createDoc books guard refuses a journal dated inside locked books.
    const second = await manualJournal("Second accrual", 75);

    // The reversal date must be open; the original may sit in locked books.
    ok(await call(books.lockBooks({ upTo: shift(today, -5), reason: "Month closed" }, admin)));
    rejected(await call(books.reverseJournal(manual, { reason: "Wrong account", date: shift(today, -6) }, admin)), 409, /Books are locked up to/);
    assert.equal(await prisma.journalEntry.count({ where: { reversalOfId: { not: null } } }), 0, "nothing posted on refusal");

    const viaExt = await call(booksExt.post!(new NextRequest(`http://localhost/api/journals/${manual}/reverse`), ["journals", String(manual), "reverse"], { reason: "Booked to the wrong ledger" }, manager));
    const rev = ok(viaExt);
    assert.equal(rev.reversalOfId, manual);
    assert.equal(rev.date, today, "defaults to today (IST)");
    assert.equal(rev.amount, 1000);
    const original = await prisma.journalEntry.findUniqueOrThrow({ where: { id: manual }, include: { lines: { include: { account: true } } } });
    const reversal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: rev.id }, include: { lines: { include: { account: true } } } });
    assert.equal(original.status, "POSTED", "reversal-only: the original stays posted");
    assert.equal(reversal.status, "POSTED");
    assert.equal(reversal.reversalOfId, manual);
    assert.equal(reversal.reverseReason, "Booked to the wrong ledger");
    assert.equal(reversal.date.toISOString(), `${today}T00:00:00.000Z`);
    assert.match(reversal.narration ?? "", new RegExp(`^Reversal of ${original.number}: Booked to the wrong ledger$`));
    assert.equal(Number(reversal.totalDebit), 1000);
    assert.equal(Number(reversal.totalCredit), 1000);
    const net = new Map<string, number>();
    for (const l of [...original.lines, ...reversal.lines]) net.set(l.account.code, (net.get(l.account.code) ?? 0) + Number(l.debit) - Number(l.credit));
    assert.deepEqual([...net.values()], [0, 0], "the pair nets to zero on every account");
    const bankLeg = reversal.lines.find((l) => l.account.code === "1200");
    assert.equal(Number(bankLeg?.credit), 1000);
    assert.equal(bankLeg?.notes, "Reversal: bank leg");
    const salesLeg = reversal.lines.find((l) => l.account.code === "4100");
    assert.equal(Number(salesLeg?.debit), 1000);

    const audits = await prisma.auditLog.findMany({ where: { entity: "JournalEntry", action: { in: ["REVERSE", "REVERSAL_CREATE"] } }, orderBy: { id: "asc" } });
    assert.deepEqual(audits.map((a) => [a.action, a.entityId]), [["REVERSE", manual], ["REVERSAL_CREATE", rev.id]]);
    assert.equal(audits[0].userId, manager.id);
    assert.equal(JSON.parse(audits[0].details ?? "{}").reversalNumber, reversal.number);
    assert.equal(await prisma.auditLog.count({ where: { entity: "JournalEntry", entityId: rev.id, action: "POST" } }), 0, "a reversal is not a manual post");

    rejected(await call(books.reverseJournal(manual, { reason: "Again" }, admin)), 409, new RegExp(`already reversed by ${reversal.number}`));
    rejected(await call(books.reverseJournal(rev.id, { reason: "Undo the undo" }, admin)), 409, /itself a reversal/);
    assert.deepEqual(await books.journalOrigin({ id: rev.id, reversalOfId: manual }), { kind: "REVERSAL", reversalOfId: manual });

    // An explicit open date later than the original works too (the original sits in locked books).
    const rev2 = ok(await call(books.reverseJournal(second, { reason: "Duplicate entry", date: shift(today, -4) }, admin)));
    assert.equal(rev2.date, shift(today, -4));
  }
});

it("itemUnitValue: GRN average → purchase rate → standard cost → approved STANDARD BOM → 0", async () => {
  await fresh();
  {
    const { itemUnitValue, itemUnitValues, UNIT_VALUE_SOURCES } = await import("../src/lib/valuation");
    const { itemValuationRate } = await import("../src/lib/journal");
    const supplier = await prisma.party.create({ data: { code: "UV-SUP", name: "Valuation Supplier", type: "SUPPLIER", stateCode: 27 } });
    const mk = (code: string, type: "RAW_MATERIAL" | "SEMI_FINISHED" | "FINISHED", extra: { purchaseRate?: number; standardCost?: number } = {}) =>
      prisma.item.create({ data: { code, name: code, type, ...extra } });
    let bomSeq = 0;
    const bom = async (finishedItemId: number, lines: { itemId: number; qty: number; scrapPct?: number; rate?: number }[],
      extra: { status?: "DRAFT" | "APPROVED" | "UNDER_REVIEW"; kind?: "STANDARD" | "PROJECT"; isActive?: boolean; standardCostPerUnit?: number } = {}) =>
      prisma.bom.create({
        data: {
          code: `BOM-UV-${++bomSeq}`, name: `BOM ${bomSeq}`, finishedItemId, ...extra,
          items: { create: lines.map((l, i) => ({ itemId: l.itemId, qty: l.qty, scrapPct: l.scrapPct ?? 0, rate: l.rate, sequence: i })) },
        },
      });

    // 1. GRN weighted average of ACCEPTED lines wins over the purchase rate.
    const rmGrn = await mk("UV-RM-GRN", "RAW_MATERIAL", { purchaseRate: 50, standardCost: 60 });
    const accepted = async (number: string, status: "ACCEPTED" | "PENDING", lines: { qty: number; qtyAccepted: number; rate: number | null }[]) =>
      prisma.gRN.create({ data: { number, date: at("2026-11-01"), partyId: supplier.id, status, lines: { create: lines.map((l) => ({ itemId: rmGrn.id, ...l })) } } });
    await accepted("GRN-UV-1", "ACCEPTED", [{ qty: 10, qtyAccepted: 10, rate: 40 }, { qty: 5, qtyAccepted: 0, rate: 99 }]);
    await accepted("GRN-UV-2", "ACCEPTED", [{ qty: 30, qtyAccepted: 30, rate: 48 }, { qty: 3, qtyAccepted: 3, rate: null }]);
    await accepted("GRN-UV-3", "PENDING", [{ qty: 100, qtyAccepted: 100, rate: 10 }]);
    assert.deepEqual(await itemUnitValue(rmGrn.id, prisma), { rate: 46, source: "GRN_AVERAGE" });
    assert.equal(await itemValuationRate(rmGrn.id, prisma), 46, "same figure as journal.ts itemValuationRate");

    // 2-3. purchase rate, then standard cost, then nothing.
    const rmPur = await mk("UV-RM-PUR", "RAW_MATERIAL", { purchaseRate: 20, standardCost: 35 });
    const rmStd = await mk("UV-RM-STD", "RAW_MATERIAL", { standardCost: 30 });
    const rmNone = await mk("UV-RM-NONE", "RAW_MATERIAL");
    assert.deepEqual(await itemUnitValue(rmPur.id, prisma), { rate: 20, source: "PURCHASE_RATE" });
    assert.deepEqual(await itemUnitValue(rmStd.id, prisma), { rate: 30, source: "STANDARD_COST" });
    assert.deepEqual(await itemUnitValue(rmNone.id, prisma), { rate: 0, source: "NONE" });
    assert.deepEqual(await itemUnitValue(987_654, prisma), { rate: 0, source: "NONE" }, "unknown item");

    // 4. FINISHED / SEMI_FINISHED without rates: the active APPROVED STANDARD BOM.
    const rmOnly = await mk("UV-RM-ONLY", "RAW_MATERIAL", { purchaseRate: 20 });
    const fg = await mk("UV-FG", "FINISHED");
    const fgBom = await bom(fg.id, [{ itemId: rmStd.id, qty: 2, scrapPct: 10 }, { itemId: rmOnly.id, qty: 0.5 }]);
    assert.deepEqual(await itemUnitValue(fg.id, prisma), { rate: 76, source: "BOM_ROLLUP" }, "2 × 1.1 × 30 + 0.5 × 20");
    const sfg = await mk("UV-SFG", "SEMI_FINISHED");
    await bom(sfg.id, [{ itemId: rmOnly.id, qty: 3 }]);
    const fgParent = await mk("UV-FG-PARENT", "FINISHED");
    await bom(fgParent.id, [{ itemId: sfg.id, qty: 2 }, { itemId: rmStd.id, qty: 1, rate: 31 }]);
    assert.deepEqual(await itemUnitValue(sfg.id, prisma), { rate: 60, source: "BOM_ROLLUP" });
    assert.deepEqual(await itemUnitValue(fgParent.id, prisma), { rate: 151, source: "BOM_ROLLUP" }, "sub-BOM 2 × 60 + line rate 31");
    const fgFrozen = await mk("UV-FG-FROZEN", "FINISHED");
    await bom(fgFrozen.id, [{ itemId: rmStd.id, qty: 1 }], { standardCostPerUnit: 99.5 });
    assert.deepEqual(await itemUnitValue(fgFrozen.id, prisma), { rate: 99.5, source: "BOM_ROLLUP" }, "the cost frozen at approval");

    // Earlier sources win over the BOM; the BOM must be APPROVED, STANDARD and active, and only
    // FINISHED / SEMI_FINISHED items roll up.
    const fgE2e = await mk("UV-FG-E2E", "FINISHED", { purchaseRate: 1150 });
    await bom(fgE2e.id, [{ itemId: rmStd.id, qty: 2.6, rate: 240 }]);
    assert.deepEqual(await itemUnitValue(fgE2e.id, prisma), { rate: 1150, source: "PURCHASE_RATE" }, "the e2e FG keeps 1150");
    const fgStd = await mk("UV-FG-STD", "FINISHED", { standardCost: 500 });
    await bom(fgStd.id, [{ itemId: rmStd.id, qty: 1 }]);
    assert.deepEqual(await itemUnitValue(fgStd.id, prisma), { rate: 500, source: "STANDARD_COST" });
    const fgDraft = await mk("UV-FG-DRAFT", "FINISHED");
    await bom(fgDraft.id, [{ itemId: rmStd.id, qty: 1 }], { status: "DRAFT" });
    const fgReview = await mk("UV-FG-REVIEW", "FINISHED");
    await bom(fgReview.id, [{ itemId: rmStd.id, qty: 1 }], { status: "UNDER_REVIEW" });
    const fgProject = await mk("UV-FG-PROJECT", "FINISHED");
    await bom(fgProject.id, [{ itemId: rmStd.id, qty: 1 }], { kind: "PROJECT" });
    const fgInactive = await mk("UV-FG-INACTIVE", "FINISHED");
    await bom(fgInactive.id, [{ itemId: rmStd.id, qty: 1 }], { isActive: false });
    const rmWithBom = await mk("UV-RM-BOM", "RAW_MATERIAL");
    await bom(rmWithBom.id, [{ itemId: rmStd.id, qty: 1 }]);
    for (const it of [fgDraft, fgReview, fgProject, fgInactive, rmWithBom]) {
      assert.deepEqual(await itemUnitValue(it.id, prisma), { rate: 0, source: "NONE" }, it.code);
    }

    // A circular BOM is guarded: no hang, and its partial roll-up is not used.
    const cycA = await mk("UV-CYC-A", "FINISHED");
    const cycB = await mk("UV-CYC-B", "FINISHED");
    const bomA = await bom(cycA.id, [{ itemId: cycB.id, qty: 1 }, { itemId: rmOnly.id, qty: 1 }]);
    await bom(cycB.id, [{ itemId: cycA.id, qty: 1 }]);
    assert.deepEqual(await itemUnitValue(cycA.id, prisma), { rate: 0, source: "NONE" });

    // Batch form: same answers plus the detail.
    const many = await itemUnitValues([rmGrn.id, rmPur.id, fg.id, fgFrozen.id, cycA.id, 987_654, fg.id], prisma);
    assert.equal(many.size, 5, "unknown ids left out, duplicates folded");
    assert.equal(many.get(rmGrn.id)?.source, "GRN_AVERAGE");
    assert.deepEqual(many.get(fg.id), { itemId: fg.id, rate: 76, source: "BOM_ROLLUP", bomId: fgBom.id, bomCostBasis: "LIVE", bomCyclic: false, missingRates: 0 });
    assert.equal(many.get(fgFrozen.id)?.bomCostBasis, "FROZEN");
    assert.deepEqual(many.get(cycA.id), { itemId: cycA.id, rate: 0, source: "NONE", bomId: bomA.id, bomCostBasis: null, bomCyclic: true, missingRates: 1 });
    assert.deepEqual(UNIT_VALUE_SOURCES, ["GRN_AVERAGE", "PURCHASE_RATE", "STANDARD_COST", "BOM_ROLLUP", "NONE"]);
  }
});

it("stock revaluation: preview vs GL 1300, one balanced 1300/5060 journal, none below ₹0.01; Admin only", async () => {
  await fresh();
  {
    const books = await import("../src/server/api/books");
    const { booksExt } = await import("../src/server/api/ext/books");
    const { stockValuation } = await import("../src/lib/valuation");
    const { postMovement } = await import("../src/lib/stock");
    const { postJournal } = await import("../src/lib/journal");
    const { todayISO } = await import("../src/lib/format");
    await ensureCompany();
    // Start from an empty ledger: the earlier scenarios posted journals touching 1300.
    await prisma.journalEntry.updateMany({ data: { reversalOfId: null } });
    await prisma.journalLine.deleteMany({});
    await prisma.journalEntry.deleteMany({});
    const today = todayISO();
    const earlier = shift(today, -3);
    const fgWh = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
    const rmWh = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material" } });
    const rm = await prisma.item.create({ data: { code: "RV-RM", name: "Bar stock", type: "RAW_MATERIAL", purchaseRate: 40 } });
    const fg = await prisma.item.create({ data: { code: "RV-FG", name: "Machined flange", type: "FINISHED" } });
    await prisma.bom.create({ data: { code: "BOM-RV", name: "Flange", finishedItemId: fg.id, items: { create: [{ itemId: rm.id, qty: 2.5 }] } } });
    const bare = await prisma.item.create({ data: { code: "RV-BARE", name: "Unpriced spare", type: "CONSUMABLE" } });

    // RM arrives with its journal; FG output is value-neutral (no journal), so 1300 is short by its value.
    await postMovement({ itemId: rm.id, warehouseId: rmWh.id, date: at(earlier), refType: "GRN", qtyIn: 10 }, prisma);
    await postJournal(at(earlier), "Goods receipt GRN-RV accepted", [{ accountCode: "1300", debit: 400 }, { accountCode: "2110", credit: 400 }], prisma);
    await postMovement({ itemId: fg.id, warehouseId: fgWh.id, date: at(earlier), refType: "PRODUCTION_IN", qtyIn: 4 }, prisma);
    await postMovement({ itemId: bare.id, warehouseId: rmWh.id, date: at(earlier), refType: "OPENING", qtyIn: 7 }, prisma);
    // Later movements and journals are outside an earlier as-of day.
    await postMovement({ itemId: fg.id, warehouseId: fgWh.id, date: at(today), refType: "PRODUCTION_IN", qtyIn: 1 }, prisma);

    const v = await stockValuation(earlier, prisma);
    assert.equal(v.asOf, earlier);
    assert.equal(v.totals.items, 3);
    assert.equal(v.totals.value, 800, "10 × 40 + 4 × (2.5 × 40) + 7 × 0");
    assert.equal(v.totals.ledger, 400);
    assert.equal(v.totals.difference, 400);
    assert.equal(v.totals.zeroRateItems, 1);
    assert.deepEqual(v.rows.map((r) => [r.code, r.qty, r.rate, r.source, r.value]), [
      ["RV-FG", 4, 100, "BOM_ROLLUP", 400], ["RV-RM", 10, 40, "PURCHASE_RATE", 400], ["RV-BARE", 7, 0, "NONE", 0],
    ]);
    assert.deepEqual(v.byWarehouse.map((w) => [w.code, w.kind, w.value]), [["WH-FG", "FINISHED_GOODS", 400], ["WH-RM", "RAW_MATERIAL", 400]]);
    assert.equal(v.bySource.BOM_ROLLUP.value, 400);
    assert.equal(v.stockAccount.exists, true);
    assert.equal((await stockValuation(today, prisma)).totals.value, 900, "today includes the later output");

    // Who may look and post.
    const previewReq = new NextRequest(`http://localhost/api/stock-valuation/preview?asOf=${earlier}`);
    const preview = ok(await call(booksExt.get!(previewReq, ["stock-valuation", "preview"], manager)));
    assert.equal(preview.totals.difference, 400);
    assert.equal(preview.canRevalue, false, "Managers see it, only an Admin posts");
    assert.equal(ok(await call(books.getStockValuationPreview(earlier, admin))).canRevalue, true);
    rejected(await call(books.getStockValuationPreview(earlier, staff)), 403);
    rejected(await call(books.getStockValuationPreview(shift(today, 1), admin)), 422, /future/);
    rejected(await call(books.getStockValuationPreview("2026-13-01", admin)), 422);
    rejected(await call(books.revalueStock({ asOf: earlier, reason: "Year-end valuation" }, manager)), 403);
    rejected(await call(books.revalueStock({ asOf: earlier }, admin)), 422, /reason/);
    rejected(await call(books.revalueStock({ asOf: shift(today, 2), reason: "Year-end valuation" }, admin)), 422, /future/);
    rejected(await call(books.revalueStock({ asOf: earlier, reason: "Year-end valuation", expectedDifference: 123 }, admin)), 409, /changed since the preview/);

    // Books lock applies to the revaluation date.
    ok(await call(books.lockBooks({ upTo: earlier, reason: "Month closed" }, admin)));
    rejected(await call(books.revalueStock({ asOf: earlier, reason: "Year-end valuation" }, admin)), 409, /Books are locked/);
    assert.equal(ok(await call(books.getStockValuationPreview(earlier, admin))).canRevalue, false);
    ok(await call(books.reopenBooks({ reason: "Valuation journal to post" }, admin)));

    const posted = ok(await call(booksExt.post!(new NextRequest("http://localhost/api/stock-valuation/revalue"), ["stock-valuation", "revalue"],
      { asOf: earlier, reason: "FG valued at BOM cost", expectedDifference: 400 }, admin)));
    assert.equal(posted.skipped, false);
    assert.equal(posted.difference, 400);
    const je = await prisma.journalEntry.findUniqueOrThrow({ where: { id: posted.journalId }, include: { lines: { include: { account: true } } } });
    assert.equal(je.status, "POSTED");
    assert.equal(je.date.toISOString(), `${earlier}T00:00:00.000Z`);
    assert.match(je.narration ?? "", new RegExp(`^Stock revaluation as of ${dmy(earlier)}: FG valued at BOM cost$`));
    assert.deepEqual(Object.fromEntries(je.lines.map((l) => [l.account.code, Number(l.debit) - Number(l.credit)])), { "1300": 400, "5060": -400 });
    assert.equal(Number(je.totalDebit), Number(je.totalCredit), "balanced");
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "STOCK_REVALUE", entity: "JournalEntry", entityId: je.id } });
    assert.equal(JSON.parse(audit.details ?? "{}").difference, 400);
    assert.equal((await stockValuation(earlier, prisma)).totals.difference, 0, "the ledger now matches");

    const skipped = ok(await call(books.revalueStock({ asOf: earlier, reason: "Run it again" }, admin)));
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.journalId, null);
    assert.equal(await prisma.journalEntry.count({ where: { narration: { startsWith: "Stock revaluation" } } }), 1, "no journal below ₹0.01");

    // Ledger over the valuation: the journal credits Stock.
    await postJournal(at(today), "Manual stock correction", [{ accountCode: "1300", debit: 250.25 }, { accountCode: "2110", credit: 250.25 }], prisma);
    const down = ok(await call(books.revalueStock({ reason: "Write down to valuation" }, admin)));
    assert.equal(down.asOf, today);
    assert.equal(down.difference, -150.25, "900 valued vs 400 + 400 + 250.25 in the ledger");
    const downJe = await prisma.journalEntry.findUniqueOrThrow({ where: { id: down.journalId }, include: { lines: { include: { account: true } } } });
    assert.deepEqual(Object.fromEntries(downJe.lines.map((l) => [l.account.code, Number(l.debit) - Number(l.credit)])), { "5060": 150.25, "1300": -150.25 });
    assert.equal((await stockValuation(today, prisma)).totals.difference, 0);

    // No Stock account: the preview says so and the revaluation is refused.
    await prisma.journalLine.deleteMany({});
    await prisma.journalEntry.updateMany({ data: { reversalOfId: null } });
    await prisma.journalEntry.deleteMany({});
    await prisma.account.delete({ where: { code: "1300" } });
    const noAcc = await stockValuation(today, prisma);
    assert.equal(noAcc.stockAccount.exists, false);
    assert.equal(noAcc.totals.ledger, 0);
    rejected(await call(books.revalueStock({ reason: "No ledger" }, admin)), 422, /no Stock account/);
  }
});

// Review fix: material on job work and on returnable / branch-transfer delivery challans leaves the
// stock ledger without a journal, so GL 1300 still carries it. The valuation must count it, or a
// revaluation writes owned stock off (and posts it back when the goods return).
it("valuation counts material with third parties (job work, returnable and branch-transfer challans); revaluations go in date order", async () => {
  await fresh();
  {
    const books = await import("../src/server/api/books");
    const { stockValuation } = await import("../src/lib/valuation");
    const { postMovement } = await import("../src/lib/stock");
    const { postJournal, autoJournalStockValue } = await import("../src/lib/journal");
    const { todayISO } = await import("../src/lib/format");
    await ensureCompany();
    // A clean ledger and a Stock account again (the previous scenario removed it).
    await prisma.journalEntry.updateMany({ data: { reversalOfId: null } });
    await prisma.journalLine.deleteMany({});
    await prisma.journalEntry.deleteMany({});
    await prisma.stockLedger.deleteMany({});
    if (!(await prisma.account.findUnique({ where: { code: "1300" } }))) {
      await prisma.account.create({ data: { code: "1300", name: "Stock", type: "ASSET" } });
    }
    const today = todayISO();
    const earlier = shift(today, -3);
    const opening = shift(today, -10);
    const sent = shift(today, -5);
    const back = shift(today, -1);
    const wh = (await prisma.warehouse.findUnique({ where: { code: "WH-MAIN" } })) ?? (await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main" } }));
    const jobWorker = await prisma.party.create({ data: { code: "TP-JW", name: "Third-party Job Worker", type: "SUPPLIER", stateCode: 27 } });
    const customer = await prisma.party.create({ data: { code: "TP-CUS", name: "Third-party Customer", type: "CUSTOMER", stateCode: 27 } });
    const mk = (code: string, type: "RAW_MATERIAL" | "FINISHED", purchaseRate: number) => prisma.item.create({ data: { code, name: code, type, purchaseRate } });
    const jwRm = await mk("TP-JW-RM", "RAW_MATERIAL", 50);
    const dcFg = await mk("TP-DC-FG", "FINISHED", 200);
    const btRm = await mk("TP-BT-RM", "RAW_MATERIAL", 10);
    const supFg = await mk("TP-SUP-FG", "FINISHED", 300);
    const move = (itemId: number, day: string, refType: string, q: { qtyIn?: number; qtyOut?: number }, refId?: number) =>
      postMovement({ itemId, warehouseId: wh.id, date: at(day), refType, refId, ...q }, prisma);
    const challan = (number: string, challanType: "RETURNABLE" | "NON_RETURNABLE", purpose: "REPAIR" | "BRANCH_TRANSFER" | "SUPPLY" | "APPROVAL",
      status: "ISSUED" | "PARTIALLY_RETURNED" | "CLOSED", itemId: number, qty: number, extra: { returnedQty?: number; closedAt?: Date } = {}) =>
      prisma.deliveryChallan.create({
        data: {
          number, date: at(sent), partyId: customer.id, challanType, purpose, status, warehouseId: wh.id, issuedAt: at(sent), closedAt: extra.closedAt,
          lines: { create: [{ itemId, description: number, qty, returnedQty: extra.returnedQty ?? 0 }] },
        },
      });

    // Opening stock with its journal: the ledger matches the stores (9000).
    for (const [item, qty] of [[jwRm, 100], [dcFg, 10], [btRm, 50], [supFg, 5]] as const) await move(item.id, opening, "OPENING", { qtyIn: qty });
    await postJournal(at(opening), "Opening stock", [{ accountCode: "1300", debit: 9000 }, { accountCode: "2110", credit: 9000 }], prisma);
    assert.equal((await stockValuation(today, prisma)).totals.difference, 0);

    // Job work: 40 sent; 25 good back after `earlier`; 5 used and 2 rejected at the job worker → 8 pending.
    const jw = await prisma.jobworkChallan.create({
      data: {
        number: "JW-TP-1", date: at(sent), partyId: jobWorker.id, warehouseId: wh.id, status: "PARTIAL_RECEIVED",
        lines: { create: [{ itemId: jwRm.id, qtySent: 40, qtyReceived: 25, qtyUsed: 5, qtyRejected: 2 }] },
      },
    });
    await move(jwRm.id, sent, "JOBWORK_OUT", { qtyOut: 40 }, jw.id);
    // Returnable repair challan: 4 out, 1 back after `earlier`.
    const dcRet = await challan("DLC-TP-1", "RETURNABLE", "REPAIR", "PARTIALLY_RETURNED", dcFg.id, 4, { returnedQty: 1 });
    await move(dcFg.id, sent, "DLC", { qtyOut: 4 }, dcRet.id);
    // Branch transfer: no cost journal, so the ledger keeps it.
    const dcBt = await challan("DLC-TP-2", "NON_RETURNABLE", "BRANCH_TRANSFER", "ISSUED", btRm.id, 20);
    await move(btRm.id, sent, "DLC", { qtyOut: 20 }, dcBt.id);
    // Supply challan: its cost leaves the ledger on issue, so it is not with a third party.
    const dcSup = await challan("DLC-TP-3", "NON_RETURNABLE", "SUPPLY", "ISSUED", supFg.id, 2);
    await move(supFg.id, sent, "DLC", { qtyOut: 2 }, dcSup.id);
    await autoJournalStockValue(at(sent), "Delivery challan DLC-TP-3 — cost of goods sent", -600, "5050", prisma);
    // Approval challan closed today: its 2 pieces are written off today, so they were still out on `earlier`.
    const dcClosed = await challan("DLC-TP-4", "RETURNABLE", "APPROVAL", "CLOSED", dcFg.id, 2, { closedAt: new Date() });
    await move(dcFg.id, sent, "DLC", { qtyOut: 2 }, dcClosed.id);
    // A draft challan cancelled before issue never moved anything.
    await prisma.deliveryChallan.create({
      data: { number: "DLC-TP-5", date: at(sent), partyId: customer.id, status: "CANCELLED", cancelledAt: new Date(), lines: { create: [{ itemId: dcFg.id, description: "Flange", qty: 1 }] } },
    });
    await move(jwRm.id, back, "JOBWORK_IN", { qtyIn: 25 }, jw.id);
    await move(dcFg.id, back, "DLR", { qtyIn: 1 }, dcRet.id);
    await autoJournalStockValue(at(today), "Delivery challan DLC-TP-4 closed — unreturned goods written off", -400, "5060", prisma);

    const now = await stockValuation(today, prisma);
    assert.deepEqual(now.outside.map((o) => [o.number, o.kind, o.code, o.qty, o.rate, o.value, o.href]), [
      ["DLC-TP-1", "RETURNABLE_CHALLAN", "TP-DC-FG", 3, 200, 600, `/delivery-challans/${dcRet.id}`],
      ["JW-TP-1", "JOBWORK", "TP-JW-RM", 8, 50, 400, `/jobwork/${jw.id}`],
      ["DLC-TP-2", "BRANCH_TRANSFER", "TP-BT-RM", 20, 10, 200, `/delivery-challans/${dcBt.id}`],
    ]);
    assert.equal(now.totals.value, 6450, "stores: 85 × 50 + 5 × 200 + 30 × 10 + 3 × 300");
    assert.equal(now.totals.outside, 1200);
    assert.equal(now.totals.ledger, 8000, "9000 − 600 supply cost − 400 write-off");
    assert.equal(now.totals.difference, -350, "only the 7 pieces used / rejected at the job worker (7 × 50) are no longer stock");
    assert.deepEqual(now.outsideWarehouses, { jobworkChallans: 1, deliveryChallans: 2 });

    // A past day: goods that came back later were still out; the challan closed later still held its goods.
    const past = await stockValuation(earlier, prisma);
    assert.deepEqual(past.outside.map((o) => `${o.number}:${o.qty}`).sort(), ["DLC-TP-1:4", "DLC-TP-2:20", "DLC-TP-4:2", "JW-TP-1:33"]);
    assert.equal(past.totals.value, 5000, "stores: 60 × 50 + 4 × 200 + 30 × 10 + 3 × 300");
    assert.equal(past.totals.outside, 3050);
    assert.equal(past.totals.ledger, 8400, "the write-off is dated today");
    assert.equal(past.totals.difference, -350);

    // The revaluation writes off only the consumption at the job worker.
    const posted = ok(await call(books.revalueStock({ reason: "Job-work consumption written off", expectedDifference: -350 }, admin)));
    assert.equal(posted.difference, -350);
    assert.equal(posted.outside, 1200);
    const je = await prisma.journalEntry.findUniqueOrThrow({ where: { id: posted.journalId }, include: { lines: { include: { account: true } } } });
    assert.deepEqual(Object.fromEntries(je.lines.map((l) => [l.account.code, Number(l.debit) - Number(l.credit)])), { "5060": 350, "1300": -350 });
    assert.equal((await stockValuation(today, prisma)).totals.difference, 0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "STOCK_REVALUE", entityId: je.id } });
    assert.equal(JSON.parse(audit.details ?? "{}").outside, 1200);

    // Revaluations go in date order: one dated before today's would change the ledger it corrected.
    const pastPreview = ok(await call(books.getStockValuationPreview(earlier, admin)));
    assert.equal(pastPreview.totals.difference, -350, "the earlier day's ledger has not seen today's journal");
    assert.equal(pastPreview.canRevalue, false);
    assert.match(String(pastPreview.revalueBlockedReason), new RegExp(`${je.number} is dated ${dmy(today)}`));
    rejected(await call(books.revalueStock({ asOf: earlier, reason: "Back-dated valuation" }, admin)), 409, new RegExp(`revalue as of ${dmy(today)} or later`));
    assert.equal(await prisma.journalEntry.count({ where: { narration: { startsWith: "Stock revaluation" } } }), 1);
    assert.equal(ok(await call(books.revalueStock({ reason: "Same day again" }, admin))).skipped, true, "the same day is not 'later'");

    // Close / lock blockers: draft delivery challans and unprocessed returns post on their own date.
    const inv = await prisma.salesInvoice.create({ data: { number: "INV-TP-1", date: at(sent), partyId: customer.id, status: "ISSUED" } });
    const grn = await prisma.gRN.create({ data: { number: "GRN-TP-1", date: at(sent), partyId: jobWorker.id, status: "ACCEPTED" } });
    const sr = await prisma.salesReturn.create({ data: { number: "SR-TP-1", date: at(sent), invoiceId: inv.id, partyId: customer.id } });
    const pr = await prisma.purchaseReturn.create({ data: { number: "PR-TP-1", date: at(sent), grnId: grn.id, partyId: jobWorker.id, status: "APPROVED" } });
    await prisma.purchaseReturn.create({ data: { number: "PR-TP-2", date: at(sent), grnId: grn.id, partyId: jobWorker.id, status: "PROCESSED" } });
    const dcDraft = await prisma.deliveryChallan.create({
      data: { number: "DLC-TP-6", date: at(sent), partyId: customer.id, lines: { create: [{ itemId: dcFg.id, description: "Flange", qty: 1 }] } },
    });
    const span = await books.unpostedInSpan(prisma, shift(sent, -1), sent);
    assert.deepEqual(
      span.blockers.filter((b) => ["DELIVERY_CHALLAN", "SALES_RETURN", "PURCHASE_RETURN"].includes(b.kind)).map((b) => `${b.kind}:${b.number}:${b.href}`).sort(),
      [`DELIVERY_CHALLAN:DLC-TP-6:/delivery-challans/${dcDraft.id}`, `PURCHASE_RETURN:PR-TP-1:/purchase-returns/${pr.id}`, `SALES_RETURN:SR-TP-1:/sales-returns/${sr.id}`],
    );
    assert.equal(span.counts.DELIVERY_CHALLAN + span.counts.SALES_RETURN + span.counts.PURCHASE_RETURN, 3);
  }
});

it("valuation: a billed approval challan holds its goods until the billing day (INVOICE audit row), not the editable invoice date", async () => {
  await fresh();
  {
    const { stockValuation } = await import("../src/lib/valuation");
    const { postMovement } = await import("../src/lib/stock");
    const { postJournal, autoJournalStockValue } = await import("../src/lib/journal");
    const { todayISO } = await import("../src/lib/format");
    await ensureCompany();
    await prisma.journalEntry.updateMany({ data: { reversalOfId: null } });
    await prisma.journalLine.deleteMany({});
    await prisma.journalEntry.deleteMany({});
    await prisma.stockLedger.deleteMany({});
    // The previous scenario's challans hold nothing any more.
    await prisma.deliveryChallan.updateMany({ data: { status: "DRAFT" } });
    await prisma.jobworkChallan.updateMany({ data: { status: "RECEIVED" } });
    if (!(await prisma.account.findUnique({ where: { code: "1300" } }))) {
      await prisma.account.create({ data: { code: "1300", name: "Stock", type: "ASSET" } });
    }
    const today = todayISO();
    const earlier = shift(today, -3);
    const sent = shift(today, -6);
    const billedOld = shift(today, -5);
    const billedNew = shift(today, -1);
    const wh = (await prisma.warehouse.findUnique({ where: { code: "WH-MAIN" } })) ?? (await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main" } }));
    const customer = await prisma.party.create({ data: { code: "AP-CUS", name: "Approval Customer", type: "CUSTOMER", stateCode: 27 } });
    const fg = await prisma.item.create({ data: { code: "AP-FG", name: "Approval Valve", type: "FINISHED", purchaseRate: 100 } });
    await postMovement({ itemId: fg.id, warehouseId: wh.id, date: at(shift(today, -10)), refType: "OPENING", qtyIn: 10 }, prisma);
    await postJournal(at(shift(today, -10)), "Opening stock", [{ accountCode: "1300", debit: 1000 }, { accountCode: "2110", credit: 1000 }], prisma);

    // Three approval challans billed with the challan's own flow: cost of the goods kept on the billing
    // day, an INVOICE audit row in the same transaction; the draft invoice dates were edited afterwards.
    const billed = async (number: string, qty: number, billDay: string, invoiceDay: string, withAudit: boolean) => {
      const invoice = await prisma.salesInvoice.create({ data: { number: `INV-${number}`, date: at(invoiceDay), partyId: customer.id, status: "DRAFT" } });
      const dc = await prisma.deliveryChallan.create({
        data: {
          number, date: at(sent), partyId: customer.id, challanType: "RETURNABLE", purpose: "APPROVAL", status: "INVOICED",
          warehouseId: wh.id, issuedAt: at(sent), invoiceId: invoice.id, lines: { create: [{ itemId: fg.id, description: number, qty }] },
        },
      });
      await postMovement({ itemId: fg.id, warehouseId: wh.id, date: at(sent), refType: "DLC", refId: dc.id, qtyOut: qty }, prisma);
      await autoJournalStockValue(at(billDay), `Delivery challan ${number} billed — cost of goods kept by the customer`, -100 * qty, "5050", prisma);
      if (withAudit) {
        await prisma.auditLog.create({ data: { userEmail: admin.email, action: "INVOICE", entity: "DeliveryChallan", entityId: dc.id, createdAt: new Date(at(billDay).getTime() + 6 * 3_600_000) } });
      }
      return dc;
    };
    await billed("DLC-AP-1", 3, billedOld, billedNew, true); // billed before `earlier`, invoice moved later
    await billed("DLC-AP-2", 2, billedNew, billedOld, true); // billed after `earlier`, invoice moved earlier
    await billed("DLC-AP-3", 1, billedNew, billedNew, false); // no audit row: the invoice date decides

    const past = await stockValuation(earlier, prisma);
    assert.deepEqual(past.outside.map((o) => `${o.number}:${o.qty}`).sort(), ["DLC-AP-2:2", "DLC-AP-3:1"]);
    assert.equal(past.totals.value, 400, "4 pieces in the store");
    assert.equal(past.totals.outside, 300);
    assert.equal(past.totals.ledger, 700, "1000 − DLC-AP-1's cost on its billing day");
    assert.equal(past.totals.difference, 0, "the goods billed later were still on approval and in GL 1300");

    const now = await stockValuation(today, prisma);
    assert.deepEqual(now.outside, []);
    assert.equal(now.totals.ledger, 400);
    assert.equal(now.totals.difference, 0);
  }
});

it("itemUnitValue: with two active approved standard BOMs the oldest wins, like activeBomFor", async () => {
  await fresh();
  {
    const { itemUnitValues } = await import("../src/lib/valuation");
    const { activeBomFor } = await import("../src/lib/bom");
    const rm = await prisma.item.create({ data: { code: "OB-RM", name: "OB-RM", type: "RAW_MATERIAL", purchaseRate: 10 } });
    const fg = await prisma.item.create({ data: { code: "OB-FG", name: "OB-FG", type: "FINISHED" } });
    const older = await prisma.bom.create({ data: { code: "BOM-OB-1", name: "Older", finishedItemId: fg.id, items: { create: [{ itemId: rm.id, qty: 2 }] } } });
    await prisma.bom.create({ data: { code: "BOM-OB-2", name: "Newer", finishedItemId: fg.id, items: { create: [{ itemId: rm.id, qty: 5 }] } } });
    const v = (await itemUnitValues([fg.id], prisma)).get(fg.id);
    assert.equal(v?.bomId, older.id);
    assert.equal(v?.rate, 20);
    assert.equal((await activeBomFor(fg.id, { approvedOnly: true }, prisma))?.id, v?.bomId, "the BOM production would use");
  }
});
