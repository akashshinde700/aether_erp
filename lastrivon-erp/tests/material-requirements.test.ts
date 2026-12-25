import assert from "node:assert/strict";
import { after, it } from "node:test";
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
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
}

async function createContext() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const { todayISO } = await import("../src/lib/format");
  const YY = todayISO().slice(2, 4);
  const dept = await prisma.department.create({ data: { code: "PRD", name: "Production" } });
  const mk = async (email: string, role: string, extra: Record<string, unknown> = {}): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never, ...extra } });
    return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  };
  const users = {
    admin: await mk("admin@mr.test", "ADMIN"),
    manager: await mk("manager@mr.test", "MANAGER"),
    staff: await mk("staff@mr.test", "STAFF", { departmentId: dept.id }),
    pe: await mk("pe@mr.test", "PROJECT_ENGINEER"),
    pe2: await mk("pe2@mr.test", "PROJECT_ENGINEER"),
    dh: await mk("dh@mr.test", "DEPARTMENT_HEAD", { departmentId: dept.id }),
    operator: await mk("op@mr.test", "OPERATOR"),
  };
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const wh = {
    rm: await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } }),
    main: await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } }),
    bay: await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } }),
  };
  const supplier = await prisma.party.create({ data: { code: "S-0001", name: "Demo Steel Traders", type: "SUPPLIER" } });
  const supplier2 = await prisma.party.create({ data: { code: "S-0002", name: "Demo Fasteners", type: "SUPPLIER" } });
  const customer = await prisma.party.create({ data: { code: "C-0001", name: "Demo Pumps", type: "CUSTOMER" } });
  const item = (code: string, data: Record<string, unknown> = {}) =>
    prisma.item.create({ data: { code, name: `${code} name`, uomId: nos.id, ...data } as never });
  const stock = (itemId: number, warehouseId: number, qty: number) =>
    prisma.stockLedger.create({
      data: { itemId, warehouseId, date: new Date(), refType: "OPENING", qtyIn: qty > 0 ? qty : 0, qtyOut: qty < 0 ? -qty : 0, balance: 0 },
    });
  return { db, prisma, YY, users, wh, supplier, supplier2, customer, item, stock };
}

// One migrated database per file: src/lib/db.ts binds its client at first import, so the tests
// here share it; each test builds its own product family.
let shared: ReturnType<typeof createContext> | null = null;
after(async () => {
  if (shared) await (await shared).db.cleanup();
});

/** FG = 1 casing + 4 bolts + 0.5 bar (10% scrap) + coating service; casing = 2 bar. */
async function setup(sfx: string) {
  const c = await (shared ??= createContext());
  const { prisma, item, supplier, supplier2 } = c;
  const fg = await item(`FG-PUMP${sfx}`, { type: "FINISHED" });
  const sub = await item(`SUB-CASING${sfx}`, { type: "SEMI_FINISHED" });
  const rm = await item(`RM-BAR${sfx}`, { purchaseRate: 50, preferredVendorId: supplier2.id });
  const bolt = await item(`HW-BOLT${sfx}`, { purchaseRate: 2, preferredVendorId: supplier2.id });
  const svc = await item(`SVC-COAT${sfx}`, { type: "SERVICE" });
  const bom = await prisma.bom.create({
    data: {
      code: `BOM-PUMP${sfx}`, name: "Pump", finishedItemId: fg.id,
      items: { create: [
        { itemId: sub.id, qty: 1, sequence: 1 },
        { itemId: bolt.id, qty: 4, sequence: 2 },
        { itemId: rm.id, qty: 0.5, scrapPct: 10, sequence: 3 },
        { itemId: svc.id, qty: 1, sequence: 4 },
      ] },
    },
  });
  await prisma.bom.create({ data: { code: `BOM-CASING${sfx}`, name: "Casing", finishedItemId: sub.id, items: { create: [{ itemId: rm.id, qty: 2 }] } } });
  // The preferred ItemVendor row wins over Item.preferredVendorId.
  await prisma.itemVendor.create({ data: { itemId: rm.id, partyId: supplier.id, isPreferred: true, lastRate: 48 } });
  return { ...c, fg, sub, rm, bolt, svc, bom };
}

