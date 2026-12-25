import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyThresholds, buildCin, deducteeCode26Q, deducteeTypeFromPan, depositDueDate, financialYearOf, form16aDueDate, fyBounds,
  isDepositOverdue, isFinancialYear, lateDepositInterest, lateDepositMonths, matchSections, normalRate, quarterBounds, quarterOf,
  rateFor, recentFinancialYears, resolvePan, returnDueDate, returnRemark, tdsAmountOf, thresholdMethod, type TdsSectionRates,
} from "../src/lib/tds";

const s194C: TdsSectionRates = { code: "194C", rateIndividual: 1, rateOthers: 2, rateNoPan: 20, thresholdSingle: 30000, thresholdAnnual: 100000 };
const s194Jb: TdsSectionRates = { code: "194J(b)", rateIndividual: 10, rateOthers: 10, rateNoPan: 20, thresholdSingle: null, thresholdAnnual: 50000 };
const s194Q: TdsSectionRates = { code: "194Q", natureOfPayment: "Purchase of goods", rateIndividual: 0.1, rateOthers: 0.1, rateNoPan: 5, thresholdSingle: null, thresholdAnnual: 5000000 };
const s194Ib: TdsSectionRates = { code: "194I(b)", rateIndividual: 10, rateOthers: 10, rateNoPan: 20, thresholdSingle: 50000, thresholdAnnual: null };
const iso = (d: Date) => d.toISOString().slice(0, 10);

describe("PAN and deductee type", () => {
  it("reads the deductee type from the 4th PAN character", () => {
    assert.equal(deducteeTypeFromPan("AAACJ7788K"), "COMPANY");
    assert.equal(deducteeTypeFromPan("ABCPK1234L"), "INDIVIDUAL");
    assert.equal(deducteeTypeFromPan("ABCHK1234L"), "HUF");
    assert.equal(deducteeTypeFromPan("AAKFI5821M"), "FIRM");
    assert.equal(deducteeTypeFromPan("AAATT1234B"), "TRUST");
    assert.equal(deducteeTypeFromPan("AAAAA1234B"), "AOP");
    assert.equal(deducteeTypeFromPan("AAAGB1234B"), "OTHER", "G (government) and other letters are 'other'");
    assert.equal(deducteeTypeFromPan("aaacj7788k"), "COMPANY", "case does not matter");
    assert.equal(deducteeTypeFromPan("AAACJ7788"), null, "an invalid PAN has no type");
    assert.equal(deducteeTypeFromPan(null), null);
  });

  it("falls back to the PAN inside a GSTIN and reports an invalid PAN", () => {
    assert.deepEqual(resolvePan("AAFCT6789D", "27XXXXX0000X1Z1"), { pan: "AAFCT6789D", source: "PAN", invalid: null });
    assert.deepEqual(resolvePan(null, "27AAACJ7788K1Z3"), { pan: "AAACJ7788K", source: "GSTIN", invalid: null });
    assert.deepEqual(resolvePan("BAD", "27AAACJ7788K1Z3"), { pan: "AAACJ7788K", source: "GSTIN", invalid: "BAD" });
    assert.deepEqual(resolvePan("", ""), { pan: null, source: null, invalid: null });
    assert.equal(deducteeCode26Q("COMPANY"), "01");
    assert.equal(deducteeCode26Q("FIRM"), "02");
  });
});

describe("rate", () => {
  it("uses the individual / HUF rate or the rate for others", () => {
    assert.equal(normalRate(s194C, "INDIVIDUAL"), 1);
    assert.equal(normalRate(s194C, "HUF"), 1);
    assert.equal(normalRate(s194C, "COMPANY"), 2);
    assert.equal(normalRate(s194C, "FIRM"), 2);
    assert.deepEqual(rateFor(s194C, "INDIVIDUAL", true), { rate: 1, basis: "INDIVIDUAL" });
    assert.deepEqual(rateFor(s194C, "COMPANY", true), { rate: 2, basis: "OTHERS" });
  });

  it("without a PAN: the no-PAN rate or twice the normal rate, whichever is higher", () => {
    assert.deepEqual(rateFor(s194C, "COMPANY", false), { rate: 20, basis: "NO_PAN" });
    assert.deepEqual(rateFor(s194Q, "COMPANY", false), { rate: 5, basis: "NO_PAN" });
    const high: TdsSectionRates = { ...s194Jb, rateOthers: 15, rateNoPan: 20 };
    assert.deepEqual(rateFor(high, "COMPANY", false), { rate: 30, basis: "NO_PAN" }, "twice 15% is above 20%");
  });

  it("rounds the TDS to the rupee", () => {
    assert.equal(tdsAmountOf(42000, 2), 840);
    assert.equal(tdsAmountOf(12345, 2), 247, "246.90 rounds up");
    assert.equal(tdsAmountOf(12320, 2), 246, "246.40 rounds down");
    assert.equal(tdsAmountOf(1500000, 0.1), 1500);
    assert.equal(tdsAmountOf(0, 2), 0);
    assert.equal(tdsAmountOf(1000, 0), 0);
  });
});

