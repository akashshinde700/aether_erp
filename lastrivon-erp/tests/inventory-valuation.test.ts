import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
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
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
}

const admin: SessionUser = { id: 1, email: "valuation-admin@test", name: "Valuation Admin", role: "ADMIN" };

it("perpetual inventory, dispatch warehouse/SO links, billed-net returns, issue-slip returns and manual journals", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { createIssueSlip } = await import("../src/server/api/misc");
    const { currentBalance, postMovement } = await import("../src/lib/stock");
    const { itemValuationRate } = await import("../src/lib/journal");
    const { vendorBillOutstanding } = await import("../src/lib/vendorBill");

    // Deliberately no 3200/5050/5060: older charts of accounts predate them and
    // the first inventory posting must create them.
    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
      ["2100", "Creditors", "LIABILITY"], ["2110", "GRN Clearing", "LIABILITY"],
      ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"], ["2230", "Output IGST", "LIABILITY"],
      ["4100", "Sales", "INCOME"], ["5100", "Purchases", "EXPENSE"], ["5790", "Round Off", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "Valuation Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const customer = await prisma.party.create({ data: { code: "VAL-CUS", name: "Valuation Customer", type: "CUSTOMER", stateCode: 27 } });
    const supplier = await prisma.party.create({ data: { code: "VAL-SUP", name: "Valuation Supplier", type: "SUPPLIER", stateCode: 27 } });
    const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main" } });
    const fg = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
    const alt = await prisma.warehouse.create({ data: { code: "WH-ALT", name: "Alternate store" } });
    await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Production bay" } });
    const item = await prisma.item.create({ data: { code: "VAL-FG", name: "Valued good", type: "FINISHED", gstRate: 18, saleRate: 100, purchaseRate: 30 } });
    const opening = new Date("2026-12-01T00:00:00.000Z");
    const date = new Date("2026-12-18T00:00:00.000Z");
    for (const [warehouseId, qty] of [[fg.id, 50], [alt.id, 10]] as const) {
      await postMovement({ itemId: item.id, warehouseId, date: opening, refType: "OPENING", qtyIn: qty }, prisma);
    }

    const journalLines = async (narration: string) => {
      const journal = await prisma.journalEntry.findFirstOrThrow({ where: { narration }, include: { lines: { include: { account: true } } } });
      return Object.fromEntries(journal.lines.map((line) => [line.account.code, Number(line.debit) - Number(line.credit)]));
    };

    // ── Valuation rate: weighted average of accepted GRN rates, else item purchase rate ──
    assert.equal(await itemValuationRate(item.id, prisma), 30, "falls back to item.purchaseRate");
    await prisma.gRN.create({
      data: {
        number: "GRN-VAL-1", date: opening, partyId: supplier.id, status: "ACCEPTED",
        lines: { create: [
          { itemId: item.id, qty: 10, qtyAccepted: 10, rate: 40 },
          { itemId: item.id, qty: 30, qtyAccepted: 30, rate: 60 },
        ] },
      },
    });
    await prisma.gRN.create({
      data: { number: "GRN-VAL-PENDING", date: opening, partyId: supplier.id, status: "PENDING", lines: { create: { itemId: item.id, qty: 5, qtyAccepted: 5, rate: 999 } } },
    });
    assert.equal(await itemValuationRate(item.id, prisma), 55, "(10×40 + 30×60) / 40, pending GRNs ignored");
    const unvalued = await prisma.item.create({ data: { code: "VAL-FREE", name: "No cost known", type: "FINISHED" } });
    assert.equal(await itemValuationRate(unvalued.id, prisma), 0);

    // ── 1. Dispatch relieves Stock into COGS; cancel reverses it exactly ──
    const invoice = ok(await call(createDoc("invoices", {
      partyId: customer.id, date, lines: [{ itemId: item.id, description: "Valued good", qty: 4, rate: 100, gstRate: 18 }],
    }, admin)));
    ok(await call(runAction("invoices", invoice.id, "issue", undefined, {}, admin)));
    const dc1 = ok(await call(createDoc("dispatch", { partyId: customer.id, invoiceId: invoice.id, date, lines: [{ itemId: item.id, qty: 4 }] }, admin)));
    ok(await call(runAction("dispatch", dc1.id, "dispatch", undefined, {}, admin)));
    const dispatched = await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dc1.id }, include: { lines: true } });
    assert.equal(Number(dispatched.lines[0].unitCost), 55);
    assert.equal(dispatched.lines[0].warehouseId, fg.id, "no header warehouse → item-type default WH-FG");
    assert.deepEqual(await journalLines(`Dispatch ${dispatched.number} cost of goods sold`), { "5050": 220, "1300": -220 });
    const cogsAccount = await prisma.account.findUniqueOrThrow({ where: { code: "5050" } });
    assert.equal(cogsAccount.type, "EXPENSE");
    assert.equal(cogsAccount.isGroup, false);

    ok(await call(runAction("dispatch", dc1.id, "cancel", undefined, {}, admin)));
    assert.deepEqual(await journalLines(`Dispatch ${dispatched.number} cancelled (COGS reversal)`), { "1300": 220, "5050": -220 });
    assert.equal(await currentBalance(item.id, fg.id, prisma), 50);

    // Sales-return restock moves the dispatch unit cost back from COGS to Stock.
    const dc2 = ok(await call(createDoc("dispatch", { partyId: customer.id, invoiceId: invoice.id, date, lines: [{ itemId: item.id, qty: 4 }] }, admin)));
    ok(await call(runAction("dispatch", dc2.id, "dispatch", undefined, {}, admin)));
    const dc2Row = await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dc2.id }, include: { lines: true } });
    const invoiceRow = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: invoice.id }, include: { lines: true } });
    // A later, dearer GRN must not change the cost of goods already sold.
    await prisma.gRN.create({ data: { number: "GRN-VAL-2", date: opening, partyId: supplier.id, status: "ACCEPTED", lines: { create: { itemId: item.id, qty: 40, qtyAccepted: 40, rate: 100 } } } });
    const ret = ok(await call(createDoc("sales-returns", {
      invoiceId: invoice.id, date, reason: "Damaged in transit",
      lines: [{ invoiceLineId: invoiceRow.lines[0].id, dispatchLineId: dc2Row.lines[0].id, itemId: item.id, qty: 1 }],
    }, admin)));
    ok(await call(runAction("sales-returns", ret.id, "process", undefined, {}, admin)));
    const returnRow = await prisma.salesReturn.findUniqueOrThrow({ where: { id: ret.id } });
    assert.deepEqual(await journalLines(`Sales return ${returnRow.number} restock (COGS reversal)`), { "1300": 55, "5050": -55 });

    // ── 5. Dispatch header warehouse drives stock-out and cancel ──
    rejected(await call(createDoc("dispatch", {
      partyId: customer.id, warehouseId: (await prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-BAY" } })).id, date, lines: [{ itemId: item.id, qty: 1 }],
    }, admin)), 422);
    const dcAlt = ok(await call(createDoc("dispatch", { partyId: customer.id, warehouseId: alt.id, date, lines: [{ itemId: item.id, qty: 3 }] }, admin)));
    const fgBefore = await currentBalance(item.id, fg.id, prisma);
    ok(await call(runAction("dispatch", dcAlt.id, "dispatch", undefined, {}, admin)));
    assert.equal(await currentBalance(item.id, alt.id, prisma), 7, "stock leaves the chosen warehouse");
    assert.equal(await currentBalance(item.id, fg.id, prisma), fgBefore, "the type default warehouse is untouched");
    const altLine = await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: dcAlt.id } });
    assert.equal(altLine.warehouseId, alt.id);
    ok(await call(runAction("dispatch", dcAlt.id, "cancel", undefined, {}, admin)));
    assert.equal(await currentBalance(item.id, alt.id, prisma), 10, "cancel returns stock to the chosen warehouse");

    // ── 10. Invoice raised from a sales order also consumes the SO balance ──
    const so = await prisma.salesOrder.create({
      data: { number: "SO-VAL-1", date, partyId: customer.id, status: "CONFIRMED", subtotal: 1000, total: 1000, lines: { create: { itemId: item.id, description: "Valued good", qty: 10, rate: 100, amount: 1000 } } },
    });
    const otherSo = await prisma.salesOrder.create({
      data: { number: "SO-VAL-2", date, partyId: customer.id, status: "CONFIRMED", subtotal: 100, total: 100, lines: { create: { itemId: item.id, description: "Valued good", qty: 1, rate: 100, amount: 100 } } },
    });
    const soInvoice = ok(await call(createDoc("invoices", {
      partyId: customer.id, salesOrderId: so.id, date, lines: [{ itemId: item.id, description: "Valued good", qty: 10, rate: 100, gstRate: 18 }],
    }, admin)));
    ok(await call(runAction("invoices", soInvoice.id, "issue", undefined, {}, admin)));
    const soOnly = ok(await call(createDoc("dispatch", { partyId: customer.id, salesOrderId: so.id, date, lines: [{ itemId: item.id, qty: 6 }] }, admin)));
    ok(await call(runAction("dispatch", soOnly.id, "dispatch", undefined, {}, admin)));
    rejected(await call(createDoc("dispatch", {
      partyId: customer.id, salesOrderId: otherSo.id, invoiceId: soInvoice.id, date, lines: [{ itemId: item.id, qty: 1 }],
    }, admin)), 422);
    const viaInvoice = ok(await call(createDoc("dispatch", { partyId: customer.id, invoiceId: soInvoice.id, date, lines: [{ itemId: item.id, qty: 10 }] }, admin)));
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: viaInvoice.id } })).salesOrderId, so.id, "invoice's SO is forced onto the challan");
    rejected(await call(runAction("dispatch", viaInvoice.id, "dispatch", undefined, {}, admin)), 400);
    ok(await call(runAction("dispatch", viaInvoice.id, "cancel", undefined, {}, admin)));
    // A legacy challan without the SO link is caught at dispatch time too.
    const legacy = await prisma.dispatchChallan.create({
      data: { number: "DC-VAL-LEGACY", date, partyId: customer.id, invoiceId: soInvoice.id, status: "DRAFT", lines: { create: { itemId: item.id, qty: 5 } } },
    });
    rejected(await call(runAction("dispatch", legacy.id, "dispatch", undefined, {}, admin)), 400);
    ok(await call(runAction("dispatch", legacy.id, "cancel", undefined, {}, admin)));
    const remainder = ok(await call(createDoc("dispatch", { partyId: customer.id, invoiceId: soInvoice.id, date, lines: [{ itemId: item.id, qty: 4 }] }, admin)));
    ok(await call(runAction("dispatch", remainder.id, "dispatch", undefined, {}, admin)));
    const soAfter = await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id }, include: { lines: true } });
    assert.equal(Number(soAfter.lines[0].qtyDispatched), 10, "6 SO-only + 4 invoice-linked, never 16");
    assert.equal(soAfter.status, "DISPATCHED");

    // ── 1b. Stock entries: opening → equity, adjustments → inventory adjustment ──
    const openingEntry = ok(await call(createDoc("stock-entries", {
      warehouseId: main.id, type: "OPENING", date, lines: [{ itemId: item.id, qty: 5, rate: 20 }],
    }, admin)));
    ok(await call(runAction("stock-entries", openingEntry.id, "post", undefined, {}, admin)));
    const openingRow = await prisma.stockEntry.findUniqueOrThrow({ where: { id: openingEntry.id } });
    assert.deepEqual(await journalLines(`Stock entry ${openingRow.number} (opening)`), { "1300": 100, "3200": -100 });
    const rateNow = await itemValuationRate(item.id, prisma);
    const shrink = ok(await call(createDoc("stock-entries", {
      warehouseId: main.id, type: "ADJUSTMENT", date, lines: [{ itemId: item.id, qty: -2 }],
    }, admin)));
    ok(await call(runAction("stock-entries", shrink.id, "post", undefined, {}, admin)));
    const shrinkRow = await prisma.stockEntry.findUniqueOrThrow({ where: { id: shrink.id } });
    const shrinkValue = Math.round(2 * rateNow * 100) / 100;
    assert.deepEqual(await journalLines(`Stock entry ${shrinkRow.number} (adjustment)`), { "5060": shrinkValue, "1300": -shrinkValue });
    const gain = ok(await call(createDoc("stock-entries", {
      warehouseId: main.id, type: "ADJUSTMENT", date, lines: [{ itemId: item.id, qty: 1, rate: 45 }],
    }, admin)));
    ok(await call(runAction("stock-entries", gain.id, "post", undefined, {}, admin)));
    const gainRow = await prisma.stockEntry.findUniqueOrThrow({ where: { id: gain.id } });
    assert.deepEqual(await journalLines(`Stock entry ${gainRow.number} (adjustment)`), { "1300": 45, "5060": -45 });

    // ── 1c. Direct vendor bill (free-text lines, no stock movement) debits Purchases ──
    const directBill = ok(await call(createDoc("vendor-bills", {
      partyId: supplier.id, date, gstTotal: 180, lines: [{ description: "Machining service", qty: 1, rate: 1000 }],
    }, admin)));
    ok(await call(runAction("vendor-bills", directBill.id, "post", undefined, {}, admin)));
    const directRow = await prisma.vendorBill.findUniqueOrThrow({ where: { id: directBill.id } });
    assert.deepEqual(await journalLines(`Vendor bill ${directRow.number} posted`), { "5100": 1000, "1305": 180, "2100": -1180 });

    // ── 6. Return processed before billing, vendor bills NET of it: no double deduction ──
    const raw = await prisma.item.create({ data: { code: "VAL-RAW", name: "Valued raw", type: "RAW_MATERIAL", gstRate: 18, purchaseRate: 50 } });
    const rm = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material" } });
    const netGrn = await prisma.gRN.create({
      data: {
        number: "GRN-VAL-NET", date, partyId: supplier.id, status: "ACCEPTED",
        lines: { create: { itemId: raw.id, qty: 10, qtyAccepted: 10, rate: 50, warehouseId: rm.id, gstRate: 18, intraState: true } },
      },
      include: { lines: true },
    });
    await postMovement({ itemId: raw.id, warehouseId: rm.id, date, refType: "GRN", refId: netGrn.id, refNo: netGrn.number, qtyIn: 10 }, prisma);
    const netReturn = ok(await call(createDoc("purchase-returns", {
      grnId: netGrn.id, date, lines: [{ grnLineId: netGrn.lines[0].id, itemId: raw.id, qty: 2 }],
    }, admin)));
    ok(await call(runAction("purchase-returns", netReturn.id, "process", undefined, {}, admin)));
    const netBill = ok(await call(createDoc("vendor-bills", {
      partyId: supplier.id, grnId: netGrn.id, date, gstTotal: 72, lines: [{ description: "8 accepted after return", qty: 8, rate: 50 }],
    }, admin)));
    ok(await call(runAction("vendor-bills", netBill.id, "post", undefined, {}, admin)));
    const netReturnRow = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: netReturn.id } });
    assert.equal(netReturnRow.vendorBillId, netBill.id, "the return is still linked to the bill");
    assert.equal(netReturnRow.billedNet, true);
    assert.equal(await prisma.journalEntry.count({ where: { narration: `Purchase return ${netReturnRow.number} billed reconciliation` } }), 0);
    const netBillRow = await prisma.vendorBill.findUniqueOrThrow({ where: { id: netBill.id } });
    assert.equal(Number(netBillRow.amountReturned), 0, "the vendor already netted the return");
    assert.equal(netBillRow.status, "POSTED");
    assert.equal(vendorBillOutstanding(netBillRow), 472);
    assert.deepEqual(await journalLines(`Vendor bill ${netBillRow.number} posted`), { "2110": 400, "1305": 72, "2100": -472 });

    // ── 14. Partly consumed issue slip returns the unused quantity to its store ──
    await postMovement({ itemId: raw.id, warehouseId: main.id, date, refType: "OPENING", qtyIn: 20 }, prisma);
    const slip = ok(await call(createIssueSlip({ warehouseId: main.id, bay: "BAY-01", date, lines: [{ itemId: raw.id, qty: 10 }] }, admin)));
    const bay = await prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-BAY" } });
    assert.equal(await currentBalance(raw.id, main.id, prisma), 10);
    assert.equal(await currentBalance(raw.id, bay.id, prisma), 10);
    const slipLine = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: slip.id } });
    const journalsBeforeConsume = await prisma.journalEntry.count();
    ok(await call(runAction("issue-slips", slip.id, "consume", undefined, { qty: { [String(slipLine.id)]: 6 } }, admin)));
    assert.equal(await currentBalance(raw.id, bay.id, prisma), 0, "nothing strands in the bay after the slip closes");
    assert.equal(await currentBalance(raw.id, main.id, prisma), 14, "issued 10 − consumed 6 returns to the source store");
    assert.equal(await prisma.stockLedger.count({ where: { refId: slip.id, refType: { in: ["ISSUE_SLIP_RETURN_OUT", "ISSUE_SLIP_RETURN"] } } }), 2);
    assert.equal(await prisma.journalEntry.count(), journalsBeforeConsume, "issue slips are value-neutral inside Stock");

    // ── 15. A manual journal line cannot carry both a debit and a credit ──
    const bank = await prisma.account.findUniqueOrThrow({ where: { code: "1200" } });
    const debtors = await prisma.account.findUniqueOrThrow({ where: { code: "1100" } });
    rejected(await call(createDoc("journals", {
      date, narration: "Mixed line", lines: [{ accountId: bank.id, debit: 100, credit: 100 }, { accountId: debtors.id, credit: 0, debit: 0 }, { accountId: debtors.id, credit: 0.01 }],
    }, admin)), 422);
    const draft = await prisma.journalEntry.create({
      data: {
        number: "JE-VAL-MIXED", date, narration: "Legacy draft with a mixed line", status: "DRAFT",
        lines: { create: [{ accountId: bank.id, debit: 100, credit: 50 }, { accountId: debtors.id, credit: 50 }] },
      },
    });
    rejected(await call(runAction("journals", draft.id, "post", undefined, {}, admin)), 422);
    assert.equal((await prisma.journalEntry.findUniqueOrThrow({ where: { id: draft.id } })).status, "DRAFT");

    // Every posted journal stays balanced.
    for (const journal of await prisma.journalEntry.findMany({ where: { status: "POSTED" } })) {
      assert.equal(Number(journal.totalDebit), Number(journal.totalCredit), journal.narration ?? journal.number);
    }
  } finally {
    await db.cleanup();
  }
});
