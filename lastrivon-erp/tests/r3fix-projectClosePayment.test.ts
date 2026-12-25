import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 fix · projectClosePayment (logic spec L-10: Dispatch -> Invoice -> Payment -> Project
 * closing). A strict project (approved, or Company.requireProjectApproval on) closes only once the
 * open invoices of its work are paid: those raised on its sales order or one of its live jobcards,
 * or billing one of their challans. DRAFT and CANCELLED invoices never count, "complete" never
 * waits for the payment, and a project that is not strict shows the row as advisory.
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
  if (pattern) assert.match(result.body.error, pattern);
}
/** Escapes a literal for new RegExp (invoice numbers, amounts, parentheses). */
const lit = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Role = SessionUser["role"];
type Key = "admin" | "mgr" | "pe1" | "staff";

describe("project close waits for the customer's payment (L-10)", () => {
  let db: TestDb;
  let pm: typeof import("../src/server/api/pm");
  let ext: typeof import("../src/server/api/ext/pm");
  let closure: typeof import("../src/lib/projectClosure");
  let lib: typeof import("../src/lib/pm");
  let today = "";
  let companyId = 0;
  const u = {} as Record<Key, SessionUser>;
  let customer = 0;
  let itemId = 0;
  let seq = 0;
  const next = () => ++seq;
  const req = (path = "x") => ({ nextUrl: new URL(`http://localhost/api/${path}`) }) as never;

  const flags = (data: Record<string, unknown>) => db.prisma.company.update({ where: { id: companyId }, data });
  /** A confirmed order of 10 × the test item at ₹100 (₹1,180.00 with GST). */
  const salesOrder = () => db.prisma.salesOrder.create({
    data: {
      number: `SO-PCP-${next()}`, date: new Date(), partyId: customer, status: "CONFIRMED", subtotal: 1000, total: 1180,
      lines: { create: [{ itemId, description: "Pump skid", qty: 10, rate: 100 }] },
    },
    include: { lines: true },
  });
  const create = async (body: Record<string, unknown>, user: SessionUser = u.pe1) => ok(await call(pm.createProject({
    partyId: customer, managerId: u.pe1.id, startDate: today, endDate: lib.addDaysIso(today, 30), ...body,
  }, user))) as { id: number; code: string };
  const act = (id: number, action: string, body: Record<string, unknown> = {}, user: SessionUser = u.pe1) => call(pm.projectAction(id, action, body, user));
  /** Created and submitted by PE1 (its manager), approved by the Manager. */
  const approved = async (body: Record<string, unknown>) => {
    const p = await create(body);
    ok(await act(p.id, "submit"));
    ok(await act(p.id, "approve", {}, u.mgr));
    return p;
  };
  const jobcard = (data: Record<string, unknown>) => db.prisma.jobcard.create({
    data: { number: `JC-PCP-${next()}`, date: new Date(), itemDescription: "Pump skid frames", qtyOrdered: 10, status: "COMPLETED", ...data },
  });
  /** An ISSUED, unpaid invoice of 10 × ₹100 + 18% GST = ₹1,180.00 unless overridden. */
  const invoice = (data: Record<string, unknown>) => db.prisma.salesInvoice.create({
    data: {
      number: `INV-PCP-${next()}`, date: new Date(), partyId: customer, status: "ISSUED", subtotal: 1000, cgst: 90, sgst: 90, total: 1180,
      lines: { create: [{ itemId, description: "Pump skid", qty: 10, rate: 100, gstRate: 18, amount: 1000 }] }, ...data,
    },
  });
  const settle = (id: number, data: Record<string, unknown>) => db.prisma.salesInvoice.update({ where: { id }, data });
  const closureOf = async (id: number) => ok(await call(ext.pmExt.get!(req(), ["pm-projects", String(id), "closure"], u.staff)));
  const paymentOf = (c: Json) => c.checks.find((x: Json) => x.key === "payment");
  const row = (id: number) => db.prisma.project.findUniqueOrThrow({ where: { id } });
  /**
   * A running project on a fresh order whose work is done: a completed work order, the order
   * dispatched in full and invoiced (ISSUED, unpaid). Approved (strict) unless `approve` is false.
   */
  const orderProject = async (name: string, approve = true) => {
    const order = await salesOrder();
    const body = { name, partyId: undefined, salesOrderId: order.id };
    const p = approve ? await approved(body) : await create(body);
    ok(await act(p.id, "start"));
    await jobcard({ projectId: p.id });
    await db.prisma.salesOrderLine.update({ where: { id: order.lines[0].id }, data: { qtyDispatched: 10 } });
    await db.prisma.dispatchChallan.create({
      data: {
        number: `DSP-PCP-${next()}`, date: new Date(), partyId: customer, salesOrderId: order.id, status: "DISPATCHED",
        lines: { create: [{ itemId, qty: 10, salesOrderLineId: order.lines[0].id }] },
      },
    });
    const inv = await invoice({ salesOrderId: order.id });
    return { p, order, inv };
  };

  before(async () => {
    db = await setupPrismaTestDb();
    pm = await import("../src/server/api/pm");
    ext = await import("../src/server/api/ext/pm");
    closure = await import("../src/lib/projectClosure");
    lib = await import("../src/lib/pm");
    today = (await import("../src/lib/format")).todayISO();
    const roles: [Key, Role][] = [["admin", "ADMIN"], ["mgr", "MANAGER"], ["pe1", "PROJECT_ENGINEER"], ["staff", "STAFF"]];
    for (const [key, role] of roles) {
      const r = await db.prisma.user.create({ data: { email: `${key}@pcp.test`, name: `PCP ${key}`, passwordHash: "unused", role } });
      u[key] = { id: r.id, email: r.email, name: r.name, role };
    }
    companyId = (await db.prisma.company.create({ data: { name: "Closure Payment Test Works", gstin: "27AAAAA0000A1Z5" } })).id;
    customer = (await db.prisma.party.create({ data: { code: "C-PCP1", name: "Test Pumps", type: "CUSTOMER" } })).id;
    itemId = (await db.prisma.item.create({ data: { code: "FG-PCP1", name: "Pump skid" } as never })).id;
  });

  after(async () => {
    await db?.cleanup();
  });

  it("the payment check follows billing on the checklist", async () => {
    assert.deepEqual(closure.CLOSURE_CHECK_KEYS.slice(-2), ["billing", "payment"]);
    const p = await create({ name: "Empty project" });
    const c = await closure.closureEligibility(p.id, db.prisma);
    assert.deepEqual(c.checks.map((x) => x.key), [...closure.CLOSURE_CHECK_KEYS]);
    const pay = c.checks.find((x) => x.key === "payment");
    assert.deepEqual([pay?.label, pay?.ok, pay?.enforced, pay?.message, pay?.refs], ["Invoices paid", true, false, "No invoice to collect", []]);
  });

  it("a strict sales-order project completes with its invoice unpaid, and closes only once the invoice is paid", async () => {
    const { p, order, inv } = await orderProject("Pump skid order");
    // Running: the row shows the open invoice but never holds up "complete".
    let c = await closureOf(p.id);
    assert.equal(c.strict, true);
    assert.deepEqual([paymentOf(c).ok, paymentOf(c).enforced], [false, false]);
    assert.equal(c.eligible, true);
    assert.equal(ok(await act(p.id, "complete")).status, "COMPLETED");

    // Completed: close is refused with the amount due; the checklist links the invoice.
    const due = `1 invoice still has ₹1,180.00 outstanding (${inv.number} ₹1,180.00) — record the customer's payment before closing the project`;
    const refused = await act(p.id, "close", { reason: "Handed over" });
    rejected(refused, 409, /outstanding/);
    assert.equal(refused.body.error, due);
    c = await closureOf(p.id);
    assert.deepEqual([paymentOf(c).ok, paymentOf(c).enforced, paymentOf(c).message], [false, true, due]);
    assert.deepEqual(paymentOf(c).refs, [{ label: inv.number, href: `/invoices/${inv.id}` }]);
    assert.deepEqual(c.checks.filter((x: Json) => !x.ok).map((x: Json) => x.key), ["payment"]);
    assert.deepEqual([c.eligible, c.blockers], [false, [due]]);
    const held = await row(p.id);
    assert.deepEqual([held.status, held.closedAt, held.closedById], ["COMPLETED", null, null]);
    assert.equal(await db.prisma.auditLog.count({ where: { entity: "Project", entityId: p.id, action: "CLOSE" } }), 0, "a refused close writes nothing");

    // A part payment still holds it, and so does an overdue invoice.
    await settle(inv.id, { status: "PARTIALLY_PAID", amountPaid: 1000 });
    rejected(await act(p.id, "close"), 409, new RegExp(lit(`1 invoice still has ₹180.00 outstanding (${inv.number} ₹180.00)`)));
    await settle(inv.id, { status: "OVERDUE" });
    rejected(await act(p.id, "close"), 409, /₹180\.00 outstanding/);

    // DRAFT and CANCELLED invoices on the order are not receivables.
    const draft = await invoice({ salesOrderId: order.id, status: "DRAFT" });
    const cancelled = await invoice({ salesOrderId: order.id, status: "CANCELLED" });
    const labels = paymentOf(await closureOf(p.id)).refs.map((x: Json) => x.label);
    assert.deepEqual(labels, [inv.number]);
    assert.ok(!labels.includes(draft.number) && !labels.includes(cancelled.number));

    // Receipts plus a credit note covering the total settle it, even before the status is recalculated.
    await settle(inv.id, { status: "PARTIALLY_PAID", amountPaid: 1000, amountCredited: 180 });
    c = await closureOf(p.id);
    assert.deepEqual([paymentOf(c).ok, paymentOf(c).message, c.eligible], [true, "Every invoice is paid", true]);
    ok(await act(p.id, "close", { reason: "Handed over, all paid" }));
    const closed = await row(p.id);
    assert.ok(closed.closedAt);
    assert.deepEqual([closed.closedById, closed.closeReason], [u.pe1.id, "Handed over, all paid"]);
  });

  it("an invoice raised on a project jobcard (no sales order) holds the close too", async () => {
    const p = await approved({ name: "Jobcard-only project" });
    ok(await act(p.id, "start"));
    const jc = await jobcard({ projectId: p.id });
    assert.equal(ok(await act(p.id, "complete")).status, "COMPLETED");
    const none = paymentOf(await closureOf(p.id));
    assert.deepEqual([none.ok, none.enforced, none.message], [true, true, "No invoice to collect"]);

    const inv = await invoice({ jobcardId: jc.id, subtotal: 500, cgst: 45, sgst: 45, total: 590 });
    // Another job's invoice is not this project's.
    await invoice({ jobcardId: (await jobcard({})).id });
    rejected(await act(p.id, "close"), 409, new RegExp(lit(`1 invoice still has ₹590.00 outstanding (${inv.number} ₹590.00)`)));
    const pay = paymentOf(await closureOf(p.id));
    assert.deepEqual([pay.ok, pay.enforced, pay.refs], [false, true, [{ label: inv.number, href: `/invoices/${inv.id}` }]]);

    await settle(inv.id, { status: "PAID", amountPaid: 590 });
    assert.equal(paymentOf(await closureOf(p.id)).message, "Every invoice is paid");
    ok(await act(p.id, "close"));
    assert.ok((await row(p.id)).closedAt);
  });

  it("invoices that bill the project's challans count: shipped against an invoice, invoiced from a dispatch, a billed delivery challan", async () => {
    const p = await approved({ name: "Loose dispatch project" });
    ok(await act(p.id, "start"));
    const jc = await jobcard({ projectId: p.id });
    // Invoice first, then the goods shipped against it: only the dispatch carries the link.
    const first = await invoice({});
    await db.prisma.dispatchChallan.create({
      data: { number: `DSP-PCP-${next()}`, date: new Date(), partyId: customer, jobcardId: jc.id, invoiceId: first.id, status: "DISPATCHED", lines: { create: [{ itemId, qty: 10 }] } },
    });
    // A dispatch billed from the challan: only the invoice carries the link.
    const dc = await db.prisma.dispatchChallan.create({
      data: { number: `DSP-PCP-${next()}`, date: new Date(), partyId: customer, jobcardId: jc.id, status: "DELIVERED", lines: { create: [{ itemId, qty: 4, invoicedQty: 4 }] } },
    });
    const fromDispatch = await invoice({ dispatchId: dc.id, subtotal: 400, cgst: 36, sgst: 36, total: 472 });
    // A delivery challan of the job, billed: only the challan carries the link.
    const billed = await invoice({ subtotal: 200, cgst: 18, sgst: 18, total: 236 });
    await db.prisma.deliveryChallan.create({ data: { number: `DLC-PCP-${next()}`, date: new Date(), partyId: customer, jobcardId: jc.id, status: "INVOICED", invoiceId: billed.id } });
    // An invoice with no link to the project's work.
    const unrelated = await invoice({});

    assert.equal(ok(await act(p.id, "complete")).status, "COMPLETED");
    rejected(await act(p.id, "close"), 409, new RegExp(lit(
      `3 invoices still have ₹1,888.00 outstanding (${first.number} ₹1,180.00, ${fromDispatch.number} ₹472.00, ${billed.number} ₹236.00) — record the customer's payment`,
    )));
    const ours = [first.number, fromDispatch.number, billed.number];
    assert.deepEqual(paymentOf(await closureOf(p.id)).refs.map((x: Json) => x.label), ours);
    // The project's linked documents list the same invoices.
    const docs = await pm.projectDocuments(p.id, u.admin);
    const listed = docs.find((s) => s.key === "invoices")?.rows.map((r) => r.number) ?? [];
    assert.deepEqual([...listed].sort(), [...ours].sort());
    assert.ok(!listed.includes(unrelated.number));

    for (const inv of [first, fromDispatch, billed]) await settle(inv.id, { status: "PAID", amountPaid: inv.total });
    ok(await act(p.id, "close", { reason: "Every challan billed and paid" }));
    assert.ok((await row(p.id)).closedAt);
  });

  it("a project that is not strict shows the payment check as advisory and closes unpaid; requireProjectApproval makes it bind", async () => {
    const { p, inv } = await orderProject("Unapproved order project", false);
    assert.equal(ok(await act(p.id, "complete")).status, "COMPLETED");
    const c = await closure.closureEligibility(p.id, db.prisma);
    assert.equal(c.strict, false);
    const pay = c.checks.find((x) => x.key === "payment");
    assert.deepEqual([pay?.ok, pay?.enforced], [false, false]);
    assert.equal(pay?.message, `1 invoice still has ₹1,180.00 outstanding (${inv.number} ₹1,180.00) — record the customer's payment before closing the project`);
    assert.equal(c.eligible, true);
    ok(await act(p.id, "close", { reason: "Customer pays on account" }));
    assert.ok((await row(p.id)).closedAt);

    // Under the Company flag every project is strict: the same state then holds the close.
    const q = await orderProject("Unapproved, flag on before closing", false);
    ok(await act(q.p.id, "complete"));
    await flags({ requireProjectApproval: true });
    try {
      const strict = await closure.closureEligibility(q.p.id, db.prisma);
      assert.deepEqual([strict.strict, paymentOf(strict).enforced, strict.eligible], [true, true, false]);
      rejected(await act(q.p.id, "close"), 409, new RegExp(lit(`(${q.inv.number} ₹1,180.00)`)));
      assert.equal((await row(q.p.id)).closedAt, null);
    } finally {
      await flags({ requireProjectApproval: false });
    }
  });
});