describe("thresholds", () => {
  const agg = (thisBase: number, priorCredits = 0, alreadyTaxed = 0, extra: Partial<Parameters<typeof applyThresholds>[0]> = {}) =>
    applyThresholds({ thisBase, priorCredits, alreadyTaxed, thresholdSingle: 30000, thresholdAnnual: 100000, method: "AGGREGATE", ...extra });

  it("single bill: above the single-bill limit only", () => {
    assert.equal(agg(30000).base, 0, "exactly at the limit is not above it");
    assert.equal(agg(30000).applies, false);
    assert.equal(agg(30001).base, 30001);
    assert.equal(agg(42000).catchUp, 0);
    assert.match(agg(18500).reason, /Below the threshold/);
  });

  it("aggregate: once the year total crosses the annual limit, earlier untaxed credits are added", () => {
    // 42,000 taxed, 18,500 untaxed, now 46,000 → year total 1,06,500
    const r = agg(46000, 60500, 42000);
    assert.equal(r.aggregate, 106500);
    assert.equal(r.base, 64500);
    assert.equal(r.catchUp, 18500);
    assert.equal(r.applies, true);
    // Exactly at the annual limit and each bill small: no TDS yet
    assert.equal(agg(20000, 80000, 0).base, 0);
    // Above it with nothing taxed: the whole year total
    assert.equal(agg(25000, 80000, 0).base, 105000);
    // Later bills after the crossing: just the bill
    const later = agg(10000, 106500, 106500);
    assert.equal(later.base, 10000);
    assert.equal(later.catchUp, 0);
  });

  it("sections without a single-bill limit only use the annual one", () => {
    const r = applyThresholds({ thisBase: 45000, priorCredits: 0, alreadyTaxed: 0, thresholdSingle: s194Jb.thresholdSingle, thresholdAnnual: s194Jb.thresholdAnnual, method: "AGGREGATE" });
    assert.equal(r.base, 0);
    const r2 = applyThresholds({ thisBase: 10000, priorCredits: 45000, alreadyTaxed: 0, thresholdSingle: null, thresholdAnnual: 50000, method: "AGGREGATE" });
    assert.equal(r2.base, 55000);
    const rent = applyThresholds({ thisBase: 60000, priorCredits: 0, alreadyTaxed: 0, thresholdSingle: s194Ib.thresholdSingle, thresholdAnnual: null, method: "AGGREGATE" });
    assert.equal(rent.base, 60000);
    const none = applyThresholds({ thisBase: 500, priorCredits: 0, alreadyTaxed: 0, thresholdSingle: null, thresholdAnnual: null, method: "AGGREGATE" });
    assert.equal(none.base, 500);
  });

  it("194Q: TDS only on the part of the year total above 50 lakh", () => {
    assert.equal(thresholdMethod(s194Q), "EXCESS");
    assert.equal(thresholdMethod({ code: "194X", natureOfPayment: "Purchase of goods from residents" }), "EXCESS");
    assert.equal(thresholdMethod(s194C), "AGGREGATE");
    const q = (thisBase: number, priorCredits: number, alreadyTaxed: number) =>
      applyThresholds({ thisBase, priorCredits, alreadyTaxed, thresholdSingle: null, thresholdAnnual: 5000000, method: "EXCESS" });
    assert.equal(q(4000000, 0, 0).base, 0, "within the limit");
    assert.equal(q(1000000, 4000000, 0).base, 0, "exactly 50 lakh is not above it");
    const crossing = q(3000000, 4000000, 0);
    assert.equal(crossing.base, 2000000, "only the 20 lakh above the limit");
    assert.equal(tdsAmountOf(crossing.base, 0.1), 2000);
    assert.equal(q(1000000, 7000000, 2000000).base, 1000000, "after the crossing every rupee is taxed");
    assert.equal(q(500000, 7000000, 2500000).base, 0, "nothing more when the excess is already taxed");
    assert.match(q(500000, 7000000, 2500000).reason, /already deducted/);
  });

  it("can deduct below the threshold when asked", () => {
    const r = agg(5000, 0, 0, { ignoreThreshold: true });
    assert.equal(r.base, 5000);
    assert.match(r.reason, /as chosen/);
    assert.equal(agg(0).base, 0);
  });
});

