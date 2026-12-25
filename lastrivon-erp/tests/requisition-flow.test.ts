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
  assert.ok(result.body.error);
  if (pattern) assert.match(String(result.body.error), pattern);
}

it("requisition prefill parsing (pure)", async () => {
  const { parsePrefillLines, REQ_EDITABLE_STATUSES } = await import("../src/components/requisition/meta");
  assert.deepEqual(parsePrefillLines("12:5,30:2.5"), [{ itemId: 12, qty: 5 }, { itemId: 30, qty: 2.5 }]);
  assert.deepEqual(parsePrefillLines(["7:1", "8"]), [{ itemId: 7, qty: 1 }, { itemId: 8, qty: 1 }], "qty defaults to 1; arrays are joined");
  assert.deepEqual(parsePrefillLines("x:1,-3:2,4:0,5:abc,6:1.23456"), [{ itemId: 6, qty: 1.235 }], "invalid pairs are skipped");
  assert.equal(parsePrefillLines(Array.from({ length: 150 }, (_, i) => `${i + 1}:1`).join(",")).length, 100);
  assert.deepEqual(parsePrefillLines(undefined), []);
  assert.deepEqual(REQ_EDITABLE_STATUSES, ["DRAFT", "REJECTED"]);
});

it("purchase requisition: submit → reject → resubmit → approve → convert per vendor, roles and scoping", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const reqApi = await import("../src/server/api/requisitions");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { businessDay, todayISO } = await import("../src/lib/format");

    const mch = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    const fab = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
    const mkUser = async (email: string, role: SessionUser["role"], departmentId: number | null = null): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role, departmentId } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId };
    };
    const admin = await mkUser("admin@req.test", "ADMIN");
    const manager = await mkUser("manager@req.test", "MANAGER");
    const manager2 = await mkUser("manager2@req.test", "MANAGER");
    const staff = await mkUser("staff@req.test", "STAFF");
    const pe = await mkUser("pe@req.test", "PROJECT_ENGINEER");
    const pe2 = await mkUser("pe2@req.test", "PROJECT_ENGINEER");
    const dhMch = await mkUser("dh.mch@req.test", "DEPARTMENT_HEAD", mch.id);
    const dhFab = await mkUser("dh.fab@req.test", "DEPARTMENT_HEAD", fab.id);
    const operator = await mkUser("op@req.test", "OPERATOR", mch.id);

    const s1 = await prisma.party.create({ data: { code: "S-1", name: "Steel Supplier", type: "SUPPLIER" } });
    const s2 = await prisma.party.create({ data: { code: "S-2", name: "Hardware Both", type: "BOTH" } });
    const cust = await prisma.party.create({ data: { code: "C-1", name: "A Customer", type: "CUSTOMER" } });
    const dormant = await prisma.party.create({ data: { code: "S-9", name: "Old Supplier", type: "SUPPLIER", isActive: false } });
    const rm1 = await prisma.item.create({ data: { code: "RM-1", name: "SS bar", gstRate: 18, purchaseRate: 100, preferredVendorId: s1.id } });
    const rm2 = await prisma.item.create({ data: { code: "RM-2", name: "MS plate", gstRate: 12, standardCost: 40 } });
    const gone = await prisma.item.create({ data: { code: "RM-X", name: "Discontinued", isActive: false } });

    const today = todayISO();
    const inDays = (n: number) => new Date(businessDay().getTime() + n * 86_400_000).toISOString().slice(0, 10);
    const create = (body: Record<string, unknown>, user: SessionUser) => call(reqApi.createRequisition(body, user));
    const update = (id: number, body: Record<string, unknown>, user: SessionUser) => call(reqApi.updateRequisition(id, body, user));
    const act = (id: number, action: string, user: SessionUser, body: Record<string, unknown> = {}) => call(reqApi.requisitionAction(id, action, body, user));
    const get = (id: number) => prisma.purchaseRequisition.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: "asc" } } } });

    // ── validation ──
    rejected(await create({ lines: [] }, pe), 422, /at least one item/);
    rejected(await create({ lines: [{ itemId: gone.id, qty: 1 }] }, pe), 422, /inactive/);
    rejected(await create({ lines: [{ itemId: rm1.id, qty: 0 }] }, pe), 422, /more than zero/);
    rejected(await create({ lines: [{ itemId: rm1.id, qty: 1, vendorId: cust.id }] }, pe), 422, /active supplier/);
    rejected(await create({ lines: [{ itemId: rm1.id, qty: 1, vendorId: dormant.id }] }, pe), 422, /active supplier/);
    rejected(await create({ date: today, requiredBy: "2000-01-01", lines: [{ itemId: rm1.id, qty: 1 }] }, pe), 422, /required-by/);
    rejected(await create({ priority: "SOMEDAY", lines: [{ itemId: rm1.id, qty: 1 }] }, pe), 422);

    // ── 1. raise (defaults from the item master) ──
    const r1 = ok(await create({
      date: today, requiredBy: inDays(7), priority: "HIGH", purpose: "Flange lot",
      lines: [{ itemId: rm1.id, qty: 10 }, { itemId: rm2.id, qty: 5, remarks: "cut to size" }, { itemId: "", qty: "" }],
    }, pe));
    assert.match(r1.number, /^REQ-\d{2}-00001$/);
    let row = await get(r1.id);
    assert.equal(row.status, "DRAFT");
    assert.equal(row.requestedById, pe.id);
    assert.equal(row.lines.length, 2);
    assert.equal(Number(row.lines[0].estRate), 100, "est. rate defaults to the purchase rate");
    assert.equal(row.lines[0].vendorId, s1.id, "vendor defaults to the item's preferred vendor");
    assert.equal(Number(row.lines[1].estRate), 40, "…or the standard cost");
    assert.equal(row.lines[1].vendorId, null);

    // only the requester (or purchasing / their department head) may change it
    rejected(await update(r1.id, { lines: [{ itemId: rm1.id, qty: 1 }] }, pe2), 403);
    rejected(await act(r1.id, "submit", dhMch), 403);
    rejected(await act(r1.id, "cancel", pe2), 403);

    // ── 2. submit → approvers notified (not the requester) ──
    ok(await act(r1.id, "submit", pe));
    assert.equal((await get(r1.id)).status, "PENDING_APPROVAL");
    const notified = (await prisma.notification.findMany({ where: { link: `/requisitions/${r1.id}` } })).map((n) => n.userId).sort();
    assert.deepEqual(notified, [admin.id, manager.id, manager2.id].sort());
    rejected(await update(r1.id, { lines: [{ itemId: rm1.id, qty: 1 }] }, pe), 409, /draft or rejected/);
    rejected(await act(r1.id, "submit", pe), 409);

    // ── 3. reject needs a reason and a manager ──
    rejected(await act(r1.id, "approve", staff), 403);
    rejected(await act(r1.id, "approve", pe), 403);
    rejected(await act(r1.id, "reject", manager, { reason: "" }), 422, /reason/);
    ok(await act(r1.id, "reject", manager, { reason: "Split by vendor and re-check quantity" }));
    row = await get(r1.id);
    assert.equal(row.status, "REJECTED");
    assert.equal(row.rejectReason, "Split by vendor and re-check quantity");
    assert.ok(await prisma.notification.findFirst({ where: { userId: pe.id, title: { contains: "rejected" } } }), "requester hears about the rejection");
    rejected(await act(r1.id, "convert", staff), 409, /approved/);

    // ── 4. correct and resubmit in one step ──
    ok(await update(r1.id, { requiredBy: inDays(10), priority: "URGENT", lines: [{ itemId: rm1.id, qty: 12 }, { itemId: rm2.id, qty: 5 }], submit: true }, pe));
    row = await get(r1.id);
    assert.equal(row.status, "PENDING_APPROVAL");
    assert.equal(row.rejectReason, null, "resubmitting clears the rejection");
    assert.equal(row.priority, "URGENT");
    assert.equal(Number(row.lines[0].qty), 12);

    // ── 5. approve ──
    ok(await act(r1.id, "approve", manager));
    row = await get(r1.id);
    assert.equal(row.status, "APPROVED");
    assert.equal(row.approvedById, manager.id);
    assert.ok(row.approvedAt);

    // ── 6. convert: every line needs a vendor; one draft PO per vendor ──
    rejected(await act(r1.id, "convert", dhMch), 403, /purchase orders/);
    rejected(await act(r1.id, "convert", staff), 422, /Choose a vendor for RM-2/);
    rejected(await act(r1.id, "convert", staff, { lines: [{ lineId: row.lines[1].id, vendorId: cust.id }] }), 422, /active supplier/);
    rejected(await act(r1.id, "convert", staff, { lines: [{ lineId: 999_999, vendorId: s2.id }] }), 422, /does not belong/);
    const conv = ok(await act(r1.id, "convert", staff, { expectedDate: inDays(12), lines: [{ lineId: row.lines[1].id, vendorId: s2.id, rate: 45 }] }));
    assert.equal(conv.purchaseOrders.length, 2);
    const pos = await prisma.purchaseOrder.findMany({ where: { id: { in: conv.purchaseOrders.map((p: { id: number }) => p.id) } }, include: { lines: true }, orderBy: { id: "asc" } });
    assert.deepEqual(pos.map((p) => p.partyId).sort(), [s1.id, s2.id].sort());
    for (const p of pos) {
      assert.equal(p.status, "DRAFT");
      assert.match(p.notes ?? "", new RegExp(`^Against requisition ${r1.number}`));
      assert.equal(p.expectedDate?.toISOString().slice(0, 10), inDays(12));
    }
    const poS1 = pos.find((p) => p.partyId === s1.id)!;
    const poS2 = pos.find((p) => p.partyId === s2.id)!;
    assert.equal(Number(poS1.lines[0].qty), 12);
    assert.equal(Number(poS1.lines[0].rate), 100, "the estimated rate carries to the PO");
    assert.equal(Number(poS1.subtotal), 1200);
    assert.equal(Number(poS1.gstTotal), 216);
    assert.equal(Number(poS2.lines[0].rate), 45, "a rate override wins");
    assert.equal(Number(poS2.lines[0].gstRate), 12, "GST from the item master");
    row = await get(r1.id);
    assert.equal(row.status, "ORDERED");
    assert.equal(row.purchaseOrderId, pos[0].id);
    assert.equal(row.lines[1].vendorId, s2.id, "the chosen vendor is kept on the line");
    rejected(await act(r1.id, "convert", staff), 409);
    rejected(await act(r1.id, "cancel", pe), 409);
    assert.deepEqual(
      (await prisma.auditLog.findMany({ where: { entity: "PurchaseRequisition", entityId: r1.id }, orderBy: { id: "asc" } })).map((a) => a.action),
      ["CREATE", "SUBMIT", "REJECT", "UPDATE", "SUBMIT", "APPROVE", "CONVERT"],
    );

    // ── 7. no self-approval, except an Admin ──
    const own = ok(await create({ lines: [{ itemId: rm1.id, qty: 1 }], submit: true }, manager));
    rejected(await act(own.id, "approve", manager), 403, /another manager/);
    ok(await act(own.id, "approve", manager2));
    const adminOwn = ok(await create({ lines: [{ itemId: rm1.id, qty: 1 }], submit: true }, admin));
    ok(await act(adminOwn.id, "approve", admin));

    // ── 8. department heads manage their department's requisitions; cancel keeps the reason ──
    const dept = ok(await create({ lines: [{ itemId: rm2.id, qty: 3 }] }, dhMch));
    assert.equal((await get(dept.id)).departmentId, mch.id, "department defaults to the requester's");
    rejected(await act(dept.id, "cancel", dhFab), 403);
    ok(await act(dept.id, "cancel", dhMch, { reason: "Found stock in WH-RM" }));
    row = await get(dept.id);
    assert.equal(row.status, "CANCELLED");
    assert.equal(row.rejectReason, "Cancelled: Found stock in WH-RM");
    rejected(await act(dept.id, "submit", dhMch), 409);

    // an approved requisition is cancelled by purchasing, not by the requester
    const approvedPe = ok(await create({ lines: [{ itemId: rm1.id, qty: 2 }], submit: true }, pe));
    ok(await act(approvedPe.id, "approve", manager));
    rejected(await act(approvedPe.id, "cancel", pe), 403, /purchasing or a manager/);
    ok(await act(approvedPe.id, "cancel", staff, { reason: "Covered by blanket PO" }));

    // ── 9. row-level visibility ──
    const peList = ok(await call(reqApi.listRequisitions(pe)));
    assert.ok(peList.length >= 2 && peList.every((r: { requestedBy: { id: number } | null }) => r.requestedBy?.id === pe.id), "an engineer sees only their own");
    rejected(await call(reqApi.getRequisition(own.id, pe)), 404);
    ok(await call(reqApi.getRequisition(r1.id, pe)));
    const dhList = ok(await call(reqApi.listRequisitions(dhMch)));
    assert.deepEqual(dhList.map((r: { id: number }) => r.id), [dept.id], "a department head sees their department");
    assert.equal(ok(await call(reqApi.listRequisitions(staff))).length, 5, "purchasing sees everything");
    const est = ok(await call(reqApi.listRequisitions(manager))).find((r: { id: number }) => r.id === r1.id);
    assert.equal(est.estimatedTotal, 12 * 100 + 5 * 40);

    // ── 10. RBAC at the router (extension permissions) ──
    const check = (method: "GET" | "POST" | "PUT", path: string, user: SessionUser) => authorizeRoute(method, path.split("/").filter(Boolean), user);
    assert.equal(check("GET", "requisitions", operator)?.status, 403, "operators have no access");
    assert.equal(check("POST", "requisitions", dhMch), null, "department heads can raise requisitions");
    assert.equal(check("PUT", `requisitions/${r1.id}`, pe), null);
    // Round 3 · B1: reviewing is the APPROVE_INDENT grant, checked in the handler (the 403s of step 3 above).
    assert.equal(check("POST", `requisitions/${r1.id}/approve`, staff), null);
    assert.equal(check("POST", `requisitions/${r1.id}/reject`, dhMch), null);
    assert.equal(check("POST", `requisitions/${r1.id}/approve`, manager), null);
    assert.equal(check("POST", `requisitions/${r1.id}/convert`, pe)?.status, 403, "converting needs purchase-order write");
    assert.equal(check("POST", `requisitions/${r1.id}/convert`, staff), null);
    assert.equal(check("POST", `requisitions/${r1.id}/explode`, admin)?.status, 404);
  } finally {
    await db.cleanup();
  }
});
