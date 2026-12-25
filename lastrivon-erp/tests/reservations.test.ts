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
  const dept = await prisma.department.create({ data: { code: "STR", name: "Stores" } });
  const mk = async (email: string, role: string, extra: Record<string, unknown> = {}): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never, ...extra } });
    return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  };
  const users = {
    admin: await mk("admin@res.test", "ADMIN"),
    staff: await mk("staff@res.test", "STAFF", { departmentId: dept.id }),
    pe: await mk("pe@res.test", "PROJECT_ENGINEER"),
    pe2: await mk("pe2@res.test", "PROJECT_ENGINEER"),
    dh: await mk("dh@res.test", "DEPARTMENT_HEAD", { departmentId: dept.id }),
    operator: await mk("op@res.test", "OPERATOR"),
  };
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const wh = {
    rm: await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } }),
    main: await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } }),
    bay: await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } }),
    qc: await prisma.warehouse.create({ data: { code: "WH-QC", name: "QC hold" } }),
    old: await prisma.warehouse.create({ data: { code: "WH-OLD", name: "Closed store", isActive: false } }),
  };
  const item = (code: string, data: Record<string, unknown> = {}) =>
    prisma.item.create({ data: { code, name: `${code} name`, uomId: nos.id, ...data } as never });
  const stock = (itemId: number, warehouseId: number, qty: number) =>
    prisma.stockLedger.create({
      data: { itemId, warehouseId, date: new Date(), refType: "OPENING", qtyIn: qty > 0 ? qty : 0, qtyOut: qty < 0 ? -qty : 0, balance: 0 },
    });
  return { db, prisma, users, wh, item, stock };
}

// One migrated database per file: src/lib/db.ts binds its client at first import, so the tests
// here share it (each test works on its own items).
let shared: ReturnType<typeof createContext> | null = null;
const setup = () => (shared ??= createContext());
after(async () => {
  if (shared) await (await shared).db.cleanup();
});

