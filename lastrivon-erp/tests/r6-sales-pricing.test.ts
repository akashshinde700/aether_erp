import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import {
  chargeTax,
  computeDocTotals,
  defaultSupplyType,
  lineAmount,
  nearestRupeeRoundOff,
  supplyTaxMode,
} from "../src/lib/salesPricing";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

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
function rejected(result: CallResult, status: number, pattern?: RegExp): Json {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "Expected a useful domain error");
  if (pattern) assert.match(String(result.body.error), pattern);
  return result.body;
}

describe("round 6 · sales pricing (pure)", () => {
  it("line discount: qty × rate × (1 − d/100), exact to the paisa", () => {
    assert.equal(lineAmount(10, 1000, 10), 9000);
    assert.equal(lineAmount(3, 33.33, 12.5), 87.49, "99.99 × 0.875 = 87.49125 → 87.49");
    assert.equal(lineAmount(1.5, 2.33), 3.5, "3.495 rounds half-up, no float drift");
    assert.equal(lineAmount(2, 100, 0), 200);
    assert.equal(lineAmount(2, 100, 100), 0);
  });

  it("freight and packing carry their own GST: CGST + SGST intra-state, IGST inter-state, none when zero-rated", () => {
    const lines = [{ amount: 1000, gstRate: 18 }];
    const charges = { freight: 100, freightGstRate: 12, packing: 50, packingGstRate: 18 };
    const intra = computeDocTotals(lines, "INTRA", 0, charges);
    assert.equal(intra.taxableValue, 1150);
    assert.equal(intra.cgst, 90 + 6 + 4.5);
    assert.equal(intra.sgst, 90 + 6 + 4.5);
    assert.equal(intra.igst, 0);
    assert.equal(intra.total, 1351);
    const inter = computeDocTotals(lines, "INTER", 0, charges);
    assert.equal(inter.igst, 180 + 12 + 9);
    assert.equal(inter.cgst + inter.sgst, 0);
    assert.equal(inter.total, 1351);
    const zero = computeDocTotals(lines, "ZERO", 0, charges);
    assert.equal(zero.cgst + zero.sgst + zero.igst, 0);
    assert.equal(zero.total, 1150);
    assert.deepEqual(chargeTax(100, 12, "INTRA"), { cgst: 6, sgst: 6, igst: 0 });
    // The header discount is spread over the goods only, before GST.
    const disc = computeDocTotals([{ amount: 9000, gstRate: 18 }], "INTRA", 100, { freight: 200, freightGstRate: 12 });
    assert.equal(disc.taxableValue, 8900 + 200);
    assert.equal(disc.cgst, 801 + 12);
  });

  it("supply type: default from the GST registration; SEZ / export pay IGST, under LUT no GST", () => {
    assert.equal(defaultSupplyType("SEZ"), "SEZWP");
    assert.equal(defaultSupplyType("OVERSEAS"), "EXPWP");
    assert.equal(defaultSupplyType("UNREGISTERED"), "B2C");
    assert.equal(defaultSupplyType("CONSUMER"), "B2C");
    assert.equal(defaultSupplyType("REGULAR"), "B2B");
    assert.equal(supplyTaxMode("B2B", 27, 27), "INTRA");
    assert.equal(supplyTaxMode("B2B", 24, 27), "INTER");
    assert.equal(supplyTaxMode("SEZWP", 27, 27), "INTER", "SEZ is inter-state even inside the state");
    assert.equal(supplyTaxMode("DEXP", 27, 27), "INTRA");
    assert.equal(supplyTaxMode("DEXP", 29, 27), "INTER");
    assert.equal(supplyTaxMode("SEZWOP", 27, 27), "ZERO");
    assert.equal(supplyTaxMode("EXPWOP", 96, 27), "ZERO");
    assert.equal(nearestRupeeRoundOff(1351.4), -0.4);
    assert.equal(nearestRupeeRoundOff(1350.5), 0.5);
  });
});

