import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import type { HttpMethod } from "../src/server/api/rbac";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const DAY = 86_400_000;
const HOUR = 3_600_000;

// One database for the file: the app modules keep the Prisma client of the first import.
let db: TestDb;
before(async () => {
  db = await setupPrismaTestDb();
});
after(async () => {
  await db?.cleanup();
});

type Users = Record<"admin" | "manager" | "staff" | "pe" | "dh" | "operator" | "vendor", SessionUser>;
let users: Users;
const refs: Record<string, number> = {};

/** Fixtures shared by every test below (one run; the centre itself never writes). */
async function seedFixtures() {
  const { prisma } = db;
  const { businessDay } = await import("../src/lib/format");
  const now = new Date();
  const today = businessDay(now); // UTC midnight of the IST day: how date-only fields are stored
  const day = (offset: number) => new Date(today.getTime() + offset * DAY);

  await prisma.company.create({ data: { name: "Action Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
  const deptA = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
  const supplier = await prisma.party.create({ data: { code: "SUP-AC", name: "Sample Alloy Traders", type: "SUPPLIER", stateCode: 27 } });

  const mkUser = async (email: string, role: SessionUser["role"], extra: { departmentId?: number; partyId?: number } = {}): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, passwordHash: "x", ...extra } });
    return { id: u.id, email: u.email, name: u.name, role, ...(extra.departmentId ? { departmentId: extra.departmentId } : {}), ...(extra.partyId ? { partyId: extra.partyId } : {}) };
  };
  users = {
    admin: await mkUser("ac-admin@test", "ADMIN"),
    manager: await mkUser("ac-manager@test", "MANAGER"),
    staff: await mkUser("ac-staff@test", "STAFF"),
    pe: await mkUser("ac-pe@test", "PROJECT_ENGINEER"),
    dh: await mkUser("ac-dh@test", "DEPARTMENT_HEAD", { departmentId: deptA.id }),
    operator: await mkUser("ac-op@test", "OPERATOR"),
    vendor: await mkUser("ac-vendor@test", "VENDOR", { partyId: supplier.id }),
  };

  const uom = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
  const wh = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
  const rm1 = await prisma.item.create({ data: { code: "RM-AC-1", name: "Flat bar 50x10", type: "RAW_MATERIAL", uomId: uom.id, minStock: 10 } });
  const rm2 = await prisma.item.create({ data: { code: "RM-AC-2", name: "Round bar 32", type: "RAW_MATERIAL", uomId: uom.id, minStock: 10 } });
  const fg = await prisma.item.create({ data: { code: "FG-AC", name: "Bracket assembly", type: "FINISHED", uomId: uom.id, saleRate: 1000 } });
  refs.rm1 = rm1.id;
  refs.wh = wh.id;

  /* CRM tasks */
  const task = (subject: string, data: Record<string, unknown>) => prisma.crmTask.create({ data: { subject, ...data } });
  refs.t1 = (await task("Call back about the quote", { dueDate: day(-3), assignedToId: users.staff.id, priority: "HIGH" })).id;
  refs.t2 = (await task("Send the catalogue", { dueDate: day(1) })).id;
  refs.t3 = (await task("Visit the new plant", { dueDate: day(-1) })).id;
  await task("Closed follow-up", { dueDate: day(-5), status: "COMPLETED", assignedToId: users.staff.id });
  await task("Due today", { dueDate: day(0), assignedToId: users.staff.id });
  refs.t6 = (await task("Qualify the enquiry", {})).id;

  /* receivables: a > 90-day invoice, a 60-day one, a settled one, a recent one not due yet */
  const customer = (code: string, name: string, stateCode = 27) => prisma.party.create({ data: { code, name, type: "CUSTOMER", stateCode } });
  const invoice = (number: string, partyId: number, total: number, date: Date, dueDate: Date, extra: Record<string, unknown> = {}) =>
    prisma.salesInvoice.create({ data: { number, partyId, date, dueDate, status: "ISSUED", subtotal: total, total, ...extra } });
  const custA = await customer("CUST-A", "Alpha Pumps");
  const custB = await customer("CUST-B", "Beta Valves");
  const custC = await customer("CUST-C", "Gamma Gears");
  const custD = await customer("CUST-D", "Delta Engineering", 29);
  refs.invOld = (await invoice("INV-AC-OLD", custA.id, 50000, day(-150), day(-120))).id;
  await invoice("INV-AC-60", custB.id, 20000, day(-90), day(-60));
  await invoice("INV-AC-PAID", custC.id, 30000, day(-150), day(-120), { status: "PAID", amountPaid: 30000 });
  refs.invNew = (await invoice("INV-AC-NEW", custD.id, 100000, day(-5), day(25))).id;
  refs.custA = custA.id;

  /* top-10 parties (all dated > 30 days back so the e-way "missing" check ignores them) */
  const top: [string, [number, number][], number?][] = [
    // code / name, [amount, due offset][], on-account receipt
    ["Top 01 Forgings", [[900000, -40]]],
    ["Top 02 Forgings", [[800000, -40]]],
    ["Top 03 Forgings", [[700000, -40], [50000, 20]]],
    ["Top 04 Forgings", [[700000, -40]]],
    ["Top 05 Alpha Forgings", [[600000, -40]]],
    ["Top 06 Beta Forgings", [[600000, -40]]],
    ["Top 07 Forgings", [[500000, -100]]],
    ["Top 08 Forgings", [[400000, -40]], 100000],
    ["Top 09 Forgings", [[350000, -40]]],
    ["Top 10 Forgings", [[2000000, 30]]],
    ["Top 11 Forgings", [[250000, -40]]],
    ["Top 12 Forgings", [[200000, -40]]],
  ];
  let n = 0;
  for (const [name, invoices, onAccount] of top) {
    const p = await customer(`TOP-${String(++n).padStart(2, "0")}`, name);
    refs[name] = p.id;
    let k = 0;
    for (const [amount, due] of invoices) await invoice(`INV-TOP-${n}-${++k}`, p.id, amount, day(-130), day(due));
    if (onAccount) {
      await prisma.payment.create({ data: { number: `RCPT-TOP-${n}`, date: day(-35), direction: "RECEIPT", amount: onAccount, mode: "BANK", partyId: p.id } });
    }
  }

  /* payables */
  const supA = await prisma.party.create({ data: { code: "SUP-A", name: "Ace Castings", type: "SUPPLIER" } });
  const supB = await prisma.party.create({ data: { code: "SUP-B", name: "Bright Fasteners", type: "SUPPLIER" } });
  await prisma.vendorBill.create({ data: { number: "VB-AC-1", partyId: supA.id, date: day(-40), dueDate: day(-10), status: "POSTED", subtotal: 15000, total: 15000 } });
  await prisma.vendorBill.create({ data: { number: "VB-AC-2", partyId: supB.id, date: day(-10), dueDate: day(20), status: "POSTED", subtotal: 40000, total: 40000 } });
  refs.supA = supA.id;
  refs.supB = supB.id;

  /* jobcards for the row scopes: JC1 is the PE's and the operator's, JC2 nobody's */
  const jc1 = await prisma.jobcard.create({ data: { number: "JC-AC-1", date: day(-20), itemDescription: "Bracket", qtyOrdered: 10, projectEngineerId: users.pe.id, assignedOperatorId: users.operator.id, status: "IN_PROGRESS" } });
  const jc2 = await prisma.jobcard.create({ data: { number: "JC-AC-2", date: day(-20), itemDescription: "Frame", qtyOrdered: 5, status: "IN_PROGRESS" } });

  /* service calls */
  const call = (number: string, data: Record<string, unknown>) => prisma.serviceCall.create({ data: { number, partyId: custA.id, issue: `Issue on ${number}`, ...data } });
  refs.sc1 = (await call("SC-AC-1", { priority: "HIGH", slaDueAt: new Date(now.getTime() - 2 * HOUR), status: "ASSIGNED", assignedToId: users.operator.id })).id;
  refs.sc2 = (await call("SC-AC-2", { priority: "URGENT", slaDueAt: new Date(now.getTime() + 30 * 60_000), status: "OPEN" })).id;
  await call("SC-AC-3", { priority: "LOW", slaDueAt: new Date(now.getTime() + 3 * DAY), status: "OPEN" });
  await call("SC-AC-4", { priority: "HIGH", slaDueAt: new Date(now.getTime() - 5 * HOUR), status: "RESOLVED", resolvedAt: new Date(now.getTime() - HOUR) });
  await call("SC-AC-5", { priority: "HIGH", slaDueAt: new Date(now.getTime() - 5 * HOUR), status: "CANCELLED" });

  /* quality checks */
  const grnPending = await prisma.gRN.create({ data: { number: "GRN-AC-1", date: day(-4), partyId: supplier.id, status: "PENDING" } });
  const grnRejected = await prisma.gRN.create({ data: { number: "GRN-AC-2", date: day(-4), partyId: supplier.id, status: "REJECTED" } });
  const qc = (number: string, data: Record<string, unknown>) => prisma.qualityCheck.create({ data: { number, date: day(-2), result: "PENDING", ...data } as never });
  refs.qc1 = (await qc("QC-AC-1", { refType: "GRN", refNo: grnPending.number, grnId: grnPending.id })).id;
  await qc("QC-AC-2", { refType: "GRN", refNo: grnRejected.number, grnId: grnRejected.id });
  refs.qc3 = (await qc("QC-AC-3", { refType: "JOBCARD", refNo: jc1.number, jobcardId: jc1.id })).id;
  refs.qc4 = (await qc("QC-AC-4", { refType: "JOBCARD", refNo: jc2.number, jobcardId: jc2.id })).id;
  refs.qc5 = (await qc("QC-AC-5", { refType: "JOBCARD", refNo: jc1.number, jobcardId: jc1.id, autoCreated: true, stage: "FINAL", result: "PASS", decidedAt: day(-1) })).id;
  await qc("QC-AC-6", { refType: "JOBCARD", refNo: jc2.number, jobcardId: jc2.id, result: "PASS" });

  /* material requirements */
  const mr = async (number: string, data: { status?: string; jobcardId?: number }, shortQty: number) => {
    const r = await prisma.materialRequirement.create({ data: { number, date: day(-3), source: "MANUAL", qty: 1, ...data } as never });
    await prisma.materialRequirementLine.create({ data: { requirementId: r.id, itemId: rm1.id, requiredQty: 10, shortQty } });
    return r.id;
  };
  refs.mr1 = await mr("MR-AC-1", { jobcardId: jc1.id }, 4);
  refs.mr2 = await mr("MR-AC-2", { jobcardId: jc2.id }, 2);
  refs.mr3 = await mr("MR-AC-3", {}, 1);
  await mr("MR-AC-4", { status: "ISSUED" }, 3);
  await mr("MR-AC-5", {}, 0);

  /* approvals: a PO waiting (also covers RM-AC-2 for the reorder rule) */
  const po = await prisma.purchaseOrder.create({ data: { number: "PO-AC-1", date: day(-1), partyId: supplier.id, status: "PENDING_APPROVAL", subtotal: 24000, total: 24000, createdById: users.staff.id } });
  await prisma.purchaseOrderLine.create({ data: { poId: po.id, itemId: rm2.id, description: rm2.name, qty: 20, rate: 1200 } });

  /* jobwork out past the expected return */
  refs.jw1 = (await prisma.jobworkChallan.create({ data: { number: "JW-AC-1", date: day(-20), partyId: supplier.id, status: "ISSUED", expectedReturnDate: day(-5) } })).id;
  await prisma.jobworkChallan.create({ data: { number: "JW-AC-2", date: day(-20), partyId: supplier.id, status: "RECEIVED", expectedReturnDate: day(-9) } });
  refs.vwo1 = (await prisma.vendorWorkOrder.create({ data: { number: "VWO-AC-1", date: day(-15), partyId: supplier.id, status: "IN_PROGRESS", expectedReturnDate: day(-2), departmentId: deptA.id, jobcardId: jc1.id } })).id;
  refs.dlc1 = (await prisma.deliveryChallan.create({ data: { number: "DLC-AC-1", date: day(-40), partyId: supplier.id, challanType: "RETURNABLE", status: "ISSUED", expectedReturnDate: day(-3) } })).id;
  await prisma.deliveryChallan.create({ data: { number: "DLC-AC-2", date: day(-40), partyId: supplier.id, challanType: "NON_RETURNABLE", status: "ISSUED", expectedReturnDate: day(-3) } });

  /* a dispatch not billed, and e-way bills */
  const dc = await prisma.dispatchChallan.create({ data: { number: "DC-AC-1", date: day(-10), partyId: custA.id, status: "DISPATCHED" } });
  await prisma.dispatchLine.create({ data: { challanId: dc.id, itemId: fg.id, qty: 5 } });
  refs.dc1 = dc.id;
  const ewb = (number: string, data: Record<string, unknown>) =>
    prisma.ewayBill.create({ data: { number, docNo: number, docDate: day(-1), fromName: "Action Works", toName: custA.name, ...data } as never });
  await ewb("EWB-AC-1", { refType: "DISPATCH", refId: dc.id, refNo: dc.number, status: "GENERATED", ewbNo: "111122223333", validUntil: new Date(now.getTime() - 2 * HOUR) });
  await ewb("EWB-AC-2", { refType: "OTHER", status: "GENERATED", ewbNo: "444455556666", validUntil: new Date(now.getTime() + 5 * HOUR) });
  await ewb("EWB-AC-3", { refType: "OTHER", status: "DRAFT" });
}

