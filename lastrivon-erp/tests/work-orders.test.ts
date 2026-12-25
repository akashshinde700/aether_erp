import assert from "node:assert/strict";
import { after, it } from "node:test";
import type { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<unknown>): Promise<CallResult> {
  try {
    const response = await promise;
    if (response instanceof Response) return { status: response.status, body: await response.json() };
    return { status: 200, body: response };
  } catch (error) {
    if (error instanceof Response) return { status: error.status, body: await error.json() };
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
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
  return result.body;
}

const fakeReq = new Request("http://localhost/api/x") as unknown as NextRequest;

async function createContext() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const dept = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
  const mk = async (email: string, role: string, extra: Record<string, unknown> = {}): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never, ...extra } });
    return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  };
  const users = {
    admin: await mk("admin@wo.test", "ADMIN"),
    manager: await mk("manager@wo.test", "MANAGER"),
    staff: await mk("staff@wo.test", "STAFF"),
    releaser: await mk("releaser@wo.test", "STAFF"),
    pe: await mk("pe@wo.test", "PROJECT_ENGINEER"),
    dh: await mk("dh@wo.test", "DEPARTMENT_HEAD", { departmentId: dept.id }),
    operator: await mk("op@wo.test", "OPERATOR"),
  };
  await prisma.userGrant.create({ data: { userId: users.releaser.id, grant: "RELEASE_WO" } });
  const company = await prisma.company.create({ data: { name: "Demo Works", gstin: "27AAAAA0000A1Z5" } });
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const wh = {
    rm: await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } }),
    main: await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } }),
  };
  const customer = await prisma.party.create({ data: { code: "C-0001", name: "Demo Pumps", type: "CUSTOMER" } });
  const item = (code: string, data: Record<string, unknown> = {}) =>
    prisma.item.create({ data: { code, name: `${code} name`, uomId: nos.id, ...data } as never });
  const stock = (itemId: number, warehouseId: number, qty: number) =>
    prisma.stockLedger.create({
      data: { itemId, warehouseId, date: new Date(), refType: "OPENING", qtyIn: qty > 0 ? qty : 0, qtyOut: qty < 0 ? -qty : 0, balance: 0 },
    });
  const flags = (data: Record<string, unknown>) => prisma.company.update({ where: { id: company.id }, data });
  const resetFlags = () => flags({
    requireWorkOrderRelease: false, releaseRequiresMaterial: false, releaseRequiresSchedule: false,
    autoIndentOnShortage: false, requireBomApproval: false, requireProjectApproval: false,
  });
  const documents = await import("../src/server/api/documents");
  const actions = await import("../src/server/api/actions");
  const wo = await import("../src/server/api/workOrders");
  const { workOrdersExt } = await import("../src/server/api/ext/workOrders");
  const { jobcardsExt, jobcardReadiness } = await import("../src/server/api/ext/jobcards");
  const release = (id: number, user: SessionUser, body: Record<string, unknown> = {}) =>
    call(workOrdersExt.post!(fakeReq, ["jobcards", String(id), "release"], body, user));
  const unrelease = (id: number, user: SessionUser, body: Record<string, unknown> = {}) =>
    call(workOrdersExt.post!(fakeReq, ["jobcards", String(id), "unrelease"], body, user));
  const status = (id: number, body: Record<string, unknown>, user: SessionUser) =>
    call(actions.runAction("jobcards", id, "status", undefined, body, user));
  return {
    db, prisma, users, dept, company, wh, customer, item, stock, flags, resetFlags,
    documents, actions, wo, workOrdersExt, jobcardsExt, jobcardReadiness, release, unrelease, status,
  };
}

let shared: ReturnType<typeof createContext> | null = null;
after(async () => {
  if (shared) await (await shared).db.cleanup();
});

/** FG = 2 bar + 4 bolts (approved, active) plus an inactive alternate FG BOM (3 bar). */
async function setup(sfx: string) {
  const c = await (shared ??= createContext());
  const { prisma, item } = c;
  const fg = await item(`FG-VALVE${sfx}`, { type: "FINISHED" });
  const bar = await item(`RM-BAR${sfx}`, { purchaseRate: 50 });
  const bolt = await item(`HW-BOLT${sfx}`, { purchaseRate: 2 });
  const bom = await prisma.bom.create({
    data: {
      code: `BOM-VALVE${sfx}`, name: "Valve", finishedItemId: fg.id,
      items: { create: [{ itemId: bar.id, qty: 2, sequence: 1 }, { itemId: bolt.id, qty: 4, sequence: 2 }] },
    },
  });
  const alt = await prisma.bom.create({
    data: { code: `BOM-VALVE-ALT${sfx}`, name: "Valve alternate", finishedItemId: fg.id, isActive: false, items: { create: [{ itemId: bar.id, qty: 3 }] } },
  });
  return { ...c, fg, bar, bolt, bom, alt };
}

/** A DRAFT jobcard through createDoc with two operations (Turning, Drilling). */
async function newJobcard(
  s: Awaited<ReturnType<typeof setup>>,
  user: SessionUser,
  extra: Record<string, unknown> = {},
): Promise<number> {
  const body = {
    itemId: s.fg.id, itemDescription: "Valve bodies", qtyOrdered: 5, bomId: s.bom.id,
    lines: [{ processName: "Turning" }, { processName: "Drilling" }],
    ...extra,
  };
  return ok(await call(s.documents.createDoc("jobcards", body, user))).id as number;
}

