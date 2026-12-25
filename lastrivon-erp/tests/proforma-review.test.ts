import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Regression tests for the proforma review fixes:
 *  - converted tax invoices carry paisa rates only (qty × rate = amount on every line), splitting a
 *    line over two adjacent paisa rates when its net rate is finer;
 *  - proforma rates are whole paise; HSN / SAC and unit come from the item master;
 *  - the customer is fixed once sent or once an advance is recorded; the total cannot go below the
 *    advances received; Delete is offered only when the server allows it;
 *  - conversion against a cancelled / draft sales order is refused up front, and a failed invoice
 *    releases the claim;
 *  - the list API filters status (incl. EXPIRED) and search in the database, deal number included.
 */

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
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const paisa = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;

const admin: SessionUser = { id: 1, email: "pr-admin@test", name: "PR Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "pr-staff@test", name: "PR Staff", role: "STAFF" };

let db: TestDb;
before(async () => {
  db = await setupPrismaTestDb();
});
after(async () => {
  await db?.cleanup();
});

it("paisaRateLines: invoice lines at whole-paisa rates that add up to the taxable value", async () => {
  const { paisaRateLines } = await import("../src/server/api/proforma");
  assert.deepEqual(paisaRateLines(3, 900), [{ qty: 3, rate: 300 }], "a paisa rate exists: one line");
  assert.deepEqual(paisaRateLines(3, 899.99), [{ qty: 1, rate: 299.99 }, { qty: 2, rate: 300 }], "3 × 299.99667 → 1 × 299.99 + 2 × 300.00");
  assert.deepEqual(paisaRateLines(0.333, 99.99), [{ qty: 0.333, rate: 300.27 }], "under one unit a paisa rate always exists");
  assert.equal(paisaRateLines(0, 10), null);

  let seed = 99173;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < 5000; i++) {
    const qty = rnd() < 0.5 ? 1 + Math.floor(rnd() * 500) : r3(Math.round(rnd() * 50000) / 1000 + 0.001);
    const taxable = Math.round(rnd() * 5_000_000) / 100;
    const lines = paisaRateLines(qty, taxable);
    assert.ok(lines, `case ${i}: ${qty} for ${taxable}`);
    assert.ok(lines.length <= 2, `case ${i}: at most two lines`);
    assert.equal(r3(lines.reduce((s, l) => s + l.qty, 0)), r3(qty), `case ${i}: quantities add up`);
    assert.ok(lines.every((l) => paisa(l.rate) && l.rate >= 0 && l.qty > 0), `case ${i}: paisa rates`);
    // What documents.ts createDoc stores for each line: r2(qty × rate).
    assert.equal(r2(lines.reduce((s, l) => s + r2(l.qty * l.rate), 0)), taxable, `case ${i}: amounts add up`);
    if (lines.length === 2) assert.equal(Math.round(lines[1].rate * 100) - Math.round(lines[0].rate * 100), 1, `case ${i}: adjacent paisa rates`);
  }
});

