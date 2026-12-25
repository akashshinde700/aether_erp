import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import type { ApprovalAction, ApprovalKind } from "../src/components/approvals/meta";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const DAY = 86_400_000;

// One database for the file: the app modules keep the Prisma client of the first import.
let db: TestDb;
before(async () => {
  db = await setupPrismaTestDb();
});
after(async () => {
  await db?.cleanup();
});

it("approvals inbox: per-role contents, PO limits, self items hidden, derived project stage, counts, route rule", async () => {
  const { prisma } = db;
  const { approvalQueue, approvalCounts, parseApprovalKinds, APPROVAL_QUEUE_MAX_ITEMS } = await import("../src/server/api/approvalQueue");
  const { approvalQueueExt } = await import("../src/server/api/ext/approvalQueue");
  const { pmExt } = await import("../src/server/api/ext/pm");
  const { authorizeRoute } = await import("../src/server/api/rbac");
  const { can } = await import("../src/lib/permissions");
  const meta = await import("../src/components/approvals/meta");

  const company = await prisma.company.create({
    data: {
      name: "Inbox Works", gstin: "27AAAAA0000A1Z5", stateCode: 27,
      poMakerChecker: true, poApprovalLimit: 100000, requireWorkOrderRelease: true, releaseRequiresSchedule: true,
    },
  });
  const deptA = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
  const deptB = await prisma.department.create({ data: { code: "ASM", name: "Assembly" } });
  const supplier = await prisma.party.create({ data: { code: "SUP-1", name: "Sample Steel Traders", type: "SUPPLIER" } });

  const mkUser = async (
    email: string, role: SessionUser["role"], extra: { departmentId?: number; canApproveHsn?: boolean; partyId?: number } = {},
  ): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, passwordHash: "x", ...extra } });
    return { id: u.id, email: u.email, name: u.name, role, ...(extra.departmentId ? { departmentId: extra.departmentId } : {}), ...(extra.canApproveHsn ? { canApproveHsn: true } : {}), ...(extra.partyId ? { partyId: extra.partyId } : {}) };
  };
  const admin = await mkUser("aq-admin@test", "ADMIN");
  const manager = await mkUser("aq-manager@test", "MANAGER");
  const buyer = await mkUser("aq-buyer@test", "STAFF"); // maker of most documents, holds no grant
  const approver = await mkUser("aq-approver@test", "STAFF"); // PO (50 000) + indent approver
  const pe = await mkUser("aq-pe@test", "PROJECT_ENGINEER"); // BOM approver + work-order release + project manager
  const dh = await mkUser("aq-dh@test", "DEPARTMENT_HEAD", { departmentId: deptA.id });
  const inspector = await mkUser("aq-qc@test", "STAFF"); // QC sign-off
  const storeManager = await mkUser("aq-store@test", "STAFF"); // stock-entry approval
  const sponsor = await mkUser("aq-sponsor@test", "STAFF"); // project approval
  const hsnClerk = await mkUser("aq-hsn@test", "STAFF", { canApproveHsn: true });
  const operator = await mkUser("aq-op@test", "OPERATOR");
  const vendor = await mkUser("aq-vendor@test", "VENDOR", { partyId: supplier.id });
  const grant = (userId: number, g: string, limitAmount?: number) =>
    prisma.userGrant.create({ data: { userId, grant: g as never, grantedById: admin.id, ...(limitAmount !== undefined ? { limitAmount } : {}) } });
  await grant(approver.id, "APPROVE_PO", 50000);
  await grant(approver.id, "APPROVE_INDENT");
  await grant(dh.id, "APPROVE_INDENT");
  await grant(dh.id, "APPROVE_PO"); // no purchase-orders module access: the grant alone lists nothing
  await grant(pe.id, "APPROVE_BOM");
  await grant(pe.id, "RELEASE_WO");
  await grant(inspector.id, "QC_SIGNOFF");
  await grant(storeManager.id, "APPROVE_STOCK_ENTRY");
  await grant(sponsor.id, "APPROVE_PROJECT");

  const rm = await prisma.item.create({ data: { code: "AQ-RM", name: "Plate 10 mm", type: "RAW_MATERIAL", gstRate: 18, purchaseRate: 50 } });
  const fg = await prisma.item.create({ data: { code: "AQ-FG", name: "Bracket", type: "FINISHED", gstRate: 18 } });
  const now = new Date();
  const ago = (days: number, hours = 0) => new Date(now.getTime() - days * DAY - hours * 3_600_000);

  /* ───────── purchase orders ───────── */
  let poSeq = 0;
  const mkPo = async (total: number, createdById: number | null, status: "PENDING_APPROVAL" | "DRAFT" = "PENDING_APPROVAL") => {
    poSeq += 1;
    return prisma.purchaseOrder.create({
      data: {
        number: `PO-AQ-${poSeq}`, date: ago(5), partyId: supplier.id, status, total, subtotal: total, createdById,
        lines: { create: [{ itemId: rm.id, description: "Plate", qty: 1, rate: total }] },
      },
    });
  };
  const po1 = await mkPo(20000, buyer.id);
  const po2 = await mkPo(80000, buyer.id); // over the approver's personal 50 000
  const po3 = await mkPo(150000, buyer.id); // over the company limit of 100 000
  const po4 = await mkPo(10000, manager.id); // the manager's own
  const po5 = await mkPo(5000, admin.id); // the admin's own (Admin is exempt from maker-checker)
  await mkPo(1000, buyer.id, "DRAFT");
  await prisma.auditLog.create({ data: { userEmail: buyer.email, userId: buyer.id, action: "SUBMIT", entity: "PurchaseOrder", entityId: po1.id, createdAt: ago(3) } });

  /* ───────── indents ───────── */
  let reqSeq = 0;
  const mkReq = async (requestedById: number, departmentId: number, status: "PENDING_APPROVAL" | "DRAFT" = "PENDING_APPROVAL") => {
    reqSeq += 1;
    return prisma.purchaseRequisition.create({
      data: {
        number: `PR-AQ-${reqSeq}`, date: ago(2), status, requestedById, departmentId, purpose: "Line maintenance",
        lines: { create: [{ itemId: rm.id, qty: 4, estRate: 50 }] },
      },
    });
  };
  const req1 = await mkReq(buyer.id, deptA.id);
  const req2 = await mkReq(dh.id, deptA.id); // the department head's own
  const req3 = await mkReq(pe.id, deptB.id); // outside the department head's department
  await mkReq(buyer.id, deptA.id, "DRAFT");

  /* ───────── BOMs ───────── */
  const bom1 = await prisma.bom.create({ data: { code: "BOM-AQ-1", name: "Bracket rev", finishedItemId: fg.id, status: "UNDER_REVIEW", submittedById: pe.id, submittedAt: ago(1), items: { create: [{ itemId: rm.id, qty: 2 }] } } });
  const bom2 = await prisma.bom.create({ data: { code: "BOM-AQ-2", name: "Bracket alt", finishedItemId: fg.id, status: "UNDER_REVIEW", submittedById: buyer.id, submittedAt: ago(2), isActive: false } });
  await prisma.bom.create({ data: { code: "BOM-AQ-3", name: "Bracket old", finishedItemId: fg.id, status: "APPROVED" } });

  /* ───────── work orders (requireWorkOrderRelease) ───────── */
  const jc1 = await prisma.jobcard.create({ data: { number: "JC-AQ-1", date: ago(4), itemDescription: "Bracket", itemId: fg.id, qtyOrdered: 10, status: "DRAFT", projectEngineerId: pe.id, operations: { create: [{ sequence: 10, processName: "Cutting" }] } } });
  await prisma.jobcard.create({ data: { number: "JC-AQ-2", date: ago(4), itemDescription: "No route", qtyOrdered: 5, status: "DRAFT", projectEngineerId: pe.id } });
  await prisma.jobcard.create({ data: { number: "JC-AQ-3", date: ago(4), itemDescription: "Running", qtyOrdered: 5, status: "IN_PROGRESS", projectEngineerId: pe.id, operations: { create: [{ sequence: 10, processName: "Welding" }] } } });
  await prisma.jobcard.create({ data: { number: "JC-AQ-4", date: ago(4), itemDescription: "Released", qtyOrdered: 5, status: "DRAFT", releasedAt: ago(1), projectEngineerId: pe.id, operations: { create: [{ sequence: 10, processName: "Welding" }] } } });
  const jc5 = await prisma.jobcard.create({ data: { number: "JC-AQ-5", date: ago(3), itemDescription: "Other engineer", qtyOrdered: 5, status: "DRAFT", operations: { create: [{ sequence: 10, processName: "Drilling", plannedStart: ago(0), plannedEnd: ago(-1) }] } } });
  const op1 = await prisma.jobcardOperation.findFirstOrThrow({ where: { jobcardId: jc1.id } });

  /* ───────── quality checks ───────── */
  const grnOpen = await prisma.gRN.create({ data: { number: "GRN-AQ-1", date: ago(2), partyId: supplier.id, status: "PENDING", lines: { create: [{ itemId: rm.id, qty: 10 }] } }, include: { lines: true } });
  const grnRejected = await prisma.gRN.create({ data: { number: "GRN-AQ-2", date: ago(2), partyId: supplier.id, status: "REJECTED", lines: { create: [{ itemId: rm.id, qty: 4 }] } }, include: { lines: true } });
  const qcIncoming = await prisma.qualityCheck.create({ data: { number: "QC-AQ-1", date: ago(2), refType: "GRN", refNo: grnOpen.number, grnId: grnOpen.id, grnLineId: grnOpen.lines[0].id, stage: "INCOMING", autoCreated: true, inspectedQty: 10 } });
  const qcDangling = await prisma.qualityCheck.create({ data: { number: "QC-AQ-2", date: ago(2), refType: "GRN", refNo: grnRejected.number, grnId: grnRejected.id, grnLineId: grnRejected.lines[0].id, stage: "INCOMING", autoCreated: true, inspectedQty: 4 } });
  const qcLegacy = await prisma.qualityCheck.create({ data: { number: "QC-AQ-3", date: ago(6), refType: "JOBCARD", refNo: jc5.number, jobcardId: jc5.id } });
  const qcFinal = await prisma.qualityCheck.create({ data: { number: "QC-AQ-4", date: ago(1), refType: "JOBCARD", refNo: jc1.number, jobcardId: jc1.id, stage: "FINAL", autoCreated: true, result: "FAIL", inspectedQty: 5, acceptedQty: 0, rejectedQty: 5, decidedAt: ago(1), decidedById: admin.id } });
  const qcPosted = await prisma.qualityCheck.create({ data: { number: "QC-AQ-5", date: ago(1), refType: "GRN", refNo: grnOpen.number, grnId: grnOpen.id, stage: "INCOMING", autoCreated: true, result: "PASS", inspectedQty: 2, acceptedQty: 2, rejectedQty: 0, decidedAt: ago(1), dispositionPostedAt: ago(1) } });
  await prisma.jobcardOperation.update({ where: { id: op1.id }, data: { startedById: inspector.id } });
  const qcInProcess = await prisma.qualityCheck.create({ data: { number: "QC-AQ-6", date: ago(1), refType: "JOBCARD", refNo: jc1.number, jobcardId: jc1.id, operationId: op1.id, stage: "IN_PROCESS", autoCreated: true, inspectedQty: 3 } });

  /* ───────── stock adjustments ───────── */
  const store = await prisma.warehouse.create({ data: { code: "WH-AQ", name: "Main store" } });
  const se1 = await prisma.stockEntry.create({ data: { number: "SE-AQ-1", date: ago(1), warehouseId: store.id, status: "PENDING_APPROVAL", reasonCode: "DAMAGE", createdById: buyer.id, submittedAt: ago(1), lines: { create: [{ itemId: rm.id, qty: -2 }] } } });
  const se2 = await prisma.stockEntry.create({ data: { number: "SE-AQ-2", date: ago(1), warehouseId: store.id, status: "PENDING_APPROVAL", createdById: storeManager.id, submittedAt: ago(1), lines: { create: [{ itemId: rm.id, qty: 1 }] } } });

  /* ───────── projects (derived stage) ───────── */
  const mkProject = (code: string, data: Record<string, unknown>) =>
    prisma.project.create({ data: { code, name: `Project ${code}`, status: "PLANNING", managerId: pe.id, startDate: ago(-10), endDate: ago(-60), contractValue: 250000, ...data } });
  const pPending = await mkProject("PRJ-AQ-1", { submittedAt: ago(2), submittedById: pe.id });
  await mkProject("PRJ-AQ-2", { submittedAt: ago(3), submittedById: pe.id, approvedAt: ago(1) });
  await mkProject("PRJ-AQ-3", { submittedAt: ago(4), submittedById: pe.id, rejectedAt: ago(2), rejectReason: "Budget too thin" });
  const pResubmitted = await mkProject("PRJ-AQ-4", { submittedAt: ago(1), submittedById: pe.id, rejectedAt: ago(3), rejectReason: "Dates unclear" });
  const pSponsorOwn = await mkProject("PRJ-AQ-5", { submittedAt: ago(1), submittedById: sponsor.id });
  await mkProject("PRJ-AQ-6", {});
  await mkProject("PRJ-AQ-7", { status: "ACTIVE", submittedAt: ago(5), submittedById: pe.id });

  /* ───────── HSN tasks ───────── */
  const hsnOpen = await prisma.hsnTask.create({ data: { itemId: rm.id, status: "SUBMITTED", hsn: "72085190", requestedById: buyer.id, submittedAt: ago(2), dueAt: ago(-5) } });
  await prisma.hsnTask.create({ data: { itemId: fg.id, status: "PENDING", dueAt: ago(-5) } });
  await prisma.hsnTask.create({ data: { itemId: fg.id, status: "APPROVED", hsn: "73269099", dueAt: ago(-5) } });

  /* ───────── timesheets (round-2 rule: project manager or Admin / Manager, never own) ───────── */
  const site = await prisma.project.create({ data: { code: "PRJ-AQ-8", name: "Site works", status: "ACTIVE", managerId: pe.id } });
  const monday = new Date(Date.UTC(2026, 11, 14));
  const ts1 = await prisma.timesheet.create({ data: { userId: buyer.id, projectId: site.id, date: monday, hours: 4, status: "SUBMITTED", submittedAt: ago(2) } });
  const ts2 = await prisma.timesheet.create({ data: { userId: buyer.id, projectId: site.id, date: new Date(monday.getTime() + DAY), hours: 3.5, billable: true, status: "SUBMITTED", submittedAt: ago(2) } });
  await prisma.timesheet.create({ data: { userId: pe.id, projectId: site.id, date: monday, hours: 2, status: "SUBMITTED", submittedAt: ago(2) } });
  await prisma.timesheet.create({ data: { userId: buyer.id, projectId: site.id, date: monday, hours: 1, status: "DRAFT" } });

  /* ───────── helpers ───────── */
  type Q = Awaited<ReturnType<typeof approvalQueue>>;
  const sectionOf = (q: Q, kind: string) => q.sections.find((s) => s.kind === kind);
  const numbers = (q: Q, kind: string) => (sectionOf(q, kind)?.items ?? []).map((i) => i.number).sort();
  const kinds = (q: Q) => q.sections.map((s) => s.kind);
  const queueOf = (user: SessionUser, opts: Parameters<typeof approvalQueue>[2] = {}) => approvalQueue(user, prisma, { now, ...opts });

  /* ───────── Admin: every kind, own documents included where Admin may decide them ───────── */
  const qa = await queueOf(admin);
  assert.deepEqual(kinds(qa), [...meta.APPROVAL_KINDS], "Admin holds every right");
  assert.deepEqual(numbers(qa, "PURCHASE_ORDER"), [po1.number, po2.number, po3.number, po4.number, po5.number].sort(), "Admin: uncapped, own PO included");
  assert.equal(qa.poLimit, null);
  assert.deepEqual(numbers(qa, "REQUISITION"), [req1.number, req2.number, req3.number].sort());
  assert.deepEqual(numbers(qa, "BOM"), [bom1.code, bom2.code].sort());
  assert.deepEqual(numbers(qa, "WORK_ORDER"), ["JC-AQ-1", "JC-AQ-5"], "DRAFT, unreleased, with operations");
  assert.deepEqual(numbers(qa, "QUALITY_CHECK"), [qcIncoming.number, qcLegacy.number, qcFinal.number, qcInProcess.number].sort(),
    "pending checks of open sources and pending dispositions; not the check of a rejected GRN, not a posted one");
  assert.ok(!numbers(qa, "QUALITY_CHECK").includes(qcDangling.number));
  assert.ok(!numbers(qa, "QUALITY_CHECK").includes(qcPosted.number));
  assert.deepEqual(numbers(qa, "STOCK_ENTRY"), [se1.number, se2.number].sort());
  assert.deepEqual(numbers(qa, "PROJECT"), [pPending.code, pResubmitted.code, pSponsorOwn.code].sort(), "derived PENDING_APPROVAL only");
  assert.deepEqual(numbers(qa, "HSN"), [rm.code]);
  assert.equal(sectionOf(qa, "TIMESHEET")?.items.length, 2, "Admin decides everyone's hours (two person-week groups)");
  assert.equal(qa.total, Object.values(qa.counts).reduce((s, n) => s + n, 0));

  // Item shape: age from the SUBMIT audit, endpoints, actions.
  const p1 = sectionOf(qa, "PURCHASE_ORDER")!.items.find((i) => i.number === po1.number)!;
  assert.equal(p1.ageDays, 3, "PO age counts from its submission (audit SUBMIT)");
  assert.equal(p1.amount, 20000);
  assert.equal(p1.party, supplier.name);
  assert.equal(p1.requester, buyer.name);
  assert.equal(p1.link, `/purchase-orders/${po1.id}`);
  assert.equal(p1.approveEndpoint, `/api/purchase-orders/${po1.id}/approve`);
  assert.equal(p1.rejectEndpoint, `/api/purchase-orders/${po1.id}/reject`);
  assert.deepEqual(p1.actions.map((a) => a.kind), ["approve", "reject"]);
  assert.ok(p1.actions[0].confirm, "approve asks for confirmation");
  assert.equal(p1.actions[1].reason?.key, "reason", "reject asks for a reason");
  const poSection = sectionOf(qa, "PURCHASE_ORDER")!;
  assert.equal(poSection.amount, 20000 + 80000 + 150000 + 10000 + 5000);
  assert.deepEqual(poSection.items.map((i) => i.requestedAt), [...poSection.items.map((i) => i.requestedAt)].sort(), "oldest first");

  const bomItem = sectionOf(qa, "BOM")!.items.find((i) => i.number === bom1.code)!;
  assert.ok(bomItem.actions[0].onConflict?.ACTIVE_BOM_EXISTS?.length, "approve offers the active-BOM follow-ups");
  assert.equal(bomItem.actions[1].label, "Send back");
  const jcItem = sectionOf(qa, "WORK_ORDER")!.items.find((i) => i.number === "JC-AQ-1")!;
  assert.equal(jcItem.approveEndpoint, `/api/jobcards/${jc1.id}/release`);
  assert.ok(jcItem.notes.some((n) => /not scheduled/.test(n)), "releaseRequiresSchedule: unscheduled operations are flagged");
  assert.equal(sectionOf(qa, "WORK_ORDER")!.items.find((i) => i.number === "JC-AQ-5")!.notes.some((n) => /not scheduled/.test(n)), false);
  assert.equal(jcItem.statusLabel, "Blocked", "the release refuses unscheduled operations: listed without a button");
  assert.deepEqual(jcItem.actions, []);
  const jc5Item = sectionOf(qa, "WORK_ORDER")!.items.find((i) => i.number === "JC-AQ-5")!;
  assert.deepEqual(jc5Item.actions.map((a) => a.kind), ["release"]);
  assert.match(jc5Item.actions[0].confirm ?? "", /No BOM is linked/);

  const qcItems = Object.fromEntries(sectionOf(qa, "QUALITY_CHECK")!.items.map((i) => [i.number, i]));
  assert.deepEqual(qcItems[qcIncoming.number].actions.map((a) => a.kind), ["pass", "fail"], "free-form gate check: quick pass / fail");
  assert.deepEqual(qcItems[qcIncoming.number].actions[0].body, { result: "PASS" });
  assert.equal(qcItems[qcIncoming.number].actions[1].reason?.key, "remarks");
  assert.equal(qcItems[qcIncoming.number].party, supplier.name);
  assert.equal(qcItems[qcLegacy.number].actions.length, 0, "a manual check is decided on its page");
  assert.equal(qcItems[qcFinal.number].status, "DISPOSITION_PENDING");
  assert.deepEqual(qcItems[qcFinal.number].actions[0].dispositions?.map((d) => d.value), ["REWORK", "SCRAP", "USE_AS_IS"]);
  assert.equal(qcItems[qcFinal.number].approveEndpoint, `/api/quality/${qcFinal.id}/disposition`);
  assert.match(qcItems[qcInProcess.number].actions[1].reason?.message ?? "", /operation has to be reworked/, "an in-process fail posts nothing");
  assert.match(qcItems[qcIncoming.number].actions[1].reason?.message ?? "", /back to the supplier/);

  const projItem = sectionOf(qa, "PROJECT")!.items.find((i) => i.number === pResubmitted.code)!;
  assert.ok(projItem.notes.some((n) => /Resubmitted after a rejection: Dates unclear/.test(n)));
  assert.equal(projItem.approveEndpoint, `/api/pm-projects/${pResubmitted.id}/approve`);
  assert.equal(projItem.rejectEndpoint, `/api/pm-projects/${pResubmitted.id}/reject`);
  assert.equal(projItem.amount, 250000);

  const hsnItem = sectionOf(qa, "HSN")!.items[0];
  assert.equal(hsnItem.approveEndpoint, `/api/hsn-approvals/${hsnOpen.id}/approve`);
  assert.deepEqual(hsnItem.actions.map((a) => a.kind), ["approve", "close"]);

  const stockItem = sectionOf(qa, "STOCK_ENTRY")!.items.find((i) => i.number === se1.number)!;
  assert.equal(stockItem.requester, buyer.name);
  assert.ok(stockItem.title.startsWith("Damage"), stockItem.title);
  assert.ok(!sectionOf(qa, "STOCK_ENTRY")!.items.find((i) => i.number === se2.number)!.title.startsWith("-"));

  /* ───────── Manager: company PO limit, maker-checker ───────── */
  const qm = await queueOf(manager);
  assert.deepEqual(numbers(qm, "PURCHASE_ORDER"), [po1.number, po2.number, po5.number].sort(), "within the company limit, not their own (maker-checker)");
  assert.equal(qm.poLimit, 100000);
  assert.deepEqual(numbers(qm, "REQUISITION"), [req1.number, req2.number, req3.number].sort());
  assert.deepEqual(numbers(qm, "BOM"), [bom1.code, bom2.code].sort());
  assert.deepEqual(numbers(qm, "STOCK_ENTRY"), [se1.number, se2.number].sort());
  assert.deepEqual(numbers(qm, "PROJECT"), [pPending.code, pResubmitted.code, pSponsorOwn.code].sort());
  assert.equal(sectionOf(qm, "HSN"), undefined, "a manager without HSN approval access gets no HSN section");
  assert.equal(sectionOf(qm, "TIMESHEET")?.items.length, 2);

  /* ───────── STAFF approver: personal PO limit, indent scope ───────── */
  const qs = await queueOf(approver);
  assert.deepEqual(kinds(qs), ["PURCHASE_ORDER", "REQUISITION"], "only the granted rights");
  assert.deepEqual(numbers(qs, "PURCHASE_ORDER"), [po1.number, po4.number, po5.number].sort(), "min(personal 50 000, company 100 000)");
  assert.equal(qs.poLimit, 50000);
  assert.deepEqual(numbers(qs, "REQUISITION"), [req1.number, req2.number, req3.number].sort());

  // Without maker-checker the creator's own PO comes back; a personal limit above the company cap is capped.
  await prisma.company.update({ where: { id: company.id }, data: { poMakerChecker: false } });
  assert.deepEqual(numbers(await queueOf(manager), "PURCHASE_ORDER"), [po1.number, po2.number, po4.number, po5.number].sort());
  await prisma.company.update({ where: { id: company.id }, data: { poMakerChecker: true } });
  await prisma.userGrant.update({ where: { userId_grant: { userId: approver.id, grant: "APPROVE_PO" } }, data: { limitAmount: 500000 } });
  assert.deepEqual(numbers(await queueOf(approver), "PURCHASE_ORDER"), [po1.number, po2.number, po4.number, po5.number].sort(), "capped by the company limit");
  await prisma.userGrant.update({ where: { userId_grant: { userId: approver.id, grant: "APPROVE_PO" } }, data: { limitAmount: 50000 } });

  /* ───────── maker without grants, other roles ───────── */
  const qb = await queueOf(buyer);
  assert.deepEqual(kinds(qb), [], "no grant, no project, no HSN access: nothing to decide");
  assert.equal(qb.total, 0);

  const qpe = await queueOf(pe);
  assert.deepEqual(kinds(qpe), ["BOM", "WORK_ORDER", "TIMESHEET"]);
  assert.deepEqual(numbers(qpe, "BOM"), [bom2.code], "not the BOM they submitted");
  assert.deepEqual(numbers(qpe, "WORK_ORDER"), ["JC-AQ-1"], "jobcard row scope (their own project-engineer jobcards)");
  assert.equal(sectionOf(qpe, "TIMESHEET")?.items.length, 1, "the project manager decides the team's hours, never their own");
  const tsItem = sectionOf(qpe, "TIMESHEET")!.items[0];
  assert.equal(tsItem.requester, buyer.name);
  assert.equal(tsItem.qty, 7.5);
  assert.deepEqual((tsItem.actions[0].body as { ids: number[] }).ids.sort(), [ts1.id, ts2.id].sort());
  assert.equal(tsItem.approveEndpoint, "/api/timesheets/approve");

  const qdh = await queueOf(dh);
  assert.deepEqual(kinds(qdh), ["REQUISITION"], "APPROVE_PO without purchase-orders access lists nothing");
  assert.deepEqual(numbers(qdh, "REQUISITION"), [req1.number], "own department, not their own indent");

  const qqc = await queueOf(inspector);
  assert.deepEqual(kinds(qqc), ["QUALITY_CHECK"]);
  assert.deepEqual(numbers(qqc, "QUALITY_CHECK"), [qcIncoming.number, qcLegacy.number, qcFinal.number].sort(),
    "not the in-process check of the operation they started (operator independence)");

  const qst = await queueOf(storeManager);
  assert.deepEqual(kinds(qst), ["STOCK_ENTRY"]);
  assert.deepEqual(numbers(qst, "STOCK_ENTRY"), [se1.number], "not the entry they raised");

  const qsp = await queueOf(sponsor);
  assert.deepEqual(kinds(qsp), ["PROJECT"]);
  assert.deepEqual(numbers(qsp, "PROJECT"), [pPending.code, pResubmitted.code].sort(), "derived pending only, not their own submission");

  const qh = await queueOf(hsnClerk);
  assert.deepEqual(kinds(qh), ["HSN"]);
  assert.deepEqual(numbers(qh, "HSN"), [rm.code]);

  assert.deepEqual(kinds(await queueOf(operator)), [], "operators decide nothing here");
  assert.deepEqual(kinds(await queueOf(vendor)), [], "vendors decide nothing here");

  // Inactive approver: grants are not held.
  await prisma.user.update({ where: { id: storeManager.id }, data: { isActive: false } });
  assert.deepEqual(kinds(await queueOf(storeManager)), []);
  await prisma.user.update({ where: { id: storeManager.id }, data: { isActive: true } });

  /* ───────── flags, filters, truncation ───────── */
  await prisma.company.update({ where: { id: company.id }, data: { requireWorkOrderRelease: false } });
  assert.equal(sectionOf(await queueOf(admin), "WORK_ORDER"), undefined, "no release step without requireWorkOrderRelease");
  assert.deepEqual(kinds(await queueOf(pe)), ["BOM", "TIMESHEET"]);
  await prisma.company.update({ where: { id: company.id }, data: { requireWorkOrderRelease: true } });

  assert.deepEqual(kinds(await queueOf(admin, { kinds: ["BOM", "PROJECT"] })), ["BOM", "PROJECT"]);
  const small = await queueOf(admin, { take: 2 });
  assert.equal(sectionOf(small, "PURCHASE_ORDER")!.count, 5);
  assert.equal(sectionOf(small, "PURCHASE_ORDER")!.items.length, 2);
  assert.equal(sectionOf(small, "PURCHASE_ORDER")!.truncated, true);
  assert.equal(sectionOf(qa, "PURCHASE_ORDER")!.truncated, false);
  assert.equal(APPROVAL_QUEUE_MAX_ITEMS, 200);

  assert.deepEqual(parseApprovalKinds("purchase-orders, BOM,quality"), ["PURCHASE_ORDER", "BOM", "QUALITY_CHECK"]);
  assert.equal(parseApprovalKinds("all"), undefined);
  assert.equal(parseApprovalKinds(""), undefined);
  assert.throws(() => parseApprovalKinds("payroll"), (e: { status?: number }) => e.status === 422);

  /* ───────── counts (action centre) agree with the queue ───────── */
  for (const user of [admin, manager, approver, buyer, pe, dh, inspector, storeManager, sponsor, hsnClerk, operator]) {
    const q = await queueOf(user);
    const c = await approvalCounts(user, prisma);
    assert.deepEqual(c.byKind, q.counts, `${user.email} counts`);
    assert.deepEqual(c.rights, q.rights, `${user.email} rights`);
    assert.equal(c.total, q.total, `${user.email} total`);
    assert.deepEqual(c.sections.map((s) => s.kind), q.sections.filter((s) => s.count > 0).map((s) => s.kind));
  }
  const ca = await approvalCounts(admin, prisma);
  assert.equal(ca.byKind.PURCHASE_ORDER, 5);
  assert.equal(ca.sections.find((s) => s.kind === "BOM")?.href, "/approvals?tab=boms");

  /* ───────── route: GET /approval-queue[/counts], approvals read ───────── */
  const read = { kind: "module", module: "approvals", action: "read" };
  assert.deepEqual(approvalQueueExt.permission?.("GET", ["approval-queue"]), read);
  assert.deepEqual(approvalQueueExt.permission?.("GET", ["approval-queue", "counts"]), read);
  assert.equal(approvalQueueExt.permission?.("POST", ["approval-queue"]), undefined);
  assert.equal(approvalQueueExt.permission?.("GET", ["approval-queue", "x"]), undefined);
  assert.equal(approvalQueueExt.permission?.("GET", ["approvals"]), undefined);
  for (const user of [admin, manager, buyer, pe, dh, operator, vendor]) {
    const denied = await authorizeRoute("GET", ["approval-queue"], user);
    assert.equal(denied === null, can(user.role, "approvals", "read"), `${user.role} route rule follows the approvals module`);
  }
  const get = async (url: string, user: SessionUser): Promise<{ status: number; body: Json }> => {
    const req = new NextRequest(`http://localhost/api/${url}`);
    const segments = new URL(req.url).pathname.split("/").filter(Boolean).slice(1);
    const res = await approvalQueueExt.get?.(req, segments, user);
    assert.ok(res, `GET ${url} handled`);
    return { status: res.status, body: await res.json() };
  };
  const viaApi = await get("approval-queue?kind=boms,quality", admin);
  assert.equal(viaApi.status, 200);
  assert.deepEqual(viaApi.body.sections.map((s: Json) => s.kind), ["BOM", "QUALITY_CHECK"]);
  assert.equal((await get("approval-queue?kind=payroll", admin)).status, 422);
  assert.equal((await get("approval-queue?take=0", admin)).status, 422);
  const countsApi = await get("approval-queue/counts", manager);
  assert.equal(countsApi.status, 200);
  assert.equal(countsApi.body.byKind.PURCHASE_ORDER, 3);
  assert.equal(await approvalQueueExt.get?.(new NextRequest("http://localhost/api/approvals"), ["approvals"], admin), null);
  // Same pins as round3-contracts for the stub it replaced: other modules' routes are left alone.
  const fakeReq = new Request("http://localhost/api/x") as unknown as NextRequest;
  const foreign: [import("../src/server/api/rbac").HttpMethod, string[]][] = [
    ["GET", ["quality", "1"]], ["POST", ["quality", "1", "result"]], ["POST", ["requisitions", "1", "approve"]], ["GET", ["purchase-orders"]],
    ["POST", ["purchase-orders", "1", "status"]], ["GET", ["pm-projects"]], ["DELETE", ["parties", "1"]], ["POST", ["stock-entries"]],
    ["GET", ["boms", "1"]], ["GET", ["approvals"]], ["PUT", ["machines", "1"]], ["POST", ["pm-projects", "1", "approve"]],
  ];
  for (const [method, segments] of foreign) {
    assert.equal(approvalQueueExt.permission?.(method, segments), undefined, `${method} /${segments.join("/")}`);
    const res = method === "GET" ? await approvalQueueExt.get?.(fakeReq, segments, admin) : null;
    assert.equal(res ?? null, null, `${method} /${segments.join("/")} passes`);
  }
  assert.equal(approvalQueueExt.post, undefined, "read only: no POST / PUT / DELETE handlers");
  assert.equal(approvalQueueExt.put, undefined);
  assert.equal(approvalQueueExt.del, undefined);

  /* ───────── every listed action is a declared route the viewer may call ───────── */
  for (const user of [admin, manager, approver, pe, dh, inspector, storeManager, sponsor, hsnClerk]) {
    const q = await queueOf(user);
    for (const item of q.sections.flatMap((s) => s.items)) {
      for (const action of item.actions) {
        assert.ok(action.endpoint.startsWith("/api/"), action.endpoint);
        const segments = action.endpoint.slice("/api/".length).split("/");
        const denied = await authorizeRoute("POST", segments, user);
        assert.equal(denied, null, `${user.email}: POST ${action.endpoint} (${item.kind} ${item.number}) is allowed`);
      }
    }
  }

  /* ───────── the item actions work against the real handlers (router order) ───────── */
  const { API_EXTENSIONS } = await import("../src/server/api/ext/index");
  const { runAction } = await import("../src/server/api/actions");
  type Act = { endpoint: string; body?: Record<string, unknown> };
  const decide = async (action: Act, user: SessionUser, extra: Record<string, unknown> = {}): Promise<{ status: number; body: Json }> => {
    const segments = action.endpoint.slice("/api/".length).split("/");
    const body = { ...(action.body ?? {}), ...extra };
    assert.equal(authorizeRoute("POST", segments, user), null, `${user.email} may call ${action.endpoint}`);
    try {
      const httpReq = new NextRequest(`http://localhost${action.endpoint}`, { method: "POST" });
      for (const ext of API_EXTENSIONS) {
        const res = await ext.post?.(httpReq, segments, body, user);
        if (res) return { status: res.status, body: await res.json() };
      }
      const [resource, id, verb] = segments;
      const res = await runAction(resource, Number(id), verb, undefined, body, user);
      return { status: res.status, body: await res.json() };
    } catch (error) {
      const e = error as { status?: number; message?: string };
      return { status: e.status ?? 500, body: { error: e.message ?? String(error) } };
    }
  };
  const itemOf = async (user: SessionUser, kind: string, number: string) => {
    const found = sectionOf(await queueOf(user), kind)?.items.find((i) => i.number === number);
    assert.ok(found, `${number} is in the ${kind} inbox of ${user.email}`);
    return found;
  };
  const actionOf = (item: { actions: ApprovalAction[] }, kind: string): ApprovalAction => {
    const a = item.actions.find((x) => x.kind === kind);
    assert.ok(a, `action ${kind}`);
    return a;
  };

  // PO: approve within the limit; reject with the reason the dialog collects.
  const poApprove = await decide(actionOf(await itemOf(approver, "PURCHASE_ORDER", po1.number), "approve"), approver);
  assert.equal(poApprove.status, 200, JSON.stringify(poApprove.body));
  assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po1.id } })).status, "APPROVED");
  const poReject = await decide(actionOf(await itemOf(manager, "PURCHASE_ORDER", po2.number), "reject"), manager, { reason: "Price above the rate contract" });
  assert.equal(poReject.status, 200, JSON.stringify(poReject.body));
  assert.deepEqual(numbers(await queueOf(manager), "PURCHASE_ORDER"), [po5.number]);

  // BOM: the 409 ACTIVE_BOM_EXISTS follow-up the item offers resolves the clash.
  const bomApprove = actionOf(await itemOf(manager, "BOM", bom1.code), "approve");
  const clash = await decide(bomApprove, manager);
  assert.equal(clash.status, 409, JSON.stringify(clash.body));
  assert.equal(clash.body.code, "ACTIVE_BOM_EXISTS");
  const replace = bomApprove.onConflict?.ACTIVE_BOM_EXISTS?.[0];
  assert.ok(replace);
  const replaced = await decide(bomApprove, manager, replace.body);
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal((await prisma.bom.findUniqueOrThrow({ where: { id: bom1.id } })).status, "APPROVED");

  // Quality: the quick pass of a free-form incoming check records and posts it.
  const pass = await decide(actionOf(await itemOf(inspector, "QUALITY_CHECK", qcIncoming.number), "pass"), inspector);
  assert.equal(pass.status, 200, JSON.stringify(pass.body));
  const passed = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qcIncoming.id } });
  assert.equal(passed.result, "PASS");
  assert.ok(passed.dispositionPostedAt, "disposition posted with the decision");
  assert.ok(!numbers(await queueOf(inspector), "QUALITY_CHECK").includes(qcIncoming.number));

  // Stock adjustment: reject with a reason.
  const seReject = await decide(actionOf(await itemOf(storeManager, "STOCK_ENTRY", se1.number), "reject"), storeManager, { reason: "Recount first" });
  assert.equal(seReject.status, 200, JSON.stringify(seReject.body));
  assert.deepEqual(numbers(await queueOf(storeManager), "STOCK_ENTRY"), []);

  // HSN: approve writes the proposed code onto the item.
  const hsnApprove = await decide(actionOf(await itemOf(hsnClerk, "HSN", rm.code), "approve"), hsnClerk);
  assert.equal(hsnApprove.status, 200, JSON.stringify(hsnApprove.body));
  assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: rm.id } })).hsnCode, "72085190");
  assert.deepEqual(numbers(await queueOf(hsnClerk), "HSN"), []);

  // Timesheets: approve the person-week group with its entry ids.
  const tsApprove = await decide(actionOf((sectionOf(await queueOf(pe), "TIMESHEET")!.items[0]), "approve"), pe);
  assert.equal(tsApprove.status, 200, JSON.stringify(tsApprove.body));
  assert.equal((await prisma.timesheet.findUniqueOrThrow({ where: { id: ts1.id } })).status, "APPROVED");
  assert.equal(sectionOf(await queueOf(pe), "TIMESHEET")?.items.length, 0);

  /* ───────── deciding a project through the lifecycle routes (C1) updates the inbox ───────── */
  const req = new NextRequest("http://localhost/api/pm-projects");
  // The routes the project items point at (C1 projectLifecycle): pm read + APPROVE_PROJECT.
  assert.equal(authorizeRoute("POST", ["pm-projects", String(pPending.id), "approve"], sponsor), null);
  const approve = await pmExt.post?.(req, ["pm-projects", String(pPending.id), "approve"], {}, sponsor);
  assert.ok(approve, "POST /pm-projects/:id/approve is served");
  assert.equal(approve.status, 200, JSON.stringify(await approve.clone().json()));
  const shortReason = await pmExt.post?.(req, ["pm-projects", String(pResubmitted.id), "reject"], { reason: "no" }, sponsor);
  assert.equal(shortReason?.status, 422, "a rejection needs the reason the inbox asks for (3+ characters)");
  const reject = await pmExt.post?.(req, ["pm-projects", String(pResubmitted.id), "reject"], { reason: "Scope unclear" }, sponsor);
  assert.equal(reject?.status, 200);
  assert.deepEqual(numbers(await queueOf(sponsor), "PROJECT"), [], "approved and rejected projects leave the inbox");
  assert.deepEqual(numbers(await queueOf(admin), "PROJECT"), [pSponsorOwn.code]);
  const own = await pmExt.post?.(req, ["pm-projects", String(pSponsorOwn.id), "approve"], {}, sponsor);
  assert.equal(own?.status, 403, "the submitter cannot approve: the inbox hid it for the same reason");
  const refused = await pmExt.post?.(req, ["pm-projects", String(pSponsorOwn.id), "approve"], {}, buyer);
  assert.equal(refused?.status, 403, "no APPROVE_PROJECT grant: no project section and no approval");
});

