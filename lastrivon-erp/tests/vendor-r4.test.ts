import assert from "node:assert/strict";
import { after, it } from "node:test";
import type { ReactElement } from "react";
import type { SessionUser } from "../src/lib/auth";
import type { VendorOrderRecord } from "../src/components/VendorWorkOrderCard";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";
import { hasQtyLeftToIssue, VWO_QTY_EPS } from "../src/lib/vendorWorkOrderState";

/*
 * Round 4 vendor flows:
 * - hasQtyLeftToIssue (lib/vendorWorkOrderState): the internal "Issue material" form shows only while a
 *   line has ordered − sent left; a REWORK order is born fully sent, so it gets no dead form (the server
 *   answers 422 to any issue on it) and the disposition returns the rework order's number for the message.
 * - A VENDOR login reads vendor-safe rows (toVendorWorkOrder / toVendorRejection): no department, drawing
 *   assignment id / instructions, project engineer, assignment users or GRN line internals; partyId, the
 *   order's own instructions and the drawing file stay. Internal roles keep the full rows.
 * - VendorWorkOrderCard links GRN and jobwork pages only for roles that can open them and shows no
 *   department to the vendor.
 * - No stock warehouse (lines[].warehouse/warehouseId, jobwork challans' and the rejection's warehouse)
 *   reaches a VENDOR login at any depth; internal rows keep them.
 * - Issue with no source picked: lines an earlier partial issue fixed to one warehouse issue from it
 *   (the old default WH-MAIN answered 422 for a line fixed to WH-RM); the form starts on that warehouse.
 * - VendorRejectionDispositionForm keeps its hooks above the early returns and, once resolved, renders
 *   only its confirmation message (so the REWORK confirmation survives the refresh).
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
// One migrated DB for the file: the app's @/lib/db client binds to the first DB a test file opens.
let sharedDb: TestDb | undefined;
async function testDb(): Promise<TestDb> {
  sharedDb ??= await setupPrismaTestDb();
  return sharedDb;
}
after(async () => { await sharedDb?.cleanup(); });

/** Every key at any depth of a JSON value. */
function keysDeep(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) keysDeep(v, out);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) { out.add(k); keysDeep(v, out); }
  return out;
}

it("hasQtyLeftToIssue: ordered − sent above the 3-decimal tolerance on some line", () => {
  assert.equal(VWO_QTY_EPS, 0.0005);
  assert.equal(hasQtyLeftToIssue([]), false, "no lines");
  assert.equal(hasQtyLeftToIssue([{ qtyOrdered: 1, qtySent: 1 }]), false, "1 ordered / 1 sent: a REWORK order as created");
  assert.equal(hasQtyLeftToIssue([{ qtyOrdered: 10, qtySent: 6 }]), true);
  assert.equal(hasQtyLeftToIssue([{ qtyOrdered: 10, qtySent: 0 }]), true, "a new order");
  assert.equal(hasQtyLeftToIssue([{ qtyOrdered: 1, qtySent: 0.9996 }]), false, "0.0004 left is rounding noise");
  assert.equal(hasQtyLeftToIssue([{ qtyOrdered: 1, qtySent: 0.999 }]), true, "0.001 left can be issued");
  assert.equal(hasQtyLeftToIssue([{ qtyOrdered: 2, qtySent: 2 }, { qtyOrdered: 3, qtySent: 1 }]), true, "any line counts");
  assert.equal(hasQtyLeftToIssue([{ qtyOrdered: 2, qtySent: 2.5 }]), false, "over-sent is not issuable");
});