it("conversion plan: tax-invoice lines keep qty × rate = amount and reproduce the proforma totals", async () => {
  const { computeProformaTotals } = await import("../src/components/proforma/meta");
  const { planInvoiceFromProforma } = await import("../src/server/api/proforma");
  const { computeTaxTotals } = await import("../src/lib/tax");
  type Row = { qty: number; rate: number; discountPct?: number; gstRate: number };
  const mk = (rows: Row[], interState: boolean, roundToRupee = true) => {
    const t = computeProformaTotals(rows, interState, roundToRupee);
    return {
      number: "PI-26-00077", partyId: 3, customerRef: null, interState,
      subtotal: t.subtotal, discountTotal: t.discountTotal, cgstTotal: t.cgstTotal, sgstTotal: t.sgstTotal,
      igstTotal: t.igstTotal, roundOff: t.roundOff, total: t.total,
      lines: rows.map((l, i) => ({ itemId: i + 1, description: `Line ${i + 1}`, qty: l.qty, rate: l.rate, discountPct: l.discountPct ?? 0, taxableValue: t.lines[i].taxableValue, gstRate: l.gstRate })),
    };
  };
  const invoiceOf = (body: Json, interState: boolean) => {
    const lines = (body.lines as Json[]).map((l) => ({ ...l, storedRate: r2(l.rate), amount: r2(l.qty * l.rate) }));
    const t = computeTaxTotals(lines.map((l) => ({ amount: l.amount, gstRate: l.gstRate })), !interState, body.discount);
    return { lines, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: r2(t.total + body.roundOff) };
  };

  // The builder's own example: a 10 % discount on 3 × 333.33 (net 899.99) next to an 18 % line.
  const pi = mk([{ qty: 10, rate: 1250, gstRate: 18 }, { qty: 3, rate: 333.33, discountPct: 10, gstRate: 12 }], false);
  const plan = planInvoiceFromProforma(pi, { date: "2026-12-24" });
  assert.equal(plan.mode, "net-rate");
  assert.deepEqual((plan.body.lines as Json[]).map((l) => [l.itemId, l.qty, l.rate]), [[1, 10, 1250], [2, 1, 299.99], [2, 2, 300]]);
  const inv = invoiceOf(plan.body, false);
  for (const l of inv.lines) assert.equal(r2(l.qty * l.storedRate), l.amount, "stored rate × qty = amount");
  assert.deepEqual([inv.cgst, inv.sgst, inv.total], [pi.cgstTotal, pi.sgstTotal, pi.total]);

  // A proforma saved with a finer (4-decimal) rate before rates were kept to the paisa.
  const legacy = mk([{ qty: 100, rate: 10.1234, gstRate: 18 }], false);
  const legacyPlan = planInvoiceFromProforma(legacy, { date: "2026-12-24" });
  assert.equal(legacyPlan.mode, "net-rate", "a sub-paisa rate is not passed to the invoice as is");
  assert.ok((legacyPlan.body.lines as Json[]).every((l) => paisa(l.rate)));
  assert.equal(invoiceOf(legacyPlan.body, false).total, legacy.total);

  // Random proformas: totals always match; lines at paisa rates except on exact half-paisa ties.
  let seed = 31337;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let cases = 0;
  let finer = 0;
  for (let i = 0; i < 3000; i++) {
    const rows = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => ({
      qty: rnd() < 0.5 ? 1 + Math.floor(rnd() * 200) : r3(Math.round(rnd() * 20000) / 1000 + 0.001),
      rate: Math.round(rnd() * 500000) / 100,
      discountPct: rnd() < 0.4 ? 0 : Math.round(rnd() * 2500) / 100,
      gstRate: [0, 5, 12, 18, 28][Math.floor(rnd() * 5)],
    }));
    const interState = rnd() < 0.5;
    const p = mk(rows, interState, rnd() < 0.8);
    if (!(p.total > 0)) continue;
    cases += 1;
    const pl = planInvoiceFromProforma(p, { date: "2026-12-24" });
    const got = invoiceOf(pl.body, interState);
    assert.deepEqual([got.cgst, got.sgst, got.igst, got.total], [p.cgstTotal, p.sgstTotal, p.igstTotal, p.total], `case ${i} (${pl.mode})`);
    const taxable = r2(got.lines.reduce((s: number, l: Json) => s + l.amount, 0) - Number(pl.body.discount));
    assert.equal(taxable, r2(p.subtotal - p.discountTotal), `case ${i}: taxable value`);
    if (got.lines.some((l: Json) => !paisa(l.rate))) finer += 1;
  }
  assert.ok(finer <= cases * 0.005, `paisa rates on nearly every invoice (${finer} of ${cases} fell back to an exact net rate)`);
});