const ALL_KEYS = [
  "CRM_OVERDUE", "RECEIVABLES_90", "BOOKS_LOCK", "SERVICE_SLA", "CRM_UNASSIGNED", "QC_PENDING",
  "MR_SHORTAGES", "APPROVALS", "EWAY_BILLS", "JOBWORK_OVERDUE", "REORDER", "UNBILLED_DISPATCH",
] as const;

it("action centre: per-role sections, row scopes, and no section without module read", async () => {
  await seedFixtures();
  const { prisma } = db;
  const { actionCenter } = await import("../src/server/api/actionCenter");
  const { sectionAllowed, topListAllowed } = await import("../src/lib/actionCenter");
  const { can } = await import("../src/lib/permissions");

  // Module rows the centre relies on (a change here must be a deliberate one).
  const read = (role: string, m: string) => can(role, m, "read");
  const expected: Record<keyof Users, string[]> = {
    admin: [...ALL_KEYS],
    manager: [...ALL_KEYS],
    staff: ["CRM_OVERDUE", "RECEIVABLES_90", "SERVICE_SLA", "CRM_UNASSIGNED", "QC_PENDING", "MR_SHORTAGES", "EWAY_BILLS", "JOBWORK_OVERDUE", "REORDER", "UNBILLED_DISPATCH"],
    pe: ["RECEIVABLES_90", "SERVICE_SLA", "QC_PENDING", "MR_SHORTAGES", "JOBWORK_OVERDUE", "REORDER", "UNBILLED_DISPATCH"],
    dh: ["SERVICE_SLA", "QC_PENDING", "MR_SHORTAGES", "JOBWORK_OVERDUE"],
    operator: ["SERVICE_SLA", "QC_PENDING"],
    vendor: [],
  };
  const results: Partial<Record<keyof Users, Json>> = {};
  for (const [who, user] of Object.entries(users) as [keyof Users, SessionUser][]) {
    const ac = await actionCenter(user, prisma);
    results[who] = ac;
    const keys = ac.sections.map((s: Json) => s.key);
    // The approvals module is widened to more roles by the orchestrator once C6 lands: follow the matrix.
    const want = ALL_KEYS.filter((k) => expected[who].includes(k) || (k === "APPROVALS" && read(user.role, "approvals")));
    assert.deepEqual(keys, want, `${who} sections`);
    for (const s of ac.sections) {
      assert.ok(sectionAllowed(user.role, s.key), `${who} may read ${s.key}`);
      assert.equal(s.error, undefined, `${who} ${s.key} loaded`);
      for (const i of s.items) assert.equal(i.section, s.key);
    }
    for (const k of ALL_KEYS) if (!keys.includes(k)) assert.ok(!sectionAllowed(user.role, k), `${who} cannot read ${k}`);
    assert.equal(ac.receivables === null, !topListAllowed(user.role, "CUSTOMER"), `${who} receivables list`);
    assert.equal(ac.payables === null, !topListAllowed(user.role, "SUPPLIER"), `${who} payables list`);
    assert.equal(ac.receivables === null, !read(user.role, "invoices"));
    assert.equal(ac.payables === null, !read(user.role, "vendor-bills"));
    // counts are the sum of the sections
    for (const sev of ["CRITICAL", "HIGH", "MEDIUM"] as const) {
      assert.equal(ac.counts[sev], ac.sections.reduce((t: number, s: Json) => t + s.bySeverity[sev], 0), `${who} ${sev} count`);
    }
    assert.equal(ac.total, ac.counts.CRITICAL + ac.counts.HIGH + ac.counts.MEDIUM);
  }

  const section = (who: keyof Users, key: string): Json => results[who]!.sections.find((s: Json) => s.key === key);
  const ids = (who: keyof Users, key: string) => section(who, key).items.map((i: Json) => i.key);

  // vendor: nothing at all
  assert.equal(results.vendor!.total, 0);
  assert.equal(results.vendor!.items.length, 0);

  // quality row scope: internal staff see every live check; the operator / PE only their jobcard's
  assert.equal(section("admin", "QC_PENDING").count, 4);
  assert.deepEqual(ids("admin", "QC_PENDING").sort(), [refs.qc1, refs.qc3, refs.qc4, refs.qc5].map((id) => `QC_PENDING:${id}`).sort());
  assert.equal(section("staff", "QC_PENDING").count, 4);
  assert.deepEqual(ids("operator", "QC_PENDING").sort(), [`QC_PENDING:${refs.qc3}`, `QC_PENDING:${refs.qc5}`].sort());
  assert.deepEqual(ids("pe", "QC_PENDING").sort(), [`QC_PENDING:${refs.qc3}`, `QC_PENDING:${refs.qc5}`].sort());
  assert.equal(section("dh", "QC_PENDING").count, 0, "no department assignment: nothing in the DH's scope");

  // material requirements row scope (A3 materialRequirementWhereForUser)
  assert.deepEqual(ids("admin", "MR_SHORTAGES"), [refs.mr1, refs.mr2, refs.mr3].map((id) => `MR_SHORTAGES:${id}`));
  assert.deepEqual(ids("pe", "MR_SHORTAGES"), [`MR_SHORTAGES:${refs.mr1}`, `MR_SHORTAGES:${refs.mr3}`]);
  assert.deepEqual(ids("dh", "MR_SHORTAGES"), [`MR_SHORTAGES:${refs.mr3}`]);

  // service calls: writers see every open call at risk, read-only roles only their own
  assert.deepEqual(section("staff", "SERVICE_SLA").bySeverity, { CRITICAL: 1, HIGH: 1, MEDIUM: 0 });
  assert.deepEqual(ids("operator", "SERVICE_SLA"), [`SERVICE_SLA:${refs.sc1}`]);
  assert.equal(section("pe", "SERVICE_SLA").count, 0);

  // jobwork: each source only with its own module (STAFF has no jobwork-challan access) and the VWO scope
  assert.deepEqual(ids("admin", "JOBWORK_OVERDUE"), [`JOBWORK_OVERDUE:JW:${refs.jw1}`, `JOBWORK_OVERDUE:DLC:${refs.dlc1}`, `JOBWORK_OVERDUE:VWO:${refs.vwo1}`]);
  assert.deepEqual(ids("staff", "JOBWORK_OVERDUE"), [`JOBWORK_OVERDUE:DLC:${refs.dlc1}`, `JOBWORK_OVERDUE:VWO:${refs.vwo1}`]);
  assert.deepEqual(ids("pe", "JOBWORK_OVERDUE"), [`JOBWORK_OVERDUE:DLC:${refs.dlc1}`, `JOBWORK_OVERDUE:VWO:${refs.vwo1}`]);
  assert.deepEqual(ids("dh", "JOBWORK_OVERDUE"), [`JOBWORK_OVERDUE:DLC:${refs.dlc1}`, `JOBWORK_OVERDUE:VWO:${refs.vwo1}`]);
  assert.equal(section("admin", "JOBWORK_OVERDUE").href, "/delivery-challans");

  // approvals waiting: only for approvals readers; quality checks are never counted twice
  const appr = section("admin", "APPROVALS");
  assert.equal(appr.count, 1);
  assert.deepEqual(appr.items.map((i: Json) => [i.key, i.count, i.href]), [["APPROVALS:PURCHASE_ORDER", 1, "/approvals?tab=purchase-orders"]]);
  assert.ok(!results.admin!.items.some((i: Json) => i.key === "APPROVALS:QUALITY_CHECK"));

  // links follow what the caller may open: reports readers get the report, others the document list
  assert.equal(section("admin", "RECEIVABLES_90").href, "/reports/receivables-aging");
  assert.equal(section("pe", "RECEIVABLES_90").href, "/invoices");
  assert.equal(section("pe", "UNBILLED_DISPATCH").href, "/dispatch");
  assert.equal(section("staff", "REORDER").href, "/reports/inventory-planning?reorder=REORDER");
  assert.equal(section("pe", "REORDER").href, "/purchase-suggestions");
  assert.ok(results.pe!.receivables.parties.every((p: Json) => p.href.startsWith("/parties/")));
  assert.ok(results.admin!.receivables.parties.every((p: Json) => p.href.startsWith("/reports/party-ledger?partyId=")));
});