it("vendor work orders: vendor-safe rows, gated links, no dead issue form on a fully sent rework order", async () => {
  const { prisma } = await testDb();
  const vf = await import("../src/server/api/vendorFlow");
  const { runAction } = await import("../src/server/api/actions");
  const { postMovement } = await import("../src/lib/stock");
  const { can } = await import("../src/lib/permissions");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
  const { VendorWorkOrderCard } = await import("../src/components/VendorWorkOrderCard");
  const { VendorWorkOrderActions } = await import("../src/components/VendorWorkOrderActions");

  const date = new Date("2026-12-18T09:00:00.000Z");
  const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main stores" } });
  const supplier = await prisma.party.create({ data: { code: "SUP-R4", name: "Orion Precision Works", type: "SUPPLIER" } });
  const dept = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
  const mkUser = async (email: string, role: SessionUser["role"], extra: { departmentId?: number; partyId?: number } = {}): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role, ...extra } });
    return { id: u.id, email: u.email, name: u.name, role, departmentId: u.departmentId, partyId: u.partyId };
  };
  const admin = await mkUser("admin@r4.test", "ADMIN");
  const manager = await mkUser("manager@r4.test", "MANAGER");
  const pe = await mkUser("pe@r4.test", "PROJECT_ENGINEER");
  const dh = await mkUser("dh@r4.test", "DEPARTMENT_HEAD", { departmentId: dept.id });
  const vendor = await mkUser("orion@vendor.r4.test", "VENDOR", { partyId: supplier.id });
  const part = await prisma.item.create({ data: { code: "FL-R4-100", name: "Flange blank 100 NB", gstRate: 18 } });
  await postMovement({ itemId: part.id, warehouseId: main.id, date: new Date("2026-12-10T09:00:00.000Z"), refType: "OPENING", refNo: "OPEN-R4", qtyIn: 10 }, prisma);

  const jc = await prisma.jobcard.create({ data: { number: "JC-R4-1", date, itemDescription: "Flange 100 NB", qtyOrdered: 4, status: "IN_PROGRESS", projectEngineerId: pe.id } });
  const drawing = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: jc.id, filename: "flange-d1.pdf", storedName: "r4-test.pdf", mimeType: "application/pdf", size: 100 } });
  const internalNote = "Route the bore check through QC bay 2";
  const assignment = await prisma.assignment.create({ data: { attachmentId: drawing.id, assignedById: pe.id, assignedToId: dh.id, departmentId: dept.id, instructions: internalNote } });

  const created = ok(await call(vf.createVendorWorkOrder({
    partyId: supplier.id, jobcardId: jc.id, assignmentId: assignment.id, departmentId: dept.id, date,
    instructions: "Machine to drawing D-1", lines: [{ itemId: part.id, description: "Machined flange", drawingNumber: "D-1", qtyOrdered: 4, rate: 0, gstRate: 0 }],
  }, admin)));
  const vwoId = Number(created.id);
  const vwoLine = await prisma.vendorWorkOrderLine.findFirstOrThrow({ where: { workOrderId: vwoId } });

  // ── the internal issue form shows only while something is left to issue ──
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
  const withRouter = (el: ReactElement) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, el));
  const actionLine = (qtyOrdered: number, qtySent: number) => ({
    id: vwoLine.id, itemCode: "FL-R4-100", description: "Machined flange", qtyOrdered, qtySent, qtyReceived: 0, qtyRejected: 0, qtyDelivered: 0, qtyUsed: 0, warehouseId: null,
  });
  const actions = (status: string, lines: ReturnType<typeof actionLine>[]) =>
    withRouter(React.createElement(VendorWorkOrderActions, { mode: "internal", workOrderId: vwoId, status, lines, warehouses: [] }));
  assert.match(actions("DRAFT", [actionLine(4, 0)]), /Issue material \/ work to supplier/);
  assert.match(actions("ISSUED", [actionLine(4, 3)]), /Issue material \/ work to supplier/, "a partly issued order can issue the rest");
  assert.equal(actions("ISSUED", [actionLine(1, 1)]), "", "a fully sent order has no issue form");

  ok(await call(vf.issueVendorWorkOrder(vwoId, { warehouseId: main.id, date, lines: [{ workOrderLineId: vwoLine.id, qty: 4 }] }, admin)));
  const delivery = ok(await call(vf.createVendorDelivery({ workOrderId: vwoId, lines: [{ workOrderLineId: vwoLine.id, qty: 4 }] }, vendor)));
  const grn = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(delivery.grnId) }, include: { lines: true } });
  ok(await call(runAction("grn", grn.id, "accept", undefined, {
    accepted: { [String(grn.lines[0].id)]: 2 }, rejectionReasons: { [String(grn.lines[0].id)]: "Bore oversize" },
  }, admin)));
  const rejection = await prisma.vendorRejection.findFirstOrThrow({ where: { grnLineId: grn.lines[0].id } });
  assert.equal(Number(rejection.qty), 2);

  // ── a REWORK disposition names the order it creates; that order is fully sent ──
  const rework = ok(await call(vf.disposeVendorRejection(rejection.id, { type: "REWORK", qty: 1, reason: "Rework the bore", date }, admin)));
  const reworkOrder = await prisma.vendorWorkOrder.findUniqueOrThrow({ where: { id: Number(rework.reworkWorkOrderId) }, include: { lines: true } });
  assert.equal(rework.reworkWorkOrderNumber, reworkOrder.number);
  assert.match(String(rework.reworkWorkOrderNumber), /^VWO-/);
  assert.equal(reworkOrder.status, "ISSUED");
  assert.equal(hasQtyLeftToIssue(reworkOrder.lines.map((l) => ({ qtyOrdered: Number(l.qtyOrdered), qtySent: Number(l.qtySent) }))), false, "born sent: nothing to issue");
  rejected(await call(vf.issueVendorWorkOrder(reworkOrder.id, { warehouseId: main.id, date, lines: [{ workOrderLineId: reworkOrder.lines[0].id, qty: 1 }] }, admin)), 422, /remaining quantity 0/);
  const scrap = ok(await call(vf.disposeVendorRejection(rejection.id, { type: "SCRAP", qty: 1, reason: "Crack at the flange root", date }, admin)));
  assert.deepEqual([scrap.reworkWorkOrderId, scrap.reworkWorkOrderNumber], [null, null], "only REWORK creates an order");

  // ── vendor-safe work-order rows ──
  const internalOnly = ["assignmentId", "departmentId", "department", "projectEngineerId", "assignedById", "assignedToId"];
  const vendorOrders = ok(await call(vf.listVendorWorkOrders(vendor))) as Json[];
  assert.deepEqual(vendorOrders.map((o) => o.id).sort(), [vwoId, reworkOrder.id].sort());
  for (const o of vendorOrders) {
    const keys = keysDeep(o);
    for (const k of internalOnly) assert.ok(!keys.has(k), `${o.number}: the vendor row has no ${k}`);
    assert.equal(o.partyId, supplier.id);
    assert.deepEqual(Object.keys(o.assignment ?? {}), ["attachment"], "only the drawing of the assignment");
    assert.deepEqual(o.assignment.attachment, { id: drawing.id, filename: "flange-d1.pdf" });
    assert.ok(!JSON.stringify(o).includes(internalNote), "the assignment's internal instructions never reach the vendor");
    assert.deepEqual(Object.keys(o.jobcard).sort(), ["id", "itemDescription", "number"]);
  }
  const vo = vendorOrders.find((o) => o.id === vwoId);
  assert.equal(vo.instructions, "Machine to drawing D-1", "the order's own instructions stay");
  assert.deepEqual(vo.lines.map((l: Json) => [l.id, Number(l.qtyOrdered), Number(l.qtySent), Number(l.qtyReceived), Number(l.qtyRejected), l.item.code]), [[vwoLine.id, 4, 4, 2, 2, "FL-R4-100"]]);
  assert.ok(vo.deliveries.some((d: Json) => d.grn?.number === grn.number), "the GRN number of the delivery stays");
  // the portal API answers the same rows (GET /vendor-portal and /vendor-work-orders share the reader)
  const managerOrders = ok(await call(vf.listVendorWorkOrders(manager))) as Json[];
  const mo = managerOrders.find((o) => o.id === vwoId);
  assert.deepEqual(
    [mo.assignmentId, mo.departmentId, mo.department?.name, mo.assignment?.instructions, mo.jobcard?.projectEngineerId],
    [assignment.id, dept.id, "Machining", internalNote, pe.id],
    "internal roles keep the full row",
  );

  // ── vendor-safe rejection rows ──
  const vendorRejections = ok(await call(vf.listVendorRejections(vendor))) as Json[];
  assert.equal(vendorRejections.length, 1);
  const vr = vendorRejections[0];
  const rKeys = keysDeep(vr);
  for (const k of [...internalOnly, "jobcard", "assignment"]) assert.ok(!rKeys.has(k), `the vendor rejection row has no ${k}`);
  assert.deepEqual([vr.partyId, vr.number, Number(vr.qty), Number(vr.qtyResolved), vr.status, vr.reason], [supplier.id, rejection.number, 2, 2, "RESOLVED", "Bore oversize"]);
  assert.deepEqual(vr.grnLine, { grn: { id: grn.id, number: grn.number, status: "ACCEPTED" } }, "only the GRN the pages show, no receipt line internals");
  assert.deepEqual(vr.workOrderLine.workOrder, { id: vwoId, number: created.number });
  assert.equal(Number(vr.workOrderLine.qtyOrdered), 4);
  assert.deepEqual(vr.dispositions.map((d: Json) => [d.type, Number(d.qty), d.reworkWorkOrder?.number ?? null]).sort(), [["REWORK", 1, reworkOrder.number], ["SCRAP", 1, null]]);
  assert.ok(!rKeys.has("createdById"), "the vendor sees what was decided, not which internal user decided it");
  const mr = (ok(await call(vf.listVendorRejections(manager))) as Json[])[0];
  assert.ok(mr.dispositions.length === 2 && mr.dispositions.every((d: Json) => d.createdById === admin.id), "internal rows keep who disposed each piece");
  assert.deepEqual(
    [mr.workOrderLine.workOrder.departmentId, mr.workOrderLine.workOrder.jobcard?.projectEngineerId, mr.workOrderLine.workOrder.assignment?.assignedById, mr.workOrderLine.workOrder.assignment?.assignedToId, Number(mr.grnLine.qtyAccepted)],
    [dept.id, pe.id, pe.id, dh.id, 2],
    "internal roles keep the full rejection row",
  );

  // ── the card: department only internally, GRN / jobwork links only for roles that can open them ──
  const row = await prisma.vendorWorkOrder.findUniqueOrThrow({ where: { id: vwoId }, include: vf.VWO_INCLUDE });
  const jobwork = await prisma.jobworkChallan.findFirstOrThrow({ where: { vendorWorkOrderId: vwoId } });

  // ── no stock warehouse reaches a VENDOR login, at any depth; internal rows keep it ──
  const warehouseKeys = (value: unknown) => [...keysDeep(value)].filter((k) => /^warehouse(Id)?$/.test(k));
  const rejectionRow = await prisma.vendorRejection.findUniqueOrThrow({ where: { id: rejection.id }, include: vf.VENDOR_REJECTION_INCLUDE });
  assert.deepEqual(warehouseKeys(vf.toVendorWorkOrder(row)), [], "toVendorWorkOrder");
  assert.deepEqual(warehouseKeys(vf.toVendorRejection(rejectionRow)), [], "toVendorRejection");
  assert.deepEqual(warehouseKeys(vendorOrders), [], "GET /api/vendor-portal (and /api/vendor-work-orders) as a vendor");
  assert.deepEqual(warehouseKeys(vendorRejections), [], "GET /api/vendor-rejections as a vendor");
  assert.deepEqual(row.lines.map((l) => [l.warehouseId, l.warehouse?.code]), [[main.id, "WH-MAIN"]], "the internal row keeps each line's fixed warehouse");
  assert.deepEqual([mo.lines[0].warehouseId, mo.lines[0].warehouse?.code, mo.jobworkChallans[0].warehouseId], [main.id, "WH-MAIN", main.id], "internal API rows keep line and challan warehouses");
  assert.ok("warehouseId" in mr && "warehouse" in mr, "the internal rejection row keeps its warehouse fields");
  assert.equal(mr.workOrderLine.warehouseId, main.id);

  const card =(order: VendorOrderRecord, mode: "internal" | "vendor", role: string) =>
    withRouter(React.createElement(VendorWorkOrderCard, { order, mode, role }));
  const vendorHtml = card(vf.toVendorWorkOrder(row), "vendor", "VENDOR");
  assert.ok(!vendorHtml.includes("Machining"), "no department in vendor mode");
  assert.ok(!vendorHtml.includes('href="/grn/') && !vendorHtml.includes('href="/jobwork/'), "a vendor gets no internal links");
  assert.ok(vendorHtml.includes(`GRN ${grn.number}`) && vendorHtml.includes("flange-d1.pdf"));
  assert.ok(!vendorHtml.includes("Fixed warehouse") && !vendorHtml.includes("WH-MAIN"), "no stock warehouse column in vendor mode");
  const managerHtml = card(row, "internal", "MANAGER");
  assert.ok(managerHtml.includes("Machining"));
  assert.ok(managerHtml.includes("Fixed warehouse") && managerHtml.includes("WH-MAIN"), "the internal card shows each line's fixed warehouse");
  assert.ok(managerHtml.includes(`href="/grn/${grn.id}"`) && managerHtml.includes(`href="/jobwork/${jobwork.id}"`));
  assert.deepEqual([can("DEPARTMENT_HEAD", "grn", "read"), can("DEPARTMENT_HEAD", "jobwork", "read")], [false, false]);
  const dhHtml = card(row, "internal", "DEPARTMENT_HEAD");
  assert.ok(!dhHtml.includes('href="/grn/') && !dhHtml.includes('href="/jobwork/'), "no links a department head cannot open");
  assert.ok(dhHtml.includes(`GRN ${grn.number}`) && dhHtml.includes(jobwork.number), "the numbers stay as plain text");
  assert.deepEqual([can("PROJECT_ENGINEER", "grn", "read"), can("PROJECT_ENGINEER", "jobwork", "read")], [true, false]);
  const peHtml = card(row, "internal", "PROJECT_ENGINEER");
  assert.ok(peHtml.includes(`href="/grn/${grn.id}"`) && !peHtml.includes('href="/jobwork/'));
});

