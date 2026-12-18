import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "../src/lib/api";
import type { DbClient } from "../src/lib/db";
import {
  ACC,
  autoJournalGrn,
  autoJournalInvoice,
  autoJournalPayment,
  autoJournalPurchaseReturn,
  autoJournalVendorBill,
  autoJournalVendorBillCancel,
  postJournal,
} from "../src/lib/journal";
import { nextNumber } from "../src/lib/numbering";
import { postMovement } from "../src/lib/stock";

type CreatedJournal = {
  number: string;
  totalDebit: number;
  totalCredit: number;
  lines: { accountId: number; debit: number; credit: number }[];
};

function mockLedgerDb() {
  const accounts = new Map<string, { id: number; code: string; isGroup: boolean; isActive: boolean }>([
    [ACC.Cash, { id: 1, code: ACC.Cash, isGroup: false, isActive: true }],
    [ACC.Debtors, { id: 2, code: ACC.Debtors, isGroup: false, isActive: true }],
    [ACC.Bank, { id: 3, code: ACC.Bank, isGroup: false, isActive: true }],
    [ACC.Stock, { id: 4, code: ACC.Stock, isGroup: false, isActive: true }],
    [ACC.InputGST, { id: 5, code: ACC.InputGST, isGroup: false, isActive: true }],
    [ACC.Creditors, { id: 6, code: ACC.Creditors, isGroup: false, isActive: true }],
    [ACC.GrnClearing, { id: 7, code: ACC.GrnClearing, isGroup: false, isActive: true }],
    [ACC.OutputCGST, { id: 8, code: ACC.OutputCGST, isGroup: false, isActive: true }],
    [ACC.OutputSGST, { id: 9, code: ACC.OutputSGST, isGroup: false, isActive: true }],
    [ACC.OutputIGST, { id: 10, code: ACC.OutputIGST, isGroup: false, isActive: true }],
    [ACC.Sales, { id: 11, code: ACC.Sales, isGroup: false, isActive: true }],
    [ACC.Purchases, { id: 12, code: ACC.Purchases, isGroup: false, isActive: true }],
    [ACC.RoundOff, { id: 13, code: ACC.RoundOff, isGroup: false, isActive: true }],
    ["1000", { id: 99, code: "1000", isGroup: true, isActive: true }],
  ]);
  const seqs = new Map<string, number>();
  const journals: CreatedJournal[] = [];

  const codeById = (id: number) => [...accounts.values()].find((a) => a.id === id)?.code;

  const db = {
    account: {
      findUnique: async ({ where }: { where: { code: string } }) => accounts.get(where.code) ?? null,
    },
    numberSequence: {
      upsert: async ({ where }: { where: { key: string } }) => {
        const next = (seqs.get(where.key) ?? 0) + 1;
        seqs.set(where.key, next);
        return { key: where.key, current: next };
      },
    },
    journalEntry: {
      create: async ({
        data,
      }: {
        data: {
          number: string;
          totalDebit: number;
          totalCredit: number;
          lines: { create: { accountId: number; debit: number; credit: number }[] };
        };
      }) => {
        const entry: CreatedJournal = {
          number: data.number,
          totalDebit: data.totalDebit,
          totalCredit: data.totalCredit,
          lines: data.lines.create,
        };
        journals.push(entry);
        return entry;
      },
    },
  } as unknown as DbClient;

  return { db, journals, codeById };
}

type StockRow = {
  id: number;
  itemId: number;
  warehouseId: number;
  date: Date;
  qtyIn: number;
  qtyOut: number;
  balance: number;
};

