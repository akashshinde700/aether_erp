import assert from "node:assert/strict";
import { after, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// Round 3 follow-ups (server): delivery challans and stock reservations, work-order release with the
// item's routing (logic spec #56), and the session user reaching the fulfilment / billing loaders.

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
const json = (v: unknown): Json => JSON.parse(JSON.stringify(v));

const fakeReq = new Request("http://localhost/api/x") as unknown as NextRequest;

async function createContext() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const dept = await prisma.department.create({ data: { code: "MCH-F", name: "Machining" } });
  const mk = async (email: string, role: string, extra: Record<string, unknown> = {}): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never, ...extra } });
    return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  };
  const users = {
    admin: await mk("admin@followups.test", "ADMIN"),
    staff: await mk("staff@followups.test", "STAFF"),
    releaser: await mk("releaser@followups.test", "STAFF"),
    pe: await mk("pe@followups.test", "PROJECT_ENGINEER"),
    peG: await mk("pe-grant@followups.test", "PROJECT_ENGINEER"),
    dh: await mk("dh@followups.test", "DEPARTMENT_HEAD", { departmentId: dept.id }),
    operator: await mk("op@followups.test", "OPERATOR"),
  };
  for (const u of [users.releaser, users.peG]) await prisma.userGrant.create({ data: { userId: u.id, grant: "RELEASE_WO" } });
  for (const [code, name, type] of [
    ["1100", "Debtors", "ASSET"], ["1300", "Stock", "ASSET"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
    ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"], ["5000", "Expenses", "EXPENSE"],
  ] as const) await prisma.account.create({ data: { code, name, type } });
  const company = await prisma.company.create({ data: { name: "Demo Forge Works", gstin: "27AAAAA0000A1Z5", stateCode: 27, city: "Pune" } });
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const wh = {
    main: await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } }),
    rm: await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } }),
    fg: await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } }),
    bay: await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } }),
  };
  const customer = await prisma.party.create({ data: { code: "C-F-1", name: "Demo Pumps", type: "CUSTOMER", stateCode: 27, city: "Pune" } });
  const customer2 = await prisma.party.create({ data: { code: "C-F-2", name: "Demo Valves", type: "CUSTOMER", stateCode: 27, city: "Nashik" } });
  const jobWorker = await prisma.party.create({ data: { code: "S-F-1", name: "Demo Job Works", type: "SUPPLIER", stateCode: 27, city: "Chakan" } });
  const item = (code: string, data: Record<string, unknown> = {}) =>
    prisma.item.create({ data: { code, name: `${code} name`, uomId: nos.id, ...data } as never });
  const { postMovement } = await import("../src/lib/stock");
  const past = new Date(Date.now() - 30 * 86_400_000);
  const opening = (itemId: number, warehouseId: number, qty: number) =>
    postMovement({ itemId, warehouseId, date: past, refType: "OPENING", qtyIn: qty }, prisma);
  const flags = (data: Record<string, unknown>) => prisma.company.update({ where: { id: company.id }, data });
  const resetFlags = () => flags({
    requireWorkOrderRelease: false, releaseRequiresMaterial: false, releaseRequiresSchedule: false,
    autoIndentOnShortage: false, requireBomApproval: false, requireProjectApproval: false,
  });
  const documents = await import("../src/server/api/documents");
  const actions = await import("../src/server/api/actions");
  const wo = await import("../src/server/api/workOrders");
  const { workOrdersExt } = await import("../src/server/api/ext/workOrders");
  const release = (id: number, user: SessionUser, body: Record<string, unknown> = {}) =>
    call(workOrdersExt.post!(fakeReq, ["jobcards", String(id), "release"], body, user));
  return { db, prisma, dept, users, company, wh, customer, customer2, jobWorker, item, opening, flags, resetFlags, documents, actions, wo, release };
}

// One migrated database per file (src/lib/db.ts binds its client at first import); each test uses its own items.
let shared: ReturnType<typeof createContext> | null = null;
const setup = () => (shared ??= createContext());
after(async () => {
  if (shared) await (await shared).db.cleanup();
});