it("ATP math: nettable stores only, lot holds, pinned and floating reservations, exclusions", async () => {
  const { prisma, users, wh, item, stock } = await setup();
  {
    const res = await import("../src/lib/reservations");
    const rm = await item("RM-PLATE");
    await stock(rm.id, wh.rm.id, 100);
    await stock(rm.id, wh.main.id, 20);
    await stock(rm.id, wh.bay.id, 30); // WIP: not available
    await stock(rm.id, wh.qc.id, 5); // QC hold: not available
    await stock(rm.id, wh.old.id, 10); // inactive store

    assert.equal(await res.physicalQty(rm.id, null, prisma), 120, "null = active nettable stores only");
    assert.equal(await res.physicalQty(rm.id, wh.bay.id, prisma), 30, "a warehouse = its ledger balance");
    assert.equal(await res.reservedQty(rm.id, null, prisma), 0);
    assert.equal(await res.availableToPromise(rm.id, null, prisma), 120);

    // 40 pinned to WH-RM (manual hold), 10 floating (sales order 77).
    const pinned = await prisma.$transaction((tx) =>
      res.reserve(tx, { itemId: rm.id, warehouseId: wh.rm.id, qty: 40, refType: "MANUAL", refId: 0, notes: "Hold for trial" }, users.admin));
    assert.equal(pinned.reserved, 40);
    assert.equal(pinned.short, 0);
    await prisma.$transaction((tx) =>
      res.reserve(tx, { itemId: rm.id, qty: 10, refType: "SALES_ORDER", refId: 77, notes: "SO" }, users.admin));

    assert.equal(await res.reservedQty(rm.id, null, prisma), 50);
    assert.equal(await res.availableToPromise(rm.id, null, prisma), 70, "120 - 50");
    assert.equal(await res.availableToPromise(rm.id, wh.rm.id, prisma), 60, "100 - 40 pinned");
    assert.equal(await res.availableToPromise(rm.id, wh.main.id, prisma), 20, "free in WH-MAIN");
    assert.equal(await res.availableToPromise(rm.id, wh.bay.id, prisma), 30, "a non-nettable store keeps its own figure");
    assert.equal(await res.availableToPromise(rm.id, null, prisma, { refType: "MANUAL", refId: 0 }), 110, "the excluded ref does not count");
    assert.equal(
      await res.availableToPromise(rm.id, null, prisma, [{ refType: "MANUAL", refId: 0 }, { refType: "SALES_ORDER", refId: 77 }]),
      120,
      "an array of exclusions",
    );

    // Floating reservations squeeze a store once the rest of the stock is promised.
    const tight = await item("RM-TIGHT");
    await stock(tight.id, wh.rm.id, 10);
    await stock(tight.id, wh.main.id, 10);
    await prisma.$transaction((tx) => res.reserve(tx, { itemId: tight.id, qty: 15, refType: "SALES_ORDER", refId: 78, notes: "" }, users.admin));
    assert.equal(await res.availableToPromise(tight.id, null, prisma), 5);
    assert.equal(await res.availableToPromise(tight.id, wh.rm.id, prisma), 5, "min(own free 10, item free 5)");
    const summary = await res.itemAtp(tight.id, prisma);
    assert.equal(summary.floating, 15);
    assert.deepEqual(summary.warehouses.map((w) => [w.code, w.atp, w.reserved]), [["WH-MAIN", 5, 5], ["WH-RM", 5, 5]]);

    // Quarantined lot stock is on the ledger but cannot be promised.
    const lotItem = await item("RM-LOT", { lotTracked: true });
    await stock(lotItem.id, wh.rm.id, 50);
    const okLot = await prisma.inventoryLot.create({ data: { lotNo: "L-OK", itemId: lotItem.id, warehouseId: wh.rm.id, status: "RELEASED", qtyReceived: 35, qtyAvailable: 35, sourceType: "OPENING" } });
    const qLot = await prisma.inventoryLot.create({ data: { lotNo: "L-Q", itemId: lotItem.id, warehouseId: wh.rm.id, status: "QUARANTINE", qtyReceived: 15, qtyAvailable: 15, sourceType: "OPENING" } });
    await prisma.lotMovement.create({ data: { itemId: lotItem.id, lotId: okLot.id, warehouseId: wh.rm.id, date: new Date(), refType: "OPENING", qtyIn: 35 } });
    await prisma.lotMovement.create({ data: { itemId: lotItem.id, lotId: qLot.id, warehouseId: wh.rm.id, date: new Date(), refType: "OPENING", qtyIn: 15 } });
    assert.equal(await res.physicalQty(lotItem.id, null, prisma), 50);
    assert.equal(await res.availableToPromise(lotItem.id, null, prisma), 35, "50 - 15 quarantined");
    assert.equal((await res.itemAtp(lotItem.id, prisma)).held, 15);
    rejected(
      await call(prisma.$transaction((tx) => res.reserve(tx, { itemId: lotItem.id, qty: 40, refType: "MANUAL", refId: 0, notes: "x" }, users.admin))),
      409,
      /Only 35 of RM-LOT/,
    );

    // "all" lists every item with stock or a reservation.
    const all = await res.atpSummary("all", prisma);
    assert.ok(all.has(rm.id) && all.has(tight.id) && all.has(lotItem.id));
  }
});