it("vendor work-order issue: with no source picked, a line fixed by an earlier issue issues from its warehouse", async () => {
  const { prisma } = await testDb();
  const vf = await import("../src/server/api/vendorFlow");
  const { postMovement } = await import("../src/lib/stock");
  const date = new Date("2026-12-18T09:00:00.000Z");
  // The file shares one DB: WH-MAIN may exist already.
  const main = await prisma.warehouse.findFirst({ where: { code: "WH-MAIN" } }) ?? await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main stores" } });
  const rm = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material stores" } });
  const supplier = await prisma.party.create({ data: { code: "SUP-R4W", name: "Kestrel Turning Works", type: "SUPPLIER" } });
  const u = await prisma.user.create({ data: { email: "admin@r4w.test", name: "admin", passwordHash: "x", role: "ADMIN" } });
  const admin: SessionUser = { id: u.id, email: u.email, name: u.name, role: "ADMIN", departmentId: u.departmentId, partyId: u.partyId };
  const dept = await prisma.department.create({ data: { code: "TRN", name: "Turning" } });
  const bar = await prisma.item.create({ data: { code: "RB-R4-40", name: "Round bar EN8 40 mm", gstRate: 18 } });
  for (const wh of [main, rm]) {
    await postMovement({ itemId: bar.id, warehouseId: wh.id, date: new Date("2026-12-10T09:00:00.000Z"), refType: "OPENING", refNo: `OPEN-${wh.code}`, qtyIn: 20 }, prisma);
  }
  const mkOrder = async (lineCount: number) => {
    const created = ok(await call(vf.createVendorWorkOrder({
      partyId: supplier.id, departmentId: dept.id, date, lines: Array.from({ length: lineCount }, (_, i) => ({ itemId: bar.id, description: `Turned shaft ${i + 1}`, qtyOrdered: 6, rate: 0, gstRate: 0 })),
    }, admin)));
    return { id: Number(created.id), lines: await prisma.vendorWorkOrderLine.findMany({ where: { workOrderId: Number(created.id) }, orderBy: { id: "asc" } }) };
  };
  const issue = (id: number, lines: { workOrderLineId: number; qty: number }[], warehouseId?: number) =>
    call(vf.issueVendorWorkOrder(id, { ...(warehouseId ? { warehouseId } : {}), date, lines }, admin));
  const stockOut = async (jobworkId: number) =>
    (await prisma.stockLedger.findMany({ where: { refType: "JOBWORK_OUT", refId: jobworkId } })).map((m) => [m.warehouseId, Number(m.qtyOut)]);
  const lineOf = (id: number) => prisma.vendorWorkOrderLine.findUniqueOrThrow({ where: { id } });

  // a partial issue from WH-RM fixes the line to WH-RM
  const a = await mkOrder(1);
  const first = ok(await issue(a.id, [{ workOrderLineId: a.lines[0].id, qty: 2 }], rm.id));
  assert.equal((await lineOf(a.lines[0].id)).warehouseId, rm.id);
  assert.deepEqual(await stockOut(Number(first.jobworkId)), [[rm.id, 2]]);
  // WH-MAIN given explicitly: 422 that names the fixed warehouse
  rejected(await issue(a.id, [{ workOrderLineId: a.lines[0].id, qty: 1 }], main.id), 422, /fixed to warehouse WH-RM: pick it as the source warehouse/);
  // no source picked (the form's "Default main warehouse"): issues from WH-RM, no longer 422 against WH-MAIN
  const second = ok(await issue(a.id, [{ workOrderLineId: a.lines[0].id, qty: 2 }]));
  assert.deepEqual(await stockOut(Number(second.jobworkId)), [[rm.id, 2]], "the stock-out is from WH-RM");
  assert.equal((await prisma.jobworkChallan.findUniqueOrThrow({ where: { id: Number(second.jobworkId) } })).warehouseId, rm.id);
  assert.deepEqual([Number((await lineOf(a.lines[0].id)).qtySent), (await lineOf(a.lines[0].id)).warehouseId], [4, rm.id]);

  // a line not fixed yet, no source picked: WH-MAIN, as before
  const b = await mkOrder(1);
  const fresh = ok(await issue(b.id, [{ workOrderLineId: b.lines[0].id, qty: 1 }]));
  assert.deepEqual(await stockOut(Number(fresh.jobworkId)), [[main.id, 1]]);

  // lines fixed to two warehouses: no single source, so WH-MAIN and the WH-RM line answers 422
  const c = await mkOrder(2);
  ok(await issue(c.id, [{ workOrderLineId: c.lines[0].id, qty: 1 }], rm.id));
  ok(await issue(c.id, [{ workOrderLineId: c.lines[1].id, qty: 1 }], main.id));
  rejected(await issue(c.id, c.lines.map((l) => ({ workOrderLineId: l.id, qty: 1 }))), 422, /WH-RM/);
  const challans = await prisma.jobworkChallan.findMany({ where: { vendorWorkOrderId: { in: [a.id, b.id, c.id] } }, select: { id: true } });
  assert.equal(challans.length, 5, "a rejected issue creates no challan");
  assert.equal(await prisma.stockLedger.count({ where: { refType: "JOBWORK_OUT", refId: { in: challans.map((jw) => jw.id) } } }), 5, "a rejected issue posts no stock");

  // the first issue moves a draft to ISSUED; a later issue keeps an order the vendor has started IN_PROGRESS
  const statusOf = async (id: number) => (await prisma.vendorWorkOrder.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
  const d = await mkOrder(1);
  assert.equal(await statusOf(d.id), "DRAFT");
  ok(await issue(d.id, [{ workOrderLineId: d.lines[0].id, qty: 1 }], rm.id));
  assert.equal(await statusOf(d.id), "ISSUED");
  await prisma.vendorWorkOrder.update({ where: { id: d.id }, data: { status: "IN_PROGRESS" } });
  ok(await issue(d.id, [{ workOrderLineId: d.lines[0].id, qty: 1 }], rm.id));
  assert.equal(await statusOf(d.id), "IN_PROGRESS", "a later issue does not drop IN_PROGRESS back to ISSUED");
});

/** Hook calls after the component's first early `if (...) return` would break the rules of hooks. */
function hooksAfterFirstEarlyReturn(source: string, component: string): string[] {
  const body = source.slice(source.indexOf(`export function ${component}`));
  const early = body.search(/^\s*if \(.*\) return\b/m);
  assert.ok(early > 0, `${component} has an early return`);
  return [...body.slice(early).matchAll(/\buse(State|Router|Effect|Memo|Callback|Ref|Transition|Context)\s*\(/g)].map((m) => m[0]);
}

it("VendorWorkOrderActions (internal): the source starts on the single fixed warehouse; the default locks a line fixed elsewhere", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
  const { VendorWorkOrderActions } = await import("../src/components/VendorWorkOrderActions");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
  const main = { id: 1, code: "WH-MAIN", name: "Main stores" };
  const rm = { id: 2, code: "WH-RM", name: "Raw material stores" };
  const line = (qtySent: number, warehouseId: number | null) => ({
    id: 11, itemCode: "RB-R4-40", description: "Turned shaft", qtyOrdered: 6, qtySent, qtyReceived: 0, qtyRejected: 0, qtyDelivered: 0, qtyUsed: 0, warehouseId,
  });
  const render = (warehouses: typeof main[], lines: ReturnType<typeof line>[]) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never },
    React.createElement(VendorWorkOrderActions, { mode: "internal", workOrderId: 5, status: "ISSUED", lines, warehouses })));
  const selected = (html: string) => [...html.matchAll(/<option\b[^>]*>/g)].map((m) => m[0]).filter((tag) => /\bselected=""/.test(tag)).map((tag) => tag.match(/\bvalue="([^"]*)"/)?.[1]);
  const qtyInput = (html: string) => html.match(/<input\b[^>]*aria-label="Issue quantity for RB-R4-40"[^>]*>/)?.[0] ?? "";

  const offered = render([main, rm], [line(2, rm.id)]);
  assert.deepEqual(selected(offered), [String(rm.id)], "a partly sent line fixed to WH-RM starts the source on WH-RM");
  assert.ok(qtyInput(offered) && !/\bdisabled=""/.test(qtyInput(offered)), "its quantity can be entered");
  assert.ok(!offered.includes("line fixed to"));

  const notOffered = render([main], [line(2, rm.id)]);
  assert.deepEqual(selected(notOffered), [""], "WH-RM not on offer: the default stays");
  assert.match(qtyInput(notOffered), /\bdisabled=""/, "the default (WH-MAIN) cannot issue a line fixed to WH-RM");
  assert.ok(notOffered.includes("line fixed to"), "the hint says the line is fixed elsewhere");
  assert.ok(render([main, rm], [line(2, main.id)]).includes("Issue quantity for RB-R4-40"));
  assert.deepEqual(selected(render([main, rm], [line(2, main.id)])), [String(main.id)], "fixed to WH-MAIN: starts on WH-MAIN");
  assert.ok(!/\bdisabled=""/.test(qtyInput(render([main, rm], [line(2, main.id)]))));

  const unfixed = render([main, rm], [line(0, null)]);
  assert.deepEqual(selected(unfixed), [""], "a line not fixed yet keeps the default");
  assert.ok(!/\bdisabled=""/.test(qtyInput(unfixed)));

  const source = fs.readFileSync(path.join(__dirname, "..", "src", "components", "VendorWorkOrderActions.tsx"), "utf8");
  assert.deepEqual(hooksAfterFirstEarlyReturn(source, "VendorWorkOrderActions"), []);
  // The last issue removes the form, not its confirmation (the early return renders the message).
  assert.match(source, /if \(!canIssue && !canDeliver && !canSubmit\) return message \? <p role="status"/);
});

