import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DbClient } from "../src/lib/db";
import {
  invoiceLineSplit,
  isCustomerOutwardCreditNote,
  isIsoDateOnly,
  isPrivateTallyHost,
  periodBounds,
  tallyStockItemName,
  xmlEscape,
} from "../src/lib/gst-tally";
import { computeTaxTotals, computeTotals } from "../src/lib/tax";
import { amountInWords, rupeesInWords } from "../src/lib/words";
import {
  distributeAcrossLines,
  noteJournalLines,
  recalcInvoiceStatus,
  sumQtyByItem,
} from "../src/server/api/helpers";

describe("GST tax calculation", () => {
  it("splits intra-state tax evenly and charges IGST for inter-state", () => {
    const intra = computeTaxTotals([{ amount: 1000, gstRate: 18 }], true);
    assert.deepEqual(intra, { subtotal: 1000, discount: 0, cgst: 90, sgst: 90, igst: 0, total: 1180 });

    const inter = computeTaxTotals([{ amount: 1000, gstRate: 18 }], false);
    assert.deepEqual(inter, { subtotal: 1000, discount: 0, cgst: 0, sgst: 0, igst: 180, total: 1180 });
  });

  it("pro-rates header discount before GST across mixed rates and clamps overshoot", () => {
    const mixed = computeTaxTotals(
      [
        { amount: 100, gstRate: 12 },
        { amount: 300, gstRate: 18 },
      ],
      true,
      40, // 10% header discount -> taxable 90 @ 12% (10.80) + 270 @ 18% (48.60) = 59.40
    );
    assert.equal(mixed.subtotal, 400);
    assert.equal(mixed.discount, 40);
    assert.equal(mixed.cgst, 29.7);
    assert.equal(mixed.sgst, 29.7);
    assert.equal(mixed.total, 419.4);

    const clamped = computeTaxTotals([{ amount: 100, gstRate: 18 }], false, 999);
    assert.equal(clamped.discount, 100);
    assert.equal(clamped.igst, 0);
    assert.equal(clamped.total, 0);
  });

  it("resolves party/company state code via computeTotals", async () => {
    const db = {
      party: { findUnique: async () => ({ stateCode: 24 }) },
      company: { findFirst: async () => ({ stateCode: 27 }) },
    } as unknown as DbClient;
    const res = await computeTotals(1, [{ amount: 500, gstRate: 18 }], 0, db);
    assert.equal(res.igst, 90);
    assert.equal(res.cgst, 0);
  });
});

describe("Indian currency words", () => {
  it("handles zero, negatives, paise carry-over, lakhs, crores, and >100 crore", () => {
    assert.equal(amountInWords(0), "Zero");
    assert.equal(rupeesInWords(0), "Rupees Zero Only");
    assert.equal(rupeesInWords(Number.NaN), "Rupees Zero Only");
    assert.equal(rupeesInWords(-250.5), "Minus Rupees Two Hundred Fifty and Fifty Paise Only");
    assert.equal(rupeesInWords(99.999), "Rupees One Hundred Only");
    assert.equal(rupeesInWords(102500), "Rupees One Lakh Two Thousand Five Hundred Only");
    assert.equal(amountInWords(1_250_000_000), "One Hundred Twenty Five Crore");
  });
});

