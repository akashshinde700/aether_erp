import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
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
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (pattern) assert.match(String(result.body.error), pattern);
}
const r2 = (n: number) => Math.round(n * 100) / 100;
const sum = (xs: number[]) => r2(xs.reduce((s, x) => s + x, 0));

const admin: SessionUser = { id: 1, email: "pi-admin@test", name: "PI Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "pi-staff@test", name: "PI Staff", role: "STAFF" };
const engineer: SessionUser = { id: 3, email: "pi-engineer@test", name: "PI Engineer", role: "PROJECT_ENGINEER" };
const operator: SessionUser = { id: 4, email: "pi-operator@test", name: "PI Operator", role: "OPERATOR" };

let db: TestDb;
before(async () => {
  db = await setupPrismaTestDb();
});
after(async () => {
  await db?.cleanup();
});

it("GST split: intra-state CGST + SGST, inter-state IGST, discounts, round off and line allocation", async () => {
  const { computeProformaTotals, isInterState, taxZoneError, headerDiscountPct, advanceRequestedAmount, taxByRate } = await import("../src/components/proforma/meta");
  const { computeTaxTotals } = await import("../src/lib/tax");

  const lines = [
    { qty: 10, rate: 1250, gstRate: 18 },
    { qty: 3, rate: 333.33, discountPct: 10, gstRate: 12 },
  ];
  const intra = computeProformaTotals(lines, false);
  assert.equal(intra.subtotal, 13499.99, "subtotal is qty x rate before discount");
  assert.equal(intra.discountTotal, 100);
  assert.equal(intra.taxable, 13399.99);
  assert.deepEqual(intra.lines.map((l) => l.taxableValue), [12500, 899.99]);
  assert.equal(intra.cgstTotal, 1179);
  assert.equal(intra.sgstTotal, 1179);
  assert.equal(intra.igstTotal, 0);
  assert.equal(intra.roundOff, 0.01, "rounded to the nearest rupee");
  assert.equal(intra.total, 15758);
  assert.deepEqual(intra.lines.map((l) => l.cgst), [1125, 54]);

  const inter = computeProformaTotals(lines, true);
  assert.equal(inter.cgstTotal, 0);
  assert.equal(inter.sgstTotal, 0);
  assert.equal(inter.igstTotal, 2358);
  assert.equal(inter.total, 15758);

  const exact = computeProformaTotals(lines, false, false);
  assert.equal(exact.roundOff, 0);
  assert.equal(exact.total, 15757.99);

  // Header GST is exactly the tax invoice maths; the line amounts add up to it.
  let seed = 20261224;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const rates = [0, 5, 12, 18, 28];
  for (let i = 0; i < 400; i++) {
    const count = 1 + Math.floor(rnd() * 6);
    const rows = Array.from({ length: count }, () => ({
      qty: Math.round(rnd() * 50000) / 1000 + 0.001,
      rate: Math.round(rnd() * 1_000_000) / 100,
      discountPct: rnd() < 0.5 ? 0 : Math.round(rnd() * 3000) / 100,
      gstRate: rates[Math.floor(rnd() * rates.length)],
    }));
    for (const interState of [false, true]) {
      const t = computeProformaTotals(rows, interState, rnd() < 0.7);
      const ref = computeTaxTotals(t.lines.map((l) => ({ amount: l.taxableValue, gstRate: l.gstRate })), !interState);
      assert.equal(t.cgstTotal, ref.cgst);
      assert.equal(t.sgstTotal, ref.sgst);
      assert.equal(t.igstTotal, ref.igst);
      assert.equal(r2(t.total - t.roundOff), ref.total);
      assert.equal(sum(t.lines.map((l) => l.cgst)), t.cgstTotal);
      assert.equal(sum(t.lines.map((l) => l.sgst)), t.sgstTotal);
      assert.equal(sum(t.lines.map((l) => l.igst)), t.igstTotal);
      assert.equal(sum(t.lines.map((l) => l.lineTotal)), r2(t.total - t.roundOff));
      assert.equal(r2(t.subtotal - t.discountTotal), t.taxable);
      assert.ok(Math.abs(t.roundOff) <= 0.5);
      assert.ok(t.roundOff === 0 || Number.isInteger(t.total));
    }
  }

  assert.equal(isInterState(27, 27), false);
  assert.equal(isInterState(29, 27), true);
  assert.equal(isInterState(null, 27), false, "no place of supply = the company's state");
  assert.equal(taxZoneError(27, 27, 27), null);
  assert.equal(taxZoneError(33, 29, 27), null, "both inter-state");
  assert.match(taxZoneError(29, 27, 27) ?? "", /CGST \+ SGST/);
  assert.match(taxZoneError(27, 29, 27) ?? "", /IGST/);

  assert.equal(headerDiscountPct(500, 30900), 1.6181);
  assert.equal(headerDiscountPct(0, 100), 0);
  assert.equal(advanceRequestedAmount(15758, 30, null), 4727.4);
  assert.equal(advanceRequestedAmount(15758, null, 5000), 5000);
  assert.equal(advanceRequestedAmount(15758, null, null), null);
  assert.deepEqual(taxByRate(intra.lines).map((g) => [g.rate, g.taxable]), [[12, 899.99], [18, 12500]]);
});

it("status machine: send, accept, convert, cancel, edit, delete and the derived EXPIRED", async () => {
  const { actionBlocker, displayStatus, invoiceLinkBroken } = await import("../src/components/proforma/meta");
  const today = "2026-06-15";
  const draft = { status: "DRAFT", validUntil: "2026-06-30" };
  assert.equal(actionBlocker("send", draft, today), null);
  assert.equal(actionBlocker("edit", draft, today), null);
  assert.equal(actionBlocker("cancel", draft, today), null);
  assert.equal(actionBlocker("delete", draft, today), null);
  assert.match(actionBlocker("accept", draft, today) ?? "", /sent before/);
  assert.match(actionBlocker("convert", draft, today) ?? "", /acceptance/);
  assert.match(actionBlocker("delete", { ...draft, advanceCount: 1 }, today) ?? "", /Advances/);

  const sent = { status: "SENT", validUntil: "2026-06-30" };
  assert.equal(actionBlocker("accept", sent, today), null);
  assert.equal(actionBlocker("edit", sent, today), null);
  assert.match(actionBlocker("send", sent, today) ?? "", /Only a draft/);
  assert.match(actionBlocker("delete", sent, today) ?? "", /cancel/);
  assert.match(actionBlocker("convert", sent, today) ?? "", /acceptance/);

  assert.equal(displayStatus({ status: "SENT", validUntil: "2026-06-15" }, today), "SENT", "valid through the last day");
  const expired = { status: "SENT", validUntil: "2026-06-14" };
  assert.equal(displayStatus(expired, today), "EXPIRED");
  assert.equal(displayStatus({ status: "DRAFT", validUntil: "2026-06-01" }, today), "EXPIRED");
  assert.match(actionBlocker("accept", expired, today) ?? "", /expired/);
  assert.match(actionBlocker("send", { status: "DRAFT", validUntil: "2026-06-01" }, today) ?? "", /validity ended/);
  assert.equal(actionBlocker("edit", expired, today), null, "edit to extend the validity");
  assert.equal(actionBlocker("cancel", expired, today), null);

  const accepted = { status: "ACCEPTED", validUntil: "2026-06-01" };
  assert.equal(displayStatus(accepted, today), "ACCEPTED", "an accepted proforma is a firm price");
  assert.equal(actionBlocker("convert", accepted, today), null);
  assert.equal(actionBlocker("cancel", accepted, today), null);
  assert.match(actionBlocker("edit", accepted, today) ?? "", /Only a draft or sent/);

  const converted = { status: "CONVERTED", validUntil: null, invoiceId: 5, invoiceStatus: "DRAFT" };
  assert.equal(invoiceLinkBroken(converted), false);
  assert.match(actionBlocker("convert", converted, today) ?? "", /already been converted/);
  assert.match(actionBlocker("cancel", converted, today) ?? "", /cannot be cancelled/);
  const orphaned = { status: "CONVERTED", validUntil: null, invoiceId: null };
  assert.equal(invoiceLinkBroken(orphaned), true);
  assert.equal(actionBlocker("convert", orphaned, today), null, "invoice deleted: convert again");
  assert.equal(actionBlocker("convert", { ...converted, invoiceStatus: "CANCELLED" }, today), null);

  const cancelled = { status: "CANCELLED", validUntil: null };
  for (const action of ["edit", "send", "accept", "convert", "cancel", "delete"] as const) {
    assert.ok(actionBlocker(action, cancelled, today), `${action} is refused on a cancelled proforma`);
  }
});

it("conversion body reproduces the proforma totals (plain, header discount, net rate)", async () => {
  const { computeProformaTotals } = await import("../src/components/proforma/meta");
  const { planInvoiceFromProforma } = await import("../src/server/api/proforma");
  const { computeTaxTotals } = await import("../src/lib/tax");
  type Row = { qty: number; rate: number; discountPct?: number; gstRate: number };
  const mk = (rows: Row[], interState: boolean, roundToRupee = true) => {
    const t = computeProformaTotals(rows, interState, roundToRupee);
    return {
      number: "PI-26-00042", partyId: 9, customerRef: "PO-77", interState,
      subtotal: t.subtotal, discountTotal: t.discountTotal, cgstTotal: t.cgstTotal, sgstTotal: t.sgstTotal,
      igstTotal: t.igstTotal, roundOff: t.roundOff, total: t.total,
      lines: rows.map((l, i) => ({
        itemId: i + 1, description: `Line ${i + 1}`, qty: l.qty, rate: l.rate, discountPct: l.discountPct ?? 0,
        taxableValue: t.lines[i].taxableValue, gstRate: l.gstRate,
      })),
    };
  };
  const invoiceTotals = (body: Json, interState: boolean) => {
    const t = computeTaxTotals(
      (body.lines as Json[]).map((l) => ({ amount: r2(l.qty * l.rate), gstRate: l.gstRate })),
      !interState,
      body.discount,
    );
    return { taxable: r2(t.subtotal - t.discount), cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: r2(t.total + body.roundOff) };
  };

  const plainPi = mk([{ qty: 2, rate: 500, gstRate: 18 }, { qty: 1, rate: 99.5, gstRate: 12 }], false);
  const plain = planInvoiceFromProforma(plainPi, { date: "2026-06-20", salesOrderId: 4, dueDate: "2026-07-20" });
  assert.equal(plain.mode, "plain");
  assert.deepEqual(plain.body.lines, [
    { itemId: 1, description: "Line 1", qty: 2, rate: 500, gstRate: 18, discountPct: 0 },
    { itemId: 2, description: "Line 2", qty: 1, rate: 99.5, gstRate: 12, discountPct: 0 },
  ]);
  // the proforma's prices are final: no sales-order line discount or freight / packing is carried on top
  assert.deepEqual([plain.body.freight, plain.body.packing], [0, 0]);
  assert.equal(plain.body.partyId, 9);
  assert.equal(plain.body.discount, 0);
  assert.equal(plain.body.roundOff, plainPi.roundOff);
  assert.equal(plain.body.salesOrderId, 4);
  assert.equal(plain.body.date, "2026-06-20");
  assert.equal(plain.body.dueDate, "2026-07-20");
  assert.match(String(plain.body.notes), /^Against proforma PI-26-00042/);
  assert.match(String(plain.body.notes), /PO-77/);
  assert.equal(invoiceTotals(plain.body, false).total, plainPi.total);

  const uniformPi = mk([{ qty: 10, rate: 100, discountPct: 10, gstRate: 18 }, { qty: 5, rate: 200, discountPct: 10, gstRate: 18 }], false);
  const uniform = planInvoiceFromProforma(uniformPi, { date: "2026-06-20" });
  assert.equal(uniform.mode, "header-discount");
  assert.equal(uniform.body.discount, 200);
  assert.equal(uniform.body.salesOrderId, undefined);
  assert.deepEqual((uniform.body.lines as Json[]).map((l) => l.rate), [100, 200], "gross rates, discount on the invoice header");

  const mixedPi = mk([{ qty: 10, rate: 100, discountPct: 25, gstRate: 5 }, { qty: 5, rate: 200, gstRate: 28 }], true);
  const mixed = planInvoiceFromProforma(mixedPi, { date: "2026-06-20" });
  assert.equal(mixed.mode, "net-rate");
  assert.equal(mixed.body.discount, 0);
  assert.deepEqual((mixed.body.lines as Json[]).map((l) => l.rate), [75, 200]);
  assert.match(String(mixed.body.notes), /net of the proforma's line discounts/);
  assert.deepEqual(invoiceTotals(mixed.body, true), {
    taxable: r2(mixedPi.subtotal - mixedPi.discountTotal), cgst: 0, sgst: 0, igst: mixedPi.igstTotal, total: mixedPi.total,
  });

  // Any proforma converts into an invoice with exactly its taxable value, GST split and total.
  let seed = 4242;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < 300; i++) {
    const rows = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => ({
      qty: Math.round(rnd() * 20000) / 1000 + 0.001,
      rate: Math.round(rnd() * 500000) / 100,
      discountPct: rnd() < 0.4 ? 0 : Math.round(rnd() * 2500) / 100,
      gstRate: [0, 5, 12, 18, 28][Math.floor(rnd() * 5)],
    }));
    const interState = rnd() < 0.5;
    const pi = mk(rows, interState, rnd() < 0.8);
    if (!(pi.total > 0)) continue;
    const plan = planInvoiceFromProforma(pi, { date: "2026-06-20" });
    assert.deepEqual(invoiceTotals(plan.body, interState), {
      taxable: r2(pi.subtotal - pi.discountTotal), cgst: pi.cgstTotal, sgst: pi.sgstTotal, igst: pi.igstTotal, total: pi.total,
    }, `case ${i} (${plan.mode})`);
  }

  assert.throws(
    () => planInvoiceFromProforma({ ...plainPi, lines: [{ ...plainPi.lines[0], itemId: null }] }, { date: "2026-06-20" }),
    /has no item/,
  );
});

