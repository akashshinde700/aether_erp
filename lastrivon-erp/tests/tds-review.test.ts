import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";
import * as T from "../src/lib/tds";

/**
 * Regression tests for the issues found in the TDS module review:
 *  - bills entered after a later bill of the same year was already deducted (backdated bills),
 *    for the aggregate (194C) and the excess (194Q) threshold rules
 *  - bills dated after this one that take the year total over the annual limit
 *  - one challan per tax-applicable code (0020 company / 0021 non-company deductees)
 *  - the challan tax amount is required and must equal the selected deductions
 *  - Form 16A numbers only on deposited deductions; certificate dates not before the deduction
 *  - 26Q remark C only for the higher no-PAN rate, also after a section rate change
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<unknown>): Promise<CallResult> {
  try {
    const value = await promise;
    if (value instanceof Response) return { status: value.status, body: await value.clone().json().catch(() => ({})) };
    return { status: 200, body: value };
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
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
}

const admin: SessionUser = { id: 1, email: "tds-review@test", name: "TDS Reviewer", role: "ADMIN" };
const NOW = new Date("2026-12-24T06:30:00.000Z");

let db: TestDb;
let prisma: PrismaClient;
let api: typeof import("../src/server/api/tds");
let docs: typeof import("../src/server/api/documents");
let actions: typeof import("../src/server/api/actions");
const ids: Record<string, number> = {};

async function postedBill(partyId: number, date: string, taxable: number): Promise<number> {
  const created = ok(await call(docs.createDoc("vendor-bills", {
    partyId, date, lines: [{ description: "Job work / goods", qty: 1, rate: taxable, gstRate: 18 }],
  }, admin)));
  ok(await call(actions.runAction("vendor-bills", created.id, "post", undefined, {}, admin)));
  return created.id;
}
const quote = (billId: number, input: Record<string, unknown> = {}) => api.vendorBillTdsQuote(billId, api.parseQuoteInput(input), NOW);
const deduct = async (billId: number, expectedAmount: number, input: Record<string, unknown> = {}) =>
  ok(await call(api.deductOnVendorBill(billId, { input, expectedAmount }, admin)));

describe("TDS review fixes", () => {
  before(async () => {
    db = await setupPrismaTestDb();
    prisma = db.prisma;
    api = await import("../src/server/api/tds");
    docs = await import("../src/server/api/documents");
    actions = await import("../src/server/api/actions");
    for (const [code, name, type] of [
      ["1005", "Cash", "ASSET"], ["1100", "Sundry Debtors", "ASSET"], ["1200", "Bank - Sinhagad", "ASSET"], ["1300", "Stock", "ASSET"],
      ["1305", "Input GST", "ASSET"], ["2100", "Sundry Creditors", "LIABILITY"], ["2210", "Output CGST", "LIABILITY"],
      ["2220", "Output SGST", "LIABILITY"], ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"],
      ["5100", "Purchases", "EXPENSE"], ["5790", "Round Off", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "TDS Review Forge", gstin: "27ABCDE1234F1Z0", stateCode: 27 } });
    const mk = (code: string, name: string, data: Record<string, unknown> = {}) =>
      prisma.party.create({ data: { code, name, type: "SUPPLIER", stateCode: 27, tdsApplicable: true, ...data } });
    ids.late = (await mk("S-11", "Backdated Contractor Pvt Ltd", { panNo: "AAFCB1111A", tdsSection: "194C" })).id;
    ids.early = (await mk("S-12", "Early Bill Contractor Pvt Ltd", { panNo: "AAFCE2222B", tdsSection: "194C" })).id;
    ids.ahead = (await mk("S-13", "Year Ahead Contractor Pvt Ltd", { panNo: "AAFCY3333C", tdsSection: "194C" })).id;
    ids.goods = (await mk("S-14", "Backdated Steel Ltd", { panNo: "AAACS4444D", tdsSection: "194Q" })).id;
    ids.company = (await mk("S-15", "Company Deductee Ltd", { panNo: "AAACD5555E", tdsSection: "194C" })).id;
    ids.firm = (await mk("S-16", "Firm Deductee", { panNo: "AAKFD6666F", tdsSection: "194C" })).id;
    ids.agent = (await mk("S-17", "Commission Agent", { panNo: "ABCPA7777G", tdsSection: "194H" })).id;
    ids.customer = (await prisma.party.create({ data: { code: "C-11", name: "Review Buyer Ltd", type: "CUSTOMER", stateCode: 27, gstin: "27AAACR1234C1Z5" } })).id;
    ids.item = (await prisma.item.create({ data: { code: "TDS-REV-ITEM", name: "Flange", type: "FINISHED", gstRate: 18, hsnCode: "848310" } })).id;
  });

  after(async () => { await db.cleanup(); });

  it("194C: a bill entered after a later bill was deducted is still taxed once the year total is above 1,00,000", async () => {
    // 10 Oct 18,500 (untaxed) → 5 Dec 85,000 deducted with the catch-up (1,03,500) → a 20 Nov bill entered later
    const oct = await postedBill(ids.late, "2026-10-10", 18500);
    const dec = await postedBill(ids.late, "2026-12-05", 85000);
    const qDec = await quote(dec);
    assert.equal(qDec.base, 103500);
    await deduct(dec, 2070);
    const nov = await postedBill(ids.late, "2026-11-20", 20000);
    const q = await quote(nov);
    assert.equal(q.laterCredits, 85000, "the later-dated December bill counts towards the year total");
    assert.equal(q.yearTotal, 123500);
    assert.equal(q.base, 20000, "the year total is above 1,00,000: this bill is taxed on its own value");
    assert.equal(q.amount, 400);
    assert.equal(q.canDeduct, true, JSON.stringify(q.blockers));
    // the October bill stays covered by the December catch-up
    assert.equal((await quote(oct, { ignoreThreshold: true })).base, 0);
  });

  it("194C: a backdated bill dated before the covered bill does not take over the catch-up", async () => {
    // 10 Oct 18,500 untaxed → 5 Dec 85,000 deducted (catch-up covers the October bill) → a 15 Sep 20,000 bill entered later
    const oct = await postedBill(ids.early, "2026-10-10", 18500);
    const dec = await postedBill(ids.early, "2026-12-05", 85000);
    await deduct(dec, 2070);
    const sep = await postedBill(ids.early, "2026-09-15", 20000);
    const q = await quote(sep);
    assert.equal(q.coveredByLater, 0, "the December catch-up was for the October bill, which existed then");
    assert.equal(q.base, 20000);
    assert.equal(q.amount, 400);
    await deduct(sep, 400);
    const qOct = await quote(oct, { ignoreThreshold: true });
    assert.equal(qOct.coveredByLater, 18500, "the October bill is still covered");
    assert.equal(qOct.base, 0);
  });

  it("194C: bills dated after this one that take the year total over the limit make this bill taxable", async () => {
    const oct = await postedBill(ids.ahead, "2026-10-10", 18500);
    const dec = await postedBill(ids.ahead, "2026-12-05", 90000);
    const qOct = await quote(oct);
    assert.equal(qOct.priorCredits, 0);
    assert.equal(qOct.laterCredits, 90000);
    assert.equal(qOct.base, 18500, "aggregate credited during the year is above 1,00,000");
    assert.equal(qOct.amount, 370);
    assert.ok(qOct.warnings.some((w) => /dated after this one/.test(w)), JSON.stringify(qOct.warnings));
    assert.deepEqual(qOct.laterBills.map((b) => [b.id, b.taxable, b.deducted]), [[dec, 90000, false]]);
    await deduct(oct, 370);
    const qDec = await quote(dec);
    assert.equal(qDec.alreadyTaxed, 18500);
    assert.equal(qDec.base, 90000, "no second catch-up of the October bill");
  });

  it("194Q: a backdated purchase is taxed on the untaxed part of the excess over 50 lakh", async () => {
    // 1 Oct 40 L (untaxed), 1 Nov 30 L deducted on 20 L, then a 15 Sep 10 L bill entered later:
    // the year total is 80 L, so 30 L is above the limit and only 20 L was taxed.
    await postedBill(ids.goods, "2026-10-01", 4000000);
    const nov = await postedBill(ids.goods, "2026-11-01", 3000000);
    assert.equal((await quote(nov)).base, 2000000);
    await deduct(nov, 2000);
    const sep = await postedBill(ids.goods, "2026-09-15", 1000000);
    const q = await quote(sep);
    assert.equal(q.method, "EXCESS");
    assert.equal(q.laterCredits, 7000000);
    assert.equal(q.yearTotal, 8000000);
    assert.equal(q.base, 1000000);
    assert.equal(q.amount, 1000);
    assert.ok(q.warnings.some((w) => /entered after later-dated bills/.test(w)), JSON.stringify(q.warnings));
    await deduct(sep, 1000);
    const dec = await postedBill(ids.goods, "2026-12-01", 500000);
    assert.equal((await quote(dec)).base, 500000, "after that every rupee is above the limit, nothing taxed twice");
  });

  it("one challan pays either company deductees (0020) or non-company deductees (0021)", async () => {
    const c = await postedBill(ids.company, "2026-12-02", 40000);
    const f = await postedBill(ids.firm, "2026-12-03", 40000);
    ids.dedCompany = (await deduct(c, 800)).id;
    ids.dedFirm = (await deduct(f, 800)).id;
    const base = { depositDate: "2026-12-20", bsrCode: "0510308", challanSerialNo: "00901", accountCode: "1200" };
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedCompany, ids.dedFirm], taxAmount: 1600 }, admin)), 422, /0020|0021|company deductees/i);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedCompany] }, admin)), 400, /Tax amount/);
    const ch = ok(await call(api.createChallan({ ...base, deductionIds: [ids.dedCompany], taxAmount: 800 }, admin)));
    ids.chCompany = ch.id;
    assert.equal(ch.majorHead, "0020");
    const list = await api.listChallans({ fy: "2026-27" });
    const row = list.find((x) => x.id === ch.id);
    assert.equal(row?.majorHead, "0020");
    const firmOnly = ok(await call(api.createChallan({ ...base, challanSerialNo: "00902", deductionIds: [ids.dedFirm], taxAmount: 800 }, admin)));
    assert.equal((await api.listChallans({ fy: "2026-27" })).find((x) => x.id === firmOnly.id)?.majorHead, "0021");
    const pending = await api.pendingDeposits(NOW);
    assert.ok(pending.every((p) => p.majorHead === "0020" || p.majorHead === "0021"));
  });

  it("Form 16A numbers only on deposited deductions", async () => {
    const b = await postedBill(ids.firm, "2026-12-10", 45000);
    const d = await deduct(b, 900);
    rejected(await call(api.updateDeduction(d.id, { certificateNo: "ABCDEFG" }, admin)), 409, /deposited/);
    ok(await call(api.updateDeduction(d.id, { notes: "Waiting for the challan" }, admin)));
    ok(await call(api.updateDeduction(ids.dedCompany, { certificateNo: "FQWERTY" }, admin)));
    assert.equal((await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: ids.dedCompany } })).certificateNo, "FQWERTY");
    // A challan whose deductions carry Form 16A numbers is not reversed by mistake
    rejected(await call(api.reverseChallan(ids.chCompany, { reason: "Entered twice" }, admin)), 409, /Form 16A/);
    ok(await call(api.updateDeduction(ids.dedCompany, { certificateNo: null }, admin)));
    ok(await call(api.reverseChallan(ids.chCompany, { reason: "Entered twice" }, admin)));
    const back = (await api.pendingDeposits(NOW)).find((p) => p.id === ids.dedCompany);
    assert.equal(back?.status, "PENDING_DEPOSIT");
    assert.equal(back?.majorHead, "0020");
  });

  it("customer TDS: certificate date not before the deduction, defaults to today when received", async () => {
    const inv = ok(await call(docs.createDoc("invoices", {
      partyId: ids.customer, date: "2026-12-06", lines: [{ itemId: ids.item, description: "Flange", qty: 100, rate: 1420, gstRate: 18 }],
    }, admin)));
    ok(await call(actions.runAction("invoices", inv.id, "issue", undefined, {}, admin)));
    rejected(await call(api.createReceivable({
      invoiceId: inv.id, sectionCode: "194Q", amount: 142, date: "2026-12-10", certificateStatus: "RECEIVED", certificateNo: "FBQHZXA", certificateDate: "2026-12-08",
    }, admin)), 422, /certificate date/i);
    const res = ok(await call(api.createReceivable({
      invoiceId: inv.id, sectionCode: "194Q", amount: 142, date: "2026-12-10", certificateStatus: "RECEIVED", certificateNo: "FBQHZXA",
    }, admin)));
    const rec = await prisma.tdsReceivable.findUniqueOrThrow({ where: { id: res.id } });
    const { todayISO } = await import("../src/lib/format");
    assert.equal(rec.certificateDate?.toISOString().slice(0, 10), todayISO(), "received today, not on the deduction date");
    rejected(await call(api.updateReceivable(res.id, { certificateDate: "2026-12-01" }, admin)), 422, /certificate date/i);

    // A section we no longer deduct under (inactive) can still be the customer's section
    await prisma.tdsSection.update({ where: { code: "194Q" }, data: { isActive: false } });
    const inv2 = ok(await call(docs.createDoc("invoices", {
      partyId: ids.customer, date: "2026-12-07", lines: [{ itemId: ids.item, description: "Flange", qty: 50, rate: 1420, gstRate: 18 }],
    }, admin)));
    ok(await call(actions.runAction("invoices", inv2.id, "issue", undefined, {}, admin)));
    ok(await call(api.createReceivable({ invoiceId: inv2.id, sectionCode: "194Q", amount: 71, date: "2026-12-12" }, admin)));
    await prisma.tdsSection.update({ where: { code: "194Q" }, data: { isActive: true } });
  });

  it("26Q remark C only for the higher no-PAN rate, also after the section rate changes", async () => {
    const b = await postedBill(ids.agent, "2026-10-05", 30000);
    await prisma.tdsSection.update({ where: { code: "194H" }, data: { rateIndividual: 5, rateOthers: 5 } });
    const d = await deduct(b, 1500);
    // Finance Act cuts the rate to 2 %: the 5 % deduction was the normal rate then, not a no-PAN rate
    await prisma.tdsSection.update({ where: { code: "194H" }, data: { rateIndividual: 2, rateOthers: 2 } });
    const ret = await api.quarterlyReturn("2026-27", 3, NOW);
    const row = ret.rows.find((r) => r.id === d.id);
    assert.ok(row);
    assert.equal(row.remark, "", "no remark for a normal-rate deduction");
    assert.equal(row.higherRate, false);
    const inop = await postedBill(ids.agent, "2026-10-06", 30000);
    const di = await deduct(inop, 6000, { panInoperative: true });
    const ret2 = await api.quarterlyReturn("2026-27", 3, NOW);
    assert.equal(ret2.rows.find((r) => r.id === di.id)?.remark, "C", "inoperative PAN: higher rate, remark C");
  });
});

describe("TDS rules added in the review", () => {
  it("counts credits dated after a bill towards the annual limit only", () => {
    const base = { thresholdSingle: 30000, thresholdAnnual: 100000, method: "AGGREGATE" as const };
    const crossed = T.applyThresholds({ ...base, thisBase: 18500, priorCredits: 0, alreadyTaxed: 0, laterCredits: 90000 });
    assert.equal(crossed.aggregate, 18500);
    assert.equal(crossed.yearTotal, 108500);
    assert.equal(crossed.base, 18500, "no catch-up of later bills");
    assert.equal(crossed.catchUp, 0);
    assert.match(crossed.reason, /dated after this one/);
    const within = T.applyThresholds({ ...base, thisBase: 18500, priorCredits: 10000, alreadyTaxed: 0, laterCredits: 50000 });
    assert.equal(within.yearTotal, 78500);
    assert.equal(within.base, 0);
    const catchUp = T.applyThresholds({ ...base, thisBase: 10000, priorCredits: 18500, alreadyTaxed: 0, laterCredits: 90000 });
    assert.equal(catchUp.base, 28500, "this bill plus the earlier untaxed credit");
    assert.equal(catchUp.catchUp, 18500);
    // without later credits the result is unchanged
    assert.deepEqual(
      T.applyThresholds({ ...base, thisBase: 18500, priorCredits: 42000, alreadyTaxed: 42000 }).base,
      T.applyThresholds({ ...base, thisBase: 18500, priorCredits: 42000, alreadyTaxed: 42000, laterCredits: 0, laterShortfall: 0 }).base,
    );
  });

  it("194Q: a backdated bill carries the excess that later deductions missed", () => {
    const base = { thresholdSingle: null, thresholdAnnual: 5000000, method: "EXCESS" as const };
    const short = T.applyThresholds({ ...base, thisBase: 1000000, priorCredits: 0, alreadyTaxed: 0, laterCredits: 7000000, laterShortfall: 1000000 });
    assert.equal(short.base, 1000000);
    assert.equal(short.yearTotal, 8000000);
    const none = T.applyThresholds({ ...base, thisBase: 1000000, priorCredits: 0, alreadyTaxed: 0, laterCredits: 7000000, laterShortfall: 0 });
    assert.equal(none.base, 0, "the later bills that cross the limit carry the TDS");
    assert.match(none.reason, /later bills/);
    const own = T.applyThresholds({ ...base, thisBase: 3000000, priorCredits: 4000000, alreadyTaxed: 0, laterShortfall: 500000 });
    assert.equal(own.base, 2000000, "the larger of this bill's own excess and the later shortfall");
  });

  it("major head and the higher no-PAN rate", () => {
    assert.equal(T.challanMajorHead("COMPANY"), "0020");
    for (const t of ["INDIVIDUAL", "HUF", "FIRM", "AOP", "TRUST", "OTHER"] as const) assert.equal(T.challanMajorHead(t), "0021");
    const s194H = { code: "194H", rateIndividual: 2, rateOthers: 2, rateNoPan: 20, thresholdSingle: null, thresholdAnnual: 20000 };
    const row = { rate: 5, panNo: "ABCPA7777G", lowerDeductionCertNo: null, deducteeType: "INDIVIDUAL" as const };
    assert.equal(T.isHigherRateDeduction(row, s194H), false, "5% was the normal rate before a rate cut");
    assert.equal(T.isHigherRateDeduction({ ...row, rate: 20 }, s194H), true, "PAN inoperative");
    assert.equal(T.isHigherRateDeduction({ ...row, panNo: null }, s194H), true, "no PAN");
    assert.equal(T.isHigherRateDeduction({ ...row, rate: 20, lowerDeductionCertNo: "LDC-1" }, s194H), false);
    const s194Q = { code: "194Q", rateIndividual: 0.1, rateOthers: 0.1, rateNoPan: 5, thresholdSingle: null, thresholdAnnual: 5000000 };
    assert.equal(T.isHigherRateDeduction({ ...row, rate: 5, deducteeType: "COMPANY" }, s194Q), true);
    assert.equal(T.isHigherRateDeduction({ ...row, rate: 0.1, deducteeType: "COMPANY" }, s194Q), false);
  });
});
