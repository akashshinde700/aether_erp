import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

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

it("RFQ → supplier quotes → comparison → award → purchase orders, requisition, vendor prices and roles", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const api = await import("../src/server/api/rfqs");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { todayISO } = await import("../src/lib/format");
    const { addDays } = await import("../src/lib/rfq");

    const mkUser = async (email: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId: null };
    };
    const admin = await mkUser("admin@rfq.test", "ADMIN");
    const manager = await mkUser("manager@rfq.test", "MANAGER");
    const staff = await mkUser("staff@rfq.test", "STAFF");
    const pe = await mkUser("pe@rfq.test", "PROJECT_ENGINEER");
    const dh = await mkUser("dh@rfq.test", "DEPARTMENT_HEAD");
    const op = await mkUser("op@rfq.test", "OPERATOR");

    const party = (code: string, name: string, type: "SUPPLIER" | "CUSTOMER" | "BOTH" = "SUPPLIER", isActive = true) =>
      prisma.party.create({ data: { code, name, type, isActive } });
    const alpha = await party("S-1", "Alpha Steels");
    const beta = await party("S-2", "Beta Metals", "BOTH");
    const gamma = await party("S-3", "Gamma Traders");
    const delta = await party("S-4", "Delta Alloys");
    const echo = await party("S-5", "Echo Supplies");
    const zeta = await party("S-6", "Zeta Uninvited");
    const cust = await party("C-1", "A Customer", "CUSTOMER");
    const dormant = await party("S-9", "Old Supplier", "SUPPLIER", false);
    const rm1 = await prisma.item.create({ data: { code: "RM-1", name: "SS round bar", gstRate: 18, preferredVendorId: alpha.id } });
    const rm2 = await prisma.item.create({ data: { code: "RM-2", name: "MS plate", gstRate: 12 } });
    const rm3 = await prisma.item.create({ data: { code: "RM-3", name: "Gasket sheet", gstRate: 18 } });
    const gone = await prisma.item.create({ data: { code: "RM-X", name: "Discontinued", isActive: false } });

    const today = todayISO();
    const day = (n: number) => addDays(today, n);
    const at = (n: number) => new Date(`${day(n)}T00:00:00.000Z`);
    const req = await prisma.purchaseRequisition.create({
      data: {
        number: "REQ-26-00001", date: at(-12), requiredBy: at(20), status: "APPROVED", purpose: "Flange lot",
        requestedById: pe.id, approvedById: manager.id, approvedAt: at(-11),
        lines: { create: [{ itemId: rm1.id, qty: 10, vendorId: alpha.id }, { itemId: rm2.id, qty: 5 }] },
      },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    const pendingReq = await prisma.purchaseRequisition.create({
      data: { number: "REQ-26-00002", date: at(-3), status: "PENDING_APPROVAL", requestedById: pe.id, lines: { create: [{ itemId: rm3.id, qty: 2 }] } },
      include: { lines: true },
    });
    const [rl1, rl2] = req.lines;

    const create = (body: Record<string, unknown>, user: SessionUser = staff) => call(api.createRfq(body, user));
    const load = async (id: number) => (await api.loadRfq(id))!;
    const base = { date: day(-10), dueDate: day(5) };
    const oneLine = [{ itemId: rm1.id, qty: 1 }];

    // ── create: validation ──
    rejected(await create({ ...base, lines: [] }), 422, /at least one line/);
    rejected(await create({ ...base, lines: [{ itemId: gone.id, qty: 1 }] }), 422, /RM-X is inactive/);
    rejected(await create({ ...base, lines: [{ itemId: rm1.id, qty: 0 }] }), 422, /more than zero/);
    rejected(await create({ ...base, lines: [{ description: "", qty: 2 }] }), 422, /choose an item or describe/);
    rejected(await create({ ...base, lines: [{ itemId: rm1.id, qty: 1 }, { itemId: rm1.id, qty: 2 }] }), 422, /combine them into one line/);
    rejected(await create({ ...base, lines: oneLine, supplierIds: [cust.id] }), 422, /is a customer — only suppliers/);
    rejected(await create({ ...base, lines: oneLine, supplierIds: [dormant.id] }), 422, /not an active supplier/);
    rejected(await create({ ...base, lines: oneLine, suppliers: [{ partyId: alpha.id, contactEmail: "not-an-email" }] }), 422, /email is not valid/);
    rejected(await create({ date: day(1), lines: oneLine }), 422, /cannot be in the future/);
    rejected(await create({ date: day(-10), dueDate: day(-1), lines: oneLine }), 422, /already passed/);
    rejected(await create({ date: day(-10), dueDate: day(-11), lines: oneLine }), 422, /before the RFQ date/);
    rejected(await create({ ...base, lines: [{ itemId: rm1.id, qty: 1, requiredBy: day(-11) }] }), 422, /required-by date cannot be before/);
    rejected(await create({ ...base, requisitionId: pendingReq.id, lines: [{ requisitionLineId: pendingReq.lines[0].id, qty: 1 }] }), 422, /pending approval — only an approved requisition/);
    rejected(await create({ ...base, requisitionId: req.id, lines: [{ requisitionLineId: rl1.id, qty: 11 }] }), 422, /exceeds the requisition quantity 10/);
    rejected(await create({ ...base, requisitionId: req.id, lines: [{ requisitionLineId: rl1.id, itemId: rm3.id, qty: 1 }] }), 422, /differs from the requisition line/);
    rejected(await create({ ...base, lines: [{ requisitionLineId: rl1.id, qty: 1 }] }), 422, /not raised from a requisition/);

    // ── create from the approved requisition (+ a free-text line) ──
    const r1 = ok(await create({
      ...base, requisitionId: req.id, terms: "Quote ex-works", notes: "Against requisition REQ-26-00001",
      lines: [
        { requisitionLineId: rl1.id, qty: 10, requiredBy: day(20) },
        { requisitionLineId: rl2.id, qty: 5 },
        { description: "Special gasket 3 mm", qty: 4, uom: "NOS" },
        { itemId: "", description: "", qty: "" },
      ],
      supplierIds: [alpha.id, beta.id, gamma.id, delta.id, echo.id],
    }));
    assert.match(r1.number, /^RFQ-\d{2}-00001$/);
    rejected(await create({ ...base, requisitionId: req.id, lines: [{ requisitionLineId: rl1.id, qty: 1 }] }), 409, /already has an open RFQ \(RFQ-\d{2}-00001\)/);
    let rfq = await load(r1.id);
    assert.equal(rfq.status, "DRAFT");
    assert.deepEqual(rfq.lines.map((l) => [l.itemId, l.description, Number(l.qty), l.requisitionLineId]), [
      [rm1.id, "SS round bar", 10, rl1.id], [rm2.id, "MS plate", 5, rl2.id], [null, "Special gasket 3 mm", 4, null],
    ], "the blank row is ignored; item lines take the item name");
    assert.ok(rfq.suppliers.every((s) => s.status === "INVITED" && s.sentAt === null));

    // ── draft: nothing can be quoted, awarded or closed yet ──
    rejected(await call(api.createSupplierQuote({ rfqId: r1.id, partyId: alpha.id, lines: [{ rfqLineId: rfq.lines[0].id, rate: 1 }] }, staff)), 409, /while the RFQ is open .* is a draft/);
    rejected(await call(api.awardRfq(r1.id, { mode: "L1" }, staff)), 409, /is a draft — only an RFQ with supplier quotes can be awarded/);
    rejected(await call(api.closeRfq(r1.id, staff)), 409, /is a draft — it cannot be closed/);
    rejected(await call(api.createRfqPurchaseOrders(r1.id, staff)), 409, /cannot raise purchase orders/);
    rejected(await call(api.declineRfqSupplier(r1.id, { partyId: echo.id, reason: "No stock" }, staff)), 409, /cannot have a supplier marked declined/);

    // edit the draft (lines are replaced), with an optimistic version check
    rejected(await call(api.updateRfq(r1.id, { notes: "x", version: "2000-01-01T00:00:00.000Z" }, staff)), 409, /changed by someone else/);
    rejected(await call(api.updateRfq(r1.id, { requisitionId: pendingReq.id }, staff)), 422, /requisition link cannot be changed/);
    ok(await call(api.updateRfq(r1.id, {
      version: rfq.updatedAt.toISOString(),
      terms: "Quote ex-works, GST extra",
      lines: [
        { requisitionLineId: rl1.id, qty: 10, requiredBy: day(20) },
        { requisitionLineId: rl2.id, qty: 5 },
        { description: "Special gasket 3 mm", qty: 6, uom: "NOS" },
      ],
    }, staff)));
    rfq = await load(r1.id);
    assert.equal(Number(rfq.lines[2].qty), 6);
    assert.equal(rfq.terms, "Quote ex-works, GST extra");
    assert.equal(rfq.suppliers.length, 5, "suppliers untouched when the key is absent");
    const L = rfq.lines.map((l) => l.id);

    // ── send ──
    rejected(await call(api.sendRfq(r1.id, { partyIds: [zeta.id] }, staff)), 422, /not invited/);
    const sent = ok(await call(api.sendRfq(r1.id, {}, staff)));
    assert.equal(sent.status, "SENT");
    assert.equal(sent.sent, 5);
    rejected(await call(api.sendRfq(r1.id, {}, staff)), 409, /already been sent/);
    assert.equal(ok(await call(api.sendRfq(r1.id, { resend: true }, staff))).sent, 5, "a reminder goes to every supplier who has not answered");
    rfq = await load(r1.id);
    assert.equal(rfq.status, "SENT");
    assert.ok(rfq.sentAt && rfq.suppliers.every((s) => s.sentAt));

    // sent: lines, suppliers list (via edit) and date are locked; due date / terms stay editable
    rejected(await call(api.updateRfq(r1.id, { lines: [{ itemId: rm1.id, qty: 1 }] }, staff)), 409, /lines and suppliers are locked/);
    rejected(await call(api.updateRfq(r1.id, { supplierIds: [alpha.id] }, staff)), 409, /locked/);
    rejected(await call(api.updateRfq(r1.id, { date: day(-9) }, staff)), 409, /date cannot change after the RFQ was sent/);
    rejected(await call(api.updateRfq(r1.id, { dueDate: "" }, staff)), 422, /needs a quotation due date/);
    ok(await call(api.updateRfq(r1.id, { dueDate: day(6), notes: "Urgent" }, staff)));
    rejected(await call(api.deleteRfq(r1.id, staff)), 409, /Only a draft RFQ can be deleted — RFQ-\d{2}-00001 is sent, cancel it instead/);

    // a supplier declines
    rejected(await call(api.declineRfqSupplier(r1.id, { partyId: echo.id, reason: "no" }, staff)), 422, /reason/);
    rejected(await call(api.declineRfqSupplier(r1.id, { partyId: zeta.id, reason: "No stock" }, staff)), 404);
    ok(await call(api.declineRfqSupplier(r1.id, { partyId: echo.id, reason: "No stock of this grade" }, staff)));
    rejected(await call(api.declineRfqSupplier(r1.id, { partyId: echo.id, reason: "No stock again" }, staff)), 409, /already marked as declined/);

    // ── quotes ──
    // Beta's existing prices are newer than its quote: kept unless the line is awarded.
    await prisma.itemVendor.create({ data: { itemId: rm1.id, partyId: beta.id, lastRate: 93, lastQuotedAt: at(-2), lastSource: "MANUAL" } });
    await prisma.itemVendor.create({ data: { itemId: rm2.id, partyId: beta.id, lastRate: 44, lastQuotedAt: at(-2), lastSource: "MANUAL" } });
    const sq = (body: Record<string, unknown>, user: SessionUser = staff) => call(api.createSupplierQuote(body, user));
    const qbody = (partyId: number, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
      ({ rfqId: r1.id, partyId, quoteDate: day(-5), validUntil: day(30), lines, ...extra });
    const one = [{ rfqLineId: L[0], rate: 1 }];
    rejected(await sq(qbody(zeta.id, one)), 422, /Zeta Uninvited was not invited/);
    rejected(await sq(qbody(alpha.id, [])), 422, /rate for at least one line/);
    rejected(await sq(qbody(alpha.id, [{ rfqLineId: 999999, rate: 1 }])), 422, /not on this RFQ/);
    rejected(await sq(qbody(alpha.id, [{ rfqLineId: L[0], rate: 1 }, { rfqLineId: L[0], rate: 2 }])), 422, /entered twice/);
    rejected(await sq(qbody(alpha.id, one, { validUntil: day(-6) })), 422, /validity cannot end before the quote date/);
    rejected(await sq(qbody(alpha.id, one, { quoteDate: day(-11) })), 422, /quote date cannot be before the RFQ date/);
    rejected(await sq(qbody(alpha.id, one, { quoteDate: day(1) })), 422, /quote date cannot be in the future/);
    rejected(await sq(qbody(alpha.id, one, { deliveryDays: 2.5 })), 422, /whole number of days/);
    rejected(await sq(qbody(alpha.id, one, { freight: -1 })), 422, /Freight cannot be negative/);
    rejected(await sq(qbody(alpha.id, [{ rfqLineId: L[0], rate: -1 }])), 422, /rate cannot be negative/);
    rejected(await sq(qbody(alpha.id, [{ rfqLineId: L[0], rate: 1, discountPct: 120 }])), 422, /discount must be between 0 and 100/);
    rejected(await sq(qbody(alpha.id, [{ rfqLineId: L[0], rate: 1, moq: 0 }])), 422, /minimum order quantity must be more than zero/);
    rejected(await sq(qbody(alpha.id, [{ rfqLineId: L[0], rate: 1, leadTimeDays: -2 }])), 422, /lead time must be a whole number/);

    const alphaLines = [{ rfqLineId: L[0], rate: 100 }, { rfqLineId: L[1], rate: 50 }, { rfqLineId: L[2], rate: 20, make: "Champion" }];
    const alphaExtra = { quoteRef: "AS/Q/101", deliveryDays: 10, paymentTerms: "45 days.", deliveryTerms: "Door delivery" };
    const qa = ok(await sq(qbody(alpha.id, alphaLines, alphaExtra)));
    assert.match(qa.number, /^SQ-\d{2}-00001$/);
    rfq = await load(r1.id);
    assert.equal(rfq.status, "QUOTED", "the first quote moves the RFQ to quoted");
    assert.equal(rfq.suppliers.find((s) => s.partyId === alpha.id)!.status, "RESPONDED");
    assert.deepEqual(rfq.quotes[0].lines.map((l) => Number(l.gstRate)), [18, 12, 18], "GST defaults to the item's rate (18% for free text)");
    rejected(await sq(qbody(alpha.id, [{ rfqLineId: L[0], rate: 99 }])), 409, /already quoted \(SQ-\d{2}-00001\) — revise that quote instead/);

    // Beta: cheaper bar but ₹117.50 freight → 95 + 9.50 = 104.50 landed; plate 45 + 4.50 = 49.50.
    const qb = ok(await sq(qbody(beta.id, [{ rfqLineId: L[0], rate: 95 }, { rfqLineId: L[1], rate: 45 }], { freight: 117.5, deliveryDays: 5 })));
    // Gamma: 98 less 2% = 96.04 but a minimum order of 20 bars.
    const qg = ok(await sq(qbody(gamma.id, [{ rfqLineId: L[0], rate: 98, discountPct: 2, moq: 20 }], { quoteDate: day(-4), deliveryDays: 12 })));
    // Delta: cheapest, but its validity ended yesterday.
    const qd = ok(await sq(qbody(delta.id, [{ rfqLineId: L[0], rate: 80 }], { quoteDate: day(-9), validUntil: day(-1) })));
    const betaQuote = await prisma.supplierQuote.findUniqueOrThrow({ where: { id: qb.id } });
    assert.deepEqual([Number(betaQuote.subtotal), Number(betaQuote.landedTotal), Number(betaQuote.taxAmount)], [1175, 1292.5, 217.8]);

    const price = (itemId: number, partyId: number) => prisma.itemVendor.findUnique({ where: { itemId_partyId: { itemId, partyId } } });
    let iv = await price(rm1.id, beta.id);
    assert.deepEqual([Number(iv!.lastRate), iv!.lastSource, iv!.leadTimeDays], [93, "MANUAL", 5], "a newer price is kept; only the blank lead time is filled");
    iv = await price(rm1.id, alpha.id);
    assert.deepEqual([Number(iv!.lastRate), iv!.lastSource, iv!.lastRefNo, iv!.leadTimeDays, iv!.isPreferred], [100, "QUOTE", qa.number, 10, true]);
    iv = await price(rm1.id, gamma.id);
    assert.deepEqual([Number(iv!.lastRate), Number(iv!.moq), iv!.leadTimeDays], [96.04, 20, 12], "the vendor price list stores the net rate and MOQ");
    assert.equal(await price(rm3.id, alpha.id), null, "free-text lines do not reach the price list");

    // ── comparison ──
    rfq = await load(r1.id);
    const cmp = api.comparisonOf(rfq);
    const offer = (row: number, quoteId: number) => cmp.rows[row].offers.find((o) => o && o.quoteId === quoteId)!;
    assert.deepEqual([qg.id, qa.id, qb.id, qd.id].map((id) => [offer(0, id).landedUnit, offer(0, id).tag]), [[96.04, "L1"], [100, "L2"], [104.5, null], [80, null]]);
    assert.equal(offer(0, qd.id).rankable, false, "expired quotes are shown but not ranked");
    assert.equal(offer(0, qg.id).moqAboveQty, true);
    assert.deepEqual([offer(1, qb.id).landedUnit, offer(1, qb.id).tag, offer(1, qa.id).tag], [49.5, "L1", "L2"]);
    assert.equal(cmp.lowestQuoteId, qa.id, "only Alpha quoted every line");

    // ── award validation ──
    const award = (body: Record<string, unknown>, user: SessionUser = staff) => call(api.awardRfq(r1.id, body, user));
    rejected(await award({ mode: "L1" }, pe), 403, /cannot raise purchase orders/);
    rejected(await award({ mode: "L1", version: "2000-01-01T00:00:00.000Z" }), 409, /changed since you opened the comparison/);
    rejected(await award({ mode: "L1" }), 422, /10 is below Gamma Traders's minimum order of 20/);
    rejected(await award({ picks: [{ rfqLineId: L[0], quoteId: qa.id }] }), 422, /Alpha Steels is not L1 — L1 is Gamma Traders at ₹96\.04 per unit against ₹100\.00\. Give the reason/);
    rejected(await award({ picks: [{ rfqLineId: L[0], quoteId: qa.id, reason: "ok" }] }), 422, /not L1/);
    rejected(await award({ picks: [{ rfqLineId: L[0], quoteId: qd.id, reason: "Cheapest offer" }] }), 409, /expired on .* — ask the supplier to revalidate/);
    rejected(await award({ picks: [{ rfqLineId: L[2], quoteId: qa.id }] }), 422, /Special gasket 3 mm\) is not linked to an item/);
    rejected(await award({ picks: [{ rfqLineId: L[1], quoteId: qg.id }] }), 422, /Gamma Traders did not quote this line/);
    rejected(await award({ picks: [{ rfqLineId: L[1], quoteId: qb.id }, { rfqLineId: L[1], quoteId: qa.id }] }), 422, /chosen twice/);
    rejected(await award({ picks: [] }), 422, /at least one line/);

    // link the free-text line to the item master
    rejected(await call(api.linkRfqLineItem(r1.id, L[2], { itemId: rm1.id }, staff)), 422, /RM-1 is already on line 1/);
    rejected(await call(api.linkRfqLineItem(r1.id, L[0], { itemId: rm3.id }, staff)), 409, /already linked to RM-1/);
    rejected(await call(api.linkRfqLineItem(r1.id, L[2], { itemId: gone.id }, staff)), 422, /active item/);
    ok(await call(api.linkRfqLineItem(r1.id, L[2], { itemId: rm3.id }, staff)));

    // a manual rejection blocks the award until reinstated
    rejected(await call(api.rejectSupplierQuote(qb.id, { reason: "bad" }, staff)), 422, /at least 5/);
    ok(await call(api.rejectSupplierQuote(qb.id, { reason: "Freight terms not acceptable" }, staff)));
    rejected(await award({ picks: [{ rfqLineId: L[1], quoteId: qb.id }] }), 409, /was rejected — reinstate it before awarding/);
    rejected(await call(api.rejectSupplierQuote(qb.id, { reason: "Rejected again" }, staff)), 409, /only a received quote/);
    ok(await call(api.reinstateSupplierQuote(qb.id, staff)));
    rejected(await call(api.reinstateSupplierQuote(qb.id, staff)), 409, /not rejected/);

    // revise Alpha's quote (now that the gasket line is an item, it reaches the price list)
    const alphaRow = await prisma.supplierQuote.findUniqueOrThrow({ where: { id: qa.id } });
    const alphaRevised = [alphaLines[0], alphaLines[1], { ...alphaLines[2], make: "Champion HT" }];
    rejected(await call(api.updateSupplierQuote(qa.id, { ...qbody(alpha.id, alphaRevised, alphaExtra), version: "2000-01-01T00:00:00.000Z" }, staff)), 409, /changed by someone else/);
    rejected(await call(api.updateSupplierQuote(qa.id, { ...qbody(beta.id, alphaRevised, alphaExtra) }, staff)), 422, /supplier of a quote cannot change/);
    ok(await call(api.updateSupplierQuote(qa.id, { ...qbody(alpha.id, alphaRevised, alphaExtra), version: alphaRow.updatedAt.toISOString() }, staff)));
    iv = await price(rm3.id, alpha.id);
    assert.deepEqual([Number(iv!.lastRate), iv!.lastSource, iv!.lastRefNo], [20, "QUOTE", qa.number]);

    // ── award: two people press "Award and create POs" at once → one wins ──
    const picks = [
      { rfqLineId: L[0], quoteId: qa.id, reason: "Gamma's MOQ is 20 bars; we need only 10" },
      { rfqLineId: L[1], quoteId: qb.id },
      { rfqLineId: L[2], quoteId: qa.id },
    ];
    const races = await Promise.all([award({ picks }), award({ picks }, manager)]);
    assert.equal(races.filter((r) => r.status === 200).length, 1, `exactly one award wins: ${JSON.stringify(races)}`);
    assert.equal(races.filter((r) => r.status === 409).length, 1);
    const won = races.find((r) => r.status === 200)!.body;
    assert.equal(won.status, "AWARDED");
    assert.deepEqual(won.failed, []);
    assert.equal(won.purchaseOrders.length, 2, "one purchase order per awarded supplier");
    assert.equal(won.requisitionOrdered, true);

    rfq = await load(r1.id);
    assert.equal(rfq.status, "AWARDED");
    assert.ok([staff.id, manager.id].includes(rfq.awardedById!));
    assert.equal(rfq.awardReason, "Line-wise award: line 1 — Gamma's MOQ is 20 bars; we need only 10");
    const quoteBy = (partyId: number) => rfq.quotes.find((q) => q.partyId === partyId)!;
    assert.equal(quoteBy(alpha.id).status, "PARTIALLY_AWARDED", "Alpha won 2 of its 3 lines");
    assert.equal(quoteBy(beta.id).status, "PARTIALLY_AWARDED");
    assert.equal(quoteBy(gamma.id).status, "REJECTED");
    assert.equal(quoteBy(gamma.id).rejectionReason, "Not selected — awarded to Alpha Steels, Beta Metals");
    assert.equal(quoteBy(delta.id).status, "REJECTED");
    assert.deepEqual(quoteBy(alpha.id).lines.map((l) => [l.awarded, l.awardReason]), [[true, "Gamma's MOQ is 20 bars; we need only 10"], [false, null], [true, null]]);
    const supBy = (partyId: number) => rfq.suppliers.find((s) => s.partyId === partyId)!;
    assert.deepEqual([alpha, beta, gamma, delta, echo].map((p) => supBy(p.id).status), ["AWARDED", "AWARDED", "RESPONDED", "RESPONDED", "DECLINED"]);

    const pos = await prisma.purchaseOrder.findMany({ orderBy: { id: "asc" }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.equal(pos.length, 2, "the losing click raised nothing");
    const poA = pos.find((p) => p.partyId === alpha.id)!;
    const poB = pos.find((p) => p.partyId === beta.id)!;
    assert.equal(supBy(alpha.id).purchaseOrderId, poA.id);
    assert.equal(supBy(beta.id).purchaseOrderId, poB.id);
    assert.equal(poA.status, "DRAFT");
    assert.deepEqual(poA.lines.map((l) => [l.itemId, l.description, Number(l.qty), Number(l.rate), Number(l.gstRate)]), [
      [rm1.id, "SS round bar", 10, 100, 18],
      [rm3.id, "Special gasket 3 mm — make: Champion HT", 6, 20, 18],
    ]);
    assert.match(poA.notes!, /^Against requisition REQ-26-00001 — RFQ RFQ-\d{2}-00001, quote SQ-\d{2}-00001 \(supplier ref AS\/Q\/101\)\. Payment: 45 days\. Delivery: Door delivery\. Award note: line 1 — Gamma's MOQ is 20 bars; we need only 10\.$/);
    assert.equal(poA.expectedDate?.toISOString().slice(0, 10), day(10), "expected on today + the quoted delivery period");
    assert.deepEqual(poB.lines.map((l) => [l.itemId, Number(l.qty), Number(l.rate), Number(l.gstRate)]), [[rm2.id, 5, 45, 12]]);
    // Round 6: the quote's freight is carried onto the PO at the awarded line's GST rate (12 %).
    assert.deepEqual([Number(poB.subtotal), Number(poB.freight), Number(poB.freightGstRate), Number(poB.gstTotal), Number(poB.total)], [225, 117.5, 12, 41.1, 383.6]);
    assert.match(poB.notes!, /Plus freight ₹117\.50 as quoted \(excl\. GST\)\./);

    // the requisition is ordered with the first PO; the requester hears about it
    const reqAfter = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: req.id } });
    assert.equal(reqAfter.status, "ORDERED");
    assert.equal(reqAfter.purchaseOrderId, Math.min(poA.id, poB.id));
    const notes = await prisma.notification.findMany({ where: { userId: pe.id } });
    assert.equal(notes.length, 1);
    assert.match(notes[0].title, /Requisition REQ-26-00001 ordered/);
    assert.equal(notes[0].link, `/requisitions/${req.id}`);

    // vendor price list after the award
    iv = await price(rm1.id, alpha.id);
    assert.deepEqual([Number(iv!.lastRate), iv!.lastSource, iv!.lastRefNo], [100, "PO", poA.number]);
    iv = await price(rm2.id, beta.id);
    assert.deepEqual([Number(iv!.lastRate), iv!.lastSource, iv!.lastRefNo, iv!.lastQuotedAt?.toISOString().slice(0, 10)], [45, "PO", poB.number, day(-5)], "the awarded price replaces a newer one");
    iv = await price(rm1.id, beta.id);
    assert.deepEqual([Number(iv!.lastRate), iv!.lastSource], [93, "MANUAL"], "a line Beta lost keeps the newer price");
    iv = await price(rm1.id, delta.id);
    assert.deepEqual([Number(iv!.lastRate), iv!.lastSource, iv!.validUntil?.toISOString().slice(0, 10)], [80, "QUOTE", day(-1)]);

    const actions = (await prisma.auditLog.findMany({ where: { entity: { in: ["Rfq", "RfqSupplier", "SupplierQuote", "PurchaseRequisition"] } } })).map((a) => `${a.entity}:${a.action}`);
    for (const a of ["Rfq:CREATE", "Rfq:UPDATE", "Rfq:SEND", "RfqSupplier:DECLINE", "SupplierQuote:CREATE", "SupplierQuote:REJECT", "SupplierQuote:REINSTATE", "SupplierQuote:REVISE", "Rfq:AWARD", "SupplierQuote:NOT_SELECTED", "RfqSupplier:CREATE_PO", "PurchaseRequisition:CONVERT"]) {
      assert.ok(actions.includes(a), `audited ${a}`);
    }
    const history = await api.rfqHistory(rfq);
    assert.ok(history.some((h) => h.action === "CREATE_PO" && h.subject === "Alpha Steels"));
    assert.ok(history.some((h) => h.action === "CONVERT" && h.subject === "REQ-26-00001"));

    // ── after the award: locked, POs exist, close ──
    rejected(await award({ mode: "L1" }), 409, /already awarded/);
    rejected(await call(api.updateSupplierQuote(qg.id, qbody(gamma.id, [{ rfqLineId: L[0], rate: 90 }]), staff)), 409, /while the RFQ is open .* is awarded/);
    rejected(await call(api.deleteSupplierQuote(qg.id, staff)), 409, /while the RFQ is open/);
    rejected(await call(api.addRfqSuppliers(r1.id, { supplierIds: [zeta.id] }, staff)), 409, /cannot have its supplier list changed/);
    rejected(await call(api.createRfqPurchaseOrders(r1.id, staff)), 409, /already has a purchase order/);
    rejected(await call(api.cancelRfq(r1.id, { reason: "Plan changed" }, staff)), 409, /were raised from this RFQ — cancel those purchase orders instead/);
    rejected(await create({ ...base, requisitionId: req.id, lines: [{ requisitionLineId: rl1.id, qty: 1 }] }), 422, /is ordered — only an approved requisition/);
    const prefillOrdered = await api.requisitionPrefill(req.id);
    assert.match(prefillOrdered.error ?? "", /ordered — only an approved requisition/);
    ok(await call(api.closeRfq(r1.id, staff)));
    assert.equal((await load(r1.id)).status, "CLOSED");
    rejected(await call(api.cancelRfq(r1.id, { reason: "Plan changed" }, staff)), 409, /is closed — it cannot be cancelled/);
    rejected(await call(api.closeRfq(r1.id, staff)), 409, /cannot be closed/);

    // ── RFQ 2: withdraw → reopen, invite later, PO failure and retry, award all to L1 ──
    const r2 = ok(await create({ dueDate: day(3), lines: [{ itemId: rm2.id, qty: 3 }], supplierIds: [beta.id, gamma.id] }));
    ok(await call(api.sendRfq(r2.id, {}, staff)));
    const L2 = (await load(r2.id)).lines[0].id;
    const b2 = ok(await sq({ rfqId: r2.id, partyId: beta.id, lines: [{ rfqLineId: L2, rate: 46 }], deliveryDays: 4 }));
    const g2 = ok(await sq({ rfqId: r2.id, partyId: gamma.id, lines: [{ rfqLineId: L2, rate: 47 }] }));
    ok(await call(api.deleteSupplierQuote(g2.id, staff)));
    let r2row = await load(r2.id);
    assert.equal(r2row.status, "QUOTED");
    assert.equal(r2row.suppliers.find((s) => s.partyId === gamma.id)!.status, "INVITED", "a withdrawn quote puts the supplier back to invited");
    ok(await call(api.deleteSupplierQuote(b2.id, staff)));
    assert.equal((await load(r2.id)).status, "SENT", "withdrawing the last quote reopens the RFQ");
    rejected(await call(api.awardRfq(r2.id, { mode: "L1" }, staff)), 409, /is sent — only an RFQ with supplier quotes/);
    ok(await sq({ rfqId: r2.id, partyId: beta.id, lines: [{ rfqLineId: L2, rate: 46 }], deliveryDays: 4 }));
    rejected(await call(api.removeRfqSupplier(r2.id, beta.id, staff)), 409, /has already quoted — withdraw the quote first/);
    ok(await call(api.addRfqSuppliers(r2.id, { supplierIds: [echo.id], send: true }, staff)));
    rejected(await call(api.addRfqSuppliers(r2.id, { supplierIds: [echo.id] }, staff)), 409, /already invited/);
    rejected(await call(api.addRfqSuppliers(r2.id, { supplierIds: [cust.id] }, staff)), 422, /customer/);
    r2row = await load(r2.id);
    assert.ok(r2row.suppliers.find((s) => s.partyId === echo.id)!.sentAt, "a supplier added to a sent RFQ can be sent at once");
    ok(await call(api.removeRfqSupplier(r2.id, echo.id, staff)));

    // the PO cannot be raised (the party was turned into a customer meanwhile) → reported, claim released
    await prisma.party.update({ where: { id: beta.id }, data: { type: "CUSTOMER" } });
    const failedAward = ok(await call(api.awardRfq(r2.id, { mode: "L1" }, staff)));
    assert.equal(failedAward.purchaseOrders.length, 0);
    assert.equal(failedAward.failed.length, 1);
    assert.match(failedAward.failed[0].error, /Select a supplier/);
    r2row = await load(r2.id);
    assert.equal(r2row.status, "AWARDED");
    assert.deepEqual([r2row.suppliers.find((s) => s.partyId === beta.id)!.status, r2row.suppliers.find((s) => s.partyId === beta.id)!.purchaseOrderId], ["RESPONDED", null]);
    rejected(await call(api.closeRfq(r2.id, staff)), 409, /Beta Metals has no purchase order yet/);
    rejected(await call(api.createRfqPurchaseOrders(r2.id, pe)), 403);
    await prisma.party.update({ where: { id: beta.id }, data: { type: "BOTH" } });
    const retry = ok(await call(api.createRfqPurchaseOrders(r2.id, staff)));
    assert.equal(retry.purchaseOrders.length, 1);
    assert.equal(retry.requisitionOrdered, false);
    const po2 = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: retry.purchaseOrders[0].id }, include: { lines: true } });
    assert.match(po2.notes!, /^Against RFQ RFQ-\d{2}-00002 — quote SQ-\d{2}-\d{5}\.$/);
    assert.deepEqual(po2.lines.map((l) => [l.itemId, Number(l.qty), Number(l.rate)]), [[rm2.id, 3, 46]]);
    assert.equal(po2.expectedDate?.toISOString().slice(0, 10), day(4));
    ok(await call(api.closeRfq(r2.id, staff)));

    // ── RFQ 3/4: send pre-checks, cancel, delete a draft ──
    const r3 = ok(await create({ lines: [{ itemId: rm3.id, qty: 1 }] }));
    rejected(await call(api.sendRfq(r3.id, {}, staff)), 422, /Invite at least one supplier/);
    ok(await call(api.addRfqSuppliers(r3.id, { supplierIds: [gamma.id] }, staff)));
    rejected(await call(api.sendRfq(r3.id, {}, staff)), 422, /due date/);
    rejected(await call(api.cancelRfq(r3.id, { reason: "no" }, staff)), 422, /reason/);
    ok(await call(api.cancelRfq(r3.id, { reason: "Requirement dropped" }, staff)));
    assert.equal((await load(r3.id)).cancelReason, "Requirement dropped");
    rejected(await call(api.cancelRfq(r3.id, { reason: "Requirement dropped" }, staff)), 409, /already cancelled/);
    rejected(await call(api.deleteRfq(r3.id, staff)), 409, /Only a draft/);
    rejected(await call(api.sendRfq(r3.id, {}, staff)), 409, /is cancelled — it cannot be sent/);
    const r4 = ok(await create({ lines: [{ description: "Wire brush", qty: 2 }] }));
    ok(await call(api.deleteRfq(r4.id, staff)));
    assert.equal(await prisma.rfq.count({ where: { id: r4.id } }), 0);
    rejected(await call(api.deleteRfq(r4.id, staff)), 404);

    // ── lists ──
    const list = (q: Record<string, string> = {}) => api.listRfqs(new URLSearchParams(q));
    assert.deepEqual((await list()).map((r) => [r.number.slice(-1), r.status]), [["3", "CANCELLED"], ["2", "CLOSED"], ["1", "CLOSED"]]);
    assert.deepEqual((await list({ status: "CANCELLED" })).map((r) => r.id), [r3.id]);
    assert.deepEqual((await list({ supplierId: String(delta.id) })).map((r) => r.id), [r1.id]);
    assert.deepEqual((await list({ q: "gasket" })).map((r) => r.id), [r3.id, r1.id], "search covers line descriptions (case-insensitive)");
    assert.deepEqual((await list({ q: "Delta Alloys" })).map((r) => r.id), [r1.id], "…and supplier names");
    const byReq = await list({ requisitionId: String(req.id) });
    assert.equal(byReq.length, 1);
    assert.equal(byReq[0].requisition, "REQ-26-00001");
    assert.deepEqual([...byReq[0].purchaseOrders].sort(), [poA.number, poB.number].sort());
    assert.equal((await api.listSupplierQuotes(new URLSearchParams({ rfqId: String(r1.id) }))).length, 4);

    // ── RFQ 5: an award whose PO failed can still be cancelled; the award is undone ──
    const r5 = ok(await create({ dueDate: day(2), lines: [{ itemId: rm3.id, qty: 2 }], supplierIds: [delta.id, gamma.id] }));
    ok(await call(api.sendRfq(r5.id, {}, staff)));
    const L5 = (await load(r5.id)).lines[0].id;
    ok(await sq({ rfqId: r5.id, partyId: delta.id, lines: [{ rfqLineId: L5, rate: 30 }] }));
    ok(await sq({ rfqId: r5.id, partyId: gamma.id, lines: [{ rfqLineId: L5, rate: 31 }] }));
    await prisma.party.update({ where: { id: delta.id }, data: { type: "CUSTOMER" } });
    const a5 = ok(await call(api.awardRfq(r5.id, { mode: "L1" }, staff)));
    assert.equal(a5.failed.length, 1);
    await prisma.party.update({ where: { id: delta.id }, data: { type: "SUPPLIER" } });
    rejected(await call(api.cancelRfq(r5.id, {}, staff)), 422, /reason/);
    ok(await call(api.cancelRfq(r5.id, { reason: "Re-tender with a revised drawing" }, staff)));
    const r5row = await load(r5.id);
    assert.equal(r5row.status, "CANCELLED");
    assert.deepEqual(r5row.quotes.map((q) => [q.status, q.rejectionReason]), [["RECEIVED", null], ["RECEIVED", null]], "cancelling an award puts the quotes back on record");
    assert.ok(r5row.quotes.every((q) => q.lines.every((l) => !l.awarded)));
    assert.ok(r5row.suppliers.every((s) => s.status === "RESPONDED" && s.purchaseOrderId === null));

    // ── requisition prefill + supplier suggestions ──
    const req3 = await prisma.purchaseRequisition.create({
      data: { number: "REQ-26-00003", date: at(-1), requiredBy: at(9), status: "APPROVED", requestedById: pe.id, lines: { create: [{ itemId: rm2.id, qty: 7, vendorId: gamma.id }] } },
    });
    const prefill = await api.requisitionPrefill(req3.id);
    assert.equal(prefill.error, null);
    assert.deepEqual(prefill.lines.map((l) => [l.itemId, l.qty, l.requiredBy]), [[rm2.id, 7, day(9)]]);
    const suggested = new Map(prefill.suggestions.map((s) => [s.partyId, s.reasons.join("; ")]));
    assert.match(suggested.get(gamma.id) ?? "", /vendor named on the requisition for RM-2/);
    assert.match(suggested.get(alpha.id) ?? "", /on the price list for RM-2/);
    assert.ok(!suggested.has(cust.id));
    const ratings = await api.supplierRatings([alpha.id, beta.id]);
    assert.equal(ratings[alpha.id].label, "New supplier");

    // ── route permissions ──
    const route = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, user: SessionUser) => authorizeRoute(method, path.split("/"), user)?.status ?? 200;
    assert.equal(route("GET", "rfqs", pe), 200, "project engineers can read RFQs");
    assert.equal(route("GET", `rfqs/${r1.id}/compare`, pe), 200);
    assert.equal(route("GET", `rfqs/${r1.id}/history`, pe), 200);
    assert.equal(route("POST", "rfqs", pe), 403);
    assert.equal(route("POST", `rfqs/${r1.id}/award`, pe), 403);
    assert.equal(route("PUT", `item-vendors/1`, pe), 403);
    assert.equal(route("GET", "rfqs", dh), 403);
    assert.equal(route("GET", "item-vendors", op), 403);
    assert.equal(route("GET", "supplier-quotes", op), 403);
    assert.equal(route("POST", `rfqs/${r1.id}/award`, staff), 200);
    assert.equal(route("POST", `rfqs/${r1.id}/lines/${L[2]}/link-item`, staff), 200);
    assert.equal(route("DELETE", `rfqs/${r1.id}/suppliers/${beta.id}`, staff), 200);
    assert.equal(route("POST", `supplier-quotes/${qa.id}/reject`, admin), 200);
    assert.equal(route("POST", "item-vendors", manager), 200);
    assert.equal(route("GET", `rfqs/${r1.id}/bogus`, admin), 404, "undeclared routes are a 404");
    assert.equal(route("POST", "rfqs/abc/send", admin), 404);
    assert.equal(route("POST", `supplier-quotes/${qa.id}/approve`, admin), 404);
    assert.equal(route("DELETE", "item-vendors", admin), 404);

    // ── vendor price list CRUD + one preferred vendor per item ──
    const ivc = (body: Record<string, unknown>, user: SessionUser = staff) => call(api.createItemVendor(body, user));
    rejected(await ivc({ itemId: rm1.id, partyId: alpha.id, lastRate: 1 }), 409, /already on the price list for RM-1/);
    rejected(await ivc({ itemId: rm2.id, partyId: cust.id }), 422, /active supplier/);
    rejected(await ivc({ itemId: gone.id, partyId: alpha.id }), 422, /active item/);
    rejected(await ivc({ itemId: rm2.id, partyId: echo.id, moq: 0 }), 422, /minimum order quantity/);
    rejected(await ivc({ itemId: rm2.id, partyId: echo.id, leadTimeDays: 2.5 }), 422, /whole number of days/);
    rejected(await ivc({ itemId: rm2.id, partyId: echo.id, lastRate: -3 }), 422, /cannot be negative/);
    rejected(await ivc({ itemId: rm2.id, partyId: echo.id, isPreferred: true, isActive: false }), 422, /inactive vendor cannot be the preferred vendor/);
    const ivEcho = ok(await ivc({ itemId: rm2.id, partyId: echo.id, lastRate: 47.5, leadTimeDays: 3, isPreferred: true, vendorItemCode: "EC-PL-20" }));
    let echoRow = await prisma.itemVendor.findUniqueOrThrow({ where: { id: ivEcho.id } });
    assert.deepEqual([Number(echoRow.lastRate), echoRow.lastSource, echoRow.lastQuotedAt?.toISOString().slice(0, 10), echoRow.isPreferred], [47.5, "MANUAL", today, true]);
    assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: rm2.id } })).preferredVendorId, echo.id, "the preferred flag drives Item.preferredVendorId");

    const rm2beta = (await price(rm2.id, beta.id))!;
    ok(await call(api.updateItemVendor(rm2beta.id, { isPreferred: true }, staff)));
    assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: rm2.id } })).preferredVendorId, beta.id);
    echoRow = await prisma.itemVendor.findUniqueOrThrow({ where: { id: ivEcho.id } });
    assert.equal(echoRow.isPreferred, false, "only one preferred vendor per item");
    assert.equal(await prisma.itemVendor.count({ where: { itemId: rm2.id, isPreferred: true } }), 1);
    rejected(await call(api.deleteItemVendor(rm2beta.id, staff)), 409, /preferred vendor for RM-2/);
    rejected(await call(api.updateItemVendor(rm2beta.id, { isActive: false }, staff)), 422, /untick preferred first/);
    rejected(await call(api.updateItemVendor(rm2beta.id, { partyId: alpha.id }, staff)), 422, /cannot change/);
    ok(await call(api.updateItemVendor(rm2beta.id, { isPreferred: false, lastRate: 44.25, notes: "Negotiated by phone" }, staff)));
    const betaRow = (await price(rm2.id, beta.id))!;
    assert.deepEqual([Number(betaRow.lastRate), betaRow.lastSource, betaRow.lastRefNo, betaRow.isPreferred, betaRow.notes], [44.25, "MANUAL", null, false, "Negotiated by phone"]);
    assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: rm2.id } })).preferredVendorId, null);
    ok(await call(api.updateItemVendor(rm2beta.id, { isActive: false }, staff)));
    ok(await call(api.deleteItemVendor(rm2beta.id, staff)));
    ok(await call(api.deleteItemVendor(ivEcho.id, staff)));
    rejected(await call(api.deleteItemVendor(ivEcho.id, staff)), 404);
    const listed = await api.listItemVendors(new URLSearchParams({ q: "RM-1" }));
    assert.ok(listed.length >= 4 && listed.every((r) => r.item.code === "RM-1"));
    assert.equal(listed[0].partyId, alpha.id, "the preferred vendor is listed first");
    assert.deepEqual((await api.listItemVendors(new URLSearchParams({ preferred: "1" }))).map((r) => r.item.code), ["RM-1"]);
    const ivAudit = await prisma.auditLog.count({ where: { entity: "ItemVendor" } });
    assert.ok(ivAudit >= 6, "every price list change is audited");
  } finally {
    await db.cleanup();
  }
});
