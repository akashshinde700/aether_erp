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
function rejected(result: CallResult, status: number, pattern?: RegExp, why?: string): void {
  const label = why ? `${why}: ` : "";
  assert.equal(result.status, status, `${label}${JSON.stringify(result.body)}`);
  assert.ok(result.body.error, `${label}an error message is returned`);
  if (pattern) assert.match(String(result.body.error), pattern, why);
}

async function createContext() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  await prisma.company.create({ data: { name: "Transfer Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
  const mk = async (email: string, role: string): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never } });
    return { id: u.id, email: u.email, name: u.name, role: u.role };
  };
  const users = {
    admin: await mk("admin@st.test", "ADMIN"),
    manager: await mk("manager@st.test", "MANAGER"),
    staff: await mk("staff@st.test", "STAFF"),
    staff2: await mk("staff2@st.test", "STAFF"),
    pe: await mk("pe@st.test", "PROJECT_ENGINEER"),
    pe2: await mk("pe2@st.test", "PROJECT_ENGINEER"),
    dh: await mk("dh@st.test", "DEPARTMENT_HEAD"),
    operator: await mk("op@st.test", "OPERATOR"),
    vendor: await mk("vendor@st.test", "VENDOR"),
  };
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  // Kinds come from effectiveKind(): the test DB is built from migrations only, so the well-known
  // codes carry the kind (WH-BAY = WIP, WH-QC = QC hold, WH-REJ = rejection store).
  const wh = {
    main: await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } }),
    rm: await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } }),
    fg: await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods store" } }),
    bay: await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } }),
    qc: await prisma.warehouse.create({ data: { code: "WH-QC", name: "QC hold" } }),
    rej: await prisma.warehouse.create({ data: { code: "WH-REJ", name: "Rejection store" } }),
    old: await prisma.warehouse.create({ data: { code: "WH-OLD", name: "Closed store", isActive: false } }),
    floor2: await prisma.warehouse.create({ data: { code: "WH-FLOOR2", name: "Second bay", kind: "WIP" } }),
  };
  const item = (code: string, data: Record<string, unknown> = {}) =>
    prisma.item.create({ data: { code, name: `${code} name`, uomId: nos.id, purchaseRate: 10, ...data } as never });
  const { postMovement } = await import("../src/lib/stock");
  const stock = (itemId: number, warehouseId: number, qty: number, date = new Date("2026-12-01T00:00:00.000Z")) =>
    postMovement({ itemId, warehouseId, date, refType: "OPENING", qtyIn: qty }, prisma);
  const api = await import("../src/server/api/stockTransfers");
  const balance = async (itemId: number, warehouseId: number) => {
    const agg = await prisma.stockLedger.aggregate({ where: { itemId, warehouseId }, _sum: { qtyIn: true, qtyOut: true } });
    return Math.round((Number(agg._sum.qtyIn ?? 0) - Number(agg._sum.qtyOut ?? 0)) * 1000) / 1000;
  };
  return { db, prisma, users, wh, item, stock, api, balance };
}

// One migrated database per file: src/lib/db.ts binds its client at first import, so the tests
// here share it (each test works on its own items).
let shared: ReturnType<typeof createContext> | null = null;
const setup = () => (shared ??= createContext());
after(async () => {
  if (shared) await (await shared).db.cleanup();
});

it("route rules: the ext declares exactly its routes; roles follow the stock-transfers matrix", async () => {
  const { users } = await setup();
  const { stockTransfersExt: ext } = await import("../src/server/api/ext/stockTransfers");
  const { authorizeRoute } = await import("../src/server/api/rbac");
  const read = { kind: "module", module: "stock-transfers", action: "read" };
  const write = { kind: "module", module: "stock-transfers", action: "write" };
  assert.deepEqual(ext.permission?.("GET", ["stock-transfers"]), read);
  assert.deepEqual(ext.permission?.("GET", ["stock-transfers", "7"]), read);
  assert.deepEqual(ext.permission?.("POST", ["stock-transfers"]), write);
  assert.deepEqual(ext.permission?.("PUT", ["stock-transfers", "7"]), write);
  assert.deepEqual(ext.permission?.("POST", ["stock-transfers", "7", "post"]), write);
  assert.deepEqual(ext.permission?.("POST", ["stock-transfers", "7", "cancel"]), write);
  for (const [method, segments] of [
    ["DELETE", ["stock-transfers", "7"]], ["POST", ["stock-transfers", "7", "approve"]], ["GET", ["stock-transfers", "new"]],
    ["GET", ["stock-transfers", "7", "lines"]], ["PUT", ["stock-transfers"]], ["GET", ["stock"]], ["POST", ["stock-entries"]],
    ["POST", ["lots", "1", "transfer"]],
  ] as const) {
    assert.equal(ext.permission?.(method, [...segments]), undefined, `${method} /${segments.join("/")} is not claimed`);
  }
  const status = (method: "GET" | "POST" | "PUT" | "DELETE", segments: string[], user: SessionUser) =>
    authorizeRoute(method, segments, user)?.status ?? 200;
  assert.equal(status("GET", ["stock-transfers"], users.staff), 200);
  assert.equal(status("POST", ["stock-transfers"], users.staff), 200);
  assert.equal(status("POST", ["stock-transfers", "1", "post"], users.staff), 200);
  assert.equal(status("GET", ["stock-transfers"], users.pe), 200, "project engineers read");
  assert.equal(status("POST", ["stock-transfers"], users.pe), 403, "project engineers do not write");
  assert.equal(status("PUT", ["stock-transfers", "1"], users.pe), 403);
  assert.equal(status("POST", ["stock-transfers", "1", "cancel"], users.pe), 403);
  assert.equal(status("GET", ["stock-transfers"], users.dh), 403);
  assert.equal(status("GET", ["stock-transfers", "1"], users.operator), 403);
  assert.equal(status("GET", ["stock-transfers"], users.vendor), 403);
  assert.equal(status("DELETE", ["stock-transfers", "1"], users.admin), 404, "undeclared route");

  // Handlers re-check the module right (defence in depth when called directly).
  const { api } = await setup();
  rejected(await call(api.createTransfer({}, users.pe)), 403);
  rejected(await call(api.listTransfers(new URLSearchParams(), users.operator)), 403);
});