it("reserve / consume / release / hand-over and the assertAvailable gate", async () => {
  const { prisma, users, wh, item, stock } = await setup();
  {
    const res = await import("../src/lib/reservations");
    const bolt = await item("HW-BOLT");
    const svc = await item("SVC-PAINT", { type: "SERVICE" });
    const dead = await item("RM-OLD", { isActive: false });
    await stock(bolt.id, wh.main.id, 50);

    // No reservation at all: assertAvailable is a no-op, even beyond stock (stock posting decides).
    await prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: bolt.id, warehouseId: wh.main.id, qty: 500 }));
    await prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: bolt.id, warehouseId: null, qty: 500 }));

    // Validation.
    const tryReserve = (input: Record<string, unknown>) =>
      call(prisma.$transaction((tx) => res.reserve(tx, { refType: "MANUAL", refId: 0, notes: "x", ...input } as never, users.admin)));
    rejected(await tryReserve({ itemId: bolt.id, qty: 0 }), 422, /greater than zero/);
    rejected(await tryReserve({ itemId: svc.id, qty: 1 }), 422, /service item/);
    rejected(await tryReserve({ itemId: dead.id, qty: 1 }), 422, /inactive/);
    rejected(await tryReserve({ itemId: bolt.id, warehouseId: wh.bay.id, qty: 1 }), 422, /reserve from a store/);
    rejected(await tryReserve({ itemId: bolt.id, warehouseId: wh.old.id, qty: 1 }), 422, /inactive/);
    rejected(await tryReserve({ itemId: 99999, qty: 1 }), 404, /Item not found/);

    // Never beyond ATP: refused, or partial with allowShort.
    rejected(await tryReserve({ itemId: bolt.id, qty: 60, refType: "JOBCARD", refId: 5 }), 409, /Only 50 of HW-BOLT is available to promise in any store; 60 was asked for/);
    const a = await prisma.$transaction((tx) => res.reserve(tx, { itemId: bolt.id, qty: 30, refType: "JOBCARD", refId: 5, notes: "" }, users.admin));
    assert.deepEqual([a.reserved, a.short], [30, 0]);
    const b = await prisma.$transaction((tx) =>
      res.reserve(tx, { itemId: bolt.id, warehouseId: wh.main.id, qty: 30, refType: "JOBCARD", refId: 5, notes: "", allowShort: true }, users.admin));
    assert.deepEqual([b.reserved, b.short], [20, 10], "only the 20 still free");
    const none = await prisma.$transaction((tx) =>
      res.reserve(tx, { itemId: bolt.id, qty: 5, refType: "MANUAL", refId: 0, notes: "x", allowShort: true }, users.admin));
    assert.deepEqual([none.reserved, none.short, none.reservationId], [0, 5, null], "nothing free: no row");
    assert.equal(await res.availableToPromise(bolt.id, null, prisma), 0);

    // The gate: another document cannot take reserved stock; the holder can.
    rejected(
      await call(prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: bolt.id, warehouseId: wh.main.id, qty: 1, exclude: { refType: "SALES_ORDER", refId: 1 } }))),
      409,
      /^Only 0 of HW-BOLT is available to promise in WH-MAIN \(50 reserved for Work order #5\)$/,
    );
    await prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: bolt.id, warehouseId: wh.main.id, qty: 50, exclude: { refType: "JOBCARD", refId: 5 } }));
    // Only the holder's own reservation exists: a no-op for the holder, whatever the quantity.
    await prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: bolt.id, warehouseId: null, qty: 80, exclude: { refType: "JOBCARD", refId: 5 } }));

    // Consume FIFO: the first reservation (30) is used up, the second (20) partly.
    const used = await prisma.$transaction((tx) => res.consume(tx, { refType: "JOBCARD", refId: 5, itemId: bolt.id, qty: 40 }));
    assert.equal(used, 40);
    await stock(bolt.id, wh.main.id, -40); // the issue that consumed it
    const rows = await prisma.stockReservation.findMany({ where: { refType: "JOBCARD", refId: 5 }, orderBy: { id: "asc" } });
    assert.deepEqual(rows.map((r) => [r.status, Number(r.qty), Number(r.consumedQty)]), [["CONSUMED", 30, 30], ["ACTIVE", 20, 10]]);
    assert.equal(await res.reservedQty(bolt.id, null, prisma), 10);
    assert.equal(await res.availableToPromise(bolt.id, null, prisma), 0, "10 on hand, 10 still reserved");
    assert.equal(await prisma.$transaction((tx) => res.consume(tx, { refType: "JOBCARD", refId: 5, itemId: bolt.id, qty: 25 })), 10, "only what is reserved");
    assert.equal(await prisma.stockReservation.count({ where: { refType: "JOBCARD", refId: 5, status: "ACTIVE" } }), 0);

    // Release.
    await prisma.$transaction((tx) => res.reserve(tx, { itemId: bolt.id, qty: 6, refType: "JOBCARD", refId: 6, notes: "" }, users.admin));
    assert.equal(await prisma.$transaction((tx) => res.releaseFor(tx, "JOBCARD", 6, "Work order cancelled")), 1);
    const released = await prisma.stockReservation.findFirstOrThrow({ where: { refType: "JOBCARD", refId: 6 } });
    assert.equal(released.status, "RELEASED");
    assert.equal(released.releaseReason, "Work order cancelled");
    assert.ok(released.releasedAt);
    assert.equal(await prisma.$transaction((tx) => res.releaseFor(tx, "JOBCARD", 6, "again")), 0, "idempotent");

    // Hand-over: part of a project hold moves to a material requirement; ATP unchanged.
    const hold = await prisma.$transaction((tx) => res.reserve(tx, { itemId: bolt.id, warehouseId: wh.main.id, qty: 6, refType: "PROJECT", refId: 1, notes: "Project hold" }, users.admin));
    const moved = await prisma.$transaction((tx) =>
      res.transferReservation(tx, hold.reservationId as number, 4, { refType: "MATERIAL_REQUIREMENT", refId: 9, notes: "MR" }, "handed to MR", users.admin));
    assert.equal(moved, 4);
    const src = await prisma.stockReservation.findUniqueOrThrow({ where: { id: hold.reservationId as number } });
    assert.deepEqual([src.status, Number(src.qty)], ["ACTIVE", 2]);
    const dst = await prisma.stockReservation.findFirstOrThrow({ where: { refType: "MATERIAL_REQUIREMENT", refId: 9 } });
    assert.deepEqual([dst.status, Number(dst.qty), dst.warehouseId], ["ACTIVE", 4, wh.main.id]);
    assert.equal(await res.availableToPromise(bolt.id, null, prisma), 4, "10 - 6 still reserved");

    // The gate names the holders, largest first.
    await prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: bolt.id, warehouseId: null, qty: 4, exclude: { refType: "SALES_ORDER", refId: 1 } }));
    rejected(
      await call(prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: bolt.id, warehouseId: null, qty: 5, label: "HW-BOLT (Bolt M10)" }))),
      409,
      /^Only 4 of HW-BOLT \(Bolt M10\) is available to promise in any store \(6 reserved for Material requirement #9, Project #1\)$/,
    );
    const full = await prisma.$transaction((tx) =>
      res.transferReservation(tx, hold.reservationId as number, 50, { refType: "MATERIAL_REQUIREMENT", refId: 9 }, "handed to MR", users.admin));
    assert.equal(full, 2, "only what is open");
    assert.equal((await prisma.stockReservation.findUniqueOrThrow({ where: { id: hold.reservationId as number } })).status, "RELEASED");
  }
});