it("createDoc jobcards: bomId FK, inactive alternate rule, approval, SO line and project links, duplicate guard, inspectionRequired", async () => {
  const s = await setup("");
  const { prisma, users, documents, flags, resetFlags, bom, alt, fg, bar } = s;
  const create = (body: Record<string, unknown>, user: SessionUser) => call(documents.createDoc("jobcards", body, user));

  // ── MRP convert-make shape (bomId only) stays valid, twice: no duplicate guard without SO line / project ──
  const mrpBody = { itemId: fg.id, itemDescription: "FG-VALVE — Valve", qtyOrdered: 4, priority: "HIGH", startDate: "2026-12-26", endDate: "2026-12-30", bomId: bom.id, remarks: "MRP MRP-26-00001 — planned order" };
  const a = ok(await create(mrpBody, users.staff)).id as number;
  ok(await create(mrpBody, users.staff));
  const jcA = await prisma.jobcard.findUniqueOrThrow({ where: { id: a }, include: { notes: true } });
  assert.equal(jcA.bomId, bom.id, "the BOM is a real FK");
  assert.equal(jcA.projectId, null);
  assert.equal(jcA.salesOrderLineId, null);
  assert.equal(jcA.status, "DRAFT");
  assert.equal(jcA.releasedAt, null);
  const bomNote = jcA.notes.find((n) => n.kind === "BOM");
  assert.ok(bomNote, "the BOM timeline note is kept");
  assert.match(bomNote!.body, /^Planned from BOM BOM-VALVE — Valve \(rev 1\) for 4 unit\(s\)$/);
  const created = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: a, action: "CREATE" } });
  assert.match(String(created.details), /"bom":"BOM-VALVE"/);

  // ── inactive alternate BOM: a reason for staff, implicit for ADMIN / MANAGER ──
  rejected(await create({ ...mrpBody, bomId: alt.id }, users.staff), 422, /^BOM BOM-VALVE-ALT is inactive — give a reason to use this alternate$/);
  rejected(await create({ ...mrpBody, bomId: alt.id, alternateBomReason: "x" }, users.staff), 422, /give a reason/);
  const withReason = ok(await create({ ...mrpBody, bomId: alt.id, alternateBomReason: "Main BOM tooling under repair" }, users.staff)).id as number;
  const altNote = await prisma.jobcardNote.findFirstOrThrow({ where: { jobcardId: withReason, kind: "BOM" } });
  assert.match(altNote.body, /inactive alternate BOM used: Main BOM tooling under repair/);
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: withReason } })).bomId, alt.id);
  const byManager = ok(await create({ ...mrpBody, bomId: alt.id }, users.manager)).id as number;
  assert.match((await prisma.jobcardNote.findFirstOrThrow({ where: { jobcardId: byManager, kind: "BOM" } })).body, /used by a manager/);
  ok(await create({ ...mrpBody, bomId: alt.id }, users.admin));

  // ── item / BOM mismatch keeps the round-1 message; unknown BOM; superseded revision ──
  rejected(await create({ ...mrpBody, itemId: bar.id }, users.staff), 422, /BOM BOM-VALVE is for a different item than this jobcard/);
  rejected(await create({ ...mrpBody, bomId: 99999 }, users.staff), 422, /BOM not found/);
  rejected(await create({ ...mrpBody, bomId: "abc" }, users.staff), 422, /Invalid BOM/);
  const old = await prisma.bom.create({ data: { code: "BOM-VALVE-R0", name: "Valve r0", finishedItemId: fg.id, isActive: false, status: "SUPERSEDED", items: { create: [{ itemId: bar.id, qty: 2 }] } } });
  rejected(await create({ ...mrpBody, bomId: old.id }, users.admin), 422, /superseded/);

  // ── requireBomApproval: only APPROVED BOMs ──
  const draft = await prisma.bom.create({ data: { code: "BOM-VALVE-D", name: "Valve draft", finishedItemId: fg.id, isActive: false, status: "DRAFT", items: { create: [{ itemId: bar.id, qty: 2 }] } } });
  ok(await create({ ...mrpBody, bomId: draft.id }, users.manager)); // flag off: an inactive alternate like any other
  await flags({ requireBomApproval: true });
  rejected(await create({ ...mrpBody, bomId: draft.id }, users.admin), 422, /BOM BOM-VALVE-D is not approved yet \(draft\)/);
  ok(await create(mrpBody, users.staff));
  await resetFlags();

  // ── sales-order line: live order, same item; defaults item and party; duplicate guard ──
  const so = await prisma.salesOrder.create({
    data: {
      number: "SO-T-1", date: new Date(), partyId: s.customer.id, status: "CONFIRMED",
      lines: { create: [{ itemId: fg.id, description: "Valve", qty: 10, rate: 1000 }, { itemId: bar.id, description: "Bar", qty: 3, rate: 60 }] },
    },
    include: { lines: { orderBy: { id: "asc" } } },
  });
  const [fgLine, barLine] = so.lines;
  const soBody = { itemDescription: "Valves for SO-T-1", qtyOrdered: 10, bomId: bom.id, salesOrderLineId: fgLine.id };
  const forSo = ok(await create(soBody, users.staff)).id as number;
  const jcSo = await prisma.jobcard.findUniqueOrThrow({ where: { id: forSo } });
  assert.deepEqual([jcSo.salesOrderLineId, jcSo.itemId, jcSo.partyId, jcSo.bomId], [fgLine.id, fg.id, s.customer.id, bom.id]);
  rejected(await create(soBody, users.staff), 409, /Work order JC-.+ is already open for BOM BOM-VALVE on sales order SO-T-1 — open it, or cancel it first/);
  rejected(await create({ ...soBody, allowDuplicate: true }, users.staff), 409, /already open/); // only a manager may split
  ok(await create({ ...soBody, allowDuplicate: true }, users.manager)); // a split lot, by a manager
  ok(await create({ ...soBody, bomId: undefined }, users.staff)); // no BOM: the guard does not apply
  rejected(await create({ ...soBody, salesOrderLineId: barLine.id, itemId: fg.id }, users.staff), 422, /line is for RM-BAR, not this jobcard's item/);
  rejected(await create({ ...soBody, salesOrderLineId: 99999 }, users.staff), 422, /Sales order line not found/);
  rejected(await create({ ...soBody, salesOrderLineId: "x" }, users.staff), 422, /Invalid sales order line/);
  await prisma.salesOrder.update({ where: { id: so.id }, data: { status: "DRAFT" } });
  rejected(await create({ ...soBody, allowDuplicate: true }, users.admin), 409, /Sales order SO-T-1 is draft — only confirmed or in-process orders take work orders/);
  await prisma.salesOrder.update({ where: { id: so.id }, data: { status: "PROCESSING" } });

  // ── project link: executable project, project number default, project BOM must match ──
  const project = await prisma.project.create({ data: { code: "PRJ-T-1", name: "Pump house", partyId: s.customer.id } });
  const other = await prisma.project.create({ data: { code: "PRJ-T-2", name: "Other site" } });
  const pjBody = { itemId: fg.id, itemDescription: "Valves for the pump house", qtyOrdered: 2, bomId: bom.id, projectId: project.id };
  const forProject = ok(await create(pjBody, users.pe)).id as number;
  const jcP = await prisma.jobcard.findUniqueOrThrow({ where: { id: forProject } });
  assert.deepEqual([jcP.projectId, jcP.projectNumber, jcP.projectEngineerId], [project.id, "PRJ-T-1", users.pe.id]);
  rejected(await create(pjBody, users.pe), 409, /already open for BOM BOM-VALVE on project PRJ-T-1/);
  ok(await create({ ...pjBody, bomId: undefined }, users.pe));
  rejected(await create({ ...pjBody, projectId: 99999 }, users.staff), 404, /Project not found/);
  await prisma.project.update({ where: { id: other.id }, data: { status: "ON_HOLD" } });
  rejected(await create({ ...pjBody, projectId: other.id }, users.staff), 409, /Project PRJ-T-2 is on hold — can't create a work order for it/);
  await prisma.project.update({ where: { id: other.id }, data: { status: "PLANNING" } });
  await flags({ requireProjectApproval: true });
  rejected(await create({ ...pjBody, projectId: other.id }, users.staff), 409, /Project PRJ-T-2 is not approved yet/);
  await resetFlags();
  const pbom = await prisma.bom.create({
    data: { code: "BOM-VALVE-P1", name: "Valve for PRJ-T-1", finishedItemId: fg.id, kind: "PROJECT", projectId: project.id, items: { create: [{ itemId: bar.id, qty: 2 }] } },
  });
  rejected(await create({ ...pjBody, bomId: pbom.id, projectId: other.id }, users.staff), 422, /project BOM of another project/);
  const inferred = ok(await create({ itemId: fg.id, itemDescription: "Inferred", qtyOrdered: 1, bomId: pbom.id }, users.staff)).id as number;
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: inferred } })).projectId, project.id, "a project BOM brings its project");
  // The SO's project wins and must match.
  await prisma.project.update({ where: { id: other.id }, data: { salesOrderId: so.id } });
  rejected(await create({ ...soBody, bomId: undefined, projectId: project.id }, users.staff), 422, /Sales order SO-T-1 belongs to project PRJ-T-2/);
  const fromSo = ok(await create({ ...soBody, bomId: undefined }, users.staff)).id as number;
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: fromSo } })).projectId, other.id);

  // ── inspectionRequired on createDoc operations and on POST /jobcards/:id/operations ──
  const insp = ok(await create({ ...mrpBody, lines: [{ processName: "Turning", inspectionRequired: true }, { processName: "Drilling" }, { processName: "Lapping", inspectionRequired: "true" }] }, users.staff)).id as number;
  const ops = await prisma.jobcardOperation.findMany({ where: { jobcardId: insp }, orderBy: { sequence: "asc" } });
  assert.deepEqual(ops.map((o) => [o.sequence, o.processName, o.inspectionRequired]), [[1, "Turning", true], [2, "Drilling", false], [3, "Lapping", true]]);
  const added = ok(await call(s.jobcardsExt.post!(fakeReq, ["jobcards", String(insp), "operations"], { processName: "Final inspection", inspectionRequired: true }, users.staff)));
  assert.equal(added.inspectionRequired, true);
  const finalOp = await prisma.jobcardOperation.findUniqueOrThrow({ where: { id: added.operationId } });
  assert.deepEqual([finalOp.sequence, finalOp.inspectionRequired], [4, true]);
  const plain = ok(await call(s.jobcardsExt.post!(fakeReq, ["jobcards", String(insp), "operations"], { processName: "Packing" }, users.staff)));
  assert.equal((await prisma.jobcardOperation.findUniqueOrThrow({ where: { id: plain.operationId } })).inspectionRequired, false);
  rejected(await call(s.jobcardsExt.post!(fakeReq, ["jobcards", String(insp), "operations"], { processName: "Odd", inspectionRequired: "maybe" }, users.staff)), 422, /inspectionRequired/);
  assert.equal(await prisma.jobcardOperation.count({ where: { jobcardId: insp } }), 5, "an invalid flag creates nothing");

  // ── Department Heads still cannot create ──
  rejected(await create(mrpBody, users.dh), 403);
});