it("kind rules, item rules and input validation", async () => {
  const { prisma, users, wh, item, stock, api } = await setup();
  const bar = await item("KR-BAR");
  const lot = await item("KR-LOT", { lotTracked: true });
  const ser = await item("KR-SER", { serialTracked: true });
  const svc = await item("KR-SVC", { type: "SERVICE" });
  await stock(bar.id, wh.main.id, 50);
  const body = (over: Record<string, unknown> = {}) => ({
    fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: bar.id, qty: 5 }], ...over,
  });
  const create = (b: Record<string, unknown>, u = users.staff) => call(api.createTransfer(b, u));

  rejected(await create(body({ toWarehouseId: wh.main.id })), 422, /different warehouses/);
  rejected(await create(body({ toWarehouseId: wh.bay.id })), 422, /Use an issue slip to move material to the shop floor/);
  rejected(await create(body({ fromWarehouseId: wh.bay.id })), 422, /^Use an issue slip to move material to the shop floor, and an issue slip return to bring it back/);
  rejected(await create(body({ toWarehouseId: wh.floor2.id })), 422, /Use an issue slip/, "an explicit WIP kind counts too");
  rejected(await create(body({ toWarehouseId: wh.old.id })), 422, /WH-OLD is inactive/);
  rejected(await create(body({ fromWarehouseId: 999_999 })), 422, /source warehouse was not found/);
  rejected(await create(body({ toWarehouseId: "" })), 422, /Select the destination warehouse/);
  rejected(await create(body({ lines: [] })), 422, /at least one item/);
  rejected(await create(body({ lines: [{ itemId: bar.id, qty: 0 }] })), 422, /greater than zero/);
  rejected(await create(body({ lines: [{ itemId: bar.id, qty: -2 }] })), 422, /greater than zero/);
  rejected(await create(body({ lines: [{ itemId: bar.id, qty: 2 }, { itemId: bar.id, qty: 3 }] })), 422, /one line/);
  rejected(await create(body({ lines: [{ itemId: svc.id, qty: 1 }] })), 422, /service item/);
  rejected(await create(body({ lines: [{ itemId: lot.id, qty: 1 }] })), 422, /Move lot-tracked items from the lot screen/);
  rejected(await create(body({ lines: [{ itemId: ser.id, qty: 1 }] })), 422, /Move serial-tracked items from the lot screen/);
  rejected(await create(body({ lines: [{ itemId: 999_999, qty: 1 }] })), 422, /Line 1: item not found/);
  rejected(await create(body({ date: "2099-01-01" })), 422, /future/);
  rejected(await create(body({ date: "2026-02-30" })), 422, /valid date/);
  rejected(await create(body({ reason: "x".repeat(501) })), 422, /at most 500/);
  rejected(await create(body({ toWarehouseId: wh.qc.id })), 422, /reason for moving stock into the qc hold/i);
  rejected(await create(body({ toWarehouseId: wh.qc.id, reason: "ok" })), 422, /reason/, "at least 3 characters");
  rejected(await create(body({ fromWarehouseId: wh.qc.id, toWarehouseId: wh.rm.id })), 422, /reason for moving stock out of the qc hold/i);
  rejected(await create(body({ fromWarehouseId: wh.rej.id, toWarehouseId: wh.rm.id })), 422, /out of the rejection store/i);
  rejected(await create(body({ lines: "nope" })), 422, /lines must be a list/);

  // Different GST registrations are a supply, not a transfer; the company GSTIN is the default.
  await prisma.warehouse.update({ where: { id: wh.fg.id }, data: { gstin: "29BBBBB1111B1Z5" } });
  rejected(await create(body({ toWarehouseId: wh.fg.id })), 422, /separate GST registrations/);
  await prisma.warehouse.update({ where: { id: wh.fg.id }, data: { gstin: "27AAAAA0000A1Z5" } });
  ok(await create(body({ toWarehouseId: wh.fg.id })));
  await prisma.warehouse.update({ where: { id: wh.fg.id }, data: { gstin: null } });

  // Blank lines are ignored; the number follows the house series.
  const created = ok(await create(body({ lines: [{ itemId: "", qty: "" }, { itemId: bar.id, qty: "2.5", notes: " rack A " }] })));
  assert.match(created.number, /^ST-\d{2}-\d{5}$/);
  assert.equal(created.status, "DRAFT");
  const lines = await prisma.stockTransferLine.findMany({ where: { transferId: created.id } });
  assert.equal(lines.length, 1);
  assert.equal(Number(lines[0].qty), 2.5);
  assert.equal(lines[0].notes, "rack A");

  // Warehouse kind / tracking changes after the draft are caught when it posts.
  const later = ok(await create(body({ lines: [{ itemId: bar.id, qty: 1 }] })));
  await prisma.item.update({ where: { id: bar.id }, data: { lotTracked: true } });
  rejected(await call(api.postTransfer(later.id, users.staff)), 422, /lot-tracked/);
  await prisma.item.update({ where: { id: bar.id }, data: { lotTracked: false } });
  await prisma.warehouse.update({ where: { id: wh.rm.id }, data: { isActive: false } });
  rejected(await call(api.postTransfer(later.id, users.staff)), 422, /WH-RM is inactive/);
  await prisma.warehouse.update({ where: { id: wh.rm.id }, data: { isActive: true } });
  assert.equal((await prisma.stockTransfer.findUniqueOrThrow({ where: { id: later.id } })).status, "DRAFT", "a refused post changes nothing");
});