it("action centre: severity rules and the prioritised order", async () => {
  const { prisma } = db;
  const { actionCenter } = await import("../src/server/api/actionCenter");
  const lib = await import("../src/lib/actionCenter");
  const ac: Json = await actionCenter(users.admin, prisma);
  const section = (key: string): Json => ac.sections.find((s: Json) => s.key === key);
  const sev = (key: string) => section(key).items.map((i: Json) => [i.key, i.severity]);

  // CRM: overdue → CRITICAL (oldest first, unassigned ones too); unassigned not yet due → HIGH (no due date last);
  // completed and due-today tasks are not listed
  assert.deepEqual(sev("CRM_OVERDUE"), [[`CRM_OVERDUE:${refs.t1}`, "CRITICAL"], [`CRM_OVERDUE:${refs.t3}`, "CRITICAL"]]);
  assert.match(section("CRM_OVERDUE").items[0].detail, /^3 days overdue \(due \d{2}-\d{2}-\d{4}\) · ac-staff · High priority/);
  assert.match(section("CRM_OVERDUE").items[1].detail, /Unassigned/);
  assert.equal(section("CRM_OVERDUE").href, "/crm/tasks?due=overdue");
  assert.deepEqual(sev("CRM_UNASSIGNED"), [[`CRM_UNASSIGNED:${refs.t2}`, "HIGH"], [`CRM_UNASSIGNED:${refs.t6}`, "HIGH"]]);
  assert.match(section("CRM_UNASSIGNED").items[0].detail, /^Due in 1 day/);
  assert.equal(section("CRM_UNASSIGNED").items[1].detail.startsWith("No due date"), true);

  // receivables: only positive balances more than 90 days past due, largest first
  const rec = section("RECEIVABLES_90");
  assert.deepEqual(rec.items.map((i: Json) => [i.title, i.severity, i.amount, i.days]), [
    ["INV-TOP-7-1 · Top 07 Forgings", "CRITICAL", 500000, 100],
    ["INV-AC-OLD · Alpha Pumps", "CRITICAL", 50000, 120],
  ]);
  assert.equal(rec.amount, 550000);
  assert.equal(rec.items[1].href, `/invoices/${refs.invOld}`);
  assert.equal(lib.isCriticalReceivable({ outstanding: 10, overdue: true, age: 90 }), false);
  assert.equal(lib.isCriticalReceivable({ outstanding: 10, overdue: true, age: 91 }), true);
  assert.equal(lib.isCriticalReceivable({ outstanding: -10, overdue: false, age: 200 }), false);

  // service SLA: BREACHED → CRITICAL, AT_RISK → HIGH; on track, resolved and cancelled calls are not listed
  assert.deepEqual(sev("SERVICE_SLA"), [[`SERVICE_SLA:${refs.sc1}`, "CRITICAL"], [`SERVICE_SLA:${refs.sc2}`, "HIGH"]]);
  assert.match(section("SERVICE_SLA").items[0].detail, /^Overdue by 2 h/);
  assert.equal(section("SERVICE_SLA").items[0].href, `/service-calls/${refs.sc1}`);
  assert.equal(lib.slaSeverity("BREACHED"), "CRITICAL");
  assert.equal(lib.slaSeverity("AT_RISK"), "HIGH");
  for (const s of ["ON_TRACK", "MET", "MISSED", "NONE"] as const) assert.equal(lib.slaSeverity(s), null);

  // e-way bills (ewbAttention): expired in transit and missing → HIGH, expiring and drafts → MEDIUM
  const ewb = section("EWAY_BILLS");
  assert.deepEqual(ewb.items.map((i: Json) => [i.key, i.severity, i.count, i.href]), [
    ["EWAY_BILLS:EXPIRED_IN_TRANSIT", "HIGH", 1, "/eway-bills"],
    ["EWAY_BILLS:MISSING", "HIGH", 1, "/eway-bills"],
    ["EWAY_BILLS:EXPIRING", "MEDIUM", 1, "/eway-bills"],
    ["EWAY_BILLS:DRAFT", "MEDIUM", 1, "/eway-bills"],
  ]);
  assert.deepEqual(ewb.bySeverity, { CRITICAL: 0, HIGH: 2, MEDIUM: 2 });
  assert.equal(ewb.severity, "HIGH");
  assert.match(ewb.items[1].detail, /INV-AC-NEW \(Delta Engineering\)/);

  // quality: live pending checks and decided gate checks waiting for their disposition; a check of a rejected GRN is not
  const qcItems = section("QC_PENDING").items;
  assert.ok(qcItems.every((i: Json) => i.severity === "HIGH"));
  assert.match(qcItems.find((i: Json) => i.key === `QC_PENDING:${refs.qc5}`).detail, /^Disposition pending · Final/);
  assert.equal(section("QC_PENDING").href, "/quality");

  // material shortages: open requirements with short lines, oldest first
  const mr = section("MR_SHORTAGES").items[0];
  assert.equal(mr.severity, "HIGH");
  assert.match(mr.title, /^MR-AC-1 · 1 item short$/);
  assert.match(mr.detail, /^RM-AC-1 4 PCS · 1 without an indent · Jobcard JC-AC-1/);

  // jobwork past the expected return → MEDIUM, most overdue first
  assert.deepEqual(section("JOBWORK_OVERDUE").items.map((i: Json) => [i.title, i.severity, i.days]), [
    ["JW-AC-1 · Sample Alloy Traders", "MEDIUM", 5],
    ["DLC-AC-1 · Sample Alloy Traders", "MEDIUM", 3],
    ["VWO-AC-1 · Sample Alloy Traders", "MEDIUM", 2],
  ]);

  // reorder: below the minimum with nothing on order → MEDIUM; RM-AC-2 is covered by the open PO
  assert.deepEqual(section("REORDER").items.map((i: Json) => [i.key, i.severity]), [[`REORDER:${refs.rm1}`, "MEDIUM"]]);
  assert.match(section("REORDER").items[0].detail, /^Available 0 PCS · minimum 10 PCS · order 10 PCS/);

  // dispatched, not billed → MEDIUM with the unbilled value (5 × saleRate 1000)
  assert.deepEqual(section("UNBILLED_DISPATCH").items.map((i: Json) => [i.key, i.severity, i.amount, i.href]), [
    [`UNBILLED_DISPATCH:${refs.dc1}`, "MEDIUM", 5000, `/dispatch/${refs.dc1}`],
  ]);
  assert.equal(section("UNBILLED_DISPATCH").amount, 5000);

  // the flat list: CRITICAL, then HIGH, then MEDIUM; within a severity by section order, each section in its own order
  const rank = (i: Json) => lib.SEVERITY_RANK[i.severity as "CRITICAL"] * 100 + lib.sectionOrder(i.section);
  for (let k = 1; k < ac.items.length; k++) assert.ok(rank(ac.items[k - 1]) <= rank(ac.items[k]), `item ${k} in order`);
  assert.equal(ac.items[0].key, `CRM_OVERDUE:${refs.t1}`);
  assert.equal(ac.items.at(-1).section, "UNBILLED_DISPATCH");
  const firstHigh = ac.items.findIndex((i: Json) => i.severity === "HIGH");
  assert.ok(ac.items.slice(0, firstHigh).every((i: Json) => i.severity === "CRITICAL"));
  assert.equal(ac.items.filter((i: Json) => i.severity === "CRITICAL").length, ac.sections.reduce((t: number, s: Json) => t + s.items.filter((i: Json) => i.severity === "CRITICAL").length, 0));

  // take: fewer items, complete counts, truncation flagged
  const small: Json = await actionCenter(users.admin, prisma, { take: 1, sections: ["QC_PENDING", "CRM_OVERDUE"], lists: false });
  assert.deepEqual(small.sections.map((s: Json) => [s.key, s.count, s.items.length, s.truncated]), [["CRM_OVERDUE", 2, 1, true], ["QC_PENDING", 4, 1, true]]);
  assert.equal(small.receivables, null);
});

