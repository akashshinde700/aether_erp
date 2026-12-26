import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Round 3 · B9b invoiceFromDispatch: invoices raised from a dispatch challan (caps, claims at issue,
// the stale-draft race, sales-order completion), createInvoiceTx parity, delivery-challan billing in
// one transaction with costJournalId, sales returns of goods billed from delivery challans, the
// payment / invoice prefills and the dispatched-not-billed report.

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
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (pattern) assert.match(String(result.body.error), pattern);
}

const admin: SessionUser = { id: 1, email: "b9b-admin@test", name: "B9b Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "b9b-staff@test", name: "B9b Staff", role: "STAFF" };
const pe: SessionUser = { id: 3, email: "b9b-pe@test", name: "B9b Engineer", role: "PROJECT_ENGINEER" };

let db: TestDb;
before(async () => {
  db = await setupPrismaTestDb();
  const { prisma } = db;
  for (const [code, name, type] of [
    ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
    ["2100", "Creditors", "LIABILITY"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
    ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"], ["5050", "COGS", "EXPENSE"], ["5100", "Purchases", "EXPENSE"],
    ["5790", "Round Off", "EXPENSE"],
  ] as const) await prisma.account.create({ data: { code, name, type } });
  await prisma.company.create({ data: { name: "Billing Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
  await prisma.user.create({ data: { id: 1, email: admin.email, name: admin.name, role: "ADMIN", passwordHash: "x" } });
  await prisma.user.create({ data: { id: 2, email: staff.email, name: staff.name, role: "STAFF", passwordHash: "x" } });
  await prisma.user.create({ data: { id: 3, email: pe.email, name: pe.name, role: "PROJECT_ENGINEER", passwordHash: "x" } });
  await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
  await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
});
after(async () => {
  await db?.cleanup();
});

it("invoice from dispatch: caps, claims, stale-draft race, SO completion, report, prefills, ext", async () => {
  const { prisma } = db;
  const { createDoc } = await import("../src/server/api/documents");
  const { runAction } = await import("../src/server/api/actions");
  const { postMovement, currentBalance } = await import("../src/lib/stock");
  const { todayISO } = await import("../src/lib/format");
  const billing = await import("../src/server/api/dispatchBilling");
  const { dispatchBillingExt } = await import("../src/server/api/ext/dispatchBilling");
  const { invoiceReceiptPrefill } = await import("../src/app/(dashboard)/payments/new/receiptPrefill");

  const today = todayISO();
  const fg = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-FG" } });
  const cust = await prisma.party.create({ data: { code: "B9B-C1", name: "Godavari Pump Traders", type: "CUSTOMER", stateCode: 27 } });
  const other = await prisma.party.create({ data: { code: "B9B-C2", name: "Sahyadri Valve House", type: "CUSTOMER", stateCode: 27 } });
  const pump = await prisma.item.create({ data: { code: "B9B-PUMP", name: "Monoblock pump", type: "FINISHED", gstRate: 18, saleRate: 100, purchaseRate: 40 } });
  const seal = await prisma.item.create({ data: { code: "B9B-SEAL", name: "Seal kit", type: "FINISHED", gstRate: 18, saleRate: 20, purchaseRate: 8 } });
  const freight = await prisma.item.create({ data: { code: "B9B-FRT", name: "Freight", type: "SERVICE", gstRate: 18, saleRate: 50 } });
  await postMovement({ itemId: pump.id, warehouseId: fg.id, date: new Date("2026-12-01T00:00:00.000Z"), refType: "OPENING", qtyIn: 200 }, prisma);
  await postMovement({ itemId: seal.id, warehouseId: fg.id, date: new Date("2026-12-01T00:00:00.000Z"), refType: "OPENING", qtyIn: 50 }, prisma);
  const dispatchNow = async (body: Record<string, unknown>) => {
    const created = ok(await call(createDoc("dispatch", { partyId: cust.id, date: today, ...body }, admin)));
    ok(await call(runAction("dispatch", created.id, "dispatch", undefined, {}, admin)));
    return prisma.dispatchChallan.findUniqueOrThrow({ where: { id: created.id }, include: { lines: true } });
  };
  const invoice = (body: Record<string, unknown>, user: SessionUser = staff) => call(createDoc("invoices", { partyId: cust.id, date: today, ...body }, user));
  const issue = (id: number, user: SessionUser = staff) => call(runAction("invoices", id, "issue", undefined, {}, user));

  // ── A. a challan without a sales order ──
  const dcN = await dispatchNow({ lines: [{ itemId: pump.id, qty: 5 }] });
  const dlN = dcN.lines[0];
  const draftDc = ok(await call(createDoc("dispatch", { partyId: cust.id, date: today, lines: [{ itemId: pump.id, qty: 2 }] }, admin)));
  const draftLine = await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: draftDc.id } });

  // caps and refusals
  rejected(await invoice({ dispatchId: draftDc.id, lines: [{ itemId: pump.id, qty: 1, rate: 100 }] }), 409, /DRAFT — only a dispatched or delivered challan/);
  rejected(await invoice({ partyId: other.id, dispatchId: dcN.id, lines: [{ itemId: pump.id, qty: 1, rate: 100 }] }), 422, /sent to another customer/);
  rejected(await invoice({ dispatchId: dcN.id, lines: [{ itemId: pump.id, qty: 1, rate: 100, dispatchLineId: draftLine.id }] }), 422, /is not on/);
  rejected(await invoice({ dispatchId: dcN.id, lines: [{ itemId: seal.id, qty: 1, rate: 20 }] }), 422, /B9B-SEAL is not on dispatch challan/);
  rejected(await invoice({ dispatchId: dcN.id, lines: [{ itemId: seal.id, qty: 1, rate: 20, dispatchLineId: dlN.id }] }), 422, /does not match dispatch line/);
  rejected(await invoice({ dispatchId: dcN.id, lines: [{ itemId: pump.id, qty: 6, rate: 100 }] }), 422, /exceeds dispatch challan .*shipped 5, already invoiced 0, requested 6/);
  rejected(await invoice({ lines: [{ itemId: pump.id, qty: 1, rate: 100, dispatchLineId: dlN.id }] }), 422, /need the dispatch challan/);
  rejected(await invoice({ dispatchId: "abc", lines: [{ itemId: pump.id, qty: 1, rate: 100 }] }), 422, /Invalid dispatch challan/);
  rejected(await invoice({ dispatchId: dcN.id, lines: [{ itemId: freight.id, qty: 1, rate: 50 }] }), 422, /Bill at least one dispatched line/);
  const soX = await prisma.salesOrder.create({
    data: { number: "SO-B9B-X", date: new Date(`${today}T00:00:00.000Z`), partyId: cust.id, status: "CONFIRMED", lines: { create: [{ itemId: pump.id, description: "Pump", qty: 5, rate: 100 }] } },
  });
  rejected(await invoice({ dispatchId: dcN.id, salesOrderId: soX.id, lines: [{ itemId: pump.id, qty: 1, rate: 100 }] }), 422, /not against a sales order/);
  assert.equal(await prisma.salesInvoice.count(), 0, "every refusal wrote nothing");

  // the invoice: the dispatch line is inferred; a service line rides along without one
  const a1 = ok(await invoice({ dispatchId: dcN.id, lines: [{ itemId: pump.id, qty: 3, rate: 100 }, { itemId: freight.id, qty: 1, rate: 50 }] }));
  const inv1 = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: a1.id }, include: { lines: { orderBy: { id: "asc" } } } });
  assert.equal(inv1.dispatchId, dcN.id);
  assert.equal(inv1.salesOrderId, null);
  assert.deepEqual(inv1.lines.map((l) => l.dispatchLineId), [dlN.id, null]);
  assert.deepEqual([Number(inv1.subtotal), Number(inv1.cgst), Number(inv1.sgst), Number(inv1.total)], [350, 31.5, 31.5, 413]);
  const createAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "SalesInvoice", entityId: inv1.id, action: "CREATE" } });
  assert.match(String(createAudit.details), /"dispatchId":\d+/);

  // a stale draft for the same goods is allowed at create (drafts never claim) …
  const a2 = ok(await invoice({ dispatchId: dcN.id, lines: [{ itemId: pump.id, qty: 3, rate: 100, dispatchLineId: dlN.id }] }));
  assert.equal(Number((await prisma.dispatchLine.findUniqueOrThrow({ where: { id: dlN.id } })).invoicedQty), 0, "drafts claim nothing");
  // … the first issue claims the line and links the challan to its first invoice …
  ok(await issue(inv1.id));
  assert.equal(Number((await prisma.dispatchLine.findUniqueOrThrow({ where: { id: dlN.id } })).invoicedQty), 3);
  assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dcN.id } })).invoiceId, inv1.id);
  const issueAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "SalesInvoice", entityId: inv1.id, action: "ISSUE" } });
  assert.match(String(issueAudit.details), /"invoicedLines":\[\{"dispatchLineId":\d+,"qty":3\}\]/);
  assert.ok(await prisma.journalEntry.findFirst({ where: { narration: { contains: `Sales invoice ${inv1.number}` } } }));
  // … and the stale draft loses the race: 409, still a draft, nothing claimed or posted.
  const journalsBefore = await prisma.journalEntry.count();
  const inv2 = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: a2.id } });
  rejected(await issue(inv2.id), 409, /already invoiced 3 of 5 shipped.*cannot bill 3 more/);
  assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv2.id } })).status, "DRAFT");
  assert.equal(Number((await prisma.dispatchLine.findUniqueOrThrow({ where: { id: dlN.id } })).invoicedQty), 3);
  assert.equal(await prisma.journalEntry.count(), journalsBefore);
  // the guarded claim itself: a concurrent claim that lands first refuses this one
  const a3 = ok(await invoice({ dispatchId: dcN.id, lines: [{ itemId: pump.id, qty: 2, rate: 100 }] }));
  await prisma.dispatchLine.update({ where: { id: dlN.id }, data: { invoicedQty: 4 } });
  rejected(await issue(a3.id), 409, /already invoiced 4 of 5/);
  await prisma.dispatchLine.update({ where: { id: dlN.id }, data: { invoicedQty: 3 } });
  ok(await issue(a3.id));
  assert.equal(Number((await prisma.dispatchLine.findUniqueOrThrow({ where: { id: dlN.id } })).invoicedQty), 5);
  assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dcN.id } })).invoiceId, inv1.id, "the link stays on the first invoice");
  rejected(await invoice({ dispatchId: dcN.id, lines: [{ itemId: pump.id, qty: 1, rate: 100 }] }), 422, /shipped 5, already invoiced 5/);

  // billing position: fully claimed, the stale draft is still listed
  const posN = await billing.dispatchBillingPreview(dcN.id);
  assert.deepEqual(
    [posN?.lines[0].shipped, posN?.lines[0].invoiced, posN?.lines[0].onDrafts, posN?.lines[0].unbilled, posN?.blocked],
    [5, 5, 3, 0, null],
  );
  assert.deepEqual(posN?.invoices.map((i) => i.id), [inv1.id, a3.id]);
  assert.deepEqual(posN?.drafts.map((d) => d.id), [inv2.id]);
  rejected(await call(billing.createInvoiceFromDispatch(dcN.id, {}, staff)), 409, /draft invoice .* already bills it/);
  // the challan is invoiced: B9a's cancel guard holds
  rejected(await call(runAction("dispatch", dcN.id, "cancel", undefined, {}, admin)), 409, /invoiced/);
  // a second shipment against an invoice raised from the challan is refused at the API
  const dupDispatch = await call(dispatchBillingExt.post!(new NextRequest("http://localhost/api/dispatch", { method: "POST" }), ["dispatch"], { partyId: cust.id, invoiceId: a3.id, lines: [{ itemId: pump.id, qty: 2 }] }, staff));
  rejected(dupDispatch, 409, /raised from dispatch challan .* already shipped/);
  // a sales return of goods billed from the challan finds its dispatch line through the invoice line
  const ret = ok(await call(createDoc("sales-returns", { invoiceId: inv1.id, date: today, lines: [{ invoiceLineId: inv1.lines[0].id, qty: 1 }] }, admin)));
  const retLine = await prisma.salesReturnLine.findFirstOrThrow({ where: { salesReturnId: ret.id } });
  assert.equal(retLine.sourceDispatchLineId, dlN.id);
  const pumpBefore = await currentBalance(pump.id, fg.id, prisma);
  ok(await call(runAction("sales-returns", ret.id, "process", undefined, {}, admin)));
  assert.equal(await currentBalance(pump.id, fg.id, prisma), pumpBefore + 1);
  const restock = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { contains: "restock (COGS reversal)" } } });
  assert.equal(Number(restock.totalDebit), 40, "at the dispatch unit cost");

  // ── B. a sales order shipped in two challans, each billed with one click → COMPLETED on issue ──
  const so = await prisma.salesOrder.create({
    data: { number: "SO-B9B-1", date: new Date(`${today}T00:00:00.000Z`), partyId: cust.id, status: "CONFIRMED", lines: { create: [{ itemId: pump.id, description: "Pump", qty: 10, rate: 120, gstRate: 12 }] } },
    include: { lines: true },
  });
  const dcS1 = await dispatchNow({ salesOrderId: so.id, lines: [{ itemId: pump.id, qty: 6 }] });
  const draftS1 = await billing.dispatchInvoiceDraft(dcS1.id);
  assert.deepEqual(draftS1?.lines.map((l) => [l.dispatchLineId, l.qty, l.rate, l.gstRate]), [[dcS1.lines[0].id, 6, 120, 12]]);
  assert.equal(draftS1?.preview.lines[0].rateFrom, "SALES_ORDER");
  rejected(await call(billing.createInvoiceFromDispatch(dcS1.id, {}, pe)), 403);
  rejected(await call(billing.createInvoiceFromDispatch(dcS1.id, { date: 5 }, staff)), 422);
  const s1 = ok(await call(billing.createInvoiceFromDispatch(dcS1.id, { notes: "First lot" }, staff)));
  const invS1 = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: s1.invoiceId }, include: { lines: true } });
  assert.deepEqual([invS1.status, invS1.salesOrderId, invS1.dispatchId, invS1.notes], ["DRAFT", so.id, dcS1.id, "First lot"]);
  assert.deepEqual(invS1.lines.map((l) => [Number(l.qty), Number(l.rate), Number(l.gstRate), l.dispatchLineId]), [[6, 120, 12, dcS1.lines[0].id]]);
  assert.deepEqual([Number(invS1.subtotal), Number(invS1.cgst), Number(invS1.total)], [720, 43.2, 806.4]);
  ok(await issue(invS1.id));
  assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "CONFIRMED", "4 still to ship");
  const dcS2 = await dispatchNow({ salesOrderId: so.id, lines: [{ itemId: pump.id, qty: 4 }] });
  assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "DISPATCHED", "shipped in full, billed 6 of 10");
  const s2 = ok(await call(billing.createInvoiceFromDispatch(dcS2.id, {}, staff)));
  ok(await issue(s2.invoiceId));
  assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "COMPLETED", "the issue re-runs the completion rule");
  rejected(await call(billing.createInvoiceFromDispatch(dcS2.id, {}, staff)), 409, /already invoiced/);
  // the order's own rules still apply on this path
  rejected(await invoice({ dispatchId: dcS2.id, salesOrderId: soX.id, lines: [{ itemId: pump.id, qty: 1, rate: 120 }] }), 422, /another sales order/);

  // ── C. the order's own invoice (not tied to a delivery) covers shipped goods FIFO ──
  const so2 = await prisma.salesOrder.create({
    data: { number: "SO-B9B-2", date: new Date(`${today}T00:00:00.000Z`), partyId: cust.id, status: "CONFIRMED", lines: { create: [{ itemId: seal.id, description: "Seal kit", qty: 10, rate: 25, gstRate: 18 }] } },
  });
  const soInvoice = ok(await invoice({ salesOrderId: so2.id, lines: [{ itemId: seal.id, qty: 4, rate: 25 }] }));
  ok(await issue(soInvoice.id));
  const dcF = await dispatchNow({ salesOrderId: so2.id, lines: [{ itemId: seal.id, qty: 6 }] });
  const posF = await billing.dispatchBillingPreview(dcF.id);
  assert.deepEqual([posF?.lines[0].billedOnOrder, posF?.lines[0].unbilled, posF?.lines[0].unbilledValue], [4, 2, 50]);
  const f2 = ok(await call(billing.createInvoiceFromDispatch(dcF.id, {}, staff)));
  assert.equal(Number((await prisma.salesInvoiceLine.findFirstOrThrow({ where: { invoiceId: f2.invoiceId } })).qty), 2);

  // ── invoice-first challans are billed by their invoice ──
  const plain = ok(await invoice({ lines: [{ itemId: pump.id, qty: 2, rate: 100 }] }));
  ok(await issue(plain.id));
  const dcX = await dispatchNow({ invoiceId: plain.id, lines: [{ itemId: pump.id, qty: 2 }] });
  rejected(await invoice({ dispatchId: dcX.id, lines: [{ itemId: pump.id, qty: 2, rate: 100 }] }), 409, /shipped against invoice .* billed there/);
  assert.match(String((await billing.dispatchBillingPreview(dcX.id))?.blocked), /shipped against invoice/);
  assert.equal(await dispatchBillingExt.post!(new NextRequest("http://localhost/api/dispatch", { method: "POST" }), ["dispatch"], { invoiceId: plain.id }, staff), null, "an ordinary invoice passes through");
  assert.equal(await dispatchBillingExt.post!(new NextRequest("http://localhost/api/dispatch", { method: "POST" }), ["dispatch"], { partyId: cust.id }, staff), null, "so does a dispatch without an invoice");

  // ── the dispatched-not-billed report ──
  const report = await billing.dispatchUnbilledReport(prisma);
  const byChallan = (id: number) => report.rows.filter((r) => r.dispatchId === id);
  assert.deepEqual(byChallan(dcN.id).map((r) => [r.unbilled, r.onDrafts, r.draftNumbers]), [[0, 3, inv2.number]], "a stale draft keeps it listed");
  assert.deepEqual(byChallan(dcF.id).map((r) => [r.billedOnOrder, r.onDrafts, r.unbilled]), [[4, 2, 0]]);
  assert.equal(byChallan(dcS1.id).length + byChallan(dcS2.id).length + byChallan(dcX.id).length, 0, "billed challans are not listed");
  ok(await issue(f2.invoiceId));
  const afterF = await billing.dispatchUnbilledReport(prisma);
  assert.equal(afterF.rows.filter((r) => r.dispatchId === dcF.id).length, 0);
  const open = await dispatchNow({ partyId: other.id, lines: [{ itemId: seal.id, qty: 3 }] });
  const mine = await billing.dispatchUnbilledReport(prisma, { partyId: other.id });
  assert.deepEqual(mine.rows.map((r) => [r.dispatchId, r.unbilled, r.rate, r.unbilledValue, r.rateFrom]), [[open.id, 3, 20, 60, "ITEM"]]);
  assert.deepEqual([mine.totals.challans, mine.totals.lines, mine.totals.unbilledQty, mine.totals.unbilledValue], [1, 1, 3, 60]);
  assert.equal((await billing.dispatchUnbilledReport(prisma, { partyId: other.id, from: "2001-01-01", to: "2001-12-31" })).rows.length, 0);

  // ── ext: permissions and handlers ──
  assert.deepEqual(dispatchBillingExt.permission?.("POST", ["dispatch", "7", "create-invoice"]), { kind: "module", module: "invoices", action: "write" });
  assert.deepEqual(dispatchBillingExt.permission?.("GET", ["dispatch", "7", "billing"]), { kind: "module", module: "invoices", action: "read" });
  assert.deepEqual(dispatchBillingExt.permission?.("GET", ["reports", "dispatch-unbilled"]), { kind: "module", module: "reports", action: "read" });
  assert.equal(dispatchBillingExt.permission?.("POST", ["dispatch"]), undefined, "dispatch create keeps the central rule");
  assert.equal(dispatchBillingExt.permission?.("GET", ["reports", "general-ledger"]), undefined);
  const viaApi = ok(await call(dispatchBillingExt.get!(new NextRequest(`http://localhost/api/reports/dispatch-unbilled?partyId=${other.id}`), ["reports", "dispatch-unbilled"], staff)));
  assert.equal(viaApi.rows.length, 1);
  rejected(await call(dispatchBillingExt.get!(new NextRequest("http://localhost/api/reports/dispatch-unbilled?from=12-2026"), ["reports", "dispatch-unbilled"], staff)), 422, /YYYY-MM-DD/);
  const billingView = ok(await call(dispatchBillingExt.get!(new NextRequest(`http://localhost/api/dispatch/${open.id}/billing`), ["dispatch", String(open.id), "billing"], staff)));
  assert.equal(billingView.lines[0].qty, 3);
  rejected(await call(dispatchBillingExt.get!(new NextRequest("http://localhost/api/dispatch/999999/billing"), ["dispatch", "999999", "billing"], staff)), 404);
  rejected(await call(dispatchBillingExt.post!(new NextRequest(`http://localhost/api/dispatch/${draftDc.id}/create-invoice`, { method: "POST" }), ["dispatch", String(draftDc.id), "create-invoice"], {}, staff)), 409, /DRAFT/);
  const viaPost = ok(await call(dispatchBillingExt.post!(new NextRequest(`http://localhost/api/dispatch/${open.id}/create-invoice`, { method: "POST" }), ["dispatch", String(open.id), "create-invoice"], {}, staff)));
  assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: viaPost.invoiceId } })).partyId, other.id);

  // ── prefills: invoice from dispatch, payment against an invoice ──
  assert.equal(await billing.dispatchInvoiceDraft(999999), null);
  assert.match(String((await billing.dispatchInvoiceDraft(draftDc.id))?.notice), /only a dispatched or delivered/);
  const receiptDraft = await invoiceReceiptPrefill(prisma, inv2.id);
  assert.equal(receiptDraft.ok, false);
  assert.match(receiptDraft.ok ? "" : receiptDraft.reason, /still a draft/);
  const receiptOpen = await invoiceReceiptPrefill(prisma, invS1.id);
  assert.ok(receiptOpen.ok);
  assert.deepEqual(receiptOpen.ok ? [receiptOpen.invoice.partyId, receiptOpen.invoice.outstanding] : [], [cust.id, 806.4]);
  ok(await call(createDoc("payments", { date: today, direction: "RECEIPT", partyId: cust.id, mode: "BANK", amount: 806.4, allocations: [{ invoiceId: invS1.id, amount: 806.4 }] }, admin)));
  const receiptPaid = await invoiceReceiptPrefill(prisma, invS1.id);
  assert.match(receiptPaid.ok ? "" : receiptPaid.reason, /nothing outstanding \(paid\)/);
  const missing = await invoiceReceiptPrefill(prisma, 999999);
  assert.match(missing.ok ? "" : missing.reason, /not found/);

  for (const journal of await prisma.journalEntry.findMany()) {
    assert.equal(Number(journal.totalDebit), Number(journal.totalCredit), journal.narration ?? "journal");
  }
});

