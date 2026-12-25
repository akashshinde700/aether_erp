/**
 * Round 3 · B10 financeCore — books-lock guards (postJournal, postMovement, createDoc and runAction
 * entry guards), the FINISHED / SEMI_FINISHED valuation fallback of itemValuationRate, the Stock 1300
 * and Production Variance 5150 system accounts, and the optional production variance journal.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<unknown>): Promise<CallResult> {
  try {
    const response = await promise;
    if (response instanceof Response) return { status: response.status, body: await response.json() };
    return { status: 200, body: response };
  } catch (error) {
    if (error instanceof Response) return { status: error.status, body: await error.json() };
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult, message?: string): Json {
  assert.ok(result.status >= 200 && result.status < 300, `${message ? `${message}: ` : ""}expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): Json {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
  return result.body;
}
/** Rejects with an HttpError of `status` whose message matches `pattern`. */
const rejectsWith = (status: number, pattern: RegExp) => (error: unknown) => {
  const e = error as { status?: number; message?: string };
  assert.equal(e.status, status, e.message);
  assert.match(String(e.message), pattern);
  return true;
};

let db: TestDb;
let prisma: PrismaClient;
let documents: typeof import("../src/server/api/documents");
let actions: typeof import("../src/server/api/actions");
let journal: typeof import("../src/lib/journal");
let stock: typeof import("../src/lib/stock");
let guard: typeof import("../src/server/api/booksGuard");
let valuation: typeof import("../src/lib/valuation");
let pv: typeof import("../src/server/api/productionVariance");
let grnFlow: typeof import("../src/server/api/grnFlow");
let businessDay: () => Date;
let todayIso: string;
const users = {} as Record<"admin" | "manager" | "staff", SessionUser>;
const wh = {} as Record<"main" | "rm" | "fg", number>;
const party = {} as Record<"customer" | "supplier", number>;
const acct = {} as Record<string, number>;

/** The locked day of these tests and its message. */
const LOCK = "2026-11-30";
const LOCKED = /^Books are locked up to 30-11-2026$/;
const at = (day: string) => new Date(`${day}T00:00:00.000Z`);
const shift = (day: string, n: number) => new Date(at(day).getTime() + n * 86_400_000).toISOString().slice(0, 10);
const n = (v: unknown) => Number(v ?? 0);

before(async () => {
  db = await setupPrismaTestDb();
  prisma = db.prisma;
  documents = await import("../src/server/api/documents");
  actions = await import("../src/server/api/actions");
  journal = await import("../src/lib/journal");
  stock = await import("../src/lib/stock");
  guard = await import("../src/server/api/booksGuard");
  valuation = await import("../src/lib/valuation");
  pv = await import("../src/server/api/productionVariance");
  grnFlow = await import("../src/server/api/grnFlow");
  const format = await import("../src/lib/format");
  businessDay = () => format.businessDay();
  todayIso = format.todayISO();
  const mk = async (email: string, role: string): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never } });
    return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  };
  users.admin = await mk("admin@finance-core.test", "ADMIN");
  users.manager = await mk("manager@finance-core.test", "MANAGER");
  users.staff = await mk("staff@finance-core.test", "STAFF");
  for (const [key, code] of [["main", "WH-MAIN"], ["rm", "WH-RM"], ["fg", "WH-FG"]] as const) {
    wh[key] = (await prisma.warehouse.create({ data: { code, name: `${code} store` } })).id;
  }
  party.customer = (await prisma.party.create({ data: { code: "FC-CUS", name: "Ridgeway Pumps", type: "CUSTOMER", stateCode: 27 } })).id;
  party.supplier = (await prisma.party.create({ data: { code: "FC-SUP", name: "Northfield Steels", type: "SUPPLIER", stateCode: 27 } })).id;
  // Chart of accounts without Stock 1300 and Production Variance 5150: the app creates them on first use.
  acct["1000"] = (await prisma.account.create({ data: { code: "1000", name: "Assets", type: "ASSET", isGroup: true } })).id;
  acct["5000"] = (await prisma.account.create({ data: { code: "5000", name: "Expenses", type: "EXPENSE", isGroup: true } })).id;
  for (const [code, name, type] of [
    ["1005", "Cash", "ASSET"], ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1305", "Input GST", "ASSET"],
    ["2100", "Creditors", "LIABILITY"], ["2110", "GRN Clearing", "LIABILITY"], ["2210", "Output CGST", "LIABILITY"],
    ["2220", "Output SGST", "LIABILITY"], ["2230", "Output IGST", "LIABILITY"], ["3200", "Opening Balance Equity", "EQUITY"],
    ["4100", "Sales", "INCOME"], ["5050", "Cost of Goods Sold", "EXPENSE"], ["5060", "Inventory Adjustment", "EXPENSE"],
    ["5100", "Purchases", "EXPENSE"], ["5790", "Round Off", "EXPENSE"],
  ] as const) {
    acct[code] = (await prisma.account.create({ data: { code, name, type } })).id;
  }
});
after(async () => {
  await db?.cleanup();
});

let companyId = 0;
const setLock = (day: string | null) => prisma.company.update({ where: { id: companyId }, data: { booksLockedUntil: day ? at(day) : null } });
const flags = (data: Record<string, unknown>) => prisma.company.update({ where: { id: companyId }, data: data as never });
const item = (code: string, data: Record<string, unknown> = {}) =>
  prisma.item.create({ data: { code, name: `${code} part`, gstRate: 18, hsnCode: "8483", ...data } as never });
let bomSeq = 0;
const bom = (finishedItemId: number, lines: { itemId: number; qty: number }[], extra: Record<string, unknown> = {}) =>
  prisma.bom.create({ data: { code: `BOM-FC-${++bomSeq}`, name: `BOM ${bomSeq}`, finishedItemId, ...extra, items: { create: lines } } as never });
const journalLines = async (id: number) => {
  const je = await prisma.journalEntry.findUniqueOrThrow({ where: { id }, include: { lines: { include: { account: true } } } });
  return { je, net: Object.fromEntries(je.lines.map((l) => [l.account.code, Math.round((n(l.debit) - n(l.credit)) * 100) / 100])) };
};
const stockBalance = async () => {
  const id = (await prisma.account.findUnique({ where: { code: "1300" } }))?.id;
  if (!id) return 0;
  const agg = await prisma.journalLine.aggregate({ where: { accountId: id, journalEntry: { status: "POSTED" } }, _sum: { debit: true, credit: true } });
  return Math.round((n(agg._sum.debit) - n(agg._sum.credit)) * 100) / 100;
};
const createDoc = (resource: string, body: Record<string, unknown>, user: SessionUser = users.admin) =>
  call(documents.createDoc(resource, body, user));
const act = (resource: string, id: number, action: string, body: Record<string, unknown> = {}, user: SessionUser = users.admin) =>
  call(actions.runAction(resource, id, action, undefined, body, user));

