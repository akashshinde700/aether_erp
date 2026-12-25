import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkGstin, fieldError, gstinCheckChar, isPhone, requiresGstin, stateLabel, suggestNickName, whatsappNumber,
} from "../src/lib/partyMaster";
import { drCrOf, ledgerSidesOf, noteLedgerSide, openingLedgerSide, paymentLedgerSide } from "../src/lib/partyLedger";
import { VENDOR_SCORE_MIN_RECEIPTS, VENDOR_SCORE_WEIGHTS, riskOf, scoreVendor } from "../src/lib/vendorScore";
import { emptyItemValues, isManufacturedType, itemToFormValues, itemTypeLabel } from "../src/components/item/itemFormValues";

/** A GSTIN with a correct check character for the given state + PAN. */
const gst = (state: string, pan: string) => `${state}${pan}1Z${gstinCheckChar(`${state}${pan}1Z`)}`;

describe("party master validators", () => {
  it("checkGstin: format, state, check digit, PAN and state extraction", () => {
    const g = gst("27", "AAPFU0939F");
    assert.equal(g, "27AAPFU0939F1ZV", "matches the GSTN worked example");
    assert.deepEqual(checkGstin(g.toLowerCase()), { ok: true, stateCode: 27, pan: "AAPFU0939F" });
    const wrong = g.slice(0, 14) + (g[14] === "A" ? "B" : "A");
    const bad = checkGstin(wrong);
    assert.equal(bad.ok, false);
    assert.match(bad.ok ? "" : bad.error, /check digit/);
    // Stored (legacy / imported) GSTINs are only format-checked: the checksum is skipped when unchanged.
    assert.equal(checkGstin(wrong, false).ok, true);
    assert.equal(checkGstin("99AAPFU0939F1ZV").ok, false, "99 is not a GST state");
    assert.equal(checkGstin("27AAPFU0939F1Z").ok, false, "14 characters");
    assert.equal(checkGstin("27AAPFU0939F0ZV").ok, false, "entity number 0 is not allowed");
  });

  it("e2e GSTINs: the corrected values carry valid check digits", () => {
    assert.equal(checkGstin("27AAKCS4821M1ZW").ok, true);
    assert.equal(checkGstin("24AAHFD7712Q1Z2").ok, true);
    assert.equal(checkGstin("27AAKCS4821M1Z3").ok, false, "old e2e value fails the checksum");
    assert.equal(checkGstin("24AAHFD7712Q1ZK").ok, false, "old e2e value fails the checksum");
  });

  it("fieldError: PAN / IFSC / Udyam / pincode / phone / account / UPI / website", () => {
    assert.equal(fieldError("panNo", "abcde1234f"), null);
    assert.ok(fieldError("panNo", "ABCDE12345"));
    assert.equal(fieldError("bankIfsc", "snhg0001234"), null);
    assert.ok(fieldError("bankIfsc", "SNHG1001234"), "5th character must be 0");
    assert.ok(fieldError("bankIfsc", "HDF00001234"));
    assert.equal(fieldError("udyamNo", "UDYAM-MH-26-0012345"), null);
    assert.ok(fieldError("udyamNo", "UDYAM-MH-26-12345"));
    assert.equal(fieldError("pincode", "411026"), null);
    assert.ok(fieldError("pincode", "011026"));
    assert.equal(fieldError("mobile", "+91 98220 12345"), null);
    assert.equal(fieldError("phone", "020-2712 4410"), null, "landline with STD code");
    assert.ok(fieldError("mobile", "12345"));
    assert.equal(fieldError("bankAccountNo", "5020 0031 4578 96"), null, "spaces ignored");
    assert.ok(fieldError("bankAccountNo", "12AB34"));
    assert.equal(fieldError("upiId", "vendor@sinhagad"), null);
    assert.ok(fieldError("upiId", "vendor-at-bank"));
    assert.equal(fieldError("website", "www.example.com"), null);
    assert.ok(fieldError("website", "not a site"));
    assert.equal(fieldError("panNo", ""), null, "empty is not an error (required-ness is separate)");
    assert.equal(isPhone("9822012345"), true);
  });

  it("registration type, nick name, WhatsApp number and state label helpers", () => {
    assert.equal(requiresGstin("REGULAR"), true);
    assert.equal(requiresGstin("COMPOSITION"), true);
    assert.equal(requiresGstin("SEZ"), true);
    assert.equal(requiresGstin("UNREGISTERED"), false);
    assert.equal(requiresGstin("CONSUMER"), false);
    assert.equal(suggestNickName("Precision Auto Components Pvt Ltd"), "Precision Auto");
    assert.equal(suggestNickName("M/s. Shree Ganesh Engineering Works"), "Shree Ganesh");
    assert.equal(whatsappNumber("98220 12345"), "919822012345");
    assert.equal(whatsappNumber("+91-98220-12345"), "919822012345");
    assert.equal(whatsappNumber("020 2712 4410"), null, "landlines cannot receive WhatsApp");
    assert.equal(stateLabel(27), "27 · Maharashtra");
    assert.equal(stateLabel(null), "");
  });
});