it("createInvoiceTx matches createDoc; delivery-challan billing is one transaction with costJournalId; billed-DC returns", async () => {
  const { prisma } = db;
  const { createDoc } = await import("../src/server/api/documents");
  const { runAction } = await import("../src/server/api/actions");
  const { postMovement, currentBalance } = await import("../src/lib/stock");
  const { todayISO, businessDay } = await import("../src/lib/format");
  const { createInvoiceTx } = await import("../src/server/api/dispatchBilling");
  const dlc = await import("../src/server/api/deliveryChallans");

  const today = todayISO();
  const fg = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-FG" } });
  const cust = await prisma.party.create({ data: { code: "B9B-D1", name: "Krishna Agro Implements", type: "CUSTOMER", stateCode: 29, creditDays: 30 } });
  const valve = await prisma.item.create({ data: { code: "B9B-VALVE", name: "Gate valve", type: "FINISHED", gstRate: 18, saleRate: 100, purchaseRate: 40 } });
  await postMovement({ itemId: valve.id, warehouseId: fg.id, date: new Date("2026-12-01T00:00:00.000Z"), refType: "OPENING", qtyIn: 100 }, prisma);

  // ── createInvoiceTx parity with createDoc("invoices") ──
  const body = { partyId: cust.id, date: today, discount: 10, roundOff: 0.4, notes: "Parity", lines: [{ itemId: valve.id, description: "Gate valve", qty: 3, rate: 100 }, { itemId: valve.id, qty: 0, rate: 5 }] };
  const viaDoc = ok(await call(createDoc("invoices", body, staff)));
  const viaTx = await prisma.$transaction((tx) => createInvoiceTx(tx, body, staff));
  const [a, b] = await Promise.all([viaDoc.id, viaTx.id].map((id) => prisma.salesInvoice.findUniqueOrThrow({ where: { id }, include: { lines: true } })));
  const pick = (inv: typeof a) => ({
    status: inv.status, partyId: inv.partyId, date: inv.date.toISOString(), dueDate: inv.dueDate?.toISOString(),
    subtotal: Number(inv.subtotal), discount: Number(inv.discount), cgst: Number(inv.cgst), sgst: Number(inv.sgst), igst: Number(inv.igst),
    roundOff: Number(inv.roundOff), total: Number(inv.total), notes: inv.notes, dispatchId: inv.dispatchId,
    lines: inv.lines.map((l) => [l.itemId, l.description, Number(l.qty), Number(l.rate), Number(l.gstRate), Number(l.amount), l.dispatchLineId]),
  });
  assert.deepEqual(pick(b), pick(a));
  assert.equal(pick(a).igst, 52.2, "inter-state customer: IGST on 290");
  assert.equal(pick(a).dueDate, new Date(new Date(`${today}T00:00:00.000Z`).getTime() + 30 * 86_400_000).toISOString(), "due from credit days");
  assert.notEqual(viaTx.number, a.number);
  rejected(await call(createDoc("invoices", { ...body, partyId: undefined }, staff)), 400, /Select a customer/);
  await assert.rejects(prisma.$transaction((tx) => createInvoiceTx(tx, { ...body, partyId: undefined }, staff)), (e: Error & { status?: number }) => e.status === 400 && /Select a customer/.test(e.message));
  rejected(await call(createDoc("invoices", { ...body, roundOff: 11 }, staff)), 422, /Round-off/);
  rejected(await call(createDoc("invoices", { ...body, lines: [] }, staff)), 400, /at least one valid line/);

  // ── delivery-challan billing: one transaction ──
  const supply = { partyId: cust.id, date: today, challanType: "NON_RETURNABLE", purpose: "SUPPLY", warehouseId: fg.id, issueNow: true };
  const dc1 = ok(await call(dlc.createDeliveryChallan({ ...supply, lines: [{ itemId: valve.id, qty: 5, rate: 100, gstRate: 18 }] }, staff)));
  const dc1Row = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc1.id } });
  assert.equal(dc1Row.status, "ISSUED");
  const issueJournal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: dc1Row.costJournalId ?? 0 } });
  assert.equal(Number(issueJournal.totalDebit), 200, "5 × 40 at issue, linked as costJournalId");
  const dcIssueAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "DeliveryChallan", entityId: dc1.id, action: "ISSUE" } });
  assert.match(String(dcIssueAudit.details), new RegExp(`"unitCosts":\\{"${valve.id}":40\\}`));

  // the invoice create fails inside the billing transaction → nothing is written (status claim,
  // invoice and link roll back together)
  const key = `INV-${today.slice(2, 4)}`;
  const seq = await prisma.numberSequence.findUniqueOrThrow({ where: { key } });
  const invoicesBefore = await prisma.salesInvoice.count();
  await prisma.party.update({ where: { id: cust.id }, data: { type: "SUPPLIER" } });
  const failed = await call(dlc.deliveryChallanAction(dc1.id, "invoice", {}, staff));
  await prisma.party.update({ where: { id: cust.id }, data: { type: "CUSTOMER" } });
  assert.ok(failed.status >= 400, JSON.stringify(failed.body));
  const unchanged = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc1.id } });
  assert.deepEqual([unchanged.status, unchanged.invoiceId], ["ISSUED", null]);
  assert.equal(await prisma.salesInvoice.count(), invoicesBefore);
  assert.equal((await prisma.numberSequence.findUniqueOrThrow({ where: { key } })).current, seq.current);
  // a number already taken (here by hand) is skipped: the bill takes the next free one
  const taken = `INV-${today.slice(2, 4)}-${String(seq.current + 1).padStart(5, "0")}`;
  await prisma.salesInvoice.create({
    data: { number: taken, date: new Date(`${today}T00:00:00.000Z`), partyId: cust.id, status: "CANCELLED", subtotal: 0, total: 0 },
  });
  const billed1 = ok(await call(dlc.deliveryChallanAction(dc1.id, "invoice", {}, staff)));
  const after1 = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc1.id } });
  assert.deepEqual([after1.status, after1.invoiceId, after1.costJournalId], ["INVOICED", billed1.invoiceId, issueJournal.id]);
  const invD1 = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: billed1.invoiceId }, include: { lines: true } });
  assert.deepEqual([invD1.status, Number(invD1.subtotal), invD1.lines.length], ["DRAFT", 500, 1]);
  assert.equal(invD1.number, `INV-${today.slice(2, 4)}-${String(seq.current + 2).padStart(5, "0")}`);
  assert.match(String(invD1.notes), /do not dispatch them again/);
  rejected(await call(dlc.deliveryChallanAction(dc1.id, "invoice", {}, staff)), 409, /already linked/);

  // approval: the kept part is billed, its cost journal linked, unit costs on the INVOICE audit row
  const approval = { ...supply, challanType: "RETURNABLE", purpose: "APPROVAL", expectedReturnDate: new Date(businessDay().getTime() + 10 * 86_400_000).toISOString().slice(0, 10) };
  const dc2 = ok(await call(dlc.createDeliveryChallan({ ...approval, lines: [{ itemId: valve.id, qty: 4, rate: 100, gstRate: 18 }] }, staff)));
  assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc2.id } })).costJournalId, null, "goods on approval stay on the books");
  const dc2Line = await prisma.deliveryChallanLine.findFirstOrThrow({ where: { challanId: dc2.id } });
  ok(await call(dlc.deliveryChallanAction(dc2.id, "return", { lines: [{ lineId: dc2Line.id, qty: 1 }] }, staff)));
  const billed2 = ok(await call(dlc.deliveryChallanAction(dc2.id, "invoice", {}, staff)));
  const after2 = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc2.id } });
  const billedJournal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: after2.costJournalId ?? 0 } });
  assert.match(String(billedJournal.narration), /billed — cost of goods kept/);
  assert.equal(Number(billedJournal.totalDebit), 120, "3 kept × 40");
  const dcInvoiceAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "DeliveryChallan", entityId: dc2.id, action: "INVOICE" } });
  assert.match(String(dcInvoiceAudit.details), new RegExp(`"invoiceId":${billed2.invoiceId}.*"unitCosts":\\{"${valve.id}":40\\}`));

  // cancel reverses the linked journal (even when its narration no longer matches) …
  const dc3 = ok(await call(dlc.createDeliveryChallan({ ...supply, lines: [{ itemId: valve.id, qty: 2, rate: 100 }] }, staff)));
  const dc3Row = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc3.id } });
  await prisma.journalEntry.update({ where: { id: dc3Row.costJournalId ?? 0 }, data: { narration: "Edited narration" } });
  ok(await call(dlc.deliveryChallanAction(dc3.id, "cancel", { reason: "Wrong customer" }, staff)));
  const reversal3 = await prisma.journalEntry.findFirstOrThrow({ where: { narration: dlc.DC_NARRATION.cancel(dc3Row.number) } });
  assert.equal(Number(reversal3.totalDebit), 80);
  // … and a challan issued before the link falls back to the narration
  const dc4 = ok(await call(dlc.createDeliveryChallan({ ...supply, lines: [{ itemId: valve.id, qty: 1, rate: 100 }] }, staff)));
  const dc4Row = await prisma.deliveryChallan.update({ where: { id: dc4.id }, data: { costJournalId: null } });
  ok(await call(dlc.deliveryChallanAction(dc4.id, "cancel", { reason: "Duplicate" }, staff)));
  assert.equal(Number((await prisma.journalEntry.findFirstOrThrow({ where: { narration: dlc.DC_NARRATION.cancel(dc4Row.number) } })).totalDebit), 40);

  // ── sales return of goods billed from a supply challan: back to the challan's store at its unit cost ──
  ok(await call(runAction("invoices", invD1.id, "issue", undefined, {}, staff)));
  const stockBefore = await currentBalance(valve.id, fg.id, prisma);
  const sr = ok(await call(createDoc("sales-returns", { invoiceId: invD1.id, date: today, lines: [{ invoiceLineId: invD1.lines[0].id, qty: 2 }] }, staff)));
  const srLines = await prisma.salesReturnLine.findMany({ where: { salesReturnId: sr.id } });
  assert.deepEqual(srLines.map((l) => [l.sourceDispatchLineId, l.warehouseId, Number(l.qty), Number(l.rate)]), [[null, fg.id, 2, 100]]);
  ok(await call(runAction("sales-returns", sr.id, "process", undefined, {}, staff)));
  assert.equal(await currentBalance(valve.id, fg.id, prisma), stockBefore + 2);
  const srRow = await prisma.salesReturn.findUniqueOrThrow({ where: { id: sr.id } });
  const srRestock = await prisma.journalEntry.findFirstOrThrow({ where: { narration: `Sales return ${srRow.number} restock (COGS reversal)` }, include: { lines: { include: { account: true } } } });
  assert.equal(Number(srRestock.totalDebit), 80, "2 × the challan's 40");
  assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: invD1.id } })).status, "PARTIALLY_RETURNED");
  // a second return draws on what is left; more than delivered is refused
  rejected(await call(createDoc("sales-returns", { invoiceId: invD1.id, date: today, lines: [{ invoiceLineId: invD1.lines[0].id, qty: 4 }] }, staff)), 422);
  const sr2 = ok(await call(createDoc("sales-returns", { invoiceId: invD1.id, date: today, lines: [{ invoiceLineId: invD1.lines[0].id, qty: 3 }] }, staff)));
  ok(await call(runAction("sales-returns", sr2.id, "process", undefined, {}, staff)));
  assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: invD1.id } })).status, "RETURNED");
  // an invoice with neither a dispatch nor a billed challan still refuses (round-2 rule)
  ok(await call(runAction("invoices", viaDoc.id, "issue", undefined, {}, staff)));
  rejected(await call(createDoc("sales-returns", { invoiceId: viaDoc.id, date: today, lines: [{ invoiceLineId: a.lines[0].id, qty: 1 }] }, staff)), 409, /no dispatched source line/);

  // approval goods: restocked at the unit cost kept when they were billed
  const invD2 = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: billed2.invoiceId }, include: { lines: true } });
  ok(await call(runAction("invoices", invD2.id, "issue", undefined, {}, staff)));
  await prisma.item.update({ where: { id: valve.id }, data: { purchaseRate: 55 } });
  const sr3 = ok(await call(createDoc("sales-returns", { invoiceId: invD2.id, date: today, lines: [{ invoiceLineId: invD2.lines[0].id, qty: 1 }] }, staff)));
  ok(await call(runAction("sales-returns", sr3.id, "process", undefined, {}, staff)));
  const sr3Row = await prisma.salesReturn.findUniqueOrThrow({ where: { id: sr3.id } });
  assert.equal(Number((await prisma.journalEntry.findFirstOrThrow({ where: { narration: `Sales return ${sr3Row.number} restock (COGS reversal)` } })).totalDebit), 40, "not today's 55");

  // the unit-cost fallback for challans billed before the snapshot: the linked journal over the kept goods
  await prisma.auditLog.updateMany({ where: { entity: "DeliveryChallan", entityId: dc1.id, action: "ISSUE" }, data: { details: null } });
  const dc1Full = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc1.id }, include: { lines: true } });
  assert.deepEqual([...(await dlc.dcUnitCosts(prisma, dc1Full))], [[valve.id, 40]]);

  for (const journal of await prisma.journalEntry.findMany()) {
    assert.equal(Number(journal.totalDebit), Number(journal.totalCredit), journal.narration ?? "journal");
  }
});