it("action centre: top-10 receivables and payables ordering", async () => {
  const { prisma } = db;
  const { actionCenter } = await import("../src/server/api/actionCenter");
  const { rankTopParties, TOP_PARTY_LIMIT } = await import("../src/lib/actionCenter");
  const ac: Json = await actionCenter(users.manager, prisma, { sections: ["CRM_OVERDUE"] });

  // most overdue first, then the larger balance (03 before 04), then the name (05 before 06);
  // 08's on-account receipt caps its overdue part at its balance (3 00 000), so 09 goes first
  const rec = ac.receivables;
  assert.equal(rec.parties.length, TOP_PARTY_LIMIT);
  assert.deepEqual(rec.parties.map((p: Json) => [p.party, p.overdue, p.outstanding]), [
    ["Top 01 Forgings", 900000, 900000],
    ["Top 02 Forgings", 800000, 800000],
    ["Top 03 Forgings", 700000, 750000],
    ["Top 04 Forgings", 700000, 700000],
    ["Top 05 Alpha Forgings", 600000, 600000],
    ["Top 06 Beta Forgings", 600000, 600000],
    ["Top 07 Forgings", 500000, 500000],
    ["Top 09 Forgings", 350000, 350000],
    ["Top 08 Forgings", 300000, 300000],
    ["Top 11 Forgings", 250000, 250000],
  ]);
  const t07 = rec.parties.find((p: Json) => p.party === "Top 07 Forgings");
  assert.deepEqual([t07.over90, t07.oldestDays, t07.documents], [500000, 100, 1]);
  const t03 = rec.parties.find((p: Json) => p.party === "Top 03 Forgings");
  assert.deepEqual([t03.over90, t03.oldestDays, t03.documents], [0, 40, 2]);
  // every party with a positive balance is counted, the settled one (Gamma Gears) is not
  assert.equal(rec.partyCount, 15);
  assert.equal(rec.href, "/reports/receivables-aging");
  assert.equal(rec.parties[0].href, `/reports/party-ledger?partyId=${refs["Top 01 Forgings"]}&side=customer`);

  // payables: the overdue bill first, then the one not due yet
  assert.deepEqual(ac.payables.parties.map((p: Json) => [p.partyId, p.overdue, p.outstanding]), [[refs.supA, 15000, 15000], [refs.supB, 0, 40000]]);
  assert.equal(ac.payables.parties[1].href, `/reports/party-ledger?partyId=${refs.supB}&side=supplier`);
  assert.equal(ac.payables.href, "/reports/payables-aging");

  // the pure ranking: positive balances only, ties by name, at most `limit`
  const ranked = rankTopParties([
    { party: "B", outstanding: 100, overdue: 50 },
    { party: "A", outstanding: 100, overdue: 50 },
    { party: "C", outstanding: 300, overdue: 0 },
    { party: "D", outstanding: 0, overdue: 0 },
    { party: "E", outstanding: -20, overdue: 0 },
    { party: "F", outstanding: 90, overdue: 80 },
  ], 3);
  assert.deepEqual(ranked.map((r) => r.party), ["F", "A", "B"]);
  assert.deepEqual(rankTopParties([{ party: "X", outstanding: 1, overdue: 0 }]).map((r) => r.party), ["X"]);
});

