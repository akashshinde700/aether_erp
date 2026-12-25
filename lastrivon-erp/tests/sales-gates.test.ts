import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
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
function rejected(result: CallResult, status: number, pattern?: RegExp): Json {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "Expected a useful domain error");
  if (pattern) assert.match(String(result.body.error), pattern);
  return result.body;
}

/** IST business day `offset` days from today, as YYYY-MM-DD. */
function day(offset = 0): string {
  const base = new Date(`${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })}T00:00:00.000Z`);
  return new Date(base.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
}

describe("round 3 · B5 sales gates", () => {
  let db: TestDb;
  let api: {
    createDoc: typeof import("../src/server/api/documents").createDoc;
    runAction: typeof import("../src/server/api/actions").runAction;
    flow: typeof import("../src/server/api/salesFlow");
    credit: typeof import("../src/lib/creditExposure");
    ext: typeof import("../src/server/api/ext/salesFlow").salesFlowExt;
    authorizeRoute: typeof import("../src/server/api/rbac").authorizeRoute;
  };
  const users: Record<string, SessionUser> = {};
  let item: { id: number };
  let item5: { id: number };
  let companyId: number;

  const party = async (code: string, extra: Record<string, unknown> = {}) =>
    db.prisma.party.create({ data: { code, name: `Customer ${code}`, type: "CUSTOMER", stateCode: 27, ...extra } });
  const setFlags = (data: Record<string, unknown>) => db.prisma.company.update({ where: { id: companyId }, data });
  const quote = (partyId: number, body: Record<string, unknown> = {}, user = users.staff) =>
    call(api.createDoc("quotations", { partyId, date: day(), lines: [{ itemId: item.id, description: "Flange DN50", qty: 10, rate: 1000 }], ...body }, user));
  const order = (partyId: number, body: Record<string, unknown> = {}, user = users.staff) =>
    call(api.createDoc("sales-orders", { partyId, date: day(), lines: [{ itemId: item.id, description: "Flange DN50", qty: 10, rate: 1000 }], ...body }, user));
  const qAct = (id: number, action: string, body: Record<string, unknown> = {}, user = users.staff) =>
    call(api.flow.quotationAction(id, action, body, user));
  const convert = (id: number, body: Record<string, unknown> = {}, user = users.staff) =>
    call(api.runAction("quotations", id, "convert", undefined, body, user));
  const confirm = (id: number, body: Record<string, unknown> = {}, user = users.staff) =>
    call(api.runAction("sales-orders", id, "confirm", undefined, body, user));

  before(async () => {
    db = await setupPrismaTestDb();
    const documents = await import("../src/server/api/documents");
    const actions = await import("../src/server/api/actions");
    api = {
      createDoc: documents.createDoc,
      runAction: actions.runAction,
      flow: await import("../src/server/api/salesFlow"),
      credit: await import("../src/lib/creditExposure"),
      ext: (await import("../src/server/api/ext/salesFlow")).salesFlowExt,
      authorizeRoute: (await import("../src/server/api/rbac")).authorizeRoute,
    };
    for (const [key, role] of [
      ["admin", "ADMIN"], ["manager", "MANAGER"], ["staff", "STAFF"], ["head", "STAFF"], ["pe", "PROJECT_ENGINEER"], ["dh", "DEPARTMENT_HEAD"],
    ] as const) {
      const u = await db.prisma.user.create({ data: { email: `${key}@sales-gates.test`, name: `Sales ${key}`, role, passwordHash: "x" } });
      users[key] = { id: u.id, email: u.email, name: u.name, role };
    }
    // "Sales head" persona: STAFF + CREDIT_OVERRIDE.
    await db.prisma.userGrant.create({ data: { userId: users.head.id, grant: "CREDIT_OVERRIDE" } });
    companyId = (await db.prisma.company.create({ data: { name: "Gate Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } })).id;
    item = await db.prisma.item.create({ data: { code: "SG-FLANGE", name: "Flange DN50", type: "FINISHED", gstRate: 18, saleRate: 1000 } });
    item5 = await db.prisma.item.create({ data: { code: "SG-BOLT", name: "Bolt kit", type: "FINISHED", gstRate: 5, saleRate: 100 } });
  });

  after(async () => {
    await db?.cleanup();
  });

  it("default flow is unchanged: SENT on create, converts at once, salesperson and creator carried", async () => {
    const buyer = await party("SG-C1", { salespersonId: users.manager.id });
    const created = ok(await quote(buyer.id, { validTill: day(15) }));
    const q = await db.prisma.quotation.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(q.status, "SENT", "without requireQuotationApproval a new quotation is SENT, as before");
    assert.ok(q.sentAt, "sentAt is stamped for a SENT quotation");
    assert.equal(q.createdById, users.staff.id);
    assert.equal(q.salespersonId, users.manager.id, "the customer's salesperson is the default");
    assert.equal(q.revisionNo, 0);
    assert.equal(Number(q.total), 11800);
    const audit = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Quotation", entityId: q.id, action: "CREATE" } });
    assert.equal(audit.userEmail, users.staff.email);

    const so = ok(await convert(q.id));
    const order = await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id }, include: { lines: true } });
    assert.equal(order.status, "CONFIRMED");
    assert.equal(order.quotationId, q.id);
    assert.equal(order.salespersonId, users.manager.id, "salesperson carried to the order");
    assert.equal(Number(order.total), 11800);
    assert.equal(order.creditOverrideReason, null);
    assert.equal((await db.prisma.quotation.findUniqueOrThrow({ where: { id: q.id } })).status, "CONVERTED");
    rejected(await convert(q.id), 409, /not convertible/);

    // An explicit salesperson wins; it must be an active internal user.
    const other = ok(await quote(buyer.id, { salespersonId: users.staff.id }));
    assert.equal((await db.prisma.quotation.findUniqueOrThrow({ where: { id: other.id } })).salespersonId, users.staff.id);
    rejected(await quote(buyer.id, { salespersonId: 999999 }), 422, /active internal user/);
    rejected(await quote(buyer.id, { salespersonId: "abc" }), 400, /Salesperson/);
  });

  it("create rules: active customer, validity and delivery dates", async () => {
    const asleep = await party("SG-C2", { isActive: false });
    rejected(await quote(asleep.id), 422, /inactive/);
    rejected(await order(asleep.id), 422, /inactive/);
    const supplier = await db.prisma.party.create({ data: { code: "SG-S1", name: "Steel Supplier", type: "SUPPLIER" } });
    rejected(await quote(supplier.id), 400, /Select a customer for quotation/);
    rejected(await order(supplier.id), 400, /Select a customer for sales order/);
    const buyer = await party("SG-C3");
    rejected(await quote(buyer.id, { validTill: day(-1) }), 422, /Valid till can't be before/);
    ok(await quote(buyer.id, { validTill: day() }));
    rejected(await quote(buyer.id, { validTill: "31-12-2026" }), 400, /Valid till/);
    rejected(await order(buyer.id, { deliveryDate: day(-2) }), 422, /delivery date can't be before/);

    const so = ok(await order(buyer.id, { customerPoNo: "PO/4500012345", customerPoDate: day(-3), deliveryDate: day(20), salespersonId: users.manager.id }));
    const row = await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } });
    assert.equal(row.status, "DRAFT");
    assert.equal(row.customerPoNo, "PO/4500012345");
    assert.equal(row.customerPoDate?.toISOString().slice(0, 10), day(-3));
    assert.equal(row.deliveryDate?.toISOString().slice(0, 10), day(20));
    assert.equal(row.salespersonId, users.manager.id);
    rejected(await order(buyer.id, { customerPoNo: "X".repeat(61) }), 400, /Customer PO no/);
  });

  it("expiry: an expired offer cannot be sent, approved or converted; approval within validity keeps it convertible", async () => {
    const buyer = await party("SG-C4");
    const stale = ok(await quote(buyer.id, { date: day(-20), validTill: day(-5) }));
    rejected(await convert(stale.id), 409, /expired on/);
    rejected(await qAct(stale.id, "approve", {}), 409, /expired/);
    // The customer accepted (on paper) within the validity: recording it later is allowed.
    ok(await qAct(stale.id, "approve", { approvedOn: day(-6), customerRef: "LOI 77/26" }));
    const approved = await db.prisma.quotation.findUniqueOrThrow({ where: { id: stale.id } });
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.customerRef, "LOI 77/26");
    assert.equal(approved.approvalRecordedById, users.staff.id);
    assert.equal(api.flow.isQuotationExpired(approved), false, "accepted within validity");
    const so = ok(await convert(stale.id));
    const row = await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } });
    assert.equal(row.customerPoNo, "LOI 77/26", "the customer's reference becomes the order's customer PO");
    assert.equal(row.customerPoDate?.toISOString().slice(0, 10), day(-6));

    rejected(await qAct(ok(await quote(buyer.id)).id, "approve", { approvedOn: day(2) }), 422, /future/);
    assert.equal(api.flow.quotationDisplayStatus({ status: "SENT", validTill: new Date(`${day(-1)}T00:00:00Z`) }), "EXPIRED");
    assert.equal(api.flow.quotationDisplayStatus({ status: "SENT", validTill: new Date(`${day()}T00:00:00Z`) }), "SENT", "valid through its last day");
    assert.equal(api.flow.quotationDisplayStatus({ status: "CONVERTED", validTill: new Date(`${day(-9)}T00:00:00Z`) }), "CONVERTED");
  });

  it("requireQuotationApproval: DRAFT → edit → send → customer approval → convert; reject needs a reason", async () => {
    await setFlags({ requireQuotationApproval: true });
    try {
      const buyer = await party("SG-C5");
      const created = ok(await quote(buyer.id, { validTill: day(10) }));
      assert.equal(created.status, "DRAFT");
      const draft = await db.prisma.quotation.findUniqueOrThrow({ where: { id: created.id } });
      assert.equal(draft.sentAt, null);
      rejected(await convert(draft.id), 409, /Company policy: record the customer's approval/);
      rejected(await qAct(draft.id, "approve"), 409, /send it to the customer first/);

      // Edit the draft: new lines re-priced (GST per line), validity changed, audited with a diff.
      ok(await call(api.flow.updateQuotation(draft.id, {
        validTill: day(12), notes: "Revised freight",
        lines: [{ itemId: item.id, description: "Flange DN50", qty: 5, rate: 1000 }, { itemId: item5.id, description: "Bolt kit", qty: 10, rate: 100 }],
      }, users.staff)));
      const edited = await db.prisma.quotation.findUniqueOrThrow({ where: { id: draft.id }, include: { lines: true } });
      assert.equal(edited.lines.length, 2);
      assert.equal(Number(edited.subtotal), 6000);
      assert.equal(Number(edited.total), 6950, "5000 @18% + 1000 @5%");
      assert.equal(edited.notes, "Revised freight");
      const upd = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Quotation", entityId: draft.id, action: "UPDATE" } });
      assert.match(String(upd.details), /"total":\{"from":11800,"to":6950\}/);
      rejected(await call(api.flow.updateQuotation(draft.id, { validTill: day(-30) }, users.staff)), 422, /Valid till/);

      ok(await qAct(draft.id, "send"));
      const sent = await db.prisma.quotation.findUniqueOrThrow({ where: { id: draft.id } });
      assert.equal(sent.status, "SENT");
      assert.ok(sent.sentAt);
      rejected(await qAct(draft.id, "send"), 409, /only a draft can be sent/);
      rejected(await call(api.flow.updateQuotation(draft.id, { notes: "x" }, users.staff)), 409, /only a draft can be edited — revise it/);
      rejected(await convert(draft.id), 409, /Company policy/);

      ok(await qAct(draft.id, "approve", { customerRef: "PO 9911" }));
      const so = ok(await convert(draft.id));
      assert.equal((await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).customerPoNo, "PO 9911");

      // Reject: the reason is required and stored; a rejected quotation never converts.
      const other = ok(await quote(buyer.id));
      rejected(await qAct(other.id, "reject", {}), 422, /reason/);
      rejected(await qAct(other.id, "reject", { reason: "no" }), 422, /at least 3/);
      ok(await qAct(other.id, "reject", { reason: "Price too high for the customer" }));
      const rej = await db.prisma.quotation.findUniqueOrThrow({ where: { id: other.id } });
      assert.equal(rej.status, "REJECTED");
      assert.equal(rej.rejectReason, "Price too high for the customer");
      rejected(await convert(other.id), 409, /not convertible/);
      rejected(await qAct(other.id, "reject", { reason: "again please" }), 409, /can't be rejected/);
      rejected(await qAct(other.id, "nonsense"), 404);
    } finally {
      await setFlags({ requireQuotationApproval: false });
    }
  });

  it("revise: root-Rn numbering, SUPERSEDED old revision, validity period kept, deals follow", async () => {
    const buyer = await party("SG-C6");
    const created = ok(await quote(buyer.id, { date: day(-10), validTill: day(5) }));
    const original = await db.prisma.quotation.findUniqueOrThrow({ where: { id: created.id } });
    const deal = await db.prisma.deal.create({ data: { number: "DEAL-SG-1", name: "Flanges FY27", partyId: buyer.id, quotationId: original.id, stage: "PROPOSAL" } });

    const r1 = ok(await qAct(original.id, "revise", { lines: [{ itemId: item.id, description: "Flange DN50", qty: 10, rate: 950 }] }));
    assert.equal(r1.number, `${original.number}-R1`);
    assert.equal(r1.status, "SENT", "a revision follows the create rule (SENT without the approval flag)");
    const rev1 = await db.prisma.quotation.findUniqueOrThrow({ where: { id: r1.id }, include: { lines: true } });
    assert.equal(rev1.revisionNo, 1);
    assert.equal(rev1.supersedesId, original.id);
    assert.equal(Number(rev1.subtotal), 9500);
    assert.equal(rev1.date.toISOString().slice(0, 10), day());
    assert.equal(rev1.validTill?.toISOString().slice(0, 10), day(15), "same 15-day validity from the new date");
    assert.equal((await db.prisma.quotation.findUniqueOrThrow({ where: { id: original.id } })).status, "SUPERSEDED");
    assert.equal((await db.prisma.deal.findUniqueOrThrow({ where: { id: deal.id } })).quotationId, rev1.id, "the deal now quotes R1");
    const note = await db.prisma.crmActivity.findFirstOrThrow({ where: { dealId: deal.id } });
    assert.match(note.subject, /revised → .*-R1/);

    rejected(await qAct(original.id, "revise"), 409, /already revised as .*-R1/);
    rejected(await convert(original.id), 409, /revised as .*-R1 — convert the latest revision/);

    const r2 = ok(await qAct(rev1.id, "revise", { asDraft: true, validTill: day(30) }));
    assert.equal(r2.number, `${original.number}-R2`);
    assert.equal(r2.status, "DRAFT");
    const rev2 = await db.prisma.quotation.findUniqueOrThrow({ where: { id: r2.id } });
    assert.equal(rev2.revisionNo, 2);
    assert.equal(Number(rev2.subtotal), 9500, "a copy keeps the lines");
    rejected(await qAct(rev2.id, "revise"), 409, /still a draft — edit it/);
    assert.equal(api.flow.quotationRootNumber(rev2), original.number);
    assert.equal(api.flow.revisionLabel(rev2.revisionNo), "Rev 2");

    // The draft revision converts without the approval flag (legacy rule), and the deal is won.
    ok(await convert(rev2.id));
    assert.equal((await db.prisma.deal.findUniqueOrThrow({ where: { id: deal.id } })).stage, "WON");
    rejected(await qAct(rev2.id, "revise"), 409, /already converted/);
  });

  it("credit exposure: receivable from the ledger + open order value, excluding the order being checked", async () => {
    const buyer = await party("SG-C7", { creditLimit: 100000 });
    // Posted invoice 30,000 with 10,000 received → receivable 20,000.
    await db.prisma.salesInvoice.create({ data: { number: "INV-SG-1", date: new Date(`${day(-5)}T00:00:00Z`), partyId: buyer.id, status: "ISSUED", subtotal: 30000, total: 30000 } });
    await db.prisma.payment.create({ data: { number: "RCT-SG-1", date: new Date(`${day(-2)}T00:00:00Z`), partyId: buyer.id, direction: "RECEIPT", amount: 10000, mode: "BANK" } });
    // A confirmed order of 50,000, invoiced 20,000 so far (that invoice is in the receivable too).
    const so1 = await db.prisma.salesOrder.create({ data: { number: "SO-SG-1", date: new Date(`${day(-4)}T00:00:00Z`), partyId: buyer.id, status: "CONFIRMED", subtotal: 50000, total: 50000 } });
    await db.prisma.salesInvoice.create({ data: { number: "INV-SG-2", date: new Date(`${day(-1)}T00:00:00Z`), partyId: buyer.id, salesOrderId: so1.id, status: "ISSUED", subtotal: 20000, total: 20000 } });
    // A DRAFT invoice does not reduce the open value; DRAFT / COMPLETED orders do not count.
    await db.prisma.salesInvoice.create({ data: { number: "INV-SG-3", date: new Date(`${day()}T00:00:00Z`), partyId: buyer.id, salesOrderId: so1.id, status: "DRAFT", subtotal: 5000, total: 5000 } });
    await db.prisma.salesOrder.create({ data: { number: "SO-SG-2", date: new Date(`${day(-4)}T00:00:00Z`), partyId: buyer.id, status: "COMPLETED", subtotal: 99999, total: 99999 } });

    const b = await api.credit.creditExposureBreakdown(buyer.id, db.prisma);
    assert.equal(b.receivable, 40000, "30,000 + 20,000 invoiced − 10,000 received");
    assert.equal(b.openOrderValue, 30000, "50,000 ordered − 20,000 invoiced");
    assert.equal(b.exposure, 70000);
    assert.equal(await api.credit.creditExposure(buyer.id, db.prisma, { excludeSoId: so1.id }), 40000);

    const within = await api.credit.checkCredit(db.prisma, buyer.id, 30000);
    assert.deepEqual([within.over, within.available, within.projected], [false, 30000, 100000], "exactly at the limit is allowed");
    const over = await api.credit.checkCredit(db.prisma, buyer.id, 30000.01);
    assert.deepEqual([over.over, over.excess], [true, 0.01]);
    const unlimited = await party("SG-C8", { creditLimit: 0 });
    assert.equal((await api.credit.checkCredit(db.prisma, unlimited.id, 1e9)).unlimited, true, "a 0 limit is unlimited");
    const noLimit = await party("SG-C9");
    assert.equal((await api.credit.checkCredit(db.prisma, noLimit.id, 1e9)).over, false, "a null limit is unlimited");
  });

  it("credit gate on confirm: 409 CREDIT_LIMIT, override needs the grant and a reason, stored and audited", async () => {
    const buyer = await party("SG-C10", { creditLimit: 15000 });
    await db.prisma.salesInvoice.create({ data: { number: "INV-SG-10", date: new Date(`${day(-3)}T00:00:00Z`), partyId: buyer.id, status: "ISSUED", subtotal: 5000, total: 5000 } });
    const so = ok(await order(buyer.id)); // 11,800 → 5,000 + 11,800 > 15,000
    const blocked = rejected(await confirm(so.id), 409, /Credit limit exceeded for Customer SG-C10/);
    assert.equal(blocked.code, "CREDIT_LIMIT");
    assert.equal(blocked.limit, 15000);
    assert.equal(blocked.exposure, 5000);
    assert.equal(blocked.orderTotal, 11800);
    assert.equal(blocked.excess, 1800);
    assert.equal(blocked.canOverride, false, "plain STAFF has no CREDIT_OVERRIDE");
    assert.equal((await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "DRAFT");

    rejected(await confirm(so.id, { creditOverrideReason: "Long-standing customer" }), 403, /Credit override right/);
    assert.equal(rejected(await confirm(so.id, {}, users.head), 409).canOverride, true);
    rejected(await confirm(so.id, { creditOverrideReason: "ok" }, users.head), 422, /at least 3/);
    ok(await confirm(so.id, { creditOverrideReason: "Payment of 20k promised by Friday" }, users.head));
    const row = await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } });
    assert.equal(row.status, "CONFIRMED");
    assert.equal(row.creditOverrideReason, "Payment of 20k promised by Friday");
    assert.equal(row.creditOverrideById, users.head.id);
    assert.ok(row.creditOverrideAt);
    const log = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "SalesOrder", entityId: so.id, action: "CREDIT_OVERRIDE" } });
    assert.match(String(log.details), /"excess":1800/);
    assert.equal(log.userId, users.head.id);
    const managersTold = await db.prisma.notification.count({ where: { link: `/sales-orders/${so.id}`, userId: { in: [users.admin.id, users.manager.id] } } });
    assert.equal(managersTold, 2, "admins and managers hear about the override");
    rejected(await confirm(so.id), 409, /Cannot confirm a CONFIRMED/);

    // The now-confirmed order counts towards the next one: a second order is blocked even for ADMIN without a reason.
    const second = ok(await order(buyer.id, { lines: [{ itemId: item.id, qty: 1, rate: 100 }] }));
    const again = rejected(await confirm(second.id, {}, users.admin), 409);
    assert.equal(again.exposure, 16800);
    assert.equal(again.canOverride, true, "ADMIN holds every grant implicitly");
    ok(await confirm(second.id, { creditOverrideReason: "Director approved" }, users.admin));

    // Unlimited customers never hit the gate; a reason given anyway is ignored.
    const free = await party("SG-C11");
    const big = ok(await order(free.id, { lines: [{ itemId: item.id, qty: 1000, rate: 99999 }] }));
    ok(await confirm(big.id, { creditOverrideReason: "not needed" }));
    assert.equal((await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: big.id } })).creditOverrideReason, null);
  });

  it("credit gate on convert: refused before any change, override carried to the order", async () => {
    const buyer = await party("SG-C12", { creditLimit: 10000 });
    const q = ok(await quote(buyer.id)); // 11,800 > 10,000
    const blocked = rejected(await convert(q.id), 409, /Credit limit exceeded/);
    assert.equal(blocked.code, "CREDIT_LIMIT");
    assert.equal((await db.prisma.quotation.findUniqueOrThrow({ where: { id: q.id } })).status, "SENT", "the CONVERTED claim rolled back");
    assert.equal(await db.prisma.salesOrder.count({ where: { quotationId: q.id } }), 0);
    const so = ok(await convert(q.id, { creditOverrideReason: "Advance cheque in hand", deliveryDate: day(14) }, users.manager));
    const row = await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } });
    assert.equal(row.creditOverrideById, users.manager.id);
    assert.equal(row.deliveryDate?.toISOString().slice(0, 10), day(14));
    assert.equal(await db.prisma.auditLog.count({ where: { entity: "SalesOrder", entityId: so.id, action: "CREDIT_OVERRIDE" } }), 1);
    rejected(await convert(ok(await quote(buyer.id, { lines: [{ itemId: item.id, qty: 1, rate: 10 }] })).id, { deliveryDate: day(-1) }, users.manager), 422, /delivery date/);
  });

  it("invoice header defaults: salesperson and customer PO from the order, else the customer; body wins", async () => {
    const buyer = await party("SG-C13", { salespersonId: users.staff.id });
    const so = ok(await order(buyer.id, { customerPoNo: "PO-777", salespersonId: users.manager.id }));
    ok(await confirm(so.id));
    const line = [{ itemId: item.id, description: "Flange DN50", qty: 2, rate: 1000 }];
    const fromSo = ok(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salesOrderId: so.id, lines: line }, users.staff)));
    const inv1 = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: fromSo.id } });
    assert.deepEqual([inv1.salespersonId, inv1.customerPoNo], [users.manager.id, "PO-777"]);
    const direct = ok(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), lines: line }, users.staff)));
    const inv2 = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: direct.id } });
    assert.deepEqual([inv2.salespersonId, inv2.customerPoNo], [users.staff.id, null], "no order: the customer's salesperson");
    const explicit = ok(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salesOrderId: so.id, salespersonId: users.admin.id, customerPoNo: "PO-777/A", lines: line }, users.staff)));
    const inv3 = await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: explicit.id } });
    assert.deepEqual([inv3.salespersonId, inv3.customerPoNo], [users.admin.id, "PO-777/A"]);
    rejected(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salespersonId: 424242, lines: line }, users.staff)), 422, /Salesperson/);
  });

  it("close: reason required, COMPLETED with closedAt, open back orders cancelled, draft dispatch blocks", async () => {
    const buyer = await party("SG-C14");
    const draftSo = ok(await order(buyer.id));
    rejected(await call(api.flow.closeSalesOrder(draftSo.id, { reason: "Customer cancelled" }, users.staff)), 409, /still a draft/);
    ok(await confirm(draftSo.id));
    rejected(await call(api.flow.closeSalesOrder(draftSo.id, {}, users.staff)), 422, /reason/);
    const bo = await db.prisma.backOrder.create({ data: { salesOrderId: draftSo.id, itemId: item.id, description: "Flange DN50", qtyOrdered: 10, qtyShipped: 6, qtyShort: 4 } });
    const dc = await db.prisma.dispatchChallan.create({ data: { number: "DSP-SG-1", date: new Date(`${day()}T00:00:00Z`), partyId: buyer.id, salesOrderId: draftSo.id, status: "DRAFT" } });
    rejected(await call(api.flow.closeSalesOrder(draftSo.id, { reason: "Balance not required" }, users.staff)), 409, /DSP-SG-1 is still a draft/);
    await db.prisma.dispatchChallan.update({ where: { id: dc.id }, data: { status: "CANCELLED" } });
    const held = await db.prisma.stockReservation.create({ data: { itemId: item.id, qty: 4, refType: "SALES_ORDER", refId: draftSo.id } });
    const closed = ok(await call(api.flow.closeSalesOrder(draftSo.id, { reason: "Balance not required" }, users.staff)));
    assert.equal(closed.backOrdersCancelled, 1);
    assert.equal(closed.undeliveredQty, 10);
    assert.equal(closed.reservationsReleased, 1);
    const released = await db.prisma.stockReservation.findUniqueOrThrow({ where: { id: held.id } });
    assert.equal(released.status, "RELEASED", "the order's stock reservation is released");
    assert.match(String(released.releaseReason), /closed: Balance not required/);
    const row = await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: draftSo.id } });
    assert.equal(row.status, "COMPLETED");
    assert.ok(row.closedAt);
    assert.equal(row.closeReason, "Balance not required");
    const boRow = await db.prisma.backOrder.findUniqueOrThrow({ where: { id: bo.id } });
    assert.equal(boRow.status, "CANCELLED");
    assert.match(String(boRow.notes), /closed — Balance not required/);
    rejected(await call(api.flow.closeSalesOrder(draftSo.id, { reason: "again and again" }, users.staff)), 409, /already closed/);
    // A closed order is still invoiceable for what was shipped; it no longer counts as open exposure.
    assert.equal((await api.credit.creditExposureBreakdown(buyer.id, db.prisma)).openOrderValue, 0);
  });

  it("a closed order bills only what was dispatched; closing an invoice-first order warns about billed, unshipped goods", async () => {
    const buyer = await party("SG-C20");
    const so = ok(await order(buyer.id)); // 10 × SG-FLANGE
    ok(await confirm(so.id));
    await db.prisma.salesOrderLine.updateMany({ where: { salesOrderId: so.id }, data: { qtyDispatched: 6 } });
    const bill = (qty: number) =>
      call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salesOrderId: so.id, lines: [{ itemId: item.id, description: "Flange DN50", qty, rate: 1000 }] }, users.staff));
    ok(await bill(4)); // open order: anything up to the ordered 10 may be billed
    const closed = ok(await call(api.flow.closeSalesOrder(so.id, { reason: "Balance cancelled by the customer" }, users.staff)));
    assert.deepEqual(closed.billedNotDispatched, [], "4 billed of 6 dispatched: nothing billed beyond the shipment");
    assert.deepEqual(closed.warnings, []);
    // Closed: only dispatched − invoiced (6 − 4 = 2) can still be billed, not the undelivered 4.
    rejected(await bill(3), 422, /was closed on .*SG-FLANGE can only be billed for what was dispatched: dispatched 6, already invoiced 4, requested 3 — at most 2 more/);
    ok(await bill(2));
    rejected(await bill(1), 422, /nothing more/);
    assert.equal(await db.prisma.salesInvoice.count({ where: { salesOrderId: so.id } }), 2, "refused invoices are not created");
    // Items that are not on the order keep the existing refusal.
    rejected(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salesOrderId: so.id, lines: [{ itemId: item5.id, qty: 1, rate: 100 }] }, users.staff)), 422, /not on sales order/);

    // Invoice first (as in the e2e flow), then a part shipment, then the balance is cancelled.
    const first = ok(await order(buyer.id));
    ok(await confirm(first.id));
    ok(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salesOrderId: first.id, lines: [{ itemId: item.id, qty: 10, rate: 1000 }] }, users.staff)));
    await db.prisma.salesOrderLine.updateMany({ where: { salesOrderId: first.id }, data: { qtyDispatched: 6 } });
    const res = ok(await call(api.flow.closeSalesOrder(first.id, { reason: "Customer needs only six" }, users.staff)));
    assert.deepEqual(res.billedNotDispatched, [{ itemId: item.id, code: "SG-FLANGE", qty: 4 }]);
    assert.match(String(res.warnings[0]), /Invoiced but never dispatched: 4 × SG-FLANGE — issue a credit note/);
    const log = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "SalesOrder", entityId: first.id, action: "CLOSE" } });
    assert.match(String(log.details), /"billedNotDispatched":\[\{"itemId":\d+,"code":"SG-FLANGE","qty":4\}\]/);
    rejected(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salesOrderId: first.id, lines: [{ itemId: item.id, qty: 1, rate: 1000 }] }, users.staff)), 422, /exceeds sales order/);
  });

  it("carried salesperson, credit position of an open order, PO date only with its reference, legacy approvals, one convert audit", async () => {
    // A salesperson deactivated after the order was taken: the invoice form re-sends the order's id.
    const leaver = await db.prisma.user.create({ data: { email: "leaver@sales-gates.test", name: "Sales leaver", role: "STAFF", passwordHash: "x" } });
    const stranger = await db.prisma.user.create({ data: { email: "stranger@sales-gates.test", name: "Inactive stranger", role: "STAFF", passwordHash: "x", isActive: false } });
    const buyer = await party("SG-C21", { creditLimit: 100000 });
    const so = ok(await order(buyer.id, { salespersonId: leaver.id }));
    ok(await confirm(so.id));
    await db.prisma.user.update({ where: { id: leaver.id }, data: { isActive: false } });
    const line = [{ itemId: item.id, qty: 5, rate: 1000 }];
    const inv = ok(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salesOrderId: so.id, salespersonId: leaver.id, lines: line }, users.staff)));
    assert.equal((await db.prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } })).salespersonId, leaver.id, "the order's salesperson is carried as is");
    rejected(await call(api.createDoc("invoices", { partyId: buyer.id, date: day(), salesOrderId: so.id, salespersonId: stranger.id, lines: line }, users.staff)), 422, /active internal user/);

    // GET credit of a confirmed, part-billed order counts it at its un-invoiced value (no double count).
    await db.prisma.salesInvoice.update({ where: { id: inv.id }, data: { status: "ISSUED" } }); // 5,900 billed
    const position = ok(await call(api.flow.salesOrderCredit(so.id, users.staff)));
    assert.equal(position.basis, "OPEN_VALUE");
    assert.equal(position.invoiced, 5900);
    assert.deepEqual([position.receivable, position.orderTotal, position.projected], [5900, 5900, 11800], "receivable 5,900 + this order's open 5,900");
    await db.prisma.salesOrder.update({ where: { id: so.id }, data: { status: "COMPLETED" } });
    assert.deepEqual([ok(await call(api.flow.salesOrderCredit(so.id, users.staff))).basis, ok(await call(api.flow.salesOrderCredit(so.id, users.staff))).orderTotal], ["NONE", 0]);

    // The approval date belongs to the customer's reference: a different PO no. at conversion has no date.
    const q = ok(await quote(buyer.id, { date: day(-3), validTill: day(10) }));
    ok(await qAct(q.id, "approve", { approvedOn: day(-1), customerRef: "LOI-55" }));
    const so2 = ok(await convert(q.id, { customerPoNo: "PO-55/FINAL" }));
    const row = await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so2.id } });
    assert.deepEqual([row.customerPoNo, row.customerPoDate], ["PO-55/FINAL", null]);
    // One audit row per conversion: the composite row (shown on the order and on the quotation).
    assert.equal(await db.prisma.auditLog.count({ where: { entity: "Quotation", entityId: q.id, action: "CONVERT" } }), 0);
    const conv = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Quotation->SalesOrder", entityId: so2.id, action: "CONVERT" } });
    assert.match(String(conv.details), new RegExp(`"quotationId":${q.id},"from":"APPROVED","to":"CONVERTED"`));

    // A legacy APPROVED quotation (no recorded approval date) past validTill is still convertible.
    const legacy = await db.prisma.quotation.create({
      data: {
        number: "QTN-SG-LEGACY", date: new Date(`${day(-40)}T00:00:00Z`), validTill: new Date(`${day(-10)}T00:00:00Z`), partyId: buyer.id,
        status: "APPROVED", subtotal: 1000, cgst: 90, sgst: 90, total: 1180,
        lines: { create: [{ itemId: item.id, description: "Flange DN50", qty: 1, rate: 1000, gstRate: 18, amount: 1000 }] },
      },
    });
    assert.equal(api.flow.quotationDisplayStatus(legacy), "APPROVED");
    assert.equal(api.flow.quotationDisplayStatus({ ...legacy, status: "SENT" }), "EXPIRED", "an unanswered offer still expires");
    ok(await convert(legacy.id));

    // A revision starts unapproved: the customer's reference and approval stay on the old revision.
    const q3 = ok(await quote(buyer.id, { validTill: day(10) }));
    ok(await qAct(q3.id, "approve", { customerRef: "LOI-56" }));
    const r1 = ok(await qAct(q3.id, "revise", {}));
    const rev = await db.prisma.quotation.findUniqueOrThrow({ where: { id: r1.id } });
    assert.deepEqual([rev.status, rev.customerRef, rev.customerApprovedOn, rev.approvalRecordedById], ["SENT", null, null, null]);
  });

  it("autoCreateProjectOnSo: the project follows the confirmation; a failure is only a warning", async () => {
    await setFlags({ autoCreateProjectOnSo: true });
    try {
      const buyer = await party("SG-C15");
      const so = ok(await order(buyer.id));
      const res = ok(await confirm(so.id, {}, users.manager));
      assert.ok(res.project?.id, JSON.stringify(res));
      const project = await db.prisma.project.findUniqueOrThrow({ where: { id: res.project.id } });
      assert.equal(project.salesOrderId, so.id);
      assert.equal(project.partyId, buyer.id);
      assert.equal(project.status, "PLANNING");
      assert.equal(Number(project.contractValue), 10000, "contract value = order subtotal");

      // createProject refuses an inactive customer: the order stays confirmed, the response warns.
      const sleepy = await party("SG-C16");
      const so2 = ok(await order(sleepy.id));
      await db.prisma.party.update({ where: { id: sleepy.id }, data: { isActive: false } });
      const res2 = ok(await confirm(so2.id, {}, users.manager));
      assert.equal(res2.project, undefined);
      assert.match(String(res2.warnings?.[0]), /could not be created automatically \(.*inactive\)/);
      assert.equal((await db.prisma.salesOrder.findUniqueOrThrow({ where: { id: so2.id } })).status, "CONFIRMED");
      assert.equal(await db.prisma.auditLog.count({ where: { entity: "SalesOrder", entityId: so2.id, action: "AUTO_PROJECT_FAILED" } }), 1);

      // Converting a quotation also creates the project.
      const q = ok(await quote(buyer.id));
      const conv = ok(await convert(q.id, {}, users.manager));
      assert.ok(conv.project?.code?.startsWith("PRJ-"), JSON.stringify(conv));
    } finally {
      await setFlags({ autoCreateProjectOnSo: false });
    }
    const buyer = await party("SG-C17");
    const so = ok(await order(buyer.id));
    const res = ok(await confirm(so.id, {}, users.manager));
    assert.equal(res.project, undefined, "flag off: no project");
    assert.equal(await db.prisma.project.count({ where: { salesOrderId: so.id } }), 0);
  });

  it("routes: ext permissions, role denials and the credit endpoints", async () => {
    const perm = (method: "GET" | "POST" | "PUT" | "DELETE", path: string) => api.ext.permission?.(method, path.split("/"));
    assert.deepEqual(perm("PUT", "quotations/5"), { kind: "module", module: "quotations", action: "write" });
    for (const a of ["send", "approve", "reject", "revise"]) {
      assert.deepEqual(perm("POST", `quotations/5/${a}`), { kind: "module", module: "quotations", action: "write" });
    }
    assert.deepEqual(perm("POST", "sales-orders/5/close"), { kind: "module", module: "sales-orders", action: "write" });
    assert.deepEqual(perm("GET", "sales-orders/5/credit"), { kind: "module", module: "sales-orders", action: "read" });
    assert.deepEqual(perm("GET", "quotations/5/credit"), { kind: "module", module: "quotations", action: "read" });
    for (const p of ["quotations/5/convert", "quotations/abc/send", "quotations/5/send/x", "sales-orders/5/confirm", "sales-orders/5/process", "quotations", "invoices/5/close"]) {
      assert.equal(perm("POST", p), undefined, p);
    }
    assert.equal(perm("DELETE", "quotations/5"), undefined);

    const route = (method: "GET" | "POST" | "PUT", path: string, user: SessionUser) => api.authorizeRoute(method, path.split("/"), user);
    assert.equal(route("POST", "quotations/5/revise", users.pe), null, "PE writes quotations");
    assert.equal(route("POST", "quotations/5/revise", users.dh)?.status, 403);
    assert.equal(route("POST", "sales-orders/5/close", users.staff), null);
    assert.equal(route("POST", "sales-orders/5/close", users.pe)?.status, 403, "PE only reads sales orders");
    assert.equal(route("PUT", "quotations/5", users.dh)?.status, 403);
    assert.equal(route("POST", "quotations/5/convert", users.pe)?.status, 403, "convert stays sales-orders write");

    const buyer = await party("SG-C18", { creditLimit: 50000 });
    const so = ok(await order(buyer.id));
    const credit = ok(await call(api.flow.salesOrderCredit(so.id, users.pe)));
    assert.deepEqual([credit.limit, credit.orderTotal, credit.over, credit.available], [50000, 11800, false, 50000]);
    rejected(await call(api.flow.salesOrderCredit(so.id, users.dh)), 403);
    const q = ok(await quote(buyer.id));
    assert.equal(ok(await call(api.flow.quotationCredit(q.id, users.staff))).projected, 11800);
    const viaExt = await call(api.ext.get!(new Request("http://x/api") as never, ["sales-orders", String(so.id), "credit"], users.staff));
    assert.equal(ok(viaExt).salesOrderId, so.id);
    assert.equal(await api.ext.post!(new Request("http://x/api") as never, ["quotations", "1", "convert"], {}, users.staff), null);
  });
});