it("MR explode, reserve, one shortage indent per MR, issue and cancel", async () => {
  const s = await setup("");
  const { prisma, YY, users, wh, rm, bolt, bom, stock } = s;
  {
    const mrLib = await import("../src/lib/materialRequirements");
    const res = await import("../src/lib/reservations");
    const api = await import("../src/server/api/materialRequirements");
    await stock(rm.id, wh.rm.id, 10);
    await stock(bolt.id, wh.main.id, 100);

    // ── validation ──
    rejected(await call(api.createRequirement({ bomId: bom.id, qty: 0 }, users.staff)), 422, /greater than zero/);
    rejected(await call(api.createRequirement({ qty: 5 }, users.staff)), 422, /Select a BOM/);
    rejected(await call(api.createRequirement({ bomId: 9999, qty: 5 }, users.staff)), 404, /BOM not found/);
    rejected(await call(api.createRequirement({ bomId: bom.id, qty: 5, warehouseId: wh.bay.id }, users.staff)), 422, /issued from/);
    const inactive = await prisma.bom.create({ data: { code: "BOM-OLD", name: "Old", finishedItemId: s.sub.id, isActive: false, items: { create: [{ itemId: rm.id, qty: 1 }] } } });
    rejected(await call(api.createRequirement({ bomId: inactive.id, qty: 1 }, users.staff)), 422, /inactive/);

    // ── preview (nothing saved) ──
    const preview = ok(await call(api.previewRequirement(new URLSearchParams({ bomId: String(bom.id), qty: "10" }), users.staff)));
    assert.deepEqual(preview.lines.map((l: Json) => [l.itemCode, l.requiredQty, l.freeQty, l.shortQty]), [["RM-BAR", 25.5, 10, 15.5], ["HW-BOLT", 40, 100, 0]]);
    assert.equal(preview.skippedServiceItems, 1);
    assert.equal(await prisma.materialRequirement.count(), 0);

    // ── explode: leaves merged by item, scrap included, the service item skipped ──
    const created = ok(await call(api.createRequirement({ bomId: bom.id, qty: 10, notes: "Trial batch" }, users.staff)));
    assert.equal(created.number, `MR-${YY}-00001`);
    const mrId = created.id as number;
    let lines = await mrLib.requirementLines(mrId, prisma);
    assert.deepEqual(lines.map((l) => [l.itemCode, l.requiredQty, l.reservedQty, l.shortQty]), [["RM-BAR", 25.5, 0, 25.5], ["HW-BOLT", 40, 0, 40]]);
    const head = await prisma.materialRequirement.findUniqueOrThrow({ where: { id: mrId } });
    assert.deepEqual([head.source, head.status, Number(head.qty), head.createdById], ["MANUAL", "OPEN", 10, users.staff.id]);
    assert.equal(await prisma.auditLog.count({ where: { entity: "MaterialRequirement", entityId: mrId, action: "CREATE" } }), 1);

    // ── reserve what is free ──
    const r1 = ok(await call(api.requirementAction(mrId, "reserve", {}, users.staff)));
    assert.deepEqual([r1.reserved, r1.short], [50, 15.5], "10 bar + 40 bolts; 15.5 bar short");
    lines = await mrLib.requirementLines(mrId, prisma);
    assert.deepEqual(lines.map((l) => [l.itemCode, l.reservedQty, l.shortQty]), [["RM-BAR", 10, 15.5], ["HW-BOLT", 40, 0]]);
    assert.equal(await res.availableToPromise(rm.id, null, prisma), 0);
    const again = ok(await call(api.requirementAction(mrId, "reserve", {}, users.staff)));
    assert.equal(again.reserved, 0, "nothing more is free");

    // ── one shortage indent per MR ──
    const ind = ok(await call(api.requirementAction(mrId, "raise-indent", {}, users.staff)));
    assert.equal(ind.created, true);
    const req = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: ind.requisitionId }, include: { lines: true } });
    assert.equal(req.status, "PENDING_APPROVAL");
    assert.equal(req.source, "MR_SHORTAGE");
    assert.equal(req.materialRequirementId, mrId);
    assert.equal(req.purpose, `Shortage for MR-${YY}-00001`);
    assert.equal(req.requestedById, users.staff.id);
    assert.deepEqual(req.lines.map((l) => [l.itemId, Number(l.qty), l.vendorId, Number(l.estRate)]), [[rm.id, 15.5, s.supplier.id, 50]], "preferred ItemVendor wins");
    const mrLine = await prisma.materialRequirementLine.findFirstOrThrow({ where: { requirementId: mrId, itemId: rm.id } });
    assert.equal(mrLine.requisitionLineId, req.lines[0].id);
    const notes = await prisma.notification.findMany({ where: { link: `/requisitions/${req.id}` } });
    assert.deepEqual(notes.map((n) => n.userId).sort(), [users.admin.id, users.manager.id].sort(), "APPROVE_INDENT holders are told");
    const twice = ok(await call(api.requirementAction(mrId, "raise-indent", {}, users.staff)));
    assert.deepEqual([twice.created, twice.requisitionId], [false, req.id], "idempotent while the indent is open");
    assert.equal(await prisma.purchaseRequisition.count({ where: { materialRequirementId: mrId } }), 1);

    // ── detail ──
    const detail = ok(await call(api.getRequirement(mrId, users.staff)));
    assert.equal(detail.status, "OPEN");
    assert.equal(detail.actions.raiseIndent, false, "an indent is already open");
    assert.equal(detail.actions.liveIndent.id, req.id);
    assert.equal(detail.lines[0].requisition.number, req.number);
    assert.equal(detail.reservations.length, 2);
    assert.equal(detail.lines[0].freeQty, 0);
    assert.equal(detail.lines[0].toBuyQty, 15.5);
    const dhView = ok(await call(api.getRequirement(mrId, users.dh)));
    assert.equal(dhView.canSeeStock, false, "department heads have no stock access");
    assert.equal(dhView.lines[0].freeQty, null);
    assert.equal(dhView.actions.cancel, false);

    // ── issue: consumes the reservation, then PARTIALLY_ISSUED / ISSUED ──
    await prisma.$transaction((tx) => mrLib.recordIssue(tx, { mrId, itemId: bolt.id, qty: 15 }));
    let bolts = await prisma.materialRequirementLine.findFirstOrThrow({ where: { requirementId: mrId, itemId: bolt.id } });
    assert.deepEqual([Number(bolts.issuedQty), Number(bolts.reservedQty), Number(bolts.shortQty)], [15, 25, 0]);
    assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: mrId } })).status, "PARTIALLY_ISSUED");
    await prisma.$transaction((tx) => mrLib.recordIssue(tx, { mrId, itemId: bolt.id, qty: -5 }));
    bolts = await prisma.materialRequirementLine.findFirstOrThrow({ where: { requirementId: mrId, itemId: bolt.id } });
    assert.deepEqual([Number(bolts.issuedQty), Number(bolts.reservedQty), Number(bolts.shortQty)], [10, 25, 5], "a return reopens the need");
    await prisma.$transaction((tx) => mrLib.recordIssue(tx, { mrId, itemId: s.svc.id, qty: 3 })); // not on the MR: no-op

    // ── cancel releases; a partly issued MR is closed ──
    rejected(await call(api.requirementAction(mrId, "cancel", { reason: "" }, users.staff)), 422, /Give a reason/);
    const closed = ok(await call(api.requirementAction(mrId, "cancel", { reason: "Batch postponed" }, users.staff)));
    assert.equal(closed.status, "CLOSED");
    assert.equal(await prisma.stockReservation.count({ where: { refType: "MATERIAL_REQUIREMENT", refId: mrId, status: "ACTIVE" } }), 0);
    lines = await mrLib.requirementLines(mrId, prisma);
    assert.ok(lines.every((l) => l.reservedQty === 0 && l.shortQty === 0));
    const reqAfter = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: req.id } });
    assert.equal(reqAfter.status, "CANCELLED", "its open shortage indent is withdrawn");
    assert.match(String(reqAfter.cancelReason), /Batch postponed/);
    assert.equal(await res.availableToPromise(rm.id, null, prisma), 10, "stock is free again");
    rejected(await call(api.requirementAction(mrId, "cancel", { reason: "Again" }, users.staff)), 409, /already closed/);
    rejected(await call(api.requirementAction(mrId, "reserve", {}, users.staff)), 409, /closed/);

    // A fresh MR is cancelled outright; issuing to all lines makes it ISSUED.
    const mr2 = ok(await call(api.createRequirement({ bomId: bom.id, qty: 2, reserve: true, warehouseId: wh.rm.id }, users.staff)));
    assert.deepEqual([mr2.reserved.reserved, mr2.reserved.short], [5.1, 8], "bar 5.1 from WH-RM; bolts are in WH-MAIN");
    const fresh = ok(await call(api.requirementAction(mr2.id, "cancel", { reason: "Raised by mistake" }, users.staff)));
    assert.equal(fresh.status, "CANCELLED");
    const mr3 = ok(await call(api.createRequirement({ bomId: bom.id, qty: 1, reserve: true }, users.staff)));
    await prisma.$transaction(async (tx) => {
      await mrLib.recordIssue(tx, { mrId: mr3.id, itemId: rm.id, qty: 2.55 });
      await mrLib.recordIssue(tx, { mrId: mr3.id, itemId: bolt.id, qty: 4 });
    });
    assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: mr3.id } })).status, "ISSUED");
    assert.equal(await prisma.stockReservation.count({ where: { refType: "MATERIAL_REQUIREMENT", refId: mr3.id, status: "CONSUMED" } }), 2);
    rejected(await call(api.requirementAction(mr3.id, "cancel", { reason: "Too late" }, users.staff)), 409, /already issued/);

    // ── list ──
    const list = ok(await call(api.listRequirements(new URLSearchParams(), users.staff)));
    assert.equal(list.rows.length, 3);
    assert.deepEqual(list.counts, { OPEN: 0, PARTIALLY_ISSUED: 0, ISSUED: 1, CLOSED: 1, CANCELLED: 1 });
    const openOnly = ok(await call(api.listRequirements(new URLSearchParams({ status: "open" }), users.staff)));
    assert.equal(openOnly.rows.length, 0);
    const byNo = ok(await call(api.listRequirements(new URLSearchParams({ q: `MR-${YY}-00002` }), users.staff)));
    assert.deepEqual(byNo.rows.map((r: Json) => r.id), [mr2.id]);
  }
});

