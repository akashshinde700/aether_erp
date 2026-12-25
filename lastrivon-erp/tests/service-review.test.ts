import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// Regression tests for the service-call review fixes: close with spares waiting for stores, issue lines
// without a store, billed-call edits, desk-only form lookups, upcoming contracts in the form, cancelled
// invoices in the list, the to-bill query, lot-aware returns, cost reversal, visit times, contract edits
// that would drop logged calls, and the contract list cap.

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

it("service calls review: stock, billing, permission and contract regressions", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const svc = await import("../src/server/api/serviceCalls");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { currentBalance, postMovement } = await import("../src/lib/stock");
    const { businessDay } = await import("../src/lib/format");
    const { SVC_NARRATION } = await import("../src/components/service/meta");

    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1300", "Stock", "ASSET"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
      ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"], ["5000", "Expenses", "EXPENSE"], ["5050", "Cost of goods sold", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "Review Service Co", gstin: "27AAAAA0000A1Z5", stateCode: 27, addressLine: "Plot 9", city: "Pune" } });
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const rm = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } });
    const pumpWorks = await prisma.party.create({ data: { code: "C-1", name: "Pump Works", type: "CUSTOMER", stateCode: 27, city: "Pimpri", creditDays: 15 } });
    const gearCo = await prisma.party.create({ data: { code: "C-2", name: "Gear Co", type: "CUSTOMER", stateCode: 27, city: "Nashik" } });
    const valveCo = await prisma.party.create({ data: { code: "C-3", name: "Valve Co", type: "CUSTOMER", stateCode: 27, city: "Satara" } });
    const bolt = await prisma.item.create({ data: { code: "SP-BOLT", name: "Stud bolt M16", type: "CONSUMABLE", uomId: nos.id, gstRate: 18, purchaseRate: 18, saleRate: 25 } });
    const seal = await prisma.item.create({ data: { code: "SP-SEAL", name: "Mechanical seal", type: "CONSUMABLE", uomId: nos.id, gstRate: 18, purchaseRate: 900, saleRate: 1400 } });
    const gasket = await prisma.item.create({ data: { code: "SP-GASKET", name: "Spiral wound gasket", type: "CONSUMABLE", uomId: nos.id, gstRate: 18, purchaseRate: 50, saleRate: 90, lotTracked: true } });
    await prisma.item.create({ data: { code: "SRV-FIELD-SERVICE", name: "Field service charges", type: "SERVICE", gstRate: 18, hsnCode: "998719", saleRate: 800 } });
    const past = new Date(businessDay().getTime() - 120 * 86_400_000);
    await postMovement({ itemId: bolt.id, warehouseId: main.id, date: past, refType: "OPENING", qtyIn: 100 }, prisma);
    await postMovement({ itemId: bolt.id, warehouseId: rm.id, date: past, refType: "OPENING", qtyIn: 20 }, prisma);
    await postMovement({ itemId: seal.id, warehouseId: main.id, date: past, refType: "OPENING", qtyIn: 5 }, prisma);
    await postMovement({ itemId: gasket.id, warehouseId: main.id, date: past, refType: "OPENING", qtyIn: 10 }, prisma);
    const day = (n: number) => new Date(businessDay().getTime() + n * 86_400_000);
    const iso = (n: number) => day(n).toISOString().slice(0, 10);

    const mk = async (email: string, name: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name, role, passwordHash: "x" }, select: { id: true, email: true, name: true, role: true } });
      return { id: u.id, email: u.email, name: u.name, role: u.role };
    };
    const staff = await mk("rev-staff@test", "Review Desk", "STAFF");
    const pe = await mk("rev-pe@test", "Review Engineer", "PROJECT_ENGINEER");
    const op = await mk("rev-op@test", "Review Operator", "OPERATOR");

    const create = (body: Record<string, unknown>) => call(svc.createServiceCall(body, staff));
    const act = (id: number, action: string, body: Record<string, unknown> = {}, user: SessionUser = staff) => call(svc.serviceCallAction(id, action, body, user));
    const tx = <T>(fn: (t: typeof prisma) => Promise<T>) => call(prisma.$transaction((t) => fn(t as typeof prisma), { timeout: 30_000 }));
    const addSpare = (callId: number, body: Record<string, unknown>) => tx((t) => svc.addSpareTx(t, callId, body, staff));
    const issue = (callId: number, body: Record<string, unknown>) => tx((t) => svc.issueSparesTx(t, callId, body, staff));
    const giveBack = (callId: number, partId: number) => tx((t) => svc.returnSpareTx(t, callId, partId, { reason: "Not used" }, staff));
    const resolveBody = { resolution: "Fixed on site and tested", rootCause: "Wear and tear" };
    const callRow = (id: number) => prisma.serviceCall.findUniqueOrThrow({ where: { id } });

    // ── the form lookups are desk-only (any customer's contacts / serials / contracts, user e-mails) ──
    assert.equal(authorizeRoute("GET", ["service-calls", "context"], pe)?.status, 403);
    assert.equal(authorizeRoute("GET", ["service-calls", "engineers"], op)?.status, 403);
    assert.equal(authorizeRoute("GET", ["service-calls", "context"], staff), null);
    assert.equal(authorizeRoute("GET", ["service-calls", "engineers"], staff), null);
    assert.equal(authorizeRoute("GET", ["service-calls", "service-items"], pe), null);
    assert.equal(authorizeRoute("GET", ["service-calls", "1"], pe), null, "engineers still read the calls");

    // ── a call cannot be closed while a spare line still waits for stores ──
    const free = ok(await create({ partyId: gearCo.id, issue: "Coupling guard rattles", isChargeable: false, assignedToId: pe.id }));
    const waitingLine = ok(await addSpare(free.id, { itemId: bolt.id, qty: 2, isChargeable: false }));
    ok(await act(free.id, "resolve", resolveBody, pe));
    rejected(await act(free.id, "close", { customerSignOffName: "S. Rao" }, pe), 409, /Issue or remove the 1 spare line waiting for stores/);
    const loadedFree = await svc.loadServiceCall(free.id);
    assert.ok(loadedFree);
    assert.match(svc.serviceCallView(loadedFree, pe).actions.close.reason ?? "", /waiting for stores/, "the close button explains why it is disabled");
    ok(await call(svc.deleteSpare(free.id, waitingLine.id, pe)));
    ok(await act(free.id, "close", { customerSignOffName: "S. Rao", rating: 4 }, pe));
    assert.equal((await callRow(free.id)).status, "CLOSED");

    // ── issue: a listed line without a store is never skipped silently ──
    const parts = ok(await create({ partyId: gearCo.id, issue: "Pump base bolts loose", isChargeable: false, assignedToId: pe.id }));
    const boltLine = ok(await addSpare(parts.id, { itemId: bolt.id, qty: 3, warehouseId: rm.id, isChargeable: false }));
    const sealLine = ok(await addSpare(parts.id, { itemId: seal.id, qty: 1, isChargeable: false }));
    const laterLine = ok(await addSpare(parts.id, { itemId: bolt.id, qty: 1, isChargeable: false }));
    rejected(await issue(parts.id, { lines: [{ partId: boltLine.id, warehouseId: main.id }, { partId: sealLine.id, warehouseId: null }] }), 422, /Pick the store to issue SP-SEAL/);
    assert.equal(await prisma.serviceSparePart.count({ where: { callId: parts.id, issuedAt: { not: null } } }), 0, "a refused issue posts nothing");
    assert.equal(await currentBalance(bolt.id, main.id, prisma), 100);
    const issued = ok(await issue(parts.id, { warehouseId: main.id, lines: [{ partId: boltLine.id, warehouseId: main.id }, { partId: sealLine.id, warehouseId: null }] }));
    assert.deepEqual(issued.issued.map((x: Json) => x.id).sort(), [boltLine.id, sealLine.id].sort(), "both listed lines are issued");
    assert.deepEqual(issued.issued.map((x: Json) => x.warehouse).sort(), ["WH-MAIN", "WH-MAIN"], "the line's pick wins; the body's store fills the gap");
    assert.equal(await currentBalance(bolt.id, rm.id, prisma), 20, "the line's own store was overridden by the pick");
    assert.equal(await currentBalance(seal.id, main.id, prisma), 4);
    assert.equal((await prisma.serviceSparePart.findUniqueOrThrow({ where: { id: laterLine.id } })).issuedAt, null, "an unlisted line keeps waiting");

    // ── editing a billed call: a re-check of the cover keeps the invoiced charges ──
    const billedCall = ok(await create({ partyId: pumpWorks.id, issue: "Gland leak on the main pump", serviceCharge: 1000, assignedToId: pe.id, openedAt: `${iso(-1)}T10:00` }));
    assert.equal((await callRow(billedCall.id)).isChargeable, true, "no cover yet");
    ok(await act(billedCall.id, "resolve", resolveBody, pe));
    const bill = ok(await act(billedCall.id, "bill", {}));
    assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: bill.invoiceId } })).status, "DRAFT");
    const amc = ok(await call(svc.createContract({ partyId: pumpWorks.id, contractType: "AMC", startDate: iso(-30), endDate: iso(300), value: 12000 }, staff)));
    ok(await call(svc.updateServiceCall(billedCall.id, { recheckCoverage: true }, staff)));
    let row = await callRow(billedCall.id);
    assert.equal(row.contractId, amc.id, "the cover found is recorded");
    assert.equal(row.isChargeable, true, "the billed charges stay as invoiced");
    assert.equal(Number(row.serviceCharge), 1000);
    rejected(await call(svc.updateServiceCall(billedCall.id, { recheckCoverage: true, isChargeable: false }, staff)), 409, /billed on/);

    // An unbilled call: explicit chargeability is kept; an omitted one follows a re-checked cover.
    const covered = ok(await create({ partyId: pumpWorks.id, issue: "Noise from the motor end", assignedToId: pe.id }));
    assert.equal((await callRow(covered.id)).isChargeable, false, "covered by the AMC");
    ok(await call(svc.updateServiceCall(covered.id, { isChargeable: true, serviceCharge: 750 }, staff)));
    ok(await call(svc.updateServiceCall(covered.id, { recheckCoverage: true, isChargeable: true }, staff)));
    assert.equal((await callRow(covered.id)).isChargeable, true, "the desk's override survives a re-check");
    ok(await call(svc.updateServiceCall(covered.id, { contactName: "Shift engineer" }, staff)));
    assert.equal((await callRow(covered.id)).isChargeable, true, "an unrelated edit keeps it");
    ok(await call(svc.updateServiceCall(covered.id, { recheckCoverage: true }, staff)));
    row = await callRow(covered.id);
    assert.equal(row.isChargeable, false, "omitted: the cover decides again");
    assert.equal(Number(row.serviceCharge), 0);

    // ── the call form only offers contracts running on the call date ──
    const running = ok(await call(svc.createContract({ partyId: valveCo.id, contractType: "AMC", startDate: iso(-5), endDate: iso(100) }, staff)));
    const upcoming = ok(await call(svc.createContract({ partyId: valveCo.id, contractType: "CAMC", startDate: iso(10), endDate: iso(375) }, staff)));
    const ctx = await svc.serviceCallContext(new URLSearchParams({ partyId: String(valveCo.id) })) as { contracts: { id: number }[] };
    assert.deepEqual(ctx.contracts.map((c) => c.id), [running.id], "the renewal that starts later is not offered");
    rejected(await create({ partyId: valveCo.id, issue: "Valve passing", contractId: upcoming.id }), 422, /does not cover/);

    // ── a cancelled invoice no longer bills the call; free calls stay out of the to-bill query ──
    await prisma.salesInvoice.update({ where: { id: bill.invoiceId }, data: { status: "CANCELLED" } });
    const toBill = await svc.serviceCallRows({ status: "TO_BILL" });
    assert.deepEqual(toBill.map((r) => r.id), [billedCall.id]);
    assert.equal(toBill[0].invoiceNumber, "", "the cancelled invoice number is not shown as the bill");
    assert.equal(toBill[0].billed, false);
    assert.equal(toBill[0].toBill, true);
    const capped = await svc.serviceCallRows({ status: "TO_BILL", limit: 1 });
    assert.deepEqual(capped.map((r) => r.id), [billedCall.id], "a newer free closed call does not use up the limit");
    const kpis = await svc.serviceCallKpis();
    assert.equal(kpis.toBillCount, 1);
    assert.equal(kpis.toBillAmount, 1000);

    // ── returns: what stays issued keeps its lots; lots allocated beyond that go back with the spare ──
    // (serial-tracked spares and roles without lot write keep the 409: tests/r2-service-lots.test.ts)
    const lotted = ok(await create({ partyId: gearCo.id, issue: "Flange joint weeping", isChargeable: false, assignedToId: pe.id }));
    const g1 = ok(await addSpare(lotted.id, { itemId: gasket.id, qty: 2, warehouseId: main.id, isChargeable: false }));
    const g2 = ok(await addSpare(lotted.id, { itemId: gasket.id, qty: 3, warehouseId: main.id, isChargeable: false }));
    const gIssue = ok(await issue(lotted.id, {}));
    assert.equal(gIssue.lotsToAllocate, true);
    const lot = await prisma.inventoryLot.create({ data: { lotNo: "GSK-L1", itemId: gasket.id, warehouseId: main.id, qtyReceived: 10, qtyAvailable: 7, sourceType: "OPENING" } });
    await prisma.lotMovement.create({ data: { itemId: gasket.id, lotId: lot.id, warehouseId: main.id, date: past, refType: "OPENING", refNo: "OPENING", qtyIn: 10 } });
    await prisma.lotMovement.create({ data: { itemId: gasket.id, lotId: lot.id, warehouseId: main.id, date: businessDay(), refType: "SERVICE", refId: lotted.id, refNo: lotted.number, qtyOut: 3 } });
    assert.deepEqual(ok(await giveBack(lotted.id, g1.id)).lotsReturned, [], "3 allocated and 3 still issued: the lot keeps them");
    assert.equal(await currentBalance(gasket.id, main.id, prisma), 7, "2 back, 3 still with the call");
    const gBack = ok(await giveBack(lotted.id, g2.id));
    assert.deepEqual(gBack.lotsReturned, [{ lotId: lot.id, lotNo: "GSK-L1", qty: 3 }], "nothing stays issued: the 3 go back to the lot");
    assert.equal(Number((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lot.id } })).qtyAvailable), 10);
    assert.equal(await currentBalance(gasket.id, main.id, prisma), 10);

    // ── returns reverse what the latest issue posted, not an older issue that was already reversed ──
    const valued = ok(await create({ partyId: gearCo.id, issue: "Seal face damaged", isChargeable: false, assignedToId: pe.id }));
    const s1 = ok(await addSpare(valued.id, { itemId: seal.id, qty: 1, warehouseId: main.id, isChargeable: false }));
    assert.equal(ok(await issue(valued.id, {})).cost, 900);
    assert.equal(ok(await giveBack(valued.id, s1.id)).value, 900);
    await prisma.item.update({ where: { id: seal.id }, data: { purchaseRate: 0 } });
    assert.equal(ok(await issue(valued.id, {})).cost, 0, "no valuation: the re-issue books no cost");
    assert.equal(ok(await giveBack(valued.id, s1.id)).value, 0, "so its return reverses nothing");
    assert.equal(await prisma.journalEntry.count({ where: { narration: SVC_NARRATION.ret(valued.number, s1.id) } }), 1);
    await prisma.item.update({ where: { id: seal.id }, data: { purchaseRate: 900 } });

    // ── a visit cannot start before the call was logged ──
    const logged = ok(await create({ partyId: gearCo.id, issue: "Pressure gauge stuck", isChargeable: false, assignedToId: pe.id, openedAt: `${iso(-1)}T12:00` }));
    const visit = (body: Record<string, unknown>) => tx((t) => svc.addVisitTx(t, logged.id, body, pe));
    rejected(await visit({ visitDate: iso(-1), startTime: "08:00", endTime: "09:00", workDone: "Replaced the gauge" }), 422, /cannot start before the call was logged/);
    assert.equal(ok(await visit({ visitDate: iso(-1), startTime: "13:00", endTime: "14:30", workDone: "Replaced the gauge" })).hours, 1.5);

    // ── a contract edit may not drop the calls logged under it ──
    const update = (body: Record<string, unknown>) => call(svc.updateContract(amc.id, body, staff));
    rejected(await update({ endDate: iso(-1) }), 409, new RegExp(`${covered.number} .* was logged under ${amc.number} — the new dates or equipment would no longer cover it`));
    rejected(await update({ startDate: iso(0) }), 409, new RegExp(billedCall.number));
    rejected(await update({ contractType: "CAMC" }), 409, /contract type cannot be changed/);
    ok(await update({ endDate: iso(400), notes: "Extended after the review" }));
    assert.equal((await prisma.serviceContract.findUniqueOrThrow({ where: { id: amc.id } })).endDate.toISOString().slice(0, 10), iso(400));

    // ── the contract list keeps the live contracts when the cap is reached ──
    await prisma.serviceContract.createMany({
      data: Array.from({ length: 1000 }, (_, i) => ({
        number: `OLD-${String(i).padStart(4, "0")}`, partyId: gearCo.id, contractType: "AMC" as const, status: "EXPIRED" as const,
        startDate: day(-3000 + i), endDate: day(-2600 + i),
      })),
    });
    const list = await svc.contractRows({});
    assert.equal(list.length, 1000);
    for (const id of [amc.id, running.id, upcoming.id]) assert.ok(list.some((r) => r.id === id), `contract ${id} is listed`);
    assert.ok(list.every((r, i) => i === 0 || list[i - 1].end <= r.end), "soonest-ending first");

    // ── the books stay balanced ──
    const totals = await prisma.journalLine.aggregate({ _sum: { debit: true, credit: true } });
    assert.equal(Number(totals._sum.debit), Number(totals._sum.credit));
  } finally {
    await db.cleanup();
  }
});