describe("GST returns & Tally helpers", () => {
  it("parses YYYY-MM and MMYYYY periods without inverting month/year", () => {
    const iso = periodBounds("2026-12");
    assert.equal(iso.fp, "122026");
    assert.equal(iso.start.getFullYear(), 2026);
    assert.equal(iso.start.getMonth(), 11);
    assert.equal(iso.end.getDate(), 31);

    const compact = periodBounds("042026");
    assert.equal(compact.fp, "042026");
    assert.equal(isIsoDateOnly("2026-12-17"), true);
    assert.equal(isIsoDateOnly("17-12-2026"), false);
  });

  it("allocates mixed-rate GST proportionally so line sums equal header totals", () => {
    const splits = invoiceLineSplit({
      subtotal: 400,
      discount: 40,
      cgst: 29.7,
      sgst: 29.7,
      igst: 0,
      lines: [
        { amount: 100, gstRate: 12, qty: 1, item: { code: "A", hsnCode: "7307", uom: { code: "PCS" } } },
        { amount: 300, gstRate: 18, qty: 3, item: { code: "B", hsnCode: "8483", uom: { code: "PCS" } } },
      ],
    });
    assert.equal(splits[0].txval, 90);
    assert.equal(splits[0].camt, 5.4);
    assert.equal(splits[1].txval, 270);
    assert.equal(splits[1].camt, 24.3);
    assert.equal(splits.reduce((s, l) => s + l.txval, 0), 360);
    assert.equal(Math.round(splits.reduce((s, l) => s + l.camt, 0) * 100) / 100, 29.7);
  });

  it("excludes supplier-side and non-posted credit notes from outward GST", () => {
    assert.equal(
      isCustomerOutwardCreditNote({ kind: "CREDIT", status: "POSTED", refType: "JOBWORK", party: { type: "SUPPLIER" } }),
      false,
    );
    assert.equal(
      isCustomerOutwardCreditNote({ kind: "CREDIT", status: "POSTED", refType: "VENDOR_BILL", party: { type: "BOTH" } }),
      false,
    );
    assert.equal(
      isCustomerOutwardCreditNote({ kind: "CREDIT", status: "POSTED", refType: "INVOICE", party: { type: "BOTH" } }),
      true,
    );
    assert.equal(
      isCustomerOutwardCreditNote({ kind: "CREDIT", status: "DRAFT", refType: "INVOICE", party: { type: "CUSTOMER" } }),
      false,
    );
    assert.equal(
      isCustomerOutwardCreditNote({ kind: "DEBIT", status: "POSTED", refType: "INVOICE", party: { type: "CUSTOMER" } }),
      false,
    );
  });

  it("escapes XML, normalizes Tally item names, and allows only private/loopback hosts", () => {
    assert.equal(xmlEscape(`A & B <"C"> 'D'`), "A &amp; B &lt;&quot;C&quot;&gt; &apos;D&apos;");
    assert.equal(tallyStockItemName({ code: "RB-20", name: "Round Bar" }), "RB-20");
    assert.equal(tallyStockItemName({ code: null, name: "Round Bar" }), "Round Bar");
    assert.equal(tallyStockItemName(null, "Fallback"), "Fallback");

    assert.equal(isPrivateTallyHost("127.0.0.1"), true);
    assert.equal(isPrivateTallyHost("localhost"), true);
    assert.equal(isPrivateTallyHost("192.168.1.20"), true);
    assert.equal(isPrivateTallyHost("10.0.0.5"), true);
    assert.equal(isPrivateTallyHost("172.16.0.1"), true);
    assert.equal(isPrivateTallyHost("[::1]"), true);
    assert.equal(isPrivateTallyHost("::ffff:192.168.1.9"), true);
    assert.equal(isPrivateTallyHost("172.32.0.1"), false);
    assert.equal(isPrivateTallyHost("169.254.169.254"), false);
    assert.equal(isPrivateTallyHost("8.8.8.8"), false);
    assert.equal(isPrivateTallyHost("tally.example.com"), false);
  });
});

