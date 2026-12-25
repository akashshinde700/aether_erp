import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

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
async function rejects(promise: Promise<unknown>, status: number, pattern?: RegExp): Promise<void> {
  await assert.rejects(promise, (e: unknown) => {
    const err = e as { status?: number; message?: string };
    assert.equal(err.status, status, err.message);
    if (pattern) assert.match(String(err.message), pattern);
    return true;
  });
}

type Role = SessionUser["role"];
const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/*
 * Fixture (project A, managed by pe1, pe2 a member; project B, managed by pe3):
 *   material   issue slip IS-1 on JA1: 10 × RM1 @ 100 = 1,000 (projectCosts)
 *   labour     pe1 4 h approved @ 500 = 2,000 (+ 2 h submitted, not cost)
 *   other      expense 300 (+ 54 input GST, not cost)
 *   machine    op1 log 120 min on M1 (500/h) = 1,000 — its 5 h of entries are ignored;
 *              op2 entries 3 h on M2 (no rate → work centre WC1 300/h) = 900;
 *              op3 entry 1 h, no machine / work centre = uncosted (a 0-minute log does not override it);
 *              jobcard-level log 60 min on M3 (200/h, used by no operation) = 200, flagged
 *   subcontract direct bill VB-D1 1,200 less a 200 supplier credit note = 1,000; jobwork bill VB-J1
 *              300 (untagged, through VWO-1 of JA1); 4 accepted-unbilled × 50 = 200 accrued;
 *              stock bill VB-S1 5,000 excluded; draft / cancelled / project-B bills ignored
 *   overhead   10 % × (2,000 + 2,100) = 410
 *   revenue    INV-1 (SO) 10,000 + INV-2 (legacy jobcard JA2) 5,000 − 500 discount − return 1,000
 *              − credit note 500 + debit note 200 = 13,200
 *   commitments PO-A1 6 open × 100 = 600 + VWO-1 10 open × 50 = 500 → 1,100; PO-A2 pending 500 (pipeline)
 */