it("pure helpers: quantities to 3 decimals in the calculator, no HSN / unit in the form body", async () => {
  const { computeProformaTotals, isPaisaRate } = await import("../src/components/proforma/meta");
  const { proformaBody, blankProformaLine } = await import("../src/components/proforma/formTypes");
  assert.equal(computeProformaTotals([{ qty: "2.0004", rate: 100, gstRate: 18 }], false, false).subtotal, 200, "qty is stored to 3 decimals");
  assert.equal(isPaisaRate(12.5), true);
  assert.equal(isPaisaRate(0.07), true);
  assert.equal(isPaisaRate(10.125), false);
  const body = proformaBody({
    partyId: "4", date: "2026-12-24", validUntil: "2027-01-08", customerRef: "", placeOfSupplyStateCode: "", advanceMode: "NONE",
    advanceRequestedPct: "", advanceRequestedAmount: "", roundToRupee: true, paymentInstructions: "", terms: "", notes: "",
    quotationId: "", salesOrderId: "", dealId: "",
    lines: [{ ...blankProformaLine(), itemId: "7", hsnCode: "9999", uom: "KG", qty: "2", rate: "10" }],
  });
  assert.deepEqual(Object.keys((body.lines as Json[])[0]).sort(), ["description", "discountPct", "gstRate", "itemId", "qty", "rate"]);
});