it("approvals inbox: IST ages, releases and BOM approvals the endpoint would refuse, QC quick verdicts and dispositions", async () => {
  // Same database as the test above: every record here is numbered *-RV-* and only those are checked.
  const { prisma } = db;
  const { approvalQueue, approvalCounts, APPROVAL_QUEUE_MAX_ITEMS } = await import("../src/server/api/approvalQueue");
  const { authorizeRoute } = await import("../src/server/api/rbac");
  const { API_EXTENSIONS } = await import("../src/server/api/ext/index");
  const { runAction } = await import("../src/server/api/actions");

  const company = await prisma.company.findFirstOrThrow({ orderBy: { id: "asc" } });
  await prisma.company.update({
    where: { id: company.id },
    data: { requireWorkOrderRelease: true, releaseRequiresSchedule: true, requireBomApproval: true, requireProjectApproval: true },
  });
  const row = await prisma.user.create({ data: { email: "aq-rv-admin@test", name: "Review Admin", role: "ADMIN", passwordHash: "x" } });
  const admin: SessionUser = { id: row.id, email: row.email, name: row.name, role: "ADMIN" };
  const supplier = await prisma.party.create({ data: { code: "SUP-RV", name: "Sample Fasteners Co", type: "SUPPLIER" } });
  const customer = await prisma.party.create({ data: { code: "CUS-RV", name: "Sample Pumps Ltd", type: "CUSTOMER" } });
  const rm = await prisma.item.create({ data: { code: "RV-RM", name: "Flat bar 40x6", type: "RAW_MATERIAL", gstRate: 18, purchaseRate: 80 } });
  const fg = await prisma.item.create({ data: { code: "RV-FG", name: "Pump frame", type: "FINISHED", gstRate: 18 } });

  // 20 Dec 2026, 01:30 IST (still 19 Dec in UTC).
  const now = new Date("2026-12-19T20:00:00.000Z");
  type Q = Awaited<ReturnType<typeof approvalQueue>>;
  type Item = Q["sections"][number]["items"][number];
  const queue = (kinds: ApprovalKind[]) => approvalQueue(admin, prisma, { now, kinds });
  const mine = (q: Q, kind: ApprovalKind): Record<string, Item> =>
    Object.fromEntries((q.sections.find((s) => s.kind === kind)?.items ?? []).filter((i) => i.number.includes("-RV-")).map((i) => [i.number, i]));
  const actionOf = (item: Item, kind: string): ApprovalAction => {
    const a = item.actions.find((x) => x.kind === kind);
    assert.ok(a, `${item.number}: action ${kind}`);
    return a;
  };
  const call = async (action: { endpoint: string; body?: Record<string, unknown> }, extra: Record<string, unknown> = {}): Promise<{ status: number; body: Json }> => {
    const segments = action.endpoint.slice("/api/".length).split("/");
    const body = { ...(action.body ?? {}), ...extra };
    assert.equal(authorizeRoute("POST", segments, admin), null, `POST ${action.endpoint} is a declared route`);
    try {
      const httpReq = new NextRequest(`http://localhost${action.endpoint}`, { method: "POST" });
      for (const ext of API_EXTENSIONS) {
        const res = await ext.post?.(httpReq, segments, body, admin);
        if (res) return { status: res.status, body: await res.json() };
      }
      const [resource, id, verb] = segments;
      const res = await runAction(resource, Number(id), verb, undefined, body, admin);
      return { status: res.status, body: await res.json() };
    } catch (error) {
      const e = error as { status?: number; message?: string };
      return { status: e.status ?? 500, body: { error: e.message ?? String(error) } };
    }
  };

  /* ───────── ages are IST calendar days ───────── */
  const mkPo = (number: string, date: string) => prisma.purchaseOrder.create({
    data: {
      number, date: new Date(date), partyId: supplier.id, status: "PENDING_APPROVAL", total: 1200, subtotal: 1200,
      lines: { create: [{ itemId: rm.id, description: "Flat bar", qty: 15, rate: 80 }] },
    },
  });
  await mkPo("PO-RV-1", "2026-12-19T00:00:00.000Z"); // business date 19 Dec (stored as 05:30 IST)
  await mkPo("PO-RV-2", "2026-12-20T00:00:00.000Z"); // business date 20 Dec: today, although "after" 01:30 IST
  const po3 = await mkPo("PO-RV-3", "2026-12-15T00:00:00.000Z");
  await prisma.auditLog.create({
    data: { userEmail: admin.email, userId: admin.id, action: "SUBMIT", entity: "PurchaseOrder", entityId: po3.id, createdAt: new Date("2026-12-19T18:29:00.000Z") }, // 19 Dec 23:59 IST
  });
  const ages = Object.fromEntries(Object.values(mine(await queue(["PURCHASE_ORDER"]), "PURCHASE_ORDER")).map((i) => [i.number, i.ageDays]));
  assert.deepEqual(ages, { "PO-RV-1": 1, "PO-RV-2": 0, "PO-RV-3": 1 }, "yesterday's PO and last night's submission are one day old at 01:30 IST");

  /* ───────── work orders the release would refuse are listed as blocked, without a button ───────── */
  const project = await prisma.project.create({ data: { code: "PRJ-RV-1", name: "Pump skid", status: "PLANNING", submittedAt: now, submittedById: admin.id } });
  const bomReview = await prisma.bom.create({
    data: { code: "BOM-RV-1", name: "Pump frame", finishedItemId: fg.id, status: "UNDER_REVIEW", submittedAt: now, items: { create: [{ itemId: rm.id, qty: 2 }] } },
  });
  const planned = { plannedStart: new Date("2026-12-21T03:30:00.000Z"), plannedEnd: new Date("2026-12-21T12:30:00.000Z") };
  const mkJc = (number: string, data: Record<string, unknown>, op: Record<string, unknown> = planned) => prisma.jobcard.create({
    data: {
      number, date: new Date("2026-12-18T00:00:00.000Z"), itemDescription: "Pump frame", itemId: fg.id, qtyOrdered: 2, status: "DRAFT", ...data,
      operations: { create: [{ sequence: 10, processName: "Cutting", ...op }] },
    },
  });
  await mkJc("JC-RV-1", { projectId: project.id, endDate: new Date("2026-12-19T00:00:00.000Z") }); // project not approved; due yesterday (IST)
  await mkJc("JC-RV-2", { bomId: bomReview.id, endDate: new Date("2026-12-20T00:00:00.000Z") }); // BOM under review; due today
  const jcNoted = await mkJc("JC-RV-3", {}); // round-1 link: only the BOM timeline note
  await prisma.jobcardNote.create({ data: { jobcardId: jcNoted.id, kind: "BOM", authorId: admin.id, body: "Planned from BOM BOM-RV-1 — Pump frame (rev 1) for 2 unit(s)" } });
  const jcFree = await mkJc("JC-RV-4", { itemDescription: "Spacer plates" }); // nothing in the way
  await mkJc("JC-RV-5", {}, { plannedStart: null, plannedEnd: null }); // not scheduled (releaseRequiresSchedule)

  const wo = mine(await queue(["WORK_ORDER"]), "WORK_ORDER");
  assert.deepEqual(Object.keys(wo).sort(), ["JC-RV-1", "JC-RV-2", "JC-RV-3", "JC-RV-4", "JC-RV-5"]);
  const blockedJcs = ["JC-RV-1", "JC-RV-2", "JC-RV-3", "JC-RV-5"];
  for (const n of blockedJcs) {
    assert.equal(wo[n].statusLabel, "Blocked", n);
    assert.deepEqual(wo[n].actions, [], `${n}: no Release button that could only be refused`);
  }
  assert.ok(wo["JC-RV-1"].notes.some((n) => /Project PRJ-RV-1 is not approved yet/.test(n)), wo["JC-RV-1"].notes.join(" | "));
  assert.ok(wo["JC-RV-2"].notes.some((n) => /BOM BOM-RV-1 is under review/.test(n)), wo["JC-RV-2"].notes.join(" | "));
  assert.ok(wo["JC-RV-3"].notes.some((n) => /BOM BOM-RV-1 is under review/.test(n)), "a round-1 jobcard's BOM is read from its BOM note, as the release reads it");
  assert.match(wo["JC-RV-3"].title, /BOM BOM-RV-1/);
  assert.ok(wo["JC-RV-5"].notes.some((n) => /not scheduled/.test(n)));
  assert.ok(wo["JC-RV-1"].notes.some((n) => /^Was due/.test(n)), "due yesterday in IST");
  assert.ok(!wo["JC-RV-2"].notes.some((n) => /^Was due/.test(n)), "due today in IST is not overdue (UTC still says yesterday)");
  assert.deepEqual(wo["JC-RV-4"].actions.map((a) => a.kind), ["release"]);
  assert.match(wo["JC-RV-4"].actions[0].confirm ?? "", /No BOM is linked/);
  for (const n of blockedJcs) {
    const refused = await call({ endpoint: wo[n].approveEndpoint! });
    assert.equal(refused.status, 409, `${n}: the release endpoint refuses it too — ${JSON.stringify(refused.body)}`);
  }
  const released = await call(actionOf(wo["JC-RV-4"], "release"));
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.ok((await prisma.jobcard.findUniqueOrThrow({ where: { id: jcFree.id } })).releasedAt);
  assert.equal(mine(await queue(["WORK_ORDER"]), "WORK_ORDER")["JC-RV-4"], undefined, "a released work order leaves the inbox");

  /* ───────── a BOM approval waits for its project and its finished item ───────── */
  const bomProject = await prisma.bom.create({
    data: {
      code: "BOM-RV-2", name: "Pump frame for the skid", finishedItemId: fg.id, status: "UNDER_REVIEW", kind: "PROJECT", projectId: project.id,
      submittedAt: now, items: { create: [{ itemId: rm.id, qty: 3 }] },
    },
  });
  let boms = mine(await queue(["BOM"]), "BOM");
  assert.deepEqual(boms["BOM-RV-2"].actions.map((a) => a.label), ["Send back"], "no Approve while the project is not approved");
  assert.equal(boms["BOM-RV-2"].statusLabel, "Waiting for project");
  assert.ok(boms["BOM-RV-2"].notes.some((n) => /Project PRJ-RV-1 is not approved yet/.test(n)));
  assert.deepEqual(boms["BOM-RV-1"].actions.map((a) => a.kind), ["approve", "reject"]);
  const early = await call({ endpoint: `/api/boms/${bomProject.id}/approve` });
  assert.equal(early.status, 409, JSON.stringify(early.body));

  await prisma.project.update({ where: { id: project.id }, data: { approvedAt: now } });
  boms = mine(await queue(["BOM"]), "BOM");
  assert.deepEqual(boms["BOM-RV-2"].actions.map((a) => a.kind), ["approve", "reject"], "approvable once the project is approved");
  assert.deepEqual(mine(await queue(["WORK_ORDER"]), "WORK_ORDER")["JC-RV-1"].actions.map((a) => a.kind), ["release"], "and its work order releasable");

  await prisma.item.update({ where: { id: fg.id }, data: { isActive: false } });
  boms = mine(await queue(["BOM"]), "BOM");
  assert.deepEqual(boms["BOM-RV-1"].actions.map((a) => a.label), ["Send back"], "no Approve for an inactive finished item");
  assert.ok(boms["BOM-RV-1"].notes.some((n) => /Finished item RV-FG is inactive/.test(n)));
  assert.equal((await call({ endpoint: `/api/boms/${bomReview.id}/approve` })).status, 422);
  await prisma.item.update({ where: { id: fg.id }, data: { isActive: true } });

  /* ───────── quality checks: quick verdicts need a quantity and say what they post ───────── */
  const grn = await prisma.gRN.create({
    data: { number: "GRN-RV-1", date: now, partyId: supplier.id, status: "PENDING", lines: { create: [{ itemId: rm.id, qty: 6 }] } },
    include: { lines: true },
  });
  const qcNoQty = await prisma.qualityCheck.create({
    data: { number: "QC-RV-1", date: now, refType: "GRN", refNo: grn.number, grnId: grn.id, grnLineId: grn.lines[0].id, stage: "INCOMING", autoCreated: true },
  });
  const dc = await prisma.dispatchChallan.create({ data: { number: "DC-RV-1", date: now, partyId: customer.id, status: "DRAFT", lines: { create: [{ itemId: fg.id, qty: 5 }] } } });
  await prisma.qualityCheck.create({
    data: { number: "QC-RV-2", date: now, refType: "DISPATCH", refNo: dc.number, dispatchId: dc.id, stage: "PRE_DISPATCH", autoCreated: true, inspectedQty: 5 },
  });
  const dcSplit = await prisma.dispatchChallan.create({
    data: { number: "DC-RV-2", date: now, partyId: customer.id, status: "DRAFT", lines: { create: [{ itemId: fg.id, qty: 3 }, { itemId: rm.id, qty: 2 }] } },
  });
  const qcPartial = await prisma.qualityCheck.create({
    data: {
      number: "QC-RV-3", date: now, refType: "DISPATCH", refNo: dcSplit.number, dispatchId: dcSplit.id, stage: "PRE_DISPATCH", autoCreated: true,
      result: "FAIL", inspectedQty: 5, acceptedQty: 3, rejectedQty: 2, decidedAt: now, decidedById: admin.id,
    },
  });
  const batch = await prisma.productionBatch.create({ data: { number: "PB-RV-1", date: now, itemId: fg.id, status: "COMPLETED", qtyPlanned: 4, qtyProduced: 4, completedAt: now } });
  const qcReturn = await prisma.qualityCheck.create({
    data: {
      number: "QC-RV-4", date: now, refType: "PRODUCTION", refNo: batch.number, productionBatchId: batch.id, stage: "FINAL", autoCreated: true,
      result: "FAIL", inspectedQty: 4, acceptedQty: 0, rejectedQty: 4, rejectDisposition: "RETURN_TO_VENDOR", decidedAt: now, decidedById: admin.id,
    },
  });
  const qcRework = await prisma.qualityCheck.create({
    data: {
      number: "QC-RV-5", date: now, refType: "JOBCARD", refNo: jcFree.number, jobcardId: jcFree.id, stage: "FINAL", autoCreated: true,
      result: "FAIL", inspectedQty: 2, acceptedQty: 0, rejectedQty: 2, rejectDisposition: "REWORK", decidedAt: now, decidedById: admin.id,
    },
  });

  const qc = mine(await queue(["QUALITY_CHECK"]), "QUALITY_CHECK");
  assert.deepEqual(Object.keys(qc).sort(), ["QC-RV-1", "QC-RV-2", "QC-RV-3", "QC-RV-4", "QC-RV-5"]);

  // No inspected quantity: an all-or-nothing FAIL would be refused (and a PASS would accept nothing).
  assert.deepEqual(qc["QC-RV-1"].actions, []);
  assert.ok(qc["QC-RV-1"].notes.some((n) => /No inspected quantity/.test(n)));
  const blindFail = await call({ endpoint: `/api/quality/${qcNoQty.id}/result`, body: { result: "FAIL" } }, { remarks: "Rust on the bars" });
  assert.equal(blindFail.status, 422, JSON.stringify(blindFail.body));

  // A pre-dispatch fail cancels the draft challan: the dialog says so, and it does.
  const dispatchFail = actionOf(qc["QC-RV-2"], "fail");
  assert.match(dispatchFail.reason?.message ?? "", /draft challan DC-RV-1 is cancelled/);
  assert.match(actionOf(qc["QC-RV-2"], "pass").confirm ?? "", /DC-RV-1 is cleared to ship/);
  const failed = await call(dispatchFail, { remarks: "Paint peeling on every frame" });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dc.id } })).status, "CANCELLED");

  // A partial pre-dispatch verdict is split per line on the dispatch: a disposition cannot settle it.
  assert.deepEqual(qc["QC-RV-3"].actions, []);
  assert.equal(qc["QC-RV-3"].link, `/dispatch/${dcSplit.id}`);
  assert.ok(qc["QC-RV-3"].notes.some((n) => /per-line split/.test(n) && /DC-RV-2/.test(n)), qc["QC-RV-3"].notes.join(" | "));
  const viaDisposition = await call({ endpoint: `/api/quality/${qcPartial.id}/disposition` }, { rejectDisposition: "SCRAP", reason: "Dented in packing" });
  assert.equal(viaDisposition.status, 409, JSON.stringify(viaDisposition.body));
  assert.equal(viaDisposition.body.code, "DISPOSITION_PENDING");
  assert.deepEqual(mine(await queue(["QUALITY_CHECK"]), "QUALITY_CHECK")["QC-RV-3"].actions, [], "still only the dispatch inspection can settle it");

  // Return to vendor never posts on a completed batch: the disposition is chosen again, not re-posted.
  assert.deepEqual(qc["QC-RV-4"].actions.map((a) => a.label), ["Record disposition"]);
  assert.deepEqual(qc["QC-RV-4"].actions[0].dispositions?.map((d) => d.value), ["REWORK", "SCRAP", "USE_AS_IS"]);
  assert.ok(qc["QC-RV-4"].notes.some((n) => /Return to vendor does not apply/.test(n)));
  const repost = await call({ endpoint: `/api/quality/${qcReturn.id}/disposition`, body: {} });
  assert.equal(repost.status, 409, JSON.stringify(repost.body));
  assert.equal(repost.body.code, "DISPOSITION_PENDING", "posting the recorded return to vendor is refused");

  // A recorded disposition posts as it is, or can be changed first.
  assert.deepEqual(qc["QC-RV-5"].actions.map((a) => a.label), ["Post disposition", "Change disposition"]);
  assert.deepEqual(qc["QC-RV-5"].actions[0].body, {});
  assert.deepEqual(qc["QC-RV-5"].actions[1].dispositions?.map((d) => d.value), ["REWORK", "SCRAP", "USE_AS_IS"]);
  assert.match(qc["QC-RV-5"].actions[1].reason?.message ?? "", /2 .*rejected/);
  assert.ok(qc["QC-RV-5"].notes.some((n) => /Disposition: Rework/.test(n)));
  const posted = await call(qc["QC-RV-5"].actions[0]);
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  assert.ok((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qcRework.id } })).dispositionPostedAt);
  assert.deepEqual(Object.keys(mine(await queue(["QUALITY_CHECK"]), "QUALITY_CHECK")).sort(), ["QC-RV-1", "QC-RV-3", "QC-RV-4"], "decided and posted checks leave the inbox");

  /* ───────── a bad page size falls back to the default; counts agree with the queue ───────── */
  const lax = await approvalQueue(admin, prisma, { now, take: Number.NaN });
  assert.deepEqual(lax.sections.filter((s) => s.error).map((s) => s.kind), [], "no section fails on a NaN take");
  for (const s of lax.sections) assert.equal(s.items.length, Math.min(s.count, APPROVAL_QUEUE_MAX_ITEMS), s.kind);
  const full = await approvalQueue(admin, prisma, { now });
  const counts = await approvalCounts(admin, prisma, { now });
  assert.deepEqual(counts.byKind, full.counts);
  assert.ok(full.counts.STOCK_ENTRY > 0, "the stock-entry count comes from a count query, not the valued list");
});