it("action centre: books-lock reminder at FY end, settings readers only", async () => {
  const { prisma } = db;
  const { actionCenter } = await import("../src/server/api/actionCenter");
  const { booksLockReminder } = await import("../src/lib/actionCenter");
  const at = (iso: string) => new Date(iso);
  const run = async (user: SessionUser, now: Date): Promise<Json> => (await actionCenter(user, prisma, { sections: ["BOOKS_LOCK"], lists: false, now })).sections;

  // No entries in FY 2025-26 yet: nothing to lock
  assert.deepEqual((await run(users.admin, at("2026-12-25T06:30:00Z")))[0].items, []);

  await prisma.journalEntry.create({ data: { number: "JV-25-00001", date: at("2025-06-01T00:00:00Z"), narration: "Opening entry" } });
  const open = await run(users.admin, at("2026-12-25T06:30:00Z"));
  assert.equal(open[0].count, 1);
  assert.equal(open[0].severity, "CRITICAL");
  assert.deepEqual(open[0].items.map((i: Json) => [i.key, i.title, i.href, i.date]), [["BOOKS_LOCK:2025-26", "Lock the books of FY 2025-26", "/settings/books", "2026-03-31"]]);
  assert.match(open[0].items[0].detail, /ended on 31-03-2026, 269 days ago; its books are not locked/);
  assert.equal((await run(users.manager, at("2026-12-25T06:30:00Z")))[0].count, 1, "a manager may lock the books");
  assert.deepEqual(await run(users.staff, at("2026-12-25T06:30:00Z")), [], "no settings read: no section");
  assert.deepEqual(await run(users.pe, at("2026-12-25T06:30:00Z")), []);

  // Locked through the FY end: no reminder until the next year end comes close
  await prisma.company.updateMany({ data: { booksLockedUntil: at("2026-03-31T00:00:00Z") } });
  assert.equal((await run(users.admin, at("2026-12-25T06:30:00Z")))[0].count, 0);
  const near = await run(users.admin, at("2027-03-20T06:30:00Z"));
  assert.deepEqual(near[0].items.map((i: Json) => [i.severity, i.title]), [["HIGH", "FY 2026-27 ends in 11 days"]]);
  assert.equal((await run(users.admin, at("2027-03-31T06:30:00Z")))[0].items[0].title, "FY 2026-27 ends today");
  assert.equal((await run(users.admin, at("2027-02-01T06:30:00Z")))[0].count, 0);
  // locked only part of the way: still critical, with the lock day in the text
  await prisma.company.updateMany({ data: { booksLockedUntil: at("2025-12-31T00:00:00Z") } });
  const partial = await run(users.admin, at("2026-12-25T06:30:00Z"));
  assert.match(partial[0].items[0].detail, /locked only up to 31-12-2025/);
  await prisma.company.updateMany({ data: { booksLockedUntil: null } });

  // the pure rule
  const fy = (label: string, from: string, to: string) => ({ label, from, to });
  const input = { today: "2027-03-25", lockedUntil: null, previous: fy("2025-26", "2025-04-01", "2026-03-31"), current: fy("2026-27", "2026-04-01", "2027-03-31") };
  assert.equal(booksLockReminder({ ...input, previousHasEntries: true })?.severity, "CRITICAL");
  assert.equal(booksLockReminder({ ...input, previousHasEntries: false })?.title, "FY 2026-27 ends in 6 days");
  assert.equal(booksLockReminder({ ...input, today: "2027-03-15", previousHasEntries: false }), null, "16 days before the end: not yet");
  assert.equal(booksLockReminder({ ...input, lockedUntil: "2027-03-31", previousHasEntries: true }), null);
});