describe("books lock guards", () => {
  it("is a no-op without a company row or a lock; Stock 1300 and Production Variance 5150 are system accounts", async () => {
    // No Company row at all (fresh test databases): every guard passes.
    await journal.postJournal(at("2025-01-15"), "Opening cash (no company yet)", [{ accountCode: "1005", debit: 100 }, { accountCode: "3200", credit: 100 }], prisma);
    const rm = await item("FC-RM-0", { type: "RAW_MATERIAL", purchaseRate: 10 });
    await stock.postMovement({ itemId: rm.id, warehouseId: wh.main, date: at("2025-01-15"), refType: "OPENING", qtyIn: 1 }, prisma);
    await guard.assertCreateBooksOpen("journals", at("2025-01-15"));
    await guard.assertActionBooksOpen("journals", 1, "post", {});

    companyId = (await prisma.company.create({ data: { name: "Lastrivon Demo Works", gstin: "27ABCDE1234F1Z0", stateCode: 27 } })).id;
    const c = await prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    assert.equal(c.booksLockedUntil, null, "books are open by default");
    assert.equal(c.postProductionVariance, false, "the variance journal is off by default");

    // A company with open books: old dates still post everywhere.
    await journal.postJournal(at("2025-02-01"), "Old journal, books open", [{ accountCode: "1005", debit: 50 }, { accountCode: "3200", credit: 50 }], prisma);
    await stock.postMovement({ itemId: rm.id, warehouseId: wh.main, date: at("2025-02-01"), refType: "OPENING", qtyIn: 1 }, prisma);
    const draft = ok(await createDoc("journals", {
      date: "2025-03-01", narration: "Old manual journal", lines: [{ accountId: acct["1200"], debit: 75 }, { accountId: acct["3200"], credit: 75 }],
    }));
    ok(await act("journals", draft.id, "post"));
    assert.equal((await prisma.journalEntry.findUniqueOrThrow({ where: { id: draft.id } })).status, "POSTED");

    // 1300 and 5150 are created on first use, under their groups.
    assert.deepEqual(journal.SYSTEM_ACCOUNTS["1300"], { name: "Stock in Hand", type: "ASSET", parentCode: "1000" });
    assert.deepEqual(journal.SYSTEM_ACCOUNTS["5150"], { name: "Production Variance", type: "EXPENSE", parentCode: "5000" });
    assert.equal(journal.ACC.ProductionVariance, "5150");
    assert.equal(await prisma.account.count({ where: { code: { in: ["1300", "5150"] } } }), 0);
    const stockAcc = await journal.ensureAccount("1300", prisma);
    assert.deepEqual([stockAcc.name, stockAcc.type, stockAcc.parentId, stockAcc.isGroup], ["Stock in Hand", "ASSET", acct["1000"], false]);
    assert.equal((await journal.ensureAccount("1300", prisma)).id, stockAcc.id, "an existing account is returned as it is");
    assert.equal(await prisma.account.count({ where: { code: "5150" } }), 0, "5150 waits for the first variance journal");
  });

  it("postJournal and postMovement refuse a day on or before the lock (IST day) and allow the day after", async () => {
    await setLock(LOCK);
    const rm = await item("FC-RM-1", { type: "RAW_MATERIAL", purchaseRate: 20 });
    const jeBefore = await prisma.journalEntry.count();
    const lines = [{ accountCode: "1005", debit: 10 }, { accountCode: "3200", credit: 10 }];
    await assert.rejects(journal.postJournal(at(LOCK), "On the locked day", lines, prisma), rejectsWith(409, LOCKED));
    await assert.rejects(journal.postJournal(at(shift(LOCK, -40)), "Well inside", lines, prisma), rejectsWith(409, LOCKED));
    // 18:29:59Z is still 30 Nov in India (23:59:59 IST); 18:30Z is already 1 Dec.
    await assert.rejects(journal.postJournal(new Date(`${LOCK}T18:29:59.000Z`), "Late on the locked day", lines, prisma), rejectsWith(409, LOCKED));
    await journal.postJournal(new Date(`${LOCK}T18:30:00.000Z`), "First minute of the open day", lines, prisma);
    const open = await journal.postJournal(at(shift(LOCK, 1)), "Day after the lock", lines, prisma);
    assert.equal(open.status, "POSTED");
    assert.equal(await prisma.journalEntry.count(), jeBefore + 2, "refused journals write nothing");
    // The helpers that post through postJournal are refused alike.
    await assert.rejects(journal.autoJournalStockValue(at(LOCK), "Locked adjustment", 100, "5060", prisma), rejectsWith(409, LOCKED));
    await assert.rejects(journal.autoJournalPayment({ number: "PAY-X", date: at(LOCK), direction: "RECEIPT", amount: 5 }, prisma), rejectsWith(409, LOCKED));

    const rowsBefore = await prisma.stockLedger.count();
    await assert.rejects(stock.postMovement({ itemId: rm.id, warehouseId: wh.main, date: at(LOCK), refType: "OPENING", qtyIn: 5 }, prisma), rejectsWith(409, LOCKED));
    await assert.rejects(stock.postMovement({ itemId: rm.id, warehouseId: wh.main, date: at(shift(LOCK, -2)), refType: "ADJUSTMENT", qtyIn: 5 }, prisma), rejectsWith(409, LOCKED));
    // Quantity validation still comes first.
    await assert.rejects(stock.postMovement({ itemId: rm.id, warehouseId: wh.main, date: at(LOCK), refType: "OPENING", qtyIn: 0 }, prisma), rejectsWith(400, /non-zero quantity/));
    await stock.postMovement({ itemId: rm.id, warehouseId: wh.main, date: at(shift(LOCK, 1)), refType: "OPENING", qtyIn: 5 }, prisma);
    // A multi-row posting with one locked row rolls back as a whole.
    await assert.rejects(prisma.$transaction((tx) => stock.postMany([
      { itemId: rm.id, warehouseId: wh.main, date: at(shift(LOCK, 2)), refType: "ADJUSTMENT", qtyIn: 1 },
      { itemId: rm.id, warehouseId: wh.main, date: at(LOCK), refType: "ADJUSTMENT", qtyOut: 1 },
    ], tx)), rejectsWith(409, LOCKED));
    assert.equal(await prisma.stockLedger.count(), rowsBefore + 1, "only the open-day movement was written");
    assert.equal(await stock.currentBalance(rm.id, wh.main, prisma), 5);

    await setLock(null);
    await stock.postMovement({ itemId: rm.id, warehouseId: wh.main, date: at(LOCK), refType: "ADJUSTMENT", qtyIn: 1 }, prisma);
    await journal.postJournal(at(LOCK), "Lock lifted", lines, prisma);
  });

  it("createDoc refuses dated financial and stock documents inside locked books; other resources and open days pass", async () => {
    const fg = await item("FC-FG-DOC", { type: "FINISHED", standardCost: 100, saleRate: 500 });
    const rm = await item("FC-RM-DOC", { type: "RAW_MATERIAL", purchaseRate: 40 });
    const fgBom = await bom(fg.id, [{ itemId: rm.id, qty: 2 }]);
    await setLock(LOCK);
    const counts = () => Promise.all([
      prisma.salesInvoice.count(), prisma.payment.count(), prisma.journalEntry.count(), prisma.stockEntry.count(),
      prisma.gRN.count(), prisma.dispatchChallan.count(), prisma.vendorBill.count(), prisma.productionBatch.count(),
    ]);
    const before = await counts();
    const bodies: Record<string, Record<string, unknown>> = {
      invoices: { partyId: party.customer, lines: [{ itemId: fg.id, qty: 1, rate: 500 }] },
      payments: { direction: "RECEIPT", partyId: party.customer, amount: 500, mode: "BANK" },
      journals: { narration: "Locked", lines: [{ accountId: acct["1200"], debit: 10 }, { accountId: acct["3200"], credit: 10 }] },
      "stock-entries": { warehouseId: wh.main, type: "OPENING", lines: [{ itemId: rm.id, qty: 1 }] },
      grn: { partyId: party.supplier, lines: [{ itemId: rm.id, qty: 1, rate: 40 }] },
      dispatch: { partyId: party.customer, lines: [{ itemId: fg.id, qty: 1 }] },
      "vendor-bills": { partyId: party.supplier, lines: [{ description: "Freight", qty: 1, rate: 100, gstRate: 18 }] },
      production: { itemId: fg.id, bomId: fgBom.id, qtyPlanned: 1 },
    };
    assert.deepEqual(Object.keys(bodies).sort(), [...guard.BOOKS_GUARDED_CREATE_RESOURCES].sort());
    for (const [resource, body] of Object.entries(bodies)) {
      rejected(await createDoc(resource, { ...body, date: LOCK }), 409, LOCKED);
      rejected(await createDoc(resource, { ...body, date: shift(LOCK, -10) }), 409, LOCKED);
    }
    assert.deepEqual(await counts(), before, "nothing was created inside locked books");

    // Open days pass the guard: an explicit later date, or a blank date (today).
    const pay = ok(await createDoc("payments", { ...bodies.payments, date: shift(LOCK, 1) }));
    const payRow = await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } });
    assert.equal(payRow.date.toISOString(), at(shift(LOCK, 1)).toISOString());
    const payJe = await prisma.journalEntry.findFirstOrThrow({ where: { narration: `Payment ${payRow.number} (receipt)` } });
    assert.equal(payJe.date.toISOString(), at(shift(LOCK, 1)).toISOString());
    ok(await createDoc("journals", bodies.journals));
    ok(await createDoc("stock-entries", { ...bodies["stock-entries"], date: shift(LOCK, 1) }));
    ok(await createDoc("production", { ...bodies.production, date: shift(LOCK, 1) }));

    // Resources that are not dated postings are not guarded.
    ok(await createDoc("purchase-orders", { partyId: party.supplier, date: LOCK, lines: [{ itemId: rm.id, qty: 10, rate: 40 }] }), "PO dated in locked books");
    const jc = await createDoc("jobcards", { date: LOCK, qtyOrdered: 1, itemDescription: "Locked-period work order", itemId: fg.id });
    assert.ok(!(jc.status === 409 && LOCKED.test(String(jc.body.error))), `a jobcard is not a dated posting: ${JSON.stringify(jc.body)}`);
    await setLock(null);
    ok(await createDoc("journals", { ...bodies.journals, date: LOCK }), "the same day is open again once the lock is lifted");
  });

  it("runAction refuses posting actions dated inside locked books before any work; cancels reverse on today", async () => {
    const fg = await item("FC-FG-ACT", { type: "FINISHED", standardCost: 100, saleRate: 500 });
    const rm = await item("FC-RM-ACT", { type: "RAW_MATERIAL", purchaseRate: 40 });
    const fgBom = await bom(fg.id, [{ itemId: rm.id, qty: 2 }]);
    // Documents dated on the soon-to-be-locked day, created while the books are open.
    const je = ok(await createDoc("journals", { date: LOCK, narration: "Accrual", lines: [{ accountId: acct["1200"], debit: 300 }, { accountId: acct["3200"], credit: 300 }] }));
    const lateJe = ok(await createDoc("journals", { date: shift(LOCK, 1), narration: "Accrual after", lines: [{ accountId: acct["1200"], debit: 30 }, { accountId: acct["3200"], credit: 30 }] }));
    const inv = ok(await createDoc("invoices", { partyId: party.customer, date: LOCK, lines: [{ itemId: fg.id, qty: 1, rate: 500 }] }));
    const se = ok(await createDoc("stock-entries", { warehouseId: wh.rm, type: "OPENING", date: LOCK, lines: [{ itemId: rm.id, qty: 20 }] }));
    const grn = await prisma.gRN.create({
      data: { number: "GRN-FC-LOCK", date: at(LOCK), partyId: party.supplier, status: "PENDING", lines: { create: [{ itemId: rm.id, qty: 5, qtyAccepted: 5, rate: 40 }] } },
    });
    const bill = async (no: string) => {
      const created = ok(await createDoc("vendor-bills", { partyId: party.supplier, date: LOCK, supplierInvoiceNo: no, lines: [{ description: "Machining charges", qty: 1, rate: 1000, gstRate: 18 }] }));
      ok(await act("vendor-bills", created.id, "post"), `post ${no}`);
      return created.id as number;
    };
    const paidBill = await bill("NS/1001");
    const cancelBill = await bill("NS/1002");
    const lockedCancelBill = await bill("NS/1003");
    await stock.postMovement({ itemId: rm.id, warehouseId: wh.rm, date: at(shift(LOCK, -5)), refType: "OPENING", qtyIn: 50 }, prisma);
    const batch = ok(await createDoc("production", { date: shift(LOCK, -1), itemId: fg.id, bomId: fgBom.id, qtyPlanned: 2 }));
    const materials = await prisma.productionMaterial.findMany({ where: { batchId: batch.id }, orderBy: { id: "asc" } });
    const completion = (date: string) => ({
      date, qtyProduced: 2,
      consumed: Object.fromEntries(materials.map((m) => [String(m.id), n(m.qtyPlanned)])),
      warehouses: { ...Object.fromEntries(materials.map((m) => [String(m.id), wh.rm])), finished: wh.fg },
    });

    await setLock(LOCK);
    const jeCount = await prisma.journalEntry.count();
    const ledgerCount = await prisma.stockLedger.count();
    rejected(await act("journals", je.id, "post"), 409, LOCKED);
    assert.equal((await prisma.journalEntry.findUniqueOrThrow({ where: { id: je.id } })).status, "DRAFT", "journals/post marks nothing POSTED");
    ok(await act("journals", lateJe.id, "post"), "a draft dated after the lock posts");
    assert.equal((await prisma.journalEntry.findUniqueOrThrow({ where: { id: lateJe.id } })).status, "POSTED");
    rejected(await act("invoices", inv.id, "issue"), 409, LOCKED);
    assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } })).status, "DRAFT");
    rejected(await act("stock-entries", se.id, "post"), 409, LOCKED);
    assert.equal((await prisma.stockEntry.findUniqueOrThrow({ where: { id: se.id } })).status, "DRAFT");
    rejected(await act("grn", grn.id, "accept"), 409, LOCKED);
    assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: grn.id } })).status, "PENDING");
    rejected(await act("vendor-bills", paidBill, "pay", { amount: 100, date: LOCK }), 409, LOCKED);
    rejected(await act("production", batch.id, "complete", completion(LOCK)), 409, LOCKED);
    assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: batch.id } })).status, "PLANNED");
    rejected(await act("invoices", inv.id, "payments", { amount: 10, date: shift(LOCK, -3) }), 409, LOCKED);
    assert.equal(await prisma.journalEntry.count(), jeCount, "no journal was written (journals/post marks its draft in place)");
    assert.equal(await prisma.stockLedger.count(), ledgerCount, "no stock moved");

    // Open days go through: a payment today, a completion today.
    ok(await act("vendor-bills", paidBill, "pay", { amount: 100 }), "pay today");
    assert.equal(n((await prisma.vendorBill.findUniqueOrThrow({ where: { id: paidBill } })).amountPaid), 100);
    ok(await act("production", batch.id, "complete", completion(todayIso)), "complete today");

    // A posted bill dated inside locked books can be cancelled: its reversal posts on today.
    ok(await act("vendor-bills", cancelBill, "cancel", { reason: "Duplicate bill" }));
    const cancelNo = (await prisma.vendorBill.findUniqueOrThrow({ where: { id: cancelBill } })).number;
    const reversal = await prisma.journalEntry.findFirstOrThrow({ where: { narration: `Vendor bill ${cancelNo} cancelled (reversal)` } });
    assert.equal(reversal.date.toISOString(), businessDay().toISOString(), "the reversal is dated today, not on the locked bill date");
    // With today itself locked, the reversal day is closed too.
    await setLock(todayIso);
    rejected(await act("vendor-bills", lockedCancelBill, "cancel", { reason: "Duplicate bill" }), 409, /Books are locked up to/);
    assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: lockedCancelBill } })).status, "POSTED");

    // Cancels reverse on today only when there is a posting to reverse.
    const dcDraft = await prisma.dispatchChallan.create({ data: { number: "DC-FC-1", date: at(LOCK), partyId: party.customer, status: "DRAFT" } });
    const dcShipped = await prisma.dispatchChallan.create({ data: { number: "DC-FC-2", date: at(LOCK), partyId: party.customer, status: "DISPATCHED" } });
    assert.equal(await guard.actionPostingDay("dispatch", dcDraft.id, "cancel", {}), null);
    assert.equal((await guard.actionPostingDay("dispatch", dcShipped.id, "cancel", {}))?.toISOString(), businessDay().toISOString());
    assert.equal((await guard.actionPostingDay("dispatch", dcShipped.id, "dispatch", {}))?.toISOString(), at(LOCK).toISOString(), "dispatch posts on the challan date");
    assert.equal(await guard.actionPostingDay("vendor-bills", 987_654, "cancel", {}), null, "a missing document is left to the handler (404)");
    assert.equal((await guard.actionPostingDay("invoices", inv.id, "payments", { date: "2026-10-02" }))?.toISOString(), at("2026-10-02").toISOString());
    assert.equal(await guard.actionPostingDay("invoices", inv.id, "payments", { date: "not a date" }), null, "an unreadable date is left to the handler's 400");
    // A gate QC decision stays recordable in locked books (its disposition waits), so quality/result is not guarded.
    assert.equal(guard.BOOKS_GUARDED_ACTIONS["quality/result"], undefined);
    assert.equal(await guard.actionPostingDay("quality", 1, "result", {}), null);
    assert.equal(await guard.actionPostingDay("dispatch", dcShipped.id, "deliver", {}), null, "delivery posts nothing");

    await setLock(null);
    ok(await act("journals", je.id, "post"), "posts once the lock is lifted");
    ok(await act("stock-entries", se.id, "post"));
    assert.equal((await prisma.stockEntry.findUniqueOrThrow({ where: { id: se.id } })).status, "POSTED");
  });

  // Review: every guarded action, and the day it is checked on.
  it("guards every built-in posting action on the day it posts: returns, bills, dispatch, vendor work orders, consumption and receipts", async () => {
    await setLock(null);
    assert.deepEqual(Object.keys(guard.BOOKS_GUARDED_ACTIONS).sort(), [
      "dispatch/cancel", "dispatch/dispatch", "grn/accept", "invoices/issue", "invoices/payments", "issue-slips/consume",
      "jobwork/receive", "journals/post", "production/complete", "purchase-returns/process", "sales-returns/process",
      "stock-entries/post", "vendor-bills/cancel", "vendor-bills/pay", "vendor-bills/post", "vendor-work-orders/issue",
    ]);
    const fg = await item("FC-FG-RET", { type: "FINISHED", standardCost: 100, saleRate: 500 });
    const inv = ok(await createDoc("invoices", { partyId: party.customer, date: shift(LOCK, 1), lines: [{ itemId: fg.id, qty: 1, rate: 500 }] }));
    const salesReturn = await prisma.salesReturn.create({ data: { number: "SR-FC-LOCK", date: at(LOCK), invoiceId: inv.id, partyId: party.customer } });
    const grn = await prisma.gRN.create({ data: { number: "GRN-FC-RET", date: at(LOCK), partyId: party.supplier, status: "ACCEPTED" } });
    const purchaseReturn = await prisma.purchaseReturn.create({ data: { number: "PR-FC-LOCK", date: at(LOCK), grnId: grn.id, partyId: party.supplier } });
    const draftBill = await prisma.vendorBill.create({ data: { number: "VB-FC-LOCK", date: at(LOCK), partyId: party.supplier } });
    const draftDc = await prisma.dispatchChallan.create({ data: { number: "DC-FC-LOCK", date: at(LOCK), partyId: party.customer, status: "DRAFT" } });

    // Document-dated postings are checked on the document date …
    for (const [resource, id, action] of [
      ["sales-returns", salesReturn.id, "process"], ["purchase-returns", purchaseReturn.id, "process"],
      ["vendor-bills", draftBill.id, "post"], ["dispatch", draftDc.id, "dispatch"],
    ] as const) {
      assert.equal((await guard.actionPostingDay(resource, id, action, {}))?.toISOString(), at(LOCK).toISOString(), `${resource}/${action}`);
    }
    // … request-dated ones on body.date (blank: today) …
    assert.equal((await guard.actionPostingDay("vendor-work-orders", 1, "issue", { date: LOCK }))?.toISOString(), at(LOCK).toISOString());
    assert.equal((await guard.actionPostingDay("vendor-work-orders", 1, "issue", {}))?.toISOString(), businessDay().toISOString());
    // … and stock that moves on the day of the action on today, whatever date the request carries.
    assert.equal((await guard.actionPostingDay("issue-slips", 1, "consume", { date: LOCK }))?.toISOString(), businessDay().toISOString());
    assert.equal((await guard.actionPostingDay("jobwork", 1, "receive", { date: LOCK }))?.toISOString(), businessDay().toISOString());
    // Actions that post nothing are not guarded.
    for (const [resource, action] of [["grn", "reject"], ["production", "rework"], ["dispatch", "deliver"], ["sales-orders", "confirm"], ["vendor-rejections", "dispose"]] as const) {
      assert.equal(await guard.actionPostingDay(resource, 1, action, { date: LOCK }), null, `${resource}/${action}`);
    }

    await setLock(LOCK);
    rejected(await act("sales-returns", salesReturn.id, "process"), 409, LOCKED);
    rejected(await act("purchase-returns", purchaseReturn.id, "process"), 409, LOCKED);
    rejected(await act("vendor-bills", draftBill.id, "post"), 409, LOCKED);
    rejected(await act("dispatch", draftDc.id, "dispatch"), 409, LOCKED);
    rejected(await act("vendor-work-orders", 987_654, "issue", { date: LOCK }), 409, LOCKED);
    assert.deepEqual([
      (await prisma.salesReturn.findUniqueOrThrow({ where: { id: salesReturn.id } })).status,
      (await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: purchaseReturn.id } })).status,
      (await prisma.vendorBill.findUniqueOrThrow({ where: { id: draftBill.id } })).status,
      (await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: draftDc.id } })).status,
    ], ["DRAFT", "DRAFT", "DRAFT", "DRAFT"], "nothing was processed, posted or dispatched");
    // With the lock on an earlier day, today's consumption and receipts pass the guard (the handler answers).
    rejected(await act("issue-slips", 987_654, "consume"), 404);
    rejected(await act("jobwork", 987_654, "receive"), 404);
    // With today locked as well, they are refused before any work.
    await setLock(todayIso);
    rejected(await act("issue-slips", 987_654, "consume"), 409, /Books are locked up to/);
    rejected(await act("jobwork", 987_654, "receive"), 409, /Books are locked up to/);
    await setLock(null);
  });
});