it("server rules: paisa rates, master HSN / unit, customer lock, advance floor, delete, sales-order checks, list filters", async () => {
  const { prisma } = db;
  const { createProforma, updateProforma, deleteProforma, proformaAction, getProforma, listProformas } = await import("../src/server/api/proforma");
  const { createDoc } = await import("../src/server/api/documents");
  const { runAction } = await import("../src/server/api/actions");
  const { todayISO } = await import("../src/lib/format");
  const { addDaysISO } = await import("../src/components/proforma/meta");

  await prisma.company.create({ data: { name: "Proforma Review Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
  for (const u of [admin, staff]) await prisma.user.create({ data: { id: u.id, email: u.email, name: u.name, passwordHash: "x", role: u.role } });
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
  const flange = await prisma.item.create({ data: { code: "PR-FLANGE", name: "Flange DN80", type: "FINISHED", gstRate: 18, hsnCode: "730721", uomId: nos.id } });
  const bolt = await prisma.item.create({ data: { code: "PR-BOLT", name: "Bolt kit", type: "FINISHED", gstRate: 12, hsnCode: "731815", uomId: nos.id } });
  const steel = await prisma.item.create({ data: { code: "PR-STEEL", name: "Round bar", type: "RAW_MATERIAL", gstRate: 18, uomId: kg.id } });
  const pune = await prisma.party.create({ data: { code: "PR-C1", name: "Pune Buyer", type: "CUSTOMER", stateCode: 27 } });
  const nashik = await prisma.party.create({ data: { code: "PR-C2", name: "Nashik Buyer", type: "CUSTOMER", stateCode: 27 } });
  const today = todayISO();
  const pi = (id: number) => prisma.proformaInvoice.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { sequence: "asc" } } } });
  const lines = [{ itemId: flange.id, qty: 10, rate: 1250 }, { itemId: bolt.id, qty: 3, rate: 333.33, discountPct: 10 }];
  let advanceNo = 0;
  const advance = (proformaInvoiceId: number, partyId: number, amount: number, extra: Record<string, unknown> = {}) =>
    prisma.partyAdvance.create({ data: { number: `ADV-PR-${++advanceNo}`, date: new Date(`${today}T00:00:00.000Z`), partyId, direction: "RECEIVED", accountCode: "1200", amount, proformaInvoiceId, ...extra } });

  // ── rates in whole paise; HSN / unit from the item master ──
  rejected(await call(createProforma({ partyId: pune.id, lines: [{ itemId: flange.id, qty: 2, rate: 99.995 }] }, staff)), 422, /Line 1 \(PR-FLANGE\): the rate can have at most 2 decimals/);
  const master = ok(await call(createProforma({ partyId: pune.id, lines: [
    { itemId: flange.id, qty: 2, rate: 1250, hsnCode: "8481", uom: "SET" },
    { itemId: steel.id, qty: 12.5, rate: 82.4 },
  ] }, staff)));
  const pm = await pi(master.id);
  assert.deepEqual(pm.lines.map((l) => [l.hsnCode, l.uom]), [["730721", "NOS"], [null, "KG"]], "HSN / unit from the master, a missing HSN stays blank");
  const masterView = ok(await call(getProforma(master.id)));
  assert.equal(masterView.lines[1].hsnCode, null);

  // ── the converted tax invoice: every line has qty × rate = amount ──
  const blank = ok(await call(createProforma({ partyId: pune.id, customerRef: "PO-PR-1", lines }, staff)));
  ok(await call(proformaAction(blank.id, "send", {}, staff)));
  ok(await call(proformaAction(blank.id, "accept", {}, staff)));
  const converted = ok(await call(proformaAction(blank.id, "convert", {}, staff)));
  assert.equal(converted.mode, "net-rate");
  const invoice = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: converted.invoiceId }, include: { lines: { orderBy: { id: "asc" } } } });
  assert.deepEqual(invoice.lines.map((l) => [l.itemId, Number(l.qty), Number(l.rate), Number(l.amount)]),
    [[flange.id, 10, 1250, 12500], [bolt.id, 1, 299.99, 299.99], [bolt.id, 2, 300, 600]]);
  for (const l of invoice.lines) assert.equal(r2(Number(l.qty) * Number(l.rate)), Number(l.amount), "a sales return values the line at its stored rate");
  const pb = await pi(blank.id);
  assert.deepEqual([Number(invoice.subtotal), Number(invoice.discount), Number(invoice.cgst), Number(invoice.sgst), Number(invoice.roundOff), Number(invoice.total)],
    [r2(Number(pb.subtotal) - Number(pb.discountTotal)), 0, Number(pb.cgstTotal), Number(pb.sgstTotal), Number(pb.roundOff), Number(pb.total)]);

  // ── customer: fixed once sent or once an advance is recorded ──
  const draft = ok(await call(createProforma({ partyId: pune.id, lines }, staff)));
  ok(await call(updateProforma(draft.id, { partyId: nashik.id }, staff)));
  assert.equal((await pi(draft.id)).partyId, nashik.id, "a draft without advances can move to another customer");
  ok(await call(proformaAction(draft.id, "send", {}, staff)));
  rejected(await call(updateProforma(draft.id, { partyId: pune.id }, staff)), 422, /already sent/);
  const withAdvance = ok(await call(createProforma({ partyId: pune.id, lines }, staff)));
  await advance(withAdvance.id, pune.id, 2000);
  rejected(await call(updateProforma(withAdvance.id, { partyId: nashik.id }, staff)), 422, /Advances \(ADV-PR-1\)/);
  assert.equal((await pi(withAdvance.id)).partyId, pune.id);

  // ── the total cannot go below the advances received (net of refunds) ──
  const advanced = ok(await call(createProforma({ partyId: pune.id, lines }, staff)));
  ok(await call(proformaAction(advanced.id, "send", {}, staff)));
  await advance(advanced.id, pune.id, 10000);
  rejected(await call(updateProforma(advanced.id, { lines: [{ itemId: flange.id, qty: 2, rate: 1250 }] }, staff)), 422, /already been received as advance/);
  assert.equal(Number((await pi(advanced.id)).total), 15758, "unchanged");
  ok(await call(updateProforma(advanced.id, { lines: [{ itemId: flange.id, qty: 8, rate: 1250 }] }, staff)));
  assert.equal(Number((await pi(advanced.id)).total), 11800, "a total still above the advance is fine");
  const refunded = ok(await call(createProforma({ partyId: pune.id, lines }, staff)));
  await advance(refunded.id, pune.id, 10000, { refundedAmount: 7000, status: "PARTIALLY_ADJUSTED" });
  await advance(refunded.id, pune.id, 9000, { status: "CANCELLED" });
  // 10000 received − 7000 refunded = 3000 still held (the cancelled advance does not count): 4425 is fine.
  ok(await call(updateProforma(refunded.id, { lines: [{ itemId: flange.id, qty: 3, rate: 1250 }] }, staff)));
  assert.equal(Number((await pi(refunded.id)).total), 4425);
  rejected(await call(updateProforma(refunded.id, { lines: [{ itemId: flange.id, qty: 2, rate: 1250 }] }, staff)), 422, /3,000\.00|3000/);

  // ── delete is offered only when the server allows it ──
  const onlyCancelled = ok(await call(createProforma({ partyId: pune.id, lines }, staff)));
  await advance(onlyCancelled.id, pune.id, 500, { status: "CANCELLED" });
  const ocView = ok(await call(getProforma(onlyCancelled.id)));
  assert.ok(!ocView.actions.includes("delete"), "a cancelled advance still keeps the proforma");
  rejected(await call(deleteProforma(onlyCancelled.id, staff)), 409, /Advances/);
  const clean = ok(await call(createProforma({ partyId: pune.id, lines }, staff)));
  assert.ok(ok(await call(getProforma(clean.id))).actions.includes("delete"));
  ok(await call(deleteProforma(clean.id, staff)));

  // ── sales order checks at conversion ──
  const quotation = ok(await call(createDoc("quotations", { partyId: pune.id, date: today, lines: [{ itemId: flange.id, qty: 10, rate: 1400, gstRate: 18 }] }, admin)));
  ok(await call(runAction("quotations", quotation.id, "convert", undefined, {}, admin)));
  const so = await prisma.salesOrder.findFirstOrThrow({ where: { quotationId: quotation.id } });
  const fromSo = ok(await call(createProforma({ salesOrderId: so.id, sendNow: true }, staff)));
  ok(await call(proformaAction(fromSo.id, "accept", {}, staff)));
  await prisma.salesOrder.update({ where: { id: so.id }, data: { status: "CANCELLED" } });
  rejected(await call(proformaAction(fromSo.id, "convert", {}, staff)), 409, new RegExp(`Sales order ${so.number} was cancelled`));
  await prisma.salesOrder.update({ where: { id: so.id }, data: { status: "DRAFT" } });
  rejected(await call(proformaAction(fromSo.id, "convert", {}, staff)), 409, /still a draft — confirm it/);
  await prisma.salesOrder.update({ where: { id: so.id }, data: { status: "CONFIRMED" } });
  // Part of the order is invoiced directly after the proforma was accepted: the invoice API refuses
  // the excess and the claim is released (nothing converted, no stray invoice).
  ok(await call(createDoc("invoices", { partyId: pune.id, date: today, salesOrderId: so.id, lines: [{ itemId: flange.id, qty: 4, rate: 1400, gstRate: 18 }] }, admin)));
  rejected(await call(proformaAction(fromSo.id, "convert", {}, staff)), 422, /exceeds sales order/);
  const released = await pi(fromSo.id);
  assert.deepEqual([released.status, released.invoiceId, released.convertedAt], ["ACCEPTED", null, null]);
  assert.equal(await prisma.salesInvoice.count({ where: { notes: { startsWith: `Against proforma ${released.number}` } } }), 0);

  // ── list API: status (incl. EXPIRED) and search in the database ──
  const stale = ok(await call(createProforma({ partyId: nashik.id, customerRef: "ENQ-OLD-9", lines, sendNow: true }, staff)));
  await prisma.proformaInvoice.update({ where: { id: stale.id }, data: { date: new Date(`${addDaysISO(today, -40)}T00:00:00.000Z`), validUntil: new Date(`${addDaysISO(today, -25)}T00:00:00.000Z`) } });
  const ids = async (qs: string) => (ok(await call(listProformas(new URLSearchParams(qs)))) as Json[]).map((r) => r.id);
  assert.ok((await ids("status=EXPIRED")).includes(stale.id));
  assert.ok(!(await ids("status=SENT")).includes(stale.id), "an expired sent proforma is not listed as sent");
  assert.ok((await ids("status=SENT")).includes(draft.id));
  assert.ok((await ids("status=expired")).includes(stale.id), "status is case-insensitive");
  assert.deepEqual(await ids("q=enq-old"), [stale.id], "search by customer reference, any case");
  assert.deepEqual(await ids(`q=${so.number}`), [fromSo.id], "search by sales order number");
  assert.deepEqual(await ids(`partyId=${nashik.id}&status=EXPIRED`), [stale.id]);
  const deal = await prisma.deal.create({ data: { number: "DEAL-PR-77", name: "Flange frame contract", partyId: pune.id, stage: "PROPOSAL" } });
  const fromDeal = ok(await call(createProforma({ dealId: deal.id, lines }, staff)));
  assert.deepEqual(await ids("q=deal-pr-77"), [fromDeal.id], "search by deal number");
  rejected(await call(listProformas(new URLSearchParams("status=LOST"))), 400, /Unknown status/);
});