it("review fixes: order-counted challan bills its order once; delivered goods are not 'billed on order'; draft order invoices; jobwork guard", async () => {
  const { prisma } = db;
  const { createDoc } = await import("../src/server/api/documents");
  const { runAction } = await import("../src/server/api/actions");
  const { postMovement } = await import("../src/lib/stock");
  const { todayISO, businessDay } = await import("../src/lib/format");
  const billing = await import("../src/server/api/dispatchBilling");
  const dlc = await import("../src/server/api/deliveryChallans");

  const today = todayISO();
  const fg = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-FG" } });
  const cust = await prisma.party.create({ data: { code: "B9B-R1", name: "Tapti Fabricators", type: "CUSTOMER", stateCode: 27 } });
  const valve = await prisma.item.create({ data: { code: "B9B-RV", name: "Ball valve", type: "FINISHED", gstRate: 18, saleRate: 90, purchaseRate: 40 } });
  const seal = await prisma.item.create({ data: { code: "B9B-RS", name: "Gland seal", type: "FINISHED", gstRate: 18, saleRate: 25, purchaseRate: 10 } });
  const opening = new Date("2026-12-01T00:00:00.000Z");
  await postMovement({ itemId: valve.id, warehouseId: fg.id, date: opening, refType: "OPENING", qtyIn: 100 }, prisma);
  await postMovement({ itemId: seal.id, warehouseId: fg.id, date: opening, refType: "OPENING", qtyIn: 100 }, prisma);
  const order = (number: string, itemId: number, qty: number, rate: number) => prisma.salesOrder.create({
    data: { number, date: new Date(`${today}T00:00:00.000Z`), partyId: cust.id, status: "CONFIRMED", lines: { create: [{ itemId, description: number, qty, rate, gstRate: 18 }] } },
  });
  const dispatchNow = async (body: Record<string, unknown>) => {
    const created = ok(await call(createDoc("dispatch", { partyId: cust.id, date: today, ...body }, admin)));
    ok(await call(runAction("dispatch", created.id, "dispatch", undefined, {}, admin)));
    return prisma.dispatchChallan.findUniqueOrThrow({ where: { id: created.id }, include: { lines: true } });
  };
  const returnBy = new Date(businessDay().getTime() + 10 * 86_400_000).toISOString().slice(0, 10);
  const challan = (body: Record<string, unknown>) => call(dlc.createDeliveryChallan({ partyId: cust.id, date: today, warehouseId: fg.id, issueNow: true, ...body }, staff));

  // ── 1. an approval challan that counted on its order bills that order (its cap applies, counted once) ──
  const soR = await order("SO-B9B-R", valve.id, 10, 100);
  const appr = ok(await challan({ challanType: "RETURNABLE", purpose: "APPROVAL", expectedReturnDate: returnBy, salesOrderId: soR.id, lines: [{ itemId: valve.id, qty: 4, rate: 100, gstRate: 18 }] }));
  const apprLine = await prisma.deliveryChallanLine.findFirstOrThrow({ where: { challanId: appr.id } });
  ok(await call(dlc.deliveryChallanAction(appr.id, "return", { lines: [{ lineId: apprLine.id, qty: 1 }] }, staff)));
  const billedR = ok(await call(dlc.deliveryChallanAction(appr.id, "invoice", {}, staff)));
  const invD = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: billedR.invoiceId }, include: { lines: true } });
  assert.deepEqual([invD.salesOrderId, invD.dispatchId, invD.lines.map((l) => Number(l.qty))], [soR.id, null, [3]], "the kept 3 are billed against the order");
  // the order cannot be billed for those goods again
  rejected(await call(createDoc("invoices", { partyId: cust.id, date: today, salesOrderId: soR.id, lines: [{ itemId: valve.id, qty: 10, rate: 100 }] }, staff)), 422, /already invoiced 3, requested 10/);
  ok(await call(runAction("invoices", invD.id, "issue", undefined, {}, staff)));
  // the rest ships on a dispatch challan: goods the challan delivered are not "billed on order" for it
  const dcR = await dispatchNow({ salesOrderId: soR.id, lines: [{ itemId: valve.id, qty: 7 }] });
  const posR = await billing.dispatchBillingPreview(dcR.id);
  assert.deepEqual([posR?.lines[0].billedOnOrder, posR?.lines[0].unbilled, posR?.lines[0].rate], [0, 7, 100]);
  const draftR = await billing.dispatchInvoiceDraft(dcR.id);
  assert.deepEqual(draftR?.lines.map((l) => l.qty), [7], "the order's room is 10 − 3 billed on the approval challan");
  const r7 = ok(await call(billing.createInvoiceFromDispatch(dcR.id, {}, staff)));
  ok(await call(runAction("invoices", r7.invoiceId, "issue", undefined, {}, staff)));
  assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: soR.id } })).status, "COMPLETED", "3 on approval + 7 dispatched, each billed once");
  const billedOnOrderR = await prisma.salesInvoiceLine.findMany({ where: { invoice: { salesOrderId: soR.id, status: { not: "CANCELLED" } } } });
  assert.equal(billedOnOrderR.reduce((s, l) => s + Number(l.qty), 0), 10, "billed exactly what was ordered and delivered");

  // a sample challan on an order that is already invoiced in full is refused — nothing is written
  const soS = await order("SO-B9B-S", valve.id, 2, 100);
  const invS = ok(await call(createDoc("invoices", { partyId: cust.id, date: today, salesOrderId: soS.id, lines: [{ itemId: valve.id, qty: 2, rate: 100 }] }, staff)));
  ok(await call(runAction("invoices", invS.id, "issue", undefined, {}, staff)));
  const sample = ok(await challan({ challanType: "NON_RETURNABLE", purpose: "SAMPLE", salesOrderId: soS.id, lines: [{ itemId: valve.id, qty: 1, rate: 100, gstRate: 18 }] }));
  const invoicesBefore = await prisma.salesInvoice.count();
  rejected(await call(dlc.deliveryChallanAction(sample.id, "invoice", {}, staff)), 422, /exceeds sales order SO-B9B-S/);
  const sampleRow = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: sample.id } });
  assert.deepEqual([sampleRow.status, sampleRow.invoiceId, await prisma.salesInvoice.count()], ["ISSUED", null, invoicesBefore]);

  // a challan that never counted on its order (issued before round 3: no mark) keeps the unlinked invoice
  const soL = await order("SO-B9B-L", valve.id, 5, 100);
  const legacy = ok(await challan({ challanType: "RETURNABLE", purpose: "APPROVAL", expectedReturnDate: returnBy, salesOrderId: soL.id, lines: [{ itemId: valve.id, qty: 2, rate: 100, gstRate: 18 }] }));
  await prisma.auditLog.deleteMany({ where: { entity: "SalesOrder", entityId: soL.id, action: { startsWith: "DLC_QTY_OUT" } } });
  const billedL = ok(await call(dlc.deliveryChallanAction(legacy.id, "invoice", {}, staff)));
  assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: billedL.invoiceId } })).salesOrderId, null);

  // ── 2. goods covered only by a draft order invoice are still "dispatched, not billed" (on a draft) ──
  const soQ = await order("SO-B9B-Q", seal.id, 5, 30);
  const draftQ = ok(await call(createDoc("invoices", { partyId: cust.id, date: today, salesOrderId: soQ.id, lines: [{ itemId: seal.id, qty: 5, rate: 30 }] }, staff)));
  const draftQRow = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: draftQ.id } });
  const dcQ = await dispatchNow({ salesOrderId: soQ.id, lines: [{ itemId: seal.id, qty: 5 }] });
  const rowsQ = (await billing.dispatchUnbilledReport(prisma)).rows.filter((r) => r.dispatchId === dcQ.id);
  assert.deepEqual(rowsQ.map((r) => [r.unbilled, r.onDrafts, r.billedOnOrder, r.draftNumbers]), [[0, 5, 0, draftQRow.number]]);
  assert.deepEqual((await billing.dispatchBillingPreview(dcQ.id))?.drafts.map((d) => d.id), [draftQ.id]);
  rejected(await call(billing.createInvoiceFromDispatch(dcQ.id, {}, staff)), 409, new RegExp(`draft invoice ${draftQRow.number} already bills it`));
  ok(await call(runAction("invoices", draftQ.id, "issue", undefined, {}, staff)));
  const afterQ = (await billing.dispatchUnbilledReport(prisma)).rows.filter((r) => r.dispatchId === dcQ.id);
  assert.equal(afterQ.length, 0, "billed by the issued order invoice");
  assert.equal((await billing.dispatchBillingPreview(dcQ.id))?.lines[0].billedOnOrder, 5);

  // ── 3. a jobwork challan is billed only with its jobwork transaction ──
  const tr = await prisma.jobworkTransaction.create({
    data: { number: "JW-B9B-1", date: new Date(`${today}T00:00:00.000Z`), inwardPartyId: cust.id, outwardPartyId: cust.id, billToPartyId: cust.id, originalBillToPartyId: cust.id },
  });
  const dcJ = await dispatchNow({ lines: [{ itemId: seal.id, qty: 2 }] });
  await prisma.dispatchChallan.update({ where: { id: dcJ.id }, data: { transactionId: tr.id } });
  rejected(await call(createDoc("invoices", { partyId: cust.id, date: today, dispatchId: dcJ.id, lines: [{ itemId: seal.id, qty: 2, rate: 25 }] }, staff)), 422, /jobwork challan/);
  rejected(await call(billing.createInvoiceFromDispatch(dcJ.id, {}, staff)), 422, /jobwork challan/);
  assert.equal(await prisma.salesInvoice.count({ where: { dispatchId: dcJ.id } }), 0);

  // ── 4. a return of a line billed from one dispatch line cannot name another line of the challan ──
  const dcM = await dispatchNow({ lines: [{ itemId: seal.id, qty: 2 }, { itemId: seal.id, qty: 3 }] });
  const [lineA, lineB] = dcM.lines.sort((x, y) => x.id - y.id);
  rejected(await call(createDoc("invoices", { partyId: cust.id, date: today, dispatchId: dcM.id, lines: [{ itemId: seal.id, qty: 3, rate: 25 }] }, staff)), 422, /several B9B-RS lines/);
  const invM = ok(await call(createDoc("invoices", { partyId: cust.id, date: today, dispatchId: dcM.id, lines: [{ itemId: seal.id, qty: 3, rate: 25, dispatchLineId: lineB.id }] }, staff)));
  ok(await call(runAction("invoices", invM.id, "issue", undefined, {}, staff)));
  const invMLine = await prisma.salesInvoiceLine.findFirstOrThrow({ where: { invoiceId: invM.id } });
  rejected(await call(createDoc("sales-returns", { invoiceId: invM.id, date: today, lines: [{ invoiceLineId: invMLine.id, dispatchLineId: lineA.id, qty: 1 }] }, staff)), 422, /billed dispatch line/);
  const retM = ok(await call(createDoc("sales-returns", { invoiceId: invM.id, date: today, lines: [{ invoiceLineId: invMLine.id, qty: 1 }] }, staff)));
  assert.equal((await prisma.salesReturnLine.findFirstOrThrow({ where: { salesReturnId: retM.id } })).sourceDispatchLineId, lineB.id);

  for (const journal of await prisma.journalEntry.findMany()) {
    assert.equal(Number(journal.totalDebit), Number(journal.totalCredit), journal.narration ?? "journal");
  }
});