it("post: TRANSFER_OUT and TRANSFER_IN on the transfer date, no journal, audited; edit only while draft", async () => {
  const { prisma, users, wh, item, stock, api, balance } = await setup();
  const { todayISO } = await import("../src/lib/format");
  const plate = await item("PT-PLATE");
  const nut = await item("PT-NUT");
  await stock(plate.id, wh.main.id, 40);
  await stock(nut.id, wh.main.id, 500);
  const journalsBefore = await prisma.journalEntry.count();

  const st = ok(await call(api.createTransfer({
    fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, reason: "Feed the raw-material store",
    lines: [{ itemId: plate.id, qty: 10 }, { itemId: nut.id, qty: 100 }],
  }, users.staff)));
  assert.equal(await balance(plate.id, wh.main.id), 40, "a draft does not move stock");

  // Edit the draft (full replace) and see the diff in the audit trail.
  ok(await call(api.updateTransfer(st.id, {
    fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, reason: "Feed the raw-material store",
    lines: [{ itemId: plate.id, qty: 12 }, { itemId: nut.id, qty: 100 }],
  }, users.staff)));
  const upd = await prisma.auditLog.findFirstOrThrow({ where: { entity: "StockTransfer", entityId: st.id, action: "UPDATE" } });
  assert.match(String(upd.details), /PT-PLATE × 10/);
  assert.match(String(upd.details), /PT-PLATE × 12/);
  assert.equal(upd.userId, users.staff.id);

  const posted = ok(await call(api.postTransfer(st.id, users.staff)));
  assert.equal(posted.status, "POSTED");
  assert.equal(posted.movements, 4);
  assert.equal(posted.date, todayISO());
  assert.equal(await balance(plate.id, wh.main.id), 28);
  assert.equal(await balance(plate.id, wh.rm.id), 12);
  assert.equal(await balance(nut.id, wh.main.id), 400);
  assert.equal(await balance(nut.id, wh.rm.id), 100);
  const rows = await prisma.stockLedger.findMany({ where: { refId: st.id, refType: { startsWith: "TRANSFER" } }, orderBy: { id: "asc" } });
  assert.deepEqual(
    rows.map((r) => [r.refType, r.warehouseId, Number(r.qtyIn), Number(r.qtyOut), r.refNo]),
    [
      ["TRANSFER_OUT", wh.main.id, 0, 12, st.number], ["TRANSFER_IN", wh.rm.id, 12, 0, st.number],
      ["TRANSFER_OUT", wh.main.id, 0, 100, st.number], ["TRANSFER_IN", wh.rm.id, 100, 0, st.number],
    ],
  );
  assert.ok(rows.every((r) => r.date.toISOString().slice(0, 10) === todayISO()), "movements are dated on the transfer date");
  assert.equal(Number(rows[1].balance), 12, "running balance in the destination");
  assert.equal(await prisma.journalEntry.count(), journalsBefore, "a transfer posts no journal");
  const head = await prisma.stockTransfer.findUniqueOrThrow({ where: { id: st.id } });
  assert.equal(head.postedById, users.staff.id);
  assert.ok(head.postedAt);

  rejected(await call(api.postTransfer(st.id, users.staff)), 409, /already posted/);
  rejected(await call(api.updateTransfer(st.id, { fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: plate.id, qty: 1 }] }, users.staff)), 409, /only a draft/);
  const actions = (await prisma.auditLog.findMany({ where: { entity: "StockTransfer", entityId: st.id }, orderBy: { id: "asc" } })).map((a) => a.action);
  assert.deepEqual(actions, ["CREATE", "UPDATE", "POST"]);
  const postAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "StockTransfer", entityId: st.id, action: "POST" } });
  assert.match(String(postAudit.details), /"status":\{"from":"DRAFT","to":"POSTED"\}/);

  // Detail view: ledger rows, totals at the item value, no actions left but cancel.
  const view = ok(await call(api.getTransfer(st.id, users.staff)));
  assert.equal(view.ledger.length, 4);
  assert.equal(view.totals.qty, 112);
  assert.equal(view.totals.value, 1120, "estimated value at the purchase rate (10)");
  assert.deepEqual([view.flags.canEdit, view.flags.canPost, view.flags.canCancel], [false, false, true]);
  const peView = ok(await call(api.getTransfer(st.id, users.pe)));
  assert.deepEqual([peView.flags.canEdit, peView.flags.canPost, peView.flags.canCancel], [false, false, false], "read-only role");

  // Not enough stock: the post is refused and nothing is written.
  const big = ok(await call(api.createTransfer({ fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: plate.id, qty: 29 }] }, users.staff)));
  const bigView = ok(await call(api.getTransfer(big.id, users.staff)));
  assert.equal(bigView.shortages.length, 1, "the draft shows the shortage");
  rejected(await call(api.postTransfer(big.id, users.staff)), 409, /Not enough PT-PLATE in WH-MAIN/);
  assert.equal((await prisma.stockTransfer.findUniqueOrThrow({ where: { id: big.id } })).status, "DRAFT");
  assert.equal(await prisma.stockLedger.count({ where: { refId: big.id, refType: { startsWith: "TRANSFER" } } }), 0);

  // Backdated transfers check the stock on their own date.
  const early = ok(await call(api.createTransfer({
    fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, date: "2026-11-20", lines: [{ itemId: plate.id, qty: 1 }],
  }, users.staff)));
  rejected(await call(api.postTransfer(early.id, users.staff)), 409, /Not enough PT-PLATE in WH-MAIN/, "no stock before the opening");

  // List filters.
  const all = ok(await call(api.listTransfers(new URLSearchParams({ itemId: String(plate.id) }), users.staff)));
  assert.equal(all.total, 3);
  const postedOnly = ok(await call(api.listTransfers(new URLSearchParams({ itemId: String(plate.id), status: "POSTED" }), users.staff)));
  assert.deepEqual(postedOnly.rows.map((r: Json) => r.number), [st.number]);
  assert.match(postedOnly.rows[0].itemsText, /PT-PLATE × 12/);
  assert.equal(postedOnly.rows[0].totalQty, 112);
  const byQ = ok(await call(api.listTransfers(new URLSearchParams({ q: "raw-material" }), users.staff)));
  assert.ok(byQ.rows.some((r: Json) => r.id === st.id), "search covers the reason");
  rejected(await call(api.listTransfers(new URLSearchParams({ status: "SHIPPED" }), users.staff)), 422);
});