describe("project costing: cost sheet, profitability and access", () => {
  let db: TestDb;
  let pc: typeof import("../src/server/api/projectCost");
  let lib: typeof import("../src/lib/projectCost");
  const u: Record<"admin" | "mgr" | "pe1" | "pe2" | "pe3" | "staff" | "dh", SessionUser> = {} as never;
  let projectA = 0;
  let projectB = 0;
  const ids: Record<string, number> = {};

  before(async () => {
    db = await setupPrismaTestDb();
    const { prisma } = db;
    pc = await import("../src/server/api/projectCost");
    lib = await import("../src/lib/projectCost");
    const roles: [keyof typeof u, Role][] = [
      ["admin", "ADMIN"], ["mgr", "MANAGER"], ["pe1", "PROJECT_ENGINEER"], ["pe2", "PROJECT_ENGINEER"], ["pe3", "PROJECT_ENGINEER"],
      ["staff", "STAFF"], ["dh", "DEPARTMENT_HEAD"],
    ];
    for (const [key, role] of roles) {
      const row = await prisma.user.create({ data: { email: `${key}@cost.test`, name: `Cost ${key}`, passwordHash: "unused", role } });
      u[key] = { id: row.id, email: row.email, name: row.name, role };
    }
    await prisma.company.create({ data: { name: "Costing Works", gstin: "27AAAAA0000A1Z5", stateCode: 27, overheadPct: 10 } });
    const customer = await prisma.party.create({ data: { code: "C-PC1", name: "Demo Pumps Pvt Ltd", type: "CUSTOMER" } });
    const supplier = await prisma.party.create({ data: { code: "S-PC1", name: "Demo Steel Traders", type: "SUPPLIER" } });
    const jobworker = await prisma.party.create({ data: { code: "S-PC2", name: "Demo Platers", type: "SUPPLIER" } });
    const services = await prisma.party.create({ data: { code: "S-PC3", name: "Demo Testing Lab", type: "SUPPLIER" } });
    const store = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } });
    await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } });
    const rm1 = await prisma.item.create({ data: { code: "PC-RM1", name: "MS plate 10 mm", purchaseRate: 100 } });
    const rm2 = await prisma.item.create({ data: { code: "PC-RM2", name: "Bought-out bearing", purchaseRate: 400 } });
    const fg = await prisma.item.create({ data: { code: "PC-FG1", name: "Pump base frame", type: "FINISHED" } });
    // The part sent out for plating. Jobwork receipts carry the plating charge as their rate, so keep them off
    // RM1: itemRates (pm) averages every accepted GRN line, jobwork receipts included.
    const plated = await prisma.item.create({ data: { code: "PC-SF1", name: "Frame for plating", type: "SEMI_FINISHED" } });
    const so = await prisma.salesOrder.create({ data: { number: "SO-PC-1", date: D("2026-11-01"), partyId: customer.id, status: "CONFIRMED", subtotal: 50000 } });

    const pA = await prisma.project.create({
      data: {
        code: "PRJ-PC-A", name: "Pump skid", partyId: customer.id, managerId: u.pe1.id, createdById: u.mgr.id, salesOrderId: so.id, status: "ACTIVE",
        contractValue: 50000, budgetMaterial: 2000, budgetLabour: 3000, budgetMachine: 1500, budgetOther: 500, budgetOverhead: 400,
      },
    });
    const pB = await prisma.project.create({ data: { code: "PRJ-PC-B", name: "Other job", partyId: customer.id, managerId: u.pe3.id, status: "ACTIVE" } });
    projectA = pA.id;
    projectB = pB.id;
    await prisma.projectMember.createMany({ data: [
      { projectId: pA.id, userId: u.pe1.id, costRatePerHour: 500 },
      { projectId: pA.id, userId: u.pe2.id, costRatePerHour: 400 },
    ] });

    const bom = await prisma.bom.create({ data: { code: "BOM-PC-1", name: "Frame BOM", finishedItemId: fg.id, status: "APPROVED", standardCostPerUnit: 110 } });
    const ja1 = await prisma.jobcard.create({ data: { number: "JC-PC-1", date: D("2026-11-02"), itemId: fg.id, itemDescription: "Pump base frame", qtyOrdered: 10, status: "IN_PROGRESS", projectId: pA.id, bomId: bom.id } });
    const ja2 = await prisma.jobcard.create({ data: { number: "JC-PC-2", date: D("2026-11-02"), itemDescription: "Legacy guard", qtyOrdered: 5, qtyProduced: 5, status: "COMPLETED", projectNumber: " prj-pc-a " } });
    const jb1 = await prisma.jobcard.create({ data: { number: "JC-PC-3", date: D("2026-11-02"), itemDescription: "B work", qtyOrdered: 1, status: "IN_PROGRESS", projectId: pB.id } });
    ids.ja1 = ja1.id;
    ids.ja2 = ja2.id;

    // Material: issue slip store → bay (10 × RM1 @ purchase rate 100).
    const slip = await prisma.issueSlip.create({ data: { number: "IS-PC-1", date: D("2026-11-03"), warehouseId: store.id, bay: "BAY-01", jobcardId: ja1.id, status: "ISSUED" } });
    await prisma.stockLedger.create({ data: { itemId: rm1.id, warehouseId: store.id, date: D("2026-11-03"), refType: "ISSUE_SLIP_OUT", refId: slip.id, qtyIn: 0, qtyOut: 10, balance: 0 } });
    // Production: a first-pass batch of 8 and a rework batch of 1 (rework output is not counted again).
    const pb1 = await prisma.productionBatch.create({ data: { number: "PB-PC-1", date: D("2026-11-05"), jobcardId: ja1.id, itemId: fg.id, bomId: bom.id, qtyPlanned: 8, qtyProduced: 8, status: "COMPLETED" } });
    await prisma.productionBatch.create({ data: { number: "PB-PC-2", date: D("2026-11-06"), jobcardId: ja1.id, itemId: fg.id, bomId: bom.id, qtyPlanned: 1, qtyProduced: 1, status: "COMPLETED", reworkOfBatchId: pb1.id } });

    // Labour and other.
    await prisma.timesheet.createMany({ data: [
      { userId: u.pe1.id, projectId: pA.id, date: D("2026-11-04"), hours: 4, status: "APPROVED", costRate: 500 },
      { userId: u.pe2.id, projectId: pA.id, date: D("2026-11-04"), hours: 2, status: "SUBMITTED", costRate: 400 },
    ] });
    await prisma.expense.create({ data: { number: "EXP-PC-1", date: D("2026-11-04"), category: "Other", description: "Crane hire", amount: 300, taxAmount: 54, projectId: pA.id } });

    // Machine time.
    const wc = await prisma.workCenter.create({ data: { code: "WC-PC", name: "Machining", costPerHour: 300 } });
    const m1 = await prisma.machine.create({ data: { code: "M-PC1", name: "VMC", hourRate: 500, workCenterId: wc.id } });
    const m2 = await prisma.machine.create({ data: { code: "M-PC2", name: "Lathe", workCenterId: wc.id } });
    const m3 = await prisma.machine.create({ data: { code: "M-PC3", name: "Drill", hourRate: 200 } });
    const op1 = await prisma.jobcardOperation.create({ data: { jobcardId: ja1.id, sequence: 10, processName: "Milling", machineId: m1.id, estimatedHours: 3 } });
    const op2 = await prisma.jobcardOperation.create({ data: { jobcardId: ja1.id, sequence: 20, processName: "Turning", machineId: m2.id, workCenterId: wc.id } });
    const op3 = await prisma.jobcardOperation.create({ data: { jobcardId: ja1.id, sequence: 30, processName: "Deburring" } });
    ids.op1 = op1.id;
    ids.op2 = op2.id;
    ids.op3 = op3.id;
    await prisma.machineLog.create({ data: { date: D("2026-11-05"), machineId: m1.id, jobcardId: ja1.id, operationId: op1.id, runMinutes: 120 } });
    await prisma.machineLog.create({ data: { date: D("2026-11-05"), machineId: m1.id, jobcardId: ja1.id, operationId: op3.id, runMinutes: 0 } });
    await prisma.machineLog.create({ data: { date: D("2026-11-06"), machineId: m3.id, jobcardId: ja1.id, runMinutes: 60 } });
    await prisma.jobcardOperationEntry.createMany({ data: [
      { operationId: op1.id, date: D("2026-11-05"), hours: 5, machineId: m1.id },
      { operationId: op2.id, date: D("2026-11-05"), hours: 2, machineId: m2.id },
      { operationId: op2.id, date: D("2026-11-06"), hours: 1 },
      { operationId: op3.id, date: D("2026-11-06"), hours: 1 },
    ] });
    // A machine log on project B's jobcard never reaches project A.
    await prisma.machineLog.create({ data: { date: D("2026-11-06"), machineId: m1.id, jobcardId: jb1.id, runMinutes: 600 } });

    // Subcontract: a non-stock bill with a supplier credit note.
    const vbD1 = await prisma.vendorBill.create({ data: {
      number: "VB-PC-D1", date: D("2026-11-07"), partyId: services.id, status: "POSTED", subtotal: 1200, gstTotal: 216, total: 1416, projectId: pA.id,
      lines: { create: [{ description: "Load test of skid", qty: 1, rate: 1200, amount: 1200 }] },
    } });
    await prisma.creditDebitNote.create({ data: {
      number: "CN-PC-S1", kind: "CREDIT", date: D("2026-11-08"), partyId: services.id, refType: "VENDOR_BILL", refId: vbD1.id, amount: 236, subtotal: 200, igst: 36, side: "SUPPLIER", status: "POSTED",
    } });
    // A stock purchase booked to the project: counted as material when issued, not here.
    const po = await prisma.purchaseOrder.create({ data: { number: "PO-PC-S", date: D("2026-11-01"), partyId: supplier.id, status: "RECEIVED", projectId: pA.id, lines: { create: [{ itemId: rm2.id, description: "Bearing", qty: 10, qtyReceived: 10, rate: 500 }] } } });
    const grnS = await prisma.gRN.create({ data: { number: "GRN-PC-S", date: D("2026-11-02"), partyId: supplier.id, poId: po.id, status: "ACCEPTED", projectId: pA.id, lines: { create: [{ itemId: rm2.id, qty: 10, qtyAccepted: 10, qtyBilled: 10, rate: 500 }] } } });
    await prisma.vendorBill.create({ data: { number: "VB-PC-S1", date: D("2026-11-03"), partyId: supplier.id, grnId: grnS.id, status: "POSTED", subtotal: 5000, total: 5900, gstTotal: 900, projectId: pA.id, lines: { create: [{ description: "Bearings", qty: 10, rate: 500, amount: 5000 }] } } });
    // Draft, cancelled and other-project bills are never cost of project A.
    await prisma.vendorBill.create({ data: { number: "VB-PC-X", date: D("2026-11-09"), partyId: services.id, status: "DRAFT", subtotal: 999, total: 999, projectId: pA.id } });
    await prisma.vendorBill.create({ data: { number: "VB-PC-C", date: D("2026-11-09"), partyId: services.id, status: "CANCELLED", subtotal: 777, total: 777, projectId: pA.id } });
    await prisma.vendorBill.create({ data: { number: "VB-PC-B", date: D("2026-11-09"), partyId: services.id, status: "POSTED", subtotal: 888, total: 888, projectId: pB.id } });
    // Jobwork through a vendor work order of JA1: 10 accepted, 6 billed (line-matched, untagged bill), 4 accrued.
    const vwo = await prisma.vendorWorkOrder.create({ data: {
      number: "VWO-PC-1", date: D("2026-11-03"), partyId: jobworker.id, jobcardId: ja1.id, status: "IN_PROGRESS",
      lines: { create: [{ description: "Zinc plating", qtyOrdered: 20, qtyReceived: 10, rate: 50 }] },
    }, include: { lines: true } });
    const grnJ = await prisma.gRN.create({ data: {
      number: "GRN-PC-J", date: D("2026-11-06"), partyId: jobworker.id, vendorWorkOrderId: vwo.id, status: "ACCEPTED",
      lines: { create: [{ itemId: plated.id, qty: 10, qtyAccepted: 10, qtyBilled: 6, rate: 50, vendorWorkOrderLineId: vwo.lines[0].id }] },
    }, include: { lines: true } });
    await prisma.vendorBill.create({ data: {
      number: "VB-PC-J1", date: D("2026-11-07"), partyId: jobworker.id, status: "POSTED", subtotal: 300, gstTotal: 54, total: 354,
      lines: { create: [{ description: "Plating 6 nos", qty: 6, rate: 50, amount: 300, grnLineId: grnJ.lines[0].id, itemId: plated.id }] },
    } });
    // Commitments.
    await prisma.purchaseOrder.create({ data: { number: "PO-PC-A1", date: D("2026-11-08"), partyId: supplier.id, status: "APPROVED", projectId: pA.id, lines: { create: [{ itemId: rm1.id, description: "Plate", qty: 10, qtyReceived: 4, rate: 100 }] } } });
    await prisma.purchaseOrder.create({ data: { number: "PO-PC-A2", date: D("2026-11-08"), partyId: supplier.id, status: "PENDING_APPROVAL", projectId: pA.id, lines: { create: [{ itemId: rm2.id, description: "Bearing", qty: 2, rate: 250 }] } } });
    await prisma.purchaseOrder.create({ data: { number: "PO-PC-B", date: D("2026-11-08"), partyId: supplier.id, status: "APPROVED", projectId: pB.id, lines: { create: [{ itemId: rm1.id, description: "Plate", qty: 1, rate: 100 }] } } });

    // Revenue.
    const inv1 = await prisma.salesInvoice.create({ data: { number: "INV-PC-1", date: D("2026-11-10"), partyId: customer.id, salesOrderId: so.id, status: "ISSUED", subtotal: 10000, igst: 1800, total: 11800 } });
    const inv2 = await prisma.salesInvoice.create({ data: { number: "INV-PC-2", date: D("2026-11-11"), partyId: customer.id, jobcardId: ja2.id, status: "PAID", subtotal: 5000, discount: 500, igst: 810, total: 5310 } });
    await prisma.salesInvoice.create({ data: { number: "INV-PC-D", date: D("2026-11-12"), partyId: customer.id, salesOrderId: so.id, status: "DRAFT", subtotal: 3000, total: 3540 } });
    await prisma.salesInvoice.create({ data: { number: "INV-PC-C", date: D("2026-11-12"), partyId: customer.id, salesOrderId: so.id, status: "CANCELLED", subtotal: 4000, total: 4720 } });
    await prisma.salesInvoice.create({ data: { number: "INV-PC-B", date: D("2026-11-12"), partyId: customer.id, jobcardId: jb1.id, status: "ISSUED", subtotal: 7000, total: 8260 } });
    const sr = await prisma.salesReturn.create({ data: { number: "SR-PC-1", date: D("2026-11-13"), invoiceId: inv1.id, partyId: customer.id, status: "PROCESSED", subtotal: 1000, igst: 180, total: 1180 } });
    await prisma.salesReturn.create({ data: { number: "SR-PC-2", date: D("2026-11-13"), invoiceId: inv1.id, partyId: customer.id, status: "DRAFT", subtotal: 900, total: 1062 } });
    // The credit note a processed return raises is the same money: not netted again.
    await prisma.creditDebitNote.create({ data: { number: "CN-PC-R1", kind: "CREDIT", date: D("2026-11-13"), partyId: customer.id, refType: "SALES_RETURN", refId: sr.id, salesReturnId: sr.id, amount: 1180, subtotal: 1000, igst: 180, side: "CUSTOMER", status: "POSTED" } });
    await prisma.creditDebitNote.create({ data: { number: "CN-PC-1", kind: "CREDIT", date: D("2026-11-14"), partyId: customer.id, refType: "INVOICE", refId: inv1.id, amount: 590, subtotal: 500, igst: 90, side: "CUSTOMER", status: "POSTED" } });
    await prisma.creditDebitNote.create({ data: { number: "DN-PC-1", kind: "DEBIT", date: D("2026-11-14"), partyId: customer.id, refType: "INVOICE", refId: inv2.id, amount: 236, subtotal: 200, igst: 36, side: "CUSTOMER", status: "POSTED" } });
    await prisma.creditDebitNote.create({ data: { number: "CN-PC-X", kind: "CREDIT", date: D("2026-11-14"), partyId: customer.id, refType: "INVOICE", refId: inv1.id, amount: 1000, subtotal: 1000, side: "CUSTOMER", status: "CANCELLED" } });

    // Open material requirement with a shortage (and a cancelled one that is ignored).
    await prisma.materialRequirement.create({ data: {
      number: "MR-PC-1", date: D("2026-11-03"), source: "WO_RELEASE", status: "PARTIALLY_ISSUED", projectId: pA.id, jobcardId: ja1.id, bomId: bom.id, qty: 10,
      lines: { create: [
        { itemId: rm1.id, requiredQty: 20, reservedQty: 5, issuedQty: 10, shortQty: 5 },
        { itemId: rm2.id, requiredQty: 4, reservedQty: 4, issuedQty: 0, shortQty: 0 },
      ] },
    } });
    await prisma.materialRequirement.create({ data: {
      number: "MR-PC-2", date: D("2026-11-03"), source: "MANUAL", status: "CANCELLED", projectId: pA.id, qty: 1,
      lines: { create: [{ itemId: rm2.id, requiredQty: 9, shortQty: 9 }] },
    } });
  });

  after(async () => {
    await db?.cleanup();
  });

  it("material, labour and other are projectCosts' numbers; the heads add up with no double counting", async () => {
    const { prisma } = db;
    const { projectCosts } = await import("../src/server/api/pm");
    const base = (await projectCosts([{ id: projectA, code: "PRJ-PC-A" }], prisma)).actuals.get(projectA)!;
    const sheet = await pc.costSheet(projectA, prisma);
    assert.equal(sheet.heads.material, base.material);
    assert.equal(sheet.heads.labour, base.labour);
    assert.equal(sheet.heads.other, base.other);
    assert.deepEqual([sheet.heads.material, sheet.heads.labour, sheet.heads.other], [1000, 2000, 300]);
    assert.equal(sheet.labour.pendingHours, 2, "submitted hours are shown, not costed");
    assert.equal(sheet.heads.overhead, 410, "10 % of labour + machine");
    assert.equal(sheet.overhead.base, 4100);
    assert.equal(sheet.totalCost, 1000 + 2000 + 2100 + 1500 + 300 + 410);
    assert.equal(sheet.totalCost, lib.totalOfHeads(sheet.heads));

    // The list computes the same heads in one batch for every project.
    const rows = await pc.projectCostRows(u.mgr);
    const a = rows.find((r) => r.id === projectA)!;
    const b = rows.find((r) => r.id === projectB)!;
    assert.deepEqual(
      [a.material, a.labour, a.machine, a.subcontract, a.other, a.overhead, a.totalCost, a.revenue, a.committed],
      [1000, 2000, 2100, 1500, 300, 410, sheet.totalCost, sheet.revenue.net, sheet.commitments.committed],
    );
    assert.equal(b.machine, 600 * 500 / 60, "project B's 10 h log on M1 stays with B");
    assert.equal(b.subcontract, 888, "the bill booked to B is B's cost");
    assert.equal(b.revenue, 7000);
    const single = await pc.costSheet(projectB, prisma);
    assert.equal(single.totalCost, b.totalCost, "a one-project sheet agrees with the list");
  });

  it("machine: logs win over entries per operation; rates from the machine, else the work centre", async () => {
    const sheet = await pc.costSheet(projectA, db.prisma);
    const op = (id: number) => sheet.machine.operations.find((o) => o.operationId === id)!;
    assert.deepEqual([op(ids.op1).source, op(ids.op1).logHours, op(ids.op1).entryHours, op(ids.op1).hours, op(ids.op1).cost], ["LOG", 2, 5, 2, 1000],
      "120 run minutes on M1 at 500/h; the 5 entry hours are not counted as well");
    assert.equal(op(ids.op1).lines[0].rateSource, "MACHINE");
    assert.deepEqual([op(ids.op2).source, op(ids.op2).hours, op(ids.op2).cost], ["ENTRY", 3, 900], "no logs: entries at the work-centre rate (M2 has no hour rate)");
    assert.ok(op(ids.op2).lines.every((l) => l.rateSource === "WORK_CENTER" && l.rate === 300));
    assert.deepEqual([op(ids.op3).source, op(ids.op3).hours, op(ids.op3).cost, op(ids.op3).uncostedHours], ["ENTRY", 1, 0, 1], "a 0-minute log does not replace entries");
    assert.equal(sheet.machine.jobcardLogs.length, 1, "the M3 log matches no operation");
    assert.deepEqual([sheet.machine.jobcardLogs[0].hours, sheet.machine.jobcardLogs[0].cost], [1, 200]);
    assert.equal(sheet.heads.machine, 1000 + 900 + 0 + 200);
    assert.equal(sheet.machine.hours, 2 + 3 + 1 + 1);
    assert.equal(sheet.machine.uncostedHours, 1);
    assert.ok(sheet.warnings.some((w) => /has no operation/.test(w)), "the unmatched log is flagged");
    assert.ok(sheet.warnings.some((w) => /machine hour/.test(w)), "uncosted machine hours are flagged");

    // A jobcard-level log on the operation's own machine is matched to that operation (no double count).
    const { prisma } = db;
    const m2 = await prisma.machine.findFirstOrThrow({ where: { code: "M-PC2" } });
    const extra = await prisma.machineLog.create({ data: { date: D("2026-11-07"), machineId: m2.id, jobcardId: ids.ja1, runMinutes: 90 } });
    const again = await pc.costSheet(projectA, prisma);
    const op2 = again.machine.operations.find((o) => o.operationId === ids.op2)!;
    assert.deepEqual([op2.source, op2.hours, op2.cost], ["LOG", 1.5, 450], "1.5 h at WC 300/h replaces the 3 entry hours");
    assert.equal(again.heads.machine, 1000 + 450 + 200);
    await prisma.machineLog.delete({ where: { id: extra.id } });

    // Run time far above the estimate is flagged (op1: estimate 3 h).
    assert.ok(!sheet.warnings.some((w) => /against an estimate/.test(w)), "2 h against 3 h is fine");
    const long = await prisma.machineLog.create({ data: { date: D("2026-11-08"), machineId: (await prisma.machine.findFirstOrThrow({ where: { code: "M-PC1" } })).id, jobcardId: ids.ja1, operationId: ids.op1, runMinutes: 600 } });
    const flagged = await pc.costSheet(projectA, prisma);
    assert.ok(flagged.warnings.some((w) => /JC-PC-1 operation 10 \(Milling\) has 12 h of machine-log run time against an estimate of 3 h/.test(w)));
    await prisma.machineLog.delete({ where: { id: long.id } });

    // Pure rate rule.
    assert.deepEqual(lib.machineHourRate({ recordMachine: { code: "A", hourRate: 0, workCenter: { code: "W", costPerHour: 250 } }, opMachine: { code: "B", hourRate: 900 } }),
      { rate: 250, source: "WORK_CENTER", basis: "W" }, "the machine that ran decides, its work centre before another machine");
    assert.deepEqual(lib.machineHourRate({ opMachine: { code: "B", hourRate: 900 } }), { rate: 900, source: "MACHINE", basis: "B" });
    assert.deepEqual(lib.machineHourRate({}), { rate: 0, source: "NONE", basis: null });
  });

  it("subcontract: non-stock and jobwork bills plus accrued jobwork; stock bills excluded; open POs are commitments", async () => {
    const sheet = await pc.costSheet(projectA, db.prisma);
    const s = sheet.subcontract;
    const byDoc = (no: string) => s.lines.filter((l) => l.docNo === no);
    assert.deepEqual(byDoc("VB-PC-D1").map((l) => [l.kind, l.amount, l.adjustments]), [["DIRECT", 1000, 200]], "the supplier credit note nets the bill");
    assert.deepEqual(byDoc("VB-PC-J1").map((l) => [l.kind, l.amount, l.vendorWorkOrderNo]), [["JOBWORK", 300, "VWO-PC-1"]], "untagged jobwork bill counted through the jobcard's work order");
    assert.deepEqual(byDoc("GRN-PC-J").map((l) => [l.kind, l.amount]), [["ACCRUED", 200]], "4 accepted, unbilled × 50");
    for (const no of ["VB-PC-S1", "VB-PC-X", "VB-PC-C", "VB-PC-B"]) assert.equal(byDoc(no).length, 0, `${no} is not subcontract cost of A`);
    assert.deepEqual(s.excluded.map((e) => [e.number, e.amount]), [["VB-PC-S1", 5000]], "the stock bill is listed as excluded");
    assert.deepEqual([s.billed, s.accrued, s.total], [1300, 200, 1500]);

    const c = sheet.commitments;
    assert.deepEqual(c.lines.map((l) => [l.number, l.openValue, l.pipeline]).sort(), [["PO-PC-A1", 600, false], ["PO-PC-A2", 500, true], ["VWO-PC-1", 500, false]].sort());
    assert.deepEqual([c.committed, c.pipeline], [1100, 500]);
    assert.ok(!(lib.COST_HEADS as readonly string[]).includes("commitment"), "commitments are never a cost head");

    // Billing the rest of the work order: the accrual becomes a bill, the total does not move.
    const { prisma } = db;
    const grnLine = await prisma.grnLine.findFirstOrThrow({ where: { grn: { number: "GRN-PC-J" } } });
    await prisma.grnLine.update({ where: { id: grnLine.id }, data: { qtyBilled: 10 } });
    const vb = await prisma.vendorBill.create({ data: {
      number: "VB-PC-J2", date: D("2026-11-09"), partyId: (await prisma.party.findFirstOrThrow({ where: { code: "S-PC2" } })).id, status: "POSTED", subtotal: 200, total: 236, gstTotal: 36,
      lines: { create: [{ description: "Plating 4 nos", qty: 4, rate: 50, amount: 200, grnLineId: grnLine.id }] },
    } });
    const billed = await pc.costSheet(projectA, prisma);
    assert.deepEqual([billed.subcontract.billed, billed.subcontract.accrued, billed.subcontract.total], [1500, 0, 1500]);
    await prisma.vendorBill.delete({ where: { id: vb.id } });
    await prisma.grnLine.update({ where: { id: grnLine.id }, data: { qtyBilled: 6 } });

    // A header-only jobwork bill pays for its whole GRN: no accrual on it, even without qtyBilled claims (older bills).
    const vwo = await prisma.vendorWorkOrder.findFirstOrThrow({ where: { number: "VWO-PC-1" }, include: { lines: true } });
    const grn2 = await prisma.gRN.create({ data: {
      number: "GRN-PC-J2", date: D("2026-11-10"), partyId: vwo.partyId, vendorWorkOrderId: vwo.id, status: "ACCEPTED",
      lines: { create: [{ itemId: grnLine.itemId, qty: 4, qtyAccepted: 4, qtyBilled: 0, rate: 50, vendorWorkOrderLineId: vwo.lines[0].id }] },
    } });
    const vb3 = await prisma.vendorBill.create({ data: { number: "VB-PC-J3", date: D("2026-11-11"), partyId: vwo.partyId, grnId: grn2.id, status: "POSTED", subtotal: 200, total: 236, gstTotal: 36 } });
    const header = await pc.costSheet(projectA, prisma);
    assert.deepEqual(header.subcontract.lines.filter((l) => l.docNo === "VB-PC-J3").map((l) => [l.kind, l.amount]), [["JOBWORK", 200]]);
    assert.equal(header.subcontract.lines.filter((l) => l.docNo === "GRN-PC-J2").length, 0, "the header-billed GRN is not accrued as well");
    assert.deepEqual([header.subcontract.billed, header.subcontract.accrued], [1500, 200]);
    await prisma.vendorBill.delete({ where: { id: vb3.id } });
    await prisma.gRN.delete({ where: { id: grn2.id } });
  });

  it("revenue: issued invoices of the SO and jobcards, net of returns and credit notes (once), plus debit notes", async () => {
    const sheet = await pc.costSheet(projectA, db.prisma);
    const r = sheet.revenue;
    assert.deepEqual([r.invoiced, r.returns, r.creditNotes, r.debitNotes, r.net], [14500, 1000, 500, 200, 13200]);
    assert.deepEqual(r.lines.map((l) => [l.number, l.amount]), [
      ["INV-PC-1", 10000], ["INV-PC-2", 4500], ["SR-PC-1", -1000], ["CN-PC-1", -500], ["DN-PC-1", 200],
    ], "draft / cancelled invoices, the draft return, the return's own credit note and the cancelled note are left out");
    assert.equal(lib.noteTaxable({ subtotal: 0, amount: 118, igst: 18 }), 100, "old notes without a subtotal: amount less GST");
    assert.equal(lib.netRevenue({ invoiced: 100, returns: 10, creditNotes: 5, debitNotes: 2 }), 87);
  });

  it("profit, margin, budget vs actual, progress, shortages and standard vs actual material", async () => {
    const sheet = await pc.costSheet(projectA, db.prisma);
    assert.equal(sheet.profit, 13200 - 7310);
    assert.equal(sheet.marginPct, 44.6);
    assert.equal(sheet.contractMargin, 50000 - 7310);
    assert.equal(sheet.contractMarginAfterCommitments, 50000 - 7310 - 1100);
    const row = (k: string) => sheet.budgetRows.find((x) => x.key === k)!;
    assert.deepEqual([row("material").budget, row("material").actual, row("material").variance, row("material").over], [2000, 1000, 1000, false]);
    assert.deepEqual([row("machine").budget, row("machine").actual, row("machine").over, row("machine").usedPct], [1500, 2100, true, 140]);
    assert.deepEqual([row("subcontract").budget, row("subcontract").unbudgeted], [null, true], "subcontract has no budget head");
    assert.deepEqual([row("overhead").over, row("total").budget, row("total").actual, row("total").over], [true, 7400, 7310, false]);
    assert.equal(sheet.budgetRows.length, 7);

    assert.deepEqual([sheet.progress.production.ordered, sheet.progress.production.produced, sheet.progress.production.pct], [15, 13, 87],
      "8 first-pass on JC-PC-1 (rework output not counted again) + 5 on the legacy jobcard");
    assert.equal(sheet.progress.billingPct, 26);
    assert.equal(sheet.progress.costUsedPct, 99);

    assert.deepEqual(sheet.mrShortages.lines.map((l) => [l.requirementNo, l.itemCode, l.shortQty, l.value]), [["MR-PC-1", "PC-RM1", 5, 500]],
      "only open requirements and lines still short");
    const std = sheet.standardVsActual.rows.find((x) => x.jobcardNo === "JC-PC-1")!;
    assert.deepEqual([std.costBasis, std.standardPerUnit, std.produced, std.standard, std.actual, std.variance], ["FROZEN", 110, 8, 880, 1000, 120]);
    assert.equal(std.variancePct, 13.6);

    // Pure helpers.
    assert.equal(lib.marginPct(10, 0), null);
    assert.equal(lib.marginBand(0, -5), "no_revenue");
    assert.equal(lib.marginBand(100, -1), "loss");
    assert.equal(lib.marginBand(100, 9), "thin");
    assert.equal(lib.marginBand(100, 10), "healthy");
    assert.equal(lib.overheadOf(1000, 500, 0), 0, "overhead is off at 0 % (the default)");
    assert.equal(lib.overheadOf(1000, 500, 12.5), 187.5);
  });

  it("overhead follows Company.overheadPct; without a company row it is 0", async () => {
    const { prisma } = db;
    await prisma.company.updateMany({ data: { overheadPct: 0 } });
    try {
      const sheet = await pc.costSheet(projectA, prisma);
      assert.equal(sheet.heads.overhead, 0);
      assert.equal(sheet.totalCost, 7310 - 410);
    } finally {
      await prisma.company.updateMany({ data: { overheadPct: 10 } });
    }
  });

  it("access: route rules, module denials, project-engineer scope and labour cost for managers only", async () => {
    const { prisma } = db;
    const { projectCostExt } = await import("../src/server/api/ext/projectCost");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const read = { kind: "module", module: "project-costing", action: "read" };
    assert.deepEqual(projectCostExt.permission?.("GET", ["project-costing"]), read);
    assert.deepEqual(projectCostExt.permission?.("GET", ["project-costing", String(projectA)]), read);
    for (const [method, segments] of [
      ["POST", ["project-costing"]], ["PUT", ["project-costing", "1"]], ["DELETE", ["project-costing", "1"]], ["GET", ["project-costing", "1", "lines"]],
      ["GET", ["project-costing", "abc"]], ["GET", ["project-costing", "0"]], ["GET", ["pm-projects"]],
    ] as const) assert.equal(projectCostExt.permission?.(method, [...segments]), undefined, `${method} /${segments.join("/")}`);
    for (const who of ["staff", "dh"] as const) assert.equal(authorizeRoute("GET", ["project-costing"], u[who])?.status, 403, who);
    for (const who of ["admin", "mgr", "pe1"] as const) assert.equal(authorizeRoute("GET", ["project-costing", String(projectA)], u[who]), null, who);
    assert.equal(authorizeRoute("POST", ["project-costing"], u.admin)?.status, 404, "no write routes");

    // Handlers fail closed for roles without the module, even when called directly.
    await rejects(pc.projectCostRows(u.staff), 403);
    await rejects(pc.getCostSheet(projectA, u.dh), 403);
    await rejects(pc.getCostSheet(999999, u.admin), 404);

    // Project engineers: own projects only (manager, creator or member).
    assert.deepEqual((await pc.projectCostRows(u.pe1)).map((r) => r.code), ["PRJ-PC-A"]);
    assert.deepEqual((await pc.projectCostRows(u.pe3)).map((r) => r.code), ["PRJ-PC-B"]);
    assert.deepEqual((await pc.projectCostRows(u.pe2)).map((r) => r.code), ["PRJ-PC-A"], "a team member sees the project");
    await rejects(pc.getCostSheet(projectA, u.pe3), 403, /manager/);
    await rejects(pc.getCostSheet(projectB, u.pe1), 403);
    const asManager = await pc.getCostSheet(projectA, u.pe1);
    assert.equal(asManager.labour.showRates, true);
    assert.deepEqual(asManager.labour.lines.map((l) => [l.name, l.cost]).sort(), [["Cost pe1", 2000], ["Cost pe2", 0]].sort());
    const asMember = await pc.getCostSheet(projectA, u.pe2);
    assert.equal(asMember.labour.showRates, false);
    assert.ok(asMember.labour.lines.every((l) => l.cost === null), "a member does not see each person's cost");
    assert.equal(asMember.heads.labour, 2000, "the labour head itself is visible, as on the project page");
    const asAdmin = await pc.getCostSheet(projectA, u.admin);
    assert.equal(asAdmin.totalCost, asManager.totalCost);

    // Through the extension: list filters and the sheet.
    const listed = ok(await call(projectCostExt.get!(new NextRequest("http://localhost/api/project-costing?q=PRJ-PC-B"), ["project-costing"], u.mgr)));
    assert.deepEqual(listed.map((r: Json) => r.code), ["PRJ-PC-B"]);
    const byStatus = ok(await call(projectCostExt.get!(new NextRequest("http://localhost/api/project-costing?status=COMPLETED"), ["project-costing"], u.admin)));
    assert.equal(byStatus.length, 0);
    const active = ok(await call(projectCostExt.get!(new NextRequest("http://localhost/api/project-costing?status=active,on_hold"), ["project-costing"], u.admin)));
    assert.deepEqual(active.map((r: Json) => r.code).sort(), ["PRJ-PC-A", "PRJ-PC-B"]);
    const badStatus = await call(projectCostExt.get!(new NextRequest("http://localhost/api/project-costing?status=BOGUS"), ["project-costing"], u.admin));
    assert.equal(badStatus.status, 400, "an unknown status is rejected, not ignored");
    const longQ = await call(projectCostExt.get!(new NextRequest(`http://localhost/api/project-costing?q=${"x".repeat(81)}`), ["project-costing"], u.admin));
    assert.equal(longQ.status, 400);
    const viaExt = ok(await call(projectCostExt.get!(new NextRequest(`http://localhost/api/project-costing/${projectA}`), ["project-costing", String(projectA)], u.mgr)));
    assert.equal(viaExt.totalCost, asAdmin.totalCost);
    const denied = await call(projectCostExt.get!(new NextRequest(`http://localhost/api/project-costing/${projectA}`), ["project-costing", String(projectA)], u.pe3));
    assert.equal(denied.status, 403);
    const other = await projectCostExt.get!(new Request("http://localhost/api/x") as unknown as NextRequest, ["pm-projects"], u.admin);
    assert.equal(other, null, "other routes pass through");
    assert.equal(await prisma.auditLog.count(), 0, "read-only module: nothing is written");
  });

  it("pages: the cost sheet and the list render, with links only to pages the reader may open", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
    const { can, moduleForPath } = await import("../src/lib/permissions");
    const { CostSheetView } = await import("../src/app/(dashboard)/project-costing/[id]/CostSheetView");
    const { CostingListView } = await import("../src/app/(dashboard)/project-costing/CostingListView");
    const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
    const render = (el: React.ReactElement) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, el));
    const deniedLinks = (html: string, role: Role) =>
      [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].split("?")[0]).filter((h) => {
        const mod = moduleForPath(h);
        return !mod || !can(role, mod, "read");
      });

    const managerHtml = render(React.createElement(CostSheetView, { sheet: await pc.getCostSheet(projectA, u.mgr), role: "MANAGER" }));
    for (const text of ["Cost sheet · PRJ-PC-A", "Budget vs actual", "Over budget", "No budget head", "VB-PC-D1", "Received, not billed", "VB-PC-S1",
      "Machine logs without an operation", "MR-PC-1", "cost frozen at approval", "PO-PC-A2", "Net revenue", "Check before relying on these numbers"]) {
      assert.ok(managerHtml.includes(text), `cost sheet shows "${text}"`);
    }
    assert.match(managerHtml, /href="\/vendor-bills\/\d+"/);
    assert.match(managerHtml, /href="\/pm\/projects\/\d+"/);
    assert.deepEqual(deniedLinks(managerHtml, "MANAGER"), []);

    const memberHtml = render(React.createElement(CostSheetView, { sheet: await pc.getCostSheet(projectA, u.pe2), role: "PROJECT_ENGINEER" }));
    assert.ok(memberHtml.includes("cost is shown to the project&#x27;s managers only"), "a member sees no per-person cost");
    assert.deepEqual(deniedLinks(memberHtml, "PROJECT_ENGINEER"), [], "no link to a page the engineer cannot open");

    const rows = await pc.projectCostRows(u.mgr);
    const listHtml = render(React.createElement(CostingListView, { projects: rows, overheadPct: 10, role: "MANAGER" }));
    for (const text of ["Project costing", "PRJ-PC-A", "PRJ-PC-B", "overhead 10% of labour + machine", "Projects at a loss"]) {
      assert.ok(listHtml.includes(text), `list shows "${text}"`);
    }
    const emptyHtml = render(React.createElement(CostingListView, { projects: [], overheadPct: 0, role: "PROJECT_ENGINEER" }));
    assert.ok(emptyHtml.includes("No projects to cost yet"));
    assert.ok(emptyHtml.includes("no overhead rate set"));
  });

  // Runs last: it adds projects C and D, which the counts above do not expect.
  it("challan-billed invoices, purchase returns by GRN line, rework and indent commitments (review fixes)", async () => {
    const { prisma } = db;
    const party = (code: string) => prisma.party.findFirstOrThrow({ where: { code } });
    const [customer, supplier, jobworker] = [await party("C-PC1"), await party("S-PC1"), await party("S-PC2")];
    const rm1 = await prisma.item.findFirstOrThrow({ where: { code: "PC-RM1" } });
    const plated = await prisma.item.findFirstOrThrow({ where: { code: "PC-SF1" } });
    const soC = await prisma.salesOrder.create({ data: { number: "SO-PC-3", date: D("2026-11-01"), partyId: customer.id, status: "CONFIRMED", subtotal: 20000 } });
    const soD = await prisma.salesOrder.create({ data: { number: "SO-PC-4", date: D("2026-11-01"), partyId: customer.id, status: "CONFIRMED", subtotal: 5000 } });
    const pC = await prisma.project.create({ data: { code: "PRJ-PC-C", name: "Challan billing", partyId: customer.id, managerId: u.pe3.id, salesOrderId: soC.id, status: "ACTIVE" } });
    const pD = await prisma.project.create({ data: { code: "PRJ-PC-D", name: "Other order", partyId: customer.id, managerId: u.pe3.id, salesOrderId: soD.id, status: "ACTIVE" } });
    const jc = await prisma.jobcard.create({ data: { number: "JC-PC-4", date: D("2026-11-02"), itemDescription: "Frame lot C", qtyOrdered: 10, status: "IN_PROGRESS", projectId: pC.id } });

    // Revenue: invoices without the order link that bill the order's challans (salesOrderInvoicing).
    const invoice = (number: string, subtotal: number, link: { salesOrderId?: number; dispatchId?: number } = {}) =>
      prisma.salesInvoice.create({ data: { number, date: D("2026-11-15"), partyId: customer.id, status: "ISSUED", subtotal, total: subtotal, ...link } });
    const challan = { date: D("2026-11-14"), partyId: customer.id, salesOrderId: soC.id };
    const viaDlc = await invoice("INV-PC-DC1", 4000);
    await prisma.deliveryChallan.create({ data: { ...challan, number: "DLC-PC-1", invoiceId: viaDlc.id, status: "INVOICED" } });
    const shippedAgainst = await invoice("INV-PC-DS1", 3000);
    await prisma.dispatchChallan.create({ data: { ...challan, number: "DSP-PC-1", invoiceId: shippedAgainst.id, status: "DISPATCHED" } });
    const billedFrom = await prisma.dispatchChallan.create({ data: { ...challan, number: "DSP-PC-2", status: "DELIVERED" } });
    await invoice("INV-PC-DS2", 1000, { dispatchId: billedFrom.id });
    // Not C's: an invoice of another order (its own link wins), a cancelled challan, a draft dispatch.
    const ofOtherOrder = await invoice("INV-PC-X1", 2000, { salesOrderId: soD.id });
    await prisma.deliveryChallan.create({ data: { ...challan, number: "DLC-PC-2", invoiceId: ofOtherOrder.id, status: "INVOICED" } });
    const viaCancelled = await invoice("INV-PC-X2", 700);
    await prisma.deliveryChallan.create({ data: { ...challan, number: "DLC-PC-3", invoiceId: viaCancelled.id, status: "CANCELLED" } });
    const viaDraft = await invoice("INV-PC-X3", 900);
    await prisma.dispatchChallan.create({ data: { ...challan, number: "DSP-PC-3", invoiceId: viaDraft.id, status: "DRAFT" } });
    await prisma.creditDebitNote.create({ data: { number: "CN-PC-C1", kind: "CREDIT", date: D("2026-11-16"), partyId: customer.id, refType: "INVOICE", refId: viaDlc.id, amount: 472, subtotal: 400, igst: 72, side: "CUSTOMER", status: "POSTED" } });

    // Subcontract: a mixed bill (service line + stock line) whose stock line is returned.
    const stockGrn = await prisma.gRN.create({ data: {
      number: "GRN-PC-MS", date: D("2026-11-05"), partyId: supplier.id, status: "ACCEPTED", projectId: pC.id,
      lines: { create: [{ itemId: rm1.id, qty: 20, qtyAccepted: 20, qtyBilled: 20, rate: 100 }] },
    }, include: { lines: true } });
    const mixed = await prisma.vendorBill.create({ data: {
      number: "VB-PC-M", date: D("2026-11-06"), partyId: supplier.id, status: "POSTED", subtotal: 3000, gstTotal: 540, total: 3540, projectId: pC.id,
      lines: { create: [
        { description: "Site testing", qty: 1, rate: 1000, amount: 1000 },
        { description: "MS plate", qty: 20, rate: 100, amount: 2000, grnLineId: stockGrn.lines[0].id, itemId: rm1.id },
      ] },
    } });
    await prisma.purchaseReturn.create({ data: {
      number: "PR-PC-1", date: D("2026-11-07"), grnId: stockGrn.id, vendorBillId: mixed.id, partyId: supplier.id, status: "PROCESSED", subtotal: 2000, total: 2360,
      lines: { create: [{ itemId: rm1.id, grnLineId: stockGrn.lines[0].id, qty: 20, rate: 100, amount: 2000 }] },
    } });
    // Jobwork: 10 ordered, 6 accepted, 4 rejected and re-ordered on a rework work order; 2 of the 6 returned.
    const vwo = await prisma.vendorWorkOrder.create({ data: {
      number: "VWO-PC-C1", date: D("2026-11-03"), partyId: jobworker.id, jobcardId: jc.id, status: "IN_PROGRESS",
      lines: { create: [{ description: "Zinc plating", qtyOrdered: 10, qtyReceived: 6, qtyRejected: 4, rate: 100 }] },
    }, include: { lines: true } });
    await prisma.vendorWorkOrder.create({ data: {
      number: "VWO-PC-C1R", date: D("2026-11-08"), partyId: jobworker.id, jobcardId: jc.id, status: "ISSUED", parentWorkOrderId: vwo.id,
      lines: { create: [{ description: "Zinc plating (rework)", qtyOrdered: 4, rate: 100 }] },
    } });
    const jobGrn = await prisma.gRN.create({ data: {
      number: "GRN-PC-CJ", date: D("2026-11-06"), partyId: jobworker.id, vendorWorkOrderId: vwo.id, status: "ACCEPTED",
      lines: { create: [{ itemId: plated.id, qty: 10, qtyAccepted: 6, qtyRejected: 4, qtyBilled: 6, rate: 100, vendorWorkOrderLineId: vwo.lines[0].id }] },
    }, include: { lines: true } });
    const jobBill = await prisma.vendorBill.create({ data: {
      number: "VB-PC-CJ", date: D("2026-11-07"), partyId: jobworker.id, status: "POSTED", subtotal: 700, gstTotal: 126, total: 826, projectId: pC.id,
      lines: { create: [
        { description: "Plating 6 nos", qty: 6, rate: 100, amount: 600, grnLineId: jobGrn.lines[0].id, itemId: plated.id },
        { description: "Freight", qty: 1, rate: 100, amount: 100 },
      ] },
    } });
    const jobReturn = (number: string, qty: number, billedNet: boolean) => prisma.purchaseReturn.create({ data: {
      number, date: D("2026-11-08"), grnId: jobGrn.id, vendorBillId: jobBill.id, partyId: jobworker.id, status: "PROCESSED", billedNet, subtotal: qty * 100, total: qty * 118,
      lines: { create: [{ itemId: plated.id, grnLineId: jobGrn.lines[0].id, qty, rate: 100, amount: qty * 100 }] },
    } });
    await jobReturn("PR-PC-2", 2, false);
    await jobReturn("PR-PC-3", 1, true); // already billed net: not netted again
    // Commitment through the project's indent on an untagged PO (its other line is for stock).
    const indent = await prisma.purchaseRequisition.create({ data: { number: "REQ-PC-C", date: D("2026-11-04"), projectId: pC.id, lines: { create: [{ itemId: rm1.id, qty: 5 }] } }, include: { lines: true } });
    await prisma.purchaseOrder.create({ data: {
      number: "PO-PC-CI", date: D("2026-11-09"), partyId: supplier.id, status: "APPROVED",
      lines: { create: [
        { itemId: rm1.id, description: "Plate for C", qty: 5, rate: 100, requisitionLineId: indent.lines[0].id },
        { itemId: rm1.id, description: "Plate for stock", qty: 3, rate: 100 },
      ] },
    } });

    const sheet = await pc.costSheet(pC.id, prisma);
    const r = sheet.revenue;
    assert.deepEqual(r.lines.map((l) => [l.number, l.amount]), [["INV-PC-DC1", 4000], ["INV-PC-DS1", 3000], ["INV-PC-DS2", 1000], ["CN-PC-C1", -400]],
      "invoiced through a delivery challan, shipped against by a dispatch, billed from a dispatch; not another order's, a cancelled or a draft challan's");
    assert.deepEqual([r.invoiced, r.creditNotes, r.net], [8000, 400, 7600]);
    assert.equal(r.lines.find((l) => l.number === "CN-PC-C1")?.href, "/credit-notes?q=CN-PC-C1");
    const other = await pc.costSheet(pD.id, prisma);
    assert.deepEqual(other.revenue.lines.map((l) => l.number), ["INV-PC-X1"], "an invoice of another order stays with that order's project");

    const byDoc = (no: string) => sheet.subcontract.lines.filter((l) => l.docNo === no).map((l) => [l.kind, l.amount, l.adjustments]).sort();
    assert.deepEqual(byDoc("VB-PC-M"), [["DIRECT", 1000, 0]], "returning the bill's stock line does not reduce its service line");
    assert.deepEqual(sheet.subcontract.excluded.map((e) => [e.number, e.amount]), [["VB-PC-M", 2000]]);
    assert.deepEqual(byDoc("VB-PC-CJ"), [["DIRECT", 100, 0], ["JOBWORK", 400, 200]], "the jobwork return reduces the jobwork line only");
    assert.equal(byDoc("GRN-PC-CJ").length, 0, "6 accepted − 2 returned − 6 billed: nothing to accrue");
    assert.deepEqual([sheet.subcontract.billed, sheet.subcontract.accrued, sheet.subcontract.total], [1500, 0, 1500]);

    const c = sheet.commitments;
    assert.deepEqual(c.lines.map((l) => [l.number, l.openValue]).sort(), [["PO-PC-CI", 500], ["VWO-PC-C1R", 400]],
      "rejected pieces are open on the rework order only; the untagged PO commits its indent line only");
    assert.deepEqual([c.committed, c.pipeline], [900, 0]);

    const rows = await pc.projectCostRows(u.mgr);
    const row = (id: number) => rows.find((x) => x.id === id)!;
    assert.deepEqual([row(pC.id).revenue, row(pC.id).subcontract, row(pC.id).committed, row(pC.id).totalCost], [7600, 1500, 900, sheet.totalCost], "the list agrees with the sheet");
    assert.equal(row(pD.id).revenue, 2000);
    assert.equal(row(projectA).revenue, 13200, "project A is untouched");

    // A credit-note link is shown to roles that can open credit notes only.
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
    const { CostSheetView } = await import("../src/app/(dashboard)/project-costing/[id]/CostSheetView");
    const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
    const render = (role: Role) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, React.createElement(CostSheetView, { sheet, role })));
    assert.ok(render("MANAGER").includes('href="/credit-notes?q=CN-PC-C1"'));
    const engineerHtml = render("PROJECT_ENGINEER");
    assert.ok(engineerHtml.includes("CN-PC-C1") && !engineerHtml.includes('href="/credit-notes'), "no credit-note link for a role without credit notes");
  });
});
