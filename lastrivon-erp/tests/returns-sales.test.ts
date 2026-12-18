import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { NextRequest } from "next/server";
import { invoiceCreditBalance, invoiceOutstanding } from "../src/lib/invoice";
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

const admin: SessionUser = { id: 1, email: "returns-admin@test", name: "Returns Admin", role: "ADMIN" };

async function createAccounts(prisma: Awaited<ReturnType<typeof setupPrismaTestDb>>["prisma"]) {
  for (const [code, name, type] of [
    ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
    ["2100", "Creditors", "LIABILITY"], ["2110", "GRN Clearing", "LIABILITY"],
    ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
    ["4100", "Sales", "INCOME"], ["5790", "Round Off", "INCOME"],
  ] as const) await prisma.account.create({ data: { code, name, type } });
}

it("sales returns preserve source value, tax, warehouse, aging and one linked note", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { createCreditDebitNote } = await import("../src/server/api/misc");
    const { currentBalance } = await import("../src/lib/stock");
    await createAccounts(prisma);
    await prisma.company.create({ data: { name: "Return Company", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const customer = await prisma.party.create({ data: { code: "RET-CUS", name: "Return Customer", type: "CUSTOMER", stateCode: 27 } });
    const item = await prisma.item.create({ data: { code: "RET-FG", name: "Return finished good", type: "FINISHED", gstRate: 18, saleRate: 100 } });
    const fg = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
    const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const openingDate = new Date("2020-01-01T00:00:00.000Z");
    await prisma.stockLedger.create({ data: { itemId: item.id, warehouseId: fg.id, date: openingDate, refType: "OPENING", refId: 1, refNo: "OPEN", qtyIn: 10, balance: 10 } });
    const date = new Date("2026-12-18T09:00:00.000Z");

    const invoiceResult = ok(await call(createDoc("invoices", {
      partyId: customer.id, date, dueDate: date, discount: 100, roundOff: 1,
      lines: [{ itemId: item.id, description: "Finished good", qty: 10, rate: 100, gstRate: 18 }],
    }, admin)));
    const invoiceId = Number(invoiceResult.id);
    ok(await call(runAction("invoices", invoiceId, "issue", undefined, {}, admin)));
    const dispatchResult = ok(await call(createDoc("dispatch", {
      partyId: customer.id, invoiceId, date, lines: [{ itemId: item.id, qty: 10 }],
    }, admin)));
    const dispatchId = Number(dispatchResult.id);
    ok(await call(runAction("dispatch", dispatchId, "dispatch", undefined, {}, admin)));
    const invoice = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lines: true } });
    const dispatch = await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dispatchId }, include: { lines: true } });
    assert.equal(Number(invoice.total), 1063);
    assert.equal(dispatch.lines[0].warehouseId, fg.id);
    assert.equal(await currentBalance(item.id, fg.id, prisma), 0);

    // Changing the item's current type must not redirect the return away from
    // the actual dispatch warehouse.
    await prisma.item.update({ where: { id: item.id }, data: { type: "RAW_MATERIAL" } });
    const returnDate = new Date("2026-12-19T09:00:00.000Z");
    const firstResult = ok(await call(createDoc("sales-returns", {
      invoiceId, date: returnDate, reason: "First partial return",
      lines: [{ invoiceLineId: invoice.lines[0].id, dispatchLineId: dispatch.lines[0].id, itemId: item.id, qty: 4, rate: 1, gstRate: 0, warehouseId: main.id }],
    }, admin)));
    const firstId = Number(firstResult.id);
    const first = await prisma.salesReturn.findUniqueOrThrow({ where: { id: firstId }, include: { lines: true } });
    assert.equal(Number(first.lines[0].rate), 100);
    assert.equal(Number(first.lines[0].gstRate), 18);
    assert.equal(first.lines[0].warehouseId, fg.id);
    assert.equal(Number(first.subtotal), 400);
    assert.equal(Number(first.discount), 40);
    assert.equal(Number(first.cgst), 32.4);
    assert.equal(Number(first.sgst), 32.4);
    assert.equal(Number(first.total), 424.8);

    rejected(await call(createDoc("sales-returns", {
      invoiceId, date: returnDate,
      lines: [{ invoiceLineId: invoice.lines[0].id, dispatchLineId: dispatch.lines[0].id, itemId: item.id, qty: 7 }],
    }, admin)), 422);
    assert.equal(await prisma.salesReturn.count(), 1);

    ok(await call(runAction("sales-returns", firstId, "process", undefined, {}, admin)));
    assert.equal(await currentBalance(item.id, fg.id, prisma), 4);
    assert.equal(await currentBalance(item.id, main.id, prisma), 0);
    const afterFirst = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
    assert.equal(afterFirst.status, "PARTIALLY_RETURNED");
    assert.equal(Number(afterFirst.amountPaid), 0);
    assert.equal(Number(afterFirst.amountReturned), 424.8);
    assert.equal(invoiceOutstanding(afterFirst), 638.2);

    const secondResult = ok(await call(createDoc("sales-returns", {
      invoiceId, date: returnDate, reason: "Final return",
      lines: [{ invoiceLineId: invoice.lines[0].id, dispatchLineId: dispatch.lines[0].id, itemId: item.id, qty: 6, rate: 999, gstRate: 0, warehouseId: main.id }],
    }, admin)));
    const secondId = Number(secondResult.id);
    const second = await prisma.salesReturn.findUniqueOrThrow({ where: { id: secondId } });
    assert.equal(Number(second.discount), 60);
    assert.equal(Number(second.roundOff), 1);
    assert.equal(Number(second.total), 638.2);
    ok(await call(runAction("sales-returns", secondId, "process", undefined, {}, admin)));
    const afterSecond = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
    assert.equal(afterSecond.status, "RETURNED");
    assert.equal(Number(afterSecond.amountReturned), 1063);
    assert.equal(invoiceOutstanding(afterSecond), 0);
    assert.equal(await currentBalance(item.id, fg.id, prisma), 10);
    rejected(await call(runAction("sales-returns", secondId, "process", undefined, {}, admin)), 409);

    const notes = await prisma.creditDebitNote.findMany({ where: { refType: "SALES_RETURN" }, orderBy: { id: "asc" } });
    assert.equal(notes.length, 2);
    assert.deepEqual(notes.map((note) => note.salesReturnId), [firstId, secondId]);
    assert.equal(Math.round((Number(notes[0].subtotal) + Number(notes[0].cgst) + Number(notes[0].sgst) + Number(notes[0].igst) + Number(notes[0].roundOff)) * 100) / 100, Number(notes[0].amount));
    assert.equal(Number(notes[1].roundOff), 1);
    rejected(await call(createCreditDebitNote({
      kind: "CREDIT", partyId: customer.id, refType: "SALES_RETURN", refId: firstId, amount: Number(first.total),
    }, admin)), 409);
    rejected(await call(createCreditDebitNote({
      kind: "CREDIT", partyId: customer.id, refType: "INVOICE", refId: 999999, amount: 1,
    }, admin)), 404);
    rejected(await call(createCreditDebitNote({
      kind: "CREDIT", partyId: customer.id, refType: "INVOICE", refId: invoiceId, amount: 1,
    }, admin)), 422);

    const journals = await prisma.journalEntry.findMany({ include: { lines: true } });
    assert.equal(journals.length, 3, "one invoice journal and one per return; linked notes do not double-post");
    for (const journal of journals) assert.equal(Number(journal.totalDebit), Number(journal.totalCredit), journal.narration ?? "journal");
    assert.ok(journals.some((journal) => journal.narration?.includes(second.number) && journal.lines.some((line) => line.debit.toString() === "1")));

    // Duplicate items require explicit invoice/dispatch lineage and consume only
    // the selected pair, not every line sharing the item ID.
    const duplicateInvoice = await prisma.salesInvoice.create({
      data: {
        number: "INV-DUPLICATE", date, partyId: customer.id, status: "ISSUED",
        subtotal: 600, cgst: 54, sgst: 54, total: 708,
        lines: { create: [
          { itemId: item.id, description: "Duplicate A", qty: 2, rate: 100, gstRate: 18, amount: 200 },
          { itemId: item.id, description: "Duplicate B", qty: 2, rate: 200, gstRate: 18, amount: 400 },
        ] },
      },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    const duplicateDispatch = await prisma.dispatchChallan.create({
      data: {
        number: "DC-DUPLICATE", date, partyId: customer.id, invoiceId: duplicateInvoice.id, status: "DISPATCHED",
        lines: { create: [
          { itemId: item.id, qty: 2, warehouseId: fg.id },
          { itemId: item.id, qty: 2, warehouseId: fg.id },
        ] },
      },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    rejected(await call(createDoc("sales-returns", {
      invoiceId: duplicateInvoice.id, date: returnDate, lines: [{ itemId: item.id, qty: 1 }],
    }, admin)), 422);
    rejected(await call(createDoc("sales-returns", {
      invoiceId: duplicateInvoice.id, date: returnDate,
      lines: [{ invoiceLineId: duplicateInvoice.lines[1].id, itemId: item.id, qty: 1 }],
    }, admin)), 422);
    const duplicateB = ok(await call(createDoc("sales-returns", {
      invoiceId: duplicateInvoice.id, date: returnDate,
      lines: [{ invoiceLineId: duplicateInvoice.lines[1].id, dispatchLineId: duplicateDispatch.lines[1].id, itemId: item.id, qty: 1, rate: 1 }],
    }, admin)));
    const duplicateBRow = await prisma.salesReturn.findUniqueOrThrow({ where: { id: Number(duplicateB.id) }, include: { lines: true } });
    assert.equal(Number(duplicateBRow.lines[0].rate), 200);
    assert.equal(duplicateBRow.lines[0].sourceDispatchLineId, duplicateDispatch.lines[1].id);
    rejected(await call(createDoc("sales-returns", {
      invoiceId: duplicateInvoice.id, date: returnDate,
      lines: [{ invoiceLineId: duplicateInvoice.lines[1].id, dispatchLineId: duplicateDispatch.lines[1].id, itemId: item.id, qty: 2 }],
    }, admin)), 422);
    const duplicateA = ok(await call(createDoc("sales-returns", {
      invoiceId: duplicateInvoice.id, date: returnDate,
      lines: [{ invoiceLineId: duplicateInvoice.lines[0].id, dispatchLineId: duplicateDispatch.lines[0].id, itemId: item.id, qty: 1 }],
    }, admin)));
    const duplicateARow = await prisma.salesReturn.findUniqueOrThrow({ where: { id: Number(duplicateA.id) }, include: { lines: true } });
    assert.equal(Number(duplicateARow.lines[0].rate), 100);
    assert.equal(duplicateARow.lines[0].invoiceLineId, duplicateInvoice.lines[0].id);

    await prisma.salesReturn.create({
      data: {
        number: "SR-STALE-COMPETING", date: returnDate, invoiceId: duplicateInvoice.id, partyId: customer.id,
        status: "PROCESSED", subtotal: 400, cgst: 36, sgst: 36, total: 472,
        lines: { create: {
          itemId: item.id, qty: 2, rate: 200, gstRate: 18, amount: 400,
          invoiceLineId: duplicateInvoice.lines[1].id, sourceDispatchLineId: duplicateDispatch.lines[1].id, warehouseId: fg.id,
        } },
      },
    });
    const stockBeforeStaleReject = await currentBalance(item.id, fg.id, prisma);
    const journalsBeforeStaleReject = await prisma.journalEntry.count();
    rejected(await call(runAction("sales-returns", Number(duplicateB.id), "process", undefined, {}, admin)), 422);
    assert.equal((await prisma.salesReturn.findUniqueOrThrow({ where: { id: Number(duplicateB.id) } })).status, "DRAFT");
    assert.equal(await currentBalance(item.id, fg.id, prisma), stockBeforeStaleReject);
    assert.equal(await prisma.journalEntry.count(), journalsBeforeStaleReject);

    // A return after full payment creates customer credit/refund pending; it
    // must not become a negative receivable or permit another receipt.
    await prisma.item.update({ where: { id: item.id }, data: { type: "FINISHED" } });
    const paidDate = new Date("2026-12-20T09:00:00.000Z");
    const paidInvoiceResult = ok(await call(createDoc("invoices", {
      partyId: customer.id, date: paidDate, dueDate: paidDate,
      lines: [{ itemId: item.id, description: "Paid then returned", qty: 1, rate: 100, gstRate: 18 }],
    }, admin)));
    const paidInvoiceId = Number(paidInvoiceResult.id);
    ok(await call(runAction("invoices", paidInvoiceId, "issue", undefined, {}, admin)));
    const paidDispatchResult = ok(await call(createDoc("dispatch", {
      partyId: customer.id, invoiceId: paidInvoiceId, date: paidDate, lines: [{ itemId: item.id, qty: 1 }],
    }, admin)));
    const paidDispatchId = Number(paidDispatchResult.id);
    ok(await call(runAction("dispatch", paidDispatchId, "dispatch", undefined, {}, admin)));
    ok(await call(createDoc("payments", {
      partyId: customer.id, invoiceId: paidInvoiceId, direction: "RECEIPT", date: paidDate, amount: 118, mode: "BANK",
    }, admin)));
    const paidInvoice = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: paidInvoiceId }, include: { lines: true } });
    const paidDispatch = await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: paidDispatchId }, include: { lines: true } });
    assert.equal(paidInvoice.status, "PAID");
    assert.equal(invoiceOutstanding(paidInvoice), 0);

    const paidReturnResult = ok(await call(createDoc("sales-returns", {
      invoiceId: paidInvoiceId, date: paidDate,
      lines: [{ invoiceLineId: paidInvoice.lines[0].id, dispatchLineId: paidDispatch.lines[0].id, itemId: item.id, qty: 0.5 }],
    }, admin)));
    const paidReturnId = Number(paidReturnResult.id);
    ok(await call(runAction("sales-returns", paidReturnId, "process", undefined, {}, admin)));
    const afterPaidReturn = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: paidInvoiceId } });
    assert.equal(afterPaidReturn.status, "PAID", "the reduced net invoice is settled, with excess shown separately as credit");
    assert.equal(Number(afterPaidReturn.amountPaid), 118);
    assert.equal(Number(afterPaidReturn.amountReturned), 59);
    assert.equal(invoiceOutstanding(afterPaidReturn), 0);
    assert.equal(invoiceCreditBalance(afterPaidReturn), 59);
    rejected(await call(createDoc("payments", {
      partyId: customer.id, invoiceId: paidInvoiceId, direction: "RECEIPT", date: paidDate, amount: 0.01, mode: "BANK",
    }, admin)), 409);

    const finalPaidReturnResult = ok(await call(createDoc("sales-returns", {
      invoiceId: paidInvoiceId, date: paidDate,
      lines: [{ invoiceLineId: paidInvoice.lines[0].id, dispatchLineId: paidDispatch.lines[0].id, itemId: item.id, qty: 0.5 }],
    }, admin)));
    const finalPaidReturnId = Number(finalPaidReturnResult.id);
    ok(await call(runAction("sales-returns", finalPaidReturnId, "process", undefined, {}, admin)));
    const afterFinalPaidReturn = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: paidInvoiceId } });
    assert.equal(afterFinalPaidReturn.status, "RETURNED");
    assert.equal(Number(afterFinalPaidReturn.amountReturned), 118);
    assert.equal(invoiceOutstanding(afterFinalPaidReturn), 0);
    assert.equal(invoiceCreditBalance(afterFinalPaidReturn), 118);
    assert.equal(await prisma.creditDebitNote.count({ where: { salesReturnId: { in: [paidReturnId, finalPaidReturnId] } } }), 2);

    const stockBeforeDispatchCancel = await currentBalance(item.id, fg.id, prisma);
    const journalsBeforeDispatchCancel = await prisma.journalEntry.count();
    rejected(await call(runAction("dispatch", paidDispatchId, "cancel", undefined, {}, admin)), 409);
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: paidDispatchId } })).status, "DISPATCHED");
    assert.equal(await currentBalance(item.id, fg.id, prisma), stockBeforeDispatchCancel);
    assert.equal(await prisma.journalEntry.count(), journalsBeforeDispatchCancel);

    const { tallyVouchers } = await import("../src/server/api/reports");
    const tallyResponse = await tallyVouchers(new NextRequest("http://localhost/api/reports/tally-vouchers?from=2026-12-20&to=2026-12-20"), admin);
    assert.equal(tallyResponse.status, 200);
    const tallyXml = await tallyResponse.text();
    assert.equal(tallyXml.match(/<VOUCHER VCHTYPE="Sales Invoice"/g)?.length, 1);
    assert.equal(tallyXml.match(/<VOUCHER VCHTYPE="Credit Note"/g)?.length, 2);
    const creditVouchers = tallyXml.split('<VOUCHER VCHTYPE="Credit Note"').slice(1);
    const paidReturns = await prisma.salesReturn.findMany({ where: { id: { in: [paidReturnId, finalPaidReturnId] } }, orderBy: { id: "asc" } });
    const linkedNotes = await prisma.creditDebitNote.findMany({ where: { salesReturnId: { in: [paidReturnId, finalPaidReturnId] } } });
    for (const [index, ret] of paidReturns.entries()) {
      const voucher = creditVouchers[index];
      assert.ok(voucher.includes(`<VOUCHERNUMBER>${ret.number}</VOUCHERNUMBER>`));
      assert.ok(voucher.includes(`<REFERENCE>${paidInvoice.number}</REFERENCE>`));
      assert.ok(voucher.includes("<LEDGERNAME>Sales Account</LEDGERNAME>"));
      assert.ok(voucher.includes("<AMOUNT>50</AMOUNT>"));
      assert.ok(voucher.includes("<LEDGERNAME>Output CGST</LEDGERNAME>"));
      assert.ok(voucher.includes("<AMOUNT>4.5</AMOUNT>"));
      assert.ok(voucher.includes("<AMOUNT>-59</AMOUNT>"));
    }
    for (const note of linkedNotes) {
      assert.equal(tallyXml.includes(`<VOUCHERNUMBER>${note.number}</VOUCHERNUMBER>`), false, "linked notes must not duplicate return vouchers");
    }

    const undispatchedInvoice = await prisma.salesInvoice.create({
      data: {
        number: "INV-NO-DISPATCH", date: paidDate, partyId: customer.id, status: "ISSUED", subtotal: 100, cgst: 9, sgst: 9, total: 118,
        lines: { create: { itemId: item.id, description: "Not dispatched", qty: 1, rate: 100, gstRate: 18, amount: 100 } },
      },
      include: { lines: true },
    });
    const returnsBeforeNoDispatch = await prisma.salesReturn.count();
    const stockBeforeNoDispatch = await currentBalance(item.id, fg.id, prisma);
    rejected(await call(createDoc("sales-returns", {
      invoiceId: undispatchedInvoice.id, date: paidDate,
      lines: [{ invoiceLineId: undispatchedInvoice.lines[0].id, itemId: item.id, qty: 1 }],
    }, admin)), 409);
    assert.equal(await prisma.salesReturn.count(), returnsBeforeNoDispatch);
    assert.equal(await currentBalance(item.id, fg.id, prisma), stockBeforeNoDispatch);
    assert.equal(await prisma.journalEntry.count(), journalsBeforeDispatchCancel);

    const paidReturnJournals = await prisma.journalEntry.findMany({
      where: { narration: { contains: paidInvoice.number } }, include: { lines: true },
    });
    assert.equal(paidReturnJournals.length, 1);
    for (const journal of await prisma.journalEntry.findMany({ include: { lines: true } })) {
      assert.equal(Number(journal.totalDebit), Number(journal.totalCredit), journal.narration ?? "journal");
    }
  } finally {
    await db.cleanup();
  }
});