it("action centre: GET /action-center route rule, query validation and section filter", async () => {
  const { actionCenterExt } = await import("../src/server/api/ext/actionCenter");
  const { authorizeRoute } = await import("../src/server/api/rbac");
  const { parseSectionList } = await import("../src/lib/actionCenter");
  const get = async (qs: string, user: SessionUser) => {
    const res = await actionCenterExt.get!(new NextRequest(`http://localhost/api/action-center${qs}`), ["action-center"], user);
    assert.ok(res);
    return { status: res.status, body: (await res.json()) as Json };
  };

  // any signed-in user; nothing else is declared
  assert.deepEqual(actionCenterExt.permission!("GET", ["action-center"]), { kind: "authenticated" });
  assert.equal(actionCenterExt.permission!("POST", ["action-center"]), undefined);
  assert.equal(actionCenterExt.permission!("GET", ["action-center", "1"]), undefined);
  assert.equal(actionCenterExt.permission!("GET", ["approval-queue"]), undefined);
  for (const user of Object.values(users)) assert.equal(authorizeRoute("GET", ["action-center"], user), null, `${user.email} may call it`);
  assert.equal(authorizeRoute("POST", ["action-center"], users.admin)?.status, 404);
  assert.equal(authorizeRoute("DELETE", ["action-center"], users.admin)?.status, 404);
  assert.equal(await actionCenterExt.get!(new NextRequest("http://localhost/api/action-center/x"), ["action-center", "x"], users.admin), null);
  // it claims no other module's route and passes every one through (the round-3 contract list)
  const others: [HttpMethod, string[]][] = [
    ["GET", ["quality", "1"]], ["PUT", ["warehouses", "1"]], ["GET", ["purchase-orders"]], ["GET", ["stock"]],
    ["GET", ["reports", "trial-balance"]], ["GET", ["approvals"]], ["GET", ["dashboard"]], ["POST", ["invoices"]],
  ];
  for (const [method, segments] of others) {
    assert.equal(actionCenterExt.permission!(method, segments), undefined, `${method} /${segments.join("/")} not claimed`);
    if (method === "GET") assert.equal(await actionCenterExt.get!(new NextRequest("http://localhost/api/x"), segments, users.admin), null);
  }
  assert.equal(actionCenterExt.post ?? actionCenterExt.put ?? actionCenterExt.del, undefined, "read-only: no write handlers");

  // ?section= keys or slugs; a section the caller cannot read is simply not there
  const staff = await get("?section=crm-overdue,REORDER,books-lock&take=1", users.staff);
  assert.equal(staff.status, 200);
  assert.deepEqual(staff.body.sections.map((s: Json) => [s.key, s.count, s.items.length]), [["CRM_OVERDUE", 2, 1], ["REORDER", 1, 1]]);
  assert.ok(staff.body.receivables && staff.body.payables);
  const op = await get("?section=crm-overdue,receivables-90", users.operator);
  assert.deepEqual(op.body.sections, []);
  assert.equal(op.body.receivables, null);
  const vendor = await get("", users.vendor);
  assert.deepEqual([vendor.status, vendor.body.total, vendor.body.sections, vendor.body.receivables, vendor.body.payables], [200, 0, [], null, null]);

  // validation
  assert.equal((await get("?section=nope", users.admin)).status, 422);
  assert.match((await get("?section=nope", users.admin)).body.error, /Unknown action centre section "nope"/);
  assert.equal((await get("?take=0", users.admin)).status, 422);
  assert.equal((await get("?take=51", users.admin)).status, 422);
  assert.equal((await get("?lists=maybe", users.admin)).status, 422);
  const noLists = await get("?lists=0&section=all", users.admin);
  assert.equal(noLists.status, 200);
  assert.equal(noLists.body.receivables, null);
  assert.equal(noLists.body.sections.length, ALL_KEYS.length);
  assert.deepEqual(parseSectionList("qc-pending, QC_PENDING ,mr_shortages"), { keys: ["QC_PENDING", "MR_SHORTAGES"], unknown: [] });
  assert.deepEqual(parseSectionList(""), { keys: undefined, unknown: [] });
});