describe("party ledger sides", () => {
  it("opening balance Dr/Cr lands on one side for BOTH parties", () => {
    assert.equal(openingLedgerSide("CUSTOMER", "CR"), "CUSTOMER", "a customer keeps a Cr opening on its only ledger");
    assert.equal(openingLedgerSide("SUPPLIER", "DR"), "SUPPLIER");
    assert.equal(openingLedgerSide("BOTH", "DR"), "CUSTOMER");
    assert.equal(openingLedgerSide("BOTH", "CR"), "SUPPLIER");
    assert.equal(openingLedgerSide("BOTH", null), "CUSTOMER");
    assert.deepEqual(ledgerSidesOf("BOTH"), ["CUSTOMER", "SUPPLIER"]);
    assert.deepEqual(ledgerSidesOf("SUPPLIER"), ["SUPPLIER"]);
    assert.deepEqual(ledgerSidesOf("CUSTOMER"), ["CUSTOMER"]);
  });

  it("payments and notes follow the party type, then their own side", () => {
    assert.equal(paymentLedgerSide("PAYMENT", "CUSTOMER"), "CUSTOMER", "refund to a customer");
    assert.equal(paymentLedgerSide("RECEIPT", "SUPPLIER"), "SUPPLIER", "refund from a supplier");
    assert.equal(paymentLedgerSide("RECEIPT", "BOTH"), "CUSTOMER");
    assert.equal(paymentLedgerSide("PAYMENT", "BOTH"), "SUPPLIER");
    assert.equal(noteLedgerSide({ side: "SUPPLIER", refType: "INVOICE" }, "BOTH"), "SUPPLIER", "stored side wins");
    assert.equal(noteLedgerSide({ refType: "VENDOR_BILL" }, "BOTH"), "SUPPLIER");
    assert.equal(noteLedgerSide({ refType: "SALES_RETURN" }, "BOTH"), "CUSTOMER");
    assert.equal(noteLedgerSide({ refType: "OTHER" }, "SUPPLIER"), "SUPPLIER");
    assert.equal(noteLedgerSide({ refType: "OTHER" }, "BOTH"), "CUSTOMER");
  });

  it("Dr/Cr labels: + is Dr on the customer side and Cr on the supplier side", () => {
    assert.equal(drCrOf("CUSTOMER", 4000), "Dr");
    assert.equal(drCrOf("CUSTOMER", -700), "Cr");
    assert.equal(drCrOf("SUPPLIER", 1300), "Cr");
    assert.equal(drCrOf("SUPPLIER", -50), "Dr", "advance paid to a supplier");
  });
});