it("QC hold and rejection: anyone may hold stock; releasing it needs a reason and the QC sign-off right", async () => {
  const { prisma, users, wh, item, stock, api, balance } = await setup();
  const pipe = await item("QC-PIPE");
  await stock(pipe.id, wh.rm.id, 30);

  // Into QC hold: a reason, no grant.
  const hold = ok(await call(api.createTransfer({
    fromWarehouseId: wh.rm.id, toWarehouseId: wh.qc.id, reason: "Weld seam looks porous — hold for inspection", lines: [{ itemId: pipe.id, qty: 12 }],
  }, users.staff)));
  ok(await call(api.postTransfer(hold.id, users.staff)));
  assert.equal(await balance(pipe.id, wh.qc.id), 12);

  // Out of QC hold without the right: 403 before anything is saved, even with a reason.
  const releaseBody = {
    fromWarehouseId: wh.qc.id, toWarehouseId: wh.rm.id, reason: "Re-inspected: seam is sound", lines: [{ itemId: pipe.id, qty: 8 }],
  };
  rejected(await call(api.createTransfer(releaseBody, users.staff)), 403, /QC sign-off right/);
  assert.equal(await prisma.stockTransfer.count({ where: { fromWarehouseId: wh.qc.id } }), 0, "nothing saved");

  // A manager (implicit right) raises the release; a STAFF user without the right can neither edit nor post it.
  const release = ok(await call(api.createTransfer(releaseBody, users.manager)));
  const staffView = ok(await call(api.getTransfer(release.id, users.staff)));
  assert.equal(staffView.flags.needsSignoff, true);
  assert.equal(staffView.flags.canPost, false);
  assert.equal(staffView.flags.canEdit, false);
  rejected(await call(api.updateTransfer(release.id, { ...releaseBody, lines: [{ itemId: pipe.id, qty: 9 }] }, users.staff)), 403, /QC sign-off right/);
  rejected(await call(api.postTransfer(release.id, users.staff)), 403, /QC sign-off right/);
  assert.equal(await balance(pipe.id, wh.qc.id), 12, "nothing moved");

  // The right is read from the database on every call: granted, the STAFF user posts at once.
  await prisma.userGrant.create({ data: { userId: users.staff.id, grant: "QC_SIGNOFF", grantedById: users.admin.id } });
  const signerView = ok(await call(api.getTransfer(release.id, users.staff)));
  assert.equal(signerView.flags.canPost, true);
  assert.equal(signerView.flags.hasSignoff, true);
  const notesBefore = await prisma.notification.count({ where: { userId: users.manager.id } });
  ok(await call(api.postTransfer(release.id, users.staff)));
  assert.equal(await prisma.notification.count({ where: { userId: users.manager.id } }), notesBefore + 1, "the manager who raised it is told it was posted");
  assert.equal(await balance(pipe.id, wh.qc.id), 4);
  assert.equal(await balance(pipe.id, wh.rm.id), 26);
  const postAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "StockTransfer", entityId: release.id, action: "POST" } });
  assert.match(String(postAudit.details), /"qcSignoff":true/);
  // ... and withdrawn, it is refused again.
  await prisma.userGrant.deleteMany({ where: { userId: users.staff.id, grant: "QC_SIGNOFF" } });
  rejected(await call(api.createTransfer(releaseBody, users.staff)), 403, /QC sign-off right/);

  // Rejection store: same rules (MANAGER holds the right implicitly).
  const rejBody = { fromWarehouseId: wh.qc.id, toWarehouseId: wh.rej.id, reason: "Two pipes cracked at the bend", lines: [{ itemId: pipe.id, qty: 2 }] };
  rejected(await call(api.createTransfer(rejBody, users.staff2)), 403, /QC sign-off/);
  const toRej = ok(await call(api.createTransfer(rejBody, users.manager)));
  ok(await call(api.postTransfer(toRej.id, users.manager)));
  assert.equal(await balance(pipe.id, wh.rej.id), 2);
  const backBody = { fromWarehouseId: wh.rej.id, toWarehouseId: wh.rm.id, lines: [{ itemId: pipe.id, qty: 1 }] };
  rejected(await call(api.createTransfer({ ...backBody, reason: "Supplier accepted the pipe back as sound" }, users.staff2)), 403);
  rejected(await call(api.createTransfer(backBody, users.manager)), 422, /out of the rejection store/i, "the holder still gives a reason");

  // Cancelling a posted move INTO QC hold takes stock back out of it: QC sign-off again.
  rejected(await call(api.cancelTransfer(hold.id, { reason: "Held by mistake" }, users.staff2)), 403, /QC sign-off/);
  // Cancelling a release puts the stock back on hold: no grant needed.
  ok(await call(api.cancelTransfer(release.id, { reason: "Released too early" }, users.staff2)));
  assert.equal(await balance(pipe.id, wh.qc.id), 10);
  assert.equal(await balance(pipe.id, wh.rm.id), 18);
});

