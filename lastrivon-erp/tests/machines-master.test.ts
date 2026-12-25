import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 · C7 machinesMaster: machine master fields (type, make, model, serial no., capacity,
 * machine-hour rate, installation date, work centre) on create and edit, the GET / PUT
 * /machines/:id route rules, and maintenance through the round-2 downtime API: an open
 * PLANNED_MAINTENANCE stoppage shows as the machine's state and makes the A7 planner refuse the
 * machine until it is closed. Database built from prisma/migrations only (no seed).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 0, body: null };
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
  assert.ok(result.body?.error, "an error message");
  if (pattern) assert.match(String(result.body.error), pattern);
}
async function rejects(promise: Promise<unknown>, status: number, pattern?: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const e = error as { status?: number; message?: string };
    assert.equal(e.status, status, e.message);
    if (pattern) assert.match(String(e.message), pattern);
    return;
  }
  assert.fail(`Expected a ${status} rejection`);
}

const DAY_MS = 86_400_000;
const istDay = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);

describe("C7 machines master", () => {
  let db: TestDb;
  let masters: typeof import("../src/server/api/masters");
  let mm: typeof import("../src/server/api/machinesMaster");
  let oee: typeof import("../src/server/api/oee");
  let planner: typeof import("../src/server/api/planner");
  let rbac: typeof import("../src/server/api/rbac");
  let ext: typeof import("../src/server/api/ext/machinesMaster")["machinesMasterExt"];
  const u = {} as Record<"admin" | "mgr" | "staff" | "pe" | "dh" | "op" | "vendor", SessionUser>;
  let dept: { id: number; name: string };
  let oldDept: { id: number };
  let wcOn: { id: number; code: string; name: string };
  let wcOff: { id: number; code: string };
  const fakeReq = new Request("http://localhost/api/x") as unknown as import("next/server").NextRequest;

  const create = (body: Record<string, unknown>, user: SessionUser = u.admin) => call(masters.createMaster("machines", body, user));
  const update = (id: number | string, body: Record<string, unknown>, user: SessionUser = u.admin) => call(masters.updateMaster("machines", String(id), body, user));
  const lastAudit = (entityId: number, action: string) =>
    db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Machine", entityId, action }, orderBy: { id: "desc" } });

  before(async () => {
    db = await setupPrismaTestDb();
    masters = await import("../src/server/api/masters");
    mm = await import("../src/server/api/machinesMaster");
    oee = await import("../src/server/api/oee");
    planner = await import("../src/server/api/planner");
    rbac = await import("../src/server/api/rbac");
    ext = (await import("../src/server/api/ext/machinesMaster")).machinesMasterExt;
    dept = await db.prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    oldDept = await db.prisma.department.create({ data: { code: "OLD", name: "Closed shop", isActive: false } });
    const roles: [keyof typeof u, SessionUser["role"]][] = [
      ["admin", "ADMIN"], ["mgr", "MANAGER"], ["staff", "STAFF"], ["pe", "PROJECT_ENGINEER"], ["dh", "DEPARTMENT_HEAD"], ["op", "OPERATOR"], ["vendor", "VENDOR"],
    ];
    for (const [key, role] of roles) {
      const row = await db.prisma.user.create({
        data: { email: `${key}@machines.test`, name: `Machines ${key}`, passwordHash: "unused", role, departmentId: role === "DEPARTMENT_HEAD" || role === "OPERATOR" ? dept.id : null },
      });
      u[key] = { id: row.id, email: row.email, name: row.name, role, departmentId: row.departmentId };
    }
    wcOn = await db.prisma.workCenter.create({ data: { code: "WC-CNC", name: "CNC cell", departmentId: dept.id, capacityHoursPerDay: 16 } });
    wcOff = await db.prisma.workCenter.create({ data: { code: "WC-OFF", name: "Closed cell", isActive: false } });
  });

  after(async () => {
    await db?.cleanup();
  });

  it("route rules: GET / PUT /machines/:id declared here, every other machine route untouched", async () => {
    const READ = { kind: "module", module: "machines", action: "read" };
    const WRITE = { kind: "module", module: "machines", action: "write" };
    assert.deepEqual(ext.permission?.("GET", ["machines", "5"]), READ);
    assert.deepEqual(ext.permission?.("PUT", ["machines", "5"]), WRITE);
    for (const [method, segments] of [
      ["GET", ["machines"]], ["POST", ["machines"]], ["DELETE", ["machines", "5"]], ["POST", ["machines", "5"]],
      ["POST", ["machines", "5", "work-center"]], ["POST", ["machines", "5", "retire"]], ["POST", ["machines", "5", "activate"]],
      ["PUT", ["machines", "abc"]], ["PUT", ["machines", "0"]], ["PUT", ["machines", "5", "x"]], ["GET", ["machines", "5", "x"]],
      ["POST", ["downtime"]], ["PUT", ["work-centers", "5"]],
    ] as const) {
      assert.equal(ext.permission?.(method, [...segments]), undefined, `${method} /${segments.join("/")}`);
    }
    // PUT is served by the built-in path (masters.ts updateMaster), so the extension passes.
    assert.equal(await ext.put?.(fakeReq, ["machines", "1"], {}, u.admin), null);
    assert.equal(await ext.get?.(fakeReq, ["machines"], u.admin), null);
    assert.equal(await ext.post?.(fakeReq, ["machines"], {}, u.admin), null);

    // Route level (rbac.ts asks the extensions first): STAFF may edit machines, PE / DH only read them.
    assert.equal(rbac.authorizeRoute("PUT", ["machines", "5"], u.staff), null);
    assert.equal(rbac.authorizeRoute("PUT", ["machines", "5"], u.mgr), null);
    for (const who of [u.pe, u.dh, u.op, u.vendor]) assert.equal(rbac.authorizeRoute("PUT", ["machines", "5"], who)?.status, 403, who.role);
    assert.equal(rbac.authorizeRoute("GET", ["machines", "5"], u.pe), null);
    assert.equal(rbac.authorizeRoute("GET", ["machines", "5"], u.op)?.status, 403);
    assert.equal(rbac.authorizeRoute("POST", ["machines"], u.staff), null, "create stays a machines-write route");
    assert.equal(rbac.authorizeRoute("POST", ["machines"], u.pe)?.status, 403);
    // Maintenance is a downtime write: STAFF (downtime read) cannot start it, PE / DH can.
    assert.equal(rbac.authorizeRoute("POST", ["downtime"], u.staff)?.status, 403);
    assert.equal(rbac.authorizeRoute("POST", ["downtime"], u.dh), null);
    assert.equal(rbac.authorizeRoute("POST", ["downtime", "3", "close"], u.pe), null);
  });

  it("create: master fields saved and audited, validation answers 422, duplicate codes 409", async () => {
    const res = ok(await create({
      code: "VMC-01", name: "Vertical machining centre", machineType: " CNC machine ", make: "Fictive Machine Tools", model: "VX-850",
      serialNo: "FMT-2024-0042", capacity: "850 x 500 x 500 mm", hourRate: "850.555", installedOn: "2024-03-15",
      departmentId: String(dept.id), workCenterId: wcOn.id, notes: "3-axis, 24-tool ATC",
    }));
    assert.equal(res.code, "VMC-01");
    const row = await db.prisma.machine.findUniqueOrThrow({ where: { id: res.id } });
    assert.equal(row.machineType, "CNC machine", "text is trimmed");
    assert.equal(row.make, "Fictive Machine Tools");
    assert.equal(row.model, "VX-850");
    assert.equal(row.serialNo, "FMT-2024-0042");
    assert.equal(row.capacity, "850 x 500 x 500 mm");
    assert.equal(Number(row.hourRate), 850.56, "money rounded to 2 decimals");
    assert.equal(row.installedOn?.toISOString(), "2024-03-15T00:00:00.000Z");
    assert.equal(row.departmentId, dept.id);
    assert.equal(row.workCenterId, wcOn.id);
    assert.equal(row.status, "ACTIVE");
    const created = await lastAudit(res.id, "CREATE");
    assert.equal(created.userId, u.admin.id);
    const details = JSON.parse(created.details ?? "{}");
    assert.equal(details.code, "VMC-01");
    assert.equal(details.hourRate, 850.56);
    assert.equal(details.workCentre, "WC-CNC · CNC cell");

    // The old minimal body (UI before round 3, e2e/flow.mjs) still works; a blank code gets the next MC-NN.
    const legacy = ok(await create({ name: "CNC Turning Centre", departmentId: String(dept.id), notes: "8-station turret" }, u.staff));
    assert.equal(legacy.code, "MC-01");
    const legacyRow = await db.prisma.machine.findUniqueOrThrow({ where: { id: legacy.id } });
    assert.equal(legacyRow.hourRate, null);
    assert.equal(legacyRow.workCenterId, null);
    assert.equal(ok(await create({ code: "", name: "Radial drill" })).code, "MC-02");

    rejected(await create({ code: "X-1" }), 422, /Machine name is required/);
    rejected(await create({ name: "  " }), 422, /Machine name is required/);
    rejected(await create({ name: "Rate", hourRate: -1 }), 422, /Machine-hour rate cannot be negative/);
    rejected(await create({ name: "Rate", hourRate: "abc" }), 422, /Machine-hour rate must be a number/);
    rejected(await create({ name: "Rate", hourRate: 2_000_000 }), 422, /cannot be more than/);
    rejected(await create({ name: "Rate", hourRate: true }), 422, /Machine-hour rate is invalid/);
    rejected(await create({ name: "Date", installedOn: istDay(Date.now() + 2 * DAY_MS) }), 422, /Installed on cannot be in the future/);
    rejected(await create({ name: "Date", installedOn: "2024-02-30" }), 422, /Installed on must be a date/);
    rejected(await create({ name: "Date", installedOn: "1940-06-01" }), 422, /before 1950/);
    rejected(await create({ name: "WC", workCenterId: 99999 }), 422, /^Work centre not found$/);
    rejected(await create({ name: "WC", workCenterId: wcOff.id }), 422, /^Work centre WC-OFF is inactive$/);
    rejected(await create({ name: "WC", workCenterId: "abc" }), 422, /Work centre must be a valid record id/);
    rejected(await create({ name: "Dept", departmentId: 99999 }), 422, /Department not found/);
    rejected(await create({ name: "Dept", departmentId: oldDept.id }), 422, /Department Closed shop is inactive/);
    rejected(await create({ code: "vmc-01", name: "Duplicate" }), 409, /Machine code VMC-01 is already used by Vertical machining centre/);
    rejected(await create({ code: "#7", name: "Bad code" }), 422, /Code may use/);
    rejected(await create({ name: "N".repeat(121) }), 422, /Machine name must be at most 120 characters/);
    rejected(await create({ name: "Status", status: "RETIRED" }), 422, /Retire \/ Activate/);
    assert.equal(await db.prisma.machine.count(), 3, "nothing written by the refused requests");
  });

  it("edit: partial update, clearing, field diff audit, work-centre rules, round-2 work-centre route kept", async () => {
    const id = (await db.prisma.machine.findUniqueOrThrow({ where: { code: "VMC-01" } })).id;
    const res = ok(await update(id, { hourRate: 900, make: "", capacity: null }, u.staff));
    assert.deepEqual([...res.changed].sort(), ["capacity", "hourRate", "make"]);
    let row = await db.prisma.machine.findUniqueOrThrow({ where: { id } });
    assert.equal(Number(row.hourRate), 900);
    assert.equal(row.make, null);
    assert.equal(row.capacity, null);
    assert.equal(row.model, "VX-850", "fields not sent are kept");
    assert.equal(row.workCenterId, wcOn.id);
    const audited = await lastAudit(id, "UPDATE");
    assert.equal(audited.userId, u.staff.id);
    assert.deepEqual(JSON.parse(audited.details ?? "{}"), {
      make: { from: "Fictive Machine Tools", to: null },
      capacity: { from: "850 x 500 x 500 mm", to: null },
      hourRate: { from: 850.56, to: 900 },
    });

    rejected(await update(id, { code: "MC-01" }), 409, /already used/);
    rejected(await update(id, { code: "" }), 422, /Code cannot be empty/);
    rejected(await update(id, { name: null }), 422, /Machine name cannot be empty/);
    rejected(await update(id, { hourRate: -5 }), 422, /cannot be negative/);
    rejected(await update(id, { installedOn: istDay(Date.now() + 3 * DAY_MS) }), 422, /future/);
    rejected(await update(id, { workCenterId: 99999 }), 422, /^Work centre not found$/);
    rejected(await update(id, { workCenterId: wcOff.id }), 422, /^Work centre WC-OFF is inactive$/);
    rejected(await update(id, { departmentId: oldDept.id }), 422, /inactive/);
    rejected(await update(id, { status: "RETIRED" }), 422, /Retire/);
    rejected(await update(99999, { name: "Ghost" }), 404, /Machine not found/);
    rejected(await update("abc", { name: "Ghost" }), 400, /Invalid machine id/);

    // A code change keeps history (audited), and a case-only change of the own code is allowed.
    ok(await update(id, { code: "VMC-1" }));
    ok(await update(id, { code: "vmc-1" }));
    assert.equal((await db.prisma.machine.findUniqueOrThrow({ where: { id } })).code, "vmc-1");
    ok(await update(id, { code: "VMC-01" }));

    // The machine's centre is deactivated later: other edits still save while the work centre is sent unchanged.
    await db.prisma.workCenter.update({ where: { id: wcOn.id }, data: { isActive: false } });
    ok(await update(id, { name: "Vertical machining centre VX", workCenterId: wcOn.id }));
    assert.equal((await db.prisma.machine.findUniqueOrThrow({ where: { id } })).workCenterId, wcOn.id);
    await db.prisma.workCenter.update({ where: { id: wcOn.id }, data: { isActive: true } });

    // Clearing the work centre and the installation date.
    ok(await update(id, { workCenterId: "", installedOn: "" }));
    row = await db.prisma.machine.findUniqueOrThrow({ where: { id } });
    assert.equal(row.workCenterId, null);
    assert.equal(row.installedOn, null);
    const cleared = JSON.parse((await lastAudit(id, "UPDATE")).details ?? "{}");
    assert.deepEqual(cleared.workCentre, { from: "WC-CNC · CNC cell", to: null });
    assert.deepEqual(cleared.installedOn, { from: "2024-03-15T00:00:00.000Z", to: null });

    // A save that changes nothing still answers 200 and leaves an UPDATE row without details.
    const before = await db.prisma.auditLog.count({ where: { entity: "Machine", entityId: id } });
    const same = ok(await update(id, { name: "Vertical machining centre VX", model: "VX-850" }));
    assert.deepEqual(same.changed, []);
    assert.equal(await db.prisma.auditLog.count({ where: { entity: "Machine", entityId: id } }), before + 1);
    assert.equal((await lastAudit(id, "UPDATE")).details, null);

    // The round-2 work-centre route keeps working beside the form.
    rejected(await call(oee.setMachineWorkCenter(id, { workCenterId: wcOff.id }, u.admin)), 422, /inactive/);
    ok(await call(oee.setMachineWorkCenter(id, { workCenterId: wcOn.id }, u.admin)));
    ok(await update(id, { installedOn: "2024-03-15" }));

    // GET /machines/:id answers the master fields.
    const detail = ok(await call(ext.get!(fakeReq, ["machines", String(id)], u.pe)));
    assert.equal(detail.code, "VMC-01");
    assert.equal(detail.hourRate, 900);
    assert.equal(detail.installedOn, "2024-03-15");
    assert.equal(detail.workCenter.code, "WC-CNC");
    assert.equal(detail.department.name, "Machining");
    assert.equal(detail.state.key, "RUNNING");
    assert.equal(detail.availability.available, true);
    assert.equal(detail.workCenter.costPerHour, 0);
    assert.deepEqual(detail.costRate, { perHour: 900, source: "MACHINE" });
    rejected(await call(ext.get!(fakeReq, ["machines", "99999"], u.admin)), 404);

    // The costing rate: the machine-hour rate (0 included), else a work-centre rate above 0, else none.
    assert.deepEqual(mm.effectiveHourRate(null, 650), { perHour: 650, source: "WORK_CENTRE" });
    assert.deepEqual(mm.effectiveHourRate(0, 650), { perHour: 0, source: "MACHINE" });
    assert.deepEqual(mm.effectiveHourRate(null, 0), { perHour: null, source: null });
    assert.deepEqual(mm.effectiveHourRate(null, null), { perHour: null, source: null });
  });

  it("maintenance through the round-2 downtime API shows in the machine state and makes the planner refuse the machine", async () => {
    const machine = await db.prisma.machine.create({ data: { code: "GR-01", name: "Surface grinder", departmentId: dept.id } });
    const jc = await db.prisma.jobcard.create({
      data: { number: "JC-MM-0001", date: new Date(), itemDescription: "Ground plates", qtyOrdered: 10, status: "DRAFT", priority: "HIGH" },
    });
    const op = await db.prisma.jobcardOperation.create({
      data: { jobcardId: jc.id, sequence: 10, processName: "Surface grinding", estimatedHours: 2, machineId: machine.id },
    });
    const preview = () => planner.scheduleJobcards({ jobcardIds: [jc.id], horizonDays: 14 }, { user: u.admin });
    // POST /planner/commit of a preview's proposal for the operation (the planner's write path).
    const commit = (p: Awaited<ReturnType<typeof preview>>) => call(planner.commitSchedule({
      from: p.from,
      previewedAt: p.generatedAt,
      proposals: p.proposals.filter((x) => x.operationId === op.id)
        .map((x) => ({ operationId: x.operationId, plannedStart: x.plannedStart, plannedEnd: x.plannedEnd, resourceKey: x.resourceKey })),
    }, u.admin));

    // Before: running, available, and the planner places the operation on the machine.
    assert.equal((await oee.machineStates())[machine.id].state, "RUNNING");
    assert.equal((await planner.machineAvailability(machine.id)).state, "AVAILABLE");
    const p0 = await preview();
    assert.ok(p0.proposals.some((x) => x.operationId === op.id && x.machineId === machine.id), JSON.stringify(p0.issues));

    // Start maintenance = POST /downtime {machineId, category: PLANNED_MAINTENANCE, isPlanned: true, reason}.
    const started = ok(await call(oee.createDowntime({ machineId: machine.id, category: "PLANNED_MAINTENANCE", isPlanned: true, reason: "Annual overhaul" }, u.dh)));
    assert.equal(started.open, true);
    const stop = await db.prisma.machineDowntime.findUniqueOrThrow({ where: { id: started.id } });
    assert.equal(stop.isPlanned, true);
    assert.equal(stop.category, "PLANNED_MAINTENANCE");
    assert.equal(stop.reportedById, u.dh.id);
    assert.equal((await db.prisma.machine.findUniqueOrThrow({ where: { id: machine.id } })).status, "ACTIVE", "no new machine status");

    const st = (await oee.machineStates())[machine.id];
    assert.equal(st.state, "PLANNED_STOP");
    assert.equal(st.category, "PLANNED_MAINTENANCE");
    assert.equal(st.downtimeId, started.id);
    assert.equal(mm.machineStateKey(st), "MAINTENANCE");
    const during = await mm.machineDetail(machine.id);
    assert.ok(during);
    assert.equal(during.state.key, "MAINTENANCE");
    assert.equal(during.state.label, "Under maintenance");
    assert.equal(during.maintenance?.downtimeId, started.id);
    assert.equal(during.maintenance?.reason, "Annual overhaul");
    assert.equal(during.availability.available, false);
    assert.equal(during.availability.state, "MAINTENANCE");

    // The planner refuses the machine: availability, the commit / manual-plan guard and the scheduler.
    const now = Date.now();
    await rejects(planner.assertMachinePlannable(machine.id, { start: now + 60_000, end: now + 2 * 3_600_000 }), 422, /GR-01 is under planned maintenance since .*Annual overhaul/);
    const p1 = await preview();
    assert.equal(p1.proposals.some((x) => x.operationId === op.id), false, "no slot on a machine under maintenance");
    const issue = p1.issues.find((i) => i.operationId === op.id);
    assert.ok(issue, JSON.stringify(p1));
    assert.match(issue.reason, /GR-01 is under planned maintenance/);
    // A preview made before the maintenance started cannot be committed onto the machine either.
    rejected(await commit(p0), 422, /GR-01 is under planned maintenance/);
    assert.equal((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: jc.id } })).scheduleCommittedAt, null, "the refused commit wrote nothing");
    assert.equal((await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: op.id } })).plannedStart, null);

    // One stoppage at a time per machine (round-2 rule): a second start is refused.
    rejected(await call(oee.createDowntime({ machineId: machine.id, category: "PLANNED_MAINTENANCE", isPlanned: true, reason: "Again" }, u.dh)), 409, /overlaps/);

    // Maintenance done = POST /downtime/:id/close.
    ok(await call(oee.closeDowntime(started.id, { actionTaken: "Spindle bearings replaced, ways re-scraped" }, u.pe)));
    rejected(await call(oee.closeDowntime(started.id, {}, u.pe)), 409, /already closed/);
    assert.equal((await oee.machineStates())[machine.id].state, "RUNNING");
    const afterDone = await mm.machineDetail(machine.id);
    assert.equal(afterDone?.state.key, "RUNNING");
    assert.equal(afterDone?.maintenance, null);
    assert.equal(afterDone?.availability.available, true);
    const p2 = await preview();
    assert.ok(p2.proposals.some((x) => x.operationId === op.id && x.machineId === machine.id), JSON.stringify(p2.issues));
    ok(await commit(p2));
    const planned = await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: op.id } });
    assert.ok(planned.plannedStart && planned.plannedEnd, "committed onto the machine once the maintenance is done");
    assert.equal(planned.machineId, machine.id);

    // A retired machine takes no maintenance either (round-2 rule) and stays RETIRED in the state.
    await db.prisma.machine.update({ where: { id: machine.id }, data: { status: "RETIRED" } });
    rejected(await call(oee.createDowntime({ machineId: machine.id, category: "PLANNED_MAINTENANCE", isPlanned: true, reason: "Scrap check" }, u.dh)), 422, /retired/);
    assert.equal((await mm.machineDetail(machine.id))?.state.key, "RETIRED");
  });

  it("route chain: GET /machines/:id is answered by this extension, PUT /machines/:id falls through to masters.ts", async () => {
    const { API_EXTENSIONS } = await import("../src/server/api/ext/index");
    const crm = await import("../src/server/api/crm");
    const machine = await db.prisma.machine.findUniqueOrThrow({ where: { code: "VMC-01" } });
    const path = ["machines", String(machine.id)];
    const url = `http://localhost/api/${path.join("/")}`;
    assert.deepEqual(rbac.resolveRoutePermission("GET", path), { kind: "module", module: "machines", action: "read" });
    assert.deepEqual(rbac.resolveRoutePermission("PUT", path), { kind: "module", module: "machines", action: "write" });
    assert.equal(rbac.resolveRoutePermission("DELETE", path).kind, "unknown", "machines are retired, never deleted");

    // route.ts GET: the first extension (registry order) that answers wins.
    let answered: { name: string; res: Response } | null = null;
    for (const e of API_EXTENSIONS) {
      const res = await e.get?.(new NextRequest(url), path, u.pe);
      if (res) { answered = { name: e.name, res }; break; }
    }
    assert.equal(answered?.name, "machinesMaster");
    assert.equal((await answered!.res.json()).code, "VMC-01");

    // route.ts PUT: no extension takes it, crm passes, then masters.ts updateMaster (machines case) saves.
    for (const e of API_EXTENSIONS) {
      assert.equal((await e.put?.(new NextRequest(url, { method: "PUT" }), path, { capacity: "probe" }, u.staff)) ?? null, null, `${e.name} must not take PUT /machines/:id`);
    }
    assert.equal(await crm.updateCrm("machines", String(machine.id), { capacity: "probe" }, u.staff), null);
    assert.equal((await db.prisma.machine.findUniqueOrThrow({ where: { id: machine.id } })).capacity, machine.capacity, "the pass-through saved nothing");
  });

  it("review fixes: legacy values stay editable, strict installation dates, canonical types, MC numbering, the form payload", async () => {
    // A record saved before round 3: a code outside today's pattern, a name and notes over today's limits.
    const legacy = await db.prisma.machine.create({ data: { code: "VMC#2 (old)", name: "L".repeat(150), notes: "N".repeat(2100) } });
    // A client posting the whole form back: unchanged text is not re-validated, the changed field saves.
    const saved = ok(await update(legacy.id, { code: "VMC#2 (old) ", name: "L".repeat(150), notes: "N".repeat(2100), make: "Fictive Works", model: "" }, u.staff));
    assert.deepEqual(saved.changed, ["make"]);
    rejected(await update(legacy.id, { name: "L".repeat(151) }), 422, /Machine name must be at most 120 characters/);
    rejected(await update(legacy.id, { code: "VMC#3 (old)" }), 422, /Code may use/);
    rejected(await update(legacy.id, { code: " " }), 422, /Code cannot be empty/);
    rejected(await update(legacy.id, { notes: "M".repeat(2001) }), 422, /Notes must be at most 2000 characters/);

    // Installation date: the day only, or a full ISO date-time read as its IST day; trailing text is refused.
    rejected(await create({ name: "Date", installedOn: "2024-03-15xyz" }), 422, /Installed on must be a date/);
    rejected(await create({ name: "Date", installedOn: "15-03-2024" }), 422, /Installed on must be a date/);
    const saw = ok(await create({ name: "Bandsaw BS-260", installedOn: "2024-03-15T20:00:00.000Z", machineType: "  saw " }));
    const sawRow = await db.prisma.machine.findUniqueOrThrow({ where: { id: saw.id } });
    assert.equal(sawRow.installedOn?.toISOString(), "2024-03-16T00:00:00.000Z", "20:00 UTC is 01:30 IST on the 16th");
    assert.equal(sawRow.machineType, "Saw", "a suggested type keeps the suggestion's spelling");
    ok(await update(saw.id, { machineType: "SAW", installedOn: "2024-03-16" }));
    assert.equal((await lastAudit(saw.id, "UPDATE")).details, null, "same type and day: nothing changed");
    const hobber = ok(await create({ name: "Gear hobber", machineType: "Gear hobbing" }));
    assert.equal((await db.prisma.machine.findUniqueOrThrow({ where: { id: hobber.id } })).machineType, "Gear hobbing", "free text stays as typed");

    // MC numbering has no digit cap (a 6-digit cap proposed MC-1000000 again and again).
    await db.prisma.machine.create({ data: { code: "MC-999999", name: "Numbering probe" } });
    assert.equal(ok(await create({ name: "Next one" })).code, "MC-1000000");
    assert.equal(ok(await create({ name: "And the next" })).code, "MC-1000001");

    // The form: validation and the body it sends (edit = changed fields only).
    const form = await import("../src/app/(dashboard)/machines/machineFormLogic");
    const limits = { ...mm.MACHINE_LIMITS, maxHourRate: mm.MAX_HOUR_RATE, earliestInstallDay: mm.EARLIEST_INSTALL_DAY };
    const today = istDay(Date.now());
    const opened = {
      code: "VMC#2 (old)", name: "L".repeat(150), machineType: "", make: "Fictive Works", model: "", serialNo: "", capacity: "",
      hourRate: "", installedOn: "", departmentId: "", workCenterId: "", notes: "N".repeat(2100),
    };
    assert.deepEqual(form.validateMachineForm(opened, "edit", today, limits, opened), {}, "an unchanged legacy code is not re-checked");
    assert.match(form.validateMachineForm({ ...opened, code: "VMC#3" }, "edit", today, limits, opened).code ?? "", /letters, digits/);
    assert.match(form.validateMachineForm({ ...opened, code: "VMC#3" }, "create", today, limits).code ?? "", /letters, digits/);
    assert.equal(form.validateMachineForm({ ...opened, code: "  " }, "edit", today, limits, opened).code, "Code cannot be empty.");
    assert.equal(form.validateMachineForm({ ...opened, code: "" }, "create", today, limits).code, undefined, "a blank code takes the next MC number");
    assert.match(form.validateMachineForm({ ...opened, hourRate: "-1" }, "edit", today, limits, opened).hourRate ?? "", /negative/);
    assert.match(form.validateMachineForm({ ...opened, installedOn: istDay(Date.now() + 2 * DAY_MS) }, "edit", today, limits, opened).installedOn ?? "", /future/);
    assert.deepEqual(form.machineFormPayload("edit", opened, opened), {}, "nothing changed, nothing sent");
    assert.deepEqual(
      form.machineFormPayload("edit", { ...opened, make: " ", capacity: " 300 A ", hourRate: "650.50", departmentId: String(dept.id) }, opened),
      { make: null, capacity: "300 A", hourRate: 650.5, departmentId: dept.id },
    );
    const created = form.machineFormPayload("create", { ...opened, code: " ", hourRate: "12.5" }, opened);
    assert.equal(Object.keys(created).length, 12, "a create sends every field");
    assert.equal(created.code, "");
    assert.equal(created.hourRate, 12.5);
    // The edit body goes through the real PUT on the legacy record.
    const res = ok(await update(legacy.id, form.machineFormPayload("edit", { ...opened, capacity: "300 A", hourRate: "650.5" }, opened)));
    assert.deepEqual([...res.changed].sort(), ["capacity", "hourRate"]);
    const after = await db.prisma.machine.findUniqueOrThrow({ where: { id: legacy.id } });
    assert.equal(after.code, "VMC#2 (old)");
    assert.equal(after.name.length, 150);
    assert.equal(Number(after.hourRate), 650.5);
  });
});
