import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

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

const admin: SessionUser = { id: 1, email: "tds-admin@test", name: "TDS Admin", role: "ADMIN" };
const NOW = new Date("2026-12-24T06:30:00.000Z");

let db: TestDb;
let prisma: PrismaClient;
let api: typeof import("../src/server/api/tds");
let docs: typeof import("../src/server/api/documents");
let actions: typeof import("../src/server/api/actions");
let ext: typeof import("../src/server/api/ext/tds");
let perms: typeof import("../src/lib/permissions");

const ids: Record<string, number> = {};

async function journalOf(id: number | null | undefined) {
  assert.ok(id, "journal id");
  const je = await prisma.journalEntry.findUniqueOrThrow({ where: { id }, include: { lines: { include: { account: true } } } });
  const net: Record<string, number> = {};
  for (const l of je.lines) net[l.account.code] = Math.round(((net[l.account.code] ?? 0) + Number(l.debit) - Number(l.credit)) * 100) / 100;
  assert.equal(Number(je.totalDebit), Number(je.totalCredit), "journal is balanced");
  return { je, net };
}

async function postedBill(partyId: number, date: string, taxable: number, gstRate = 18): Promise<number> {
  const created = ok(await call(docs.createDoc("vendor-bills", {
    partyId, date, lines: [{ description: "Job work / goods", qty: 1, rate: taxable, gstRate }],
  }, admin)));
  ok(await call(actions.runAction("vendor-bills", created.id, "post", undefined, {}, admin)));
  return created.id;
}

const bill = (id: number) => prisma.vendorBill.findUniqueOrThrow({ where: { id } });