describe("vendor scorecard", () => {
  const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const grn = (date: string, expected: string | null, lines: [qty: number, accepted: number, rejected: number, rate: number][], qc: string[] = []) => ({
    date: d(date),
    po: expected ? { expectedDate: d(expected) } : null,
    lines: lines.map(([qty, qtyAccepted, qtyRejected, rate]) => ({ qty, qtyAccepted, qtyRejected, rate })),
    qualityChecks: qc.map((result) => ({ result })),
  });

  it("weights quality, on-time delivery and returns; needs enough receipts for a score", () => {
    const grns = [
      grn("2026-11-01", "2026-11-01", [[100, 95, 5, 10]]), // on time
      grn("2026-11-10", "2026-11-05", [[100, 100, 0, 10]]), // 5 days late
      grn("2026-11-20", "2026-11-25", [[100, 95, 5, 10]]), // early = on time
    ];
    const s = scoreVendor(grns, [{ subtotal: 300 }]);
    assert.equal(s.receipts, 3);
    assert.equal(s.enough, true);
    assert.equal(s.quality, 0.967, "290 accepted of 300 inspected");
    assert.equal(s.delivery, 0.667, "2 of 3 on time");
    assert.equal(s.returns, 0.9, "300 returned of 3000 received");
    const expected = Math.round(((290 / 300) * VENDOR_SCORE_WEIGHTS.quality + (2 / 3) * VENDOR_SCORE_WEIGHTS.delivery + 0.9 * VENDOR_SCORE_WEIGHTS.returns) * 1000) / 1000;
    assert.equal(s.score, expected);
    assert.equal(s.score, 0.852);
    assert.equal(s.risk, "LOW", "0.852 ≥ 0.8");
    assert.equal(scoreVendor(grns, [{ subtotal: 3000 }]).risk, "MEDIUM", "returning everything drops the score to 0.717");
    assert.equal(s.details.avgDaysLate, 5);
    assert.equal(s.details.receivedValue, 3000);

    const few = scoreVendor(grns.slice(0, VENDOR_SCORE_MIN_RECEIPTS - 1), []);
    assert.equal(few.enough, false);
    assert.equal(few.score, null, "too little history for an overall score");
    assert.equal(few.risk, null);
    assert.equal(few.quality, 0.975, "part scores are still shown");
  });

  it("renormalises over the measurable parts and falls back to QC results for quality", () => {
    // No expected dates (delivery unmeasurable) and no inspected quantities: QC pass share is the quality.
    const grns = [
      grn("2026-10-01", null, [[10, 0, 0, 50]], ["PASS"]),
      grn("2026-10-08", null, [[10, 0, 0, 50]], ["FAIL", "PENDING"]),
      grn("2026-10-15", null, [[10, 0, 0, 50]], ["PASS"]),
    ];
    const s = scoreVendor(grns, []);
    assert.equal(s.delivery, null);
    assert.equal(s.quality, 0.667, "2 PASS of 3 decided checks (PENDING ignored)");
    assert.equal(s.returns, 1);
    const w = VENDOR_SCORE_WEIGHTS.quality + VENDOR_SCORE_WEIGHTS.returns;
    assert.equal(s.score, Math.round((((2 / 3) * VENDOR_SCORE_WEIGHTS.quality + 1 * VENDOR_SCORE_WEIGHTS.returns) / w) * 1000) / 1000);
    assert.equal(scoreVendor([], []).score, null);
    assert.equal(riskOf(0.8), "LOW");
    assert.equal(riskOf(0.6), "MEDIUM");
    assert.equal(riskOf(0.59), "HIGH");
  });
});

describe("item form values", () => {
  it("type labels, manufactured types and defaults", () => {
    assert.equal(isManufacturedType("FINISHED"), true);
    assert.equal(isManufacturedType("SEMI_FINISHED"), true);
    assert.equal(isManufacturedType("RAW_MATERIAL"), false);
    assert.equal(isManufacturedType(null), false);
    assert.equal(itemTypeLabel("RAW_MATERIAL"), "Raw material");
    assert.equal(itemTypeLabel("FINISHED"), "Finished good");
    const v = emptyItemValues("CONSUMABLE");
    assert.equal(v.type, "CONSUMABLE");
    assert.equal(v.gstRate, "18");
    assert.equal(v.hsnUrgency, "OPTIONAL");
    const back = itemToFormValues({ code: "RM-1", name: "Bar", type: "RAW_MATERIAL", gstRate: 18, maxStock: null, altFactor: 2.5, qcRequired: true, preferredVendorId: 7 });
    assert.equal(back.code, "RM-1");
    assert.equal(back.altFactor, "2.5");
    assert.equal(back.maxStock, "");
    assert.equal(back.qcRequired, true);
    assert.equal(back.preferredVendorId, "7");
  });
});