it("delivery challans: stock reserved for another document cannot leave; the challan's own holds and free stock can", async () => {
  const c = await setup();
  const { prisma, users, wh, item, opening, documents, release, customer, customer2, jobWorker } = c;
  const dlc = await import("../src/server/api/deliveryChallans");
  const { reserve } = await import("../src/lib/reservations");
  const { currentBalance } = await import("../src/lib/stock");
  const { businessDay, todayISO } = await import("../src/lib/format");
  const today = todayISO();
  const returnBy = new Date(businessDay().getTime() + 10 * 86_400_000).toISOString().slice(0, 10);

  const bar = await item("RM-BAR-D", { type: "RAW_MATERIAL", purchaseRate: 100, gstRate: 18, hsnCode: "7228" });
  const plate = await item("RM-PLATE-D", { type: "RAW_MATERIAL", purchaseRate: 50, gstRate: 18, hsnCode: "7208" });
  const shaft = await item("FG-SHAFT-D", { type: "FINISHED", saleRate: 500, purchaseRate: 200, gstRate: 18, hsnCode: "8483" });
  await opening(bar.id, wh.main.id, 20);
  await opening(plate.id, wh.main.id, 5);
  await opening(shaft.id, wh.fg.id, 8);

  const create = (body: Record<string, unknown>) => call(dlc.createDeliveryChallan(body, users.staff));
  const act = (id: number, action: string, body: Record<string, unknown> = {}) => call(dlc.deliveryChallanAction(id, action, body, users.staff));
  const jobWork = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
    partyId: jobWorker.id, date: today, challanType: "RETURNABLE", purpose: "JOB_WORK", expectedReturnDate: returnBy, warehouseId: wh.main.id, lines, ...extra,
  });
  const statusOf = async (id: number) => (await prisma.deliveryChallan.findUniqueOrThrow({ where: { id } })).status;
  const moves = (id: number) => prisma.stockLedger.count({ where: { refType: "DLC", refId: id } });
  const balance = (itemId: number, warehouseId: number) => currentBalance(itemId, warehouseId, prisma);

  // ── nothing reserved for the item: unchanged — the stock posting alone decides ──
  const plates = ok(await create(jobWork([{ itemId: plate.id, qty: 5 }], { issueNow: true })));
  assert.equal(await statusOf(plates.id), "ISSUED");
  rejected(await create(jobWork([{ itemId: plate.id, qty: 1 }], { issueNow: true })), 409, /^Insufficient stock for RM-PLATE-D/);

  // ── a released work order's material requirement holds 6 bars ──
  const bom = await prisma.bom.create({ data: { code: "BOM-SHAFT-D", name: "Shaft", finishedItemId: shaft.id, items: { create: [{ itemId: bar.id, qty: 2, sequence: 1 }] } } });
  const woId = ok(await call(documents.createDoc("jobcards", {
    itemId: shaft.id, itemDescription: "Shafts for the pump order", qtyOrdered: 3, bomId: bom.id, lines: [{ processName: "Turning" }],
  }, users.staff))).id as number;
  const released = ok(await release(woId, users.admin));
  assert.equal(released.reserved, 6);
  const mrNo: string = released.materialRequirement.number;
  const heldFor = new RegExp(`\\(6 reserved for ${mrNo}\\)$`);

  // A returnable challan (issued at once) is refused and nothing is kept.
  const challansBefore = await prisma.deliveryChallan.count();
  rejected(await create(jobWork([{ itemId: bar.id, qty: 15 }], { issueNow: true })), 409, new RegExp(`^Only 14 of RM-BAR-D is available to promise in WH-MAIN ${heldFor.source}`));
  assert.equal(await prisma.deliveryChallan.count(), challansBefore, "the refused challan rolled back");
  assert.equal(await balance(bar.id, wh.main.id), 20);
  // A draft, then Issue: refused; the draft stays a draft and no stock moved.
  const draft = ok(await create(jobWork([{ itemId: bar.id, qty: 10 }, { itemId: bar.id, qty: 5 }]))); // two lines of one item add up
  rejected(await act(draft.id, "issue"), 409, /^Only 14 of RM-BAR-D is available to promise in WH-MAIN \(6 reserved for MR-\d{2}-\d{5}\)$/);
  assert.equal(await statusOf(draft.id), "DRAFT");
  assert.equal(await moves(draft.id), 0);
  // Within the free stock it goes.
  ok(await call(dlc.updateDeliveryChallan(draft.id, jobWork([{ itemId: bar.id, qty: 14 }]), users.staff)));
  ok(await act(draft.id, "issue"));
  assert.equal(await statusOf(draft.id), "ISSUED");
  assert.equal(await balance(bar.id, wh.main.id), 6);
  rejected(await create(jobWork([{ itemId: bar.id, qty: 1 }], { issueNow: true })), 409, /^Only 0 of RM-BAR-D is available to promise in WH-MAIN \(6 reserved for MR-/);
  // The work order's own challan (bars to the job worker for it): its requirement's holds are its own.
  const forWo = ok(await create(jobWork([{ itemId: bar.id, qty: 6 }], { issueNow: true, jobcardId: woId })));
  assert.equal(await statusOf(forWo.id), "ISSUED");
  assert.equal(await balance(bar.id, wh.main.id), 0);

  // ── non-returnable: another order's hold on finished goods ──
  const so = await prisma.salesOrder.create({
    data: { number: "SO-D-1", date: new Date(), partyId: customer.id, status: "CONFIRMED", lines: { create: [{ itemId: shaft.id, description: "Shaft", qty: 10, rate: 500 }] } },
    include: { lines: true },
  });
  await prisma.$transaction((tx) => reserve(tx, { itemId: shaft.id, warehouseId: wh.fg.id, qty: 5, refType: "SALES_ORDER", refId: so.id }, users.admin));
  const supply = (qty: number) => ({ partyId: customer2.id, date: today, challanType: "NON_RETURNABLE", purpose: "SUPPLY", warehouseId: wh.fg.id, issueNow: true, lines: [{ itemId: shaft.id, qty }] });
  const journalsBefore = await prisma.journalEntry.count();
  rejected(await create(supply(4)), 409, /^Only 3 of FG-SHAFT-D is available to promise in WH-FG \(5 reserved for SO-D-1\)$/);
  assert.equal(await prisma.journalEntry.count(), journalsBefore, "no cost journal for a refused challan");
  assert.equal(await balance(shaft.id, wh.fg.id), 8);
  const sent = ok(await create(supply(3)));
  assert.equal(await statusOf(sent.id), "ISSUED");
  assert.ok((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: sent.id } })).costJournalId, "the cost of the goods sent is booked");
  assert.equal(await balance(shaft.id, wh.fg.id), 5);

  // ── the order's own challan (goods on approval against SO-D-1) uses the order's hold ──
  const approval = ok(await create({
    partyId: customer.id, date: today, challanType: "RETURNABLE", purpose: "APPROVAL", expectedReturnDate: returnBy, warehouseId: wh.fg.id,
    salesOrderId: so.id, issueNow: true, lines: [{ itemId: shaft.id, qty: 2 }],
  }));
  assert.equal(await statusOf(approval.id), "ISSUED");
  assert.equal(Number((await prisma.salesOrderLine.findUniqueOrThrow({ where: { id: so.lines[0].id } })).qtyDispatched), 2, "it counts on the order");
  // … while any other challan is still held off the order's stock.
  rejected(await create({ ...supply(1), challanType: "RETURNABLE", purpose: "EXHIBITION", expectedReturnDate: returnBy }), 409, /^Only 0 of FG-SHAFT-D is available to promise in WH-FG \(5 reserved for SO-D-1\)$/);
});