describe("round 6 · sales pricing (server)", () => {
  let db: TestDb;
  let api: {
    createDoc: typeof import("../src/server/api/documents").createDoc;
    runAction: typeof import("../src/server/api/actions").runAction;
    reports: typeof import("../src/server/api/reports");
  };
  const users: Record<string, SessionUser> = {};
  let item: { id: number };
  const date = "2026-12-10";
  const period = "122026";
  const TERMS = { quotationTerms: "Offer valid for 15 days", salesOrderTerms: "Delivery ex-works", invoiceTerms: "Payment within 30 days" };

  const party = (code: string, extra: Record<string, unknown> = {}) =>
    db.prisma.party.create({ data: { code, name: `Customer ${code}`, type: "CUSTOMER", stateCode: 27, ...extra } });
  const invoice = (partyId: number, body: Record<string, unknown> = {}, user = users.staff) =>
    call(api.createDoc("invoices", { partyId, date, lines: [{ itemId: item.id, description: "Valve", qty: 10, rate: 1000 }], ...body }, user));
  const issue = (id: number) => call(api.runAction("invoices", id, "issue", undefined, {}, users.admin));
  const gstr1 = async () => ok(await call(api.reports.gstr1(new NextRequest(`http://localhost/api/reports/gstr-1?period=${period}`), users.admin)));

  before(async () => {
    db = await setupPrismaTestDb();
    const { prisma } = db;
    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"],
      ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"], ["2230", "Output IGST", "LIABILITY"],
      ["4100", "Sales", "INCOME"], ["5050", "COGS", "EXPENSE"], ["5790", "Round Off", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "Pricing Works", gstin: "27AAAAA0000A1Z5", stateCode: 27, addressLine: "Plot 1", city: "Pune", pincode: "411001", ...TERMS } });
    for (const [key, role] of [["admin", "ADMIN"], ["manager", "MANAGER"], ["staff", "STAFF"], ["head", "STAFF"]] as const) {
      const u = await prisma.user.create({ data: { email: `${key}@r6-pricing.test`, name: `Pricing ${key}`, role, passwordHash: "x" } });
      users[key] = { id: u.id, email: u.email, name: u.name, role };
    }
    await prisma.userGrant.create({ data: { userId: users.head.id, grant: "CREDIT_OVERRIDE" } });
    const uom = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    item = await prisma.item.create({ data: { code: "R6-VALVE", name: "Valve", type: "FINISHED", gstRate: 18, saleRate: 1000, hsnCode: "848180", uomId: uom.id } });
    const documents = await import("../src/server/api/documents");
    const actions = await import("../src/server/api/actions");
    api = { createDoc: documents.createDoc, runAction: actions.runAction, reports: await import("../src/server/api/reports") };
  });

  after(async () => {
    await db?.cleanup();
  });

  it("quotation → order → invoices: line discount, header discount share, freight on the first invoice, terms, HSN / unit snapshot, journal", async () => {
    const buyer = await party("R6-C1");
    rejected(await call(api.createDoc("quotations", {
      partyId: buyer.id, date, lines: [{ itemId: item.id, qty: 1, rate: 10, discountPct: 120 }],
    }, users.staff)), 422, /discount must be between 0 and 100/);
    const q = ok(await call(api.createDoc("quotations", {
      partyId: buyer.id, date, discount: 100, freight: 200, freightGstRate: 12, packing: 50,
      lines: [{ itemId: item.id, description: "Valve", qty: 10, rate: 1000, discountPct: 10 }],
    }, users.staff)));
    const quote = await db.prisma.quotation.findUniqueOrThrow({ where: { id: q.id }, include: { lines: true } });
    assert.equal(Number(quote.lines[0].discountPct), 10);
    assert.equal(Number(quote.lines[0].amount), 9000);
    assert.equal(Number(quote.subtotal), 9000);
    assert.equal(Number(quote.discount), 100);
    assert.equal(Number(quote.freight), 200);
    assert.equal(Number(quote.freightGstRate), 12);
    assert.equal(Number(quote.packingGstRate), 18, "charge GST defaults to 18%");
    // goods 8,900 @18% = 801 + 801; freight 200 @12% = 12 + 12; packing 50 @18% = 4.5 + 4.5
    assert.equal(Number(quote.cgst), 817.5);
    assert.equal(Number(quote.sgst), 817.5);
    assert.equal(Number(quote.total), 10785);
    assert.equal(quote.terms, TERMS.quotationTerms, "company default terms");

    const so = ok(await call(api.runAction("quotations", q.id, "convert", undefined, {}, users.staff)));
    const order = await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id }, include: { lines: true } });
    assert.equal(Number(order.lines[0].discountPct), 10, "line discount carried to the order");
    assert.equal(Number(order.lines[0].amount), 9000);
    assert.equal(Number(order.discount), 100);
    assert.equal(Number(order.subtotal), 8900, "an order's subtotal stays net of its header discount");
    assert.equal(Number(order.freight), 200);
    assert.equal(Number(order.packing), 50);
    assert.equal(Number(order.total), 10785);
    assert.equal(order.terms, quote.terms, "the offer's terms travel with it");

    // First invoice for half the order: SO line discount, half the header discount, all the charges.
    const i1 = ok(await invoice(buyer.id, { salesOrderId: so.id, lines: [{ itemId: item.id, description: "Valve", qty: 5, rate: 1000 }] }));
    const inv1 = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: i1.id }, include: { lines: true } });
    assert.equal(Number(inv1.lines[0].discountPct), 10);
    assert.equal(Number(inv1.lines[0].amount), 4500);
    assert.equal(inv1.lines[0].hsnCode, "848180", "HSN snapshot");
    assert.equal(inv1.lines[0].uom, "NOS", "unit snapshot");
    assert.equal(Number(inv1.discount), 50);
    assert.equal(Number(inv1.freight), 200);
    assert.equal(Number(inv1.packing), 50);
    assert.equal(Number(inv1.cgst), 400.5 + 12 + 4.5);
    assert.equal(Number(inv1.total), 4450 + 250 + 2 * 417);
    assert.equal(inv1.terms, TERMS.invoiceTerms);
    assert.equal(inv1.supplyType, "B2B");
    assert.equal(inv1.placeOfSupplyStateCode, 27);

    // The rest: freight is not charged twice; the discount left is billed.
    const i2 = ok(await invoice(buyer.id, { salesOrderId: so.id, lines: [{ itemId: item.id, description: "Valve", qty: 5, rate: 1000 }] }));
    const inv2 = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: i2.id } });
    assert.equal(Number(inv2.freight), 0, "freight rides on the first invoice only");
    assert.equal(Number(inv2.packing), 0);
    assert.equal(Number(inv2.discount), 50);
    assert.equal(Number(inv2.total), 4450 + 801);

    // Issue → balanced journal with freight & packing to 4150.
    ok(await issue(i1.id));
    const je = await db.prisma.journalEntry.findFirstOrThrow({
      where: { narration: { contains: inv1.number } }, include: { lines: { include: { account: true } } },
    });
    const debit = je.lines.reduce((s, l) => s + Number(l.debit), 0);
    const credit = je.lines.reduce((s, l) => s + Number(l.credit), 0);
    assert.ok(Math.abs(debit - credit) < 0.005, `balanced: ${debit} vs ${credit}`);
    const byCode = (code: string) => je.lines.filter((l) => l.account.code === code).reduce((s, l) => s + Number(l.credit) - Number(l.debit), 0);
    assert.equal(byCode("4150"), 250, "freight + packing recovered");
    assert.equal(byCode("4100"), 4450, "sales net of discounts");
    assert.equal(byCode("1100"), -Number(inv1.total));
    assert.equal((await db.prisma.account.findUniqueOrThrow({ where: { code: "4150" } })).name, "Freight & Packing Recovered");

    // GSTR-1: the charges are SAC rows; e-invoice: service lines inside the assessable value.
    const g1 = await gstr1();
    const sac9965 = g1.filing.hsn.find((r: Json) => r.hsn === "9965" && r.rt === 12);
    assert.equal(sac9965?.txval, 200);
    const goods = g1.filing.hsn.find((r: Json) => r.hsn === "848180" && r.rt === 18);
    assert.equal(goods?.txval, 4450);
    const einv = ok(await call(api.reports.eInvoiceJson(i1.id, users.admin)));
    const freightRow = einv.einvoice.ItemList.find((r: Json) => r.HsnCode === "9965");
    assert.equal(freightRow?.IsServc, "Y");
    assert.equal(freightRow?.AssAmt, 200);
    assert.equal(einv.einvoice.ValDtls.AssVal, 4700);
    assert.equal(einv.einvoice.ValDtls.TotInvVal, Number(inv1.total));
    assert.equal(einv.einvoice.TranDtls.SupTyp, "B2B");
  });

  it("ship-to address sets the place of supply (IGST out of state) and must belong to the customer", async () => {
    const buyer = await party("R6-C2");
    const other = await party("R6-C3");
    const gujarat = await db.prisma.partyAddress.create({ data: { partyId: buyer.id, label: "Surat plant", addressLine: "GIDC", stateCode: 24 } });
    const foreign = await db.prisma.partyAddress.create({ data: { partyId: other.id, label: "Other", addressLine: "Elsewhere", stateCode: 24 } });
    rejected(await invoice(buyer.id, { shipToAddressId: foreign.id }), 422);
    const created = ok(await invoice(buyer.id, { shipToAddressId: gujarat.id, freight: 100 }));
    const inv = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(inv.shipToAddressId, gujarat.id);
    assert.equal(inv.placeOfSupplyStateCode, 24);
    assert.equal(Number(inv.cgst), 0);
    assert.equal(Number(inv.igst), 1800 + 18, "goods and freight both IGST");
    assert.equal(Number(inv.total), 10000 + 100 + 1818);
    // Round to the nearest rupee: total stays within ±0.50 of the computed value.
    const rounded = ok(await invoice(buyer.id, { lines: [{ itemId: item.id, description: "Valve", qty: 1, rate: 99.9 }], roundToNearest: true }));
    const r = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: rounded.id } });
    assert.equal(Number(r.total) % 1, 0);
    assert.equal(Number(r.roundOff), nearestRupeeRoundOff(lineAmount(1, 99.9) * 1.18));
  });

  it("SEZ / export: IGST with payment, zero tax under LUT (LUT number required); GSTR-1 and e-invoice sections", async () => {
    const sez = await party("R6-SEZ", { gstRegType: "SEZ", gstin: "27AAACS1234A1Z5" });
    const withPay = ok(await invoice(sez.id));
    const wp = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: withPay.id } });
    assert.equal(wp.supplyType, "SEZWP", "SEZ customer defaults to SEZ with payment");
    assert.equal(Number(wp.igst), 1800, "IGST even inside the state");
    assert.equal(Number(wp.cgst), 0);
    rejected(await invoice(sez.id, { supplyType: "SEZWOP" }), 422, /LUT/);
    const lut = ok(await invoice(sez.id, { supplyType: "SEZWOP", lutNumber: "AD270326000123X" }));
    const wop = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: lut.id } });
    assert.equal(Number(wop.cgst) + Number(wop.sgst) + Number(wop.igst), 0);
    assert.equal(Number(wop.total), 10000);
    assert.equal(wop.lutNumber, "AD270326000123X");

    const overseas = await party("R6-EXP", { gstRegType: "OVERSEAS", stateCode: null });
    const exp = ok(await invoice(overseas.id, { supplyType: "EXPWOP", lutNumber: "AD270326000123X", freight: 500 }));
    const ex = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: exp.id } });
    assert.equal(ex.placeOfSupplyStateCode, 96, "export: other country");
    assert.equal(Number(ex.total), 10500, "no GST under LUT, freight included");

    for (const id of [withPay.id, lut.id, exp.id]) ok(await issue(id));
    const g1 = await gstr1();
    const sezInv = g1.filing.b2b.flatMap((b: Json) => b.inv).filter((i: Json) => i.inum === wp.number || i.inum === wop.number);
    assert.deepEqual(sezInv.map((i: Json) => i.inv_typ).sort(), ["SEWOP", "SEWP"]);
    const wopay = g1.filing.exp.find((e: Json) => e.exp_typ === "WOPAY");
    assert.ok(wopay?.inv.some((i: Json) => i.inum === ex.number), "export under LUT in the exp section");
    const einv = ok(await call(api.reports.eInvoiceJson(exp.id, users.admin)));
    assert.equal(einv.einvoice.TranDtls.SupTyp, "EXPWOP");
    assert.equal(einv.einvoice.BuyerDtls.Gstin, "URP");
  });

  it("direct invoice (no sales order) passes the credit-limit gate; an override needs the grant and is audited", async () => {
    const buyer = await party("R6-CL", { creditLimit: 5000 });
    const blocked = rejected(await invoice(buyer.id), 409, /Credit limit exceeded/);
    assert.equal(blocked.code, "CREDIT_LIMIT");
    assert.equal(blocked.canOverride, false);
    rejected(await invoice(buyer.id, { creditOverrideReason: "Customer paid advance" }), 403, /Credit override right/);
    assert.equal(rejected(await invoice(buyer.id, {}, users.head), 409).canOverride, true);
    const created = ok(await invoice(buyer.id, { creditOverrideReason: "Advance cheque received" }, users.head));
    const log = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "SalesInvoice", entityId: created.id, action: "CREDIT_OVERRIDE" } });
    assert.match(String(log.details), /Advance cheque received/);
    assert.equal(log.userId, users.head.id);
    assert.equal(await db.prisma.salesInvoice.count({ where: { partyId: buyer.id } }), 1, "blocked attempts saved nothing");
  });
});