it("cancel: reversal-only mirror movements, 409 once the stock is used, books lock", async () => {
  const { prisma, users, wh, item, stock, api, balance } = await setup();
  const { postMovement } = await import("../src/lib/stock");
  const { businessDay, todayISO } = await import("../src/lib/format");
  const shaft = await item("CX-SHAFT");
  await stock(shaft.id, wh.main.id, 50);

  const st = ok(await call(api.createTransfer({ fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: shaft.id, qty: 30 }] }, users.staff)));
  ok(await call(api.postTransfer(st.id, users.staff)));
  rejected(await call(api.cancelTransfer(st.id, {}, users.staff)), 422, /reason/);
  rejected(await call(api.cancelTransfer(st.id, { reason: "no" }, users.staff)), 422, /reason/);

  // The moved stock is consumed in the destination: the cancel is refused and nothing changes.
  await postMovement({ itemId: shaft.id, warehouseId: wh.rm.id, date: businessDay(), refType: "ISSUE_SLIP_OUT", qtyOut: 25 }, prisma);
  rejected(await call(api.cancelTransfer(st.id, { reason: "Wrong store" }, users.staff)), 409, /^Stock moved by ST-\d{2}-\d{5} was already used: CX-SHAFT has 5 left in WH-RM, the transfer moved 30$/);
  assert.equal((await prisma.stockTransfer.findUniqueOrThrow({ where: { id: st.id } })).status, "POSTED");
  assert.equal(await prisma.stockLedger.count({ where: { refId: st.id, refType: { startsWith: "TRANSFER_CANCEL" } } }), 0);

  // Stock back in the destination: the cancel mirrors the posting.
  await postMovement({ itemId: shaft.id, warehouseId: wh.rm.id, date: businessDay(), refType: "ISSUE_SLIP_RETURN", qtyIn: 25 }, prisma);
  const journals = await prisma.journalEntry.count();
  const cancelled = ok(await call(api.cancelTransfer(st.id, { reason: "Wrong store picked" }, users.staff)));
  assert.equal(cancelled.reversed, true);
  assert.equal(cancelled.movements, 2);
  assert.equal(cancelled.mirrorDate, todayISO());
  assert.equal(await balance(shaft.id, wh.main.id), 50);
  assert.equal(await balance(shaft.id, wh.rm.id), 0);
  const mirror = await prisma.stockLedger.findMany({ where: { refId: st.id, refType: { startsWith: "TRANSFER_CANCEL" } }, orderBy: { id: "asc" } });
  assert.deepEqual(
    mirror.map((r) => [r.refType, r.warehouseId, Number(r.qtyIn), Number(r.qtyOut)]),
    [["TRANSFER_CANCEL_IN", wh.main.id, 30, 0], ["TRANSFER_CANCEL_OUT", wh.rm.id, 0, 30]],
  );
  assert.equal(await prisma.stockLedger.count({ where: { refId: st.id, refType: { in: ["TRANSFER_OUT", "TRANSFER_IN"] } } }), 2, "the posting rows stay (reversal, not delete)");
  assert.equal(await prisma.journalEntry.count(), journals, "no journal on cancel either");
  const head = await prisma.stockTransfer.findUniqueOrThrow({ where: { id: st.id } });
  assert.equal(head.status, "CANCELLED");
  assert.equal(head.cancelReason, "Wrong store picked");
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "StockTransfer", entityId: st.id, action: "CANCEL" } });
  assert.match(String(audit.details), /"reversed":true/);
  rejected(await call(api.cancelTransfer(st.id, { reason: "Again" }, users.staff)), 409, /already cancelled/);
  rejected(await call(api.postTransfer(st.id, users.staff)), 409, /cancelled/);
  const view = ok(await call(api.getTransfer(st.id, users.staff)));
  assert.equal(view.ledger.length, 4);
  assert.equal(view.flags.canCancel, false);

  // A draft cancels without touching stock.
  const draft = ok(await call(api.createTransfer({ fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: shaft.id, qty: 5 }] }, users.staff)));
  const dc = ok(await call(api.cancelTransfer(draft.id, { reason: "Not needed" }, users.staff2)));
  assert.equal(dc.reversed, false);
  assert.equal(await prisma.stockLedger.count({ where: { refId: draft.id, refType: { startsWith: "TRANSFER" } } }), 0);
  rejected(await call(api.postTransfer(draft.id, users.staff)), 409);
  assert.equal(await prisma.notification.count({ where: { userId: users.staff.id, title: { contains: draft.number } } }), 1, "the creator is told");

  // Books lock: postings and reversals dated inside locked books are refused.
  const open = ok(await call(api.createTransfer({ fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: shaft.id, qty: 5 }] }, users.staff)));
  const company = await prisma.company.findFirstOrThrow();
  await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: businessDay() } });
  try {
    rejected(await call(api.postTransfer(open.id, users.staff)), 409, /Books are locked/);
    rejected(await call(api.createTransfer({ fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: shaft.id, qty: 1 }] }, users.staff)), 409, /Books are locked/);
  } finally {
    await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: null } });
  }
  ok(await call(api.postTransfer(open.id, users.staff)));
  await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: businessDay() } });
  try {
    rejected(await call(api.cancelTransfer(open.id, { reason: "Locked period" }, users.staff)), 409, /Books are locked/);
  } finally {
    await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: null } });
  }

  // A source store deactivated after the posting must be reactivated before the reversal.
  await prisma.warehouse.update({ where: { id: wh.fg.id }, data: { isActive: true } });
  const fgItem = await item("CX-FG");
  await stock(fgItem.id, wh.fg.id, 4);
  const emptied = ok(await call(api.createTransfer({ fromWarehouseId: wh.fg.id, toWarehouseId: wh.main.id, lines: [{ itemId: fgItem.id, qty: 4 }] }, users.staff)));
  ok(await call(api.postTransfer(emptied.id, users.staff)));
  await prisma.warehouse.update({ where: { id: wh.fg.id }, data: { isActive: false } });
  try {
    rejected(await call(api.cancelTransfer(emptied.id, { reason: "Back to FG" }, users.staff)), 409, /WH-FG is inactive/);
  } finally {
    await prisma.warehouse.update({ where: { id: wh.fg.id }, data: { isActive: true } });
  }
});