it("work-order MRs: jobcard rules, project hold hand-over, shortage cover across the project, planning MR from BOM approval", async () => {
  const s = await setup("-B");
  const { prisma, users, wh, rm, bolt, fg, bom, stock, customer } = s;
  {
    const mrLib = await import("../src/lib/materialRequirements");
    const res = await import("../src/lib/reservations");
    const api = await import("../src/server/api/materialRequirements");
    await stock(rm.id, wh.rm.id, 30);
    await stock(bolt.id, wh.main.id, 100);

    const so = await prisma.salesOrder.create({
      data: { number: "SO-26-00009", date: new Date(), partyId: customer.id, status: "CONFIRMED", lines: { create: [{ itemId: fg.id, description: "Pump", qty: 12, qtyDispatched: 2, rate: 5000 }] } },
    });
    const project = await prisma.project.create({ data: { code: "PRJ-26-00001", name: "Demo pump package", salesOrderId: so.id, status: "ACTIVE", managerId: users.manager.id } });

    // ── planning MR from a project BOM approval ──
    assert.equal(await prisma.$transaction((tx) => mrLib.onBomApproved(tx, { id: bom.id, finishedItemId: fg.id }, users.admin)), null, "a standard BOM plans nothing");
    assert.equal(await prisma.$transaction((tx) => mrLib.onBomApproved(tx, { id: 9999, finishedItemId: fg.id }, users.admin)), null);
    const pbom = await prisma.bom.create({
      data: {
        code: "BOM-PUMP-P1", name: "Pump (project)", finishedItemId: fg.id, kind: "PROJECT", projectId: project.id,
        items: { create: [{ itemId: s.sub.id, qty: 1 }, { itemId: bolt.id, qty: 4 }, { itemId: rm.id, qty: 0.5, scrapPct: 10 }] },
      },
    });
    const plan = await prisma.$transaction((tx) => mrLib.onBomApproved(tx, pbom, users.admin));
    assert.ok(plan);
    const planRow = await prisma.materialRequirement.findUniqueOrThrow({ where: { id: plan.id }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.deepEqual([planRow.source, planRow.status, Number(planRow.qty), planRow.projectId], ["BOM_APPROVAL", "OPEN", 10, project.id], "10 still to dispatch");
    assert.deepEqual(planRow.lines.map((l) => [Number(l.requiredQty), Number(l.shortQty)]), [[25.5, 25.5], [40, 40]], "bar, bolts");
    rejected(await call(api.requirementAction(plan.id, "reserve", {}, users.staff)), 409, /reserved when the work order is released/);
    await assert.rejects(prisma.$transaction((tx) => mrLib.recordIssue(tx, { mrId: plan.id, itemId: bolt.id, qty: 1 })), /planning requirement/);

    // ── jobcard rules ──
    const jc = await prisma.jobcard.create({
      data: { number: "JC-26-00001", date: new Date(), itemId: fg.id, itemDescription: "Pump", qtyOrdered: 6, status: "IN_PROGRESS", projectId: project.id, projectEngineerId: users.pe.id, bomId: pbom.id },
    });
    const otherJc = await prisma.jobcard.create({ data: { number: "JC-26-00002", date: new Date(), itemId: fg.id, itemDescription: "Pump", qtyOrdered: 1, projectEngineerId: users.pe2.id } });
    const doneJc = await prisma.jobcard.create({ data: { number: "JC-26-00003", date: new Date(), itemId: fg.id, itemDescription: "Pump", qtyOrdered: 1, status: "COMPLETED" } });
    const wrongItemJc = await prisma.jobcard.create({ data: { number: "JC-26-00004", date: new Date(), itemId: rm.id, itemDescription: "Bar", qtyOrdered: 1 } });
    rejected(await call(api.createRequirement({ bomId: bom.id, qty: 1, jobcardId: doneJc.id }, users.staff)), 409, /completed/);
    rejected(await call(api.createRequirement({ bomId: bom.id, qty: 1, jobcardId: wrongItemJc.id }, users.staff)), 422, /makes another item/);
    rejected(await call(api.createRequirement({ bomId: bom.id, qty: 1, jobcardId: otherJc.id }, users.pe)), 403, /not assigned to you/);
    rejected(
      await call(prisma.$transaction((tx) => mrLib.buildRequirement(tx, { source: "WO_RELEASE", bomId: pbom.id, qty: 1 }, users.admin))),
      422,
      /needs its jobcard/,
    );

    // A project hold is handed to the work order's MR first.
    await prisma.$transaction((tx) => res.reserve(tx, { itemId: rm.id, warehouseId: wh.rm.id, qty: 8, refType: "PROJECT", refId: project.id, projectId: project.id, notes: "Long-lead bar" }, users.admin));
    const wo = await prisma.$transaction(async (tx) => {
      const ref = await mrLib.buildRequirement(tx, { source: "WO_RELEASE", bomId: pbom.id, qty: 6, jobcardId: jc.id }, users.pe);
      const r = await mrLib.reserveForRequirement(tx, ref.id, users.pe);
      return { ...ref, ...r };
    });
    assert.equal(wo.short, 0, "bar 15.3 = 8 handed over + 7.3 free; bolts 24");
    const woRow = await prisma.materialRequirement.findUniqueOrThrow({ where: { id: wo.id } });
    assert.deepEqual([woRow.projectId, woRow.jobcardId, woRow.source], [project.id, jc.id, "WO_RELEASE"]);
    const barRes = await prisma.stockReservation.findMany({ where: { refType: "MATERIAL_REQUIREMENT", refId: wo.id, itemId: rm.id }, orderBy: { id: "asc" } });
    assert.deepEqual(barRes.map((r) => Number(r.qty)), [8, 7.3]);
    assert.equal((await prisma.stockReservation.findFirstOrThrow({ where: { refType: "PROJECT", refId: project.id } })).status, "RELEASED", "fully handed over");
    rejected(
      await call(prisma.$transaction((tx) => mrLib.buildRequirement(tx, { source: "WO_RELEASE", bomId: pbom.id, qty: 6, jobcardId: jc.id }, users.admin))),
      409,
      /already has an open material requirement/,
    );
    const found = await mrLib.requirementForJobcard(jc.id, prisma);
    assert.equal(found?.id, wo.id);

    // The planning MR keeps only the unreleased share (10 - 6 = 4).
    let planLines = await prisma.materialRequirementLine.findMany({ where: { requirementId: plan.id }, orderBy: { id: "asc" } });
    assert.deepEqual(planLines.map((l) => Number(l.shortQty)), [10.2, 16]);

    // ── issue by jobcard ──
    await prisma.$transaction((tx) => mrLib.recordIssue(tx, { jobcardId: jc.id, itemId: rm.id, qty: 10 }));
    await stock(rm.id, wh.rm.id, -10); // the issue slip's own ledger posting
    const barLine = await prisma.materialRequirementLine.findFirstOrThrow({ where: { requirementId: wo.id, itemId: rm.id } });
    assert.deepEqual([Number(barLine.issuedQty), Number(barLine.reservedQty)], [10, 5.3]);
    assert.deepEqual(
      (await prisma.stockReservation.findMany({ where: { refType: "MATERIAL_REQUIREMENT", refId: wo.id, itemId: rm.id }, orderBy: { id: "asc" } })).map((r) => [r.status, Number(r.consumedQty)]),
      [["CONSUMED", 8], ["ACTIVE", 2]],
      "FIFO",
    );
    await prisma.$transaction((tx) => mrLib.recordIssue(tx, { jobcardId: otherJc.id, itemId: rm.id, qty: 1 })); // no MR: no-op

    // ── shortage cover across the project: no double indent ──
    // Second work order for 4 more pumps (bar 10.2): the 14.7 bar still free goes elsewhere first.
    await stock(rm.id, wh.rm.id, -14.7);
    const jc2 = await prisma.jobcard.create({
      data: { number: "JC-26-00005", date: new Date(), itemId: fg.id, itemDescription: "Pump", qtyOrdered: 4, status: "IN_PROGRESS", projectId: project.id, projectEngineerId: users.pe.id },
    });
    const wo2 = await prisma.$transaction(async (tx) => {
      const ref = await mrLib.buildRequirement(tx, { source: "WO_RELEASE", bomId: pbom.id, qty: 4, jobcardId: jc2.id }, users.pe);
      await mrLib.reserveForRequirement(tx, ref.id, users.pe);
      return ref;
    });
    const wo2Bar = await prisma.materialRequirementLine.findFirstOrThrow({ where: { requirementId: wo2.id, itemId: rm.id } });
    assert.equal(Number(wo2Bar.shortQty), 10.2);
    const planAfter = await prisma.materialRequirement.findUniqueOrThrow({ where: { id: plan.id } });
    assert.equal(planAfter.status, "CLOSED", "fully released to work orders");
    assert.equal(planAfter.cancelReason, mrLib.PLANNING_RELEASED_REASON);

    // Engineer of the work order raises the indent; a second MR of the same project counts it as cover.
    const ind = await prisma.$transaction((tx) => mrLib.raiseIndentForShortage(tx, wo2.id, users.pe));
    assert.equal(ind.created, true);
    const indLines = await prisma.purchaseRequisitionLine.findMany({ where: { requisitionId: ind.requisitionId as number } });
    assert.deepEqual(indLines.map((l) => [l.itemId, Number(l.qty)]), [[rm.id, 10.2]]);
    const indRow = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: ind.requisitionId as number } });
    assert.deepEqual([indRow.projectId, indRow.jobcardId, indRow.priority], [project.id, jc2.id, "MEDIUM"]);
    const manualMr = ok(await call(api.createRequirement({ bomId: pbom.id, qty: 2, projectId: project.id }, users.staff)));
    const cover = await prisma.$transaction((tx) => mrLib.raiseIndentForShortage(tx, manualMr.id, users.staff));
    assert.equal(cover.created, true, "the new MR's own shortage is not yet covered");
    const coverLines = await prisma.purchaseRequisitionLine.findMany({ where: { requisitionId: cover.requisitionId as number }, orderBy: { id: "asc" } });
    assert.deepEqual(coverLines.map((l) => [l.itemId, Number(l.qty)]), [[rm.id, 5.1]], "only its own 5.1; the 10.2 already indented is cover for the first MR; bolts are free");
    // Cancelling the second work order's MR reopens the planning MR's share and withdraws its indent.
    await prisma.$transaction((tx) => mrLib.cancelRequirement(tx, wo2.id, "Work order put on hold", users.manager));
    assert.equal((await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: ind.requisitionId as number } })).status, "CANCELLED");
    assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: plan.id } })).status, "OPEN", "the planning MR reopens");
    planLines = await prisma.materialRequirementLine.findMany({ where: { requirementId: plan.id }, orderBy: { id: "asc" } });
    assert.deepEqual(planLines.map((l) => Number(l.shortQty)), [10.2, 16]);

    // A newer approval replaces the open planning MR.
    const plan2 = await prisma.$transaction((tx) => mrLib.onBomApproved(tx, pbom, users.admin));
    assert.ok(plan2 && plan2.id !== plan.id);
    assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: plan.id } })).status, "CANCELLED");

    // ── row scope and RBAC ──
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { materialRequirementsExt } = await import("../src/server/api/ext/materialRequirements");
    assert.equal(authorizeRoute("GET", ["material-requirements"], users.operator)?.status, 403);
    assert.equal(authorizeRoute("GET", ["material-requirements", "1"], users.operator)?.status, 403);
    assert.equal(authorizeRoute("POST", ["material-requirements"], users.operator)?.status, 403);
    assert.equal(authorizeRoute("POST", ["material-requirements", "1", "reserve"], users.operator)?.status, 403);
    assert.equal(authorizeRoute("POST", ["material-requirements"], users.dh)?.status, 403, "department heads only read");
    assert.equal(authorizeRoute("GET", ["material-requirements"], users.dh), null);
    assert.equal(authorizeRoute("POST", ["material-requirements", "1", "raise-indent"], users.pe), null);
    assert.equal(authorizeRoute("GET", ["material-requirements", "preview"], users.dh)?.status, 403);
    assert.equal(authorizeRoute("POST", ["material-requirements", "1", "approve"], users.admin)?.status, 404);
    assert.equal(authorizeRoute("DELETE", ["material-requirements", "1"], users.admin)?.status, 404);
    assert.equal(materialRequirementsExt.permission?.("GET", ["boms", "1"]), undefined);

    const otherMr = ok(await call(api.createRequirement({ bomId: bom.id, qty: 1, jobcardId: otherJc.id }, users.staff)));
    const peList = ok(await call(api.listRequirements(new URLSearchParams(), users.pe)));
    assert.ok(!peList.rows.some((r: Json) => r.id === otherMr.id), "another engineer's work order MR is hidden");
    assert.ok(peList.rows.some((r: Json) => r.id === wo.id));
    assert.ok(peList.rows.some((r: Json) => r.id === manualMr.id), "requirements without a work order are visible");
    rejected(await call(api.getRequirement(otherMr.id, users.pe)), 403, /not assigned to you/);
    rejected(await call(api.requirementAction(otherMr.id, "cancel", { reason: "Not mine" }, users.pe)), 403);
    const peDetail = ok(await call(api.getRequirement(wo.id, users.pe)));
    assert.equal(peDetail.actions.cancel, true, "the work order's own engineer may change it");
    rejected(await call(api.requirementAction(manualMr.id, "cancel", { reason: "Not mine" }, users.pe)), 403, /raised this requirement/);
    const peOnManual = ok(await call(api.getRequirement(manualMr.id, users.pe)));
    assert.equal(peOnManual.actions.cancel, false);
    assert.match(peOnManual.actions.writeBlockedReason, /^Only the engineer who raised this requirement, or the project's manager, can change it$/);
    assert.equal(
      ok(await call(api.getRequirement(manualMr.id, users.dh))).actions.writeBlockedReason,
      "You can view this requirement but not change it",
      "a read-only role gets the plain message",
    );
    rejected(await call(api.getRequirement(99999, users.admin)), 404);

    // ── a store-bound requirement: free stock in other stores is a transfer, not a purchase ──
    // 4 more bar arrive in WH-RM (the work order's floating hold of 5.3 keeps the rest); the main
    // store has none, so a requirement issued from WH-MAIN sees 4 free elsewhere and buys only 1.1.
    const extra = await stock(rm.id, wh.rm.id, 4);
    const storeMr = ok(await call(api.createRequirement({ bomId: bom.id, qty: 2, warehouseId: wh.main.id, reserve: false }, users.staff)));
    const storeView = ok(await call(api.getRequirement(storeMr.id, users.staff)));
    const bar = storeView.lines.find((l: Json) => l.itemCode === rm.code);
    assert.deepEqual([bar.warehouseCode, bar.requiredQty, bar.shortQty, bar.freeQty, bar.freeElsewhereQty, bar.toBuyQty], ["WH-MAIN", 5.1, 5.1, 0, 4, 1.1]);
    await prisma.stockLedger.delete({ where: { id: extra.id } });
  }
});