it("release: grant and blockers, MR with reservations, shortage paths, schedule rule, unrelease", async () => {
  const s = await setup("-R");
  const { prisma, users, flags, resetFlags, release, unrelease, wh, bar, bolt, stock, workOrdersExt } = s;
  await stock(bar.id, wh.rm.id, 30);
  await stock(bolt.id, wh.main.id, 100);

  // ── route rules: jobcards read, the grant is checked in the handler ──
  assert.deepEqual(workOrdersExt.permission!("POST", ["jobcards", "1", "release"]), { kind: "module", module: "jobcards", action: "read" });
  assert.deepEqual(workOrdersExt.permission!("POST", ["jobcards", "1", "unrelease"]), { kind: "module", module: "jobcards", action: "read" });
  assert.deepEqual(workOrdersExt.permission!("GET", ["jobcards", "1", "release-preview"]), { kind: "module", module: "jobcards", action: "read" });
  assert.equal(workOrdersExt.permission!("POST", ["jobcards", "1", "apply-routing"]), undefined);
  assert.equal(workOrdersExt.permission!("POST", ["jobcards", "1", "release", "x"]), undefined);

  // ── no operations ──
  const bare = ok(await call(s.documents.createDoc("jobcards", { itemId: s.fg.id, itemDescription: "No ops", qtyOrdered: 1, bomId: s.bom.id }, users.staff))).id as number;
  rejected(await release(bare, users.admin), 409, /^Add operations or apply the routing first$/);

  // ── the RELEASE_WO grant, DB-fresh ──
  const jc1 = await newJobcard(s, users.staff); // 5 valves: 10 bar + 20 bolts
  rejected(await release(jc1, users.staff), 403, /You need the .+ right/);
  rejected(await release(jc1, users.operator), 403);
  rejected(await release(jc1, users.pe), 403); // not the jobcard's engineer, and no grant
  const preview = await s.wo.workOrderReleaseView(users.releaser, jc1);
  assert.equal(preview.released, false);
  assert.equal(preview.canRelease, true);
  assert.equal(preview.materialPreview, true);
  assert.deepEqual(preview.material.map((l) => [l.itemCode, l.requiredQty, l.freeQty, l.shortQty]), [["RM-BAR-R", 10, 30, 0], ["HW-BOLT-R", 20, 100, 0]]);
  assert.equal((await s.wo.workOrderReleaseView(users.staff, jc1)).canRelease, false);

  const r1 = ok(await release(jc1, users.releaser));
  assert.equal(r1.released, true);
  assert.match(r1.materialRequirement.number, /^MR-\d{2}-\d{5}$/);
  assert.equal(r1.reserved, 30);
  assert.deepEqual(r1.shortages, []);
  const jcRow = await prisma.jobcard.findUniqueOrThrow({ where: { id: jc1 } });
  assert.ok(jcRow.releasedAt);
  assert.equal(jcRow.releasedById, users.releaser.id);
  assert.equal(jcRow.status, "DRAFT", "release does not start the work");
  const mr1 = await prisma.materialRequirement.findUniqueOrThrow({ where: { id: r1.materialRequirement.id }, include: { lines: true } });
  assert.deepEqual([mr1.source, mr1.status, mr1.jobcardId, mr1.bomId, Number(mr1.qty)], ["WO_RELEASE", "OPEN", jc1, s.bom.id, 5]);
  const holds = await prisma.stockReservation.findMany({ where: { refType: "MATERIAL_REQUIREMENT", refId: mr1.id, status: "ACTIVE" } });
  assert.deepEqual(holds.map((h) => Number(h.qty)).sort((x, y) => x - y), [10, 20]);
  assert.equal(await prisma.jobcardNote.count({ where: { jobcardId: jc1, kind: "RELEASE" } }), 1);
  const audited = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: jc1, action: "RELEASE" } });
  assert.equal(audited.userId, users.releaser.id);
  rejected(await release(jc1, users.admin), 409, /already released/);
  const after1 = await s.wo.workOrderReleaseView(users.admin, jc1);
  assert.equal(after1.released, true);
  assert.equal(after1.requirement?.number, mr1.number);
  assert.equal(after1.materialPreview, false);

  // ── flags off: a short release goes ahead with a MATERIAL_SHORT note, no indent ──
  const jc2 = await newJobcard(s, users.staff, { qtyOrdered: 15 }); // 30 bar needed, 20 free
  const r2 = ok(await release(jc2, users.admin));
  assert.deepEqual(r2.shortages.map((l: Json) => [l.itemCode, l.shortQty]), [["RM-BAR-R", 10]]);
  assert.equal(r2.requisition, null);
  const shortNote = await prisma.jobcardNote.findFirstOrThrow({ where: { jobcardId: jc2, kind: "MATERIAL_SHORT" } });
  assert.match(shortNote.body, /RM-BAR-R short 10/);
  assert.equal(await prisma.purchaseRequisition.count({ where: { jobcardId: jc2 } }), 0);

  // ── releaseRequiresMaterial without auto-indent: 409 with the shortages, nothing kept ──
  await flags({ releaseRequiresMaterial: true });
  const jc3 = await newJobcard(s, users.staff, { qtyOrdered: 2 }); // 4 bar, none free
  const mrsBefore = await prisma.materialRequirement.count();
  const refused = rejected(await release(jc3, users.admin), 409, /^Material is short — release refused: RM-BAR-R short 4/);
  assert.deepEqual(refused.shortages.map((l: Json) => [l.itemCode, l.shortQty]), [["RM-BAR-R", 4]]);
  assert.equal(await prisma.materialRequirement.count(), mrsBefore, "the refused release rolled back");
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: jc3 } })).releasedAt, null);

  // ── … with autoIndentOnShortage: 409 + indent; MR and its reservations kept; a retry reuses both ──
  await flags({ releaseRequiresMaterial: true, autoIndentOnShortage: true });
  const refused2 = rejected(await release(jc3, users.admin), 409, /shortage indent REQ-\d{2}-\d{5} raised/);
  assert.ok(refused2.requisitionId);
  assert.ok(refused2.materialRequirementId);
  const indent = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: refused2.requisitionId }, include: { lines: true } });
  assert.deepEqual([indent.source, indent.status, indent.jobcardId, indent.materialRequirementId], ["MR_SHORTAGE", "PENDING_APPROVAL", jc3, refused2.materialRequirementId]);
  assert.deepEqual(indent.lines.map((l) => [l.itemId, Number(l.qty)]), [[bar.id, 4]]);
  assert.equal(await prisma.stockReservation.count({ where: { refType: "MATERIAL_REQUIREMENT", refId: refused2.materialRequirementId, status: "ACTIVE" } }), 1, "the bolts stay reserved");
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: jc3 } })).releasedAt, null);
  const refused3 = rejected(await release(jc3, users.admin), 409, /shortage indent .+ is open/);
  assert.equal(refused3.requisitionId, refused2.requisitionId, "no second indent");
  assert.equal(refused3.materialRequirementId, refused2.materialRequirementId, "the open MR is reused");
  // Stock arrives: the retry releases on the same MR.
  await stock(bar.id, wh.rm.id, 4);
  const r3 = ok(await release(jc3, users.admin));
  assert.equal(r3.materialRequirement.id, refused2.materialRequirementId);
  assert.deepEqual(r3.shortages, []);

  // ── auto-indent while material is not required: released, note and indent ──
  await flags({ releaseRequiresMaterial: false, autoIndentOnShortage: true });
  const jc4 = await newJobcard(s, users.staff, { qtyOrdered: 1 }); // 2 bar, none free
  const r4 = ok(await release(jc4, users.admin));
  assert.ok(r4.requisition?.number);
  assert.equal(r4.requisition.created, true);
  assert.equal(await prisma.jobcardNote.count({ where: { jobcardId: jc4, kind: "MATERIAL_SHORT" } }), 1);
  await resetFlags();

  // ── releaseRequiresSchedule: every operation needs planned dates ──
  await flags({ releaseRequiresSchedule: true });
  const jc5 = await newJobcard(s, users.staff, { qtyOrdered: 1, bomId: undefined });
  rejected(await release(jc5, users.admin), 409, /^Schedule every operation first — no planned start\/end on operation 1 \(Turning\), 2 \(Drilling\)$/);
  await prisma.jobcardOperation.updateMany({ where: { jobcardId: jc5 }, data: { plannedStart: new Date(), plannedEnd: new Date(Date.now() + 3_600_000) } });
  const r5 = ok(await release(jc5, users.admin));
  assert.equal(r5.materialRequirement, null, "no BOM, no material planned");
  await resetFlags();

  // ── BOM approval and project state at release ──
  const jc6 = await newJobcard(s, users.staff, { qtyOrdered: 1 });
  await prisma.bom.update({ where: { id: s.bom.id }, data: { status: "UNDER_REVIEW" } });
  await flags({ requireBomApproval: true });
  rejected(await release(jc6, users.admin), 409, /BOM BOM-VALVE-R is not approved \(under review\) — approve it before releasing/);
  await resetFlags();
  await prisma.bom.update({ where: { id: s.bom.id }, data: { status: "APPROVED" } });
  const project = await prisma.project.create({ data: { code: "PRJ-R-1", name: "Release site" } });
  const jc7 = await newJobcard(s, users.staff, { qtyOrdered: 1, bomId: undefined, projectId: project.id });
  await prisma.project.update({ where: { id: project.id }, data: { status: "ON_HOLD" } });
  rejected(await release(jc7, users.admin), 409, /Project PRJ-R-1 is on hold — can't release a work order for it/);
  await prisma.project.update({ where: { id: project.id }, data: { status: "ACTIVE" } });
  ok(await release(jc7, users.admin));

  // ── status gates on release ──
  const jc8 = await newJobcard(s, users.staff, { qtyOrdered: 1, bomId: undefined });
  await prisma.jobcard.update({ where: { id: jc8 }, data: { status: "ON_HOLD" } });
  rejected(await release(jc8, users.admin), 409, /on hold — move it back to Draft/);
  await prisma.jobcard.update({ where: { id: jc8 }, data: { status: "IN_PROGRESS" } });
  rejected(await release(jc8, users.admin), 409, /already in progress — it counts as released/);

  // ── unrelease: reason, nothing started, then the MR is cancelled and holds are released ──
  rejected(await unrelease(jc1, users.staff, { reason: "Wrong lot" }), 403, /right/);
  rejected(await unrelease(jc1, users.admin, { reason: "" }), 422, /Give a reason for unreleasing the work order/);
  rejected(await unrelease(jc6, users.admin, { reason: "Not released" }), 409, /is not released/);
  const opJc2 = await prisma.jobcardOperation.findFirstOrThrow({ where: { jobcardId: jc2 }, orderBy: { sequence: "asc" } });
  await prisma.jobcardOperation.update({ where: { id: opJc2.id }, data: { status: "IN_PROGRESS", startedAt: new Date() } });
  rejected(await unrelease(jc2, users.admin, { reason: "Change of plan" }), 409, /Operation 1 \(Turning\) has started/);
  const slip = await prisma.issueSlip.create({ data: { number: "IS-R-1", date: new Date(), warehouseId: wh.rm.id, bay: "BAY-01", jobcardId: jc4 } });
  rejected(await unrelease(jc4, users.admin, { reason: "Change of plan" }), 409, /Material was issued on IS-R-1/);
  await prisma.issueSlip.update({ where: { id: slip.id }, data: { status: "CANCELLED" } });
  const un = ok(await unrelease(jc1, users.releaser, { reason: "Customer moved the delivery" }));
  assert.deepEqual(un.materialRequirementsCancelled, [mr1.number]);
  const jc1After = await prisma.jobcard.findUniqueOrThrow({ where: { id: jc1 } });
  assert.deepEqual([jc1After.releasedAt, jc1After.releasedById, jc1After.status], [null, null, "DRAFT"]);
  assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: mr1.id } })).status, "CANCELLED");
  assert.equal(await prisma.stockReservation.count({ where: { refType: "MATERIAL_REQUIREMENT", refId: mr1.id, status: "ACTIVE" } }), 0);
  assert.equal(await prisma.jobcardNote.count({ where: { jobcardId: jc1, kind: "UNRELEASE" } }), 1);
  assert.ok(await prisma.auditLog.findFirst({ where: { entity: "Jobcard", entityId: jc1, action: "UNRELEASE" } }));
  // Released again later: a fresh MR.
  const again = ok(await release(jc1, users.admin));
  assert.notEqual(again.materialRequirement.id, mr1.id);
});

