import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null | unknown>): Promise<CallResult> {
  try {
    const response = await promise;
    if (response instanceof Response) return { status: response.status, body: await response.json() };
    return { status: 200, body: response };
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

it("service calls end to end: create, cover, assign, row checks, visits, spares stock, resolve, bill, close, reopen, contracts", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const svc = await import("../src/server/api/serviceCalls");
    const { serviceCallsExt } = await import("../src/server/api/ext/serviceCalls");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { currentBalance } = await import("../src/lib/stock");
    const { postMovement } = await import("../src/lib/stock");
    const { businessDay, todayISO } = await import("../src/lib/format");
    const { SLA_HOURS, istLocalInput } = await import("../src/components/service/meta");

    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1300", "Stock", "ASSET"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
      ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"], ["5000", "Expenses", "EXPENSE"], ["5050", "Cost of goods sold", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "Service Co", gstin: "27AAAAA0000A1Z5", stateCode: 27, addressLine: "Plot 9", city: "Pune" } });
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const bay = await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } });
    const pump = await prisma.party.create({
      data: {
        code: "C-1", name: "Pump Works", type: "CUSTOMER", stateCode: 27, addressLine: "Plot 1", city: "Pimpri", pincode: "411018",
        contactPerson: "R. Kulkarni", mobile: "9822012345", shipSameAsBilling: false, shipName: "Pump Works Unit 2", shipAddressLine: "Gate 4, MIDC", shipCity: "Chakan", shipPincode: "410501",
      },
    });
    const gear = await prisma.party.create({ data: { code: "C-2", name: "Gear Co", type: "CUSTOMER", stateCode: 27, city: "Nashik", phone: "0253-2345678", creditDays: 30 } });
    const vendorParty = await prisma.party.create({ data: { code: "S-1", name: "Steel Supplier", type: "SUPPLIER", stateCode: 27 } });
    const product = await prisma.item.create({ data: { code: "FG-PUMP", name: "Process pump", type: "FINISHED", uomId: nos.id, gstRate: 18, saleRate: 85000, serialTracked: true } });
    const bolt = await prisma.item.create({ data: { code: "SP-BOLT", name: "Stud bolt M16", type: "CONSUMABLE", uomId: nos.id, gstRate: 18, purchaseRate: 18, saleRate: 25 } });
    const seal = await prisma.item.create({ data: { code: "SP-SEAL", name: "Mechanical seal", type: "CONSUMABLE", uomId: nos.id, gstRate: 18, purchaseRate: 900, saleRate: 1400 } });
    const fieldService = await prisma.item.create({ data: { code: "SRV-FIELD-SERVICE", name: "Field service charges", type: "SERVICE", gstRate: 18, hsnCode: "998719", saleRate: 800 } });
    const past = new Date(businessDay().getTime() - 120 * 86_400_000);
    await postMovement({ itemId: bolt.id, warehouseId: main.id, date: past, refType: "OPENING", qtyIn: 100 }, prisma);
    await postMovement({ itemId: seal.id, warehouseId: main.id, date: past, refType: "OPENING", qtyIn: 5 }, prisma);
    await postMovement({ itemId: seal.id, warehouseId: bay.id, date: past, refType: "OPENING", qtyIn: 5 }, prisma);
    const day = (n: number) => new Date(businessDay().getTime() + n * 86_400_000);
    const iso = (n: number) => day(n).toISOString().slice(0, 10);
    await prisma.serialNumber.create({ data: { serialNo: "PMP-001", itemId: product.id, status: "DISPATCHED", partyId: pump.id, dispatchedAt: day(-100), warrantyUntil: day(200), sourceType: "PRODUCTION" } });
    await prisma.serialNumber.create({ data: { serialNo: "PMP-002", itemId: product.id, status: "DISPATCHED", partyId: pump.id, dispatchedAt: day(-500), warrantyUntil: day(-135), sourceType: "PRODUCTION" } });

    const passwordHash = "x";
    const mk = async (email: string, name: string, role: SessionUser["role"], partyId?: number): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name, role, passwordHash, partyId: partyId ?? null }, select: { id: true, email: true, name: true, role: true } });
      return { id: u.id, email: u.email, name: u.name, role: u.role };
    };
    const admin = await mk("svc-admin@test", "Svc Admin", "ADMIN");
    const staff = await mk("svc-staff@test", "Svc Desk", "STAFF");
    const pe = await mk("svc-pe@test", "Rahul Engineer", "PROJECT_ENGINEER");
    const pe2 = await mk("svc-pe2@test", "Other Engineer", "PROJECT_ENGINEER");
    const op = await mk("svc-op@test", "Floor Operator", "OPERATOR");
    const vendor = await mk("svc-vendor@test", "Vendor User", "VENDOR", vendorParty.id);
    void admin;

    const create = (body: Record<string, unknown>, user: SessionUser = staff) => call(svc.createServiceCall(body, user));
    const act = (id: number, action: string, body: Record<string, unknown> = {}, user: SessionUser = staff) => call(svc.serviceCallAction(id, action, body, user));
    const tx = <T>(fn: (t: typeof prisma) => Promise<T>) => call(prisma.$transaction((t) => fn(t as typeof prisma), { timeout: 30_000 }));
    const callRow = (id: number) => prisma.serviceCall.findUniqueOrThrow({ where: { id } });

    // ── route permissions (deny by default, read vs write, billing roles) ──
    assert.equal(authorizeRoute("GET", ["service-calls"], vendor)?.status, 403, "vendors never see service calls");
    assert.equal(authorizeRoute("GET", ["service-calls"], op), null, "operators read service calls");
    assert.equal(authorizeRoute("POST", ["service-calls"], pe)?.status, 403, "read-only roles cannot log calls");
    assert.equal(authorizeRoute("POST", ["service-calls", "1", "assign"], pe)?.status, 403);
    assert.equal(authorizeRoute("POST", ["service-calls", "1", "resolve"], pe), null, "engineers reach the handler; it checks the assignment");
    assert.equal(authorizeRoute("POST", ["service-calls", "1", "spares", "issue"], pe)?.status, 403, "issuing from stores is desk work");
    assert.equal(authorizeRoute("POST", ["service-calls", "1", "bill"], staff), null);
    assert.equal(authorizeRoute("POST", ["service-calls", "1", "bill"], pe)?.status, 403);
    assert.equal(authorizeRoute("POST", ["service-calls", "1", "unknown"], staff)?.status, 404, "undeclared routes are denied");
    assert.equal(authorizeRoute("DELETE", ["service-contracts", "1"], op)?.status, 403);
    assert.equal(serviceCallsExt.name, "service-calls");

    // ── validation ──
    rejected(await create({ issue: "Pump is leaking badly" }), 422, /customer/);
    rejected(await create({ partyId: vendorParty.id, issue: "Pump is leaking badly" }), 422, /supplier/);
    rejected(await create({ partyId: gear.id, issue: "bad" }), 422, /at least 5/);
    rejected(await create({ partyId: gear.id, issue: "Gearbox noise", contactPhone: "12345" }), 422, /phone/);
    rejected(await create({ partyId: gear.id, issue: "Gearbox noise", callType: "WARRANTY" }), 422, /warranty claim needs/);
    rejected(await create({ partyId: gear.id, issue: "Gearbox noise", openedAt: istLocalInput(new Date(Date.now() + 86_400_000)) }), 422, /future/);
    rejected(await create({ partyId: gear.id, issue: "Gearbox noise", itemId: fieldService.id }), 422, /service item/);
    rejected(await create({ partyId: gear.id, issue: "Gearbox noise", serialNo: "PMP-001", itemId: bolt.id }), 422, /recorded against FG-PUMP/);
    rejected(await create({ partyId: gear.id, issue: "Gearbox noise" }, pe), 403);

    // ── contract (party-wide AMC for Pump Works) ──
    const amc = ok(await call(svc.createContract({ partyId: pump.id, contractType: "AMC", startDate: iso(-100), endDate: iso(20), visitsIncluded: 4, value: 24000 }, staff)));
    assert.match(amc.number, /^AMC-\d{2}-00001$/);
    rejected(await call(svc.createContract({ partyId: pump.id, contractType: "AMC", startDate: iso(-10), endDate: iso(300) }, staff)), 409, /already covers/);
    rejected(await call(svc.createContract({ partyId: pump.id, contractType: "AMC", startDate: iso(10), endDate: iso(5) }, staff)), 422, /before the start/);
    rejected(await call(svc.createContract({ partyId: pump.id, contractType: "CAMC", startDate: iso(0) }, pe)), 403);

    // ── 1. warranty claim, serial typed in lower case, urgent ──
    const before = Date.now();
    const c1 = ok(await create({ partyId: pump.id, serialNo: "pmp-001", callType: "WARRANTY", priority: "URGENT", issue: "Seal leaking at the shaft", source: "PHONE" }));
    assert.match(c1.number, /^SC-\d{2}-00001$/);
    let r = await callRow(c1.id);
    assert.equal(r.status, "OPEN");
    assert.equal(r.serialNo, "PMP-001");
    assert.equal(r.itemId, product.id, "product filled from the serial");
    assert.ok(r.serialId);
    assert.equal(r.underWarranty, true);
    assert.equal(r.isChargeable, false, "warranty work is free");
    assert.equal(r.contactName, "R. Kulkarni");
    assert.equal(r.contactPhone, "9822012345");
    assert.equal(r.siteAddress, "Pump Works Unit 2, Gate 4, MIDC, Chakan, 410501", "site defaults to the ship-to address");
    assert.ok(r.slaDueAt && Math.abs(r.slaDueAt.getTime() - r.openedAt.getTime() - SLA_HOURS.URGENT * 3_600_000) < 1000);
    assert.ok(r.openedAt.getTime() >= before - 1000);
    assert.ok((await prisma.notification.count({ where: { title: { contains: "Urgent service call" } } })) >= 1, "urgent calls alert the managers");

    // ── 2. expired warranty, covered by the party AMC: labour free, spares billed ──
    const c2 = ok(await create({ partyId: pump.id, itemId: product.id, serialNo: "PMP-002", issue: "Vibration at high flow" }));
    r = await callRow(c2.id);
    assert.equal(r.contractId, amc.id);
    assert.equal(r.underWarranty, false);
    assert.equal(r.isChargeable, false);

    // ── 3. no cover: chargeable, assigned at creation ──
    // Logged yesterday morning, so the visits below (today from 00:00) start after the call was logged.
    const c3 = ok(await create({ partyId: gear.id, issue: "Gearbox noise after overhaul", serviceCharge: 1500, priority: "HIGH", openedAt: `${iso(-1)}T09:00` }));
    r = await callRow(c3.id);
    assert.equal(r.isChargeable, true);
    assert.equal(Number(r.serviceCharge), 1500);
    assert.equal(r.contactPhone, "0253-2345678");

    // ── assign + notification ──
    rejected(await act(c3.id, "assign", { assignedToId: vendor.id }), 422, /cannot see service calls/);
    rejected(await act(c3.id, "assign", { assignedToId: pe.id }, pe), 403);
    ok(await act(c3.id, "assign", { assignedToId: pe.id }));
    r = await callRow(c3.id);
    assert.equal(r.status, "ASSIGNED");
    assert.equal(r.assignedToId, pe.id);
    const note = await prisma.notification.findFirst({ where: { userId: pe.id, type: "ASSIGNMENT" } });
    assert.ok(note);
    assert.equal(note.link, `/service-calls/${c3.id}`);
    rejected(await act(c3.id, "assign", { assignedToId: pe.id }), 409, /already assigned/);

    // ── row-level check: only the assigned engineer (or the desk) ──
    rejected(await act(c3.id, "start", {}, pe2), 403, /Rahul Engineer/);
    rejected(await act(c3.id, "start", {}, op), 403);
    rejected(await act(c1.id, "start", {}, pe), 403, /until it is assigned to you/);
    ok(await act(c3.id, "start", {}, pe));
    assert.equal((await callRow(c3.id)).status, "IN_PROGRESS");
    rejected(await act(c3.id, "start", {}, pe), 409);

    // ── visits ──
    const visit = (body: Record<string, unknown>, user: SessionUser = pe) => tx((t) => svc.addVisitTx(t, c3.id, body, user));
    rejected(await visit({ visitDate: iso(0), startTime: "12:00", endTime: "10:00", workDone: "Checked oil" }), 422, /after the start/);
    rejected(await visit({ visitDate: iso(1), workDone: "Checked oil" }), 422, /future/);
    rejected(await visit({ visitDate: iso(0), workDone: "x" }), 422, /work done/);
    rejected(await visit({ visitDate: iso(0), workDone: "Checked oil", engineerName: "Outside Tech" }), 403);
    rejected(await visit({ visitDate: iso(0), workDone: "Checked oil" }, pe2), 403);
    const v1 = ok(await visit({ visitDate: iso(0), startTime: "00:00", endTime: "00:30", workDone: "Inspected gearbox, found worn bearing" }));
    assert.equal(v1.hours, 0.5);
    ok(await visit({ visitDate: iso(0), hours: 2, workDone: "Replaced bearing and seal", nextAction: "Trial run" }));
    const visits = await prisma.serviceVisit.findMany({ where: { callId: c3.id } });
    assert.equal(visits.length, 2);
    assert.ok(visits.every((x) => x.engineerId === pe.id), "an engineer logs their own visits");

    // ── spares: request (engineer), price (desk), issue with the stock guard, return ──
    const addSpare = (body: Record<string, unknown>, user: SessionUser = pe) => tx((t) => svc.addSpareTx(t, c3.id, body, user));
    rejected(await addSpare({ itemId: bolt.id, qty: 8, rate: 1 }), 403, /service desk/);
    rejected(await addSpare({ itemId: fieldService.id, qty: 1 }), 422, /service item/);
    rejected(await addSpare({ itemId: bolt.id, qty: 0 }), 422, /greater than zero/);
    const boltLine = ok(await addSpare({ itemId: bolt.id, qty: 8 }));
    assert.equal(boltLine.rate, 25, "rate defaults to the sale rate");
    assert.equal(boltLine.isChargeable, true, "no cover → spares chargeable");
    const sealLine = ok(await addSpare({ itemId: seal.id, qty: 10, isChargeable: false }, staff));
    const issue = (body: Record<string, unknown>, user: SessionUser = staff) => tx((t) => svc.issueSparesTx(t, c3.id, body, user));
    rejected(await issue({ warehouseId: main.id }, pe), 403);
    rejected(await issue({ warehouseId: bay.id }), 422, /bay/);
    rejected(await issue({ warehouseId: main.id }), 409, /Insufficient stock for SP-SEAL: available 5, requested out 10/);
    assert.equal(await currentBalance(bolt.id, main.id, prisma), 100, "a failed issue posts nothing");
    assert.equal(await prisma.serviceSparePart.count({ where: { callId: c3.id, issuedAt: { not: null } } }), 0);
    ok(await call(svc.updateSpare(c3.id, sealLine.id, { qty: 2 }, pe)));
    const issued = ok(await issue({ warehouseId: main.id }));
    assert.equal(issued.issued.length, 2);
    assert.equal(issued.cost, 8 * 18 + 2 * 900);
    assert.equal(await currentBalance(bolt.id, main.id, prisma), 92);
    assert.equal(await currentBalance(seal.id, main.id, prisma), 3);
    const ledger = await prisma.stockLedger.findMany({ where: { refType: "SVC", refId: c3.id } });
    assert.equal(ledger.length, 2);
    assert.ok(ledger.every((l) => l.refNo === c3.number && Number(l.qtyOut) > 0));
    const cogs = await prisma.journalEntry.findMany({ where: { narration: { contains: c3.number } }, include: { lines: { include: { account: true } } } });
    assert.equal(cogs.length, 2);
    for (const je of cogs) {
      assert.equal(Number(je.totalDebit), Number(je.totalCredit));
      assert.ok(je.lines.some((l) => l.account.code === "5050" && Number(l.debit) > 0), "Dr cost of goods sold");
      assert.ok(je.lines.some((l) => l.account.code === "1300" && Number(l.credit) > 0), "Cr stock");
    }
    rejected(await issue({ warehouseId: main.id }), 409, /No spares are waiting/);
    rejected(await call(svc.updateSpare(c3.id, boltLine.id, { qty: 9 }, staff)), 409, /return it/);
    rejected(await call(svc.deleteSpare(c3.id, boltLine.id, staff)), 409, /return it to stores/);
    rejected(await tx((t) => svc.returnSpareTx(t, c3.id, sealLine.id, {}, pe)), 403);
    const back = ok(await tx((t) => svc.returnSpareTx(t, c3.id, sealLine.id, { reason: "Not needed" }, staff)));
    assert.equal(back.value, 1800, "the return reverses exactly the cost booked at issue");
    assert.equal(await currentBalance(seal.id, main.id, prisma), 5);
    assert.equal(await prisma.stockLedger.count({ where: { refType: "SVC_RETURN", refId: c3.id } }), 1);
    ok(await call(svc.deleteSpare(c3.id, sealLine.id, pe)));
    rejected(await act(c3.id, "cancel", { reason: "Customer withdrew" }), 409, /Return the issued spares/);

    // ── hold / resume / resolve ──
    rejected(await act(c3.id, "hold", { reason: "no" }, pe), 422, /reason/);
    ok(await act(c3.id, "hold", { reason: "Waiting for shutdown permit" }, pe));
    assert.equal((await callRow(c3.id)).holdReason, "Waiting for shutdown permit");
    rejected(await act(c3.id, "resolve", { resolution: "Bearing replaced", rootCause: "Wear" }, pe), 409, /Resume/);
    ok(await act(c3.id, "resume", {}, pe));
    r = await callRow(c3.id);
    assert.equal(r.status, "IN_PROGRESS");
    assert.equal(r.holdReason, null);
    rejected(await act(c3.id, "resolve", { resolution: "Bearing replaced" }, pe), 422, /root cause/);
    rejected(await act(c3.id, "resolve", { resolution: "Bearing replaced", rootCause: "Wear", serviceCharge: 1 }, pe), 403, /service desk/);
    ok(await act(c3.id, "resolve", { resolution: "Bearing and oil seal replaced, trial run OK", rootCause: "Bearing wear (lubrication)" }, pe));
    r = await callRow(c3.id);
    assert.equal(r.status, "RESOLVED");
    assert.ok(r.resolvedAt);
    assert.ok(await prisma.notification.findFirst({ where: { userId: staff.id, title: { contains: "resolved" } } }), "the desk is told");

    // ── close needs billing first; billing creates a DRAFT invoice ──
    rejected(await act(c3.id, "close", { customerSignOffName: "S. Patil" }, pe), 409, /Bill the chargeable service \(₹1,700.00\)/);
    rejected(await act(c3.id, "cancel", { reason: "Customer withdrew" }), 409, /cannot be cancelled/);
    rejected(await act(c3.id, "bill", {}, pe), 403);
    const loaded = await svc.loadServiceCall(c3.id);
    assert.ok(loaded);
    const preview = svc.billingPreview(loaded);
    assert.equal(preview.total, 1700);
    assert.equal(preview.hours, 2.5);
    const bill = ok(await act(c3.id, "bill", { date: todayISO() }));
    const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: bill.invoiceId }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.equal(inv.status, "DRAFT");
    assert.equal(inv.partyId, gear.id);
    assert.equal(Number(inv.subtotal), 1700);
    assert.equal(Number(inv.total), 2006, "18% GST, intra-state");
    assert.equal(inv.lines.length, 2);
    assert.equal(inv.lines[0].itemId, fieldService.id);
    assert.match(inv.lines[0].description ?? "", /Service charges — SC-\d{2}-00003 \(2 visits, 2\.5 h\)/);
    assert.equal(Number(inv.lines[0].rate), 1500);
    assert.equal(inv.lines[1].itemId, bolt.id);
    assert.equal(Number(inv.lines[1].qty), 8);
    assert.match(inv.notes ?? "", /Against service call SC-\d{2}-00003/);
    assert.ok(inv.dueDate, "due date from the customer's credit days");
    assert.equal((await callRow(c3.id)).invoiceId, inv.id);
    rejected(await act(c3.id, "bill", {}), 409, /already billed/);
    assert.equal((await svc.serviceSpareQtyByInvoice(inv.id)).get(bolt.id), 8, "spares billed on the invoice count as already shipped");
    rejected(await tx((t) => svc.returnSpareTx(t, c3.id, boltLine.id, {}, staff)), 409, /credit note/);
    rejected(await act(c3.id, "close", { customerSignOffName: "S. Patil", rating: 6 }, pe), 422, /1 to 5/);
    rejected(await act(c3.id, "close", { customerSignOffName: "" }, pe), 422, /signed off/);
    ok(await act(c3.id, "close", { customerSignOffName: "S. Patil", rating: 5, feedback: "Quick response" }, pe));
    r = await callRow(c3.id);
    assert.equal(r.status, "CLOSED");
    assert.equal(r.rating, 5);
    assert.ok(r.closedAt);
    rejected(await tx((t) => svc.addSpareTx(t, c3.id, { itemId: bolt.id, qty: 1 }, staff)), 409, /closed call cannot be changed/);

    // ── reopen: the desk only once closed; fresh SLA clock; history kept ──
    rejected(await act(c3.id, "reopen", { reason: "Noise is back after a week" }, pe), 403, /service desk/);
    ok(await act(c3.id, "reopen", { reason: "Noise is back after a week" }));
    r = await callRow(c3.id);
    assert.equal(r.status, "REOPENED");
    assert.equal(r.resolution, null);
    assert.equal(r.rating, null);
    assert.match(r.issue, /Reopened on .*Noise is back after a week \(previous resolution: Bearing and oil seal replaced/);
    assert.ok(r.slaDueAt && r.slaDueAt.getTime() > Date.now() + 23 * 3_600_000, "SLA restarts from the reopen");
    assert.equal(r.invoiceId, inv.id, "the bill stays with the call");

    // ── covered call: spares default to chargeable on AMC, labour free; free call closes without billing ──
    ok(await act(c2.id, "assign", { assignedToId: pe.id }));
    const amcSpare = ok(await tx((t) => svc.addSpareTx(t, c2.id, { itemId: bolt.id, qty: 4 }, pe)));
    assert.equal(amcSpare.isChargeable, true, "AMC covers labour only");
    ok(await call(svc.deleteSpare(c2.id, amcSpare.id, pe)));
    ok(await tx((t) => svc.addVisitTx(t, c2.id, { visitDate: iso(0), workDone: "Re-aligned coupling" }, pe)));
    assert.equal((await callRow(c2.id)).status, "IN_PROGRESS", "the first visit starts the work");
    ok(await act(c2.id, "resolve", { resolution: "Coupling re-aligned, vibration within limits", rootCause: "Misalignment" }, pe));
    ok(await act(c2.id, "close", { customerSignOffName: "R. Kulkarni", rating: 4 }, pe));
    assert.equal((await callRow(c2.id)).status, "CLOSED");

    // ── cancel ──
    rejected(await act(c1.id, "cancel", { reason: "dup" }), 422, /reason/);
    rejected(await act(c1.id, "cancel", { reason: "Duplicate of another call" }, pe), 403);
    ok(await act(c1.id, "cancel", { reason: "Duplicate of another call" }));
    assert.equal((await callRow(c1.id)).status, "CANCELLED");
    rejected(await act(c1.id, "assign", { assignedToId: pe.id }), 409);

    // ── edit: desk only, priority change moves the SLA, billed charges frozen ──
    const c4 = ok(await create({ partyId: gear.id, issue: "Oil leak at drain plug", priority: "LOW" }));
    const c4Before = await callRow(c4.id);
    rejected(await call(svc.updateServiceCall(c4.id, { priority: "URGENT" }, pe)), 403);
    ok(await call(svc.updateServiceCall(c4.id, { priority: "URGENT", contactName: "Store keeper" }, staff)));
    const c4After = await callRow(c4.id);
    assert.equal(c4After.contactName, "Store keeper");
    assert.equal(c4After.slaDueAt?.getTime(), (c4Before.openedAt.getTime() + 4 * 3_600_000));
    rejected(await call(svc.updateServiceCall(c3.id, { serviceCharge: 999 }, staff)), 409, /billed on/);

    // ── list, KPIs and the view model ──
    const rows = await svc.serviceCallRows({});
    assert.equal(rows.length, 4);
    const mine = await svc.serviceCallRows({ assignedToId: pe.id });
    assert.deepEqual(mine.map((x) => x.number).sort(), [c2.number, c3.number].sort());
    const kpis = await svc.serviceCallKpis();
    assert.equal(kpis.open, 2, "reopened + new call");
    assert.equal(kpis.resolvedThisMonth, 1, "the closed AMC call (the reopened one no longer counts)");
    const full = await svc.loadServiceCall(c3.id);
    assert.ok(full);
    const view = svc.serviceCallView(full, pe);
    assert.equal(view.actions.assign.shown, false);
    assert.equal(view.actions.resolve.shown, true);
    const timeline = await svc.serviceCallTimeline(full);
    for (const action of ["CREATE", "ASSIGN", "START", "HOLD", "RESUME", "RESOLVE", "ISSUE", "RETURN", "BILL", "CLOSE", "REOPEN"]) {
      assert.ok(timeline.some((e) => e.action === action), `timeline has ${action}`);
    }
    assert.equal(timeline.filter((e) => e.action === "VISIT").length, 2, "visits come from the visit records");

    // ── contracts: renew, bill, cancel, delete ──
    const renewed = ok(await call(svc.contractAction(amc.id, "renew", {}, staff)));
    const next = await prisma.serviceContract.findUniqueOrThrow({ where: { id: renewed.id } });
    assert.equal(next.startDate.toISOString().slice(0, 10), iso(21), "starts the day after the old end");
    assert.equal(Number(next.value), 24000);
    assert.match(next.notes ?? "", /Renewal of AMC-/);
    rejected(await call(svc.contractAction(amc.id, "renew", {}, staff)), 409, /already renewed/);
    const amcBill = ok(await call(svc.contractAction(amc.id, "bill", {}, staff)));
    const amcInv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: amcBill.invoiceId }, include: { lines: true } });
    assert.equal(Number(amcInv.subtotal), 24000);
    assert.equal(amcInv.lines[0].itemId, fieldService.id, "the only active service item");
    rejected(await call(svc.contractAction(amc.id, "bill", {}, staff)), 409, /already billed/);
    rejected(await call(svc.contractAction(amc.id, "bill", {}, pe)), 403);
    rejected(await call(svc.deleteContract(amc.id, staff)), 409, /cancel it instead/);
    rejected(await call(svc.contractAction(renewed.id, "cancel", { reason: "x" }, staff)), 422, /reason/);
    ok(await call(svc.contractAction(renewed.id, "cancel", { reason: "Customer will not renew" }, staff)));
    assert.equal((await prisma.serviceContract.findUniqueOrThrow({ where: { id: renewed.id } })).status, "CANCELLED");
    const contractList = await svc.contractRows({});
    const first = contractList.find((x) => x.id === amc.id);
    assert.equal(first?.display, "EXPIRING", "ends within 30 days");
    assert.equal(first?.visitsUsed, 1, "visits on calls under the contract");

    // ── the billed spares already left stores on the call: once the invoice is issued, neither a new
    //    dispatch challan nor a draft one can ship them (and post their stock-out and cost) again ──
    await prisma.salesInvoice.update({ where: { id: inv.id }, data: { status: "ISSUED" } });
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    rejected(
      await call(createDoc("dispatch", { partyId: gear.id, invoiceId: inv.id, warehouseId: main.id, lines: [{ itemId: bolt.id, qty: 1 }] }, staff)),
      400, /already dispatched 8, requested 1 \(8 issued from stores on its service call\)/,
    );
    const draftDc = await prisma.dispatchChallan.create({
      data: { number: "DC-SVC-1", date: day(0), partyId: gear.id, invoiceId: inv.id, warehouseId: main.id, lines: { create: [{ itemId: bolt.id, qty: 8 }] } },
    });
    rejected(await call(runAction("dispatch", draftDc.id, "dispatch", undefined, {}, staff)), 422, /issued from stores on its service call/);
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: draftDc.id } })).status, "DRAFT");
    assert.equal(await prisma.stockLedger.count({ where: { refType: "DISPATCH" } }), 0, "no second stock-out");

    // ── ledger stays balanced and every mutation is audited ──
    const totals = await prisma.journalLine.aggregate({ _sum: { debit: true, credit: true } });
    assert.equal(Number(totals._sum.debit), Number(totals._sum.credit));
    assert.ok((await prisma.auditLog.count({ where: { entity: "ServiceContract" } })) >= 5);
    assert.equal(await currentBalance(bolt.id, main.id, prisma), 92, "8 bolts left with the customer");
  } finally {
    await db.cleanup();
  }
});