function mockStockDb() {
  const rows: StockRow[] = [];
  let seq = 0;
  const sortDesc = (a: StockRow, b: StockRow) => b.date.getTime() - a.date.getTime() || b.id - a.id;
  const sortAsc = (a: StockRow, b: StockRow) => a.date.getTime() - b.date.getTime() || a.id - b.id;

  const db = {
    item: { findUnique: async () => ({ code: "RB-20" }) },
    stockLedger: {
      findFirst: async ({ where }: { where: { itemId: number; warehouseId: number; date?: { lte?: Date } } }) => {
        const filtered = rows
          .filter((r) => r.itemId === where.itemId && r.warehouseId === where.warehouseId)
          .filter((r) => (where.date?.lte ? r.date.getTime() <= where.date.lte.getTime() : true))
          .sort(sortDesc);
        return filtered[0] ?? null;
      },
      findMany: async ({ where }: { where: { itemId: number; warehouseId: number; date?: { gt?: Date } } }) =>
        rows
          .filter((r) => r.itemId === where.itemId && r.warehouseId === where.warehouseId)
          .filter((r) => (where.date?.gt ? r.date.getTime() > where.date.gt.getTime() : true))
          .sort(sortAsc),
      create: async ({ data }: { data: Omit<StockRow, "id"> }) => {
        seq += 1;
        const row: StockRow = { id: seq, ...data };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: number }; data: { balance: number } }) => {
        const row = rows.find((r) => r.id === where.id);
        if (!row) throw new Error("missing row");
        row.balance = data.balance;
        return row;
      },
    },
  } as unknown as DbClient;

  return { db, rows, sorted: () => [...rows].sort(sortAsc) };
}

describe("double-entry journal invariants", () => {
  it("rejects unbalanced, single-line, group-account, and missing-account journals", async () => {
    const { db } = mockLedgerDb();
    await assert.rejects(
      () => postJournal(new Date(), "bad", [{ accountCode: ACC.Cash, debit: 100 }, { accountCode: ACC.Sales, credit: 90 }], db),
      (e: unknown) => e instanceof HttpError && e.status === 422,
    );
    await assert.rejects(
      () => postJournal(new Date(), "one", [{ accountCode: ACC.Cash, debit: 100 }], db),
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );
    await assert.rejects(
      () => postJournal(new Date(), "group", [{ accountCode: "1000", debit: 50 }, { accountCode: ACC.Sales, credit: 50 }], db),
      (e: unknown) => e instanceof HttpError && e.status === 422,
    );
    await assert.rejects(
      () => postJournal(new Date(), "missing", [{ accountCode: "9999", debit: 50 }, { accountCode: ACC.Sales, credit: 50 }], db),
      (e: unknown) => e instanceof HttpError && e.status === 500,
    );
  });

  it("clears GRN accrual (2110) without double-counting stock or creditors on vendor bill", async () => {
    const { db, journals, codeById } = mockLedgerDb();
    const now = new Date("2026-12-01");

    await autoJournalGrn({ number: "GRN-26-00001", date: now, subtotal: 1000 }, db);
    assert.deepEqual(
      journals[0].lines.map((l) => [codeById(l.accountId), l.debit, l.credit]),
      [
        [ACC.Stock, 1000, 0],
        [ACC.GrnClearing, 0, 1000],
      ],
    );

    await autoJournalVendorBill(
      { number: "VB-26-00001", date: now, subtotal: 1050, gstTotal: 189, total: 1239, grnSubtotal: 1000 },
      db,
    );
    assert.deepEqual(
      journals[1].lines.map((l) => [codeById(l.accountId), l.debit, l.credit]),
      [
        [ACC.GrnClearing, 1000, 0],
        [ACC.Purchases, 50, 0],
        [ACC.InputGST, 189, 0],
        [ACC.Creditors, 0, 1239],
      ],
    );

    // Net balance on GRN Clearing (2110) after GRN + Vendor Bill is 0
    const allLines = journals.flatMap((j) => j.lines);
    const clearingNet = allLines
      .filter((l) => codeById(l.accountId) === ACC.GrnClearing)
      .reduce((s, l) => s + l.debit - l.credit, 0);
    assert.equal(clearingNet, 0);

    // Cancelling the vendor bill nets 2100/1305/5100 back to zero and restores 2110
    await autoJournalVendorBillCancel(
      { number: "VB-26-00001", date: now, subtotal: 1050, gstTotal: 189, total: 1239, grnSubtotal: 1000 },
      db,
    );
    const creditorsNet = journals
      .flatMap((j) => j.lines)
      .filter((l) => codeById(l.accountId) === ACC.Creditors)
      .reduce((s, l) => s + l.debit - l.credit, 0);
    assert.equal(creditorsNet, 0);
  });

  it("posts invoice discount/roundOff, cash vs bank payments, and unbilled purchase returns", async () => {
    const { db, journals, codeById } = mockLedgerDb();
    const now = new Date("2026-12-10");

    await autoJournalInvoice(
      { number: "INV-26-00001", date: now, subtotal: 100, discount: 10, cgst: 8.1, sgst: 8.1, igst: 0, roundOff: -0.2, total: 106 },
      db,
    );
    assert.equal(journals[0].totalDebit, 106.2);
    assert.equal(journals[0].totalCredit, 106.2);
    assert.ok(journals[0].lines.some((l) => codeById(l.accountId) === ACC.RoundOff && l.debit === 0.2));

    await autoJournalPayment({ number: "PAY-1", date: now, direction: "RECEIPT", amount: 50, mode: "CASH" }, db);
    assert.ok(journals[1].lines.some((l) => codeById(l.accountId) === ACC.Cash && l.debit === 50));

    await autoJournalPayment({ number: "PAY-2", date: now, direction: "PAYMENT", amount: 75, mode: "UPI" }, db);
    assert.ok(journals[2].lines.some((l) => codeById(l.accountId) === ACC.Bank && l.credit === 75));

    await autoJournalPurchaseReturn(
      { number: "PR-1", date: now, subtotal: 200, cgst: 18, sgst: 18, igst: 0, total: 236, unbilledGrn: true },
      db,
    );
    assert.deepEqual(
      journals[3].lines.map((l) => [codeById(l.accountId), l.debit, l.credit]),
      [
        [ACC.GrnClearing, 200, 0],
        [ACC.Stock, 0, 200],
      ],
    );
  });
});