it("create from quotation / sales order / deal, edit, send, accept, convert, cancel, expire, delete and permissions", async () => {
  const { prisma } = db;
  const { createProforma, updateProforma, deleteProforma, proformaAction, getProforma, listProformas, buildProformaPrefill } = await import("../src/server/api/proforma");
  const { proformaExt, convertPermission } = await import("../src/server/api/ext/proforma");
  const { authorizeRoute } = await import("../src/server/api/rbac");
  const { createDoc } = await import("../src/server/api/documents");
  const { runAction } = await import("../src/server/api/actions");
  const { todayISO } = await import("../src/lib/format");
  const { addDaysISO, daysBetweenISO, isoDay } = await import("../src/components/proforma/meta");

  await prisma.company.create({ data: { name: "Proforma Test Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
  for (const u of [admin, staff, engineer, operator]) {
    await prisma.user.create({ data: { id: u.id, email: u.email, name: u.name, passwordHash: "x", role: u.role } });
  }
  const uom = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const flange = await prisma.item.create({ data: { code: "PI-FLANGE", name: "Flange DN50", type: "FINISHED", gstRate: 18, hsnCode: "730721", uomId: uom.id } });
  const bolt = await prisma.item.create({ data: { code: "PI-BOLT", name: "Stud bolt kit", type: "FINISHED", gstRate: 12, hsnCode: "731815" } });
  const gear = await prisma.item.create({ data: { code: "PI-GEAR", name: "Gear blank", type: "FINISHED", gstRate: 18 } });
  const retired = await prisma.item.create({ data: { code: "PI-OLD", name: "Retired item", type: "FINISHED", gstRate: 18, isActive: false } });
  const local = await prisma.party.create({ data: { code: "PI-C1", name: "Pune Buyer", type: "CUSTOMER", stateCode: 27, gstin: "27PUNEB0000B1Z1", creditDays: 30 } });
  const karnataka = await prisma.party.create({ data: { code: "PI-C2", name: "Bengaluru Buyer", type: "CUSTOMER", stateCode: 29 } });
  const supplier = await prisma.party.create({ data: { code: "PI-S1", name: "Steel Supplier", type: "SUPPLIER", stateCode: 27 } });
  const today = todayISO();
  const pi = (id: number) => prisma.proformaInvoice.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { sequence: "asc" } } } });
  const twoLines = [{ itemId: flange.id, qty: 10, rate: 1250 }, { itemId: bolt.id, qty: 3, rate: 333.33, discountPct: 10 }];

  // ── blank, intra-state ──
  const blank = ok(await call(createProforma({ partyId: local.id, customerRef: "PO-1001", lines: twoLines }, admin)));
  assert.match(blank.number, /^PI-\d{2}-\d{5}$/);
  assert.equal(blank.status, "DRAFT");
  const p1 = await pi(blank.id);
  assert.equal(p1.interState, false);
  assert.equal(p1.placeOfSupplyStateCode, 27);
  assert.deepEqual([Number(p1.subtotal), Number(p1.discountTotal), Number(p1.cgstTotal), Number(p1.sgstTotal), Number(p1.igstTotal), Number(p1.roundOff), Number(p1.total)],
    [13499.99, 100, 1179, 1179, 0, 0.01, 15758]);
  assert.equal(p1.lines[0].description, "Flange DN50", "description defaults to the item name");
  assert.equal(p1.lines[0].hsnCode, "730721");
  assert.equal(p1.lines[0].uom, "NOS");
  assert.equal(Number(p1.lines[1].gstRate), 12, "GST rate defaults to the item master");
  assert.equal(Number(p1.lines[1].taxableValue), 899.99);
  assert.equal(daysBetweenISO(isoDay(p1.date), isoDay(p1.validUntil)), 15, "validity defaults to 15 days");
  assert.equal(p1.createdById, admin.id);

  // ── inter-state and place of supply ──
  const inter = ok(await call(createProforma({ partyId: karnataka.id, lines: twoLines, advanceMode: "PCT", advanceRequestedPct: 30 }, staff)));
  const p2 = await pi(inter.id);
  assert.equal(p2.interState, true);
  assert.equal(p2.placeOfSupplyStateCode, 29);
  assert.deepEqual([Number(p2.cgstTotal), Number(p2.sgstTotal), Number(p2.igstTotal), Number(p2.total)], [0, 0, 2358, 15758]);
  assert.equal(Number(p2.advanceRequestedPct), 30);
  assert.equal(Number(p2.advanceRequestedAmount), 4727.4);
  const pos33 = ok(await call(createProforma({ partyId: karnataka.id, placeOfSupplyStateCode: 33, lines: twoLines }, admin)));
  assert.equal((await pi(pos33.id)).interState, true);
  rejected(await call(createProforma({ partyId: local.id, placeOfSupplyStateCode: 29, lines: twoLines }, admin)), 422, /CGST \+ SGST/);
  rejected(await call(createProforma({ partyId: karnataka.id, placeOfSupplyStateCode: 27, lines: twoLines }, admin)), 422, /IGST/);
  rejected(await call(createProforma({ partyId: local.id, placeOfSupplyStateCode: 99, lines: twoLines }, admin)), 422, /place of supply/);

  // ── validation ──
  const bad = (extra: Record<string, unknown>) => createProforma({ partyId: local.id, lines: twoLines, ...extra }, admin);
  rejected(await call(createProforma({ partyId: supplier.id, lines: twoLines }, admin)), 422, /supplier/);
  rejected(await call(createProforma({ lines: twoLines }, admin)), 422, /customer/);
  rejected(await call(createProforma({ partyId: 99999, lines: twoLines }, admin)), 422);
  rejected(await call(bad({ date: "2026-03-10", validUntil: "2026-03-09" })), 422, /before the proforma date/);
  rejected(await call(bad({ date: "2026-03-10", validUntil: "2027-06-30" })), 422, /at most 366 days/);
  rejected(await call(bad({ date: "2026-02-30" })), 422, /valid proforma date/);
  rejected(await call(bad({ lines: [] })), 422, /at least one line/);
  rejected(await call(bad({ lines: [{ description: "Free text", qty: 1, rate: 10 }] })), 422, /pick an item/);
  rejected(await call(bad({ lines: [{ itemId: flange.id, qty: 0, rate: 10 }] })), 422, /quantity/);
  rejected(await call(bad({ lines: [{ itemId: flange.id, qty: 1, rate: -1 }] })), 422, /rate/);
  rejected(await call(bad({ lines: [{ itemId: flange.id, qty: 1, rate: 10, discountPct: 120 }] })), 422, /discount/);
  rejected(await call(bad({ lines: [{ itemId: flange.id, qty: 1, rate: 10, gstRate: 140 }] })), 422, /GST rate/);
  // HSN / SAC and unit always come from the item master (what the tax invoice prints), whatever is posted.
  const hsnPosted = ok(await call(bad({ lines: [{ itemId: flange.id, qty: 1, rate: 10, hsnCode: "1234", uom: "KG" }] })));
  const pHsn = await pi(hsnPosted.id);
  assert.equal(pHsn.lines[0].hsnCode, "730721");
  assert.equal(pHsn.lines[0].uom, "NOS");
  rejected(await call(bad({ lines: [{ itemId: flange.id, qty: 1, rate: 10.125 }] })), 422, /at most 2 decimals/);
  rejected(await call(bad({ lines: [{ itemId: retired.id, qty: 1, rate: 10 }] })), 422, /inactive/);
  rejected(await call(bad({ lines: [{ itemId: flange.id, qty: 1, rate: 0 }] })), 422, /more than zero/);
  rejected(await call(bad({ lines: [{ itemId: flange.id, qty: "abc", rate: 10 }] })), 400);
  rejected(await call(bad({ advanceMode: "PCT", advanceRequestedPct: 150 })), 422, /percentage/);
  rejected(await call(bad({ advanceMode: "AMOUNT", advanceRequestedAmount: 999999 })), 422, /cannot exceed/);
  rejected(await call(bad({ advanceMode: "AMOUNT" })), 422, /advance amount/);
  const fixedAdvance = ok(await call(bad({ advanceMode: "AMOUNT", advanceRequestedAmount: 5000, roundToRupee: false })));
  const pFixed = await pi(fixedAdvance.id);
  assert.equal(pFixed.advanceRequestedPct, null);
  assert.equal(Number(pFixed.advanceRequestedAmount), 5000);
  assert.equal(Number(pFixed.roundOff), 0);
  assert.equal(Number(pFixed.total), 15757.99);

  // ── from a quotation ──
  const quotation = ok(await call(createDoc("quotations", {
    partyId: local.id, date: today, discount: 500,
    lines: [{ itemId: flange.id, description: "Flange DN50 SS304", qty: 20, rate: 1420, gstRate: 18 }, { itemId: bolt.id, description: "Bolt kit", qty: 10, rate: 250, gstRate: 12 }],
  }, admin)));
  const prefillQ = await buildProformaPrefill({ quotationId: quotation.id });
  assert.equal(prefillQ.blocked, null);
  assert.equal(prefillQ.partyId, local.id);
  assert.equal(prefillQ.lines.length, 2);
  assert.equal(prefillQ.lines[0].discountPct, 1.6181, "the quotation discount is spread as a line discount %");
  assert.equal(prefillQ.lines[0].hsnCode, "730721");
  assert.ok(prefillQ.paymentInstructions && prefillQ.terms);
  const fromQ = ok(await call(createProforma({ quotationId: quotation.id }, staff)));
  const pq = await pi(fromQ.id);
  assert.equal(pq.quotationId, quotation.id);
  assert.equal(pq.partyId, local.id);
  assert.equal(pq.salesOrderId, null);
  assert.equal(pq.lines.length, 2);
  assert.ok(Math.abs(Number(pq.discountTotal) - 500) < 0.05, `discount ≈ the quotation's (${pq.discountTotal})`);
  rejected(await call(createProforma({ quotationId: quotation.id, partyId: karnataka.id }, admin)), 422, /another customer/);
  const rejectedQ = ok(await call(createDoc("quotations", { partyId: local.id, date: today, lines: [{ itemId: gear.id, qty: 1, rate: 900 }] }, admin)));
  await prisma.quotation.update({ where: { id: rejectedQ.id }, data: { status: "REJECTED" } });
  rejected(await call(createProforma({ quotationId: rejectedQ.id }, admin)), 409, /rejected/);
  assert.match((await buildProformaPrefill({ quotationId: rejectedQ.id })).blocked ?? "", /rejected/);

  // ── from a deal ──
  const deal = await prisma.deal.create({ data: { number: "DEAL-T-1", name: "Flange supply FY27", partyId: local.id, quotationId: quotation.id, stage: "PROPOSAL" } });
  const fromDeal = ok(await call(createProforma({ dealId: deal.id }, staff)));
  const pd = await pi(fromDeal.id);
  assert.equal(pd.dealId, deal.id);
  assert.equal(pd.quotationId, quotation.id, "the deal brings its quotation");
  assert.equal(pd.partyId, local.id);
  ok(await call(proformaAction(fromDeal.id, "send", {}, staff)));
  const dealNotes = await prisma.crmActivity.findMany({ where: { dealId: deal.id } });
  assert.ok(dealNotes.some((n) => /sent to the customer/.test(n.subject)), "sending logs on the deal timeline");
  const lostDeal = await prisma.deal.create({ data: { number: "DEAL-T-2", name: "Lost", partyId: local.id, stage: "LOST" } });
  rejected(await call(createProforma({ dealId: lostDeal.id, lines: twoLines }, admin)), 409, /lost/);
  const leadDeal = await prisma.deal.create({ data: { number: "DEAL-T-3", name: "No customer yet", stage: "QUALIFIED" } });
  rejected(await call(createProforma({ dealId: leadDeal.id, lines: twoLines }, admin)), 422, /no customer/);

  // ── from a sales order (its un-invoiced balance) ──
  ok(await call(runAction("quotations", quotation.id, "convert", undefined, {}, admin)));
  const so = await prisma.salesOrder.findFirstOrThrow({ where: { quotationId: quotation.id } });
  rejected(await call(createProforma({ salesOrderId: so.id, lines: [{ itemId: flange.id, qty: 25, rate: 1420 }] }, admin)), 422, /only 20/);
  rejected(await call(createProforma({ salesOrderId: so.id, lines: [{ itemId: gear.id, qty: 1, rate: 100 }] }, admin)), 422, /not on sales order/);
  const viaQuotation = ok(await call(createProforma({ quotationId: quotation.id }, admin)));
  assert.equal((await pi(viaQuotation.id)).salesOrderId, so.id, "a converted quotation bills against its sales order");
  ok(await call(createDoc("invoices", { partyId: local.id, date: today, salesOrderId: so.id, lines: [{ itemId: flange.id, description: "Part shipment", qty: 5, rate: 1420, gstRate: 18 }] }, admin)));
  const prefillSo = await buildProformaPrefill({ salesOrderId: so.id });
  assert.deepEqual(prefillSo.lines.map((l) => [l.itemId, l.qty]), [[flange.id, 15], [bolt.id, 10]], "only the un-invoiced balance");
  const fromSo = ok(await call(createProforma({ salesOrderId: so.id, customerRef: "PO-SO-1" }, staff)));
  const ps = await pi(fromSo.id);
  assert.equal(ps.salesOrderId, so.id);
  assert.equal(ps.quotationId, null);
  assert.deepEqual(ps.lines.map((l) => Number(l.qty)), [15, 10]);

  // ── status machine on the server ──
  rejected(await call(proformaAction(fromSo.id, "accept", {}, staff)), 409, /sent before/);
  rejected(await call(proformaAction(fromSo.id, "convert", {}, staff)), 409, /acceptance/);
  rejected(await call(proformaAction(fromSo.id, "explode", {}, staff)), 404);
  ok(await call(proformaAction(fromSo.id, "send", {}, staff)));
  assert.equal((await pi(fromSo.id)).status, "SENT");
  assert.ok((await pi(fromSo.id)).sentAt);
  rejected(await call(proformaAction(fromSo.id, "send", {}, staff)), 409);
  ok(await call(updateProforma(fromSo.id, { customerRef: "PO-SO-1A", lines: [{ itemId: flange.id, qty: 15, rate: 1400 }, { itemId: bolt.id, qty: 10, rate: 250 }] }, staff)));
  const edited = await pi(fromSo.id);
  assert.equal(edited.customerRef, "PO-SO-1A");
  assert.equal(edited.status, "SENT", "editing keeps the status");
  assert.equal(Number(edited.subtotal), 23500);
  assert.equal(Number(edited.discountTotal), 0);
  ok(await call(updateProforma(fromSo.id, { notes: "Only notes changed" }, staff)));
  assert.equal((await pi(fromSo.id)).lines.length, 2, "a partial update keeps the lines");
  rejected(await call(updateProforma(fromSo.id, { salesOrderId: null }, staff)), 422, /source document/);
  rejected(await call(updateProforma(fromSo.id, { lines: [{ itemId: flange.id, qty: 16, rate: 1400 }] }, staff)), 422, /left to invoice/);
  ok(await call(proformaAction(fromSo.id, "accept", {}, staff)));
  assert.equal((await pi(fromSo.id)).status, "ACCEPTED");
  rejected(await call(updateProforma(fromSo.id, { notes: "late" }, staff)), 409);
  rejected(await call(deleteProforma(fromSo.id, staff)), 409);

  // ── conversion ──
  rejected(await call(proformaAction(fromSo.id, "convert", {}, engineer)), 403);
  rejected(await call(proformaAction(fromSo.id, "convert", { date: "2020-01-01" }, staff)), 422, /before the proforma date/);
  const converted = ok(await call(proformaAction(fromSo.id, "convert", {}, staff)));
  assert.ok(converted.invoiceId);
  assert.match(converted.invoiceNumber, /^INV-/);
  const invoice = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: converted.invoiceId }, include: { lines: true } });
  const pc = await pi(fromSo.id);
  assert.equal(pc.status, "CONVERTED");
  assert.equal(pc.invoiceId, invoice.id);
  assert.ok(pc.convertedAt);
  assert.equal(invoice.status, "DRAFT");
  assert.equal(invoice.salesOrderId, so.id);
  assert.equal(invoice.partyId, local.id);
  assert.match(invoice.notes ?? "", new RegExp(`Against proforma ${pc.number}`));
  assert.deepEqual([Number(invoice.cgst), Number(invoice.sgst), Number(invoice.igst), Number(invoice.total)],
    [Number(pc.cgstTotal), Number(pc.sgstTotal), Number(pc.igstTotal), Number(pc.total)]);
  assert.equal(invoice.lines.length, 2);
  rejected(await call(proformaAction(fromSo.id, "convert", {}, staff)), 409, /already/);
  rejected(await call(proformaAction(fromSo.id, "cancel", { reason: "Changed mind" }, staff)), 409, /cannot be cancelled/);
  rejected(await call(createProforma({ salesOrderId: so.id }, staff)), 422, /at least one line/);
  assert.match((await buildProformaPrefill({ salesOrderId: so.id })).notices.join(" "), /fully invoiced/);

  // A deleted tax invoice frees the proforma for a fresh conversion.
  await prisma.salesInvoice.delete({ where: { id: invoice.id } });
  const view = ok(await call(getProforma(fromSo.id)));
  assert.equal(view.invoiceLinkBroken, true);
  assert.ok(view.actions.includes("convert"));
  const reconverted = ok(await call(proformaAction(fromSo.id, "convert", {}, admin)));
  assert.notEqual(reconverted.invoiceId, invoice.id);

  // Line discounts: the invoice carries exactly the same totals.
  ok(await call(proformaAction(blank.id, "send", {}, staff)));
  ok(await call(proformaAction(blank.id, "accept", {}, staff)));
  const races = await Promise.all([call(proformaAction(blank.id, "convert", {}, staff)), call(proformaAction(blank.id, "convert", {}, admin))]);
  assert.equal(races.filter((r) => r.status === 200).length, 1, `exactly one conversion wins: ${JSON.stringify(races)}`);
  assert.equal(races.filter((r) => r.status === 409).length, 1);
  const won = races.find((r) => r.status === 200)!.body;
  assert.equal(won.mode, "net-rate", "a discount on one line only is billed at net rates");
  const blankInvoice = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: won.invoiceId } });
  assert.equal(Number(blankInvoice.total), 15758);
  assert.equal(Number(blankInvoice.cgst), 1179);
  assert.equal(Number(blankInvoice.roundOff), 0.01);
  assert.equal(Number(blankInvoice.subtotal), 13399.99);
  assert.equal(await prisma.salesInvoice.count({ where: { notes: { startsWith: `Against proforma ${blank.number}` } } }), 1);

  // A failed invoice (draft sales order) releases the claim.
  const q2 = ok(await call(createDoc("quotations", { partyId: local.id, date: today, lines: [{ itemId: gear.id, qty: 4, rate: 2400 }] }, admin)));
  ok(await call(runAction("quotations", q2.id, "convert", undefined, {}, admin)));
  const so2 = await prisma.salesOrder.findFirstOrThrow({ where: { quotationId: q2.id } });
  const fromSo2 = ok(await call(createProforma({ salesOrderId: so2.id, sendNow: true }, staff)));
  assert.equal(fromSo2.status, "SENT", "sendNow creates and sends");
  ok(await call(proformaAction(fromSo2.id, "accept", {}, staff)));
  await prisma.salesOrder.update({ where: { id: so2.id }, data: { status: "DRAFT" } });
  const failed = await call(proformaAction(fromSo2.id, "convert", {}, staff));
  assert.ok(failed.status >= 400, JSON.stringify(failed.body));
  const released = await pi(fromSo2.id);
  assert.equal(released.status, "ACCEPTED");
  assert.equal(released.invoiceId, null);
  assert.equal(released.convertedAt, null);

  // The customer moved state after the proforma: refused rather than a different GST split.
  ok(await call(proformaAction(inter.id, "send", {}, staff)));
  ok(await call(proformaAction(inter.id, "accept", {}, staff)));
  await prisma.party.update({ where: { id: karnataka.id }, data: { stateCode: 27 } });
  rejected(await call(proformaAction(inter.id, "convert", {}, staff)), 422, /GST state/);
  assert.equal((await pi(inter.id)).status, "ACCEPTED");
  await prisma.party.update({ where: { id: karnataka.id }, data: { stateCode: 29 } });

  // ── cancel ──
  rejected(await call(proformaAction(pq.id, "cancel", {}, staff)), 422, /reason/);
  rejected(await call(proformaAction(pq.id, "cancel", { reason: "no" }, staff)), 422, /reason/);
  ok(await call(proformaAction(pq.id, "cancel", { reason: "Customer dropped the order" }, staff)));
  const pcx = await pi(pq.id);
  assert.equal(pcx.status, "CANCELLED");
  assert.equal(pcx.cancelReason, "Customer dropped the order");
  assert.ok(pcx.cancelledAt);
  rejected(await call(proformaAction(pq.id, "cancel", { reason: "Again" }, staff)), 409);
  rejected(await call(updateProforma(pq.id, { notes: "x" }, staff)), 409);

  // ── expired ──
  const old = ok(await call(createProforma({ partyId: local.id, date: addDaysISO(today, -20), validUntil: addDaysISO(today, -5), lines: twoLines }, staff)));
  const oldView = ok(await call(getProforma(old.id)));
  assert.equal(oldView.status, "DRAFT");
  assert.equal(oldView.displayStatus, "EXPIRED");
  assert.ok(!oldView.actions.includes("send"));
  rejected(await call(proformaAction(old.id, "send", {}, staff)), 409, /validity ended/);
  const expiredList = ok(await call(listProformas(new URLSearchParams("status=EXPIRED"))));
  assert.ok(expiredList.some((r: Json) => r.id === old.id));
  const draftList = ok(await call(listProformas(new URLSearchParams("status=DRAFT"))));
  assert.ok(!draftList.some((r: Json) => r.id === old.id), "an expired draft is listed as expired");
  ok(await call(updateProforma(old.id, { validUntil: addDaysISO(today, 10) }, staff)));
  ok(await call(proformaAction(old.id, "send", {}, staff)));

  // ── delete ──
  const withAdvance = ok(await call(createProforma({ partyId: local.id, lines: twoLines }, staff)));
  await prisma.partyAdvance.create({ data: { number: "ADV-T-1", date: new Date(), partyId: local.id, direction: "RECEIVED", accountCode: "1200", amount: 1000, proformaInvoiceId: withAdvance.id } });
  const advView = ok(await call(getProforma(withAdvance.id)));
  assert.equal(advView.advanceReceived.net, 1000);
  assert.ok(!advView.actions.includes("delete"));
  rejected(await call(deleteProforma(withAdvance.id, staff)), 409, /Advances/);
  ok(await call(deleteProforma(pos33.id, staff)));
  assert.equal(await prisma.proformaInvoice.count({ where: { id: pos33.id } }), 0);
  assert.ok(await prisma.auditLog.count({ where: { entity: "ProformaInvoice", action: "DELETE", entityId: pos33.id } }));

  // ── list and search ──
  const search = ok(await call(listProformas(new URLSearchParams("q=po-1001"))));
  assert.deepEqual(search.map((r: Json) => r.id), [blank.id]);
  const byParty = ok(await call(listProformas(new URLSearchParams(`partyId=${karnataka.id}`))));
  assert.ok(byParty.length >= 1 && byParty.every((r: Json) => r.party.id === karnataka.id));

  // ── copy ──
  const copy = await buildProformaPrefill({ copyFromId: blank.id });
  assert.equal(copy.partyId, local.id);
  assert.equal(copy.lines.length, 2);
  assert.equal(copy.lines[1].discountPct, 10);
  assert.equal(copy.sources.copyFrom?.number, blank.number);
  assert.equal(copy.customerRef, null, "a copy needs the customer's new reference");
  await prisma.deal.update({ where: { id: deal.id }, data: { stage: "LOST" } });
  const lostCopy = await buildProformaPrefill({ copyFromId: fromDeal.id });
  assert.equal(lostCopy.dealId, null);
  assert.equal(lostCopy.quotationId, null);
  assert.equal(lostCopy.partyId, local.id);
  assert.match(lostCopy.notices.join(" "), /not linked/);
  assert.match((await buildProformaPrefill({ copyFromId: 999999 })).blocked ?? "", /not found/);

  // ── through the API extension (what the catch-all route calls) ──
  const { NextRequest } = await import("next/server");
  const req = (url: string) => new NextRequest(`http://localhost/api/${url}`);
  const listed = ok(await call(proformaExt.get!(req("proforma-invoices?q=PO-1001"), ["proforma-invoices"], staff)));
  assert.deepEqual(listed.map((r: Json) => r.id), [blank.id]);
  const one = ok(await call(proformaExt.get!(req(`proforma-invoices/${blank.id}`), ["proforma-invoices", String(blank.id)], staff)));
  assert.equal(one.number, blank.number);
  assert.equal(one.displayStatus, "CONVERTED");
  const pre = ok(await call(proformaExt.get!(req(`proforma-invoices/prefill?quotationId=${quotation.id}`), ["proforma-invoices", "prefill"], staff)));
  assert.equal(pre.salesOrderId, so.id);
  const viaExt = ok(await call(proformaExt.post!(req("proforma-invoices"), ["proforma-invoices"], { partyId: local.id, lines: twoLines }, staff)));
  ok(await call(proformaExt.put!(req(`proforma-invoices/${viaExt.id}`), ["proforma-invoices", String(viaExt.id)], { customerRef: "EXT-1" }, staff)));
  assert.equal((await pi(viaExt.id)).customerRef, "EXT-1");
  ok(await call(proformaExt.post!(req(`proforma-invoices/${viaExt.id}/send`), ["proforma-invoices", String(viaExt.id), "send"], {}, staff)));
  rejected(await call(proformaExt.del!(req(`proforma-invoices/${viaExt.id}`), ["proforma-invoices", String(viaExt.id)], staff)), 409);
  assert.equal(await proformaExt.get!(req("sales-orders"), ["sales-orders"], staff), null, "other resources fall through");

  // ── permissions ──
  const path = (...s: (string | number)[]) => s.map(String);
  assert.deepEqual(convertPermission.kind === "roles" ? convertPermission.roles : [], ["ADMIN", "MANAGER", "STAFF"]);
  assert.equal(authorizeRoute("GET", path("proforma-invoices"), staff), null);
  assert.equal(authorizeRoute("GET", path("proforma-invoices", "prefill"), staff), null);
  assert.equal(authorizeRoute("POST", path("proforma-invoices", blank.id, "convert"), staff), null);
  assert.equal(authorizeRoute("DELETE", path("proforma-invoices", blank.id), staff), null);
  for (const user of [engineer, operator]) {
    assert.equal(authorizeRoute("GET", path("proforma-invoices"), user)?.status, 403);
    assert.equal(authorizeRoute("POST", path("proforma-invoices"), user)?.status, 403);
    assert.equal(authorizeRoute("POST", path("proforma-invoices", blank.id, "convert"), user)?.status, 403);
  }
  assert.equal(authorizeRoute("POST", path("proforma-invoices", blank.id, "explode"), admin)?.status, 404);
  assert.equal(authorizeRoute("GET", path("proforma-invoices", blank.id, "lines"), admin)?.status, 404);
  assert.equal(proformaExt.permission?.("PUT", path("proforma-invoices", blank.id))?.kind, "module");
  assert.equal(proformaExt.permission?.("GET", path("sales-orders")), undefined, "other resources are not claimed");
});