it("release applies the item's active routing to a jobcard without operations, and still refuses without one", async () => {
  const c = await setup();
  const { prisma, users, dept, wh, item, opening, documents, actions, wo, release, flags, resetFlags } = c;
  const pin = await item("FG-PIN-W", { type: "FINISHED" });
  const rod = await item("RM-ROD-W", { type: "RAW_MATERIAL", purchaseRate: 40 });
  await opening(rod.id, wh.rm.id, 100);
  const bom = await prisma.bom.create({ data: { code: "BOM-PIN-W", name: "Pin", finishedItemId: pin.id, items: { create: [{ itemId: rod.id, qty: 1, sequence: 1 }] } } });
  const lathe = await prisma.workCenter.create({ data: { code: "WC-LATHE-W", name: "Lathe cell", departmentId: dept.id, capacityHoursPerDay: 8 } });
  await prisma.routingOperation.create({ data: { itemId: pin.id, sequence: 10, operationName: "Turning", workCenterId: lathe.id, setupMinutes: 30, runMinutesPerUnit: 6 } });
  await prisma.routingOperation.create({ data: { itemId: pin.id, sequence: 20, operationName: "Grinding", runMinutesPerUnit: 3, inspectionRequired: true } });
  await prisma.routingOperation.create({ data: { itemId: pin.id, sequence: 30, operationName: "Old deburring", isActive: false } });
  const bare = async (extra: Record<string, unknown> = {}, user: SessionUser = users.staff) => ok(await call(documents.createDoc("jobcards", {
    itemId: pin.id, itemDescription: "Pins, no operations yet", qtyOrdered: 4, bomId: bom.id, ...extra,
  }, user))).id as number;
  const opsOf = (jobcardId: number) => prisma.jobcardOperation.findMany({ where: { jobcardId }, orderBy: { sequence: "asc" } });
  const audits = (jobcardId: number, action: string) => prisma.auditLog.count({ where: { entity: "Jobcard", entityId: jobcardId, action } });

  // ── an active routing: the Release panel shows no blocker, and release creates one operation per step ──
  const jc = await bare();
  assert.equal((await opsOf(jc)).length, 0);
  const view = await wo.workOrderReleaseView(users.releaser, jc);
  assert.deepEqual(view.blockers, []);
  assert.deepEqual(view.routingOnRelease, { route: "the routing of FG-PIN-W", operations: 2, totalHours: 1.1 });
  const r = ok(await release(jc, users.releaser));
  assert.equal(r.released, true);
  assert.deepEqual([r.routing.operations, r.routing.route, r.routing.totalHours], [2, "the routing of FG-PIN-W", 1.1]);
  assert.ok(r.routing.plannedStart && r.routing.plannedFinish, "the steps are scheduled");
  const ops = await opsOf(jc);
  assert.deepEqual(ops.map((o) => [o.sequence, o.processName, o.workCenterId, o.departmentId, Number(o.estimatedHours), o.status]), [
    [10, "Turning", lathe.id, dept.id, 0.9, "NOT_STARTED"],
    [20, "Grinding", null, null, 0.2, "NOT_STARTED"],
  ]);
  assert.ok(ops.every((o) => o.routingOperationId && o.plannedStart && o.plannedEnd), "linked to the routing steps, with planned dates");
  assert.equal(ops[1].requiresApproval, true, "an inspection step needs approval, as Apply routing sets it");
  // The Apply routing path ran, audited, inside the release.
  assert.equal(await audits(jc, "APPLY_ROUTING"), 1);
  const applyRow = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: jc, action: "APPLY_ROUTING" } });
  assert.equal(applyRow.userEmail, users.releaser.email);
  const routingNote = await prisma.jobcardNote.findFirstOrThrow({ where: { jobcardId: jc, kind: "ROUTING" } });
  assert.match(routingNote.body, /^Operations set from the routing of FG-PIN-W: 2 step\(s\), 1\.1 h estimated for 4 unit\(s\)/);
  const relRow = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: jc, action: "RELEASE" } });
  assert.match(String(relRow.details), /"routingApplied":\{"route":"the routing of FG-PIN-W","operations":2,"totalHours":1\.1\}/);
  assert.match((await prisma.jobcardNote.findFirstOrThrow({ where: { jobcardId: jc, kind: "RELEASE" } })).body, / · 2 operation\(s\) from the routing of FG-PIN-W · material requirement MR-/);
  const row = await prisma.jobcard.findUniqueOrThrow({ where: { id: jc } });
  assert.ok(row.releasedAt);
  assert.equal(row.status, "DRAFT");
  assert.equal(r.reserved, 4, "the material requirement is raised as before");

  // ── a jobcard that already has operations keeps them (no routing is applied) ──
  const withOps = await bare({ lines: [{ processName: "Saw cutting" }] });
  const r2 = ok(await release(withOps, users.releaser));
  assert.equal(r2.routing, null);
  assert.deepEqual((await opsOf(withOps)).map((o) => o.processName), ["Saw cutting"]);
  assert.equal(await audits(withOps, "APPLY_ROUTING"), 0);

  // ── no routing: still refused, nothing written ──
  const collar = await item("FG-COLLAR-W", { type: "FINISHED" });
  const noRoute = ok(await call(documents.createDoc("jobcards", { itemId: collar.id, itemDescription: "Collars", qtyOrdered: 2 }, users.staff))).id as number;
  assert.deepEqual((await wo.workOrderReleaseView(users.releaser, noRoute)).blockers, ["Add operations or apply the routing first"]);
  assert.equal((await wo.workOrderReleaseView(users.releaser, noRoute)).routingOnRelease, null);
  rejected(await release(noRoute, users.releaser), 409, /^Add operations or apply the routing first$/);
  assert.equal((await opsOf(noRoute)).length, 0);
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: noRoute } })).releasedAt, null);
  // A jobcard without an item has no routing to apply either.
  const noItem = (await prisma.jobcard.create({ data: { number: "JC-W-NOITEM", date: new Date(), itemDescription: "Loose job", qtyOrdered: 1 } })).id;
  rejected(await release(noItem, users.admin), 409, /^Add operations or apply the routing first$/);

  // ── a routing that cannot be applied as it stands: refused with its reason, nothing written ──
  const bush = await item("FG-BUSH-W", { type: "FINISHED" });
  const oldCell = await prisma.workCenter.create({ data: { code: "WC-OLD-W", name: "Closed cell", isActive: false } });
  await prisma.routingOperation.create({ data: { itemId: bush.id, sequence: 10, operationName: "Boring", workCenterId: oldCell.id, runMinutesPerUnit: 5 } });
  const blockedJc = ok(await call(documents.createDoc("jobcards", { itemId: bush.id, itemDescription: "Bushes", qtyOrdered: 2 }, users.staff))).id as number;
  const blockedMsg = /^Add operations or apply the routing first — the routing of FG-BUSH-W cannot be applied: Step 10 Boring runs on inactive work center WC-OLD-W — update the routing first$/;
  assert.match((await wo.workOrderReleaseView(users.releaser, blockedJc)).blockers[0], blockedMsg);
  rejected(await release(blockedJc, users.releaser), 422, blockedMsg);
  assert.equal((await opsOf(blockedJc)).length, 0);
  assert.equal(await audits(blockedJc, "APPLY_ROUTING"), 0);

  // ── only a releaser who could apply the routing themselves gets it applied ──
  // A project engineer holding the release right who sees the jobcard but does not own it.
  const notOwned = await bare();
  await prisma.jobcard.update({ where: { id: notOwned }, data: { assignedOperatorId: users.peG.id } });
  assert.deepEqual((await wo.workOrderReleaseView(users.peG, notOwned)).blockers, ["Add operations or apply the routing first"]);
  rejected(await release(notOwned, users.peG), 409, /^Add operations or apply the routing first$/);
  assert.equal((await opsOf(notOwned)).length, 0);
  // Without the release right nothing changes either.
  rejected(await release(notOwned, users.staff), 403);
  assert.equal((await opsOf(notOwned)).length, 0);
  // The project's own engineer with the release right may apply the routing, so the release does.
  const owned = await bare();
  await prisma.jobcard.update({ where: { id: owned }, data: { projectEngineerId: users.peG.id } });
  assert.deepEqual((await wo.workOrderReleaseView(users.peG, owned)).blockers, []);
  const rOwned = ok(await release(owned, users.peG));
  assert.deepEqual([rOwned.released, rOwned.routing.operations], [true, 2]);
  assert.deepEqual((await opsOf(owned)).map((o) => o.processName), ["Turning", "Grinding"]);
  assert.equal((await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: owned, action: "APPLY_ROUTING" } })).userEmail, users.peG.email);

  // ── the release-gate flags ──
  // requireWorkOrderRelease + releaseRequiresSchedule: the applied steps carry planned dates, so the
  // schedule rule passes; afterwards the operations can start.
  await flags({ requireWorkOrderRelease: true, releaseRequiresSchedule: true });
  const gated = await bare();
  // The approvals inbox lists a jobcard without operations whose item has a routing, as Release decides it.
  const { approvalQueue } = await import("../src/server/api/approvalQueue");
  const inbox = async (user: SessionUser) => new Map(((await approvalQueue(user, prisma, { kinds: ["WORK_ORDER"] }))
    .sections.find((s) => s.kind === "WORK_ORDER")?.items ?? []).map((i) => [i.id, i]));
  const adminInbox = await inbox(users.admin);
  const gatedItem = adminInbox.get(gated);
  assert.ok(gatedItem, "waits for release although it has no operations yet");
  assert.deepEqual(gatedItem.actions.map((a) => a.kind), ["release"]);
  assert.match(gatedItem.title, / · no operations yet — Release creates 2 operations from the routing of FG-PIN-W · BOM BOM-PIN-W/);
  assert.match(gatedItem.actions[0].confirm ?? "", /\? It first creates 2 operations from the routing of FG-PIN-W \(1\.1 h\), with planned dates\./);
  assert.deepEqual(adminInbox.get(blockedJc)?.actions, [], "a routing that cannot be applied waits with its reason");
  assert.match(adminInbox.get(blockedJc)?.notes[0] ?? "", blockedMsg);
  assert.equal(adminInbox.has(noRoute), false, "no routing: nothing for Release to do");
  assert.equal(adminInbox.has(noItem), false);
  // The project engineer with the release right sees `notOwned` but could not apply its routing.
  assert.deepEqual((await inbox(users.peG)).get(notOwned)?.notes, ["Add operations or apply the routing first"]);
  rejected(await call(actions.runAction("jobcards", gated, "status", undefined, { status: "IN_PROGRESS" }, users.admin)), 409, /Release the work order first/);
  ok(await release(gated, users.admin));
  const gatedOps = await opsOf(gated);
  assert.equal(gatedOps.length, 2);
  ok(await call(actions.runOperationStatus(gated, gatedOps[0].id, { status: "IN_PROGRESS" }, users.admin)));
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: gated } })).status, "IN_PROGRESS");
  await resetFlags();

  // requireBomApproval with an unapproved BOM, and a project on hold: refused before any operation is made.
  const draftBom = await prisma.bom.create({ data: { code: "BOM-PIN-W-D", name: "Pin draft", finishedItemId: pin.id, status: "DRAFT", isActive: false, items: { create: [{ itemId: rod.id, qty: 1 }] } } });
  const unapproved = await bare({ bomId: draftBom.id }, users.admin); // an inactive alternate, allowed for an admin
  await flags({ requireBomApproval: true });
  rejected(await release(unapproved, users.admin), 409, /^BOM BOM-PIN-W-D is not approved \(draft\) — approve it before releasing$/);
  assert.equal((await opsOf(unapproved)).length, 0);
  await resetFlags();
  const project = await prisma.project.create({ data: { code: "PRJ-W-1", name: "Pin line" } });
  const onHold = await bare({ projectId: project.id });
  await prisma.project.update({ where: { id: project.id }, data: { status: "ON_HOLD" } });
  rejected(await release(onHold, users.admin), 409, /Project PRJ-W-1 is on hold — can't release a work order for it/);
  assert.equal((await opsOf(onHold)).length, 0);
  await prisma.project.update({ where: { id: project.id }, data: { status: "ACTIVE" } });
  assert.equal(ok(await release(onHold, users.admin)).routing.operations, 2);

  // releaseRequiresMaterial, material short, no indent: the whole release rolls back, routing included.
  await flags({ releaseRequiresMaterial: true });
  const short = await bare({ qtyOrdered: 200 });
  rejected(await release(short, users.admin), 409, /^Material is short — release refused: RM-ROD-W short /);
  assert.equal((await opsOf(short)).length, 0);
  assert.equal(await audits(short, "APPLY_ROUTING"), 0);
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: short } })).releasedAt, null);
  // … with autoIndentOnShortage: refused, but the MR, the indent and the operations are kept; the
  // retry after the stock arrives releases on them without applying the routing again.
  await flags({ releaseRequiresMaterial: true, autoIndentOnShortage: true });
  const kept = rejected(await release(short, users.admin), 409, /shortage indent REQ-\d{2}-\d{5} raised/);
  assert.equal(kept.routing.operations, 2);
  assert.equal((await opsOf(short)).length, 2);
  assert.equal(await audits(short, "APPLY_ROUTING"), 1);
  const refusedRow = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: short, action: "RELEASE_REFUSED" } });
  assert.match(String(refusedRow.details), /"routingApplied":\{"route":"the routing of FG-PIN-W","operations":2/);
  await opening(rod.id, wh.rm.id, 300);
  const retry = ok(await release(short, users.admin));
  assert.equal(retry.routing, null);
  assert.equal(retry.materialRequirement.id, kept.materialRequirementId);
  assert.equal(await audits(short, "APPLY_ROUTING"), 1);
  await resetFlags();
});