describe("stock ledger & sequential numbering", () => {
  it("tracks running balances, blocks overdrafts, and recalculates backdated rows safely", async () => {
    const { db, sorted } = mockStockDb();
    await postMovement({ itemId: 1, warehouseId: 1, date: new Date("2026-10-01"), refType: "OPENING", qtyIn: 100 }, db);
    await postMovement({ itemId: 1, warehouseId: 1, date: new Date("2026-10-10"), refType: "DISPATCH", qtyOut: 40 }, db);

    // Reject overdraft at tail
    await assert.rejects(
      () => postMovement({ itemId: 1, warehouseId: 1, date: new Date("2026-10-15"), refType: "DISPATCH", qtyOut: 61 }, db),
      (e: unknown) => e instanceof HttpError && e.status === 409,
    );

    // Reject zero/negative quantity
    await assert.rejects(
      () => postMovement({ itemId: 1, warehouseId: 1, date: new Date("2026-10-15"), refType: "ADJ", qtyIn: 0, qtyOut: 0 }, db),
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );

    // Backdated OUT of 25 on Oct 5 leaves 75 on Oct 5 and 35 on Oct 10
    await postMovement({ itemId: 1, warehouseId: 1, date: new Date("2026-10-05"), refType: "ISSUE", qtyOut: 25 }, db);
    assert.deepEqual(sorted().map((r) => r.balance), [100, 75, 35]);

    // Backdated OUT of 50 on Oct 6 would leave 25 on Oct 6, then -15 on Oct 10 -> rejected, untouched
    await assert.rejects(
      () => postMovement({ itemId: 1, warehouseId: 1, date: new Date("2026-10-06"), refType: "ISSUE", qtyOut: 50 }, db),
      (e: unknown) => e instanceof HttpError && e.status === 409,
    );
    assert.deepEqual(sorted().map((r) => r.balance), [100, 75, 35]);
  });

  it("generates unique sequential document numbers concurrently", async () => {
    const { db } = mockLedgerDb();
    const nums = await Promise.all(Array.from({ length: 10 }, () => nextNumber("INV", db)));
    assert.equal(new Set(nums).size, 10);
    assert.ok(nums.every((n) => /^INV-\d{2}-\d{5}$/.test(n)));
  });
});