describe("financial year, quarter and due dates", () => {
  it("maps IST dates to the Indian financial year and quarter", () => {
    assert.equal(financialYearOf("2026-04-01T00:00:00.000Z"), "2026-27");
    assert.equal(financialYearOf("2027-03-31T00:00:00.000Z"), "2026-27");
    assert.equal(financialYearOf("2026-03-31T20:00:00.000Z"), "2026-27", "01:30 IST on 1 April");
    assert.equal(financialYearOf("2026-03-31T00:00:00.000Z"), "2025-26");
    assert.equal(quarterOf("2026-05-10T00:00:00.000Z"), 1);
    assert.equal(quarterOf("2026-09-30T00:00:00.000Z"), 2);
    assert.equal(quarterOf("2026-12-05T00:00:00.000Z"), 3);
    assert.equal(quarterOf("2027-03-15T00:00:00.000Z"), 4);
    assert.equal(isFinancialYear("2026-27"), true);
    assert.equal(isFinancialYear("2026-28"), false);
    assert.equal(isFinancialYear("2099-00"), true);
    const fy = fyBounds("2026-27");
    assert.equal(fy.start.toISOString(), "2026-03-31T18:30:00.000Z");
    assert.equal(fy.end.toISOString(), "2027-03-31T18:30:00.000Z");
    const q4 = quarterBounds("2026-27", 4);
    assert.equal(q4.start.toISOString(), "2026-12-31T18:30:00.000Z");
    assert.equal(q4.end.toISOString(), "2027-03-31T18:30:00.000Z");
    assert.deepEqual(recentFinancialYears(new Date("2026-12-24T06:00:00Z"), 2), ["2026-27", "2025-26", "2024-25"]);
  });

  it("deposit is due by the 7th of the next month, 30 April for March", () => {
    assert.equal(iso(depositDueDate("2026-10-14T00:00:00.000Z")), "2026-11-07");
    assert.equal(iso(depositDueDate("2026-12-05T00:00:00.000Z")), "2027-01-07");
    assert.equal(iso(depositDueDate("2027-03-31T00:00:00.000Z")), "2027-04-30");
    assert.equal(iso(depositDueDate("2027-03-01T00:00:00.000Z")), "2027-04-30");
    assert.equal(iso(depositDueDate("2027-02-28T00:00:00.000Z")), "2027-03-07");
    assert.equal(isDepositOverdue("2026-11-10T00:00:00.000Z", "2026-12-07T10:00:00.000Z"), false, "on the due date is on time");
    assert.equal(isDepositOverdue("2026-11-10T00:00:00.000Z", "2026-12-08T00:00:00.000Z"), true);
  });

  it("interest for late deposit: 1.5% per month or part of a month, from deduction to deposit", () => {
    assert.equal(lateDepositMonths("2026-11-10T00:00:00.000Z", "2026-12-07T00:00:00.000Z"), 0);
    assert.equal(lateDepositMonths("2026-11-10T00:00:00.000Z", "2026-12-08T00:00:00.000Z"), 2, "November and December");
    assert.equal(lateDepositMonths("2026-11-10T00:00:00.000Z", "2027-01-02T00:00:00.000Z"), 3);
    assert.equal(lateDepositInterest(720, "2026-11-10T00:00:00.000Z", "2026-12-24T00:00:00.000Z"), 22, "720 × 1.5% × 2 = 21.60");
    assert.equal(lateDepositInterest(720, "2026-11-10T00:00:00.000Z", "2026-12-07T00:00:00.000Z"), 0);
    assert.equal(lateDepositMonths("2027-03-10T00:00:00.000Z", "2027-04-30T00:00:00.000Z"), 0, "March TDS is on time until 30 April");
    assert.equal(lateDepositMonths("2027-03-10T00:00:00.000Z", "2027-05-01T00:00:00.000Z"), 3);
  });

  it("return and Form 16A due dates", () => {
    assert.equal(iso(returnDueDate("2026-27", 1)), "2026-07-31");
    assert.equal(iso(returnDueDate("2026-27", 3)), "2027-01-31");
    assert.equal(iso(returnDueDate("2026-27", 4)), "2027-05-31");
    assert.equal(iso(form16aDueDate("2026-27", 2)), "2026-11-15");
    assert.equal(iso(form16aDueDate("2026-27", 4)), "2027-06-15");
  });
});

describe("challan details and section matching", () => {
  it("builds the CIN from BSR code, deposit date and serial", () => {
    assert.equal(buildCin("0510308", "2026-11-06", "00412"), "05103080611202600412");
    assert.equal(buildCin("0510308", "2026-11-06", "00412").length, 20);
  });

  it("26Q remarks", () => {
    assert.equal(returnRemark({ lowerDeductionCertNo: "LDC123", panNo: "AAACJ7788K" }), "A");
    assert.equal(returnRemark({ panNo: null }), "C");
    assert.equal(returnRemark({ panNo: "AAACJ7788K", rateBasis: "NO_PAN" }), "C");
    assert.equal(returnRemark({ panNo: "AAACJ7788K" }), "");
  });

  it("matches the party-master section to section codes", () => {
    const sections = ["194C", "194J(a)", "194J(b)", "194JA", "194I(a)", "194I(b)", "194IA", "194Q"].map((code, id) => ({ id, code }));
    assert.deepEqual(matchSections("194C", sections).map((s) => s.code), ["194C"]);
    assert.deepEqual(matchSections("194J", sections).map((s) => s.code), ["194J(a)", "194J(b)"]);
    assert.deepEqual(matchSections("194I", sections).map((s) => s.code), ["194I(a)", "194I(b)"]);
    assert.deepEqual(matchSections("194ia", sections).map((s) => s.code), ["194IA"]);
    assert.deepEqual(matchSections("", sections), []);
    assert.deepEqual(matchSections("195", sections), []);
  });
});