describe("TDS end to end", () => {
  before(async () => {
    db = await setupPrismaTestDb();
    prisma = db.prisma;
    api = await import("../src/server/api/tds");
    docs = await import("../src/server/api/documents");
    actions = await import("../src/server/api/actions");
    ext = await import("../src/server/api/ext/tds");
    perms = await import("../src/lib/permissions");
    for (const [code, name, type] of [
      ["1005", "Cash", "ASSET"], ["1100", "Sundry Debtors", "ASSET"], ["1200", "Bank - Sinhagad", "ASSET"], ["1300", "Stock", "ASSET"],
      ["1305", "Input GST", "ASSET"], ["2100", "Sundry Creditors", "LIABILITY"], ["2210", "Output CGST", "LIABILITY"],
      ["2220", "Output SGST", "LIABILITY"], ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"],
      ["5100", "Purchases", "EXPENSE"], ["5790", "Round Off", "EXPENSE"], ["5800", "Rent", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "TDS Test Forge", gstin: "27ABCDE1234F1Z0", stateCode: 27 } });
    const mk = (code: string, name: string, data: Record<string, unknown> = {}) =>
      prisma.party.create({ data: { code, name, type: "SUPPLIER", stateCode: 27, ...data } });
    ids.contractor = (await mk("S-1", "Toolroom Services Pvt Ltd", { panNo: "AAFCT6789D", tdsApplicable: true, tdsSection: "194C" })).id;
    ids.firm = (await mk("S-2", "Jobworks Firm", { panNo: "AAKFI5821M", tdsApplicable: true, tdsSection: "194C" })).id;
    ids.noPan = (await mk("S-3", "Unregistered Fabricator", { tdsApplicable: true, tdsSection: "194C" })).id;
    ids.goods = (await mk("S-4", "Steel Mills Ltd", { panNo: "AAACJ7788K", tdsApplicable: true, tdsSection: "194Q" })).id;
    ids.plain = (await mk("S-5", "Stationery Shop", { gstin: "27ABCPK1234L1Z9" })).id;
    ids.customer = (await prisma.party.create({ data: { code: "C-1", name: "Big Buyer Ltd", type: "CUSTOMER", stateCode: 27, gstin: "27AAACB1234C1Z5" } })).id;
    ids.item = (await prisma.item.create({ data: { code: "TDS-ITEM", name: "Flange", type: "FINISHED", gstRate: 18, hsnCode: "848310" } })).id;
    const s = await prisma.tdsSection.findMany();
    for (const x of s) ids[`sec:${x.code}`] = x.id;
  });

  after(async () => { await db.cleanup(); });

  it("ships the default section master and validates section edits", async () => {
    const sections = await api.listSections();
    const c = sections.find((x) => x.code === "194C");
    assert.ok(c, "194C is seeded by the migration");
    assert.equal(c.rateIndividual, 1);
    assert.equal(c.rateOthers, 2);
    assert.equal(c.thresholdSingle, 30000);
    assert.equal(c.thresholdAnnual, 100000);
    assert.equal(sections.find((x) => x.code === "194Q")?.method, "EXCESS");
    assert.ok(sections.some((x) => x.code === "194J(b)"));

    const created = ok(await call(api.createSection({ code: "194 o", name: "E-commerce operator", rateIndividual: "0.1", rateOthers: 0.1, thresholdAnnual: 500000 }, admin)));
    assert.equal(created.code, "194O", "code normalised");
    rejected(await call(api.createSection({ code: "194o", name: "Dup", rateIndividual: 1, rateOthers: 1 }, admin)), 409, /already exists/);
    rejected(await call(api.createSection({ code: "X94", name: "Bad", rateIndividual: 1, rateOthers: 1 }, admin)), 400, /Section code/);
    rejected(await call(api.createSection({ code: "194Z", name: "Bad rate", rateIndividual: 150, rateOthers: 1 }, admin)), 400, /percentage/);
    ok(await call(api.updateSection(created.id, { rateOthers: 1, thresholdAnnual: null, isActive: false }, admin)));
    const after = await prisma.tdsSection.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(Number(after.rateOthers), 1);
    assert.equal(after.thresholdAnnual, null);
    assert.equal(after.isActive, false);
    ok(await call(api.deleteSection(created.id, admin)));
    assert.equal(await prisma.auditLog.count({ where: { entity: "TdsSection" } }), 3);
  });

  it("deducts 194C on a single bill above 30,000: journal, settlement payment and register row", async () => {
    ids.billA = await postedBill(ids.contractor, "2026-10-14", 42000);
    const q = await api.vendorBillTdsQuote(ids.billA, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(q.section?.code, "194C");
    assert.equal(q.deducteeType, "COMPANY", "4th PAN character C");
    assert.equal(q.rate, 2);
    assert.equal(q.thisBase, 42000, "taxable value excluding GST");
    assert.equal(q.base, 42000);
    assert.equal(q.amount, 840);
    assert.equal(q.dueDate, "2026-11-07");
    assert.equal(q.financialYear, "2026-27");
    assert.equal(q.quarter, 3);
    assert.equal(q.canDeduct, true, JSON.stringify(q.blockers));

    rejected(await call(api.deductOnVendorBill(ids.billA, { expectedAmount: 800 }, admin)), 409, /now ₹840/);
    const res = ok(await call(api.deductOnVendorBill(ids.billA, { expectedAmount: 840, notes: "Tool repair" }, admin)));
    assert.match(res.number, /^TDS-\d{2}-00001$/);
    ids.dedA = res.id;

    const ded = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: res.id } });
    assert.equal(ded.status, "PENDING_DEPOSIT");
    assert.equal(Number(ded.baseAmount), 42000);
    assert.equal(Number(ded.amount), 840);
    assert.equal(ded.panNo, "AAFCT6789D");
    assert.equal(ded.deducteeType, "COMPANY");
    assert.equal(ded.financialYear, "2026-27");
    assert.equal(ded.quarter, 3);
    assert.equal(ded.refType, "VENDOR_BILL");
    assert.equal(ded.refId, ids.billA);

    const b = await bill(ids.billA);
    assert.equal(Number(b.amountPaid), 840, "settled like a payment");
    assert.equal(Number(b.tdsAmount), 840);
    assert.equal(b.status, "PARTIALLY_PAID");
    const pay = await prisma.payment.findUniqueOrThrow({ where: { id: ded.paymentId ?? -1 } });
    assert.equal(pay.mode, "TDS");
    assert.equal(pay.direction, "PAYMENT");
    assert.equal(pay.vendorBillId, ids.billA);
    assert.equal(pay.partyId, ids.contractor);
    assert.equal(Number(pay.amount), 840);
    assert.equal(pay.reference, ded.number);
    const { net } = await journalOf(ded.journalEntryId);
    assert.deepEqual(net, { "2100": 840, "2240": -840 }, "Dr Sundry Creditors / Cr TDS Payable");
    assert.ok(await prisma.account.findUnique({ where: { code: "2240" } }), "TDS Payable is created on first use");

    rejected(await call(api.deductOnVendorBill(ids.billA, {}, admin)), 409, /already deducted/);
    rejected(await call(actions.runAction("vendor-bills", ids.billA, "cancel", undefined, {}, admin)), 409);

    // The supplier is paid the rest: the bill closes at total − TDS
    ok(await call(actions.runAction("vendor-bills", ids.billA, "pay", undefined, { amount: 48720, mode: "BANK", date: "2026-11-14" }, admin)));
    const paid = await bill(ids.billA);
    assert.equal(paid.status, "PAID");
    assert.equal(Number(paid.amountPaid), 49560);
  });

  it("skips a bill below the thresholds and catches it up once the year total crosses 1,00,000", async () => {
    ids.billB = await postedBill(ids.contractor, "2026-11-18", 18500);
    const below = await api.vendorBillTdsQuote(ids.billB, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(below.priorCredits, 42000);
    assert.equal(below.aggregate, 60500);
    assert.equal(below.base, 0);
    assert.equal(below.applies, false);
    assert.equal(below.canDeduct, false);
    rejected(await call(api.deductOnVendorBill(ids.billB, {}, admin)), 422, /Below the threshold/);
    const forced = await api.vendorBillTdsQuote(ids.billB, { ...api.EMPTY_QUOTE_INPUT, ignoreThreshold: true }, NOW);
    assert.equal(forced.amount, 370, "can still deduct when asked");

    ids.billC = await postedBill(ids.contractor, "2026-12-05", 46000);
    const q = await api.vendorBillTdsQuote(ids.billC, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(q.priorCredits, 60500);
    assert.equal(q.alreadyTaxed, 42000);
    assert.equal(q.aggregate, 106500);
    assert.equal(q.base, 64500, "this bill plus the untaxed 18,500");
    assert.equal(q.catchUp, 18500);
    assert.equal(q.amount, 1290);
    assert.deepEqual(q.priorBills.map((p) => [p.number, p.taxed]), [[(await bill(ids.billA)).number, 42000], [(await bill(ids.billB)).number, 0]]);
    const res = ok(await call(api.deductOnVendorBill(ids.billC, { expectedAmount: 1290 }, admin)));
    ids.dedC = res.id;
    assert.equal(res.base, 64500);
    assert.equal(Number((await bill(ids.billC)).tdsAmount), 1290);

    // The skipped bill is now covered by the catch-up: nothing more to deduct on it
    const again = await api.vendorBillTdsQuote(ids.billB, { ...api.EMPTY_QUOTE_INPUT, ignoreThreshold: true }, NOW);
    assert.equal(again.coveredByLater, 18500);
    assert.equal(again.base, 0);
    assert.equal(again.canDeduct, false);

    // A later bill after the crossing is taxed on its own value only
    ids.billD2 = await postedBill(ids.contractor, "2026-12-15", 10000);
    const later = await api.vendorBillTdsQuote(ids.billD2, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(later.alreadyTaxed, 106500);
    assert.equal(later.base, 10000);
    assert.equal(later.amount, 200);
  });

  it("uses the PAN type, the no-PAN rate, base overrides and lower-deduction certificates", async () => {
    ids.billF = await postedBill(ids.firm, "2026-11-10", 36000);
    const firm = await api.vendorBillTdsQuote(ids.billF, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(firm.deducteeType, "FIRM");
    assert.equal(firm.rate, 2);
    assert.equal(firm.amount, 720);
    const lower = await api.vendorBillTdsQuote(ids.billF, api.parseQuoteInput({ baseAmount: "30000" }), NOW);
    assert.equal(lower.base, 30000);
    assert.equal(lower.amount, 600);
    const tooHigh = await api.vendorBillTdsQuote(ids.billF, api.parseQuoteInput({ baseAmount: 40000 }), NOW);
    assert.match(tooHigh.blockers[0]?.message ?? "", /cannot be more than/);
    const cert = await api.vendorBillTdsQuote(ids.billF, api.parseQuoteInput({ lowerDeductionCertNo: "LDC/26/0042", lowerRate: "0.5" }), NOW);
    assert.equal(cert.rate, 0.5);
    assert.equal(cert.rateBasis, "LOWER_CERT");
    assert.equal(cert.amount, 180);
    const certTooHigh = await api.vendorBillTdsQuote(ids.billF, api.parseQuoteInput({ lowerDeductionCertNo: "LDC/26/0042", lowerRate: 5 }), NOW);
    assert.equal(certTooHigh.canDeduct, false);
    assert.throws(() => api.parseQuoteInput({ lowerRate: 1 }), /certificate number and its rate/);
    const inoperative = await api.vendorBillTdsQuote(ids.billF, api.parseQuoteInput({ panInoperative: "true" }), NOW);
    assert.equal(inoperative.rate, 20);
    assert.equal(inoperative.rateBasis, "NO_PAN");

    // Individual / HUF: 1 %
    await prisma.party.update({ where: { id: ids.firm }, data: { panNo: "ABCPK1234L" } });
    assert.equal((await api.vendorBillTdsQuote(ids.billF, api.EMPTY_QUOTE_INPUT, NOW)).rate, 1);
    await prisma.party.update({ where: { id: ids.firm }, data: { panNo: "AAKFI5821M" } });

    ids.billN = await postedBill(ids.noPan, "2026-12-01", 40000);
    const noPan = await api.vendorBillTdsQuote(ids.billN, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(noPan.party.pan, null);
    assert.equal(noPan.rate, 20, "s.206AA");
    assert.equal(noPan.rateBasis, "NO_PAN");
    assert.equal(noPan.amount, 8000);
    assert.ok(noPan.warnings.some((w) => /no valid PAN/.test(w)));
    const noPanCert = await api.vendorBillTdsQuote(ids.billN, api.parseQuoteInput({ lowerDeductionCertNo: "X", lowerRate: 1 }), NOW);
    assert.match(noPanCert.blockers.map((b) => b.message).join(" "), /needs a valid/);
    ids.dedN = ok(await call(api.deductOnVendorBill(ids.billN, { input: { deducteeType: "INDIVIDUAL" }, expectedAmount: 8000 }, admin))).id;
    const dn = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: ids.dedN } });
    assert.equal(dn.deducteeType, "INDIVIDUAL");
    assert.equal(dn.panNo, null);
    assert.equal(Number(dn.rate), 20);

    // A party that is not TDS applicable: a section must be chosen, the GSTIN gives the PAN
    ids.billP = await postedBill(ids.plain, "2026-12-02", 5000);
    const plain = await api.vendorBillTdsQuote(ids.billP, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(plain.section, null);
    assert.match(plain.blockers.map((b) => b.message).join(" "), /Choose the TDS section/);
    assert.equal(plain.party.pan, "ABCPK1234L");
    assert.equal(plain.party.panSource, "GSTIN");
  });

  it("reverses a deduction that is not deposited and lets it be deducted again", async () => {
    const first = ok(await call(api.deductOnVendorBill(ids.billF, { input: { baseAmount: 30000 }, expectedAmount: 600 }, admin)));
    const d = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: first.id } });
    rejected(await call(api.cancelDeduction(first.id, {}, admin)), 400, /Reason/);
    ok(await call(api.cancelDeduction(first.id, { reason: "Base entered wrong" }, admin)));
    const cancelled = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: first.id } });
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.paymentId, null);
    assert.equal(await prisma.payment.count({ where: { id: d.paymentId ?? -1 } }), 0, "the settlement payment is removed");
    const b = await bill(ids.billF);
    assert.equal(Number(b.amountPaid), 0);
    assert.equal(Number(b.tdsAmount), 0);
    assert.equal(b.status, "POSTED");
    const reversal = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { startsWith: `Reversal of TDS ${d.number}` } } });
    const { net } = await journalOf(reversal.id);
    assert.deepEqual(net, { "2240": 600, "2100": -600 });
    rejected(await call(api.cancelDeduction(first.id, { reason: "again" }, admin)), 409, /already reversed/);

    const again = ok(await call(api.deductOnVendorBill(ids.billF, { expectedAmount: 720 }, admin)));
    ids.dedF = again.id;
    assert.equal(Number((await bill(ids.billF)).tdsAmount), 720);
  });

  it("taxes 194Q purchases only above 50 lakh per seller per year", async () => {
    ids.g1 = await postedBill(ids.goods, "2026-10-01", 4000000);
    const g1 = await api.vendorBillTdsQuote(ids.g1, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(g1.method, "EXCESS");
    assert.equal(g1.base, 0);
    assert.equal(g1.canDeduct, false);
    ids.g2 = await postedBill(ids.goods, "2026-11-01", 3000000);
    const g2 = await api.vendorBillTdsQuote(ids.g2, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(g2.aggregate, 7000000);
    assert.equal(g2.base, 2000000);
    assert.equal(g2.amount, 2000);
    ids.dedG2 = ok(await call(api.deductOnVendorBill(ids.g2, { expectedAmount: 2000 }, admin))).id;
    ids.g3 = await postedBill(ids.goods, "2026-12-01", 1000000);
    const g3 = await api.vendorBillTdsQuote(ids.g3, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(g3.alreadyTaxed, 2000000);
    assert.equal(g3.base, 1000000);
    assert.equal(g3.amount, 1000);
  });

  it("refuses draft bills", async () => {
    const draft = ok(await call(docs.createDoc("vendor-bills", { partyId: ids.contractor, date: "2026-12-20", lines: [{ description: "Draft", qty: 1, rate: 50000, gstRate: 18 }] }, admin)));
    const q = await api.vendorBillTdsQuote(draft.id, api.EMPTY_QUOTE_INPUT, NOW);
    assert.equal(q.blockers[0]?.status, 409);
    rejected(await call(api.deductOnVendorBill(draft.id, {}, admin)), 409, /Post the vendor bill/);
    rejected(await call(api.vendorBillTdsQuote(999999)), 404);
  });

  it("records a challan only for pending deductions of one section and quarter, with the exact tax total", async () => {
    const base = { depositDate: "2026-11-06", bsrCode: "0510308", challanSerialNo: "00412" };
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA], taxAmount: 800 }, admin)), 422, /must equal/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA, ids.dedG2], depositDate: "2026-12-20", taxAmount: 2840 }, admin)), 422, /one section/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA], bsrCode: "12345", taxAmount: 840 }, admin)), 400, /7 digits/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA], depositDate: "2026-10-01", taxAmount: 840 }, admin)), 422, /before the date of deduction/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA], cin: "05103080611202600413", taxAmount: 840 }, admin)), 422, /does not match/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA, ids.dedA], taxAmount: 1680 }, admin)), 422, /twice/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA], accountCode: "2100", taxAmount: 840 }, admin)), 422, /bank or cash/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [], taxAmount: 840 }, admin)), 400);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA] }, admin)), 400, /Tax amount is required/);

    const res = ok(await call(api.createChallan({ ...base, deductionIds: [ids.dedA], taxAmount: 840 }, admin)));
    ids.challanA = res.id;
    assert.equal(res.taxAmount, 840);
    assert.equal(res.totalAmount, 840);
    const ch = await prisma.tdsChallan.findUniqueOrThrow({ where: { id: res.id } });
    assert.equal(ch.cin, "05103080611202600412");
    assert.equal(ch.financialYear, "2026-27");
    assert.equal(ch.quarter, 3);
    assert.equal(ch.sectionId, ids["sec:194C"]);
    const { net } = await journalOf(ch.journalEntryId);
    assert.deepEqual(net, { "2240": 840, "1200": -840 }, "Dr TDS Payable / Cr Bank");
    const ded = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: ids.dedA } });
    assert.equal(ded.status, "DEPOSITED");
    assert.equal(ded.challanId, res.id);

    rejected(await call(api.cancelDeduction(ids.dedA, { reason: "late" }, admin)), 409, /reverse the challan first/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedA], challanSerialNo: "00413", taxAmount: 840 }, admin)), 409, /already deposited/);
    rejected(await call(api.createChallan({ ...base, deductionIds: [ids.dedG2], taxAmount: 2000 }, admin)), 409, /already has this BSR code/);
  });

  it("adds interest and late fee to the challan journal and can reverse a challan", async () => {
    // Firm deduction of 10 Nov deposited on 20 Dec: late, interest 1.5 % × 2 months on 720
    const res = ok(await call(api.createChallan({
      deductionIds: [ids.dedF], depositDate: "2026-12-20", bsrCode: "0510308", challanSerialNo: "00577", taxAmount: 720, interest: 22, lateFee: 0, accountCode: "1200",
    }, admin)));
    assert.deepEqual(res.warnings, []);
    const ch = await prisma.tdsChallan.findUniqueOrThrow({ where: { id: res.id } });
    assert.equal(Number(ch.totalAmount), 742);
    const { net } = await journalOf(ch.journalEntryId);
    assert.deepEqual(net, { "2240": 720, "5910": 22, "1200": -742 });
    const low = ok(await call(api.createChallan({
      deductionIds: [ids.dedN], depositDate: "2026-12-20", bsrCode: "0510308", challanSerialNo: "00578", taxAmount: 8000, interest: 0,
    }, admin)));
    assert.equal(low.warnings.length, 0, "1 December deduction deposited on 20 December is on time");
    ok(await call(api.reverseChallan(low.id, { reason: "Entered against the wrong deduction" }, admin)));
    assert.equal((await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: ids.dedN } })).status, "PENDING_DEPOSIT");

    rejected(await call(api.reverseChallan(res.id, {}, admin)), 400, /Reason/);
    ok(await call(api.reverseChallan(res.id, { reason: "Duplicate entry" }, admin)));
    assert.equal(await prisma.tdsChallan.count({ where: { id: res.id } }), 0);
    const back = await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: ids.dedF } });
    assert.equal(back.status, "PENDING_DEPOSIT");
    assert.equal(back.challanId, null);
    const rev = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { startsWith: `Reversal of TDS challan ${ch.number}` } } });
    assert.deepEqual((await journalOf(rev.id)).net, { "1200": 742, "2240": -720, "5910": -22 });

    // Ledger check: TDS Payable equals what the register says is pending
    const gl = await api.glCheck();
    const pending = await prisma.tdsDeduction.aggregate({ where: { status: "PENDING_DEPOSIT" }, _sum: { amount: true } });
    assert.equal(gl.payable.ledger, Number(pending._sum.amount));
    assert.equal(gl.payable.difference, 0);
  });

  it("records TDS deducted by a customer, settles the invoice like a receipt and reverses it", async () => {
    const inv = ok(await call(docs.createDoc("invoices", {
      partyId: ids.customer, date: "2026-12-06", lines: [{ itemId: ids.item, description: "Flange", qty: 100, rate: 1420, gstRate: 18 }],
    }, admin)));
    rejected(await call(api.createReceivable({ invoiceId: inv.id, sectionCode: "194Q", amount: 142, date: "2026-12-10" }, admin)), 409, /open/);
    ok(await call(actions.runAction("invoices", inv.id, "issue", undefined, {}, admin)));

    rejected(await call(api.createReceivable({ invoiceId: inv.id, sectionCode: "194Z", amount: 142, date: "2026-12-10" }, admin)), 422, /not in the TDS section master/);
    rejected(await call(api.createReceivable({ invoiceId: inv.id, sectionCode: "194Q", amount: 500, date: "2026-12-10" }, admin)), 422, /cannot be more than/);
    rejected(await call(api.createReceivable({ invoiceId: inv.id, sectionCode: "194Q", amount: 142, date: "2026-12-01" }, admin)), 422, /before the invoice date/);
    rejected(await call(api.createReceivable({ invoiceId: inv.id, sectionCode: "194Q", amount: 142, certificateStatus: "RECEIVED" }, admin)), 422, /certificate number/);

    const res = ok(await call(api.createReceivable({ invoiceId: inv.id, sectionCode: "194q", amount: 142, date: "2026-12-10", notes: "As per 26AS" }, admin)));
    const rec = await prisma.tdsReceivable.findUniqueOrThrow({ where: { id: res.id } });
    assert.equal(rec.sectionCode, "194Q");
    assert.equal(rec.financialYear, "2026-27");
    assert.equal(rec.quarter, 3);
    assert.equal(rec.certificateStatus, "PENDING");
    const invoice = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    assert.equal(Number(invoice.amountPaid), 142);
    assert.equal(Number(invoice.tdsAmount), 142);
    assert.ok(["PARTIALLY_PAID", "OVERDUE"].includes(invoice.status), invoice.status);
    const pay = await prisma.payment.findUniqueOrThrow({ where: { id: rec.paymentId ?? -1 } });
    const ip = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: rec.invoicePaymentId ?? -1 } });
    assert.equal(pay.direction, "RECEIPT");
    assert.equal(pay.mode, "TDS");
    assert.deepEqual(
      [ip.date.toISOString(), Number(ip.amount), ip.mode, ip.reference],
      [pay.date.toISOString(), Number(pay.amount), pay.mode, pay.reference],
      "the invoice payment matches the receipt document exactly",
    );
    assert.deepEqual((await journalOf(rec.journalEntryId)).net, { "1310": 142, "1100": -142 }, "Dr TDS Receivable / Cr Sundry Debtors");

    ok(await call(api.updateReceivable(res.id, { certificateStatus: "RECEIVED", certificateNo: "FBQHZXA", certificateDate: "2026-12-20" }, admin)));
    rejected(await call(api.cancelReceivable(res.id, { reason: "x" }, admin)), 409, /already received/);
    rejected(await call(api.updateReceivable(res.id, { certificateNo: "" }, admin)), 422);
    ok(await call(api.updateReceivable(res.id, { certificateStatus: "PENDING" }, admin)));

    const gl = await api.glCheck();
    assert.equal(gl.receivable.ledger, 142);
    assert.equal(gl.receivable.difference, 0);

    ok(await call(api.cancelReceivable(res.id, { reason: "Customer revised the deduction" }, admin)));
    assert.equal(await prisma.tdsReceivable.count({ where: { id: res.id } }), 0);
    assert.equal(await prisma.payment.count({ where: { id: pay.id } }), 0);
    assert.equal(await prisma.invoicePayment.count({ where: { id: ip.id } }), 0);
    const reopened = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    assert.equal(Number(reopened.amountPaid), 0);
    assert.equal(Number(reopened.tdsAmount), 0);
    assert.ok(["ISSUED", "OVERDUE"].includes(reopened.status), reopened.status);
    assert.equal((await api.glCheck()).receivable.ledger, 0);

    ids.invoice = inv.id;
    ids.rec = ok(await call(api.createReceivable({ invoiceId: inv.id, sectionCode: "194Q", amount: 142, date: "2026-12-10" }, admin))).id;
  });

  it("builds the register, KPIs, pending deposits and the 26Q quarter", async () => {
    const f = api.parseTdsFilters(new URLSearchParams({ fy: "2026-27", quarter: "3" }), NOW);
    const rows = await api.registerRows(f, NOW);
    assert.equal(rows.length, 5, "A, C, N, F and G2 (the reversed one is left out)");
    const all = await api.registerRows({ ...f, status: "ALL" }, NOW);
    assert.equal(all.length, 6);
    const f194 = await api.registerRows({ ...f, sectionId: ids["sec:194Q"] }, NOW);
    assert.deepEqual(f194.map((r) => r.amount), [2000]);
    const byParty = await api.registerRows({ ...f, partyId: ids.contractor }, NOW);
    assert.equal(byParty.length, 2);

    const summary = api.sectionSummary(rows);
    const c = summary.find((s) => s.sectionCode === "194C");
    assert.ok(c);
    assert.equal(c.amount, 840 + 1290 + 8000 + 720);
    assert.equal(c.deposited, 840);

    const firm = rows.find((r) => r.id === ids.dedF);
    assert.ok(firm);
    assert.equal(firm.dueDate, "2026-12-07");
    assert.equal(firm.overdue, true, "10 November TDS not deposited by 7 December");
    assert.equal(firm.interest, 22);
    const dedC = rows.find((r) => r.id === ids.dedC);
    assert.equal(dedC?.overdue, false, "December TDS is due on 7 January");

    const kpis = await api.tdsKpis(NOW);
    assert.equal(kpis.financialYear, "2026-27");
    assert.equal(kpis.quarter, 3);
    assert.equal(kpis.deductedThisQuarter, 840 + 1290 + 8000 + 720 + 2000);
    assert.equal(kpis.pendingDeposit, 1290 + 8000 + 720 + 2000);
    assert.equal(kpis.overdueCount, 2, "the 1 and 10 November deductions were due on 7 December");
    assert.equal(kpis.overdue, 720 + 2000);
    assert.equal(kpis.overdueInterest, 22 + 60);
    assert.equal(kpis.receivableThisYear, 142);
    assert.equal(kpis.form16aPending, 1);

    const pending = await api.pendingDeposits(NOW);
    assert.equal(pending.length, 4);
    assert.equal(pending[0].id, ids.dedG2, "oldest first");

    const ret = await api.quarterlyReturn("2026-27", 3, NOW);
    assert.equal(ret.returnDueDate, "2027-01-31");
    assert.equal(ret.form16aDueDate, "2027-02-15");
    assert.equal(ret.deductor?.pan, "ABCDE1234F", "deductor PAN from the company GSTIN");
    assert.equal(ret.rows.length, 5);
    const noPanRow = ret.rows.find((r) => r.id === ids.dedN);
    assert.equal(noPanRow?.pan26q, "PANNOTAVBL");
    assert.equal(noPanRow?.remark, "C");
    assert.equal(noPanRow?.deducteeCode, "02");
    const aRow = ret.rows.find((r) => r.id === ids.dedA);
    assert.equal(aRow?.deducteeCode, "01");
    assert.equal(aRow?.creditDate, "2026-10-14");
    assert.equal(aRow?.bsrCode, "0510308");
    assert.equal(aRow?.challanDate, "2026-11-06");
    assert.equal(aRow?.challanSerialNo, "00412");
    assert.equal(ret.challans.length, 1);
    assert.equal(ret.ready, false);
    assert.ok(ret.readiness.some((r) => r.level === "error" && /not deposited/.test(r.message)));
    await assert.rejects(api.quarterlyReturn("2026-28", 3), /Financial year/);

    ok(await call(api.updateDeduction(ids.dedA, { certificateNo: "FORM16A-0001" }, admin)));
    assert.equal((await prisma.tdsDeduction.findUniqueOrThrow({ where: { id: ids.dedA } })).certificateNo, "FORM16A-0001");

    const csv = await api.tdsCsv("returns", new URLSearchParams({ fy: "2026-27", quarter: "3" }), NOW);
    assert.equal(csv.filename, "tds-26q-2026-27-q3.csv");
    assert.match(csv.csv, /PANNOTAVBL/);
    assert.match(csv.csv, /FORM16A-0001/);
    const reg = await api.tdsCsv("register", new URLSearchParams({ fy: "2026-27" }), NOW);
    assert.equal(reg.csv.split("\n").length, 6, "header + 5 rows");
    await assert.rejects(api.tdsCsv("nope", new URLSearchParams()), /Unknown TDS export/);
  });

  it("declares a permission for every route and serves them through the extension", async () => {
    const perm = (method: "GET" | "POST" | "PUT" | "DELETE", path: string) => ext.tdsExt.permission?.(method, path.split("/"));
    assert.deepEqual(perm("GET", "tds/deductions"), { kind: "module", module: "tds", action: "read" });
    assert.deepEqual(perm("GET", "tds/vendor-bills/5/quote"), { kind: "module", module: "tds", action: "read" });
    assert.deepEqual(perm("GET", "tds/export/register"), { kind: "module", module: "tds", action: "read" });
    for (const [m, p] of [
      ["POST", "tds/sections"], ["PUT", "tds/sections/1"], ["DELETE", "tds/sections/1"], ["POST", "tds/vendor-bills/1/deduct"],
      ["POST", "tds/deductions/1/cancel"], ["PUT", "tds/deductions/1"], ["POST", "tds/challans"], ["PUT", "tds/challans/1"],
      ["POST", "tds/challans/1/reverse"], ["POST", "tds/receivables"], ["PUT", "tds/receivables/1"], ["POST", "tds/receivables/1/cancel"],
    ] as const) assert.deepEqual(perm(m, p), { kind: "module", module: "tds", action: "write" }, `${m} ${p}`);
    assert.equal(perm("GET", "tds/nothing"), undefined);
    assert.equal(perm("DELETE", "tds/challans/1"), undefined);
    assert.equal(perm("GET", "vendor-bills/1"), undefined);
    assert.equal(perms.can("ADMIN", "tds", "write"), true);
    assert.equal(perms.can("MANAGER", "tds", "write"), true);
    assert.equal(perms.can("STAFF", "tds", "read"), true);
    assert.equal(perms.can("STAFF", "tds", "write"), false, "staff can look but not deduct or deposit");
    assert.equal(perms.can("OPERATOR", "tds", "read"), false);
    assert.equal(perms.can("PROJECT_ENGINEER", "tds", "read"), false);

    const quote = await ext.tdsExt.get?.(new NextRequest(`http://localhost/api/tds/vendor-bills/${ids.billD2}/quote?ignoreThreshold=false`), ["tds", "vendor-bills", String(ids.billD2), "quote"], admin);
    assert.equal(quote?.status, 200);
    assert.equal((await quote?.json()).amount, 200);
    const bad = await ext.tdsExt.get?.(new NextRequest("http://localhost/api/tds/vendor-bills/abc/quote"), ["tds", "vendor-bills", "abc", "quote"], admin);
    assert.equal(bad?.status, 400);
    const exp = await ext.tdsExt.get?.(new NextRequest("http://localhost/api/tds/export/pending"), ["tds", "export", "pending"], admin);
    assert.equal(exp?.headers.get("content-type"), "text/csv; charset=utf-8");
    const bytes = new Uint8Array(await exp!.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM so spreadsheets read the rupee sign");
    assert.match(new TextDecoder().decode(bytes), /"Number","Date"/);
    assert.equal(await ext.tdsExt.get?.(new NextRequest("http://localhost/api/items"), ["items"], admin), null, "other routes are left alone");

    // Audit trail for every mutation
    for (const entity of ["TdsDeduction", "TdsChallan", "TdsReceivable"]) {
      assert.ok(await prisma.auditLog.count({ where: { entity } }) > 0, `${entity} audited`);
    }
  });

  it("keeps posted journals balanced and the payable ledger in line with the bills", async () => {
    const lines = await prisma.journalLine.aggregate({ where: { journalEntry: { status: "POSTED" } }, _sum: { debit: true, credit: true } });
    assert.equal(Number(lines._sum.debit), Number(lines._sum.credit));
    // Sundry Creditors balance = what the open bills still owe (no other supplier entries in this test)
    const bills = await prisma.vendorBill.findMany({ where: { status: { notIn: ["DRAFT", "CANCELLED"] } } });
    const owed = bills.reduce((s, b) => s + Number(b.total) - Number(b.amountPaid) - Number(b.amountReturned), 0);
    const cr = await prisma.journalLine.aggregate({ where: { account: { code: "2100" }, journalEntry: { status: "POSTED" } }, _sum: { debit: true, credit: true } });
    assert.equal(Math.round((Number(cr._sum.credit) - Number(cr._sum.debit)) * 100) / 100, Math.round(owed * 100) / 100);
  });
});