it("VendorWorkOrderActions (internal): a serial-tracked line picks serial numbers in the source warehouse instead of a quantity", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
  const { VendorWorkOrderActions } = await import("../src/components/VendorWorkOrderActions");
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
  const main = { id: 1, code: "WH-MAIN", name: "Main stores" };
  const rm = { id: 2, code: "WH-RM", name: "Raw material stores" };
  const line = { id: 21, itemCode: "PMP-R5", description: "Pump casing", qtyOrdered: 2, qtySent: 0, qtyReceived: 0, qtyRejected: 0, qtyDelivered: 0, qtyUsed: 0, warehouseId: null };
  const serials = [
    { id: 101, serialNo: "PC-0001", warehouseId: main.id, lotNo: "LOT-A" },
    { id: 102, serialNo: "PC-0002", warehouseId: main.id, lotNo: "LOT-A" },
    { id: 103, serialNo: "PC-0009", warehouseId: rm.id, lotNo: "LOT-B" },
  ];
  const render = (serialsByLine?: Record<number, typeof serials>) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never },
    React.createElement(VendorWorkOrderActions, { mode: "internal", workOrderId: 5, status: "ISSUED", lines: [line], warehouses: [main, rm], serialsByLine })));
  const html = render({ [line.id]: serials });
  assert.ok(html.includes("Send serial PC-0001") && html.includes("Send serial PC-0002"), "units in the source warehouse (default WH-MAIN) are offered");
  assert.ok(!html.includes("PC-0009"), "a unit in another store is not");
  assert.ok(!html.includes("Issue quantity for PMP-R5"), "no free quantity box: the quantity is the number of serials");
  assert.match(html, /0 of max 2 picked/);
  assert.match(render({ [line.id]: [] }), /No serial numbers of PMP-R5 are in stock in released lots in WH-MAIN/);
  assert.ok(render().includes("Issue quantity for PMP-R5"), "an untracked line keeps its quantity box");
});