it("assertAvailable leaves a purely physical shortage to the stock posting, and still guards reserved stock", async () => {
  const { prisma, users, wh, item, stock } = await setup();
  {
    const res = await import("../src/lib/reservations");
    const nut = await item("HW-NUT-R");
    await stock(nut.id, wh.rm.id, 10);
    await prisma.$transaction((tx) =>
      res.reserve(tx, { itemId: nut.id, warehouseId: wh.rm.id, qty: 6, refType: "SALES_ORDER", refId: 91, notes: "" }, users.admin));
    // None of it is in WH-MAIN and nothing is reserved there: the posting's own stock check reports it
    // (before the fix this was a misleading "Only 0 … (0 reserved)" 409).
    await prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: nut.id, warehouseId: wh.main.id, qty: 3 }));
    // Shop-floor stock is never reserved: taking more than is there is a stock question too.
    await prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: nut.id, warehouseId: wh.bay.id, qty: 3 }));
    // Where stock is reserved the gate refuses and names the holder.
    rejected(
      await call(prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: nut.id, warehouseId: wh.rm.id, qty: 5 }))),
      409,
      /^Only 4 of HW-NUT-R is available to promise in WH-RM \(6 reserved for Sales order #91\)$/,
    );
    await prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: nut.id, warehouseId: null, qty: 4 }));
    rejected(
      await call(prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: nut.id, warehouseId: null, qty: 5 }))),
      409,
      /^Only 4 of HW-NUT-R is available to promise in any store \(6 reserved for Sales order #91\)$/,
    );
    // A floating hold that takes everything still blocks a store that has the stock.
    const pin = await item("HW-PIN-R");
    await stock(pin.id, wh.main.id, 5);
    await prisma.$transaction((tx) => res.reserve(tx, { itemId: pin.id, qty: 5, refType: "PROJECT", refId: 92, notes: "" }, users.admin));
    rejected(
      await call(prisma.$transaction((tx) => res.assertAvailable(tx, { itemId: pin.id, warehouseId: wh.main.id, qty: 1 }))),
      409,
      /^Only 0 of HW-PIN-R is available to promise in WH-MAIN \(5 reserved for Project #92\)$/,
    );
  }
});