it("reservations: pinned stock stays in its store; floating holds block only moves out of available stock", async () => {
  const { prisma, users, wh, item, stock, api, balance } = await setup();
  const res = await import("../src/lib/reservations");

  // Floating reservation (any store): moving between two nettable stores keeps it covered.
  const flt = await item("RS-FLOAT");
  await stock(flt.id, wh.main.id, 100);
  await prisma.$transaction((tx) => res.reserve(tx, { itemId: flt.id, qty: 80, refType: "SALES_ORDER", refId: 501, notes: "SO" }, users.admin));
  const across = ok(await call(api.createTransfer({ fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: flt.id, qty: 50 }] }, users.staff)));
  ok(await call(api.postTransfer(across.id, users.staff)));
  assert.equal(await res.availableToPromise(flt.id, null, prisma), 20, "ATP unchanged by a store-to-store move");
  // Into QC hold the stock stops being available: only 20 may go.
  const toHold = ok(await call(api.createTransfer({
    fromWarehouseId: wh.main.id, toWarehouseId: wh.qc.id, reason: "Suspect batch", lines: [{ itemId: flt.id, qty: 30 }],
  }, users.staff)));
  rejected(await call(api.postTransfer(toHold.id, users.staff)), 409, /available to promise in WH-MAIN/);
  assert.equal(await balance(flt.id, wh.qc.id), 0);

  // Pinned reservation: only the unreserved part may leave the store.
  const pin = await item("RS-PIN");
  await stock(pin.id, wh.rm.id, 60);
  await prisma.$transaction((tx) => res.reserve(tx, { itemId: pin.id, warehouseId: wh.rm.id, qty: 40, refType: "MANUAL", refId: 0, notes: "Hold" }, users.admin));
  const tooMuch = ok(await call(api.createTransfer({ fromWarehouseId: wh.rm.id, toWarehouseId: wh.main.id, lines: [{ itemId: pin.id, qty: 30 }] }, users.staff)));
  const tmView = ok(await call(api.getTransfer(tooMuch.id, users.staff)));
  assert.equal(tmView.lines[0].reservedFrom, 40, "the detail shows what is reserved in the source");
  rejected(await call(api.postTransfer(tooMuch.id, users.staff)), 409, /Only 20 of RS-PIN in WH-RM is free to move \(40 reserved there for Manual hold/);
  const fits = ok(await call(api.createTransfer({ fromWarehouseId: wh.rm.id, toWarehouseId: wh.main.id, lines: [{ itemId: pin.id, qty: 20 }] }, users.staff)));
  ok(await call(api.postTransfer(fits.id, users.staff)));
  assert.equal(await balance(pin.id, wh.rm.id), 40);

  // A cancel's reverse move obeys the same gate: released stock that is now promised elsewhere stays.
  const rel = await item("RS-REL");
  await stock(rel.id, wh.qc.id, 10);
  const out = ok(await call(api.createTransfer({
    fromWarehouseId: wh.qc.id, toWarehouseId: wh.main.id, reason: "Passed re-inspection", lines: [{ itemId: rel.id, qty: 10 }],
  }, users.manager)));
  ok(await call(api.postTransfer(out.id, users.manager)));
  await prisma.$transaction((tx) => res.reserve(tx, { itemId: rel.id, qty: 10, refType: "SALES_ORDER", refId: 502, notes: "SO" }, users.admin));
  rejected(await call(api.cancelTransfer(out.id, { reason: "Re-inspection was wrong" }, users.manager)), 409, /available to promise/);
  await prisma.$transaction((tx) => res.releaseFor(tx, "SALES_ORDER", 502, "test"));
  ok(await call(api.cancelTransfer(out.id, { reason: "Re-inspection was wrong" }, users.manager)));
  assert.equal(await balance(rel.id, wh.qc.id), 10);
});

