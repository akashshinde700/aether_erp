import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { canCreateJobcard } from "../src/lib/permissions";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function call(promise: Promise<Response | null>): Promise<{ status: number; body: Json }> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}

it("jobcard create is withheld from Department Heads in the UI helper", () => {
  assert.equal(canCreateJobcard("DEPARTMENT_HEAD"), false);
  assert.equal(canCreateJobcard("PROJECT_ENGINEER"), true);
  assert.equal(canCreateJobcard("ADMIN"), true);
  assert.equal(canCreateJobcard("OPERATOR"), false);
  assert.equal(canCreateJobcard("VENDOR"), false);
});

it("department create links the head user; user create/update carry departmentId; jobcard create roles", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createMaster, updateMaster } = await import("../src/server/api/masters");
    const { createDoc } = await import("../src/server/api/documents");
    const passwordHash = "unused";
    const adminRow = await prisma.user.create({ data: { email: "ui-admin@test", name: "UI Admin", role: "ADMIN", passwordHash } });
    const headRow = await prisma.user.create({ data: { email: "ui-head@test", name: "UI Head", role: "DEPARTMENT_HEAD", passwordHash } });
    const peRow = await prisma.user.create({ data: { email: "ui-pe@test", name: "UI PE", role: "PROJECT_ENGINEER", passwordHash } });
    const otherPe = await prisma.user.create({ data: { email: "ui-pe2@test", name: "UI PE 2", role: "PROJECT_ENGINEER", passwordHash } });
    const customer = await prisma.party.create({ data: { code: "UI-CUS", name: "UI Customer", type: "CUSTOMER", stateCode: 27 } });
    const asUser = (row: { id: number; email: string; name: string; role: string; departmentId?: number | null }): SessionUser => ({
      id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: row.departmentId ?? null, partyId: null,
    });
    const admin = asUser(adminRow);

    // Department create → head is linked into the department (DH row scoping reads User.departmentId).
    const dep = await call(createMaster("departments", { name: "Machining", code: "MCH", headUserId: headRow.id }, admin));
    assert.equal(dep.status, 200, JSON.stringify(dep.body));
    const depId = Number(dep.body.id);
    const head = await prisma.user.findUniqueOrThrow({ where: { id: headRow.id } });
    assert.equal(head.departmentId, depId);
    assert.equal((await prisma.department.findUniqueOrThrow({ where: { id: depId } })).headUserId, headRow.id);

    // New-user form sends departmentId as a string from the select.
    const created = await call(createMaster("users", {
      name: "New Operator", email: "ui-op@example.com", role: "OPERATOR", password: "password123", departmentId: String(depId), partyId: "", canApproveHsn: "false",
    }, admin));
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const op = await prisma.user.findUniqueOrThrow({ where: { id: Number(created.body.id) } });
    assert.equal(op.departmentId, depId);

    // Edit-user dialog: blank password keeps the hash, department can be cleared, status toggled.
    const edited = await call(updateMaster("users", String(op.id), {
      name: "Renamed Operator", role: "OPERATOR", departmentId: "", partyId: "", isActive: "false", password: "",
    }, admin));
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const after = await prisma.user.findUniqueOrThrow({ where: { id: op.id } });
    assert.equal(after.name, "Renamed Operator");
    assert.equal(after.departmentId, null);
    assert.equal(after.isActive, false);
    assert.equal(after.passwordHash, op.passwordHash);

    // Jobcard create: Department Head → 403; Project Engineer always owns their jobcard.
    const jobBody = { partyId: customer.id, date: "2026-12-20", qtyOrdered: 5, itemDescription: "Shaft", lines: [{ processName: "Turning" }] };
    const dh = await call(createDoc("jobcards", jobBody, asUser({ ...head, departmentId: depId })));
    assert.equal(dh.status, 403, JSON.stringify(dh.body));
    const pe = await call(createDoc("jobcards", { ...jobBody, projectEngineerId: otherPe.id }, asUser(peRow)));
    assert.equal(pe.status, 200, JSON.stringify(pe.body));
    const card = await prisma.jobcard.findUniqueOrThrow({ where: { id: Number(pe.body.id) } });
    assert.equal(card.projectEngineerId, peRow.id);
  } finally {
    await db.cleanup();
  }
});
