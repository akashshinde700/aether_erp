import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";
import { vendorBillOutstanding } from "../src/lib/vendorBill";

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
    ["4100", "Sales", "INCOME"], ["5100", "Purchases", "EXPENSE"], ["5790", "Round Off", "INCOME"],
  ] as const) await prisma.account.create({ data: { code, name, type } });
}

it("purchase returns use GRN snapshots and distinguish billed from unbilled tax reversal", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { createCreditDebitNote } = await import("../src/server/api/misc");
    const { currentBalance } = await import("../src/lib/stock");
    await createAccounts(prisma);
    const supplier = await prisma.party.create({ data: { code: "RET-SUP", name: "Return Supplier", type: "SUPPLIER", stateCode: 27 } });
    const item = await prisma.item.create({ data: { code: "RET-RAW", name: "Return raw material", type: "RAW_MATERIAL", gstRate: 18, purchaseRate: 50 } });
    const rm = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material" } });
    const alternate = await prisma.warehouse.create({ data: { code: "WH-ALT", name: "Alternate source" } });
    const date = new Date("2026-12-18T09:00:00.000Z");
    const returnDate = new Date("2026-12-19T09:00:00.000Z");

    async function acceptedGrn(number: string, warehouseId: number) {
      const grn = await prisma.gRN.create({
        data: {
          number, date, partyId: supplier.id, status: "ACCEPTED",
          lines: { create: { itemId: item.id, qty: 10, qtyAccepted: 10, rate: 50, warehouseId, gstRate: 18, intraState: true } },
        },
        include: { lines: true },
      });
      await prisma.stockLedger.create({
        data: { itemId: item.id, warehouseId, date, refType: "GRN", refId: grn.id, refNo: number, qtyIn: 10, balance: 10 },
      });
      return grn;
    }

    const unbilled = await acceptedGrn("GRN-RET-UNBILLED", alternate.id);
    const firstResult = ok(await call(createDoc("purchase-returns", {
      grnId: unbilled.id, date: returnDate,
      lines: [{ grnLineId: unbilled.lines[0].id, itemId: item.id, qty: 4, rate: 1, gstRate: 0, warehouseId: rm.id }],
    }, admin)));
    const firstId = Number(firstResult.id);
    const first = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: firstId }, include: { lines: true } });
    assert.equal(Number(first.lines[0].rate), 50);
    assert.equal(Number(first.lines[0].gstRate), 18);
    assert.equal(first.lines[0].warehouseId, alternate.id);
    assert.equal(Number(first.total), 236);
    ok(await call(runAction("purchase-returns", firstId, "process", undefined, {}, admin)));
    assert.equal(await currentBalance(item.id, alternate.id, prisma), 6);
    assert.equal(await currentBalance(item.id, rm.id, prisma), 0);

    const secondResult = ok(await call(createDoc("purchase-returns", {
      grnId: unbilled.id, date: returnDate,
      lines: [{ grnLineId: unbilled.lines[0].id, itemId: item.id, qty: 6, rate: 999 }],
    }, admin)));
    const secondId = Number(secondResult.id);
    ok(await call(runAction("purchase-returns", secondId, "process", undefined, {}, admin)));
    assert.equal(await currentBalance(item.id, alternate.id, prisma), 0);
    rejected(await call(createDoc("purchase-returns", {
      grnId: unbilled.id, date: returnDate,
      lines: [{ grnLineId: unbilled.lines[0].id, itemId: item.id, qty: 1 }],
    }, admin)), 422);
    rejected(await call(createCreditDebitNote({
      kind: "CREDIT", partyId: supplier.id, refType: "PURCHASE_RETURN", refId: firstId, amount: Number(first.total),
    }, admin)), 409);

    // Narrations use return numbers; inspect all current journals by their lines.
    const allAfterUnbilled = await prisma.journalEntry.findMany({ include: { lines: { include: { account: true } } } });
    assert.equal(allAfterUnbilled.length, 2);
    for (const journal of allAfterUnbilled) {
      assert.equal(Number(journal.totalDebit), Number(journal.totalCredit));
      assert.equal(journal.lines.some((line) => line.account.code === "1305"), false, "unbilled returns do not recognize input GST");
    }

    const billed = await acceptedGrn("GRN-RET-BILLED", rm.id);
    await prisma.vendorBill.create({
      data: { number: "VB-RET-BILLED", date, grnId: billed.id, partyId: supplier.id, status: "POSTED", subtotal: 500, gstTotal: 90, total: 590 },
    });
    const billedResult = ok(await call(createDoc("purchase-returns", {
      grnId: billed.id, date: returnDate,
      lines: [{ grnLineId: billed.lines[0].id, itemId: item.id, qty: 2 }],
    }, admin)));
    const billedId = Number(billedResult.id);
    const billedReturn = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: billedId } });
    assert.equal(Number(billedReturn.total), 118);
    ok(await call(runAction("purchase-returns", billedId, "process", undefined, {}, admin)));
    const billedJournal = await prisma.journalEntry.findFirstOrThrow({
      where: { narration: { contains: billedReturn.number } },
      include: { lines: { include: { account: true } } },
    });
    assert.equal(Number(billedJournal.totalDebit), 118);
    assert.equal(Number(billedJournal.totalCredit), 118);
    assert.equal(Number(billedJournal.lines.find((line) => line.account.code === "2100")?.debit), 118);
    assert.equal(Number(billedJournal.lines.find((line) => line.account.code === "1300")?.credit), 100);
    assert.equal(Number(billedJournal.lines.find((line) => line.account.code === "1305")?.credit), 18);
    assert.equal(await prisma.creditDebitNote.count({ where: { refType: "PURCHASE_RETURN" } }), 3);

    const billedBill = await prisma.vendorBill.findFirstOrThrow({ where: { grnId: billed.id } });
    assert.equal(billedReturn.vendorBillId, billedBill.id);
    assert.equal(Number(billedBill.amountReturned), 118);
    assert.equal(billedBill.status, "PARTIALLY_RETURNED");
    assert.equal(vendorBillOutstanding(billedBill), 472);
    const journalsBeforeBillCancel = await prisma.journalEntry.count();
    rejected(await call(runAction("vendor-bills", billedBill.id, "cancel", undefined, {}, admin)), 409);
    const afterBillCancel = await prisma.vendorBill.findUniqueOrThrow({ where: { id: billedBill.id } });
    assert.equal(afterBillCancel.status, "PARTIALLY_RETURNED");
    assert.equal(Number(afterBillCancel.amountReturned), 118);
    assert.equal(await prisma.journalEntry.count(), journalsBeforeBillCancel);
    rejected(await call(runAction("vendor-bills", billedBill.id, "pay", undefined, { amount: 473, mode: "BANK" }, admin)), 400);
    ok(await call(runAction("vendor-bills", billedBill.id, "pay", undefined, { amount: 472, mode: "BANK" }, admin)));
    const paidBill = await prisma.vendorBill.findUniqueOrThrow({ where: { id: billedBill.id } });
    assert.equal(paidBill.status, "PAID");
    assert.equal(vendorBillOutstanding(paidBill), 0);
    rejected(await call(runAction("vendor-bills", billedBill.id, "pay", undefined, { amount: 0.01, mode: "BANK" }, admin)), 409);

    // A return processed before billing initially clears GRN accrual only. Posting
    // the bill must link it and reconcile tax/creditors without another stock OUT.
    const lateWarehouse = await prisma.warehouse.create({ data: { code: "WH-LATE", name: "Late bill source" } });
    const late = await acceptedGrn("GRN-RET-LATE-BILL", lateWarehouse.id);
    const { postJournal } = await import("../src/lib/journal");
    await postJournal(date, `Goods receipt ${late.number} accepted`, [
      { accountCode: "1300", debit: 500 }, { accountCode: "2110", credit: 500 },
    ], prisma);
    const lateResult = ok(await call(createDoc("purchase-returns", {
      grnId: late.id, date: returnDate,
      lines: [{ grnLineId: late.lines[0].id, itemId: item.id, qty: 3 }],
    }, admin)));
    const lateId = Number(lateResult.id);
    ok(await call(runAction("purchase-returns", lateId, "process", undefined, {}, admin)));
    const lateReturn = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: lateId } });
    assert.equal(lateReturn.vendorBillId, null);
    const lateBill = await prisma.vendorBill.create({
      data: { number: "VB-RET-LATE", date, grnId: late.id, partyId: supplier.id, status: "DRAFT", subtotal: 500, gstTotal: 90, total: 590 },
    });
    ok(await call(runAction("vendor-bills", lateBill.id, "post", undefined, {}, admin)));
    const reconciledReturn = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: lateId } });
    const reconciledBill = await prisma.vendorBill.findUniqueOrThrow({ where: { id: lateBill.id } });
    assert.equal(reconciledReturn.vendorBillId, lateBill.id);
    assert.equal(Number(reconciledBill.amountReturned), 177);
    assert.equal(reconciledBill.status, "PARTIALLY_RETURNED");
    assert.equal(vendorBillOutstanding(reconciledBill), 413);

    const relatedJournals = await prisma.journalEntry.findMany({
      where: { narration: { in: [
        `Goods receipt ${late.number} accepted`,
        `Purchase return ${lateReturn.number} processed`,
        `Vendor bill ${lateBill.number} posted`,
        `Purchase return ${lateReturn.number} billed reconciliation`,
      ] } },
      include: { lines: { include: { account: true } } },
    });
    assert.equal(relatedJournals.length, 4);
    const netByAccount = new Map<string, number>();
    for (const journal of relatedJournals) {
      assert.equal(Number(journal.totalDebit), Number(journal.totalCredit), journal.narration ?? "journal");
      for (const line of journal.lines) {
        const code = line.account.code;
        netByAccount.set(code, Math.round(((netByAccount.get(code) ?? 0) + Number(line.debit) - Number(line.credit)) * 100) / 100);
      }
    }
    assert.equal(netByAccount.get("1300"), 350, "only the original return moves stock");
    assert.equal(netByAccount.get("2110"), 0);
    assert.equal(netByAccount.get("1305"), 63);
    assert.equal(netByAccount.get("2100"), -413);
    assert.equal(netByAccount.get("5100"), 0);
    assert.equal(await prisma.creditDebitNote.count({ where: { refType: "PURCHASE_RETURN" } }), 4);

    const duplicateGrn = await prisma.gRN.create({
      data: {
        number: "GRN-DUPLICATE", date, partyId: supplier.id, status: "ACCEPTED",
        lines: { create: [
          { itemId: item.id, qty: 2, qtyAccepted: 2, rate: 50, gstRate: 18, intraState: true, warehouseId: rm.id },
          { itemId: item.id, qty: 2, qtyAccepted: 2, rate: 75, gstRate: 18, intraState: true, warehouseId: rm.id },
        ] },
      },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    rejected(await call(createDoc("purchase-returns", {
      grnId: duplicateGrn.id, date: returnDate, lines: [{ itemId: item.id, qty: 1 }],
    }, admin)), 422);
    const duplicateB = ok(await call(createDoc("purchase-returns", {
      grnId: duplicateGrn.id, date: returnDate,
      lines: [{ grnLineId: duplicateGrn.lines[1].id, itemId: item.id, qty: 1, rate: 1 }],
    }, admin)));
    const duplicateBRow = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: Number(duplicateB.id) }, include: { lines: true } });
    assert.equal(Number(duplicateBRow.lines[0].rate), 75);
    rejected(await call(createDoc("purchase-returns", {
      grnId: duplicateGrn.id, date: returnDate,
      lines: [{ grnLineId: duplicateGrn.lines[1].id, itemId: item.id, qty: 2 }],
    }, admin)), 422);
    const duplicateA = ok(await call(createDoc("purchase-returns", {
      grnId: duplicateGrn.id, date: returnDate,
      lines: [{ grnLineId: duplicateGrn.lines[0].id, itemId: item.id, qty: 1 }],
    }, admin)));
    const duplicateARow = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: Number(duplicateA.id) }, include: { lines: true } });
    assert.equal(Number(duplicateARow.lines[0].rate), 50);
    assert.equal(duplicateARow.lines[0].grnLineId, duplicateGrn.lines[0].id);

    await prisma.purchaseReturn.create({
      data: {
        number: "PR-STALE-COMPETING", date: returnDate, grnId: duplicateGrn.id, partyId: supplier.id,
        status: "PROCESSED", subtotal: 150, cgst: 13.5, sgst: 13.5, total: 177,
        lines: { create: {
          itemId: item.id, qty: 2, rate: 75, gstRate: 18, amount: 150,
          grnLineId: duplicateGrn.lines[1].id, warehouseId: rm.id,
        } },
      },
    });
    const stockBeforeStaleReject = await currentBalance(item.id, rm.id, prisma);
    const journalsBeforeStaleReject = await prisma.journalEntry.count();
    rejected(await call(runAction("purchase-returns", Number(duplicateB.id), "process", undefined, {}, admin)), 422);
    assert.equal((await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: Number(duplicateB.id) } })).status, "DRAFT");
    assert.equal(await currentBalance(item.id, rm.id, prisma), stockBeforeStaleReject);
    assert.equal(await prisma.journalEntry.count(), journalsBeforeStaleReject);
  } finally {
    await db.cleanup();
  }
});