it("project and work-order links; project engineers see only their work orders' transfers", async () => {
  const { prisma, users, wh, item, stock, api } = await setup();
  const rod = await item("PJ-ROD");
  await stock(rod.id, wh.main.id, 100);
  const proj = await prisma.project.create({ data: { code: "PRJ-26-09001", name: "Boiler skid", status: "ACTIVE" } });
  const other = await prisma.project.create({ data: { code: "PRJ-26-09002", name: "Conveyor", status: "ACTIVE" } });
  const dead = await prisma.project.create({ data: { code: "PRJ-26-09003", name: "Shelved", status: "CANCELLED" } });
  const jc = (number: string, data: Record<string, unknown>) =>
    prisma.jobcard.create({ data: { number, date: new Date(), itemDescription: "Skid frame", qtyOrdered: 1, ...data } as never });
  const mine = await jc("JC-ST-1", { projectId: proj.id, projectEngineerId: users.pe.id, status: "IN_PROGRESS" });
  const theirs = await jc("JC-ST-2", { projectEngineerId: users.pe2.id });
  const done = await jc("JC-ST-3", { status: "COMPLETED" });
  const base = { fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: rod.id, qty: 1 }] };

  const forMine = ok(await call(api.createTransfer({ ...base, jobcardId: mine.id }, users.staff)));
  const head = await prisma.stockTransfer.findUniqueOrThrow({ where: { id: forMine.id } });
  assert.equal(head.projectId, proj.id, "the work order's project is the transfer's project");
  rejected(await call(api.createTransfer({ ...base, jobcardId: mine.id, projectId: other.id }, users.staff)), 422, /belongs to project PRJ-26-09001/);
  rejected(await call(api.createTransfer({ ...base, jobcardId: done.id }, users.staff)), 409, /completed/);
  rejected(await call(api.createTransfer({ ...base, jobcardId: 999_999 }, users.staff)), 404);
  rejected(await call(api.createTransfer({ ...base, projectId: dead.id }, users.staff)), 409, /PRJ-26-09003 is cancelled/);
  const forTheirs = ok(await call(api.createTransfer({ ...base, jobcardId: theirs.id }, users.staff)));
  const plain = ok(await call(api.createTransfer({ ...base, projectId: other.id }, users.staff)));

  const peList = ok(await call(api.listTransfers(new URLSearchParams({ itemId: String(rod.id) }), users.pe)));
  const ids = peList.rows.map((r: Json) => r.id).sort((a: number, b: number) => a - b);
  assert.deepEqual(ids, [forMine.id, plain.id], "the other engineer's work order is out of scope");
  assert.equal(ok(await call(api.listTransfers(new URLSearchParams({ itemId: String(rod.id) }), users.staff))).total, 3);
  ok(await call(api.getTransfer(forMine.id, users.pe)));
  rejected(await call(api.getTransfer(forTheirs.id, users.pe)), 403);
  ok(await call(api.getTransfer(forTheirs.id, users.pe2)));
  rejected(await call(api.getTransfer(999_999, users.staff)), 404);

  // A project put on hold blocks posting its transfers.
  await prisma.project.update({ where: { id: other.id }, data: { status: "ON_HOLD" } });
  rejected(await call(api.postTransfer(plain.id, users.staff)), 409, /on hold/);
  await prisma.project.update({ where: { id: other.id }, data: { status: "ACTIVE" } });
  ok(await call(api.postTransfer(plain.id, users.staff)));
});

it("review: a QC release draft is changed only by a QC sign-off holder, even when the edit moves its source", async () => {
  const { prisma, users, wh, item, stock, api } = await setup();
  const ring = await item("EG-RING");
  await stock(ring.id, wh.qc.id, 20);
  await stock(ring.id, wh.main.id, 20);
  const release = ok(await call(api.createTransfer({
    fromWarehouseId: wh.qc.id, toWarehouseId: wh.rm.id, reason: "Re-inspected: rings are sound", lines: [{ itemId: ring.id, qty: 5 }],
  }, users.manager)));
  const plainBody = { fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: ring.id, qty: 9 }] };
  // Before the fix a STAFF user without the right could rewrite the release into a plain transfer.
  rejected(await call(api.updateTransfer(release.id, plainBody, users.staff2)), 403, /QC sign-off right/);
  const head = await prisma.stockTransfer.findUniqueOrThrow({ where: { id: release.id }, include: { lines: true } });
  assert.equal(head.fromWarehouseId, wh.qc.id, "the refused edit changed nothing");
  assert.equal(Number(head.lines[0].qty), 5);
  // A holder may change it into anything; once it is a plain transfer anyone may edit it again.
  ok(await call(api.updateTransfer(release.id, plainBody, users.manager)));
  ok(await call(api.updateTransfer(release.id, { ...plainBody, lines: [{ itemId: ring.id, qty: 8 }] }, users.staff2)));
  const view = ok(await call(api.getTransfer(release.id, users.staff2)));
  assert.equal(view.flags.needsSignoff, false);
  assert.equal(view.flags.canEdit, true);
});