it("requireWorkOrderRelease gates operation start, progress and status; running jobcards are grandfathered", async () => {
  const s = await setup("-G");
  const { prisma, users, actions, flags, resetFlags, release, status, wo, jobcardReadiness } = s;
  const opStart = (jcId: number, opId: number, user: SessionUser) => call(actions.runOperationStatus(jcId, opId, { status: "IN_PROGRESS" }, user));
  const progress = (jcId: number, body: Record<string, unknown>, user: SessionUser) => call(actions.runAction("jobcards", jcId, "progress", undefined, body, user));
  const firstOp = async (jcId: number) => (await prisma.jobcardOperation.findFirstOrThrow({ where: { jobcardId: jcId }, orderBy: { sequence: "asc" } })).id;

  // ── flag off: legacy behaviour, no release needed ──
  const legacy = await newJobcard(s, users.staff, { bomId: undefined });
  ok(await opStart(legacy, await firstOp(legacy), users.admin));
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: legacy } })).status, "IN_PROGRESS");
  const legacy2 = await newJobcard(s, users.staff, { bomId: undefined });
  ok(await status(legacy2, { status: "IN_PROGRESS" }, users.staff));
  const offReadiness = await jobcardReadiness(prisma, legacy2);
  assert.equal(offReadiness.items.some((i) => i.key === "released"), false, "no release row with the flag off");

  // ── flag on: an unreleased DRAFT jobcard cannot start ──
  await flags({ requireWorkOrderRelease: true });
  const jc = await newJobcard(s, users.staff, { bomId: undefined });
  const opId = await firstOp(jc);
  rejected(await opStart(jc, opId, users.admin), 409, /^Release the work order first: JC-.+ is not released yet, so you can't start its operations$/);
  rejected(await status(jc, { status: "IN_PROGRESS" }, users.admin), 409, /Release the work order first/);
  rejected(await progress(jc, { workStatus: "IN_PROGRESS" }, users.admin), 409, /Release the work order first/);
  rejected(await progress(jc, { workStatus: "TESTING" }, users.admin), 409, /Release the work order first/);
  const { effectiveChecklist } = await import("../src/lib/checklist");
  ok(await progress(jc, { checklist: effectiveChecklist(null).map((row, i) => ({ ...row, done: i === 0 })) }, users.admin)); // checklist only
  ok(await status(jc, { status: "ON_HOLD" }, users.admin)); // pausing is not starting
  rejected(await status(jc, { status: "IN_PROGRESS" }, users.admin), 409, /Release the work order first/);
  ok(await status(jc, { status: "DRAFT" }, users.admin));
  const ready = await jobcardReadiness(prisma, jc);
  const releasedRow = ready.items.find((i) => i.key === "released");
  assert.ok(releasedRow && releasedRow.blocking && !releasedRow.ok);
  assert.equal(ready.items[1].key, "released", "the release row comes right after the status row");
  await assert.rejects(wo.assertWorkOrderReleasedById(prisma, jc, "issue material"), (e: Error & { status?: number }) => e.status === 409 && /can't issue material/.test(e.message));

  // ── released: everything opens ──
  ok(await release(jc, users.admin));
  ok(await opStart(jc, opId, users.admin));
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: jc } })).status, "IN_PROGRESS");
  await wo.assertWorkOrderReleasedById(prisma, jc);
  assert.equal((await jobcardReadiness(prisma, jc)).items.find((i) => i.key === "released")?.ok, true);

  // ── grandfathered: already IN_PROGRESS, or ON_HOLD after work started ──
  const running = await newJobcard(s, users.staff, { bomId: undefined });
  await prisma.jobcard.update({ where: { id: running }, data: { status: "IN_PROGRESS" } });
  const runningOps = await prisma.jobcardOperation.findMany({ where: { jobcardId: running }, orderBy: { sequence: "asc" } });
  ok(await opStart(running, runningOps[1].id, users.admin));
  ok(await progress(running, { workStatus: "IN_PROGRESS" }, users.admin));
  ok(await status(running, { status: "ON_HOLD" }, users.admin));
  ok(await status(running, { status: "IN_PROGRESS" }, users.admin));
  const view = await wo.workOrderReleaseView(users.admin, running);
  assert.deepEqual([view.released, view.grandfathered], [true, true]);
  const pausedFresh = await newJobcard(s, users.staff, { bomId: undefined });
  await prisma.jobcard.update({ where: { id: pausedFresh }, data: { status: "ON_HOLD" } });
  rejected(await status(pausedFresh, { status: "IN_PROGRESS" }, users.admin), 409, /Release the work order first/);
  await resetFlags();
  ok(await status(pausedFresh, { status: "IN_PROGRESS" }, users.admin)); // flag off again: legacy
});

