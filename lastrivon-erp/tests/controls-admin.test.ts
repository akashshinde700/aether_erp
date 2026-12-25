import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 · A1 controlsAdmin: GET/PUT /controls, /user-grants, the warehouse master (POST /warehouses,
 * PUT /warehouses/:id) and the controls / flowControls seeds. Runs on a database built from
 * prisma/migrations with no seed, so every default asserted here comes from SQL.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null> | undefined): Promise<CallResult> {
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
  assert.ok(result.body.error, "error message");
  if (pattern) assert.match(String(result.body.error), pattern);
}

type Role = SessionUser["role"];
type UserKey = "admin" | "mgr" | "staff" | "staff2" | "pe" | "dh" | "op" | "vendor" | "inactive";

describe("controls admin (A1)", () => {
  let db: TestDb;
  let api: typeof import("../src/server/api/controls");
  let ext: typeof import("../src/server/api/ext/controls")["controlsExt"];
  let rbac: typeof import("../src/server/api/rbac");
  let grants: typeof import("../src/lib/grants");
  let controls: typeof import("../src/lib/controls");
  let meta: typeof import("../src/components/controls/meta");
  const u = {} as Record<UserKey, SessionUser>;
  const req = new Request("http://localhost/api/x") as unknown as NextRequest;
  let companyId = 0;

  before(async () => {
    db = await setupPrismaTestDb();
    api = await import("../src/server/api/controls");
    ext = (await import("../src/server/api/ext/controls")).controlsExt;
    rbac = await import("../src/server/api/rbac");
    grants = await import("../src/lib/grants");
    controls = await import("../src/lib/controls");
    meta = await import("../src/components/controls/meta");
    const roles: [UserKey, Role, boolean][] = [
      ["admin", "ADMIN", true], ["mgr", "MANAGER", true], ["staff", "STAFF", true], ["staff2", "STAFF", true],
      ["pe", "PROJECT_ENGINEER", true], ["dh", "DEPARTMENT_HEAD", true], ["op", "OPERATOR", true], ["vendor", "VENDOR", true],
      ["inactive", "STAFF", false],
    ];
    for (const [key, role, isActive] of roles) {
      const row = await db.prisma.user.create({ data: { email: `${key}@a1.test`, name: `A1 ${key}`, passwordHash: "unused", role, isActive } });
      u[key] = { id: row.id, email: row.email, name: row.name, role };
    }
  });

  after(async () => {
    await db?.cleanup();
  });

  /* ───────── controls ───────── */

  it("defaults: GET /controls without a Company row, then SQL defaults on a fresh Company row", async () => {
    const none = ok(await call(ext.get?.(req, ["controls"], u.staff)));
    assert.equal(none.companyId, null);
    for (const f of controls.CONTROL_FLAGS) assert.equal(none[f], false, f);
    assert.equal(none.poApprovalLimit, null);
    assert.equal(none.matchRateTolerancePct, 2);
    assert.equal(none.productionTolerancePct, 10);
    assert.equal(none.overheadPct, 0);
    assert.equal(none.fyStartMonth, 4);
    assert.equal(none.bankAccountNo, null);
    assert.equal(none.bankAccountNoMasked, null);
    rejected(await call(ext.put?.(req, ["controls"], { enforceQcGate: true }, u.admin)), 409, /company profile first/);

    companyId = (await db.prisma.company.create({ data: { name: "A1 Works", gstin: "27AAAAA0000A1Z5" } })).id;
    const fresh = ok(await call(ext.get?.(req, ["controls"], u.op)));
    assert.equal(fresh.companyId, companyId);
    // Vendor-portal logins are external: no match tolerance, PO limit or books-lock reason for them.
    rejected(await call(ext.get?.(req, ["controls"], u.vendor)), 403, /Vendor logins/);
    for (const f of controls.CONTROL_FLAGS) assert.equal(fresh[f], false, `${f} defaults off`);
    assert.equal(fresh.matchRateTolerancePct, 2);
    assert.equal(fresh.fyStartMonth, 4);
    assert.equal(fresh.booksLockedUntil, null);
    // Every flag has settings-screen copy in one of the seven groups.
    for (const f of controls.CONTROL_FLAGS) assert.ok(meta.FLAG_GROUPS.includes(meta.FLAG_INFO[f].group), f);
    assert.equal(meta.FLAG_GROUPS.flatMap((g) => meta.flagsOfGroup(g)).length, controls.CONTROL_FLAGS.length);
  });

  it("route rules: PUT /controls is ADMIN only (MANAGER 403 at route level); grants ADMIN / ADMIN+MANAGER; warehouses write", () => {
    const status = (method: import("../src/server/api/rbac").HttpMethod, segments: string[], who: UserKey) =>
      rbac.authorizeRoute(method, segments, u[who])?.status ?? null;
    for (const who of Object.keys(u) as UserKey[]) {
      assert.equal(status("GET", ["controls"], who), who === "vendor" ? 403 : null, `GET /controls ${who}`);
    }
    assert.equal(status("PUT", ["controls"], "admin"), null);
    assert.equal(status("PUT", ["controls"], "mgr"), 403);
    assert.equal(status("PUT", ["controls"], "staff"), 403);
    assert.equal(status("GET", ["user-grants"], "admin"), null);
    assert.equal(status("GET", ["user-grants"], "mgr"), null);
    for (const who of ["staff", "pe", "dh", "op", "vendor"] as UserKey[]) assert.equal(status("GET", ["user-grants"], who), 403, `GET grants ${who}`);
    assert.equal(status("POST", ["user-grants"], "admin"), null);
    assert.equal(status("POST", ["user-grants"], "mgr"), 403);
    assert.equal(status("POST", ["user-grants", "persona"], "admin"), null);
    assert.equal(status("POST", ["user-grants", "persona"], "mgr"), 403);
    assert.equal(status("DELETE", ["user-grants", "5"], "admin"), null);
    assert.equal(status("DELETE", ["user-grants", "5"], "mgr"), 403);
    assert.equal(status("GET", ["user-grants", "5"], "admin"), 404, "undeclared route");
    assert.equal(status("PUT", ["warehouses", "1"], "admin"), null);
    assert.equal(status("PUT", ["warehouses", "1"], "mgr"), null);
    assert.equal(status("PUT", ["warehouses", "1"], "staff"), 403, "STAFF only reads warehouses");
    assert.equal(status("PUT", ["warehouses", "1"], "pe"), 403);
    assert.equal(status("POST", ["warehouses"], "mgr"), null);
    assert.equal(status("POST", ["warehouses"], "staff"), 403);
    assert.equal(status("PUT", ["warehouses", "1", "x"], "admin"), 404);
    // Routes the module does not serve stay with their owners.
    assert.equal(ext.permission?.("GET", ["warehouses"]), undefined);
    assert.equal(ext.permission?.("PUT", ["company", "1"]), undefined);
  });

  it("PUT /controls: validation returns 422 and changes nothing; the handler re-checks ADMIN", async () => {
    const before = await db.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    const bad: Record<string, unknown>[] = [
      { matchRateTolerancePct: 26 }, { matchRateTolerancePct: -1 }, { matchRateTolerancePct: null }, { productionTolerancePct: 51 },
      { overheadPct: 501 }, { fyStartMonth: 13 }, { fyStartMonth: 0 }, { fyStartMonth: 4.5 }, { poApprovalLimit: -1 },
      { poApprovalLimit: "abc" }, { enforceQcGate: "yes" }, { enforceQcGate: 1 }, { bankIfsc: "SNHG123" },
      { upiId: "shreeforge.demobank" }, { upiId: "a@b" }, { bankAccountNo: "12AB34" }, { bankName: "x".repeat(101) },
      { poMakerChecker: true, overheadPct: 900 },
    ];
    for (const body of bad) rejected(await call(ext.put?.(req, ["controls"], body, u.admin)), 422);
    rejected(await call(ext.put?.(req, ["controls"], { upiId: "no-at-sign" }, u.admin)), 422, /must contain @/);
    rejected(await call(ext.put?.(req, ["controls"], { fyStartMonth: 13 }, u.admin)), 422, /^fyStartMonth: /);
    rejected(await call(api.updateControls({ enforceQcGate: true }, u.mgr)), 403);
    const afterBad = await db.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    assert.deepEqual(afterBad, before, "nothing written by a rejected update");
  });

  it("PUT /controls saves flags, values and bank details, audits a masked diff and never sets the books lock", async () => {
    const auditsBefore = await db.prisma.auditLog.count({ where: { action: "UPDATE_CONTROLS" } });
    const res = ok(await call(ext.put?.(req, ["controls"], {
      enforceQcGate: true, poMakerChecker: "true", poApprovalLimit: 250000.5, matchRateTolerancePct: "5", productionTolerancePct: 12.5,
      overheadPct: 15, fyStartMonth: 4, bankName: "  Deccan Demo Bank ", bankAccountNo: "0011 2233 4455", bankIfsc: "demo0001122",
      bankBranch: "Bhosari", upiId: "works@demobank",
      booksLockedUntil: "2026-03-31", booksLockReason: "sneaky", booksLockedById: u.admin.id, companyId: 999,
    }, u.admin)));
    assert.deepEqual([...res.changed].sort(), [
      "bankAccountNo", "bankBranch", "bankIfsc", "bankName", "enforceQcGate", "matchRateTolerancePct", "overheadPct", "poApprovalLimit",
      "poMakerChecker", "productionTolerancePct", "upiId",
    ]);
    assert.equal(res.bankAccountNo, "001122334455", "ADMIN sees the account number");
    const c = await db.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    assert.equal(c.enforceQcGate, true);
    assert.equal(c.poMakerChecker, true);
    assert.equal(Number(c.poApprovalLimit), 250000.5);
    assert.equal(Number(c.matchRateTolerancePct), 5);
    assert.equal(Number(c.productionTolerancePct), 12.5);
    assert.equal(Number(c.overheadPct), 15);
    assert.equal(c.bankName, "Deccan Demo Bank");
    assert.equal(c.bankAccountNo, "001122334455");
    assert.equal(c.bankIfsc, "DEMO0001122");
    assert.equal(c.upiId, "works@demobank");
    assert.equal(c.booksLockedUntil, null, "books lock untouched");
    assert.equal(c.booksLockReason, null);
    assert.equal(c.booksLockedById, null);
    assert.equal(c.requireBomApproval, false, "flags not in the body stay as they were");
    assert.equal(await controls.controlOn("enforceQcGate"), true);

    const log = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "UPDATE_CONTROLS" }, orderBy: { id: "desc" } });
    assert.equal(log.entity, "Company");
    assert.equal(log.entityId, companyId);
    assert.equal(log.userId, u.admin.id);
    const details = JSON.parse(log.details ?? "{}");
    assert.deepEqual(details.enforceQcGate, { from: false, to: true });
    assert.deepEqual(details.poApprovalLimit, { from: null, to: 250000.5 });
    assert.deepEqual(details.bankAccountNo, { from: null, to: "••••4455" });
    assert.equal(String(log.details).includes("001122334455"), false, "the account number is masked in the audit trail");

    const asMgr = ok(await call(ext.get?.(req, ["controls"], u.mgr)));
    assert.equal(asMgr.bankAccountNo, null, "non-ADMIN never sees the account number");
    assert.equal(asMgr.bankAccountNoMasked, "••••4455");
    assert.equal(asMgr.bankIfsc, "DEMO0001122");
    assert.equal(asMgr.enforceQcGate, true);
    const asAdmin = ok(await call(ext.get?.(req, ["controls"], u.admin)));
    assert.equal(asAdmin.bankAccountNo, "001122334455");

    // Re-sending the same values changes nothing and writes no audit row.
    const same = ok(await call(ext.put?.(req, ["controls"], { enforceQcGate: true, matchRateTolerancePct: 5, bankIfsc: "DEMO0001122" }, u.admin)));
    assert.deepEqual(same.changed, []);
    assert.equal(await db.prisma.auditLog.count({ where: { action: "UPDATE_CONTROLS" } }), auditsBefore + 1);

    // "" clears the nullable values.
    ok(await call(ext.put?.(req, ["controls"], { poApprovalLimit: "", bankAccountNo: "", upiId: null, enforceQcGate: false, poMakerChecker: false }, u.admin)));
    const cleared = await db.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    assert.equal(cleared.poApprovalLimit, null);
    assert.equal(cleared.bankAccountNo, null);
    assert.equal(cleared.upiId, null);
    assert.equal(cleared.enforceQcGate, false);
  });

  /* ───────── grants ───────── */

  it("user grants: CRUD rules, hasGrant after granting, PO limits, personas", async () => {
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO"), false);
    const created = ok(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_PO", limitAmount: "500000" }, u.admin)));
    assert.equal(created.created, true);
    assert.equal(created.limitAmount, 500000);
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO"), true);
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO", db.prisma, { amount: 400000 }), true);
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO", db.prisma, { amount: 600000 }), false);
    await assert.rejects(grants.assertGrant(u.staff, "APPROVE_PO", db.prisma, { amount: 600000 }), (e: { status?: number; message?: string }) => {
      assert.equal(e.status, 403);
      assert.match(String(e.message), /exceeds your approval limit/);
      return true;
    });
    // The company limit caps the personal one.
    await db.prisma.company.update({ where: { id: companyId }, data: { poApprovalLimit: 300000 } });
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO", db.prisma, { amount: 400000 }), false);
    await db.prisma.company.update({ where: { id: companyId }, data: { poApprovalLimit: null } });
    const row = await db.prisma.userGrant.findUniqueOrThrow({ where: { userId_grant: { userId: u.staff.id, grant: "APPROVE_PO" } } });
    assert.equal(row.grantedById, u.admin.id);
    assert.ok(await db.prisma.notification.count({ where: { userId: u.staff.id } }) >= 1, "the grantee is notified");
    const grantLog = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "GRANT", entityId: row.id } });
    assert.equal(JSON.parse(grantLog.details ?? "{}").grant, "APPROVE_PO");

    // Upsert on (userId, grant): same row, new limit; an unchanged repeat writes nothing.
    const updated = ok(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_PO", limitAmount: 750000 }, u.admin)));
    assert.equal(updated.id, row.id);
    assert.equal(updated.created, false);
    assert.equal(updated.limitAmount, 750000);
    const updates = await db.prisma.auditLog.count({ where: { action: "UPDATE_GRANT" } });
    ok(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_PO", limitAmount: 750000 }, u.admin)));
    assert.equal(await db.prisma.auditLog.count({ where: { action: "UPDATE_GRANT" } }), updates);
    assert.equal(await db.prisma.userGrant.count({ where: { userId: u.staff.id } }), 1);
    // Review fix: an omitted limitAmount keeps the cap (re-granting never silently lifts it); null removes it.
    const kept = ok(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_PO" }, u.admin)));
    assert.equal(kept.limitAmount, 750000, "an omitted limit keeps the personal cap");
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO", db.prisma, { amount: 750001 }), false);
    assert.equal(await db.prisma.auditLog.count({ where: { action: "UPDATE_GRANT" } }), updates, "nothing changed, nothing audited");
    const lifted = ok(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_PO", limitAmount: null }, u.admin)));
    assert.equal(lifted.limitAmount, null, "null removes the personal cap");
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO", db.prisma, { amount: 5_000_000 }), true);
    const liftLog = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "UPDATE_GRANT", entityId: row.id }, orderBy: { id: "desc" } });
    assert.deepEqual(JSON.parse(liftLog.details ?? "{}").limitAmount, { from: 750000, to: null });
    ok(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_PO", limitAmount: 750000 }, u.admin)));
    // A new grant without a limit starts uncapped.
    const fresh = ok(await call(ext.post?.(req, ["user-grants"], { userId: u.pe.id, grant: "APPROVE_PO" }, u.admin)));
    assert.equal(fresh.created, true);
    assert.equal(fresh.limitAmount, null);
    ok(await call(ext.del?.(req, ["user-grants", String(fresh.id)], u.admin)));

    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_BOM", limitAmount: 1000 }, u.admin)), 422, /only to the PO approval/);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_PO", limitAmount: 0 }, u.admin)), 422);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_PO", limitAmount: -5 }, u.admin)), 422);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.staff.id, grant: "APPROVE_EVERYTHING" }, u.admin)), 422);
    rejected(await call(ext.post?.(req, ["user-grants"], { grant: "APPROVE_BOM" }, u.admin)), 422);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: "abc", grant: "APPROVE_BOM" }, u.admin)), 422);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: 999999, grant: "APPROVE_BOM" }, u.admin)), 404);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.op.id, grant: "QC_SIGNOFF" }, u.admin)), 422, /operators and vendor logins/);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.vendor.id, grant: "APPROVE_PO" }, u.admin)), 422, /operators and vendor logins/);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.inactive.id, grant: "APPROVE_PO" }, u.admin)), 422, /inactive/);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.admin.id, grant: "APPROVE_PO" }, u.admin)), 422, /implied by role/);
    rejected(await call(ext.post?.(req, ["user-grants"], { userId: u.mgr.id, grant: "RELEASE_WO" }, u.admin)), 422, /implied by role/);
    rejected(await call(api.upsertUserGrant({ userId: u.staff.id, grant: "APPROVE_BOM" }, u.mgr)), 403);
    assert.equal(await db.prisma.userGrant.count({ where: { userId: { in: [u.op.id, u.vendor.id, u.inactive.id, u.admin.id, u.mgr.id] } } }), 0);

    const bom = ok(await call(ext.post?.(req, ["user-grants"], { userId: u.dh.id, grant: "APPROVE_BOM" }, u.admin)));
    assert.equal(bom.limitAmount, null);
    assert.equal(await grants.hasGrant(u.dh, "APPROVE_BOM"), true);
    assert.equal(await grants.hasGrant(u.dh, "RELEASE_WO"), false);

    const list = ok(await call(ext.get?.(req, ["user-grants"], u.mgr)));
    assert.ok(list.rows.some((r: Json) => r.userId === u.staff.id && r.grant === "APPROVE_PO" && r.limitAmount === 750000));
    assert.equal(list.users.some((x: Json) => x.role === "VENDOR"), false, "vendor logins are not listed");
    assert.equal(list.users.find((x: Json) => x.id === u.mgr.id).implicit, true);
    assert.equal(list.users.find((x: Json) => x.id === u.op.id).eligible, false);
    assert.equal(list.grants.length, grants.GRANTS.length);
    rejected(await call(api.listUserGrants(u.staff)), 403);

    // DELETE /user-grants/:id
    ok(await call(ext.del?.(req, ["user-grants", String(bom.id)], u.admin)));
    assert.equal(await grants.hasGrant(u.dh, "APPROVE_BOM"), false);
    rejected(await call(ext.del?.(req, ["user-grants", String(bom.id)], u.admin)), 404);
    rejected(await call(ext.del?.(req, ["user-grants", "abc"], u.admin)), 400);
    rejected(await call(api.deleteUserGrant(row.id, u.mgr)), 403);
    const revoke = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "REVOKE_GRANT", entityId: bom.id } });
    assert.equal(JSON.parse(revoke.details ?? "{}").grant, "APPROVE_BOM");

    // Personas
    const pm = ok(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "PURCHASE_MANAGER" }, u.admin)));
    assert.deepEqual(pm.applied.map((a: Json) => a.grant), ["APPROVE_INDENT", "APPROVE_PO"]);
    assert.equal(pm.limitAmount, 500000);
    assert.equal(pm.warning, null);
    assert.equal(await grants.hasGrant(u.staff2, "APPROVE_INDENT"), true);
    assert.equal(await grants.hasGrant(u.staff2, "APPROVE_PO", db.prisma, { amount: 500000 }), true);
    assert.equal(await grants.hasGrant(u.staff2, "APPROVE_PO", db.prisma, { amount: 500001 }), false);
    const again = ok(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "PURCHASE_MANAGER", limitAmount: 800000 }, u.admin)));
    assert.equal(again.applied.every((a: Json) => a.created === false), true, "re-applying upserts");
    assert.equal(await grants.hasGrant(u.staff2, "APPROVE_PO", db.prisma, { amount: 800000 }), true);
    // Review fix: an explicit null (the settings form's empty PO-limit field) means no personal cap;
    // an omitted limit is the persona default.
    const noCap = ok(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "PURCHASE_MANAGER", limitAmount: null }, u.admin)));
    assert.equal(noCap.limitAmount, null);
    assert.equal(await grants.hasGrant(u.staff2, "APPROVE_PO", db.prisma, { amount: 9_000_000 }), true);
    const blankCap = ok(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "PURCHASE_MANAGER", limitAmount: "" }, u.admin)));
    assert.equal(blankCap.limitAmount, null);
    const dflt = ok(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "PURCHASE_MANAGER" }, u.admin)));
    assert.equal(dflt.limitAmount, 500000);
    assert.equal(await grants.hasGrant(u.staff2, "APPROVE_PO", db.prisma, { amount: 500001 }), false);
    rejected(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "STORE_MANAGER", limitAmount: 1000 }, u.admin)), 422, /^limitAmount: /);
    assert.equal(await grants.hasGrant(u.staff2, "APPROVE_STOCK_ENTRY"), false, "a refused persona grants nothing");
    const prod = ok(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "PRODUCTION_MANAGER" }, u.admin)));
    assert.match(String(prod.warning), /meant for a Project Engineer/);
    const proj = ok(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.pe.id, persona: "PROJECT_MANAGER" }, u.admin)));
    assert.equal(proj.warning, null);
    assert.equal(await grants.hasGrant(u.pe, "APPROVE_PROJECT"), true);
    rejected(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "ACCOUNTANT" }, u.admin)), 422, /Manager role/);
    rejected(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.staff2.id, persona: "CEO" }, u.admin)), 422);
    rejected(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.op.id, persona: "QC_MANAGER" }, u.admin)), 422);
    rejected(await call(ext.post?.(req, ["user-grants", "persona"], { userId: u.mgr.id, persona: "QC_MANAGER" }, u.admin)), 422, /implied by role/);
    rejected(await call(api.applyPersona({ userId: u.staff2.id, persona: "QC_MANAGER" }, u.mgr)), 403);
    assert.ok(await db.prisma.auditLog.count({ where: { action: "APPLY_PERSONA", entity: "User", entityId: u.staff2.id } }) >= 2);
    // Every persona's grants are real grant keys; only the Accountant has none.
    for (const p of meta.PERSONAS) {
      for (const g of p.grants) assert.ok(grants.isGrant(g), `${p.key} ${g}`);
      assert.equal(p.grants.length === 0, p.key === "ACCOUNTANT", p.key);
    }
  });

  /* ───────── warehouses ───────── */

  it("warehouse master: create with kind, kind persists, WH-BAY stays WIP, deactivation and kind-flip guards", async () => {
    const item = await db.prisma.item.create({ data: { code: "A1-RM", name: "A1 raw bar", type: "RAW_MATERIAL" } });
    const created = ok(await call(ext.post?.(req, ["warehouses"], {
      code: "wh-test", name: "Test Store", kind: "RAW_MATERIAL", address: "Bay 2, Plot 42", gstin: "29abcde1234f1zw", inChargeId: u.staff.id,
    }, u.mgr)));
    let wh = await db.prisma.warehouse.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(wh.code, "WH-TEST");
    assert.equal(wh.kind, "RAW_MATERIAL");
    assert.equal(wh.gstin, "29ABCDE1234F1ZW");
    assert.equal(wh.inChargeId, u.staff.id);
    assert.ok(await db.prisma.auditLog.findFirst({ where: { action: "CREATE", entity: "Warehouse", entityId: wh.id } }));
    // A well-known code takes its kind when none is given; e2e posts only code + name.
    const qc = ok(await call(ext.post?.(req, ["warehouses"], { code: "WH-QC", name: "QC Hold" }, u.admin)));
    assert.equal((await db.prisma.warehouse.findUniqueOrThrow({ where: { id: qc.id } })).kind, "QC_HOLD");
    ok(await call(ext.post?.(req, ["warehouses"], { code: "WH-E2E1", name: "Valve Line Store" }, u.admin)));

    rejected(await call(ext.post?.(req, ["warehouses"], { code: "WH-TEST", name: "Again" }, u.admin)), 409, /already exists/);
    rejected(await call(ext.post?.(req, ["warehouses"], { code: "WH-X1", name: "Bad GSTIN", gstin: "29ABCDE1234F1ZX" }, u.admin)), 422, /^gstin: /);
    rejected(await call(ext.post?.(req, ["warehouses"], { code: "WH-X2", name: "Bad kind", kind: "BOGUS" }, u.admin)), 422, /^kind: /);
    rejected(await call(ext.post?.(req, ["warehouses"], { code: "WH-X3" }, u.admin)), 422, /^name: /);
    rejected(await call(ext.post?.(req, ["warehouses"], { code: "!!", name: "Bad code" }, u.admin)), 422, /^code: /);
    rejected(await call(ext.post?.(req, ["warehouses"], { code: "WH-X4", name: "Vendor in-charge", inChargeId: u.vendor.id }, u.admin)), 422, /in-charge/);
    rejected(await call(ext.post?.(req, ["warehouses"], { code: "WH-BAY", name: "Bay", kind: "STORE" }, u.admin)), 422, /must stay/);
    rejected(await call(api.createWarehouse({ code: "WH-X5", name: "Staff" }, u.staff)), 403);

    // Kind persists; the code is immutable.
    ok(await call(ext.put?.(req, ["warehouses", String(wh.id)], { kind: "FINISHED_GOODS", name: "Test FG Store" }, u.mgr)));
    wh = await db.prisma.warehouse.findUniqueOrThrow({ where: { id: wh.id } });
    assert.equal(wh.kind, "FINISHED_GOODS");
    assert.equal(wh.name, "Test FG Store");
    const upd = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "UPDATE", entity: "Warehouse", entityId: wh.id } });
    assert.deepEqual(JSON.parse(upd.details ?? "{}").kind, { from: "RAW_MATERIAL", to: "FINISHED_GOODS" });
    rejected(await call(ext.put?.(req, ["warehouses", String(wh.id)], { code: "WH-OTHER" }, u.admin)), 422, /cannot be changed/);
    ok(await call(ext.put?.(req, ["warehouses", String(wh.id)], { code: "wh-test" }, u.admin)));
    rejected(await call(ext.put?.(req, ["warehouses", "999999"], { name: "Nope" }, u.admin)), 404);
    rejected(await call(ext.put?.(req, ["warehouses", "abc"], { name: "Nope" }, u.admin)), 400);
    rejected(await call(api.updateWarehouse(wh.id, { name: "By staff" }, u.staff)), 403);
    ok(await call(ext.put?.(req, ["warehouses", String(wh.id)], { address: "", gstin: null, inChargeId: "" }, u.admin)));
    wh = await db.prisma.warehouse.findUniqueOrThrow({ where: { id: wh.id } });
    assert.equal(wh.address, null);
    assert.equal(wh.gstin, null);
    assert.equal(wh.inChargeId, null);

    // WH-BAY must stay WIP; other edits are fine.
    const bay = await db.prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop Floor Bays" } });
    rejected(await call(ext.put?.(req, ["warehouses", String(bay.id)], { kind: "STORE" }, u.admin)), 422, /WH-BAY .* must stay/);
    rejected(await call(ext.put?.(req, ["warehouses", String(bay.id)], { kind: "RAW_MATERIAL" }, u.admin)), 422, /must stay/);
    ok(await call(ext.put?.(req, ["warehouses", String(bay.id)], { kind: "WIP", name: "Shop floor" }, u.admin)));
    assert.equal((await db.prisma.warehouse.findUniqueOrThrow({ where: { id: bay.id } })).kind, "WIP");

    // System stores: never deactivated, never non-nettable.
    const rm = await db.prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw Material Store" } });
    rejected(await call(ext.put?.(req, ["warehouses", String(rm.id)], { isActive: false }, u.admin)), 409, /system warehouse/);
    rejected(await call(ext.put?.(req, ["warehouses", String(rm.id)], { kind: "REJECTED" }, u.admin)), 422, /system store/);

    // Deactivation guard: stock on hand, then open documents.
    const move = (qtyIn: number, qtyOut: number) => db.prisma.stockLedger.create({
      data: { itemId: item.id, warehouseId: wh.id, date: new Date("2026-12-20T00:00:00.000Z"), refType: "ADJUSTMENT", qtyIn, qtyOut, balance: 0 },
    });
    await move(10, 0);
    rejected(await call(ext.put?.(req, ["warehouses", String(wh.id)], { isActive: false }, u.admin)), 409, /stock of 1 item on hand/);
    rejected(await call(ext.put?.(req, ["warehouses", String(wh.id)], { kind: "QC_HOLD" }, u.admin)), 409, /holds stock/);
    // Nettable to nettable is fine with stock on hand.
    ok(await call(ext.put?.(req, ["warehouses", String(wh.id)], { kind: "STORE" }, u.admin)));
    const usage = await api.warehouseUsage(wh.id);
    assert.equal(usage.stockItems, 1);
    assert.equal(usage.stockQty, 10);
    await move(0, 10);
    const entry = await db.prisma.stockEntry.create({ data: { number: "SE-A1-1", date: new Date("2026-12-21T00:00:00.000Z"), warehouseId: wh.id, type: "ADJUSTMENT", status: "DRAFT" } });
    rejected(await call(ext.put?.(req, ["warehouses", String(wh.id)], { isActive: false }, u.admin)), 409, /draft or pending stock entry/);
    await db.prisma.stockEntry.update({ where: { id: entry.id }, data: { status: "PENDING_APPROVAL" } });
    rejected(await call(ext.put?.(req, ["warehouses", String(wh.id)], { isActive: false }, u.admin)), 409, /pending stock entry/);
    await db.prisma.stockEntry.update({ where: { id: entry.id }, data: { status: "CANCELLED" } });
    const transfer = await db.prisma.stockTransfer.create({
      data: { number: "ST-A1-1", date: new Date("2026-12-21T00:00:00.000Z"), fromWarehouseId: rm.id, toWarehouseId: wh.id },
    });
    rejected(await call(ext.put?.(req, ["warehouses", String(wh.id)], { isActive: false }, u.admin)), 409, /draft stock transfer/);
    await db.prisma.stockTransfer.update({ where: { id: transfer.id }, data: { status: "CANCELLED" } });
    assert.deepEqual(api.usageBlockers(await api.warehouseUsage(wh.id)), []);
    const off = ok(await call(ext.put?.(req, ["warehouses", String(wh.id)], { isActive: "false" }, u.mgr)));
    assert.equal(off.isActive, false);
    assert.ok(await db.prisma.auditLog.findFirst({ where: { action: "DEACTIVATE", entity: "Warehouse", entityId: wh.id } }));
    ok(await call(ext.put?.(req, ["warehouses", String(wh.id)], { isActive: true }, u.mgr)));
    assert.ok(await db.prisma.auditLog.findFirst({ where: { action: "REACTIVATE", entity: "Warehouse", entityId: wh.id } }));
  });

  it("warehouse master (review fixes): General store on a well-known code, case-insensitive codes, kept in-charge, QC store guard, open batches", async () => {
    const qc = await db.prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-QC" } });
    const wt = await db.prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-TEST" } });
    const e2e = await db.prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-E2E1" } });

    // effectiveKind() reads STORE as "use the code's kind": refuse it rather than save a kind that never applies.
    rejected(await call(ext.put?.(req, ["warehouses", String(qc.id)], { kind: "STORE" }, u.admin)), 422, /always treated as QC hold/);
    assert.equal((await db.prisma.warehouse.findUniqueOrThrow({ where: { id: qc.id } })).kind, "QC_HOLD");
    rejected(await call(ext.post?.(req, ["warehouses"], { code: "WH-REJ", name: "Rejects", kind: "STORE" }, u.admin)), 422, /always treated as Rejection store/);
    assert.equal(await db.prisma.warehouse.count({ where: { code: "WH-REJ" } }), 0);
    ok(await call(ext.put?.(req, ["warehouses", String(e2e.id)], { kind: "STORE" }, u.admin))); // STORE is fine for an ordinary code

    // Codes are unique case-insensitively (the round-1 create kept lower-case codes as typed).
    await db.prisma.warehouse.create({ data: { code: "wh-legacy", name: "Legacy store" } });
    rejected(await call(ext.post?.(req, ["warehouses"], { code: "WH-LEGACY", name: "Again" }, u.admin)), 409, /wh-legacy already exists/);

    // An edit that keeps a since-deactivated in-charge still saves; choosing an inactive user is refused.
    await db.prisma.warehouse.update({ where: { id: wt.id }, data: { inChargeId: u.inactive.id } });
    const kept = ok(await call(ext.put?.(req, ["warehouses", String(wt.id)], { name: "Test Store B", inChargeId: String(u.inactive.id) }, u.admin)));
    assert.deepEqual(kept.changed, ["name"]);
    assert.equal((await db.prisma.warehouse.findUniqueOrThrow({ where: { id: wt.id } })).inChargeId, u.inactive.id);
    rejected(await call(ext.put?.(req, ["warehouses", String(e2e.id)], { inChargeId: u.inactive.id }, u.admin)), 422, /in-charge/);
    await db.prisma.warehouse.update({ where: { id: wt.id }, data: { inChargeId: null } });

    // Under the quality gate the last active QC hold store keeps its kind and stays active.
    await db.prisma.company.update({ where: { id: companyId }, data: { enforceQcGate: true } });
    rejected(await call(ext.put?.(req, ["warehouses", String(qc.id)], { isActive: false }, u.admin)), 409, /only active QC hold store/);
    rejected(await call(ext.put?.(req, ["warehouses", String(qc.id)], { kind: "REJECTED" }, u.admin)), 409, /only active QC hold store/);
    assert.match(String(await api.qcStoreBlocker(qc)), /quality gate is on/);
    const qc2 = ok(await call(ext.post?.(req, ["warehouses"], { code: "WH-QC2", name: "QC Hold 2", kind: "QC_HOLD" }, u.admin)));
    ok(await call(ext.put?.(req, ["warehouses", String(qc.id)], { isActive: false }, u.admin))); // another QC hold store remains
    rejected(await call(ext.put?.(req, ["warehouses", String(qc2.id)], { isActive: false }, u.admin)), 409, /WH-QC2 is the only active QC hold/);
    ok(await call(ext.put?.(req, ["warehouses", String(qc.id)], { isActive: true }, u.admin)));
    await db.prisma.company.update({ where: { id: companyId }, data: { enforceQcGate: false } });
    assert.equal(await api.qcStoreBlocker(await db.prisma.warehouse.findUniqueOrThrow({ where: { id: qc2.id } })), null, "gate off: no guard");
    ok(await call(ext.put?.(req, ["warehouses", String(qc2.id)], { isActive: false }, u.admin)));

    // An open production batch drawing material from the warehouse blocks deactivation.
    const item = await db.prisma.item.findUniqueOrThrow({ where: { code: "A1-RM" } });
    const batch = await db.prisma.productionBatch.create({
      data: { number: "PB-A1-1", date: new Date("2026-12-22T00:00:00.000Z"), itemId: item.id, qtyPlanned: 1, materials: { create: [{ itemId: item.id, qtyPlanned: 1, warehouseId: wt.id }] } },
    });
    const usage = await api.warehouseUsage(wt.id);
    assert.equal(usage.openProductionBatches, 1);
    assert.equal(usage.openReturns, 0);
    rejected(await call(ext.put?.(req, ["warehouses", String(wt.id)], { isActive: false }, u.admin)), 409, /drawing material from it/);
    await db.prisma.productionBatch.update({ where: { id: batch.id }, data: { status: "CANCELLED" } });
    assert.deepEqual(api.usageBlockers(await api.warehouseUsage(wt.id)), []);
  });

  /* ───────── seeds ───────── */

  it("seeds: controls sets kinds, WH-QC / WH-REJ, persona grants and bank details; flowControls leaves exactly the four e2e-safe flags on", async () => {
    const { seedR3Controls, SEED_COMPANY_BANK, SEED_PERSONA_USERS } = await import("../prisma/seeds/round3/controls");
    const { seedR3FlowControls } = await import("../prisma/seeds/round3/flowControls");
    const mk = async (email: string, role: Role) => (await db.prisma.user.create({ data: { email, name: email, passwordHash: "unused", role } })).id;
    const seedUsers: Record<string, number> = {
      "admin@shreeforge.example.com": await mk("admin@shreeforge.example.com", "ADMIN"),
      "staff@shreeforge.example.com": await mk("staff@shreeforge.example.com", "STAFF"),
      "hsn.staff@shreeforge.example.com": await mk("hsn.staff@shreeforge.example.com", "STAFF"),
      "pe.rahul@shreeforge.example.com": await mk("pe.rahul@shreeforge.example.com", "PROJECT_ENGINEER"),
    };
    for (const [code, name] of [["WH-MAIN", "Main Store"], ["WH-FG", "Finished Goods Store"], ["WH-DISP", "Dispatch Area"]]) {
      await db.prisma.warehouse.create({ data: { code, name } });
    }
    await db.prisma.company.update({ where: { id: companyId }, data: { bankName: null, bankAccountNo: null, bankIfsc: null, bankBranch: null, upiId: null } });
    const ctx = {
      prisma: db.prisma, YY: "26", D: (iso: string) => new Date(`${iso}T00:00:00.000Z`), daysAgo: (n: number) => new Date(Date.now() - n * 86_400_000),
      users: { ...seedUsers }, partyIds: {}, itemIds: {}, whIds: {} as Record<string, number>, deptIds: {},
    };
    await seedR3Controls(ctx);
    const kinds = Object.fromEntries((await db.prisma.warehouse.findMany({ select: { code: true, kind: true } })).map((w) => [w.code, w.kind]));
    assert.equal(kinds["WH-RM"], "RAW_MATERIAL");
    assert.equal(kinds["WH-FG"], "FINISHED_GOODS");
    assert.equal(kinds["WH-DISP"], "DISPATCH");
    assert.equal(kinds["WH-BAY"], "WIP");
    assert.equal(kinds["WH-MAIN"], "STORE");
    assert.equal(kinds["WH-QC"], "QC_HOLD", "the existing WH-QC is kept");
    assert.equal(kinds["WH-REJ"], "REJECTED");
    assert.equal((await db.prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-REJ" } })).name, "Rejection Store");
    assert.ok(ctx.whIds["WH-QC"] && ctx.whIds["WH-REJ"]);

    const held = async (email: string) => (await db.prisma.userGrant.findMany({ where: { userId: seedUsers[email] }, orderBy: { grant: "asc" } }))
      .map((g) => `${g.grant}${g.limitAmount === null ? "" : `:${Number(g.limitAmount)}`}`);
    assert.deepEqual(await held("staff@shreeforge.example.com"), ["APPROVE_INDENT", "APPROVE_PO:500000", "CREDIT_OVERRIDE"]);
    assert.deepEqual(await held("hsn.staff@shreeforge.example.com"), ["APPROVE_STOCK_ENTRY", "QC_SIGNOFF"]);
    assert.deepEqual(await held("pe.rahul@shreeforge.example.com"), ["APPROVE_BOM", "APPROVE_PROJECT", "RELEASE_WO"]);
    assert.equal(SEED_PERSONA_USERS.length, meta.PERSONAS.filter((p) => p.grants.length).length);
    const anyGrant = await db.prisma.userGrant.findFirstOrThrow({ where: { userId: seedUsers["staff@shreeforge.example.com"] } });
    assert.equal(anyGrant.grantedById, seedUsers["admin@shreeforge.example.com"]);
    const rmRow = await db.prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-RM" } });
    assert.equal(rmRow.inChargeId, seedUsers["hsn.staff@shreeforge.example.com"], "the Store Manager runs the stores");

    const company = await db.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    assert.equal(company.bankName, SEED_COMPANY_BANK.bankName);
    assert.equal(company.bankIfsc, SEED_COMPANY_BANK.bankIfsc);
    // The fictional bank details pass the same validation as the settings form.
    ok(await call(ext.put?.(req, ["controls"], { ...SEED_COMPANY_BANK }, u.admin)));

    // Idempotent.
    const counts = [await db.prisma.userGrant.count(), await db.prisma.warehouse.count(), await db.prisma.user.count()];
    await seedR3Controls(ctx);
    assert.deepEqual([await db.prisma.userGrant.count(), await db.prisma.warehouse.count(), await db.prisma.user.count()], counts);

    // flowControls: exactly the four e2e-safe flags, whatever was on before; no books lock.
    assert.deepEqual([...meta.SEED_FLAGS].sort(), ["enforceQcGate", "enforceThreeWayMatch", "poMakerChecker", "requireStockEntryApproval"]);
    await db.prisma.company.update({ where: { id: companyId }, data: { requireBomApproval: true, requireWorkOrderRelease: true, booksLockedUntil: new Date("2026-03-31T00:00:00.000Z") } });
    await seedR3FlowControls(ctx);
    const after = await controls.getControls(db.prisma);
    const on = controls.CONTROL_FLAGS.filter((f) => after[f]).sort();
    assert.deepEqual(on, ["enforceQcGate", "enforceThreeWayMatch", "poMakerChecker", "requireStockEntryApproval"]);
    assert.equal(after.booksLockedUntil, null);

    // Party UPI handles in the masters seed are fictional (no real bank PSP handles).
    const mastersSeed = fs.readFileSync(path.resolve(process.cwd(), "prisma", "seeds", "masters.ts"), "utf8");
    const handles = [...mastersSeed.matchAll(/upiId: "([^"]+)"/g)].map((m) => m[1]);
    assert.ok(handles.length >= 1);
    for (const h of handles) assert.match(h, /@demobank$/, h);
  });
});