// Review fixes (runs last: the parties, notes and entries it adds do not reach the tests above).
it("action centre: 90-day receivables net of credits, links that open for the caller, SLA view, books-lock entries", async () => {
  const { prisma } = db;
  const { actionCenter } = await import("../src/server/api/actionCenter");
  const { criticalReceivables, canOpen, safeHref } = await import("../src/lib/actionCenter");
  const { businessDay } = await import("../src/lib/format");
  const today = businessDay(new Date());
  const day = (offset: number) => new Date(today.getTime() + offset * DAY);
  const customer = (code: string, name: string) => prisma.party.create({ data: { code, name, type: "CUSTOMER", stateCode: 27 } });
  const invoice = (number: string, partyId: number, total: number, dueOffset: number) =>
    prisma.salesInvoice.create({ data: { number, partyId, date: day(dueOffset - 30), dueDate: day(dueOffset), status: "ISSUED", subtotal: total, total } });
  const receipt = (number: string, partyId: number, amount: number) =>
    prisma.payment.create({ data: { number, date: day(-35), direction: "RECEIPT", amount, mode: "BANK", partyId } });

  // A: the only old invoice is covered by money on account → nothing is really due
  const covered = await customer("REV-COV", "Covered Castings");
  await invoice("INV-REV-COV", covered.id, 40000, -120);
  await receipt("RCPT-REV-COV", covered.id, 40000);
  // B: 60 000 (130 days) + 20 000 (100 days) over 90 days, 50 000 on account → 30 000 really due, on the oldest invoice
  const half = await customer("REV-HALF", "Half Paid Hydraulics");
  const halfOld = await invoice("INV-REV-HALF-1", half.id, 60000, -130);
  await invoice("INV-REV-HALF-2", half.id, 20000, -100);
  await receipt("RCPT-REV-HALF", half.id, 50000);
  // C: a customer debit note not tied to an invoice, 120 days old (its aging row links /credit-notes)
  const noted = await customer("REV-DN", "Debit Note Dies");
  await prisma.creditDebitNote.create({ data: { number: "DN-REV-1", kind: "DEBIT", date: day(-120), partyId: noted.id, refType: "OTHER", amount: 5000, side: "CUSTOMER" } });

  const rec90 = async (user: SessionUser): Promise<Json> =>
    (await actionCenter(user, prisma, { sections: ["RECEIVABLES_90"] })).sections.find((s: Json) => s.key === "RECEIVABLES_90");
  const admin = await rec90(users.admin);
  assert.deepEqual(admin.items.map((i: Json) => [i.title, i.amount, i.days]), [
    ["INV-TOP-7-1 · Top 07 Forgings", 500000, 100],
    ["INV-AC-OLD · Alpha Pumps", 50000, 120],
    ["INV-REV-HALF-1 · Half Paid Hydraulics", 30000, 130],
    ["DN-REV-1 · Debit Note Dies", 5000, 120],
  ], "Covered Castings raises nothing; Half Paid lists only what its credits leave, on its oldest invoice");
  assert.equal(admin.count, 4);
  assert.equal(admin.amount, 585000);
  assert.match(admin.items[2].detail, /₹30,000\.00 due after credits on account \(₹60,000\.00 open\)/);
  assert.equal(admin.items[2].href, `/invoices/${halfOld.id}`);
  assert.match(admin.items[0].detail, /₹5,00,000\.00 outstanding$/);
  // the debit note's own link (/credit-notes) opens only for credit-notes readers; others get the party
  assert.equal(admin.items[3].href, "/credit-notes");
  assert.equal((await rec90(users.staff)).items[3].href, `/reports/party-ledger?partyId=${noted.id}&side=customer`);
  assert.equal((await rec90(users.pe)).items[3].href, `/parties/${noted.id}`);

  // the same rule as the top list: a party's critical part is its "over 90 days" there; a covered party is not listed
  const full: Json = await actionCenter(users.manager, prisma, { sections: ["RECEIVABLES_90"] });
  assert.equal(full.receivables.partyCount, 17, "15 before + Half Paid + Debit Note Dies; Covered Castings has no balance");
  assert.ok(!full.receivables.parties.some((p: Json) => p.party === "Covered Castings"));
  const t07 = full.receivables.parties.find((p: Json) => p.party === "Top 07 Forgings");
  assert.equal(t07.over90, full.sections[0].items.find((i: Json) => i.title.endsWith("Top 07 Forgings")).amount);

  // the pure rule: budget = min(Σ critical rows, net balance), oldest rows first, credits-only parties skipped
  const row = (key: string, partyId: number, outstanding: number, age: number) => ({ key, partyId, outstanding, age, overdue: outstanding > 0 && age > 0 });
  assert.deepEqual(criticalReceivables([
    row("INV:1", 1, 100, 200), row("INV:2", 1, 50, 120), row("INV:3", 1, 30, 10), row("PAY:1", 1, -150, 5), // net 30 → INV:1 gets 30
    row("INV:4", 2, 80, 95), row("NOTE:1", 2, -20, 3), // net 60 → INV:4 gets 60
    row("INV:5", 3, 40, 150), row("ADV:1", 3, -40, 1), // covered
    row("INV:6", 4, 70, 90), // 90 days: not critical yet
    row("PAY:2", 5, -10, 400), // a credit only
  ]).map((x) => [x.row.key, x.amount]), [["INV:1", 30], ["INV:4", 60]]);
  assert.deepEqual(criticalReceivables([row("INV:7", 6, 100, 120), row("INV:8", 6, 50, 100)]).map((x) => [x.row.key, x.amount]), [["INV:7", 100], ["INV:8", 50]], "no credits: every row in full");

  // every link the centre returns opens for its caller (sections, items, lists, parties), for every role
  for (const user of Object.values(users)) {
    const ac: Json = await actionCenter(user, prisma);
    const hrefs: string[] = [
      ...ac.sections.flatMap((s: Json) => [s.href, ...s.items.map((i: Json) => i.href)]),
      ...[ac.receivables, ac.payables].filter(Boolean).flatMap((l: Json) => [l.href, ...l.parties.map((p: Json) => p.href)]),
    ];
    for (const href of hrefs) assert.ok(canOpen(user.role, href), `${user.email}: ${href} opens`);
  }
  assert.equal(safeHref("STAFF", "/credit-notes", "/settings/books", "/invoices"), "/invoices");
  assert.equal(safeHref("OPERATOR", "/credit-notes"), "/action-center");
  assert.equal(canOpen("ADMIN", "https://example.invalid/x"), false);

  // service SLA: the "SLA overdue" view only when something is breached, else the active calls
  const sla = async (now?: Date): Promise<Json> =>
    (await actionCenter(users.staff, prisma, { sections: ["SERVICE_SLA"], lists: false, now })).sections[0];
  assert.equal((await sla()).href, "/service-calls?view=overdue");
  const sc1 = await prisma.serviceCall.findUniqueOrThrow({ where: { id: refs.sc1 }, select: { slaDueAt: true } });
  const early = await sla(new Date(sc1.slaDueAt!.getTime() - HOUR)); // SC-AC-1 due in 1 h (at risk), SC-AC-2 still on track
  assert.deepEqual(early.bySeverity, { CRITICAL: 0, HIGH: 1, MEDIUM: 0 });
  assert.equal(early.href, "/service-calls?view=open");

  // books lock: cancelled journals are no entries; a stock posting is one (the lock guards stock too)
  const lock = async (): Promise<Json> =>
    (await actionCenter(users.admin, prisma, { sections: ["BOOKS_LOCK"], lists: false, now: new Date("2025-12-25T06:30:00Z") })).sections[0];
  await prisma.journalEntry.create({ data: { number: "JV-24-00001", date: new Date("2024-06-01T00:00:00Z"), narration: "Reversed entry", status: "CANCELLED" } });
  assert.equal((await lock()).count, 0, "FY 2024-25 has only a cancelled journal");
  const stock = await prisma.stockLedger.create({
    data: { itemId: refs.rm1, warehouseId: refs.wh, date: new Date("2024-07-01T00:00:00Z"), refType: "OPENING", qtyIn: 1, balance: 1 },
  });
  const withStock = await lock();
  assert.deepEqual(withStock.items.map((i: Json) => [i.severity, i.title]), [["CRITICAL", "Lock the books of FY 2024-25"]]);
  await prisma.stockLedger.delete({ where: { id: stock.id } });
});