it("cancel guard: reason, finished work blocks, MR and reservations released, CANCELLED is terminal", async () => {
  const s = await setup("-C");
  const { prisma, users, status, release, stock, wh, bar, bolt } = s;
  await stock(bar.id, wh.rm.id, 50);
  await stock(bolt.id, wh.main.id, 100);
  const { reserve } = await import("../src/lib/reservations");

  const jc = await newJobcard(s, users.staff);
  const r = ok(await release(jc, users.admin));
  // A JOBCARD-ref hold too (e.g. kept for the job by stores).
  await prisma.$transaction((tx) => reserve(tx, { itemId: bar.id, warehouseId: wh.rm.id, qty: 5, refType: "JOBCARD", refId: jc, allowShort: true }, users.admin));
  assert.equal(await prisma.stockReservation.count({ where: { refType: "JOBCARD", refId: jc, status: "ACTIVE" } }), 1);

  rejected(await status(jc, { status: "CANCELLED" }, users.staff), 422, /Give a reason for cancelling the jobcard/);
  rejected(await status(jc, { status: "CANCELLED", cancelReason: "no" }, users.staff), 422, /at least 3 characters/);
  rejected(await status(jc, { status: "CANCELLED", cancelReason: "Customer withdrew" }, users.operator), 403);
  rejected(await status(jc, { status: "CANCELLED", cancelReason: "Customer withdrew" }, users.dh), 403);

  // Live issue slip and batch block; a completed operation blocks.
  const slip = await prisma.issueSlip.create({ data: { number: "IS-C-1", date: new Date(), warehouseId: wh.rm.id, bay: "BAY-02", jobcardId: jc } });
  rejected(await status(jc, { status: "CANCELLED", cancelReason: "Customer withdrew" }, users.staff), 409, /Issue slip IS-C-1 is live/);
  await prisma.issueSlip.update({ where: { id: slip.id }, data: { status: "CANCELLED" } });
  const batch = await prisma.productionBatch.create({ data: { number: "PB-C-1", date: new Date(), jobcardId: jc, itemId: s.fg.id, qtyPlanned: 1 } });
  rejected(await status(jc, { status: "CANCELLED", cancelReason: "Customer withdrew" }, users.staff), 409, /Production batch PB-C-1 exists/);
  await prisma.productionBatch.update({ where: { id: batch.id }, data: { status: "CANCELLED" } });
  const done = await newJobcard(s, users.staff, { bomId: undefined });
  await prisma.jobcardOperation.updateMany({ where: { jobcardId: done, sequence: 2 }, data: { status: "COMPLETED", completedAt: new Date() } });
  rejected(await status(done, { status: "CANCELLED", reason: "Customer withdrew" }, users.staff), 409, /Operation 2 \(Drilling\) is completed/);

  // ── cancel ──
  const res = ok(await status(jc, { status: "CANCELLED", cancelReason: "Customer withdrew the order" }, users.staff));
  assert.deepEqual(res.materialRequirementsCancelled, [r.materialRequirement.number]);
  const row = await prisma.jobcard.findUniqueOrThrow({ where: { id: jc } });
  assert.equal(row.status, "CANCELLED");
  assert.equal(row.cancelReason, "Customer withdrew the order");
  assert.ok(row.cancelledAt);
  assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: r.materialRequirement.id } })).status, "CANCELLED");
  assert.equal(await prisma.stockReservation.count({ where: { OR: [{ refType: "JOBCARD", refId: jc }, { refType: "MATERIAL_REQUIREMENT", refId: r.materialRequirement.id }], status: "ACTIVE" } }), 0);
  assert.equal(await prisma.jobcardNote.count({ where: { jobcardId: jc, kind: "CANCEL" } }), 1);
  const auditRow = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: jc, action: "CANCEL" } });
  assert.match(String(auditRow.details), /Customer withdrew the order/);

  // ── terminal ──
  rejected(await status(jc, { status: "DRAFT" }, users.admin), 409, /cancelled — create a new jobcard instead of reopening it/);
  rejected(await status(jc, { status: "CANCELLED", cancelReason: "Again please" }, users.admin), 409, /already cancelled/);
  rejected(await release(jc, users.admin), 409, /cancelled — it cannot be released/);

  // A DRAFT jobcard without MR cancels cleanly too, and the activity timeline titles the note.
  const plain = await newJobcard(s, users.staff, { bomId: undefined });
  ok(await status(plain, { status: "CANCELLED", reason: "Duplicate entry" }, users.manager));
  const { jobcardActivity } = await import("../src/server/api/ext/jobcards");
  const activity = await jobcardActivity(users.admin, plain, "note");
  assert.ok(activity.some((a) => a.title === "Jobcard cancelled" && a.detail === "Cancelled: Duplicate entry"));
});