it("VendorRejectionDispositionForm: hooks above every early return; once resolved it renders only its confirmation", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
  const { VendorRejectionDispositionForm } = await import("../src/components/VendorRejectionDispositionForm");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
  const form = (remaining: number, readOnly = false) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never },
    React.createElement(VendorRejectionDispositionForm, { rejectionId: 7, number: "VREJ-R4-1", remaining, readOnly })));

  const resolved = form(0);
  assert.equal(resolved, "", "resolved and nothing confirmed in this session: no output");
  assert.ok(!resolved.includes("Save disposition"), "no dispose button once resolved");
  assert.equal(form(2, true), "", "a read-only role gets no form");
  assert.match(form(2), /Save disposition/);

  const source = fs.readFileSync(path.join(__dirname, "..", "src", "components", "VendorRejectionDispositionForm.tsx"), "utf8");
  assert.deepEqual(hooksAfterFirstEarlyReturn(source, "VendorRejectionDispositionForm"), [], "no hook call after the first return");
  assert.match(source, /if \(remaining <= 0\) return message \? <p[^>]*>\{message\}<\/p> : null;/, "the resolved branch returns the confirmation message");
  assert.doesNotMatch(source, /if \(readOnly \|\| remaining <= 0\) return null/, "the old early return that unmounted the confirmation is gone");
});