describe("FINISHED / SEMI_FINISHED valuation fallback", () => {
  it("applies standard cost, then the approved BOM roll-up, only where the rate used to be 0", async () => {
    await setLock(null);
    const rmV = await item("FV-RM-V", { type: "RAW_MATERIAL", purchaseRate: 40 });
    const rmW = await item("FV-RM-W", { type: "RAW_MATERIAL", purchaseRate: 25 });
    const fgStd = await item("FV-FG-STD", { type: "FINISHED", standardCost: 100 });
    await bom(fgStd.id, [{ itemId: rmV.id, qty: 2 }]);
    const fgRoll = await item("FV-FG-ROLL", { type: "FINISHED" });
    await bom(fgRoll.id, [{ itemId: rmV.id, qty: 2 }, { itemId: rmW.id, qty: 1 }]);
    const sfg = await item("FV-SFG", { type: "SEMI_FINISHED" });
    await bom(sfg.id, [{ itemId: rmV.id, qty: 1 }]);
    const fgFrozen = await item("FV-FG-FROZEN", { type: "FINISHED" });
    await bom(fgFrozen.id, [{ itemId: rmV.id, qty: 1 }], { standardCostPerUnit: 47.5 });
    const fgDraft = await item("FV-FG-DRAFT", { type: "FINISHED" });
    await bom(fgDraft.id, [{ itemId: rmV.id, qty: 1 }], { status: "DRAFT" });
    const fgPur = await item("FV-FG-PUR", { type: "FINISHED", purchaseRate: 1150 });
    await bom(fgPur.id, [{ itemId: rmV.id, qty: 2.6 }]);
    const fgGrn = await item("FV-FG-GRN", { type: "FINISHED", standardCost: 100 });
    await prisma.gRN.create({ data: { number: "GRN-FV-1", date: at("2026-12-01"), partyId: party.supplier, status: "ACCEPTED", lines: { create: [{ itemId: fgGrn.id, qty: 10, qtyAccepted: 10, rate: 70 }] } } });
    const rawStd = await item("FV-RAW-STD", { type: "RAW_MATERIAL", standardCost: 30 });
    const consumable = await item("FV-CON-BOM", { type: "CONSUMABLE" });
    await bom(consumable.id, [{ itemId: rmV.id, qty: 1 }]);
    const bare = await item("FV-FG-BARE", { type: "FINISHED" });

    const rate = (id: number) => journal.itemValuationRate(id, prisma);
    assert.equal(await rate(fgGrn.id), 70, "GRN average still wins");
    assert.equal(await rate(fgPur.id), 1150, "purchase rate still wins over the BOM (the e2e FG keeps 1150)");
    assert.equal(await rate(fgStd.id), 100, "FG without GRN / purchase rate: standard cost");
    assert.equal(await rate(fgRoll.id), 105, "then the approved BOM roll-up: 2 × 40 + 25");
    assert.equal(await rate(sfg.id), 40, "SEMI_FINISHED rolls up too");
    assert.equal(await rate(fgFrozen.id), 47.5, "the cost frozen when the BOM was approved");
    assert.equal(await rate(fgDraft.id), 0, "a draft BOM is not a standard");
    assert.equal(await rate(bare.id), 0, "nothing known: 0");
    assert.equal(await rate(rawStd.id), 0, "raw materials keep the round-2 rule (GRN average, purchase rate, else 0)");
    assert.deepEqual(await valuation.itemUnitValue(rawStd.id, prisma), { rate: 30, source: "STANDARD_COST" }, "the valuation library still shows its standard cost");
    assert.equal(await rate(consumable.id), 0, "only FINISHED / SEMI_FINISHED items roll up");
    assert.equal(await rate(987_654), 0, "unknown item");
    for (const it of [fgStd, fgRoll, sfg, fgFrozen]) {
      assert.equal(await rate(it.id), (await valuation.itemUnitValue(it.id, prisma)).rate, `${it.code}: postings agree with the valuation library`);
    }

    // Postings use the fallback: an opening without a rate is valued at the roll-up, a write-off too.
    const opening = ok(await createDoc("stock-entries", { warehouseId: wh.fg, type: "OPENING", lines: [{ itemId: fgRoll.id, qty: 5 }] }));
    ok(await act("stock-entries", opening.id, "post"));
    const openNo = (await prisma.stockEntry.findUniqueOrThrow({ where: { id: opening.id } })).number;
    const openJe = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { contains: openNo } } });
    assert.deepEqual((await journalLines(openJe.id)).net, { "1300": 525, "3200": -525 }, "5 × 105 into Stock against opening equity");
    assert.equal(n((await prisma.stockEntryLine.findFirstOrThrow({ where: { stockEntryId: opening.id } })).postedRate), 105);
    const writeOff = ok(await createDoc("stock-entries", { warehouseId: wh.fg, reasonCode: "DAMAGE", lines: [{ itemId: fgRoll.id, qty: -1 }] }));
    ok(await act("stock-entries", writeOff.id, "post"));
    const offNo = (await prisma.stockEntry.findUniqueOrThrow({ where: { id: writeOff.id } })).number;
    const offJe = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { contains: offNo } } });
    assert.deepEqual((await journalLines(offJe.id)).net, { "1300": -105, "5060": 105 });
    // An FG with no rate at all still posts nothing.
    const jeBefore = await prisma.journalEntry.count();
    const zero = ok(await createDoc("stock-entries", { warehouseId: wh.fg, type: "OPENING", lines: [{ itemId: bare.id, qty: 2 }] }));
    ok(await act("stock-entries", zero.id, "post"));
    assert.equal(await prisma.journalEntry.count(), jeBefore, "a zero value posts no journal");
  });
});