it("routes: manual / sales-order / project holds, release, list scope, availability and RBAC", async () => {
  const { prisma, users, wh, item, stock } = await setup();
  {
    const api = await import("../src/server/api/reservations");
    const { reservationsExt } = await import("../src/server/api/ext/reservations");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const res = await import("../src/lib/reservations");
    const customer = await prisma.party.create({ data: { code: "C-0001", name: "Demo Fabricators", type: "CUSTOMER" } });
    const supplier = await prisma.party.create({ data: { code: "S-0001", name: "Demo Steel Traders", type: "SUPPLIER" } });
    const rm = await item("RM-SHEET");
    const other = await item("RM-ROD");
    await stock(rm.id, wh.rm.id, 100);
    await stock(rm.id, wh.qc.id, 5);

    // ── manual hold ──
    rejected(await call(api.createReservation({ itemId: rm.id, qty: 5 }, users.staff)), 422, /why the stock is held/);
    rejected(await call(api.createReservation({ itemId: rm.id, qty: "abc", notes: "Trial run" }, users.staff)), 422, /greater than zero/);
    rejected(await call(api.createReservation({ qty: 5, notes: "Trial run" }, users.staff)), 422, /Select the item/);
    const manual = ok(await call(api.createReservation({ itemId: rm.id, warehouseId: wh.rm.id, qty: 10, notes: "Trial run for customer sample" }, users.staff)));
    assert.equal(manual.reserved, 10);
    const manualRow = await prisma.stockReservation.findUniqueOrThrow({ where: { id: manual.id } });
    assert.equal(manualRow.refType, "MANUAL");
    assert.equal(manualRow.refId, manual.id, "a manual hold is its own reference");
    assert.equal(await prisma.auditLog.count({ where: { entity: "StockReservation", entityId: manual.id, action: "CREATE" } }), 1);

    rejected(await call(api.createReservation({ itemId: rm.id, qty: 200, notes: "Too much" }, users.staff)), 409, /Only 90 of RM-SHEET/);
    const partial = ok(await call(api.createReservation({ itemId: rm.id, qty: 200, notes: "Take what is free", allowShort: true }, users.staff)));
    assert.deepEqual([partial.reserved, partial.short], [90, 110]);
    rejected(await call(api.createReservation({ itemId: rm.id, qty: 1, notes: "Nothing left", allowShort: true }, users.staff)), 409, /Nothing of RM-SHEET/);
    ok(await call(api.releaseReservation(partial.id, { reason: "Not needed after all" }, users.staff)));

    // ── sales order ──
    const draftSo = await prisma.salesOrder.create({
      data: { number: "SO-26-00001", date: new Date(), partyId: customer.id, status: "DRAFT", lines: { create: [{ itemId: rm.id, description: "Sheet", qty: 10, rate: 100 }] } },
    });
    const so = await prisma.salesOrder.create({
      data: { number: "SO-26-00002", date: new Date(), partyId: customer.id, status: "CONFIRMED", lines: { create: [{ itemId: rm.id, description: "Sheet", qty: 30, qtyDispatched: 5, rate: 100 }] } },
    });
    const project = await prisma.project.create({ data: { code: "PRJ-26-00001", name: "Demo conveyor line", salesOrderId: so.id, status: "ACTIVE" } });
    rejected(await call(api.createReservation({ itemId: rm.id, qty: 5, refType: "SALES_ORDER" }, users.staff)), 422, /Select the sales order/);
    rejected(await call(api.createReservation({ itemId: rm.id, qty: 5, refType: "SALES_ORDER", refId: draftSo.id }, users.staff)), 409, /SO-26-00001 is draft/);
    rejected(await call(api.createReservation({ itemId: other.id, qty: 5, refType: "SALES_ORDER", refId: so.id }, users.staff)), 422, /RM-ROD is not on sales order SO-26-00002/);
    rejected(await call(api.createReservation({ itemId: rm.id, qty: 26, refType: "SALES_ORDER", refId: so.id }, users.staff)), 422, /still needs only 25 of RM-SHEET/);
    const soHold = ok(await call(api.createReservation({ itemId: rm.id, qty: 20, refType: "SALES_ORDER", refId: so.id }, users.staff)));
    assert.equal((await prisma.stockReservation.findUniqueOrThrow({ where: { id: soHold.id } })).projectId, project.id, "tagged with the order's project");
    rejected(await call(api.createReservation({ itemId: rm.id, qty: 6, refType: "SALES_ORDER", refId: so.id }, users.staff)), 422, /still needs only 5 of RM-SHEET \(20 already reserved\)/);

    // ── project ──
    const cancelled = await prisma.project.create({ data: { code: "PRJ-26-00002", name: "Dropped job", status: "CANCELLED" } });
    rejected(await call(api.createReservation({ itemId: rm.id, qty: 5, refType: "PROJECT", refId: cancelled.id }, users.staff)), 409, /PRJ-26-00002 is cancelled/);
    const prjHold = ok(await call(api.createReservation({ itemId: rm.id, qty: 5, refType: "PROJECT", refId: project.id, notes: "Long-lead hold" }, users.staff)));
    assert.equal((await prisma.stockReservation.findUniqueOrThrow({ where: { id: prjHold.id } })).projectId, project.id);

    // ── work-order reservations (made by their documents) and the scoped list ──
    const jcA = await prisma.jobcard.create({ data: { number: "JC-26-00001", date: new Date(), itemDescription: "Frame", qtyOrdered: 1, projectEngineerId: users.pe.id } });
    const jcB = await prisma.jobcard.create({ data: { number: "JC-26-00002", date: new Date(), itemDescription: "Frame", qtyOrdered: 1, projectEngineerId: users.pe2.id } });
    const resA = await prisma.$transaction((tx) => res.reserve(tx, { itemId: rm.id, qty: 2, refType: "JOBCARD", refId: jcA.id, notes: "" }, users.admin));
    const resB = await prisma.$transaction((tx) => res.reserve(tx, { itemId: rm.id, qty: 3, refType: "JOBCARD", refId: jcB.id, notes: "" }, users.admin));

    const listAdmin = ok(await call(api.listReservations(new URLSearchParams({ itemId: String(rm.id) }), users.admin)));
    assert.equal(listAdmin.rows.length, 5, "manual, SO, project and two work orders");
    assert.deepEqual(listAdmin.counts, { ACTIVE: 5, CONSUMED: 0, RELEASED: 1 });
    const soRow = listAdmin.rows.find((r: Json) => r.id === soHold.id);
    assert.equal(soRow.refLabel, "SO-26-00002");
    assert.equal(soRow.refHref, `/sales-orders/${so.id}`);
    assert.equal(soRow.openQty, 20);
    assert.equal(listAdmin.rows.find((r: Json) => r.id === resA.reservationId).refLabel, "JC-26-00001");
    const onlyJobcards = ok(await call(api.listReservations(new URLSearchParams({ refType: "JOBCARD", itemId: String(rm.id) }), users.admin)));
    assert.equal(onlyJobcards.rows.length, 2);
    const searched = ok(await call(api.listReservations(new URLSearchParams({ q: "customer sample", status: "ALL" }), users.admin)));
    assert.deepEqual(searched.rows.map((r: Json) => r.id), [manual.id]);
    rejected(await call(api.listReservations(new URLSearchParams({ status: "LOST" }), users.admin)), 422);

    const listPe = ok(await call(api.listReservations(new URLSearchParams({ refType: "JOBCARD", itemId: String(rm.id) }), users.pe)));
    assert.deepEqual(listPe.rows.map((r: Json) => r.id), [resA.reservationId], "another engineer's work order is hidden");
    assert.equal(listPe.hidden, 1);
    assert.deepEqual(listPe.counts, { ACTIVE: 1, CONSUMED: 0, RELEASED: 0 }, "tab counts leave out what the engineer may not open");
    const listDh = ok(await call(api.listReservations(new URLSearchParams({ refType: "JOBCARD", itemId: String(rm.id) }), users.dh)));
    assert.deepEqual([listDh.rows.length, listDh.hidden, listDh.counts.ACTIVE], [0, 2, 0], "a department head without drawing assignments sees neither");
    ok(await call(api.getReservation(resA.reservationId as number, users.pe)));
    rejected(await call(api.getReservation(resB.reservationId as number, users.pe)), 403);
    const detail = ok(await call(api.getReservation(resB.reservationId as number, users.admin)));
    assert.equal(detail.canRelease, false, "work-order stock is released by the work order");
    assert.ok(detail.releaseBlockedReason);
    assert.equal(ok(await call(api.getReservation(manual.id, users.staff))).canRelease, true);
    assert.equal(ok(await call(api.getReservation(manual.id, users.dh))).canRelease, false, "read-only role");
    rejected(await call(api.getReservation(99999, users.admin)), 404);

    // ── release ──
    rejected(await call(api.releaseReservation(manual.id, {}, users.staff)), 422, /Give a reason/);
    rejected(await call(api.releaseReservation(resB.reservationId as number, { reason: "Not needed" }, users.staff)), 409, /work order/);
    ok(await call(api.releaseReservation(manual.id, { reason: "Sample cancelled by customer" }, users.staff)));
    rejected(await call(api.releaseReservation(manual.id, { reason: "Again" }, users.staff)), 409, /already released/);
    const audited = await prisma.auditLog.findFirstOrThrow({ where: { entity: "StockReservation", entityId: manual.id, action: "RELEASE" } });
    assert.match(String(audited.details), /Sample cancelled by customer/);

    // ── availability ──
    const grn = await prisma.gRN.create({ data: { number: "GRN-26-00001", date: new Date(), partyId: supplier.id, status: "PENDING", lines: { create: [{ itemId: rm.id, qty: 7, warehouseId: wh.rm.id }] } } });
    assert.ok(grn.id);
    const avail = ok(await call(api.stockAvailability(new URLSearchParams({ q: "RM-" }), users.staff)));
    const row = avail.rows.find((r: Json) => r.code === "RM-SHEET");
    assert.deepEqual(
      [row.physical, row.reserved, row.atp, row.pendingGrn, row.qcHold, row.pendingQc],
      [100, 30, 70, 7, 5, 12],
      "SO 20 + project 5 + work orders 5 reserved",
    );
    assert.ok(avail.rows.some((r: Json) => r.code === "RM-ROD"));
    const one = ok(await call(api.stockAvailability(new URLSearchParams({ itemId: String(rm.id) }), users.pe)));
    assert.equal(one.item.code, "RM-SHEET");
    assert.deepEqual(one.warehouses.map((w: Json) => [w.code, w.nettable]), [["WH-RM", true], ["WH-QC", false]]);
    assert.equal(one.pendingGrns.length, 1);
    assert.equal(one.hiddenReservations, 1, "the engineer does not see the other work order");
    assert.equal(one.reservations.length, 3);
    const everything = ok(await call(api.stockAvailability(undefined, users.admin)));
    const codes = everything.rows.map((r: Json) => r.code);
    assert.ok(codes.includes("RM-SHEET") && !codes.includes("RM-ROD"), "default: items with stock or a reservation");
    assert.ok(!codes.includes("SVC-PAINT"), "service items are never listed");
    rejected(await call(api.stockAvailability(new URLSearchParams({ itemId: "99999" }), users.admin)), 404);

    // ── RBAC and route claims ──
    assert.equal(authorizeRoute("GET", ["stock-reservations"], users.operator)?.status, 403);
    assert.equal(authorizeRoute("POST", ["stock-reservations"], users.operator)?.status, 403);
    assert.equal(authorizeRoute("GET", ["stock-reservations"], users.pe), null);
    assert.equal(authorizeRoute("POST", ["stock-reservations"], users.pe)?.status, 403, "engineers only read holds");
    assert.equal(authorizeRoute("POST", ["stock-reservations", "1", "release"], users.dh)?.status, 403);
    assert.equal(authorizeRoute("POST", ["stock-reservations", "1", "release"], users.staff), null);
    assert.equal(authorizeRoute("GET", ["stock", "availability"], users.pe), null);
    assert.equal(authorizeRoute("GET", ["stock", "availability"], users.dh)?.status, 403);
    assert.equal(authorizeRoute("GET", ["stock", "availability"], users.operator)?.status, 403);
    assert.equal(authorizeRoute("GET", ["stock-reservations", "1", "lines"], users.admin)?.status, 404);
    assert.equal(authorizeRoute("PUT", ["stock-reservations", "1"], users.admin)?.status, 404);
    assert.equal(reservationsExt.permission?.("GET", ["stock"]), undefined, "only /stock/availability is claimed");
    assert.equal(reservationsExt.permission?.("GET", ["stock", "availability", "x"]), undefined);
    const fakeReq = { nextUrl: new URL("http://localhost/api/stock/availability?q=RM") } as never;
    assert.equal(await reservationsExt.get?.(fakeReq, ["stock"], users.admin), null);
    const viaExt = await reservationsExt.get?.(fakeReq, ["stock", "availability"], users.admin);
    assert.equal(viaExt?.status, 200);
  }
});