it("action centre view: severity chips per area, links the role may open, empty states", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
  const { ActionCenterView } = await import("../src/app/(dashboard)/action-center/ActionCenterView");
  const { actionCenter } = await import("../src/server/api/actionCenter");
  const { canOpen } = await import("../src/lib/actionCenter");
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
  const render = (props: Json) => renderToStaticMarkup(
    React.createElement(AppRouterContext.Provider, { value: router as never }, React.createElement(ActionCenterView, props)),
  );
  const hrefsOf = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));

  for (const who of ["admin", "staff", "pe", "dh", "operator"] as const) {
    const ac: Json = await actionCenter(users[who], db.prisma);
    for (const [severity, sectionKey] of [[null, null], ["CRITICAL", null], ["HIGH", "QC_PENDING"]] as const) {
      const html = render({ ac, severity, sectionKey });
      for (const href of hrefsOf(html)) assert.ok(canOpen(users[who].role, href), `${who} ${severity}/${sectionKey}: ${href}`);
    }
  }

  // a mixed area shows one chip per level, not the whole count under its top level
  const mixed = {
    generatedAt: "", asOf: "2026-12-25", total: 3, counts: { CRITICAL: 1, HIGH: 2, MEDIUM: 0 }, items: [], receivables: null, payables: null,
    sections: [{
      key: "SERVICE_SLA", label: "Service calls at SLA risk", slug: "service-sla", description: "Open calls", severity: "CRITICAL",
      count: 3, bySeverity: { CRITICAL: 1, HIGH: 2, MEDIUM: 0 }, amount: null, href: "/service-calls?view=overdue", items: [], truncated: true,
    }],
  };
  const html = render({ ac: mixed, severity: null, sectionKey: null });
  assert.match(html, /Critical · 1/);
  assert.match(html, /High · 2/);
  assert.doesNotMatch(html, /Critical · 3/);
  // nothing readable: the role empty state; nothing to do: all clear
  assert.match(render({ ac: { ...mixed, total: 0, counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0 }, sections: [] }, severity: null, sectionKey: null }), /Nothing to track for your role/);
  const clear = { ...mixed, total: 0, counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0 }, sections: [{ ...mixed.sections[0], count: 0, bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0 }, truncated: false }] };
  const clearHtml = render({ ac: clear, severity: null, sectionKey: null });
  assert.match(clearHtml, /All clear — nothing needs attention right now/);
  assert.match(clearHtml, />All clear</);
});