it("GET /sales-orders/:id/fulfilment and GET /dispatch/:id/billing hand the session user to their loaders; answers are unchanged", async () => {
  const c = await setup();
  const { prisma, users, item, customer } = c;
  const { fulfilmentExt } = await import("../src/server/api/ext/fulfilment");
  const { dispatchBillingExt } = await import("../src/server/api/ext/dispatchBilling");
  const { salesOrderFulfilment } = await import("../src/lib/fulfilment");
  const { dispatchInvoiceDraft } = await import("../src/server/api/dispatchBilling");
  const scope = await import("../src/server/api/salesRowScope");
  const { authorizeRoute } = await import("../src/server/api/rbac");

  const valve = await item("FG-VALVE-U", { type: "FINISHED", saleRate: 250, gstRate: 18, hsnCode: "8481" });
  const so = await prisma.salesOrder.create({
    data: { number: "SO-U-1", date: new Date(), partyId: customer.id, status: "CONFIRMED", lines: { create: [{ itemId: valve.id, description: "Valve", qty: 6, rate: 250, gstRate: 18 }] } },
    include: { lines: true },
  });
  const dc = await prisma.dispatchChallan.create({
    data: {
      number: "DC-U-1", date: new Date(), partyId: customer.id, salesOrderId: so.id, status: "DISPATCHED",
      lines: { create: [{ itemId: valve.id, qty: 2, salesOrderLineId: so.lines[0].id }] },
    },
  });
  const fulfilmentPath = ["sales-orders", String(so.id), "fulfilment"];
  const billingPath = ["dispatch", String(dc.id), "billing"];
  const billingReq = new NextRequest(`http://localhost/api/dispatch/${dc.id}/billing`);

  // ── readers get exactly what the loaders return (no row scope on either module yet) ──
  const expectedFulfilment = json(await salesOrderFulfilment(so.id, prisma));
  assert.equal(expectedFulfilment.lines.length, 1);
  for (const user of [users.staff, users.pe, users.admin]) {
    assert.deepEqual(ok(await call(fulfilmentExt.get!(fakeReq, fulfilmentPath, user))), expectedFulfilment, user.role);
  }
  const expectedBilling = json(await dispatchInvoiceDraft(dc.id, prisma));
  assert.equal(expectedBilling.lines.length, 1);
  for (const user of [users.staff, users.pe]) {
    assert.deepEqual(ok(await call(dispatchBillingExt.get!(billingReq, billingPath, user))), expectedBilling, user.role);
  }
  rejected(await call(fulfilmentExt.get!(fakeReq, ["sales-orders", "999999", "fulfilment"], users.staff)), 404, /^Sales order not found$/);
  rejected(await call(dispatchBillingExt.get!(billingReq, ["dispatch", "999999", "billing"], users.staff)), 404, /^Dispatch challan not found$/);

  // ── the user reaches the loader: a role without read access is refused there too, not only at the route ──
  assert.equal(authorizeRoute("GET", fulfilmentPath, users.dh)?.status, 403, "the route refuses first");
  rejected(await call(fulfilmentExt.get!(fakeReq, fulfilmentPath, users.dh)), 403, /cannot read sales orders/);
  rejected(await call(fulfilmentExt.get!(fakeReq, fulfilmentPath, users.operator)), 403, /cannot read sales orders/);
  assert.equal(authorizeRoute("GET", billingPath, users.operator)?.status, 403);
  rejected(await call(dispatchBillingExt.get!(billingReq, billingPath, users.operator)), 403, /cannot read invoices/);
  rejected(await call(dispatchBillingExt.get!(billingReq, billingPath, users.dh)), 403, /cannot read invoices/);

  // ── the row-scope hooks: no restriction for readers, nothing for the rest ──
  assert.deepEqual(scope.salesOrderWhereForUser(users.pe), {});
  assert.deepEqual(scope.salesOrderWhereForUser(users.dh), { id: -1 });
  assert.deepEqual(scope.dispatchBillingWhereForUser(users.staff), {});
  assert.deepEqual(scope.dispatchBillingWhereForUser(users.operator), { id: -1 });
});