it("review fixes: returns after close, closed work orders, direct release keeps MR lines in step, planning only for live orders", async () => {
  const s = await setup("-C");
  const { prisma, users, wh, rm, bolt, fg, bom, stock, customer } = s;
  {
    const mrLib = await import("../src/lib/materialRequirements");
    const res = await import("../src/lib/reservations");
    const api = await import("../src/server/api/materialRequirements");
    await stock(rm.id, wh.rm.id, 40);
    await stock(bolt.id, wh.main.id, 100);

    // ── a return against a closed MR is recorded (never blocked); a new issue is refused ──
    const mr = ok(await call(api.createRequirement({ bomId: bom.id, qty: 2, reserve: true }, users.staff)));
    await prisma.$transaction((tx) => mrLib.recordIssue(tx, { mrId: mr.id, itemId: bolt.id, qty: 8 }));
    const closed = ok(await call(api.requirementAction(mr.id, "cancel", { reason: "Batch dropped" }, users.staff)));
    assert.equal(closed.status, "CLOSED");
    await prisma.$transaction((tx) => mrLib.recordIssue(tx, { mrId: mr.id, itemId: bolt.id, qty: -3 }));
    const boltLine = await prisma.materialRequirementLine.findFirstOrThrow({ where: { requirementId: mr.id, itemId: bolt.id } });
    assert.deepEqual([Number(boltLine.issuedQty), Number(boltLine.reservedQty), Number(boltLine.shortQty)], [5, 0, 0], "the return lowers issuedQty; a closed MR is never short");
    assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: mr.id } })).status, "CLOSED", "the status does not move");
    assert.equal(await prisma.stockReservation.count({ where: { refType: "MATERIAL_REQUIREMENT", refId: mr.id, status: "ACTIVE" } }), 0, "nothing is re-reserved");
    rejected(await call(prisma.$transaction((tx) => mrLib.recordIssue(tx, { mrId: mr.id, itemId: bolt.id, qty: 1 }))), 409, /closed — issue against an open requirement/);

    // ── releaseFor on an MR ref (as a work-order or project cancel calls it) keeps the lines in step ──
    const mr2 = ok(await call(api.createRequirement({ bomId: bom.id, qty: 1, reserve: true }, users.staff)));
    let lines = await mrLib.requirementLines(mr2.id, prisma);
    assert.deepEqual(lines.map((l) => [l.itemCode, l.reservedQty, l.shortQty]), [[rm.code, 2.55, 0], [bolt.code, 4, 0]]);
    assert.equal(await prisma.$transaction((tx) => res.releaseFor(tx, "MATERIAL_REQUIREMENT", mr2.id, "Work order cancelled")), 2);
    lines = await mrLib.requirementLines(mr2.id, prisma);
    assert.deepEqual(lines.map((l) => [l.reservedQty, l.shortQty]), [[0, 2.55], [0, 4]], "released holds show as short again");
    ok(await call(api.requirementAction(mr2.id, "reserve", {}, users.staff)));
    await prisma.$transaction((tx) => res.releaseItemFor(tx, "MATERIAL_REQUIREMENT", mr2.id, bolt.id, "Bolts not needed"));
    lines = await mrLib.requirementLines(mr2.id, prisma);
    assert.deepEqual(lines.map((l) => [l.reservedQty, l.shortQty]), [[2.55, 0], [0, 4]], "one item released");
    await prisma.$transaction((tx) =>
      res.reserve(tx, { itemId: bolt.id, qty: 4, refType: "MATERIAL_REQUIREMENT", refId: mr2.id, notes: "direct" }, users.admin));
    lines = await mrLib.requirementLines(mr2.id, prisma);
    assert.deepEqual(lines.map((l) => [l.reservedQty, l.shortQty]), [[2.55, 0], [4, 0]], "a direct reserve on the MR ref is reflected too");

    // ── a cancelled work order: no more reserving or indenting; cancel still works ──
    const jc = await prisma.jobcard.create({ data: { number: "JC-26-C0001", date: new Date(), itemId: fg.id, itemDescription: "Pump", qtyOrdered: 1 } });
    const woMr = await prisma.$transaction((tx) => mrLib.buildRequirement(tx, { source: "WO_RELEASE", bomId: bom.id, qty: 1, jobcardId: jc.id }, users.admin));
    await prisma.jobcard.update({ where: { id: jc.id }, data: { status: "CANCELLED" } });
    rejected(await call(api.requirementAction(woMr.id, "reserve", {}, users.staff)), 409, /Work order JC-26-C0001 is cancelled/);
    rejected(await call(api.requirementAction(woMr.id, "raise-indent", {}, users.staff)), 409, /Work order JC-26-C0001 is cancelled/);
    const view = ok(await call(api.getRequirement(woMr.id, users.staff)));
    assert.deepEqual([view.actions.reserve, view.actions.raiseIndent, view.actions.cancel], [false, false, true]);
    assert.match(view.actions.workOrderClosed, /JC-26-C0001 is cancelled/);
    assert.deepEqual(await prisma.$transaction((tx) => mrLib.cancelRequirementsForJobcard(tx, jc.id, "Work order cancelled", users.admin)), [woMr.number]);
    assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: woMr.id } })).status, "CANCELLED");
    assert.deepEqual(await prisma.$transaction((tx) => mrLib.cancelRequirementsForJobcard(tx, jc.id, "Again", users.admin)), [], "idempotent");

    // ── a project BOM approval plans only for a live order (not a draft, not a short-closed one) ──
    const draftSo = await prisma.salesOrder.create({
      data: { number: "SO-26-C0001", date: new Date(), partyId: customer.id, status: "DRAFT", lines: { create: [{ itemId: fg.id, description: "Pump", qty: 5, rate: 5000 }] } },
    });
    const closedSo = await prisma.salesOrder.create({
      data: {
        number: "SO-26-C0002", date: new Date(), partyId: customer.id, status: "COMPLETED", closedAt: new Date(), closeReason: "Short-closed",
        lines: { create: [{ itemId: fg.id, description: "Pump", qty: 5, qtyDispatched: 2, rate: 5000 }] },
      },
    });
    for (const so of [draftSo, closedSo]) {
      const p = await prisma.project.create({ data: { code: `PRJ-C-${so.id}`, name: "Demo pump job", salesOrderId: so.id, status: "ACTIVE" } });
      const pb = await prisma.bom.create({
        data: { code: `BOM-PUMP-C-P${so.id}`, name: "Pump (project)", finishedItemId: fg.id, kind: "PROJECT", projectId: p.id, items: { create: [{ itemId: bolt.id, qty: 4 }] } },
      });
      assert.equal(await prisma.$transaction((tx) => mrLib.onBomApproved(tx, pb, users.admin)), null, `${so.number} (${so.status}) plans nothing`);
    }
    assert.equal(await prisma.materialRequirement.count({ where: { source: "BOM_APPROVAL", project: { is: { salesOrderId: { in: [draftSo.id, closedSo.id] } } } } }), 0);

    // ── a BOM revision keeps the planning MR's live shortage indent (it moves to the new planning MR) ──
    const liveSo = await prisma.salesOrder.create({
      data: { number: "SO-26-C0003", date: new Date(), partyId: customer.id, status: "CONFIRMED", lines: { create: [{ itemId: fg.id, description: "Pump", qty: 50, rate: 5000 }] } },
    });
    const lp = await prisma.project.create({ data: { code: "PRJ-C-LIVE", name: "Demo pump line", salesOrderId: liveSo.id, status: "ACTIVE" } });
    const lb = await prisma.bom.create({
      data: { code: "BOM-PUMP-C-LIVE", name: "Pump (project)", finishedItemId: fg.id, kind: "PROJECT", projectId: lp.id, items: { create: [{ itemId: bolt.id, qty: 4 }] } },
    });
    const p1 = await prisma.$transaction((tx) => mrLib.onBomApproved(tx, lb, users.admin));
    assert.ok(p1);
    const ind = await prisma.$transaction((tx) => mrLib.raiseIndentForShortage(tx, p1.id, users.staff));
    assert.equal(ind.created, true, "200 bolts planned, 100 free: a long-lead indent for the rest");
    const p2 = await prisma.$transaction((tx) => mrLib.onBomApproved(tx, lb, users.admin));
    assert.ok(p2 && p2.id !== p1.id);
    const carried = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: ind.requisitionId as number } });
    assert.deepEqual([carried.status, carried.materialRequirementId], ["PENDING_APPROVAL", p2.id], "the indent is kept and moves to the new planning MR");
    assert.equal((await prisma.materialRequirement.findUniqueOrThrow({ where: { id: p1.id } })).status, "CANCELLED");
    const p2Line = await prisma.materialRequirementLine.findFirstOrThrow({ where: { requirementId: p2.id, itemId: bolt.id } });
    assert.ok(p2Line.requisitionLineId, "the new line links the indent line");
    const again = await prisma.$transaction((tx) => mrLib.raiseIndentForShortage(tx, p2.id, users.staff));
    assert.deepEqual([again.created, again.requisitionId], [false, ind.requisitionId], "no second indent");
    assert.equal(await prisma.auditLog.count({ where: { entity: "MaterialRequirement", entityId: p2.id, action: "CARRY_INDENT" } }), 1);

    // ── cancelling an MR whose approved indent is partly on order closes the indent (ORDERED), as the requisition's own cancel does ──
    const big = ok(await call(api.createRequirement({ bomId: bom.id, qty: 30, reserve: true }, users.staff)));
    const bigInd = await prisma.$transaction((tx) => mrLib.raiseIndentForShortage(tx, big.id, users.staff));
    assert.equal(bigInd.created, true, "stock is short for 30 pumps");
    const bigLines = await prisma.purchaseRequisitionLine.findMany({ where: { requisitionId: bigInd.requisitionId as number }, orderBy: { id: "asc" } });
    await prisma.purchaseRequisition.update({ where: { id: bigInd.requisitionId as number }, data: { status: "APPROVED" } });
    await prisma.purchaseRequisitionLine.update({ where: { id: bigLines[0].id }, data: { orderedQty: 1 } });
    ok(await call(api.requirementAction(big.id, "cancel", { reason: "Order moved to next quarter" }, users.staff)));
    const bigReq = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: bigInd.requisitionId as number } });
    assert.deepEqual([bigReq.status, bigReq.rejectReason], ["ORDERED", null], "closed with what is on order, not cancelled under its purchase order");
    assert.match(String(bigReq.cancelReason), /Order moved to next quarter/);
    assert.equal(await prisma.auditLog.count({ where: { entity: "PurchaseRequisition", entityId: bigReq.id, action: "CLOSE" } }), 1);
    const bigAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "MaterialRequirement", entityId: big.id, action: "CANCEL" } });
    assert.deepEqual([JSON.parse(String(bigAudit.details)).indentsClosed, JSON.parse(String(bigAudit.details)).indentsCancelled], [[bigReq.number], []]);
  }
});
