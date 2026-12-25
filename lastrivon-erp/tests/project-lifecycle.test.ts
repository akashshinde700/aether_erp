import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 · C1 projectLifecycle: creation rules, the approval lifecycle (APPROVE_PROJECT grant,
 * no self-approval), the baseline lock, start through startProjectTx (pm and the first work-order
 * operation), closure reasons, the cancel guard and cascade, reopen refused once closed.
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

type Role = SessionUser["role"];
type Key = "admin" | "mgr" | "pe1" | "pe2" | "staff" | "dh" | "op";

describe("project lifecycle: creation rules, approval, baseline, start, closure, cancel", () => {
  let db: TestDb;
  let pm: typeof import("../src/server/api/pm");
  let ext: typeof import("../src/server/api/ext/pm");
  let rbac: typeof import("../src/server/api/rbac");
  let closure: typeof import("../src/lib/projectClosure");
  let gate: typeof import("../src/lib/projectGate");
  let actions: typeof import("../src/server/api/actions");
  let lib: typeof import("../src/lib/pm");
  let today = "";
  let companyId = 0;
  const u = {} as Record<Key, SessionUser>;
  let customer = 0;
  let other = 0;
  let both = 0;
  let sleepy = 0;
  let supplier = 0;
  let itemId = 0;
  let warehouseId = 0;
  let seq = 0;
  const next = () => ++seq;
  const req = (path = "x") => ({ nextUrl: new URL(`http://localhost/api/${path}`) }) as never;

  const flags = (data: Record<string, unknown>) => db.prisma.company.update({ where: { id: companyId }, data });
  /** A sales order of 10 × the test item at ₹100 (subtotal 1000 unless overridden). */
  const salesOrder = (partyId: number, status = "CONFIRMED", extra: Record<string, unknown> = {}) => db.prisma.salesOrder.create({
    data: {
      number: `SO-PL-${next()}`, date: new Date(), partyId, status: status as never, subtotal: 1000, total: 1180,
      lines: { create: [{ itemId, description: "Flange DN80", qty: 10, rate: 100 }] }, ...extra,
    },
    include: { lines: true },
  });
  const create = async (body: Record<string, unknown>, user: SessionUser = u.pe1) => ok(await call(pm.createProject({
    partyId: customer, managerId: u.pe1.id, startDate: today, endDate: lib.addDaysIso(today, 30), ...body,
  }, user))) as { id: number; code: string };
  const act = (id: number, action: string, body: Record<string, unknown> = {}, user: SessionUser = u.pe1) => call(pm.projectAction(id, action, body, user));
  const row = (id: number) => db.prisma.project.findUniqueOrThrow({ where: { id } });
  /** Created by PE1 (its manager), submitted by PE1, approved by the Manager. */
  const approved = async (body: Record<string, unknown>) => {
    const p = await create(body);
    ok(await act(p.id, "submit"));
    ok(await act(p.id, "approve", {}, u.mgr));
    return p;
  };
  const jobcard = (data: Record<string, unknown>, ops: { processName: string; status?: string }[] = []) => db.prisma.jobcard.create({
    data: {
      number: `JC-PL-${next()}`, date: new Date(), itemDescription: "Guard frames", qtyOrdered: 4, status: "DRAFT", ...data,
      ...(ops.length ? { operations: { create: ops.map((o, i) => ({ sequence: i + 1, processName: o.processName, status: (o.status ?? "NOT_STARTED") as never })) } } : {}),
    },
    include: { operations: { orderBy: { sequence: "asc" } } },
  });

  before(async () => {
    db = await setupPrismaTestDb();
    pm = await import("../src/server/api/pm");
    ext = await import("../src/server/api/ext/pm");
    rbac = await import("../src/server/api/rbac");
    closure = await import("../src/lib/projectClosure");
    gate = await import("../src/lib/projectGate");
    actions = await import("../src/server/api/actions");
    lib = await import("../src/lib/pm");
    today = (await import("../src/lib/format")).todayISO();
    const roles: [Key, Role][] = [
      ["admin", "ADMIN"], ["mgr", "MANAGER"], ["pe1", "PROJECT_ENGINEER"], ["pe2", "PROJECT_ENGINEER"],
      ["staff", "STAFF"], ["dh", "DEPARTMENT_HEAD"], ["op", "OPERATOR"],
    ];
    for (const [key, role] of roles) {
      const r = await db.prisma.user.create({ data: { email: `${key}@pl.test`, name: `PL ${key}`, passwordHash: "unused", role } });
      u[key] = { id: r.id, email: r.email, name: r.name, role };
    }
    companyId = (await db.prisma.company.create({ data: { name: "Lifecycle Test Works", gstin: "27AAAAA0000A1Z5" } })).id;
    customer = (await db.prisma.party.create({ data: { code: "C-PL1", name: "Test Gearboxes", type: "CUSTOMER" } })).id;
    other = (await db.prisma.party.create({ data: { code: "C-PL2", name: "Other Pumps", type: "CUSTOMER" } })).id;
    both = (await db.prisma.party.create({ data: { code: "B-PL1", name: "Two-way Traders", type: "BOTH" } })).id;
    sleepy = (await db.prisma.party.create({ data: { code: "C-PL3", name: "Dormant Castings", type: "CUSTOMER", isActive: false } })).id;
    supplier = (await db.prisma.party.create({ data: { code: "S-PL1", name: "Bar Stockists", type: "SUPPLIER" } })).id;
    itemId = (await db.prisma.item.create({ data: { code: "FG-FL80", name: "Flange DN80" } as never })).id;
    warehouseId = (await db.prisma.warehouse.create({ data: { code: "WH-PL", name: "Main store" } })).id;
  });

  after(async () => {
    await db?.cleanup();
  });

  it("declares the round-3 routes: decisions on pm read (grant in the handler), submit / close / from-sales-order on pm write", () => {
    const perm = (method: "GET" | "POST", path: string) => ext.pmExt.permission!(method, path.split("/"));
    const READ = { kind: "module", module: "pm", action: "read" };
    const WRITE = { kind: "module", module: "pm", action: "write" };
    assert.deepEqual(perm("POST", "pm-projects/5/approve"), READ);
    assert.deepEqual(perm("POST", "pm-projects/5/reject"), READ);
    assert.deepEqual(perm("POST", "pm-projects/5/submit"), WRITE);
    assert.deepEqual(perm("POST", "pm-projects/5/close"), WRITE);
    assert.deepEqual(perm("POST", "pm-projects/5/start"), WRITE);
    assert.deepEqual(perm("POST", "pm-projects/from-sales-order/12"), WRITE);
    assert.deepEqual(perm("GET", "pm-projects/5/closure"), READ);
    assert.deepEqual(perm("GET", "pm-projects/5/documents"), READ);
    for (const [m, p] of [["GET", "pm-projects/from-sales-order/12"], ["POST", "pm-projects/from-sales-order/abc"], ["POST", "pm-projects/5/explode"], ["POST", "pm-projects/5/closure"]] as const) {
      assert.equal(perm(m, p), undefined, `${m} ${p}`);
    }
    const status = (method: "GET" | "POST", path: string, user: SessionUser) => rbac.authorizeRoute(method, path.split("/"), user)?.status ?? 200;
    assert.equal(status("POST", "pm-projects/5/approve", u.staff), 200, "staff reach the handler, which checks the grant");
    assert.equal(status("POST", "pm-projects/5/approve", u.op), 403);
    assert.equal(status("POST", "pm-projects/5/submit", u.staff), 403);
    assert.equal(status("POST", "pm-projects/from-sales-order/5", u.staff), 403);
    assert.equal(status("GET", "pm-projects/5/documents", u.dh), 200);
  });

  it("creation rules: active customer, dates, one project per sales order, live orders under approval, immutable code", async () => {
    rejected(await call(pm.createProject({ name: "Dormant customer job", partyId: sleepy }, u.admin)), 422, /inactive/);
    rejected(await call(pm.createProject({ name: "Supplier job", partyId: supplier }, u.admin)), 422, /supplier/);
    ok(await call(pm.createProject({ name: "Two-way party job", partyId: both }, u.admin)));
    rejected(await call(pm.createProject({ name: "Bad dates", startDate: "2027-01-10", endDate: "2027-01-01" }, u.admin)), 422, /end date/);

    const so1 = await salesOrder(customer);
    const a = await create({ name: "First on the order", partyId: undefined, salesOrderId: so1.id });
    rejected(await call(pm.createProject({ name: "Wrong customer", partyId: other, salesOrderId: so1.id }, u.pe1)), 422, /belongs to/);
    rejected(await call(pm.createProject({ name: "Second on the order", salesOrderId: so1.id }, u.pe1)), 409, new RegExp(`already has project ${a.code}`));
    const b = await create({ name: "Elsewhere" });
    rejected(await call(pm.updateProject(b.id, { salesOrderId: so1.id }, u.pe1)), 409, /already has project/);
    ok(await act(a.id, "cancel", { reason: "Order moved to another project" }));
    ok(await call(pm.updateProject(b.id, { salesOrderId: so1.id }, u.pe1)));
    assert.equal((await row(b.id)).salesOrderId, so1.id, "a cancelled project frees its order");

    // While approval is optional only a cancelled order is refused (round-2 behaviour) …
    const draft = await salesOrder(customer, "DRAFT");
    const onDraft = await create({ name: "On a draft order", salesOrderId: draft.id });
    // … once project approval is required, only a confirmed, processing or dispatched order.
    await flags({ requireProjectApproval: true });
    try {
      rejected(await call(pm.createProject({ name: "Draft order job", salesOrderId: (await salesOrder(customer, "DRAFT")).id }, u.pe1)), 422, /still a draft — a project can only be raised on a confirmed, processing or dispatched order/);
      rejected(await call(pm.createProject({ name: "Completed order job", salesOrderId: (await salesOrder(customer, "COMPLETED")).id }, u.pe1)), 422, /is completed/);
      ok(await call(pm.createProject({ name: "Processing order job", salesOrderId: (await salesOrder(customer, "PROCESSING")).id }, u.pe1)));
      rejected(await call(pm.createProject({ name: "Straight to active", status: "ACTIVE" }, u.pe1)), 422, /need approval before they start/);
    } finally {
      await flags({ requireProjectApproval: false });
    }
    const active = ok(await call(pm.createProject({ name: "Straight to active", status: "ACTIVE" }, u.pe1)));
    const activeRow = await row(active.id);
    assert.equal(activeRow.status, "ACTIVE", "flag off: a project may still start on create");
    assert.ok(activeRow.startedAt);

    // The code never changes; an edit is audited with its diff.
    rejected(await call(pm.updateProject(onDraft.id, { code: "PRJ-HACK-1" }, u.pe1)), 422, /can't be changed/);
    ok(await call(pm.updateProject(onDraft.id, { code: onDraft.code, name: "On a draft order (renamed)", budgetMachine: 250 }, u.pe1)));
    const after = await row(onDraft.id);
    assert.equal(after.code, onDraft.code);
    assert.equal(Number(after.budgetMachine), 250);
    const upd = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Project", entityId: onDraft.id, action: "UPDATE" }, orderBy: { id: "desc" } });
    const changes = JSON.parse(upd.details ?? "{}").changes;
    assert.deepEqual(changes.name, { from: "On a draft order", to: "On a draft order (renamed)" });
    assert.deepEqual(changes.budgetMachine, { from: 0, to: 250 });
    assert.equal(changes.startDate, undefined, "unchanged fields are not in the diff");
  });

  it("POST /pm-projects/from-sales-order/:soId prefills from the order through createProject", async () => {
    const delivery = lib.addDaysIso(today, 20);
    const order = await salesOrder(customer, "CONFIRMED", { deliveryDate: new Date(`${delivery}T00:00:00.000Z`), subtotal: 54321 });
    const res = await call(ext.pmExt.post!(req(), ["pm-projects", "from-sales-order", String(order.id)], {}, u.pe1));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const p = await row(res.body.id);
    assert.deepEqual(
      [p.salesOrderId, p.partyId, Number(p.contractValue), lib.isoOf(p.startDate), lib.isoOf(p.endDate), p.name, p.managerId, p.status],
      [order.id, customer, 54321, today, delivery, `${order.number} — Test Gearboxes`, u.pe1.id, "PLANNING"],
    );
    rejected(await call(pm.projectFromSalesOrder(order.id, {}, u.pe1)), 409, /already has project/);
    rejected(await call(pm.projectFromSalesOrder((await salesOrder(customer, "DRAFT")).id, {}, u.pe1)), 422, /still a draft/);
    rejected(await call(pm.projectFromSalesOrder((await salesOrder(customer, "CANCELLED")).id, {}, u.pe1)), 422, /cancelled/);
    rejected(await call(pm.projectFromSalesOrder(987654, {}, u.pe1)), 404);
    // A promise already past: the project runs on the delivery day; the body overrides the rest.
    const late = await salesOrder(customer, "DISPATCHED", { deliveryDate: new Date(`${lib.addDaysIso(today, -5)}T00:00:00.000Z`) });
    const lp = ok(await call(pm.projectFromSalesOrder(late.id, { name: "Late order project", budgetMaterial: 500 }, u.pe1)));
    const lrow = await row(lp.id);
    assert.deepEqual([lrow.name, lib.isoOf(lrow.startDate), lib.isoOf(lrow.endDate), Number(lrow.budgetMaterial), Number(lrow.contractValue)],
      ["Late order project", lib.addDaysIso(today, -5), lib.addDaysIso(today, -5), 500, 1000]);
  });

  it("approval: submit, the APPROVE_PROJECT grant (DB-fresh), no self-approval, reject with a reason, approve locks the baseline", async () => {
    const p = await create({
      name: "Conveyor guards", endDate: lib.addDaysIso(today, 40), contractValue: 5000,
      budgetMaterial: 1000, budgetLabour: 500, budgetOther: 100, budgetMachine: 300, budgetOverhead: 50,
    });
    const stage = async () => gate.projectStage(await row(p.id));
    assert.equal(await stage(), "DRAFT");
    rejected(await act(p.id, "approve", {}, u.mgr), 409, /Submit the project for approval first/);
    rejected(await act(p.id, "submit", {}, u.pe2), 403, /project manager/);
    const undated = await create({ name: "Undated job", startDate: null, endDate: null });
    rejected(await act(undated.id, "submit"), 422, /start and end dates/);
    const unmanaged = ok(await call(pm.createProject({ name: "Unmanaged job", managerId: null, startDate: today, endDate: today }, u.admin)));
    rejected(await act(unmanaged.id, "submit", {}, u.admin), 422, /project manager/);

    assert.equal(ok(await act(p.id, "submit")).stage, "PENDING_APPROVAL");
    rejected(await act(p.id, "submit"), 409, /already waiting for approval/);
    assert.ok(await db.prisma.notification.findFirst({ where: { userId: u.mgr.id, title: { contains: "waiting for your approval" } } }), "approvers are told");
    assert.equal(await db.prisma.notification.count({ where: { userId: u.pe1.id, title: { contains: "waiting for your approval" } } }), 0, "not the submitter");

    // The right: PE / staff without the grant are refused; the submitter may not approve; a granted user decides.
    rejected(await act(p.id, "approve", {}, u.pe2), 403, /Project approval right/);
    rejected(await act(p.id, "approve", {}, u.staff), 403, /Project approval right/);
    await db.prisma.userGrant.create({ data: { userId: u.pe1.id, grant: "APPROVE_PROJECT" } });
    rejected(await act(p.id, "approve", {}, u.pe1), 403, /another approver/);
    const grant = await db.prisma.userGrant.create({ data: { userId: u.staff.id, grant: "APPROVE_PROJECT" } });
    const pending = await pm.getProjectDetail(p.id, u.staff);
    assert.equal(pending?.project.stage, "PENDING_APPROVAL");
    assert.deepEqual(pending?.actions, ["approve", "reject"], "an approver who doesn't manage the project only decides");
    assert.equal(pending?.access.approveProject, true);
    assert.equal((await pm.getProjectDetail(p.id, u.pe1))?.access.selfSubmitted, true);

    rejected(await act(p.id, "reject", { reason: "no" }, u.staff), 422, /reason/);
    assert.equal(ok(await act(p.id, "reject", { reason: "Machining budget is too thin" }, u.staff)).stage, "REJECTED");
    let r = await row(p.id);
    assert.deepEqual([r.status, r.rejectReason, r.baselineLockedAt], ["PLANNING", "Machining budget is too thin", null]);
    assert.ok(await db.prisma.notification.findFirst({ where: { userId: u.pe1.id, title: { contains: "rejected" } } }), "the submitter hears back");
    assert.equal(await db.prisma.notification.count({ where: { type: "APPROVAL", link: `/pm/projects/${p.id}`, isRead: false } }), 0,
      "the decision clears the approvers' waiting notices");
    rejected(await act(p.id, "approve", {}, u.mgr), 409, /Submit the project for approval first/);
    ok(await act(p.id, "submit"));

    // Grants are read from the database on every decision: a revoked grant refuses at once.
    await db.prisma.userGrant.delete({ where: { id: grant.id } });
    rejected(await act(p.id, "approve", {}, u.staff), 403, /Project approval right/);
    await db.prisma.userGrant.create({ data: { userId: u.staff.id, grant: "APPROVE_PROJECT" } });
    assert.equal(ok(await act(p.id, "approve", {}, u.staff)).stage, "APPROVED");
    r = await row(p.id);
    assert.equal(r.approvedById, u.staff.id);
    assert.ok(r.approvedAt && r.baselineLockedAt);
    assert.deepEqual([lib.isoOf(r.baselineStartDate), lib.isoOf(r.baselineEndDate)], [today, lib.addDaysIso(today, 40)]);
    assert.deepEqual(JSON.parse(r.baselineBudget ?? "null"), { material: 1000, labour: 500, other: 100, machine: 300, overhead: 50, total: 1950, contractValue: 5000 });
    rejected(await act(p.id, "approve", {}, u.mgr), 409, /already approved/);
    rejected(await act(p.id, "reject", { reason: "Too late now" }, u.mgr), 409, /already approved/);
    rejected(await act(p.id, "submit"), 409, /already approved/);
    const trail = await db.prisma.auditLog.findMany({ where: { entity: "Project", entityId: p.id, action: { in: ["SUBMIT", "REJECT", "APPROVE"] } }, orderBy: { id: "asc" } });
    assert.deepEqual(trail.map((t) => t.action), ["SUBMIT", "REJECT", "SUBMIT", "APPROVE"]);
    assert.equal(JSON.parse(trail[3].details ?? "{}").baseline.total, 1950);

    // An Admin may approve what they submitted.
    const own = ok(await call(pm.createProject({ name: "Admin's own job", managerId: u.admin.id, startDate: today, endDate: today }, u.admin)));
    ok(await act(own.id, "submit", {}, u.admin));
    assert.equal(ok(await act(own.id, "approve", {}, u.admin)).stage, "APPROVED");
    await db.prisma.userGrant.deleteMany({ where: { userId: u.pe1.id } });
  });

  it("baseline lock: dates move only through a revised end date, budgets only with a reason (REVISE audit with the diff)", async () => {
    const p = await approved({ name: "Locked job", endDate: lib.addDaysIso(today, 30), budgetMaterial: 1000 });
    rejected(await call(pm.updateProject(p.id, { endDate: lib.addDaysIso(today, 60) }, u.pe1)), 422, /baseline is locked — set a revised end date/);
    rejected(await call(pm.updateProject(p.id, { startDate: lib.addDaysIso(today, 1) }, u.pe1)), 422, /start date can't change/);
    // The edit form sends every field back: unchanged baseline values need no reason.
    ok(await call(pm.updateProject(p.id, { startDate: today, endDate: lib.addDaysIso(today, 30), budgetMaterial: 1000, name: "Locked job — phase 1" }, u.pe1)));
    rejected(await call(pm.updateProject(p.id, { budgetMaterial: 1500 }, u.pe1)), 422, /give a reason .* material budget/);
    rejected(await call(pm.updateProject(p.id, { contractValue: 9000, reason: "meh" }, u.pe1)), 422, /contract value/);
    ok(await call(pm.updateProject(p.id, { budgetMaterial: 1500, reason: "Extra guard panels requested" }, u.pe1)));
    const revise = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Project", entityId: p.id, action: "REVISE" }, orderBy: { id: "desc" } });
    const details = JSON.parse(revise.details ?? "{}");
    assert.deepEqual(details.changes.budgetMaterial, { from: 1000, to: 1500 });
    assert.equal(details.reason, "Extra guard panels requested");

    rejected(await call(pm.updateProject(p.id, { revisedEndDate: lib.addDaysIso(today, -1), reason: "Customer pulled it in" }, u.pe1)), 422, /before the start date/);
    rejected(await call(pm.updateProject(p.id, { revisedEndDate: lib.addDaysIso(today, 55) }, u.pe1)), 422, /revised end date/);
    ok(await call(pm.updateProject(p.id, { revisedEndDate: lib.addDaysIso(today, 55), reason: "Panels arrive two weeks late" }, u.pe1)));
    const r = await row(p.id);
    assert.deepEqual([lib.isoOf(r.revisedEndDate), lib.isoOf(r.endDate), lib.isoOf(r.baselineEndDate)], [lib.addDaysIso(today, 55), lib.addDaysIso(today, 30), lib.addDaysIso(today, 30)]);
    assert.equal(JSON.parse(r.baselineBudget ?? "{}").material, 1000, "the baseline itself never changes");
    assert.equal(Number(r.budgetMaterial), 1500);
    assert.equal(await db.prisma.auditLog.count({ where: { entity: "Project", entityId: p.id, action: "REVISE" } }), 2);

    // Before approval there is no revised end date: the plan itself moves.
    const draft = await create({ name: "Unlocked job" });
    rejected(await call(pm.updateProject(draft.id, { revisedEndDate: lib.addDaysIso(today, 40), reason: "Not yet" }, u.pe1)), 422, /once the project is approved/);
    ok(await call(pm.updateProject(draft.id, { endDate: lib.addDaysIso(today, 40), budgetLabour: 700 }, u.pe1)));

    // Lateness follows the revised end date.
    const late = await approved({ name: "Overrun job", startDate: lib.addDaysIso(today, -10), endDate: lib.addDaysIso(today, -2) });
    assert.match((await pm.getProjectDetail(late.id, u.mgr))?.risk.join(" ") ?? "", /End date .* has passed/);
    ok(await call(pm.updateProject(late.id, { revisedEndDate: lib.addDaysIso(today, 5), reason: "Agreed new date with the customer" }, u.pe1)));
    const detail = await pm.getProjectDetail(late.id, u.mgr);
    assert.deepEqual(detail?.risk, []);
    assert.equal(detail?.project.revisedEndDate, lib.addDaysIso(today, 5));
    assert.equal(detail?.project.baseline?.endDate, lib.addDaysIso(today, -2));
  });

  it("start runs startProjectTx: from pm (approval gate under the flag) and from the first started operation of a work order", async () => {
    await flags({ requireProjectApproval: true });
    try {
      const p = await create({ name: "Gated start" });
      rejected(await act(p.id, "start"), 409, /is not approved yet/);
      // Held during planning: under the flag, resume returns it to planning (it never started).
      ok(await act(p.id, "hold", { reason: "Waiting for the customer drawings" }));
      assert.equal(ok(await act(p.id, "resume")).status, "PLANNING");
      const detail = await pm.getProjectDetail(p.id, u.pe1);
      assert.ok(!detail?.actions.includes("start"), "no start before approval while approval is required");
      ok(await act(p.id, "submit"));
      ok(await act(p.id, "approve", {}, u.mgr));
      assert.equal(ok(await act(p.id, "start")).status, "ACTIVE");
      const r = await row(p.id);
      assert.ok(r.startedAt);
      assert.equal(lib.isoOf(r.startDate), today);
      const start = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Project", entityId: p.id, action: "START" } });
      assert.deepEqual(JSON.parse(start.details ?? "{}"), { from: "PLANNING", to: "ACTIVE", startDate: today });
      rejected(await act(p.id, "start"), 409, /is active — it can't be started/);

      // The first operation started on an approved project's work order starts the project.
      const q = await approved({ name: "Started by the shop floor" });
      const jc = await jobcard({ projectId: q.id }, [{ processName: "Cut" }, { processName: "Weld" }]);
      ok(await call(actions.runOperationStatus(jc.id, jc.operations[0].id, { status: "IN_PROGRESS" }, u.admin)));
      const qr = await row(q.id);
      assert.equal(qr.status, "ACTIVE");
      assert.ok(qr.startedAt);
      const sys = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Project", entityId: q.id, action: "START" } });
      assert.equal(JSON.parse(sys.details ?? "{}").system, true);
    } finally {
      await flags({ requireProjectApproval: false });
    }
    // Flag off: an unapproved project starts as before.
    const free = await create({ name: "Free start" });
    assert.equal(ok(await act(free.id, "start")).status, "ACTIVE");
  });

  it("closure: complete and close follow the checklist; the round-3 checks bind once the project went through approval", async () => {
    // Not approved, flag off: the round-3 checks are advisory (a sales-order project without work orders completes).
    const loose = await create({ name: "Loose job", partyId: undefined, salesOrderId: (await salesOrder(customer)).id });
    ok(await act(loose.id, "start"));
    const c0 = await closure.closureEligibility(loose.id, db.prisma);
    assert.equal(c0.strict, false);
    const wo = c0.checks.find((c) => c.key === "workOrders");
    assert.deepEqual([wo?.ok, wo?.enforced], [false, false]);
    assert.equal(c0.eligible, true);
    ok(await act(loose.id, "complete"));

    // Approved: every reason, in order.
    const order = await salesOrder(customer);
    const p = await approved({ name: "Strict job", partyId: undefined, salesOrderId: order.id });
    ok(await act(p.id, "start"));
    rejected(await act(p.id, "complete"), 409, /has no work order/);
    const jc = await jobcard({ projectId: p.id, status: "IN_PROGRESS" });
    rejected(await act(p.id, "complete"), 409, new RegExp(`${jc.number} is still open`));
    await db.prisma.jobcard.update({ where: { id: jc.id }, data: { status: "COMPLETED" } });
    const qc = await db.prisma.qualityCheck.create({ data: { number: "QC-PL-1", date: new Date(), refType: "JOBCARD", refNo: jc.number, jobcardId: jc.id } });
    rejected(await act(p.id, "complete"), 409, /QC-PL-1 pending/);
    await db.prisma.qualityCheck.update({ where: { id: qc.id }, data: { result: "FAIL" } });
    rejected(await act(p.id, "complete"), 409, /QC-PL-1 failed/);
    // A legacy FAIL is settled by its closed NCR; any other open NCR on the work still blocks.
    const ncr = await db.prisma.qualityNcr.create({ data: { number: "NCR-PL-1", date: new Date(), checkId: qc.id, jobcardId: jc.id, description: "Weld porosity" } });
    const loose2 = await db.prisma.qualityNcr.create({ data: { number: "NCR-PL-2", date: new Date(), jobcardId: jc.id, description: "Paint shade off" } });
    rejected(await act(p.id, "complete"), 409, /QC-PL-1 failed \(no closed NCR\), NCR-PL-2 open/);
    await db.prisma.qualityNcr.update({ where: { id: ncr.id }, data: { status: "CLOSED", closedAt: new Date() } });
    rejected(await act(p.id, "complete"), 409, /1 quality item is not closed \(NCR-PL-2 open\)/);
    await db.prisma.qualityNcr.update({ where: { id: loose2.id }, data: { status: "CLOSED", closedAt: new Date() } });
    rejected(await act(p.id, "complete"), 409, /still has 1 line to dispatch \(FG-FL80 10\)/);
    await db.prisma.salesOrderLine.update({ where: { id: order.lines[0].id }, data: { qtyDispatched: 10 } });
    const dc = await db.prisma.dispatchChallan.create({
      data: { number: "DSP-PL-1", date: new Date(), partyId: customer, salesOrderId: order.id, status: "DISPATCHED", lines: { create: [{ itemId, qty: 10, salesOrderLineId: order.lines[0].id }] } },
    });
    rejected(await act(p.id, "complete"), 409, /not invoiced yet/);
    const viaApi = ok(await call(ext.pmExt.get!(req(), ["pm-projects", String(p.id), "closure"], u.staff)));
    assert.equal(viaApi.strict, true);
    assert.deepEqual(viaApi.checks.filter((c: Json) => !c.ok).map((c: Json) => c.key), ["billing"]);
    assert.deepEqual(viaApi.checks.find((c: Json) => c.key === "billing").refs.map((x: Json) => x.label), [dc.number]);
    await db.prisma.salesInvoice.create({
      data: {
        number: "INV-PL-1", date: new Date(), partyId: customer, salesOrderId: order.id, status: "ISSUED", subtotal: 1000, total: 1180,
        lines: { create: [{ itemId, description: "Flange DN80", qty: 10, rate: 100 }] },
      },
    });
    assert.equal(ok(await act(p.id, "complete")).status, "COMPLETED");

    // The linked documents, filtered by what the role can read.
    const docs = ok(await call(ext.pmExt.get!(req(), ["pm-projects", String(p.id), "documents"], u.admin)));
    assert.deepEqual(docs.map((s: Json) => s.key), ["salesOrder", "jobcards", "quality", "dispatches", "invoices"]);
    const dhDocs = await pm.projectDocuments(p.id, u.dh);
    assert.ok(!dhDocs.some((s) => s.key === "salesOrder" || s.key === "invoices"), "a department head can't read sales orders or invoices");

    // Close: only a completed project, then frozen for good.
    rejected(await act(loose.id, "close", {}, u.op), 403);
    const reopened = ok(await act(p.id, "reopen", {}, u.mgr));
    assert.equal(reopened.status, "ACTIVE");
    rejected(await act(p.id, "close"), 409, /complete the project before closing it/);
    ok(await act(p.id, "complete"));
    // L-10: Dispatch -> Invoice -> Payment -> Closing — the unpaid invoice holds the close (not the complete).
    rejected(await act(p.id, "close"), 409, /outstanding/);
    await db.prisma.salesInvoice.updateMany({ where: { number: "INV-PL-1" }, data: { status: "PAID", amountPaid: 1180 } });
    ok(await act(p.id, "close", { reason: "Handed over, all paid" }));
    const closed = await row(p.id);
    assert.ok(closed.closedAt);
    assert.deepEqual([closed.status, closed.closedById, closed.closeReason, gate.projectStage(closed)], ["COMPLETED", u.pe1.id, "Handed over, all paid", "CLOSED"]);
    rejected(await act(p.id, "reopen", {}, u.mgr), 409, new RegExp(`Project ${p.code} is closed`));
    rejected(await act(p.id, "close"), 409, /already closed/);
    rejected(await call(pm.updateProject(p.id, { name: "Too late" }, u.pe1)), 409, /closed and can no longer be changed/);
    assert.equal((await pm.getProjectDetail(p.id, u.mgr))?.actions.length, 0, "a closed project offers no action");
    assert.ok(await db.prisma.auditLog.findFirst({ where: { entity: "Project", entityId: p.id, action: "CLOSE" } }));
  });

  it("cancel: refused once an operation is completed; otherwise the open work orders, MRs and reservations go with it", async () => {
    const p = await create({ name: "Cancelled job" });
    const jc = await jobcard({ projectId: p.id, status: "IN_PROGRESS" }, [{ processName: "Cut", status: "COMPLETED" }, { processName: "Weld" }]);
    rejected(await act(p.id, "cancel", { reason: "Customer withdrew the order" }), 409, new RegExp(`Operation 1 \\(Cut\\) on ${jc.number} is completed`));
    await db.prisma.jobcardOperation.updateMany({ where: { jobcardId: jc.id }, data: { status: "NOT_STARTED" } });

    const mr = await db.prisma.materialRequirement.create({ data: { number: "MR-PL-1", date: new Date(), source: "WO_RELEASE", status: "OPEN", projectId: p.id, jobcardId: jc.id, qty: 4 } });
    const planning = await db.prisma.materialRequirement.create({ data: { number: "MR-PL-2", date: new Date(), source: "BOM_APPROVAL", status: "OPEN", projectId: p.id, qty: 4 } });
    const holds = await Promise.all([
      db.prisma.stockReservation.create({ data: { itemId, qty: 2, refType: "JOBCARD", refId: jc.id, projectId: p.id } }),
      db.prisma.stockReservation.create({ data: { itemId, qty: 3, refType: "PROJECT", refId: p.id, projectId: p.id } }),
      db.prisma.stockReservation.create({ data: { itemId, qty: 1, refType: "MANUAL", refId: 1, projectId: p.id } }),
      db.prisma.stockReservation.create({ data: { itemId, qty: 1, refType: "MATERIAL_REQUIREMENT", refId: mr.id, projectId: p.id } }),
    ]);
    const res = ok(await act(p.id, "cancel", { reason: "Customer withdrew the order" }));
    assert.deepEqual(res.jobcardsCancelled, [jc.number]);
    assert.deepEqual([...res.materialRequirementsCancelled].sort(), ["MR-PL-1", "MR-PL-2"]);
    assert.equal(res.reservationsReleased >= 3, true);
    const card = await db.prisma.jobcard.findUniqueOrThrow({ where: { id: jc.id } });
    assert.equal(card.status, "CANCELLED");
    assert.match(card.cancelReason ?? "", new RegExp(`Project ${p.code} cancelled: Customer withdrew the order`));
    assert.ok(await db.prisma.jobcardNote.findFirst({ where: { jobcardId: jc.id, kind: "CANCEL" } }));
    assert.ok(await db.prisma.auditLog.findFirst({ where: { entity: "Jobcard", entityId: jc.id, action: "CANCEL" } }));
    assert.deepEqual((await db.prisma.materialRequirement.findMany({ where: { id: { in: [mr.id, planning.id] } }, orderBy: { id: "asc" } })).map((m) => m.status), ["CANCELLED", "CANCELLED"]);
    const left = await db.prisma.stockReservation.findMany({ where: { id: { in: holds.map((h) => h.id) } } });
    assert.deepEqual(left.map((h) => h.status), ["RELEASED", "RELEASED", "RELEASED", "RELEASED"]);
    const audit = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Project", entityId: p.id, action: "CANCEL" } });
    assert.deepEqual(JSON.parse(audit.details ?? "{}").jobcardsCancelled, [jc.number]);
    rejected(await act(p.id, "reopen", {}, u.mgr), 409, /can't be reopened/);

    // A work order that can't be cancelled (a live issue slip) stops the whole cancel.
    const q = await create({ name: "Job with material out" });
    const busy = await jobcard({ projectId: q.id, status: "IN_PROGRESS" });
    await db.prisma.issueSlip.create({ data: { number: "IS-PL-1", date: new Date(), warehouseId, bay: "BAY-1", jobcardId: busy.id, status: "ISSUED" } });
    rejected(await act(q.id, "cancel", { reason: "Customer withdrew the order" }), 409, new RegExp(`${busy.number}: Issue slip IS-PL-1 is live`));
    assert.equal((await row(q.id)).status, "PLANNING", "nothing changed");
    assert.equal((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: busy.id } })).status, "IN_PROGRESS");
  });

  it("project page parts render: stage stepper, approval panel with the baseline, closure checklist, linked documents", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { ProjectStepper } = await import("../src/components/pm/ProjectStepper");
    const { ApprovalPanel } = await import("../src/components/pm/ApprovalPanel");
    const { ClosureChecklist } = await import("../src/components/pm/ClosureChecklist");
    const { LinkedDocuments } = await import("../src/components/pm/LinkedDocuments");
    const html = (el: React.ReactElement) => renderToStaticMarkup(el);

    // Started without an approval: the approval steps were skipped. Rejected sits on the approval step.
    const skipped = html(React.createElement(ProjectStepper, { stage: "RUNNING", approved: false }));
    assert.match(skipped, /Pending approval \(skipped\)/);
    assert.match(skipped, /Approved \(skipped\)/);
    assert.doesNotMatch(html(React.createElement(ProjectStepper, { stage: "RUNNING", approved: true })), /skipped/);
    assert.match(html(React.createElement(ProjectStepper, { stage: "REJECTED", approved: false })), /Rejected — changes needed/);
    assert.match(html(React.createElement(ProjectStepper, { stage: "ON_HOLD", approved: true, heldFrom: "APPROVED" })), /Approved — on hold/);
    assert.match(html(React.createElement(ProjectStepper, { stage: "CANCELLED", approved: false })), /Cancelled/);

    const base = {
      stage: "RUNNING" as const, stageLabel: "Running", startDate: "2026-12-01", endDate: "2026-12-31", revisedEndDate: "2027-01-07",
      contractValue: 1000, budget: { material: 400, labour: 200, other: 50 }, budgetMachine: 100, budgetOverhead: 50,
      submittedAt: "2026-11-28T05:00:00.000Z", submittedByName: "Pat Engineer", approvedAt: "2026-11-29T06:00:00.000Z", approvedByName: "Mo Manager",
      rejectedAt: null, rejectReason: null,
      baseline: {
        lockedAt: "2026-11-29T06:00:00.000Z", startDate: "2026-12-01", endDate: "2026-12-31",
        budget: { material: 400, labour: 150, other: 50, machine: 100, overhead: 50, total: 750, contractValue: 1000 },
      },
    };
    const approved = html(React.createElement(ApprovalPanel, { p: base, approvalRequired: false, canDecide: false, selfSubmitted: false }));
    assert.match(approved, /Approved by Mo Manager/);
    assert.match(approved, /Baseline locked/);
    assert.match(approved, /\(revised\)/);
    assert.match(approved, /\+7 days/, "revised end vs the baseline end");
    assert.match(approved, /Labour budget/);
    const pending = html(React.createElement(ApprovalPanel, {
      p: { ...base, stage: "PENDING_APPROVAL", stageLabel: "Pending approval", approvedAt: null, approvedByName: null, baseline: null, revisedEndDate: null },
      approvalRequired: true, canDecide: false, selfSubmitted: true,
    }));
    assert.match(pending, /Pending approval — submitted by Pat Engineer/);
    assert.match(pending, /another approver must decide/);
    const legacy = html(React.createElement(ApprovalPanel, {
      p: { ...base, submittedAt: null, approvedAt: null, baseline: null }, approvalRequired: false, canDecide: false, selfSubmitted: false,
    }));
    assert.match(legacy, /without an approval/);

    const checklist = html(React.createElement(ClosureChecklist, {
      closure: {
        projectId: 1, code: "PRJ-X", strict: false, eligible: false, blockers: ["1 task is still open"],
        checks: [
          { key: "tasks", label: "Tasks done or cancelled", ok: false, enforced: true, message: "1 task is still open", refs: [] },
          { key: "quality", label: "Quality checks closed", ok: false, enforced: false, message: "QC-1 pending", refs: [{ label: "QC-1", href: "/quality/1" }] },
          { key: "billing", label: "Dispatches invoiced", ok: true, enforced: false, message: "", refs: [] },
        ],
      },
    }));
    assert.match(checklist, /1 required check is not met yet/);
    assert.match(checklist, /advisory/);
    assert.match(checklist, /href="\/quality\/1"/);

    assert.match(html(React.createElement(LinkedDocuments, { sections: [] })), /No documents are linked/);
    const docs = html(React.createElement(LinkedDocuments, {
      sections: [{ key: "invoices", label: "Invoices", module: "invoices", count: 1, rows: [{ id: 7, number: "INV-1", date: "2026-12-02T00:00:00.000Z", status: "ISSUED", amount: 1180, note: null, href: "/invoices/7" }] }],
    }));
    assert.match(docs, /href="\/invoices\/7"/);
    assert.match(docs, /INV-1/);
  });

  it("review fixes: plan frozen while pending, approve re-checks it, resubmission after a decision, resume stamps startedAt, link gate under the flag", async () => {
    // While it waits for approval the plan the approver decides on can't move; the rest can.
    const p = await create({ name: "Frozen plan", budgetMaterial: 800, contractValue: 4000 });
    ok(await act(p.id, "submit"));
    assert.equal((await pm.projectForEdit(p.id))?.pendingApproval, true);
    rejected(await call(pm.updateProject(p.id, { budgetMaterial: 1200 }, u.pe1)), 409, /waiting for approval — its material budget can't change/);
    rejected(await call(pm.updateProject(p.id, { endDate: lib.addDaysIso(today, 45), contractValue: 4500 }, u.pe1)), 409, /waiting for approval — its .*end date/);
    // The edit form sends every field back: unchanged plan values pass, and so do the name and manager.
    ok(await call(pm.updateProject(p.id, {
      name: "Frozen plan — rev 1", managerId: u.pe1.id, partyId: customer, startDate: today, endDate: lib.addDaysIso(today, 30), budgetMaterial: 800, contractValue: 4000,
    }, u.pe1)));
    assert.equal((await row(p.id)).name, "Frozen plan — rev 1");

    // Approve needs what submit needed: a manager and ordered planned dates (never a baseline without them).
    ok(await call(pm.updateProject(p.id, { managerId: null }, u.admin)));
    rejected(await act(p.id, "approve", {}, u.mgr), 422, /Name a project manager before approving/);
    ok(await call(pm.updateProject(p.id, { managerId: u.pe1.id }, u.admin)));
    await db.prisma.project.update({ where: { id: p.id }, data: { endDate: null } });
    rejected(await act(p.id, "approve", {}, u.mgr), 422, /start and end dates before approving/);
    await db.prisma.project.update({ where: { id: p.id }, data: { endDate: lib.dateOfIso(lib.addDaysIso(today, -3)) } });
    rejected(await act(p.id, "approve", {}, u.mgr), 422, /end date can't be before the start date/);
    await db.prisma.project.update({ where: { id: p.id }, data: { endDate: lib.dateOfIso(lib.addDaysIso(today, 30)) } });
    assert.equal((await row(p.id)).baselineLockedAt, null, "refused approvals lock nothing");

    // Rejected, changed, resubmitted: the new submission lands after the decision (even a decision
    // stamped ahead of this clock), so the project reads pending again and approval sticks.
    ok(await act(p.id, "reject", { reason: "Budget split unclear" }, u.mgr));
    ok(await call(pm.updateProject(p.id, { budgetMaterial: 1200 }, u.pe1)));
    const ahead = new Date(Date.now() + 60_000);
    await db.prisma.project.update({ where: { id: p.id }, data: { rejectedAt: ahead } });
    assert.equal(ok(await act(p.id, "submit")).stage, "PENDING_APPROVAL");
    let r = await row(p.id);
    assert.ok(r.submittedAt && r.submittedAt.getTime() > ahead.getTime());
    assert.equal(ok(await act(p.id, "approve", {}, u.mgr)).stage, "APPROVED");
    r = await row(p.id);
    assert.ok(r.approvedAt && r.submittedAt && r.approvedAt.getTime() >= r.submittedAt.getTime());
    assert.equal(JSON.parse(r.baselineBudget ?? "{}").material, 1200);
    assert.equal((await pm.projectForEdit(p.id))?.pendingApproval, false);

    // Held while still in planning and resumed (flag off): the project starts then, startedAt too.
    const h = await create({ name: "Held in planning" });
    ok(await act(h.id, "submit"));
    ok(await act(h.id, "hold", { reason: "Waiting for site clearance" }));
    assert.equal(ok(await act(h.id, "resume")).status, "ACTIVE");
    const hr = await row(h.id);
    assert.ok(hr.startedAt, "resuming into running stamps startedAt");
    assert.equal(lib.isoOf(hr.startDate), today);
    assert.equal(await db.prisma.notification.count({ where: { type: "APPROVAL", link: `/pm/projects/${h.id}`, isRead: false } }), 0,
      "running now: the submission's waiting notices are done");
    // A running project held and resumed keeps the time it first started.
    const s = await create({ name: "Started then held" });
    ok(await act(s.id, "start"));
    const startedAt = (await row(s.id)).startedAt?.getTime();
    ok(await act(s.id, "hold", { reason: "Customer asked to pause" }));
    ok(await act(s.id, "resume"));
    assert.equal((await row(s.id)).startedAt?.getTime(), startedAt);
    // Flag off a pending project may start: the approvers' waiting notices go with the decision.
    const early = await create({ name: "Started before the decision" });
    ok(await act(early.id, "submit"));
    const waiting = () => db.prisma.notification.count({ where: { type: "APPROVAL", link: `/pm/projects/${early.id}`, isRead: false } });
    assert.ok((await waiting()) > 0);
    ok(await act(early.id, "start"));
    assert.equal(await waiting(), 0);

    // Under requireProjectApproval existing work orders go on an approved project only (as new ones do).
    const card = await jobcard({});
    const gated = await create({ name: "Gated links" });
    await flags({ requireProjectApproval: true });
    try {
      rejected(await call(pm.linkJobcards(gated.id, { jobcardIds: [card.id] }, u.admin)), 409, /is not approved yet/);
      ok(await act(gated.id, "submit"));
      ok(await act(gated.id, "approve", {}, u.mgr));
      assert.equal(ok(await call(pm.linkJobcards(gated.id, { jobcardIds: [card.id] }, u.admin))).linked, 1);
    } finally {
      await flags({ requireProjectApproval: false });
    }
    const link = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: card.id, action: "LINK_PROJECT" } });
    const linkDetails = JSON.parse(link.details ?? "{}");
    assert.deepEqual([linkDetails.project, linkDetails.projectId, linkDetails.jobcard], [gated.code, gated.id, card.number]);
    // Flag off: an unapproved project takes links as before.
    const loose = await create({ name: "Free links" });
    assert.equal(ok(await call(pm.linkJobcards(loose.id, { jobcardIds: [(await jobcard({})).id] }, u.admin))).linked, 1);
  });
});
