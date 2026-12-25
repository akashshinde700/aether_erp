import assert from "node:assert/strict";
import { it } from "node:test";
import {
  RFQ_ACTIONS,
  addDays,
  allocate,
  awardPremium,
  buildPoBody,
  checkAwardPicks,
  compareQuotes,
  groupBySupplier,
  isExpired,
  isManuallyRejected,
  netRate,
  priceQuote,
  quoteStatusAfterAward,
  rfqAllows,
  rfqStatusAfterQuotes,
  type CompareLine,
  type CompareQuote,
  type CompareQuoteLine,
  type RfqActionName,
  type RfqStatusName,
} from "../src/lib/rfq";

const near = (actual: number, expected: number, tolerance: number, label: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ≈${expected}, got ${actual}`);

it("landed cost: net rate, charge allocation in paise and GST on the landed amount", () => {
  assert.equal(netRate(100, 10), 90);
  assert.equal(netRate(57.5, 2.5), 56.0625);
  assert.equal(netRate(100, 150), 0, "discount is capped at 100%");
  assert.equal(netRate(100, -5), 100, "a negative discount is ignored");

  assert.deepEqual(allocate(100, [1, 1, 1]), [33.33, 33.33, 33.34], "the rounding remainder goes to the last line");
  assert.deepEqual(allocate(0.05, [1, 1, 1]), [0.02, 0.02, 0.01]);
  assert.deepEqual(allocate(10, [0, 5, 5]), [0, 5, 5], "zero-weight lines get nothing");
  assert.deepEqual(allocate(10, [5, 5, 0]), [5, 5, 0], "the remainder lands on the last positive weight");
  assert.deepEqual(allocate(0, [1, 2]), [0, 0]);
  assert.deepEqual(allocate(10, [0, 0]), [0, 0]);

  // Two plates, 2% discount, ₹450 freight split by line value.
  const p = priceQuote([
    { key: 1, qty: 10, rate: 60, discountPct: 2, gstRate: 18 },
    { key: 2, qty: 8, rate: 300, discountPct: 2, gstRate: 18 },
  ], 450, 0);
  assert.deepEqual(p.lines.map((l) => [l.netRate, l.amount, l.allocated, l.landedAmount, l.landedUnit, l.gstAmount]), [
    [58.8, 588, 90, 678, 67.8, 122.04],
    [294, 2352, 360, 2712, 339, 488.16],
  ]);
  assert.equal(p.subtotal, 2940);
  assert.equal(p.charges, 450);
  assert.equal(p.landedTotal, 3390);
  assert.equal(p.taxAmount, 610.2, "GST is shown separately (input credit)");
  assert.equal(p.totalInclGst, 4000.2);

  // Mixed GST rates: freight carries the GST rate of the goods it is allocated to.
  const mixed = priceQuote([
    { key: 1, qty: 1, rate: 1000, discountPct: 0, gstRate: 12 },
    { key: 2, qty: 1, rate: 1000, discountPct: 0, gstRate: 18 },
  ], 100, 100);
  assert.deepEqual(mixed.lines.map((l) => [l.allocated, l.landedUnit, l.gstAmount]), [[100, 1100, 132], [100, 1100, 198]]);
  assert.equal(mixed.charges, 200);
  assert.equal(mixed.taxAmount, 330);

  // Free samples (all rates 0): charges are split by quantity instead.
  const free = priceQuote([
    { key: 1, qty: 1, rate: 0, discountPct: 0, gstRate: 18 },
    { key: 2, qty: 3, rate: 0, discountPct: 0, gstRate: 18 },
  ], 100, 0);
  assert.deepEqual(free.lines.map((l) => [l.allocated, l.landedUnit]), [[25, 25], [75, 25]]);

  // The spec formula: rate × (1 − disc%) + (freight + other) × line value share ÷ qty.
  const lines = [
    { key: 1, qty: 13, rate: 123.45, discountPct: 7.5, gstRate: 18 },
    { key: 2, qty: 200, rate: 9.99, discountPct: 0, gstRate: 5 },
    { key: 3, qty: 2.5, rate: 4410, discountPct: 12.25, gstRate: 28 },
  ];
  const charges = 777.77 + 222.23;
  const values = lines.map((l) => l.qty * l.rate * (1 - l.discountPct / 100));
  const total = values.reduce((s, v) => s + v, 0);
  const priced = priceQuote(lines, 777.77, 222.23);
  priced.lines.forEach((l, i) => {
    const expected = lines[i].rate * (1 - lines[i].discountPct / 100) + (charges * values[i]) / total / lines[i].qty;
    near(l.landedUnit, expected, 0.01 / lines[i].qty + 0.0001, `line ${i + 1} landed unit`);
  });
  near(priced.lines.reduce((s, l) => s + l.allocated, 0), charges, 1e-9, "allocations add up to the charges exactly");
  assert.equal(priced.landedTotal, Math.round((priced.subtotal + charges) * 100) / 100);
});

/* A comparison fixture: three lines (the third is free text), five suppliers. */
const AS_OF = "2026-12-24";
const lines: CompareLine[] = [
  { id: 11, sequence: 1, itemId: 101, itemCode: "RM-A", description: "Round bar", qty: 10, uom: "KG", requiredBy: "2027-01-10" },
  { id: 12, sequence: 2, itemId: 102, itemCode: "RM-B", description: "Plate", qty: 5, uom: "KG", requiredBy: null },
  { id: 13, sequence: 3, itemId: null, itemCode: null, description: "Special gasket", qty: 1, uom: "NOS", requiredBy: null },
];
const ql = (rfqLineId: number, rate: number, extra: Partial<CompareQuoteLine> = {}): CompareQuoteLine => ({
  rfqLineId, qty: null, rate, discountPct: 0, gstRate: 18, leadTimeDays: null, moq: null, make: null, remarks: null,
  awarded: false, awardedQty: null, awardReason: null, ...extra,
});
const quote = (id: number, partyName: string, qlines: CompareQuoteLine[], extra: Partial<CompareQuote> = {}): CompareQuote => ({
  id, number: `SQ-26-0000${id}`, partyId: 500 + id, partyName, status: "RECEIVED", rejectionReason: null,
  quoteDate: "2026-12-20", validUntil: "2027-01-20", deliveryDays: null, freight: 0, otherCharges: 0, lines: qlines, ...extra,
});
const quotes: CompareQuote[] = [
  quote(1, "Alpha", [ql(11, 100), ql(12, 50, { moq: 10 })], { deliveryDays: 10 }),
  quote(2, "Beta", [ql(11, 95), ql(12, 55), ql(13, 500)], { deliveryDays: 7, freight: 100 }),
  quote(3, "Gamma", [ql(11, 100, { leadTimeDays: 5 })], { validUntil: null }),
  quote(4, "Delta", [ql(11, 80)], { validUntil: "2026-12-23", deliveryDays: 3 }),
  quote(5, "Echo", [ql(11, 70)], { status: "REJECTED", rejectionReason: "Failed our last audit" }),
];

it("comparison: landed-cost ranking, L1 ties, expired and rejected quotes, suggested award", () => {
  const cmp = compareQuotes(lines, quotes, AS_OF);
  const [a, b, c] = cmp.rows;
  const unit = (row: typeof a) => row.offers.map((o) => (o ? o.landedUnit : null));
  const tags = (row: typeof a) => row.offers.map((o) => (o ? o.tag : null));

  // Beta's ₹100 freight over 950 + 275 + 500: 55.07 / 15.94 / 28.99.
  assert.deepEqual(unit(a), [100, 100.507, 100, 80, 70]);
  assert.deepEqual(tags(a), ["L1", "L2", "L1", null, null], "equal landed cost shares L1; expired and rejected quotes are not ranked");
  assert.deepEqual(a.l1QuoteIds, [1, 3]);
  assert.equal(a.suggestedQuoteId, 3, "between equal L1 offers the shorter lead time wins");
  assert.equal(a.offers[2]!.leadTimeDays, 5, "line lead time wins over the quote delivery period");
  assert.equal(a.offers[0]!.leadTimeDays, 10, "…else the quote delivery period");
  assert.equal(a.offers[1]!.lineTotal, 1005.07, "line total = landed unit × RFQ qty");
  assert.equal(a.offers[3]!.rankable, false);
  assert.equal(a.offers[4]!.rankable, false);

  assert.deepEqual(unit(b), [50, 58.188, null, null, null]);
  assert.deepEqual(tags(b), ["L1", "L2", null, null, null]);
  assert.equal(b.offers[0]!.moqAboveQty, true, "Alpha's MOQ 10 is above the 5 asked for");
  assert.equal(b.suggestedQuoteId, 1);

  assert.deepEqual(unit(c), [null, 528.99, null, null, null], "only Beta quoted the free-text line");
  assert.equal(c.suggestedQuoteId, 2);

  const byId = new Map(cmp.quotes.map((q) => [q.quoteId, q]));
  assert.equal(byId.get(1)!.coversAll, false);
  assert.equal(byId.get(2)!.coversAll, true);
  assert.equal(byId.get(2)!.landedTotal, 1825, "1725 + 100 freight");
  assert.equal(byId.get(2)!.l1Lines, 1);
  assert.equal(byId.get(1)!.l1Lines, 2);
  assert.equal(byId.get(4)!.expired, true);
  assert.equal(byId.get(5)!.rejected, true);
  assert.equal(byId.get(3)!.leadDays, 5, "no delivery period → the longest line lead time");
  assert.equal(cmp.lowestQuoteId, 2, "lowest landed total among valid quotes covering every line");
  assert.equal(cmp.fastestQuoteId, 3, "the expired 3-day quote does not count");
  assert.deepEqual(cmp.suggested, [{ rfqLineId: 11, quoteId: 3 }, { rfqLineId: 12, quoteId: 1 }, { rfqLineId: 13, quoteId: 2 }]);
  assert.equal(cmp.suggestedTotal, 1778.99);

  // An award-generated rejection ("Not selected …") stays rankable; a manual one does not.
  assert.equal(isManuallyRejected({ status: "REJECTED", rejectionReason: "Not selected — awarded to Alpha" }), false);
  assert.equal(isManuallyRejected({ status: "REJECTED", rejectionReason: "Rejected: Not selected" }), true);
  assert.equal(isManuallyRejected({ status: "RECEIVED", rejectionReason: null }), false);
  const reawarded = compareQuotes(lines, quotes.map((q) => (q.id === 5 ? { ...q, rejectionReason: "Not selected — awarded to Gamma" } : q)), AS_OF);
  assert.equal(reawarded.rows[0].offers[4]!.tag, "L1");

  // Ties within the rounding epsilon share a rank; anything above is the next rank.
  const tie = compareQuotes([lines[0]], [quote(1, "A", [ql(11, 100)]), quote(2, "B", [ql(11, 100.00004)]), quote(3, "C", [ql(11, 100.0002)])], AS_OF);
  assert.deepEqual(tie.rows[0].offers.map((o) => o!.tag), ["L1", "L1", "L2"]);
});

it("award validation: each line once, valid quotes only, MOQ, item link, reason when not L1", () => {
  const cmp = compareQuotes(lines, quotes, AS_OF);
  const bad = (picks: Parameters<typeof checkAwardPicks>[1], status: number, pattern: RegExp) => {
    const res = checkAwardPicks(cmp, picks);
    assert.equal(res.ok, false, `expected a rejection for ${JSON.stringify(picks)}`);
    if (!res.ok) {
      assert.equal(res.status, status, res.error);
      assert.match(res.error, pattern);
    }
  };
  bad([], 422, /at least one line/);
  bad([{ rfqLineId: 999, quoteId: 1 }], 422, /not on this RFQ/);
  bad([{ rfqLineId: 11, quoteId: 3 }, { rfqLineId: 11, quoteId: 1 }], 422, /chosen twice/);
  bad([{ rfqLineId: 11, quoteId: 999 }], 422, /chosen quote is not on this RFQ/);
  bad([{ rfqLineId: 12, quoteId: 3 }], 422, /Gamma did not quote this line/);
  bad([{ rfqLineId: 11, quoteId: 5, reason: "Cheapest by far" }], 409, /rejected — reinstate it/);
  bad([{ rfqLineId: 11, quoteId: 4, reason: "Cheapest by far" }], 409, /expired on 2026-12-23 — ask the supplier to revalidate/);
  bad([{ rfqLineId: 13, quoteId: 2 }], 422, /Special gasket\) is not linked to an item/);
  bad([{ rfqLineId: 11, quoteId: 3, qty: 0 }], 422, /more than zero/);
  bad([{ rfqLineId: 12, quoteId: 1 }], 422, /5 is below Alpha's minimum order of 10/);
  bad([{ rfqLineId: 11, quoteId: 2 }], 422, /Beta is not L1 — L1 is Alpha at ₹100\.00 per unit against ₹100\.51\. Give the reason/);
  bad([{ rfqLineId: 11, quoteId: 2, reason: "  ok  " }], 422, /not L1/);
  bad([{ rfqLineId: 11, quoteId: 2, reason: "x".repeat(501) }], 422, /at most 500 characters/);

  const good = checkAwardPicks(cmp, [
    { rfqLineId: 12, quoteId: 1, qty: 10 },
    { rfqLineId: 11, quoteId: 2, reason: "  Approved make, Alpha's bars failed UT last time  " },
  ]);
  assert.ok(good.ok);
  if (good.ok) {
    assert.deepEqual(good.picks.map((p) => [p.lineNo, p.quoteId, p.partyId, p.qty, p.isL1]), [[1, 2, 502, 10, false], [2, 1, 501, 10, true]]);
    assert.equal(good.picks[0].reason, "Approved make, Alpha's bars failed UT last time", "the reason is trimmed");
    assert.equal(good.picks[1].reason, null, "no reason needed for L1");
  }
  const tieL1 = checkAwardPicks(cmp, [{ rfqLineId: 11, quoteId: 1 }]);
  assert.ok(tieL1.ok && tieL1.picks[0].isL1, "an L1 tie that is not the suggested pick still counts as L1");

  assert.deepEqual(awardPremium(cmp, [{ rfqLineId: 11, quoteId: 2 }, { rfqLineId: 12, quoteId: 1 }]), { chosen: 1255.07, l1: 1250, premium: 5.07 });
});

it("purchase orders: one per supplier in line order, net rates, expected date and notes", () => {
  const groups = groupBySupplier([
    { lineNo: 2, partyId: 501, quoteId: 1 },
    { lineNo: 1, partyId: 503, quoteId: 3 },
    { lineNo: 3, partyId: 501, quoteId: 1 },
  ]);
  assert.deepEqual(groups.map((g) => [g.partyId, g.picks.map((p) => p.lineNo)]), [[503, [1]], [501, [2, 3]]]);

  const base = {
    rfqNumber: "RFQ-26-00003",
    quote: {
      number: "SQ-26-00009", quoteRef: "ABC/12", partyId: 77, deliveryDays: 14, freight: 450, otherCharges: 0,
      paymentTerms: "30 days.", deliveryTerms: " Door delivery to works ", warranty: null,
    },
    today: "2026-12-24",
  };
  const po = buildPoBody({
    ...base,
    requisitionNumber: "REQ-26-00007",
    lines: [
      { lineNo: 1, itemId: 5, description: "MS plate 20 mm", make: "Tansa Steel", qty: 10.0004, rate: 60, discountPct: 2, gstRate: 18, leadTimeDays: 10, requiredBy: "2027-01-02", reason: null },
      { lineNo: 2, itemId: 6, description: "SS plate 12 mm", make: null, qty: 8, rate: 299.999, discountPct: 0, gstRate: 18, leadTimeDays: null, requiredBy: null, reason: "Faster delivery." },
    ],
  });
  assert.equal(po.partyId, 77);
  assert.equal(po.date, "2026-12-24");
  assert.equal(po.expectedDate, "2027-01-07", "today + the longest lead time (line 2 falls back to the 14-day delivery period)");
  assert.deepEqual(po.lines, [
    { itemId: 5, description: "MS plate 20 mm — make: Tansa Steel", qty: 10, rate: 58.8, gstRate: 18 },
    { itemId: 6, description: "SS plate 12 mm", qty: 8, rate: 300, gstRate: 18 },
  ]);
  assert.equal(
    po.notes,
    "Against requisition REQ-26-00007 — RFQ RFQ-26-00003, quote SQ-26-00009 (supplier ref ABC/12). Plus freight ₹450.00 as quoted (excl. GST). Payment: 30 days. Delivery: Door delivery to works. Award note: line 2 — Faster delivery.",
  );

  const plain = buildPoBody({
    ...base,
    quote: { ...base.quote, quoteRef: null, deliveryDays: null, freight: 0, paymentTerms: null, deliveryTerms: null },
    lines: [{ lineNo: 1, itemId: 5, description: "Bar", make: null, qty: 1, rate: 10, discountPct: 0, gstRate: 5, leadTimeDays: null, requiredBy: "2027-01-05", reason: null },
      { lineNo: 2, itemId: 6, description: "Nut", make: null, qty: 1, rate: 10, discountPct: 0, gstRate: 5, leadTimeDays: null, requiredBy: "2027-01-03", reason: null }],
  });
  assert.equal(plain.notes, "Against RFQ RFQ-26-00003 — quote SQ-26-00009.");
  assert.equal(plain.expectedDate, "2027-01-03", "no lead time → the earliest required-by date");
  const none = buildPoBody({
    ...base,
    quote: { ...base.quote, deliveryDays: null },
    lines: [{ lineNo: 1, itemId: 5, description: "Bar", make: null, qty: 1, rate: 10, discountPct: 0, gstRate: 5, leadTimeDays: null, requiredBy: null, reason: "y".repeat(2000) }],
  });
  assert.equal(none.expectedDate, null);
  assert.equal(none.notes.length, 1500, "notes are capped for the PO");
  assert.ok(none.notes.endsWith("..."));
});

it("RFQ status machine", () => {
  const statuses: RfqStatusName[] = ["DRAFT", "SENT", "QUOTED", "AWARDED", "CLOSED", "CANCELLED"];
  const allowed = (action: RfqActionName) => statuses.filter((s) => rfqAllows(s, action));
  assert.deepEqual(allowed("editLines"), ["DRAFT"], "lines lock once the RFQ is sent");
  assert.deepEqual(allowed("edit"), ["DRAFT", "SENT", "QUOTED"]);
  assert.deepEqual(allowed("quote"), ["SENT", "QUOTED"], "quotes only while the RFQ is out");
  assert.deepEqual(allowed("award"), ["QUOTED"]);
  assert.deepEqual(allowed("createPos"), ["AWARDED"]);
  assert.deepEqual(allowed("close"), ["AWARDED"]);
  assert.deepEqual(allowed("cancel"), ["DRAFT", "SENT", "QUOTED", "AWARDED"]);
  assert.deepEqual(allowed("delete"), ["DRAFT"]);
  assert.deepEqual(allowed("decline"), ["SENT", "QUOTED"]);
  for (const action of Object.keys(RFQ_ACTIONS) as RfqActionName[]) {
    assert.equal(rfqAllows("CLOSED", action), false, `CLOSED is terminal (${action})`);
    assert.equal(rfqAllows("CANCELLED", action), false, `CANCELLED is terminal (${action})`);
    assert.equal(rfqAllows("BOGUS", action), false);
  }
  assert.equal(rfqStatusAfterQuotes("SENT", 1), "QUOTED");
  assert.equal(rfqStatusAfterQuotes("QUOTED", 0), "SENT", "withdrawing the last quote reopens the RFQ");
  assert.equal(rfqStatusAfterQuotes("QUOTED", 2), "QUOTED");
  assert.equal(rfqStatusAfterQuotes("DRAFT", 1), "DRAFT");
  assert.equal(rfqStatusAfterQuotes("AWARDED", 0), "AWARDED");
  assert.equal(quoteStatusAfterAward(2, 0), "REJECTED");
  assert.equal(quoteStatusAfterAward(2, 1), "PARTIALLY_AWARDED");
  assert.equal(quoteStatusAfterAward(2, 2), "AWARDED");
  assert.equal(isExpired("2026-12-23", AS_OF), true);
  assert.equal(isExpired("2026-12-24", AS_OF), false, "valid through its last day");
  assert.equal(isExpired(null, AS_OF), false);
  assert.equal(addDays("2026-12-24", 10), "2027-01-03");
});