it("review fixes: project-BOM orders skip the duplicate guard, SO customer must match, release credits earlier issues, cancel waits for vendor work", async () => {
  const s = await setup("-F");
  const { prisma, users, documents, flags, resetFlags, release, status, stock, wh, bom, fg, bar, bolt } = s;
  const create = (body: Record<string, unknown>, user: SessionUser) => call(documents.createDoc("jobcards", body, user));

  // ── MRP convert-make on a project BOM (bomId only): the project comes along, the guard does not ──
  const project = await prisma.project.create({ data: { code: "PRJ-F-1", name: "Fix site", partyId: s.customer.id } });
  const pbom = await prisma.bom.create({
    data: { code: "BOM-VALVE-PF", name: "Valve for PRJ-F-1", finishedItemId: fg.id, kind: "PROJECT", projectId: project.id, items: { create: [{ itemId: bar.id, qty: 2 }] } },
  });
  const mrpBody = { itemId: fg.id, itemDescription: "FG-VALVE-F — planned", qtyOrdered: 3, bomId: pbom.id, remarks: "MRP MRP-26-00009 — planned order" };
  const p1 = ok(await create(mrpBody, users.staff)).id as number;
  const p2 = ok(await create(mrpBody, users.staff)).id as number;
  for (const id of [p1, p2]) {
    assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id } })).projectId, project.id, "the project BOM still brings its project");
  }
  // Naming the project in the body arms the guard.
  rejected(await create({ ...mrpBody, projectId: project.id }, users.staff), 409, /already open for BOM BOM-VALVE-PF on project PRJ-F-1/);

  // ── a sales-order line: the jobcard's customer is the order's customer ──
  const otherCustomer = await prisma.party.create({ data: { code: "C-F-2", name: "Other Pumps", type: "CUSTOMER" } });
  const so = await prisma.salesOrder.create({
    data: { number: "SO-F-1", date: new Date(), partyId: s.customer.id, status: "CONFIRMED", lines: { create: [{ itemId: fg.id, description: "Valve", qty: 4, rate: 1000 }] } },
    include: { lines: true },
  });
  const soBody = { itemDescription: "Valves for SO-F-1", qtyOrdered: 4, salesOrderLineId: so.lines[0].id };
  rejected(await create({ ...soBody, partyId: otherCustomer.id }, users.staff), 422, /^Sales order SO-F-1 is for another customer — the jobcard's customer must be the order's customer$/);
  const same = ok(await create({ ...soBody, partyId: s.customer.id }, users.staff)).id as number;
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: same } })).partyId, s.customer.id);

  // ── release of a DRAFT jobcard that already has material on a live slip: no double reservation ──
  await stock(bar.id, wh.rm.id, 40);
  await stock(bolt.id, wh.main.id, 100);
  const jc = await newJobcard(s, users.staff); // 5 valves: 10 bar + 20 bolts
  const slip = await prisma.issueSlip.create({
    data: {
      number: "IS-F-1", date: new Date(), warehouseId: wh.rm.id, bay: "BAY-01", jobcardId: jc,
      lines: { create: [{ itemId: bar.id, qty: 12, qtyReturned: 2 }, { itemId: bolt.id, qty: 5 }] },
    },
  });
  await prisma.issueSlip.create({
    data: { number: "IS-F-0", date: new Date(), warehouseId: wh.rm.id, bay: "BAY-01", jobcardId: jc, status: "CANCELLED", lines: { create: [{ itemId: bar.id, qty: 50 }] } },
  });
  const r = ok(await release(jc, users.admin));
  assert.equal(r.reserved, 15, "only the 15 bolts still to issue are reserved");
  assert.deepEqual(r.shortages, []);
  const mr = await prisma.materialRequirement.findUniqueOrThrow({ where: { id: r.materialRequirement.id }, include: { lines: { orderBy: { id: "asc" } } } });
  assert.equal(mr.status, "PARTIALLY_ISSUED");
  assert.deepEqual(mr.lines.map((l) => [l.itemId, Number(l.requiredQty), Number(l.issuedQty)]), [[bar.id, 10, 10], [bolt.id, 20, 5]]);
  assert.equal(await prisma.stockReservation.count({ where: { refType: "MATERIAL_REQUIREMENT", refId: mr.id, itemId: bar.id, status: "ACTIVE" } }), 0, "the bar is already at the bay");
  assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: slip.id } })).materialRequirementId, mr.id, "the earlier slip is linked to the MR");
  const relAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: jc, action: "RELEASE" } });
  assert.match(String(relAudit.details), /"linesIssuedBeforeRelease":2/);
  // Fully issued before release: the MR is ISSUED and nothing is reserved (no 409 from the reserve step).
  const jcFull = await newJobcard(s, users.staff, { qtyOrdered: 1 }); // 2 bar + 4 bolts
  await prisma.issueSlip.create({
    data: { number: "IS-F-2", date: new Date(), warehouseId: wh.rm.id, bay: "BAY-01", jobcardId: jcFull, lines: { create: [{ itemId: bar.id, qty: 2 }, { itemId: bolt.id, qty: 4 }] } },
  });
  const rFull = ok(await release(jcFull, users.admin));
  assert.deepEqual([rFull.released, rFull.reserved, rFull.shortages], [true, 0, []]);
  assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: rFull.materialRequirement.id } })).status, "ISSUED");

  // ── cancel: an open vendor work order blocks; a consumed slip says so ──
  const vendor = await prisma.party.create({ data: { code: "S-F-1", name: "Plating vendor", type: "SUPPLIER" } });
  const jcV = await newJobcard(s, users.staff, { bomId: undefined });
  const vwo = await prisma.vendorWorkOrder.create({ data: { number: "VWO-F-1", date: new Date(), partyId: vendor.id, jobcardId: jcV } });
  rejected(await status(jcV, { status: "CANCELLED", cancelReason: "Customer withdrew" }, users.staff), 409, /^Vendor work order VWO-F-1 is draft — complete or cancel it first$/);
  await prisma.vendorWorkOrder.update({ where: { id: vwo.id }, data: { status: "ISSUED" } });
  rejected(await status(jcV, { status: "CANCELLED", cancelReason: "Customer withdrew" }, users.staff), 409, /VWO-F-1 is issued/);
  await prisma.vendorWorkOrder.update({ where: { id: vwo.id }, data: { status: "CANCELLED" } });
  ok(await status(jcV, { status: "CANCELLED", cancelReason: "Customer withdrew" }, users.staff));
  const jcS = await newJobcard(s, users.staff, { bomId: undefined });
  await prisma.issueSlip.create({ data: { number: "IS-F-3", date: new Date(), warehouseId: wh.rm.id, bay: "BAY-02", jobcardId: jcS, status: "CONSUMED" } });
  rejected(await status(jcS, { status: "CANCELLED", cancelReason: "Customer withdrew" }, users.staff), 409, /^Material on issue slip IS-F-3 was consumed/);

  // ── release on a superseded BOM (approval rule on): the message says so, not "approve it" ──
  const jcB = await newJobcard(s, users.staff, { qtyOrdered: 1 });
  await prisma.bom.update({ where: { id: bom.id }, data: { status: "SUPERSEDED" } });
  await flags({ requireBomApproval: true });
  rejected(await release(jcB, users.admin), 409, /^BOM BOM-VALVE-F was superseded by a newer revision/);
  await resetFlags();
  await prisma.bom.update({ where: { id: bom.id }, data: { status: "APPROVED" } });
});