describe("production variance journal", () => {
  type Batch = { id: number; number: string; materials: { id: number; itemId: number; qtyPlanned: unknown }[] };
  const newBatch = async (itemId: number, bomId: number, qtyPlanned: number): Promise<Batch> => {
    const created = ok(await createDoc("production", { itemId, bomId, qtyPlanned }), "create batch");
    return prisma.productionBatch.findUniqueOrThrow({ where: { id: created.id }, include: { materials: { orderBy: { id: "asc" } } } });
  };
  const completeBody = (b: Batch, opts: { good: number; rejected?: number; consumed?: Record<number, number> }) => ({
    qtyProduced: opts.good,
    ...(opts.rejected ? { qtyRejected: opts.rejected } : {}),
    consumed: Object.fromEntries(b.materials.map((m) => [String(m.id), opts.consumed?.[m.itemId] ?? n(m.qtyPlanned)])),
    warehouses: { ...Object.fromEntries(b.materials.map((m) => [String(m.id), wh.rm])), finished: wh.fg },
    consumptionReasons: Object.fromEntries(b.materials.map((m) => [String(m.id), opts.consumed?.[m.itemId] !== undefined ? "Measured at the machine" : ""])),
  });
  const varianceJournal = (number: string) => prisma.journalEntry.findFirst({ where: { narration: { startsWith: `Production ${number} ` } }, orderBy: { id: "desc" } });

  it("is off by default (value-neutral production), books output − consumed against 5150 when on, and skips < ₹0.01", async () => {
    await setLock(null);
    await flags({ postProductionVariance: false, enforceQcGate: false });
    const rmV = await item("PV-RM-V", { type: "RAW_MATERIAL", purchaseRate: 40 });
    const rmW = await item("PV-RM-W", { type: "RAW_MATERIAL", purchaseRate: 25 });
    const fgStd = await item("PV-FG-STD", { type: "FINISHED", standardCost: 100 });
    const stdBom = await bom(fgStd.id, [{ itemId: rmV.id, qty: 2 }]);
    const fgRoll = await item("PV-FG-ROLL", { type: "FINISHED" });
    const rollBom = await bom(fgRoll.id, [{ itemId: rmV.id, qty: 2 }, { itemId: rmW.id, qty: 1 }]);
    const opening = ok(await createDoc("stock-entries", { warehouseId: wh.rm, type: "OPENING", lines: [{ itemId: rmV.id, qty: 200 }, { itemId: rmW.id, qty: 50 }] }));
    ok(await act("stock-entries", opening.id, "post"));

    // ── Flag off: no journal, exactly as round 2 (manufacturing-flow pins it) ──
    const off = await newBatch(fgStd.id, stdBom.id, 1);
    let jeCount = await prisma.journalEntry.count();
    ok(await act("production", off.id, "complete", completeBody(off, { good: 1 })));
    assert.equal(await prisma.journalEntry.count(), jeCount, "value-neutral with the flag off");
    assert.equal(await prisma.account.count({ where: { code: "5150" } }), 0);
    const offAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "COMPLETE_ACTUAL", entity: "ProductionBatch", entityId: off.id } });
    assert.equal(JSON.parse(offAudit.details ?? "{}").productionVariance, undefined);

    await flags({ postProductionVariance: true });

    // ── Output worth more than its inputs: Dr 1300 / Cr 5150 ──
    const up = await newBatch(fgStd.id, stdBom.id, 3);
    let gl = await stockBalance();
    ok(await act("production", up.id, "complete", completeBody(up, { good: 3 })));
    const upJe = await varianceJournal(up.number);
    assert.ok(upJe, "variance journal posted");
    assert.equal(upJe.narration, `Production ${up.number} variance: output 300.00 vs consumed 240.00`);
    const upLines = await journalLines(upJe.id);
    assert.deepEqual(upLines.net, { "1300": 60, "5150": -60 }, "3 × 100 out of 6 × 40");
    assert.equal(n(upJe.totalDebit), 60);
    assert.equal(n(upJe.totalCredit), 60, "balanced");
    assert.equal(upJe.date.toISOString(), businessDay().toISOString(), "dated on the completion day");
    assert.equal(await stockBalance(), Math.round((gl + 60) * 100) / 100, "GL 1300 moves by the change in valued stock");
    const pv = await prisma.account.findUniqueOrThrow({ where: { code: "5150" } });
    assert.deepEqual([pv.name, pv.type, pv.parentId, pv.isGroup, pv.isActive], ["Production Variance", "EXPENSE", acct["5000"], false, true], "created on first use");
    const upAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "COMPLETE_ACTUAL", entity: "ProductionBatch", entityId: up.id } });
    assert.deepEqual(JSON.parse(upAudit.details ?? "{}").productionVariance, {
      outputRate: 100, outputValue: 300, consumedValue: 240, variance: 60, journal: upJe.number,
    });

    // ── Inputs cost more (a rejected piece used material): Dr 5150 / Cr 1300 ──
    const down = await newBatch(fgStd.id, stdBom.id, 2);
    gl = await stockBalance();
    ok(await act("production", down.id, "complete", completeBody(down, { good: 1, rejected: 1 })));
    const downJe = await varianceJournal(down.number);
    assert.ok(downJe);
    assert.deepEqual((await journalLines(downJe.id)).net, { "5150": 60, "1300": -60 }, "1 × 100 out of 4 × 40");
    assert.equal(await stockBalance(), Math.round((gl - 60) * 100) / 100);

    // ── Output exactly at its BOM cost: nothing below ₹0.01 ──
    const flat = await newBatch(fgRoll.id, rollBom.id, 2);
    jeCount = await prisma.journalEntry.count();
    ok(await act("production", flat.id, "complete", completeBody(flat, { good: 2 })));
    assert.equal(await prisma.journalEntry.count(), jeCount, "2 × 105 out of 4 × 40 + 2 × 25: no journal");
    const flatAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "COMPLETE_ACTUAL", entity: "ProductionBatch", entityId: flat.id } });
    assert.deepEqual(JSON.parse(flatAudit.details ?? "{}").productionVariance, { outputRate: 105, outputValue: 210, consumedValue: 210, variance: 0, journal: null });

    // ── Over-consumption with a reason: the extra material is a variance ──
    const over = await newBatch(fgRoll.id, rollBom.id, 1);
    ok(await act("production", over.id, "complete", completeBody(over, { good: 1, consumed: { [rmV.id]: 2.5 } })));
    const overJe = await varianceJournal(over.number);
    assert.ok(overJe);
    assert.deepEqual((await journalLines(overJe.id)).net, { "5150": 20, "1300": -20 }, "105 out of 2.5 × 40 + 25 = 125");

    // ── Rework of the rejected piece: same rule, rework narration ──
    const rw = ok(await act("production", down.id, "rework", { qtyPlanned: 1, reason: "Re-machine the rejected bore" }));
    const rwBatch = await prisma.productionBatch.findUniqueOrThrow({ where: { id: rw.id }, include: { materials: { orderBy: { id: "asc" } } } });
    ok(await act("production", rwBatch.id, "complete", completeBody(rwBatch, { good: 1 })));
    const rwJe = await varianceJournal(rwBatch.number);
    assert.ok(rwJe);
    assert.match(rwJe.narration ?? "", new RegExp(`^Production ${rwBatch.number} \\(rework\\) variance: output 100\\.00 vs consumed 80\\.00$`));
    assert.deepEqual((await journalLines(rwJe.id)).net, { "1300": 20, "5150": -20 });

    // Every variance journal is balanced.
    for (const v of await prisma.journalEntry.findMany({ where: { narration: { startsWith: "Production " } }, include: { lines: true } })) {
      const dr = Math.round(v.lines.reduce((s, l) => s + n(l.debit), 0) * 100) / 100;
      const cr = Math.round(v.lines.reduce((s, l) => s + n(l.credit), 0) * 100) / 100;
      assert.equal(dr, cr, `${v.number} balanced`);
      assert.equal(v.lines.length, 2);
    }
  });

  it("values the whole good output when it waits in QC hold, and respects the books lock", async () => {
    await setLock(null);
    await flags({ postProductionVariance: true, enforceQcGate: true });
    const rm = await item("PQ-RM", { type: "RAW_MATERIAL", purchaseRate: 40 });
    const fg = await item("PQ-FG", { type: "FINISHED", standardCost: 100, qcRequired: true });
    const fgBom = await bom(fg.id, [{ itemId: rm.id, qty: 2 }]);
    await stock.postMovement({ itemId: rm.id, warehouseId: wh.rm, date: at(shift(todayIso, -3)), refType: "OPENING", qtyIn: 100 }, prisma);

    const held = await newBatch(fg.id, fgBom.id, 2);
    const heldRes = ok(await act("production", held.id, "complete", completeBody(held, { good: 2 })));
    assert.ok(heldRes.holdWarehouse, "completed into QC hold");
    const qcWh = await prisma.warehouse.findUniqueOrThrow({ where: { code: heldRes.holdWarehouse } });
    assert.equal(await stock.currentBalance(fg.id, qcWh.id, prisma), 2, "the output waits in QC hold");
    const heldJe = await varianceJournal(held.number);
    assert.ok(heldJe, "the variance is booked at completion, on the full output");
    assert.deepEqual((await journalLines(heldJe.id)).net, { "1300": 40, "5150": -40 }, "2 × 100 out of 4 × 40");

    // Locked completion day: refused before anything posts.
    await flags({ enforceQcGate: false });
    const locked = await newBatch(fg.id, fgBom.id, 1);
    await setLock(shift(todayIso, -1));
    const jeCount = await prisma.journalEntry.count();
    rejected(await act("production", locked.id, "complete", { ...completeBody(locked, { good: 1 }), date: shift(todayIso, -1) }), 409, /Books are locked up to/);
    assert.equal(await prisma.journalEntry.count(), jeCount);
    assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: locked.id } })).status, "PLANNED");
    ok(await act("production", locked.id, "complete", completeBody(locked, { good: 1 })), "today is open");
    assert.ok(await varianceJournal(locked.number), "variance posted on the open day");
    await setLock(null);
    await flags({ postProductionVariance: false });
  });

  // Review fix: a final-QC rework takes its pieces out of stock without a journal (QC_REWORK_OUT) and
  // hands them to a rework batch. Their value was booked into 1300 with their own batch, so the rework
  // batch consumes them; before the fix GL 1300 kept them and got them again with the rework output.
  it("a final-QC rework batch consumes the reworked pieces at the output rate, so GL 1300 follows the valued stock", async () => {
    await setLock(null);
    await flags({ postProductionVariance: true, enforceQcGate: true });
    const rm = await item("PW-RM", { type: "RAW_MATERIAL", purchaseRate: 40 });
    const fg = await item("PW-FG", { type: "FINISHED", standardCost: 100, qcRequired: true });
    const fgBom = await bom(fg.id, [{ itemId: rm.id, qty: 2 }]);
    await stock.postMovement({ itemId: rm.id, warehouseId: wh.rm, date: at(shift(todayIso, -3)), refType: "OPENING", qtyIn: 100 }, prisma);
    /** Valued stock of the two items in every store: RM at 40, FG at 100. */
    const valued = async () => {
      const onHand = async (itemId: number) => {
        const a = await prisma.stockLedger.aggregate({ where: { itemId }, _sum: { qtyIn: true, qtyOut: true } });
        return n(a._sum.qtyIn) - n(a._sum.qtyOut);
      };
      return Math.round(((await onHand(rm.id)) * 40 + (await onHand(fg.id)) * 100) * 100) / 100;
    };
    const gl0 = await stockBalance();
    const valued0 = await valued();

    const src = await newBatch(fg.id, fgBom.id, 4);
    ok(await act("production", src.id, "complete", completeBody(src, { good: 4 })));
    const srcJe = await varianceJournal(src.number);
    assert.ok(srcJe);
    assert.deepEqual((await journalLines(srcJe.id)).net, { "1300": 80, "5150": -80 }, "4 × 100 out of 8 × 40, the held output included");

    const qc = await prisma.qualityCheck.findFirstOrThrow({ where: { productionBatchId: src.id, stage: "FINAL" } });
    const decided = ok(await call(grnFlow.recordQualityResult(qc.id, {
      result: "FAIL", acceptedQty: 3, rejectedQty: 1, rejectDisposition: "REWORK", remarks: "Bore oversize",
    }, users.admin)));
    assert.equal(decided.disposition, "POSTED");
    assert.deepEqual((await prisma.stockLedger.findMany({ where: { refId: src.id, refType: "QC_REWORK_OUT" } })).map((r) => n(r.qtyOut)), [1]);
    const child = await prisma.productionBatch.findFirstOrThrow({ where: { reworkOfBatchId: src.id }, include: { materials: { orderBy: { id: "asc" } } } });
    assert.equal(n(child.qtyPlanned), 1);
    assert.equal(await pv.reworkInputFromStock(prisma, child), 1, "the QC handed one piece from stock to the rework batch");

    ok(await act("production", child.id, "complete", completeBody(child, { good: 1 })));
    const childJe = await varianceJournal(child.number);
    assert.ok(childJe);
    assert.equal(childJe.narration, `Production ${child.number} (rework) variance: output 100.00 vs consumed 180.00`);
    assert.deepEqual((await journalLines(childJe.id)).net, { "5150": 80, "1300": -80 }, "1 × 100 out of 2 × 40 plus the reworked piece at 100");
    const childAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "COMPLETE_ACTUAL", entity: "ProductionBatch", entityId: child.id } });
    assert.deepEqual(JSON.parse(childAudit.details ?? "{}").productionVariance, {
      outputRate: 100, outputValue: 100, consumedValue: 180, variance: -80, reworkInputQty: 1, journal: childJe.number,
    });

    // Over the whole cycle (completion, QC release and rework, rework completion) GL 1300 moved
    // exactly as the valued stock did: 10 RM out (−400), 4 FG net in (+400).
    const glMove = Math.round(((await stockBalance()) - gl0) * 100) / 100;
    const stockMove = Math.round(((await valued()) - valued0) * 100) / 100;
    assert.equal(stockMove, 0);
    assert.equal(glMove, stockMove, "GL 1300 follows the valued stock");

    // A rework batch made through the rework route reworks pieces that never entered stock.
    const legacy = await newBatch(fg.id, fgBom.id, 2);
    await flags({ enforceQcGate: false });
    ok(await act("production", legacy.id, "complete", completeBody(legacy, { good: 1, rejected: 1 })));
    const routeRework = ok(await act("production", legacy.id, "rework", { qtyPlanned: 1, reason: "Re-bore the rejected piece" }));
    const routeChild = await prisma.productionBatch.findUniqueOrThrow({ where: { id: routeRework.id } });
    assert.equal(await pv.reworkInputFromStock(prisma, routeChild), 0);
    assert.equal(await pv.reworkInputFromStock(prisma, { ...routeChild, reworkOfBatchId: null }), 0, "not a rework batch");
    await flags({ postProductionVariance: false, enforceQcGate: false });
  });

  it("reverses a batch's variance journal exactly for a cancel (reverseProductionVarianceTx)", async () => {
    await setLock(null);
    await flags({ postProductionVariance: true, enforceQcGate: false });
    const rm = await item("PR-RM", { type: "RAW_MATERIAL", purchaseRate: 40 });
    const fg = await item("PR-FG", { type: "FINISHED", standardCost: 100 });
    const fgBom = await bom(fg.id, [{ itemId: rm.id, qty: 2 }]);
    await stock.postMovement({ itemId: rm.id, warehouseId: wh.rm, date: at(shift(todayIso, -3)), refType: "OPENING", qtyIn: 50 }, prisma);

    const b = await newBatch(fg.id, fgBom.id, 2);
    ok(await act("production", b.id, "complete", completeBody(b, { good: 2 })));
    const original = await varianceJournal(b.number);
    assert.ok(original);
    assert.deepEqual((await journalLines(original.id)).net, { "1300": 40, "5150": -40 });
    const jeCount = await prisma.journalEntry.count();
    const reason = "Booked against the wrong drawing";
    const rev = await prisma.$transaction((tx) => pv.reverseProductionVarianceTx(tx, { number: b.number }, businessDay(), reason));
    assert.ok(rev);
    const { je, net } = await journalLines(rev.id);
    assert.deepEqual(net, { "1300": -40, "5150": 40 }, "the mirror of the variance journal");
    assert.equal(je.narration, `Production ${b.number} variance reversed (batch cancelled)`);
    assert.equal(je.reversalOfId, original.id);
    assert.equal(je.reverseReason, `Production ${b.number} cancelled: ${reason}`);
    assert.equal(je.date.toISOString(), businessDay().toISOString(), "dated on the cancel's reversal day");
    assert.equal(n(je.totalDebit), 40);
    assert.equal(n(je.totalCredit), 40);
    assert.deepEqual(await pv.reverseProductionVarianceTx(prisma, { number: b.number }, businessDay()), rev, "a retry returns the same reversal");
    assert.equal(await prisma.journalEntry.count(), jeCount + 1, "and posts nothing twice");

    // A rework batch's journal is found by its rework narration.
    const rwNarration = "Production PB-RW-FC (rework) variance: output 100.00 vs consumed 80.00";
    const rwJe = await journal.postJournal(businessDay(), rwNarration, [{ accountCode: "1300", debit: 20 }, { accountCode: "5150", credit: 20 }], prisma);
    const rwRev = await pv.reverseProductionVarianceTx(prisma, { number: "PB-RW-FC" }, businessDay());
    assert.ok(rwRev);
    assert.equal((await prisma.journalEntry.findUniqueOrThrow({ where: { id: rwRev.id } })).reversalOfId, rwJe.id);
    assert.equal(await pv.reverseProductionVarianceTx(prisma, { number: "PB-RW" }, businessDay()), null, "batch numbers are matched whole");

    // No variance journal (flag off at completion): nothing to reverse.
    await flags({ postProductionVariance: false });
    const quiet = await newBatch(fg.id, fgBom.id, 1);
    ok(await act("production", quiet.id, "complete", completeBody(quiet, { good: 1 })));
    assert.equal(await pv.reverseProductionVarianceTx(prisma, { number: quiet.number }, businessDay()), null);

    // The books lock applies on the reversal day.
    await flags({ postProductionVariance: true });
    const locked = await newBatch(fg.id, fgBom.id, 1);
    ok(await act("production", locked.id, "complete", completeBody(locked, { good: 1 })));
    await setLock(todayIso);
    await assert.rejects(pv.reverseProductionVarianceTx(prisma, { number: locked.number }, businessDay()), rejectsWith(409, /Books are locked up to/));
    await setLock(null);
    await flags({ postProductionVariance: false });
  });
});
