import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import type { NextRequest } from "next/server";
import { PDFDocument } from "pdf-lib";
import bcrypt from "bcryptjs";
import { SignJWT } from "jose";
import type { SessionUser } from "../src/lib/auth";
import { businessDay } from "../src/lib/format";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    const text = await response.text();
    let body: Json = {};
    try { body = JSON.parse(text); } catch { body = { raw: text }; }
    return { status: response.status, body };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    if (error instanceof Response) return { status: error.status, body: await error.json() };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "Expected a useful error");
}

it("jobcard write gates, delegation chain, operation ownership, vendor drawings, row scope and session revocation", { timeout: 180_000 }, async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const storedNames: string[] = [];
  try {
    const { jobcardWriteAccessError, customerMaterialWhereForUser } = await import("../src/lib/scoping");
    const { runAction, runOperationStatus } = await import("../src/server/api/actions");
    const { createAssignment, createDepartmentTasks } = await import("../src/server/api/assignments");
    const { assignOperationTasks } = await import("../src/server/api/operationTasks");
    const { uploadAttachments, deleteAttachment, downloadAttachment, listAttachments } = await import("../src/server/api/attachments");
    const { createVendorDelivery } = await import("../src/server/api/vendorFlow");
    const { listResource, updateMaster } = await import("../src/server/api/masters");
    const { saveUpload } = await import("../src/lib/attachments");
    const auth = await import("../src/lib/auth");

    const date = new Date("2026-12-18T09:00:00.000Z");
    const passwordHash = "unused";
    const deptA = await prisma.department.create({ data: { code: "AZ-A", name: "Dept A" } });
    const deptB = await prisma.department.create({ data: { code: "AZ-B", name: "Dept B" } });
    const supplierA = await prisma.party.create({ data: { code: "AZ-SUP-A", name: "Supplier A", type: "SUPPLIER" } });
    const supplierB = await prisma.party.create({ data: { code: "AZ-SUP-B", name: "Supplier B", type: "SUPPLIER" } });
    const customer = await prisma.party.create({ data: { code: "AZ-CUS", name: "Customer", type: "CUSTOMER", stateCode: 27 } });
    const mk = (email: string, role: string, extra: { departmentId?: number; partyId?: number } = {}) =>
      prisma.user.create({ data: { email, name: email.split("@")[0], role: role as SessionUser["role"], passwordHash, ...extra } });
    const asUser = (row: { id: number; email: string; name: string; role: string; departmentId?: number | null; partyId?: number | null }): SessionUser => ({
      id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: row.departmentId, partyId: row.partyId,
    });
    const admin = asUser(await mk("az-admin@test", "ADMIN"));
    const staff = asUser(await mk("az-staff@test", "STAFF"));
    const pe = asUser(await mk("az-pe@test", "PROJECT_ENGINEER"));
    const pe2 = asUser(await mk("az-pe2@test", "PROJECT_ENGINEER"));
    const dhA = asUser(await mk("az-dha@test", "DEPARTMENT_HEAD", { departmentId: deptA.id }));
    const dhB = asUser(await mk("az-dhb@test", "DEPARTMENT_HEAD", { departmentId: deptB.id }));
    const opA = asUser(await mk("az-opa@test", "OPERATOR", { departmentId: deptA.id }));
    const opA2 = asUser(await mk("az-opa2@test", "OPERATOR", { departmentId: deptA.id }));
    const vendorA = asUser(await mk("az-va@test", "VENDOR", { partyId: supplierA.id }));
    const vendorB = asUser(await mk("az-vb@test", "VENDOR", { partyId: supplierB.id }));

    const jobcard = await prisma.jobcard.create({
      data: { number: "JC-AZ-1", date, itemDescription: "Authz job", qtyOrdered: 1, status: "IN_PROGRESS", projectEngineerId: pe.id, assignedOperatorId: opA.id },
    });
    const otherCard = await prisma.jobcard.create({
      data: { number: "JC-AZ-2", date, itemDescription: "Other job", qtyOrdered: 1, status: "IN_PROGRESS", projectEngineerId: pe2.id },
    });

    // ── jobcardWriteAccessError matrix ──
    for (const user of [admin, staff, pe]) assert.equal(jobcardWriteAccessError(user, jobcard), null, `${user.role} may write`);
    for (const user of [pe2, dhA, opA, vendorA]) assert.equal(jobcardWriteAccessError(user, jobcard)?.status, 403, `${user.email} may not write`);

    // A real three-page drawing on the jobcard.
    const pdf = await PDFDocument.create();
    for (const size of [200, 300, 400]) pdf.addPage([size, size]);
    const pdfBytes = await pdf.save();
    const stored = await saveUpload("az-drawing.pdf", "application/pdf", pdfBytes);
    storedNames.push(stored.storedName);
    const drawing = await prisma.attachment.create({
      data: { refType: "JOBCARD", refId: jobcard.id, filename: "az-drawing.pdf", storedName: stored.storedName, mimeType: "application/pdf", size: pdfBytes.length },
    });
    const otherStored = await saveUpload("az-other.pdf", "application/pdf", pdfBytes);
    storedNames.push(otherStored.storedName);
    const otherDrawing = await prisma.attachment.create({
      data: { refType: "JOBCARD", refId: jobcard.id, filename: "az-other.pdf", storedName: otherStored.storedName, mimeType: "application/pdf", size: pdfBytes.length },
    });

    // pe2 is not the owner but was handed pages 1–2 of the drawing by the admin.
    const peGrant = ok(await call(createAssignment({ attachmentId: drawing.id, assignedToId: pe2.id, pageNumbers: [1, 2] }, admin)));
    const peGrantId = Number(peGrant.id);

    // ── Fix 1: jobcards/status and jobcards/complete need write access ──
    for (const user of [dhA, opA, pe2]) {
      rejected(await call(runAction("jobcards", jobcard.id, "status", undefined, { status: "ON_HOLD" }, user)), 403);
      rejected(await call(runAction("jobcards", jobcard.id, "complete", undefined, {}, user)), 403);
    }
    assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: jobcard.id } })).status, "IN_PROGRESS");
    ok(await call(runAction("jobcards", jobcard.id, "status", undefined, { status: "ON_HOLD" }, pe)));
    ok(await call(runAction("jobcards", jobcard.id, "status", undefined, { status: "IN_PROGRESS" }, staff)));

    // ── Fix 1: attachment upload/delete on jobcards ──
    const noParse = () => ({ headers: new Headers(), formData: async () => { throw new Error("must not parse"); } }) as unknown as NextRequest;
    for (const user of [dhA, opA, pe2]) {
      rejected(await call(uploadAttachments(noParse(), user, "JOBCARD", jobcard.id)), 403);
      rejected(await call(deleteAttachment(user, otherDrawing.id)), 403);
    }
    // STAFF and the owner PE pass the write gate (and then hit the Content-Length rule).
    rejected(await call(uploadAttachments(noParse(), staff, "JOBCARD", jobcard.id)), 411);
    rejected(await call(uploadAttachments(noParse(), pe, "JOBCARD", jobcard.id)), 411);
    assert.ok(await prisma.attachment.findUnique({ where: { id: otherDrawing.id } }), "denied deletes keep the row");

    // ── Fix 1: createAssignment — owner PE, assigned PE and DH delegation chain ──
    rejected(await call(createAssignment({ attachmentId: otherDrawing.id, assignedToId: dhA.id, pageNumbers: [1] }, pe2)), 403);
    rejected(await call(createAssignment({ attachmentId: drawing.id, assignedToId: dhA.id, pageNumbers: [3] }, pe2)), 422);
    const peToDh = ok(await call(createAssignment({ attachmentId: drawing.id, assignedToId: dhA.id, departmentId: deptA.id, pageNumbers: [1, 2] }, pe2)));
    const peToDhId = Number(peToDh.id);
    assert.equal((await prisma.assignment.findUniqueOrThrow({ where: { id: peToDhId } })).parentAssignmentId, peGrantId,
      "an assigned PE passes work on as a child of their own assignment");
    // The DH (a read-only viewer of the card) can still delegate the pages they received.
    const delegated = ok(await call(createDepartmentTasks({ parentAssignmentId: peToDhId, operatorIds: [opA2.id], pageNumbers: [1] }, dhA)));
    const childId = Number(delegated.ids[0]);
    rejected(await call(createAssignment({ attachmentId: drawing.id, parentAssignmentId: peToDhId, assignedToId: opA.id, pageNumbers: [1] }, dhA)), 409);
    ok(await call(createAssignment({ attachmentId: drawing.id, parentAssignmentId: peToDhId, assignedToId: opA.id, departmentId: deptA.id, pageNumbers: [2] }, dhA)));
    // A DH of another department cannot use the chain at all.
    rejected(await call(createAssignment({ attachmentId: drawing.id, parentAssignmentId: peToDhId, assignedToId: opA.id, pageNumbers: [2] }, dhB)), 403);
    // Owner PE starts a fresh chain on the other drawing.
    ok(await call(createAssignment({ attachmentId: otherDrawing.id, assignedToId: dhA.id, departmentId: deptA.id, pageNumbers: [1] }, pe)));

    // The assigned PE may not submit while delegated work is still open.
    ok(await call(runAction("assignments", peGrantId, "start", undefined, {}, pe2)));
    rejected(await call(runAction("assignments", peGrantId, "complete", undefined, { completionRemarks: "too early" }, pe2)), 409);
    // Operator → DH → assigned PE review chain completes.
    const opChildren = await prisma.assignment.findMany({ where: { parentAssignmentId: peToDhId }, orderBy: { id: "asc" } });
    for (const child of opChildren) {
      const operator = child.assignedToId === opA2.id ? opA2 : opA;
      ok(await call(runAction("assignments", child.id, "start", undefined, {}, operator)));
      ok(await call(runAction("assignments", child.id, "complete", undefined, { completionRemarks: "done" }, operator)));
      ok(await call(runAction("assignments", child.id, "approve", undefined, { remarks: "ok" }, dhA)));
    }
    assert.ok(opChildren.some((child) => child.id === childId));
    ok(await call(runAction("assignments", peToDhId, "complete", undefined, { completionRemarks: "dept done" }, dhA)));
    ok(await call(runAction("assignments", peToDhId, "approve", undefined, { remarks: "ok" }, pe2)));
    ok(await call(runAction("assignments", peGrantId, "complete", undefined, { completionRemarks: "pages done" }, pe2)));

    // ── Fix 8 (API mirror) + listAttachments: non-owner PE sees only their drawing ──
    const pe2List = ok(await call(listAttachments(pe2, "JOBCARD", jobcard.id)));
    assert.deepEqual(pe2List.map((row: Json) => row.id), [drawing.id]);

    // ── Fix 2: operation takeover and runOperationStatus ownership ──
    const opRoutedA = await prisma.jobcardOperation.create({ data: { jobcardId: jobcard.id, processName: "Weld", sequence: 1, departmentId: deptA.id, instructions: "Use jig 4" } });
    const opUnrouted = await prisma.jobcardOperation.create({ data: { jobcardId: jobcard.id, processName: "Paint", sequence: 2, instructions: "RAL 7035" } });
    const opPlain = await prisma.jobcardOperation.create({ data: { jobcardId: jobcard.id, processName: "Pack", sequence: 3, departmentId: deptA.id } });
    // dhB can see the card only through a deptB drawing assignment.
    const opB = asUser(await mk("az-opb@test", "OPERATOR", { departmentId: deptB.id }));
    await prisma.assignment.create({ data: { attachmentId: otherDrawing.id, assignedById: admin.id, assignedToId: opB.id, departmentId: deptB.id, pageNumbers: JSON.stringify([3]) } });
    rejected(await call(assignOperationTasks(jobcard.id, opRoutedA.id, { userIds: [opB.id] }, dhB)), 403);
    assert.equal((await prisma.jobcardOperation.findUniqueOrThrow({ where: { id: opRoutedA.id } })).departmentId, deptA.id, "no re-route");
    rejected(await call(assignOperationTasks(jobcard.id, opRoutedA.id, { userIds: [opA.id] }, pe2)), 403);
    ok(await call(assignOperationTasks(jobcard.id, opRoutedA.id, { userIds: [opA.id] }, dhA)));
    assert.equal((await prisma.jobcardOperation.findUniqueOrThrow({ where: { id: opRoutedA.id } })).instructions, "Use jig 4",
      "instructions are kept when the request does not send them");
    ok(await call(assignOperationTasks(jobcard.id, opUnrouted.id, { userIds: [opB.id], instructions: "Two coats" }, dhB)));
    const claimed = await prisma.jobcardOperation.findUniqueOrThrow({ where: { id: opUnrouted.id } });
    assert.equal(claimed.departmentId, deptB.id, "an unrouted operation may be claimed");
    assert.equal(claimed.instructions, "Two coats");

    rejected(await call(runOperationStatus(jobcard.id, opPlain.id, { status: "IN_PROGRESS" }, dhB)), 403);
    rejected(await call(runOperationStatus(jobcard.id, opPlain.id, { status: "IN_PROGRESS" }, pe2)), 403);
    rejected(await call(runOperationStatus(jobcard.id, opPlain.id, { status: "IN_PROGRESS" }, opA2)), 403);
    assert.equal((await prisma.jobcardOperation.findUniqueOrThrow({ where: { id: opPlain.id } })).status, "NOT_STARTED");
    ok(await call(runOperationStatus(jobcard.id, opPlain.id, { status: "IN_PROGRESS" }, opA)));
    ok(await call(runOperationStatus(jobcard.id, opPlain.id, { status: "NOT_STARTED" }, dhA)));
    ok(await call(runOperationStatus(jobcard.id, opPlain.id, { status: "IN_PROGRESS" }, pe)));

    // ── Fix 10: vendor may open only the drawing of their own work order ──
    const request = { nextUrl: new URL("http://test.local/api/attachments/file/1") } as unknown as NextRequest;
    const vendorGrant = await prisma.assignment.create({
      data: { attachmentId: drawing.id, assignedById: pe.id, assignedToId: dhA.id, departmentId: deptA.id, pageNumbers: JSON.stringify([3]), status: "IN_PROGRESS" },
    });
    rejected(await call(downloadAttachment(vendorA, drawing.id, request)), 403);
    const item = await prisma.item.create({ data: { code: "AZ-PART", name: "Part", type: "SEMI_FINISHED" } });
    const vwo = await prisma.vendorWorkOrder.create({
      data: {
        number: "VWO-AZ-1", date, partyId: supplierA.id, jobcardId: jobcard.id, assignmentId: vendorGrant.id, departmentId: deptA.id, status: "ISSUED",
        lines: { create: { itemId: item.id, description: "Part", qtyOrdered: 5, qtySent: 5 } },
      },
      include: { lines: true },
    });
    const vendorDownload = await downloadAttachment(vendorA, drawing.id, request);
    assert.equal(vendorDownload.status, 200);
    assert.match(vendorDownload.headers.get("content-disposition") ?? "", /-pages-3\.pdf/);
    const vendorPdf = await PDFDocument.load(await vendorDownload.arrayBuffer());
    assert.equal(vendorPdf.getPageCount(), 1, "vendor gets only the pages of the linked assignment");
    assert.deepEqual(vendorPdf.getPage(0).getSize(), { width: 400, height: 400 });
    rejected(await call(downloadAttachment(vendorB, drawing.id, request)), 403);
    rejected(await call(downloadAttachment(vendorA, otherDrawing.id, request)), 403);
    rejected(await call(listAttachments(vendorA, "JOBCARD", jobcard.id)), 403);
    rejected(await call(deleteAttachment(vendorA, drawing.id)), 403);
    rejected(await call(uploadAttachments(noParse(), vendorA, "JOBCARD", jobcard.id)), 403);

    // ── Fix 3: the vendor cannot choose the delivery/GRN date ──
    const delivery = ok(await call(createVendorDelivery({
      workOrderId: vwo.id, date: "2020-01-01", lines: [{ workOrderLineId: vwo.lines[0].id, qty: 2 }],
    }, vendorA)));
    const today = businessDay().toISOString();
    const deliveryRow = await prisma.vendorDeliveryChallan.findFirstOrThrow({ where: { workOrderId: vwo.id, direction: "FROM_VENDOR" } });
    const grnRow = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(delivery.grnId) } });
    assert.equal(deliveryRow.date.toISOString(), today, "delivery challan uses the business day");
    assert.equal(grnRow.date.toISOString(), today, "auto-GRN uses the business day");
    await prisma.vendorWorkOrder.update({ where: { id: vwo.id }, data: { status: "CANCELLED" } });
    rejected(await call(downloadAttachment(vendorA, drawing.id, request)), 403);

    // ── Fix 4: customer-material rows follow jobcard scope ──
    const cmOwn = await prisma.customerMaterialMovement.create({ data: { partyId: customer.id, jobcardId: jobcard.id, date, kind: "IN", itemDescription: "Own steel", qty: 1 } });
    await prisma.customerMaterialMovement.create({ data: { partyId: customer.id, jobcardId: otherCard.id, date, kind: "IN", itemDescription: "Other steel", qty: 1 } });
    await prisma.customerMaterialMovement.create({ data: { partyId: customer.id, date, kind: "IN", itemDescription: "Legacy steel", qty: 1 } });
    const peRows = ok(await call(listResource("customer-material", pe)));
    assert.deepEqual(peRows.map((row: Json) => row.id), [cmOwn.id]);
    const dhRows = ok(await call(listResource("customer-material", dhA)));
    assert.deepEqual(dhRows.map((row: Json) => row.id), [cmOwn.id], "DH sees rows of jobcards with a department drawing");
    assert.equal(ok(await call(listResource("customer-material", admin))).length, 3);
    assert.equal(ok(await call(listResource("customer-material", staff))).length, 3);
    assert.equal(await prisma.customerMaterialMovement.count({ where: await customerMaterialWhereForUser(opB) }), 1);

    // ── Fix 5: sessions are revoked by password change and deactivation ──
    const sessionRow = await prisma.user.create({
      data: { email: "az-session@test", name: "Session User", role: "STAFF", passwordHash: await bcrypt.hash("old-password-1", 4) },
    });
    const signedIn = await auth.login("az-session@test", "old-password-1");
    assert.ok(signedIn);
    assert.equal(signedIn.sessionVersion, 0);
    const token = await auth.signSession(signedIn);
    const tokenUser = await auth.verifySessionToken(token);
    assert.ok(tokenUser);
    assert.ok(await auth.resolveFreshSessionUser(tokenUser), "a fresh session is valid");
    // Tokens minted before session versioning (no claim) stay valid for version-0 users.
    const legacySecret = new TextEncoder().encode(process.env.JWT_SECRET || "local-only-development-secret-not-for-deployment");
    const legacyToken = await new SignJWT({ id: sessionRow.id, email: sessionRow.email, name: sessionRow.name, role: "STAFF", canApproveHsn: false, partyId: null })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(legacySecret);
    const legacyUser = await auth.verifySessionToken(legacyToken);
    assert.ok(legacyUser);
    assert.equal(legacyUser.sessionVersion, 0, "a missing claim is read as version 0");
    assert.ok(await auth.resolveFreshSessionUser(legacyUser), "pre-migration sessions remain valid");

    ok(await call(updateMaster("users", String(sessionRow.id), { name: "Renamed" }, admin)));
    assert.ok(await auth.resolveFreshSessionUser(tokenUser), "a profile edit does not revoke sessions");
    ok(await call(updateMaster("users", String(sessionRow.id), { password: "new-password-2" }, admin)));
    assert.equal(await auth.resolveFreshSessionUser(tokenUser), null, "password reset revokes old sessions");
    assert.equal(await auth.resolveFreshSessionUser(legacyUser), null);
    assert.equal(await auth.login("az-session@test", "old-password-1"), null);
    const reSignedIn = await auth.login("az-session@test", "new-password-2");
    assert.ok(reSignedIn);
    assert.equal(reSignedIn.sessionVersion, 1);
    const newTokenUser = await auth.verifySessionToken(await auth.signSession(reSignedIn));
    assert.ok(newTokenUser);
    assert.ok(await auth.resolveFreshSessionUser(newTokenUser), "the new session is valid");
    ok(await call(updateMaster("users", String(sessionRow.id), { isActive: false }, admin)));
    ok(await call(updateMaster("users", String(sessionRow.id), { isActive: true }, admin)));
    assert.equal(await auth.resolveFreshSessionUser(newTokenUser), null, "deactivation revokes sessions even after reactivation");

    // ── Fix 7: a missing/inactive account still pays one bcrypt comparison ──
    type Compare = (password: string, hash: string) => Promise<boolean>;
    const spied = bcrypt as unknown as { compare: Compare };
    const originalCompare = spied.compare;
    let compares = 0;
    spied.compare = async (password, hash) => {
      compares += 1;
      return originalCompare(password, hash);
    };
    try {
      assert.equal(await auth.login("az-session@test", "wrong-password"), null);
      assert.equal(compares, 1, "spy observes the real-account comparison");
      assert.equal(await auth.login("nobody-at-all@test", "wrong-password"), null);
      assert.equal(compares, 2, "missing account runs a dummy comparison");
      await prisma.user.update({ where: { id: sessionRow.id }, data: { isActive: false } });
      assert.equal(await auth.login("az-session@test", "new-password-2"), null);
      assert.equal(compares, 3, "inactive account runs a dummy comparison");
    } finally {
      spied.compare = originalCompare;
    }
  } finally {
    const { removeStored } = await import("../src/lib/attachments");
    for (const storedName of storedNames) await removeStored(storedName);
    await db.cleanup();
  }
});

it("jobcard detail page mirrors listAttachments' non-owner PE restriction and the jobcard write gate", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "..", "src", "app", "(dashboard)", "jobcards", "[id]", "page.tsx"), "utf8");
  assert.match(source, /restrictEngineerAttachments\s*=\s*user\.role === "PROJECT_ENGINEER"[\s\S]*?j\.projectEngineerId !== user\.id[\s\S]*?j\.assignedOperatorId !== user\.id/);
  assert.match(source, /restrictEngineerAttachments \? \{ assignments: \{ some: \{ assignedToId: user\.id, status: \{ not: "CANCELLED" \} \} \} \}/);
  assert.match(source, /jobcardWriteAccessError\(user, j\)/);
  assert.doesNotMatch(source, /\["ADMIN", "MANAGER", "PROJECT_ENGINEER"\]\.includes\(user\?\.role/, "upload button follows the shared write gate");
});