describe("API document helpers", () => {
  it("builds balanced credit/debit note journal lines for customer and supplier", () => {
    for (const kind of ["CREDIT", "DEBIT"] as const) {
      for (const isSupplier of [true, false]) {
        const lines = noteJournalLines(kind, isSupplier, 125.5);
        const dr = lines.reduce((s, l) => s + (l.debit ?? 0), 0);
        const cr = lines.reduce((s, l) => s + (l.credit ?? 0), 0);
        assert.equal(dr, 125.5);
        assert.equal(cr, 125.5);
      }
    }
  });

  it("distributes qty across duplicate item lines without over-allocating", () => {
    const alloc = distributeAcrossLines(
      [
        { id: 1, capacity: 10 },
        { id: 2, capacity: 15 },
        { id: 3, capacity: 20 },
      ],
      18,
    );
    assert.deepEqual(alloc, [
      { id: 1, delta: 10 },
      { id: 2, delta: 8 },
    ]);
    const summed = sumQtyByItem([
      { itemId: 5, qty: 2.5 },
      { itemId: 5, qty: 1.25 },
      { itemId: 9, qty: 4 },
    ]);
    assert.equal(summed.get(5), 3.75);
    assert.equal(summed.get(9), 4);
  });

  it("recalculates invoice status across payments, returns and overdue balances", async () => {
    let updated: { amountPaid: number; amountReturned: number; amountCredited: number; status: string } | null = null;
    const makeDb = (total: number, paid: number, dueDate: Date, returned = 0, notes: { kind: string; amount: number }[] = []) =>
      ({
        creditDebitNote: { findMany: async () => notes },
        salesInvoice: {
          findUnique: async () => ({
            total,
            status: "ISSUED",
            dueDate,
            amountPaid: paid,
            amountReturned: returned,
            payments: paid > 0 ? [{ amount: paid }] : [],
            salesReturns: returned > 0 ? [{ total: returned }] : [],
          }),
          updateMany: async ({ data }: { data: { amountPaid: number; amountReturned: number; amountCredited: number; status: string } }) => {
            updated = data;
            return { count: 1 };
          },
        },
      }) as unknown as DbClient;

    await recalcInvoiceStatus(1, makeDb(100, 100, new Date(Date.now() + 86_400_000)));
    assert.deepEqual(updated, { amountPaid: 100, amountReturned: 0, amountCredited: 0, status: "PAID" });

    await recalcInvoiceStatus(1, makeDb(100, 40, new Date(Date.now() + 86_400_000)));
    assert.deepEqual(updated, { amountPaid: 40, amountReturned: 0, amountCredited: 0, status: "PARTIALLY_PAID" });

    await recalcInvoiceStatus(1, makeDb(100, 0, new Date(Date.now() - 86_400_000)));
    assert.deepEqual(updated, { amountPaid: 0, amountReturned: 0, amountCredited: 0, status: "OVERDUE" });

    await recalcInvoiceStatus(1, makeDb(100, 0, new Date(Date.now() + 86_400_000), 40));
    assert.deepEqual(updated, { amountPaid: 0, amountReturned: 40, amountCredited: 0, status: "PARTIALLY_RETURNED" });

    await recalcInvoiceStatus(1, makeDb(100, 60, new Date(Date.now() + 86_400_000), 40));
    assert.deepEqual(updated, { amountPaid: 60, amountReturned: 40, amountCredited: 0, status: "PAID" });

    await recalcInvoiceStatus(1, makeDb(100, 100, new Date(Date.now() + 86_400_000), 100));
    assert.deepEqual(updated, { amountPaid: 100, amountReturned: 100, amountCredited: 0, status: "RETURNED" });

    // Invoice-linked credit notes (net of debit notes) reduce what must be paid.
    await recalcInvoiceStatus(1, makeDb(100, 70, new Date(Date.now() + 86_400_000), 0, [{ kind: "CREDIT", amount: 40 }, { kind: "DEBIT", amount: 10 }]));
    assert.deepEqual(updated, { amountPaid: 70, amountReturned: 0, amountCredited: 30, status: "PAID" });
    await recalcInvoiceStatus(1, makeDb(100, 50, new Date(Date.now() + 86_400_000), 0, [{ kind: "CREDIT", amount: 40 }, { kind: "DEBIT", amount: 10 }]));
    assert.deepEqual(updated, { amountPaid: 50, amountReturned: 0, amountCredited: 30, status: "PARTIALLY_PAID" });

    // Due today (IST business day) is not overdue yet; due yesterday is.
    const { businessDay } = await import("../src/lib/format");
    await recalcInvoiceStatus(1, makeDb(100, 0, businessDay()));
    assert.deepEqual(updated, { amountPaid: 0, amountReturned: 0, amountCredited: 0, status: "ISSUED" });
    await recalcInvoiceStatus(1, makeDb(100, 0, new Date(businessDay().getTime() - 86_400_000)));
    assert.deepEqual(updated, { amountPaid: 0, amountReturned: 0, amountCredited: 0, status: "OVERDUE" });
  });
});
