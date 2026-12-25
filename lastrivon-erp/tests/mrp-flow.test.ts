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
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
}

it("MRP run: demand + supply snapshot, conversion to requisition / jobcards, status machine and permissions", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const mrp = await import("../src/server/api/mrp");
    const { mrpExt } = await import("../src/server/api/ext/mrp");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { todayISO } = await import("../src/lib/format");
    const { addDaysIso } = await import("../src/lib/mrp");
    const today = todayISO();
    const YY = today.slice(2, 4);
    const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

    /* ── masters ── */
    const dept = await prisma.department.create({ data: { code: "PLAN", name: "Planning" } });
    const mk = async (email: string, role: string, extra: Record<string, unknown> = {}): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never, ...extra } });
      return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
    };
    const admin = await mk("admin@mrp.test", "ADMIN");
    const staff = await mk("staff@mrp.test", "STAFF", { departmentId: dept.id });
    const pe = await mk("pe@mrp.test", "PROJECT_ENGINEER");
    const dh = await mk("dh@mrp.test", "DEPARTMENT_HEAD", { departmentId: dept.id });
    const operator = await mk("op@mrp.test", "OPERATOR");
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    const whMain = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const whRm = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } });
    const whOld = await prisma.warehouse.create({ data: { code: "WH-OLD", name: "Closed store", isActive: false } });
    const customer = await prisma.party.create({ data: { code: "C-0001", name: "Demo Pumps Pvt Ltd", type: "CUSTOMER" } });
    const supplier = await prisma.party.create({ data: { code: "S-0001", name: "Demo Steels", type: "SUPPLIER" } });
    const vendorUser = await mk("vendor@mrp.test", "VENDOR", { partyId: supplier.id });

    const item = (code: string, data: Record<string, unknown> = {}) =>
      prisma.item.create({ data: { code, name: code, uomId: nos.id, ...data } as never });
    const fg = await item("FG-VALVE", { type: "FINISHED", leadTimeDays: 2, standardCost: 500 });
    const sub = await item("SUB-BODY", { type: "SEMI_FINISHED", leadTimeDays: 1 });
    const rm = await item("RM-BAR", { type: "RAW_MATERIAL", purchaseRate: 50, leadTimeDays: 10 });
    const bolt = await item("HW-BOLT", { type: "RAW_MATERIAL", purchaseRate: 2, reorderQty: 100 });
    const kit = await item("KIT-HW", { type: "FINISHED" });
    const oil = await item("CON-OIL", { type: "CONSUMABLE", minStock: 10, maxStock: 30, purchaseRate: 100 });
    const svc = await item("SVC-PAINT", { type: "SERVICE" });

    await prisma.bom.create({
      data: {
        code: "BOM-VALVE", name: "Valve", finishedItemId: fg.id,
        items: { create: [{ itemId: sub.id, qty: 1, sequence: 1 }, { itemId: bolt.id, qty: 4, sequence: 2 }, { itemId: rm.id, qty: 0.5, scrapPct: 10, sequence: 3 }] },
      },
    });
    await prisma.bom.create({ data: { code: "BOM-BODY", name: "Body", finishedItemId: sub.id, items: { create: [{ itemId: rm.id, qty: 2 }] } } });
    await prisma.bom.create({ data: { code: "BOM-KIT", name: "Hardware kit", finishedItemId: kit.id, bomType: "KIT", items: { create: [{ itemId: bolt.id, qty: 4 }] } } });
    await prisma.itemVendor.create({ data: { itemId: rm.id, partyId: supplier.id, isPreferred: true, moq: 60, leadTimeDays: 5, lastRate: 48 } });
    await prisma.routingOperation.create({ data: { itemId: sub.id, sequence: 10, operationName: "Turning", setupMinutes: 30, runMinutesPerUnit: 15 } });

    const stock = async (itemId: number, warehouseId: number, qty: number) =>
      prisma.stockLedger.create({ data: { itemId, warehouseId, date: day(today), refType: "OPENING", qtyIn: qty, qtyOut: 0, balance: qty } });
    await stock(rm.id, whRm.id, 10);
    await stock(bolt.id, whMain.id, 20);
    await stock(oil.id, whMain.id, 4);
    await stock(sub.id, whOld.id, 2); // inactive store: not counted by default

    const so = await prisma.salesOrder.create({
      data: {
        number: `SO-${YY}-00001`, date: day(today), partyId: customer.id, status: "CONFIRMED",
        lines: { create: [
          { itemId: fg.id, description: "Valve", qty: 10, qtyDispatched: 2, rate: 1000 },
          { itemId: kit.id, description: "Kit", qty: 5, rate: 50 },
        ] },
      },
    });
    await prisma.salesOrder.create({
      data: { number: `SO-${YY}-00002`, date: day(today), partyId: customer.id, status: "DRAFT", lines: { create: [{ itemId: fg.id, description: "Draft", qty: 99, rate: 1 }] } },
    });
    await prisma.purchaseOrder.create({
      data: { number: `PO-${YY}-00001`, date: day(today), expectedDate: day(addDaysIso(today, 3)), partyId: supplier.id, status: "DRAFT", lines: { create: [{ itemId: rm.id, description: "Bar", qty: 5, rate: 50 }] } },
    });
    await prisma.purchaseOrder.create({
      data: { number: `PO-${YY}-00002`, date: day(today), partyId: supplier.id, status: "RECEIVED", lines: { create: [{ itemId: rm.id, description: "Bar", qty: 50, qtyReceived: 50, rate: 50 }] } },
    });
    await prisma.purchaseRequisition.create({
      data: { number: `REQ-${YY}-00090`, date: day(today), status: "PENDING_APPROVAL", lines: { create: [{ itemId: bolt.id, qty: 10 }] } },
    });
    const draftReq = await prisma.purchaseRequisition.create({
      data: { number: `REQ-${YY}-00091`, date: day(today), status: "DRAFT", lines: { create: [{ itemId: rm.id, qty: 7 }] } },
    });
    await prisma.jobcard.create({
      data: { number: `JC-${YY}-00900`, date: day(today), startDate: day(today), itemId: fg.id, itemDescription: "Valve", qtyOrdered: 3, qtyProduced: 1, status: "IN_PROGRESS" },
    });
    const ledgerBefore = await prisma.stockLedger.count();

    /* ── validation ── */
    rejected(await call(mrp.createMrpRun({ horizonDays: 0 }, admin)), 400, /Horizon/);
    rejected(await call(mrp.createMrpRun({ includeSalesOrders: false, includeMinStock: false, includeForecast: false }, admin)), 400, /demand source/);
    rejected(await call(mrp.createMrpRun({ warehouseIds: [whOld.id] }, admin)), 422, /active warehouses/);
    rejected(await call(mrp.createMrpRun({ manualLines: [{ itemId: fg.id, qty: 1, date: addDaysIso(today, 45) }] }, admin)), 422, /between/);
    rejected(await call(mrp.createMrpRun({ manualLines: [{ itemId: svc.id, qty: 1, date: today }] }, admin)), 422, /service/);
    rejected(await call(mrp.createMrpRun({ manualLines: [{ itemId: fg.id, qty: 0, date: today }] }, admin)), 400, /greater than zero/);
    rejected(await call(mrp.createMrpRun({}, operator)), 403);
    assert.equal(await prisma.mrpRun.count(), 0, "rejected runs leave nothing behind");

    /* ── run 1 ── */
    const created = ok(await call(mrp.createMrpRun({ horizonDays: 30, notes: "Weekly plan" }, admin)));
    assert.equal(created.number, `MRP-${YY}-00001`);
    const run1 = await prisma.mrpRun.findUniqueOrThrow({ where: { id: created.id }, include: { lines: { include: { item: true } }, demands: true } });
    assert.equal(run1.status, "COMPLETED");
    assert.ok(run1.completedAt);
    assert.equal(run1.createdById, admin.id);
    assert.equal(run1.warehouseIds, null, "all active stores");
    const L = (code: string) => {
      const line = run1.lines.find((l) => l.item.code === code);
      assert.ok(line, `line for ${code}`);
      return line;
    };
    const num = (v: unknown) => Number(v);

    const fgL = L("FG-VALVE");
    assert.equal(fgL.action, "MAKE");
    assert.equal(fgL.level, 0);
    assert.equal(num(fgL.grossRequirement), 8, "10 ordered - 2 dispatched; the draft SO is not demand");
    assert.equal(num(fgL.wipQty), 2, "jobcard 3 ordered - 1 produced");
    assert.equal(num(fgL.netRequirement), 6);
    assert.equal(num(fgL.plannedQty), 6);
    assert.equal(fgL.isLate, true, "2-day lead time for a demand needed today");
    assert.equal(fgL.orderDate?.toISOString().slice(0, 10), addDaysIso(today, -2));

    const subL = L("SUB-BODY");
    assert.equal(subL.level, 1);
    assert.equal(num(subL.onHand), 0, "stock in an inactive store is not counted");
    assert.equal(num(subL.grossRequirement), 8, "6 planned valves + 2 still open on the jobcard");
    assert.equal(num(subL.plannedQty), 8);

    const boltL = L("HW-BOLT");
    assert.equal(boltL.action, "PURCHASE");
    // WIP 2 x 4 + valves 6 x 4 + kits 5 x 4
    assert.equal(num(boltL.grossRequirement), 52);
    assert.equal(num(boltL.requisitionQty), 10, "pending-approval requisition counts");
    assert.equal(num(boltL.netRequirement), 22);
    assert.equal(num(boltL.plannedQty), 100, "rounded up to the reorder quantity");

    const rmL = L("RM-BAR");
    assert.equal(rmL.level, 2, "low-level code: RM is used under the valve and under the body");
    // 2 x 0.5 x 1.1 (WIP) + 6 x 0.5 x 1.1 + 8 x 2
    assert.equal(num(rmL.grossRequirement), 20.4);
    assert.equal(num(rmL.poQty), 5, "draft PO counts; the received PO does not");
    assert.equal(num(rmL.requisitionQty), 0, "draft requisitions are not supply");
    assert.equal(num(rmL.netRequirement), 5.4);
    assert.equal(num(rmL.plannedQty), 60, "raised to the vendor MOQ");
    assert.equal(rmL.vendorId, supplier.id, "preferred item vendor");
    assert.equal(rmL.leadTimeDays, 5, "vendor lead time wins over the item's 10 days");
    assert.equal(num(rmL.rate), 50);
    assert.match(rmL.remarks ?? "", new RegExp(`${draftReq.number}.*not counted`));
    const rmPegs = JSON.parse(rmL.pegging ?? "[]") as { source: string }[];
    assert.deepEqual([...new Set(rmPegs.map((p) => p.source))].sort(), ["PARENT", "WIP"]);

    const kitL = L("KIT-HW");
    assert.equal(kitL.action, "MAKE");
    assert.equal(num(kitL.plannedQty), 5);

    const oilL = L("CON-OIL");
    assert.equal(num(oilL.safetyStock), 10);
    assert.equal(num(oilL.netRequirement), 6);
    assert.equal(num(oilL.plannedQty), 26, "topped up to max stock 30");

    assert.equal(run1.lineCount, 6);
    assert.equal(run1.purchaseCount, 3);
    assert.equal(run1.makeCount, 3);
    assert.equal(run1.lateCount, 3);
    assert.equal(num(run1.purchaseValue), 26 * 100 + 100 * 2 + 60 * 50);
    assert.deepEqual(run1.demands.map((d) => d.source).sort(), ["MIN_STOCK", "SALES_ORDER", "SALES_ORDER"]);
    const soDemand = run1.demands.find((d) => d.itemId === fg.id)!;
    assert.equal(soDemand.salesOrderId, so.id);
    assert.equal(soDemand.sourceRef, `SO-${YY}-00001 line 1`);
    assert.equal(await prisma.stockLedger.count(), ledgerBefore, "a run posts no stock");
    assert.equal(await prisma.journalEntry.count(), 0, "a run posts no journal");
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "MrpRun", entityId: run1.id, action: "CREATE" } }));

    /* ── read + field-level visibility ── */
    const detail = ok(await call(mrp.getMrpRun(run1.id, admin)));
    assert.equal(detail.lines.length, 6);
    assert.equal(detail.notes, "Weekly plan");
    const dhView = await mrp.getMrpRunDetail(run1.id, dh);
    assert.ok(dhView);
    assert.equal(dhView.counts.purchaseValue, null, "no purchase values without purchase-order access");
    assert.ok(dhView.lines.every((l) => l.onHand === null && l.rate === null && l.value === null), "no stock / rates for a department head");
    assert.equal(dhView.lines.find((l) => l.itemCode === "FG-VALVE")!.plannedQty, 6);
    rejected(await call(mrp.getMrpRun(99999, admin)), 404);
    const list = ok(await call(mrp.listMrpRuns(admin)));
    assert.equal(list[0].number, `MRP-${YY}-00001`);

    /* ── route permissions (deny by default) ── */
    const route = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, user: SessionUser) => authorizeRoute(method, path.split("/").filter(Boolean), user);
    assert.equal(route("GET", "mrp-runs", dh), null, "department head may read plans");
    assert.equal(route("GET", `mrp-runs/${run1.id}`, pe), null);
    assert.equal(route("POST", "mrp-runs", staff), null);
    assert.equal(route("POST", `mrp-runs/${run1.id}/convert-purchase`, staff), null);
    assert.equal(route("POST", "mrp-runs", pe)?.status, 403, "project engineer has read-only MRP");
    assert.equal(route("POST", `mrp-runs/${run1.id}/convert-make`, dh)?.status, 403);
    assert.equal(route("GET", "mrp-runs", operator)?.status, 403);
    assert.equal(route("GET", "mrp-runs", vendorUser)?.status, 403);
    assert.equal(route("POST", "mrp-forecasts", pe)?.status, 403);
    assert.equal(route("POST", `mrp-runs/${run1.id}/explode`, admin)?.status, 404, "undeclared routes are unknown");
    assert.equal(route("DELETE", `mrp-runs/${run1.id}`, admin)?.status, 404);
    assert.equal(mrpExt.permission?.("PUT", ["mrp-runs", String(run1.id)]), undefined);

    /* ── convert PURCHASE lines → one draft requisition ── */
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [rmL.id] }, pe)), 403);
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [] }, staff)), 400, /at least one/);
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [rmL.id, rmL.id] }, staff)), 400, /twice/);
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [fgL.id] }, staff)), 422, /make line/);
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [999999] }, staff)), 422, /do not belong/);
    // one requisition per conversion, and the requisition module edits / converts at most 100 lines
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: Array.from({ length: 101 }, (_, i) => i + 1) }, staff)), 400, /at most 100 lines/);
    const conv = ok(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [rmL.id, boltL.id] }, staff)));
    const req = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: conv.requisitionId }, include: { lines: { include: { item: true } } } });
    assert.equal(req.status, "DRAFT");
    assert.equal(req.number, `REQ-${YY}-00001`);
    assert.equal(req.requestedById, staff.id);
    assert.equal(req.departmentId, dept.id);
    assert.equal(req.priority, "HIGH", "a late line makes the requisition high priority");
    assert.match(req.purpose ?? "", new RegExp(`MRP MRP-${YY}-00001`));
    assert.equal(req.requiredBy?.toISOString().slice(0, 10), today);
    const reqRm = req.lines.find((l) => l.itemId === rm.id)!;
    assert.equal(Number(reqRm.qty), 60);
    assert.equal(Number(reqRm.estRate), 50);
    assert.equal(reqRm.vendorId, supplier.id);
    assert.match(reqRm.remarks ?? "", new RegExp(`MRP-${YY}-00001.*LATE`));
    const reqBolt = req.lines.find((l) => l.itemId === bolt.id)!;
    assert.equal(Number(reqBolt.qty), 100);
    assert.equal(Number(reqBolt.estRate), 2);
    assert.equal(reqBolt.vendorId, null);
    const afterConv = await prisma.mrpLine.findMany({ where: { id: { in: [rmL.id, boltL.id] } } });
    assert.ok(afterConv.every((l) => l.status === "CONVERTED" && l.requisitionId === req.id));
    const firmed = await prisma.mrpRun.findUniqueOrThrow({ where: { id: run1.id } });
    assert.equal(firmed.status, "FIRMED");
    assert.equal(firmed.firmedById, staff.id);
    assert.ok(firmed.firmedAt);
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [rmL.id] }, staff)), 409, /already converted/);

    /* ── convert MAKE lines → draft jobcards ── */
    rejected(await call(mrp.convertMakeLines(run1.id, { lineIds: [fgL.id] }, dh)), 403);
    rejected(await call(mrp.convertMakeLines(run1.id, { lineIds: [kitL.id] }, admin)), 422, /kit/);
    rejected(await call(mrp.convertMakeLines(run1.id, { lineIds: [oilL.id] }, admin)), 422, /purchase line/);
    const made = ok(await call(mrp.convertMakeLines(run1.id, { lineIds: [fgL.id, subL.id] }, admin)));
    assert.equal(made.jobcards.length, 2);
    assert.equal(made.failed.length, 0);
    const jcFg = await prisma.jobcard.findUniqueOrThrow({ where: { id: made.jobcards.find((j: Json) => j.lineId === fgL.id).jobcardId }, include: { notes: true, operations: true } });
    assert.equal(jcFg.status, "DRAFT");
    assert.equal(jcFg.itemId, fg.id);
    assert.equal(Number(jcFg.qtyOrdered), 6);
    assert.equal(jcFg.priority, "HIGH");
    assert.equal(jcFg.partyId, customer.id, "pegged to one sales order: the customer is carried over");
    assert.equal(jcFg.startDate?.toISOString().slice(0, 10), today, "a late order starts today");
    assert.match(jcFg.remarks ?? "", new RegExp(`MRP-${YY}-00001`));
    assert.ok(jcFg.notes.some((n) => n.kind === "BOM"), "the BOM link is recorded on the jobcard");
    const madeFg = made.jobcards.find((j: Json) => j.lineId === fgL.id);
    assert.equal(madeFg.operations, 0, "no routing for the valve: no operations");
    assert.equal(madeFg.routingError, null);
    assert.equal(jcFg.operations.length, 0);
    const madeSub = made.jobcards.find((j: Json) => j.lineId === subL.id);
    assert.equal(madeSub.operations, 1);
    assert.equal(madeSub.routingError, null);
    const turning = await prisma.routingOperation.findFirstOrThrow({ where: { itemId: sub.id } });
    const jcSub = await prisma.jobcard.findUniqueOrThrow({ where: { id: madeSub.jobcardId }, include: { operations: true, notes: true } });
    assert.equal(jcSub.operations.length, 1, "routing operations are applied");
    assert.equal(jcSub.operations[0].processName, "Turning");
    assert.equal(Number(jcSub.operations[0].estimatedHours), 2.5, "(30 setup + 15 x 8) / 60");
    assert.equal(jcSub.operations[0].routingOperationId, turning.id, "operations keep their routing link (as Apply routing does)");
    assert.ok(jcSub.operations[0].plannedStart && jcSub.operations[0].plannedEnd, "operations are scheduled");
    assert.ok(jcSub.notes.some((n) => n.kind === "ROUTING"), "the routing note is recorded");
    assert.ok(jcSub.notes.some((n) => n.kind === "COMMENT" && n.body.includes(`MRP-${YY}-00001`)), "the MRP origin is noted");
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "Jobcard", entityId: jcSub.id, action: "APPLY_ROUTING" } }));
    const madeLines = await prisma.mrpLine.findMany({ where: { id: { in: [fgL.id, subL.id] } } });
    assert.ok(madeLines.every((l) => l.status === "CONVERTED" && l.jobcardId));
    rejected(await call(mrp.convertMakeLines(run1.id, { lineIds: [fgL.id] }, admin)), 409, /already converted/);

    /* ── ignore / reopen ── */
    rejected(await call(mrp.ignoreLines(run1.id, { lineIds: [oilL.id], reason: "no" }, staff)), 400, /reason/);
    ok(await call(mrp.ignoreLines(run1.id, { lineIds: [oilL.id], reason: "Stock transfer arriving from the branch" }, staff)));
    const ignored = await prisma.mrpLine.findUniqueOrThrow({ where: { id: oilL.id } });
    assert.equal(ignored.status, "IGNORED");
    assert.equal(ignored.ignoreReason, "Stock transfer arriving from the branch");
    rejected(await call(mrp.ignoreLines(run1.id, { lineIds: [oilL.id], reason: "again please" }, staff)), 409);
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [oilL.id] }, staff)), 409, /ignored/);
    rejected(await call(mrp.reopenLines(run1.id, { lineIds: [rmL.id] }, staff)), 409, /already converted/);
    ok(await call(mrp.reopenLines(run1.id, { lineIds: [oilL.id] }, staff)));
    assert.equal((await prisma.mrpLine.findUniqueOrThrow({ where: { id: oilL.id } })).status, "OPEN");
    rejected(await call(mrp.reopenLines(run1.id, { lineIds: [oilL.id] }, staff)), 409, /already open/);

    /* ── re-run: a new immutable snapshot; older plans cannot be converted ── */
    const run2 = ok(await call(mrp.createMrpRun({ warehouseIds: [whRm.id] }, admin)));
    assert.equal(run2.number, `MRP-${YY}-00002`);
    const run2Lines = await prisma.mrpLine.findMany({ where: { runId: run2.id }, include: { item: true } });
    const fg2 = run2Lines.find((l) => l.item.code === "FG-VALVE")!;
    assert.equal(Number(fg2.wipQty), 8, "the MRP jobcard is now work in progress");
    assert.equal(Number(fg2.plannedQty), 0);
    const bolt2 = run2Lines.find((l) => l.item.code === "HW-BOLT")!;
    assert.equal(Number(bolt2.onHand), 0, "only the selected store is counted");
    assert.match(bolt2.remarks ?? "", /draft requisition/, "the MRP requisition is still a draft");
    assert.equal((await prisma.mrpLine.count({ where: { runId: run1.id } })), 6, "run 1 is untouched");
    rejected(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [oilL.id] }, staff)), 409, /newer plan/);
    ok(await call(mrp.cancelRun(run2.id, { reason: "Wrong store selected" }, admin)));
    const cancelled = await prisma.mrpRun.findUniqueOrThrow({ where: { id: run2.id } });
    assert.equal(cancelled.status, "CANCELLED");
    assert.ok(cancelled.cancelledAt);
    assert.match(cancelled.notes ?? "", /Wrong store selected/);
    rejected(await call(mrp.cancelRun(run2.id, {}, admin)), 409, /already cancelled/);
    rejected(await call(mrp.convertPurchaseLines(run2.id, { lineIds: [bolt2.id] }, staff)), 409, /calculated plan/);
    rejected(await call(mrp.ignoreLines(run2.id, { lineIds: [bolt2.id], reason: "not needed now" }, staff)), 409);
    const conv2 = ok(await call(mrp.convertPurchaseLines(run1.id, { lineIds: [oilL.id] }, staff)));
    assert.equal((await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: conv2.requisitionId } })).number, `REQ-${YY}-00002`);
    // a converted line whose document was deleted can be reopened
    rejected(await call(mrp.reopenLines(run1.id, { lineIds: [oilL.id] }, staff)), 409, /already converted/);
    await prisma.purchaseRequisition.delete({ where: { id: conv2.requisitionId } });
    const orphan = await prisma.mrpLine.findUniqueOrThrow({ where: { id: oilL.id } });
    assert.equal(orphan.status, "CONVERTED");
    assert.equal(orphan.requisitionId, null);
    ok(await call(mrp.reopenLines(run1.id, { lineIds: [oilL.id] }, staff)));
    assert.equal((await prisma.mrpLine.findUniqueOrThrow({ where: { id: oilL.id } })).status, "OPEN");

    // cancelling a firmed plan keeps the documents it created
    ok(await call(mrp.cancelRun(run1.id, {}, admin)));
    assert.equal((await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: req.id } })).status, "DRAFT");
    assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: jcFg.id } })).status, "DRAFT");
    rejected(await call(mrp.convertMakeLines(run1.id, { lineIds: [kitL.id] }, admin)), 409, /calculated plan/);

    /* ── forecasts ── */
    rejected(await call(mrp.createForecast({ itemId: fg.id, forecastDate: addDaysIso(today, -1), qty: 4 }, admin)), 422, /between/);
    rejected(await call(mrp.createForecast({ itemId: svc.id, forecastDate: today, qty: 4 }, admin)), 422, /service/);
    rejected(await call(mrp.createForecast({ itemId: fg.id, forecastDate: "2026-02-30", qty: 4 }, admin)), 400, /valid date/);
    rejected(await call(mrp.createForecast({ itemId: fg.id, forecastDate: today, qty: 4 }, pe)), 403);
    const fc = ok(await call(mrp.createForecast({ itemId: kit.id, forecastDate: addDaysIso(today, 5), qty: 4, notes: "Dealer scheme" }, admin)));
    rejected(await call(mrp.updateForecast(fc.id, { itemId: kit.id, forecastDate: addDaysIso(today, 5), qty: 0 }, admin)), 400);
    ok(await call(mrp.updateForecast(fc.id, { itemId: kit.id, forecastDate: addDaysIso(today, 6), qty: 7 }, admin)));
    const run3 = ok(await call(mrp.createMrpRun({ includeSalesOrders: false, includeMinStock: false, includeForecast: true }, admin)));
    const run3Demands = await prisma.mrpDemand.findMany({ where: { runId: run3.id } });
    assert.deepEqual(run3Demands.map((d) => [d.source, d.itemId, Number(d.qty)]), [["FORECAST", kit.id, 7]]);
    assert.equal(run3Demands[0].requiredDate.toISOString().slice(0, 10), addDaysIso(today, 6));
    ok(await call(mrp.deleteForecast(fc.id, admin)));
    rejected(await call(mrp.deleteForecast(fc.id, admin)), 404);

    /* ── re-run defaults: manual lines of items that can no longer be planned are dropped ── */
    const run4 = ok(await call(mrp.createMrpRun({
      includeSalesOrders: false, includeMinStock: false,
      manualLines: [{ itemId: bolt.id, qty: 5, date: today, notes: "Tender enquiry" }, { itemId: oil.id, qty: 2, date: today }],
    }, admin)));
    await prisma.item.update({ where: { id: oil.id }, data: { isActive: false } });
    const defaults = await mrp.mrpRunDefaults(run4.id);
    assert.equal(defaults.fromNumber, run4.number);
    assert.deepEqual(defaults.manualLines, [{ itemId: bolt.id, qty: 5, date: today, notes: "Tender enquiry" }]);
    assert.equal(defaults.includeSalesOrders, false);

    assert.equal(await prisma.stockLedger.count(), ledgerBefore, "MRP never moves stock");
  } finally {
    await db.cleanup();
  }
});