it("review: the cancel mirrors only the transfer's own ledger rows (refId alone is not unique)", async () => {
  const { prisma, users, wh, item, stock, api, balance } = await setup();
  const { postMovement } = await import("../src/lib/stock");
  const { businessDay } = await import("../src/lib/format");
  const rod = await item("RF-ROD");
  await stock(rod.id, wh.main.id, 30);
  const st = ok(await call(api.createTransfer({ fromWarehouseId: wh.main.id, toWarehouseId: wh.rm.id, lines: [{ itemId: rod.id, qty: 10 }] }, users.staff)));
  ok(await call(api.postTransfer(st.id, users.staff)));
  // Another document's receipt that happens to share the refId (and a transfer-style refType).
  await postMovement({ itemId: rod.id, warehouseId: wh.rm.id, date: businessDay(), refType: "TRANSFER_IN", refId: st.id, refNo: "LOT-XFER-9", qtyIn: 7 }, prisma);
  assert.equal(ok(await call(api.getTransfer(st.id, users.staff))).ledger.length, 2, "the foreign row is not shown as this transfer's movement");
  const cancelled = ok(await call(api.cancelTransfer(st.id, { reason: "Raised against the wrong store" }, users.staff)));
  assert.equal(cancelled.movements, 2);
  assert.equal(await balance(rod.id, wh.main.id), 30, "exactly the 10 moved come back");
  assert.equal(await balance(rod.id, wh.rm.id), 7, "the other document's 7 stay");
  const mirror = await prisma.stockLedger.findMany({ where: { refNo: st.number, refType: { startsWith: "TRANSFER_CANCEL" } }, orderBy: { id: "asc" } });
  assert.deepEqual(mirror.map((r) => [r.refType, Number(r.qtyIn), Number(r.qtyOut)]), [["TRANSFER_CANCEL_IN", 10, 0], ["TRANSFER_CANCEL_OUT", 0, 10]]);
});

it("review: finished goods waiting in QC hold for their batch's QC decision stay there", async () => {
  const { prisma, users, wh, item, stock, api, balance } = await setup();
  const { postMovement } = await import("../src/lib/stock");
  const { businessDay } = await import("../src/lib/format");
  const fg = await item("QP-FLANGE", { type: "FINISHED" });
  // Gated production output: 10 into QC hold, 6 of them still awaiting the FINAL QC disposition.
  await postMovement({ itemId: fg.id, warehouseId: wh.qc.id, date: businessDay(), refType: "PRODUCTION_IN", qtyIn: 10 }, prisma);
  const batch = await prisma.productionBatch.create({
    data: { number: "PB-QP-0001", date: businessDay(), itemId: fg.id, qtyPlanned: 10, qtyProduced: 10, status: "COMPLETED", qtyQcPending: 6 },
  });
  await prisma.productionBatch.create({
    data: { number: "PB-QP-0002", date: businessDay(), itemId: fg.id, qtyPlanned: 5, status: "CANCELLED", qtyQcPending: 5, cancelledAt: new Date() },
  });
  const release = (qty: number) => call(api.createTransfer({
    fromWarehouseId: wh.qc.id, toWarehouseId: wh.fg.id, reason: "Manual release after re-inspection", lines: [{ itemId: fg.id, qty }],
  }, users.manager));
  const big = ok(await release(5));
  const view = ok(await call(api.getTransfer(big.id, users.manager)));
  assert.equal(view.shortages.length, 1);
  assert.match(view.shortages[0], /6 of the 10 in WH-QC waits for a production batch's QC decision/);
  rejected(await call(api.postTransfer(big.id, users.manager)), 409,
    /^Only 4 of QP-FLANGE in WH-QC is free to move \(6 waits for the QC decision of production batch PB-QP-0001; record that decision on the quality screen\)$/,
    "a cancelled batch's pending quantity does not count");
  assert.equal(await balance(fg.id, wh.qc.id), 10, "nothing moved");
  ok(await call(api.postTransfer(ok(await release(4)).id, users.manager)));
  assert.equal(await balance(fg.id, wh.qc.id), 6);
  // Once the disposition is posted (pending back to 0) the stock is free again.
  await prisma.productionBatch.update({ where: { id: batch.id }, data: { qtyQcPending: 0 } });
  ok(await call(api.postTransfer(big.id, users.manager)));
  assert.equal(await balance(fg.id, wh.qc.id), 1);

  // The same rule holds for a cancel whose reverse leg takes stock out of QC hold.
  const shaft = await item("QP-SHAFT", { type: "FINISHED" });
  await stock(shaft.id, wh.main.id, 10);
  const hold = ok(await call(api.createTransfer({
    fromWarehouseId: wh.main.id, toWarehouseId: wh.qc.id, reason: "Suspect hardness: hold", lines: [{ itemId: shaft.id, qty: 10 }],
  }, users.staff)));
  ok(await call(api.postTransfer(hold.id, users.staff)));
  await postMovement({ itemId: shaft.id, warehouseId: wh.qc.id, date: businessDay(), refType: "PRODUCTION_IN", qtyIn: 4 }, prisma);
  const pending = await prisma.productionBatch.create({
    data: { number: "PB-QP-0003", date: businessDay(), itemId: shaft.id, qtyPlanned: 4, qtyProduced: 4, status: "COMPLETED", qtyQcPending: 4 },
  });
  ok(await call(api.postTransfer(ok(await call(api.createTransfer({
    fromWarehouseId: wh.qc.id, toWarehouseId: wh.main.id, reason: "Three shafts passed the hardness test", lines: [{ itemId: shaft.id, qty: 3 }],
  }, users.manager))).id, users.manager)));
  assert.equal(await balance(shaft.id, wh.qc.id), 11);
  rejected(await call(api.cancelTransfer(hold.id, { reason: "Hold raised by mistake" }, users.manager)), 409, /Only 7 of QP-SHAFT in WH-QC is free to move \(4 waits for the QC decision of production batch PB-QP-0003/);
  await prisma.productionBatch.update({ where: { id: pending.id }, data: { qtyQcPending: 0 } });
  ok(await call(api.cancelTransfer(hold.id, { reason: "Hold raised by mistake" }, users.manager)));
  assert.equal(await balance(shaft.id, wh.qc.id), 1);
  assert.equal(await balance(shaft.id, wh.main.id), 13, "3 released earlier + the 10 the cancel brought back");
});
