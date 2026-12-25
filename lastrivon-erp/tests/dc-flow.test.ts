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

const admin: SessionUser = { id: 1, email: "dc-admin@test", name: "DC Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "dc-staff@test", name: "DC Staff", role: "STAFF" };
const head: SessionUser = { id: 3, email: "dc-head@test", name: "DC Head", role: "DEPARTMENT_HEAD" };
const operator: SessionUser = { id: 4, email: "dc-op@test", name: "DC Operator", role: "OPERATOR" };
const engineer: SessionUser = { id: 5, email: "dc-pe@test", name: "DC Engineer", role: "PROJECT_ENGINEER" };

it("delivery challan rules (pure)", async () => {
  const meta = await import("../src/components/dc/meta");
  assert.ok(meta.purposeTypeError("NON_RETURNABLE", "JOB_WORK"), "job work must be returnable");
  assert.ok(meta.purposeTypeError("RETURNABLE", "SUPPLY"), "a supply never comes back");
  assert.equal(meta.purposeTypeError("NON_RETURNABLE", "SAMPLE"), null);
  assert.equal(meta.purposeTypeError("RETURNABLE", "EXHIBITION"), null);
  assert.equal(meta.defaultTypeForPurpose("SUPPLY"), "NON_RETURNABLE");
  assert.equal(meta.lineOutstanding({ qty: 10, returnedQty: 3.5 }), 6.5);
  assert.equal(meta.lineOutstanding({ qty: 2, returnedQty: 5 }), 0, "never negative");
  const open = { challanType: "RETURNABLE", status: "ISSUED", expectedReturnDate: "2026-12-01" };
  assert.equal(meta.isChallanOverdue(open, "2026-12-02"), true);
  assert.equal(meta.isChallanOverdue(open, "2026-12-01"), false, "due today is not overdue");
  assert.equal(meta.isChallanOverdue({ ...open, status: "RETURNED" }, "2026-12-09"), false);
  assert.equal(meta.isChallanOverdue({ ...open, challanType: "NON_RETURNABLE" }, "2026-12-09"), false);
  assert.equal(meta.daysBetween("2026-12-01", "2026-12-24"), 23);
  assert.deepEqual(
    meta.partyShipTo({ name: "Acme", addressLine: "Plot 1", city: "Pune", pincode: "411001", stateCode: 27, shipSameAsBilling: false, shipAddressLine: "Gate 2", shipCity: "Chakan", shipPincode: "410501", shipStateCode: 27 }),
    { name: "Acme", address: "Gate 2, Chakan - 410501", stateCode: 27 },
  );
  assert.deepEqual(
    meta.partyShipTo({ name: "Acme", addressLine: "Plot 1", city: "Pune", pincode: "411001", stateCode: 27 }),
    { name: "Acme", address: "Plot 1, Pune - 411001", stateCode: 27 },
  );
  const lines = [{ qty: 5, returnedQty: 2 }];
  assert.equal(meta.invoiceEligibility({ challanType: "NON_RETURNABLE", purpose: "SUPPLY", status: "ISSUED", invoiceId: null, lines }).ok, true);
  assert.equal(meta.invoiceEligibility({ challanType: "NON_RETURNABLE", purpose: "SUPPLY", status: "DRAFT", invoiceId: null, lines }).ok, false);
  assert.equal(meta.invoiceEligibility({ challanType: "NON_RETURNABLE", purpose: "BRANCH_TRANSFER", status: "ISSUED", invoiceId: null, lines }).ok, false);
  assert.equal(meta.invoiceEligibility({ challanType: "RETURNABLE", purpose: "APPROVAL", status: "PARTIALLY_RETURNED", invoiceId: null, lines }).ok, true);
  assert.equal(meta.invoiceEligibility({ challanType: "RETURNABLE", purpose: "JOB_WORK", status: "ISSUED", invoiceId: null, lines }).ok, false);
  assert.equal(meta.invoiceEligibility({ challanType: "NON_RETURNABLE", purpose: "SAMPLE", status: "ISSUED", invoiceId: 9, lines }).ok, false);
});

it("delivery challan lifecycle: issue, returns, close / write-off, cancel, billing, RBAC", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const dc = await import("../src/server/api/deliveryChallans");
    const { postMovement, currentBalance } = await import("../src/lib/stock");
    const { businessDay, todayISO } = await import("../src/lib/format");
    const { authorizeRoute } = await import("../src/server/api/rbac");

    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1300", "Stock", "ASSET"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
      ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"], ["5000", "Expenses", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "DC Co", gstin: "27AAAAA0000A1Z5", stateCode: 27, addressLine: "Plot 9", city: "Pune" } });
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const fg = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
    const bay = await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } });
    const customer = await prisma.party.create({ data: { code: "C-1", name: "Buyer Ltd", type: "CUSTOMER", stateCode: 27, addressLine: "Road 1", city: "Pune", pincode: "411001" } });
    const vendor = await prisma.party.create({ data: { code: "S-1", name: "Job Worker", type: "SUPPLIER", stateCode: 27, city: "Chakan" } });
    const rm = await prisma.item.create({ data: { code: "RM-1", name: "EN8 bar", type: "RAW_MATERIAL", uomId: pcs.id, hsnCode: "7228", gstRate: 18, purchaseRate: 100 } });
    const fgItem = await prisma.item.create({ data: { code: "FG-1", name: "Machined shaft", type: "FINISHED", uomId: pcs.id, hsnCode: "8483", gstRate: 18, saleRate: 1000 } });
    const service = await prisma.item.create({ data: { code: "SRV-1", name: "Machining", type: "SERVICE", gstRate: 18 } });

    const today = todayISO();
    const past = new Date(businessDay().getTime() - 20 * 86_400_000);
    const inDays = (n: number) => new Date(businessDay().getTime() + n * 86_400_000).toISOString().slice(0, 10);
    await postMovement({ itemId: rm.id, warehouseId: main.id, date: past, refType: "OPENING", qtyIn: 100 }, prisma);
    await postMovement({ itemId: fgItem.id, warehouseId: fg.id, date: past, refType: "OPENING", qtyIn: 50 }, prisma);
    await postMovement({ itemId: rm.id, warehouseId: bay.id, date: past, refType: "OPENING", qtyIn: 10 }, prisma);

    const create = (body: Record<string, unknown>, user: SessionUser = staff) => call(dc.createDeliveryChallan(body, user));
    const act = (id: number, action: string, body: Record<string, unknown> = {}, user: SessionUser = staff) => call(dc.deliveryChallanAction(id, action, body, user));
    const base = { partyId: vendor.id, date: today, challanType: "RETURNABLE", purpose: "JOB_WORK", expectedReturnDate: inDays(10), warehouseId: main.id };

    // ── validation ──
    rejected(await create({ ...base, lines: [] }), 422, /at least one line/);
    rejected(await create({ ...base, expectedReturnDate: "", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /return date/);
    rejected(await create({ ...base, expectedReturnDate: "2000-01-01", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /before the challan date/);
    rejected(await create({ ...base, challanType: "NON_RETURNABLE", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /must be returnable/);
    rejected(await create({ ...base, lines: [{ itemId: service.id, qty: 1 }] }), 422, /service/);
    rejected(await create({ ...base, lines: [{ itemId: rm.id, qty: 0 }] }), 422, /more than zero/);
    rejected(await create({ ...base, warehouseId: bay.id, lines: [{ itemId: rm.id, qty: 1 }] }), 422, /bay/);
    rejected(await create({ ...base, ewayBillNo: "12345", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /12 digits/);
    rejected(await create({ ...base, lines: [{ description: "", qty: 1, hsnCode: "84" }] }), 422);
    rejected(await create({ ...base, partyId: null, lines: [{ itemId: rm.id, qty: 1 }] }), 422, /party/);

    // ── 1. returnable job work: draft → edit → issue → returns → returned → closed ──
    const c1 = ok(await create({
      ...base, lines: [{ itemId: rm.id, qty: 10 }, { description: "Customer's drawing set", qty: 1, rate: 0 }, { itemId: "", description: "", qty: "" }],
    }));
    assert.match(c1.number, /^DLC-\d{2}-00001$/);
    let row = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: c1.id }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.equal(row.status, "DRAFT");
    assert.equal(row.lines.length, 2, "blank rows are dropped");
    assert.equal(Number(row.lines[0].rate), 100, "rate defaults from the item (purchase rate when no sale rate)");
    assert.equal(row.lines[0].hsnCode, "7228");
    assert.equal(row.lines[0].uom, "PCS");
    assert.equal(Number(row.totalValue), 1000);
    assert.equal(row.shipToName, "Job Worker", "ship-to defaults from the party");

    ok(await call(dc.updateDeliveryChallan(c1.id, { ...base, lines: [{ itemId: rm.id, qty: 12, remarks: "turn to 22 mm" }, { description: "Customer's drawing set", qty: 1 }] }, staff)));
    row = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: c1.id }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.equal(Number(row.lines[0].qty), 12);
    assert.equal(Number(row.totalQty), 13);

    ok(await act(c1.id, "issue"));
    assert.equal(await currentBalance(rm.id, main.id, prisma), 88, "issue takes the goods out of stock");
    const out = await prisma.stockLedger.findMany({ where: { refType: "DLC", refId: c1.id } });
    assert.equal(out.length, 1, "free-text lines do not move stock");
    assert.equal(await prisma.journalEntry.count(), 0, "returnable goods stay on the books");
    rejected(await act(c1.id, "issue"), 409);
    rejected(await call(dc.updateDeliveryChallan(c1.id, { ...base, lines: [{ itemId: rm.id, qty: 1 }] }, staff)), 409, /draft/);

    row = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: c1.id }, include: { lines: { orderBy: { id: "asc" } } } });
    const [rmLine, paperLine] = row.lines;
    rejected(await act(c1.id, "return", { lines: [{ lineId: rmLine.id, qty: 13 }] }), 422, /still out/);
    rejected(await act(c1.id, "return", { lines: [{ lineId: rmLine.id, qty: 0 }] }), 422);
    rejected(await act(c1.id, "return", { date: inDays(3), lines: [{ lineId: rmLine.id, qty: 1 }] }), 422, /future/);
    rejected(await act(c1.id, "return", { lines: [{ lineId: rmLine.id, qty: 1 }, { lineId: rmLine.id, qty: 1 }] }), 422, /twice/);

    const r1 = ok(await act(c1.id, "return", { lines: [{ lineId: rmLine.id, qty: 5, condition: "OK" }], notes: "first lot" }));
    assert.match(r1.number, /^DLR-\d{2}-00001$/);
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: c1.id } })).status, "PARTIALLY_RETURNED");
    assert.equal(await currentBalance(rm.id, main.id, prisma), 93);
    rejected(await act(c1.id, "cancel", { reason: "oops" }), 409, /close it instead/);

    ok(await act(c1.id, "return", { warehouseId: fg.id, lines: [{ lineId: rmLine.id, qty: 7, condition: "DAMAGED", remarks: "chatter marks" }, { lineId: paperLine.id, qty: 1 }] }));
    row = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: c1.id }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.equal(row.status, "RETURNED");
    assert.equal(Number(row.lines[0].returnedQty), 12);
    assert.equal(await currentBalance(rm.id, fg.id, prisma), 7, "a return can be received into another store");
    rejected(await act(c1.id, "return", { lines: [{ lineId: rmLine.id, qty: 1 }] }), 409);
    const closed = ok(await act(c1.id, "close", {}));
    assert.equal(closed.writtenOff, 0);
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: c1.id } })).status, "CLOSED");
    assert.deepEqual(
      (await prisma.auditLog.findMany({ where: { entity: "DeliveryChallan", entityId: c1.id }, orderBy: { id: "asc" } })).map((a) => a.action),
      ["CREATE", "UPDATE", "ISSUE", "RETURN", "RETURN", "CLOSE"],
    );

    // ── 2. closing with goods still out needs a reason and writes them off at cost ──
    const c2 = ok(await create({ ...base, lines: [{ itemId: rm.id, qty: 10 }], issueNow: true }));
    const c2Line = await prisma.deliveryChallanLine.findFirstOrThrow({ where: { challanId: c2.id } });
    ok(await act(c2.id, "return", { lines: [{ lineId: c2Line.id, qty: 4 }] }));
    rejected(await act(c2.id, "close", { reason: "" }), 422, /reason/);
    const c2Close = ok(await act(c2.id, "close", { reason: "Job worker scrapped 6 pcs" }));
    assert.equal(c2Close.writtenOff, 600);
    const writeOff = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { contains: "written off" } }, include: { lines: { include: { account: true } } } });
    assert.equal(Number(writeOff.totalDebit), 600);
    assert.deepEqual(Object.fromEntries(writeOff.lines.map((l) => [l.account.code, Number(l.debit) - Number(l.credit)])), { "5060": 600, "1300": -600 });
    assert.match((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: c2.id } })).notes ?? "", /scrapped 6 pcs/);

    // ── 3. stock can never go negative on issue ──
    const big = ok(await create({ ...base, lines: [{ itemId: rm.id, qty: 1000 }] }));
    rejected(await act(big.id, "issue"), 409, /Insufficient stock/);
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: big.id } })).status, "DRAFT", "a failed issue changes nothing");
    ok(await act(big.id, "cancel", { reason: "" }));
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: big.id } })).status, "CANCELLED");

    // ── 4. non-returnable sample: cost relieved on issue, reversed on cancel ──
    const before = await currentBalance(rm.id, main.id, prisma);
    const s1 = ok(await create({ partyId: customer.id, date: today, challanType: "NON_RETURNABLE", purpose: "SAMPLE", warehouseId: main.id, lines: [{ itemId: rm.id, qty: 3 }], issueNow: true }));
    const issueJe = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { contains: "cost of goods sent" } }, include: { lines: { include: { account: true } } } });
    assert.deepEqual(Object.fromEntries(issueJe.lines.map((l) => [l.account.code, Number(l.debit) - Number(l.credit)])), { "5050": 300, "1300": -300 });
    ok(await act(s1.id, "cancel", { reason: "Customer declined" }));
    assert.equal(await currentBalance(rm.id, main.id, prisma), before, "cancel brings the goods back");
    const reversal = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { contains: "cancelled (cost reversal)" } } });
    assert.equal(Number(reversal.totalDebit), 300);
    assert.equal(await prisma.stockLedger.count({ where: { refType: "DLC_CANCEL", refId: s1.id } }), 1);

    // ── 5. supply: billed through the standard invoice path, only once ──
    rejected(await create({ partyId: customer.id, date: today, challanType: "RETURNABLE", purpose: "SUPPLY", warehouseId: fg.id, lines: [{ itemId: fgItem.id, qty: 1 }] }), 422, /cannot be returnable/);
    const sup = ok(await create({
      partyId: customer.id, date: today, challanType: "NON_RETURNABLE", purpose: "SUPPLY", warehouseId: fg.id,
      lines: [{ itemId: fgItem.id, qty: 4, rate: 1250, gstRate: 18 }], issueNow: true,
    }));
    rejected(await act(sup.id, "invoice", {}, head), 403); // a read-only role cannot bill
    const billed = ok(await act(sup.id, "invoice"));
    const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: billed.invoiceId }, include: { lines: true } });
    assert.equal(inv.status, "DRAFT");
    assert.equal(inv.partyId, customer.id);
    assert.equal(inv.lines.length, 1);
    assert.equal(Number(inv.lines[0].qty), 4);
    assert.equal(Number(inv.lines[0].rate), 1250);
    assert.equal(Number(inv.subtotal), 5000);
    assert.match(inv.notes ?? "", /do not dispatch them again/);
    const supRow = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: sup.id } });
    assert.equal(supRow.status, "INVOICED");
    assert.equal(supRow.invoiceId, inv.id);
    rejected(await act(sup.id, "invoice"), 409, /already linked/);
    rejected(await act(sup.id, "cancel", { reason: "x" }), 409);

    // a supply to a supplier cannot be billed, and nothing is left half-done
    const toVendor = ok(await create({ partyId: vendor.id, date: today, challanType: "NON_RETURNABLE", purpose: "SUPPLY", warehouseId: fg.id, lines: [{ itemId: fgItem.id, qty: 1 }], issueNow: true }));
    rejected(await act(toVendor.id, "invoice"), 422, /customer/);
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: toVendor.id } })).status, "ISSUED");

    // ── 6. on approval: what comes back is returned, the rest is billed ──
    const appr = ok(await create({
      partyId: customer.id, date: today, challanType: "RETURNABLE", purpose: "APPROVAL", expectedReturnDate: inDays(7), warehouseId: main.id,
      lines: [{ itemId: rm.id, qty: 5, rate: 150 }], issueNow: true,
    }));
    const apprLine = await prisma.deliveryChallanLine.findFirstOrThrow({ where: { challanId: appr.id } });
    ok(await act(appr.id, "return", { lines: [{ lineId: apprLine.id, qty: 2 }] }));
    const apprBill = ok(await act(appr.id, "invoice"));
    const apprInv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: apprBill.invoiceId }, include: { lines: true } });
    assert.equal(Number(apprInv.lines[0].qty), 3, "only the goods kept are billed");
    assert.equal(Number(apprInv.lines[0].rate), 150);
    const billedJe = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { contains: "billed — cost of goods kept" } } });
    assert.equal(Number(billedJe.totalDebit), 300, "approval goods leave the books when billed");
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: appr.id } })).status, "INVOICED");
    rejected(await create({ ...base, partyId: customer.id, purpose: "APPROVAL", invoiceId: apprInv.id, lines: [{ itemId: rm.id, qty: 1 }] }), 422, /billed from the challan/);

    // ── 7. references ──
    const so = await prisma.salesOrder.create({ data: { number: "SO-T-1", date: businessDay(), partyId: customer.id, status: "CONFIRMED", lines: { create: [{ itemId: fgItem.id, description: "Shaft", qty: 5, rate: 1000 }] } } });
    rejected(await create({ partyId: customer.id, date: today, challanType: "NON_RETURNABLE", purpose: "SUPPLY", salesOrderId: so.id, warehouseId: fg.id, lines: [{ itemId: fgItem.id, qty: 1 }] }), 422, /Dispatch Challan/);
    rejected(await create({ ...base, salesOrderId: so.id, lines: [{ itemId: rm.id, qty: 1 }] }), 422, /another party/);
    ok(await create({ ...base, partyId: customer.id, purpose: "APPROVAL", salesOrderId: so.id, lines: [{ itemId: fgItem.id, qty: 1 }], warehouseId: fg.id }));

    // ── 8. RBAC at the router (extension permissions) ──
    const denied = (method: "GET" | "POST" | "PUT", path: string, user: SessionUser) => authorizeRoute(method, path.split("/").filter(Boolean), user);
    assert.equal(denied("GET", "delivery-challans", engineer), null, "project engineers can read");
    assert.equal(denied("GET", `delivery-challans/${c1.id}`, head), null);
    assert.equal(denied("GET", "delivery-challans", operator)?.status, 403, "operators cannot see challans");
    assert.equal(denied("POST", "delivery-challans", head)?.status, 403, "read-only roles cannot create");
    assert.equal(denied("POST", `delivery-challans/${c1.id}/issue`, engineer)?.status, 403);
    assert.equal(denied("PUT", `delivery-challans/${c1.id}`, head)?.status, 403);
    assert.equal(denied("POST", `delivery-challans/${c1.id}/invoice`, engineer)?.status, 403, "billing needs invoice write");
    assert.equal(denied("POST", `delivery-challans/${c1.id}/return`, staff), null);
    assert.equal(denied("POST", `delivery-challans/${c1.id}/invoice`, staff), null);
    assert.equal(denied("POST", `delivery-challans/${c1.id}/bogus`, admin)?.status, 404, "unknown actions are not routed");

    // ── list / detail ──
    const list = ok(await call(dc.listDeliveryChallans()));
    assert.ok(Array.isArray(list) && list.length >= 8);
    const detail = ok(await call(dc.getDeliveryChallan(c1.id)));
    assert.equal(detail.returns.length, 2);
    rejected(await call(dc.getDeliveryChallan(999_999)), 404);
  } finally {
    await db.cleanup();
  }
});
