import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import type { DbClient } from "../src/lib/db";
import {
  MODULES,
  ROLES,
  accessOf,
  can,
  isRoleName,
  moduleForPath,
  requiresWriteForPath,
} from "../src/lib/permissions";
import {
  departmentAttachmentAccessError,
  hsnApproverGate,
  jobcardAccessError,
  jobcardWhereForUser,
} from "../src/lib/scoping";
import { authorizeRoute, resolveRoutePermission } from "../src/server/api/rbac";
import { PUBLIC_ATTACHMENT_SELECT } from "../src/server/api/assignments";

function userOf(role: SessionUser["role"], extra?: Partial<SessionUser>): SessionUser {
  return {
    id: extra?.id ?? 10,
    email: extra?.email ?? `${role.toLowerCase()}@example.com`,
    name: extra?.name ?? role,
    role,
    departmentId: extra?.departmentId ?? null,
    canApproveHsn: extra?.canApproveHsn ?? false,
  };
}

function mockScopingDb(opts: {
  assignedJobcardIds?: number[];
  deptJobcardIds?: number[];
  assignmentCount?: number;
  deptAttachmentCount?: number;
  userRow?: { role: string; canApproveHsn: boolean; isActive: boolean; departmentId?: number | null } | null;
}): DbClient {
  const stub = {
    assignment: {
      findMany: async (args: Prisma.AssignmentFindManyArgs) => {
        const where = args.where ?? {};
        const ids = "departmentId" in where && where.departmentId
          ? (opts.deptJobcardIds ?? [])
          : (opts.assignedJobcardIds ?? []);
        return ids.map((refId) => ({ attachment: { refId } }));
      },
      count: async (args: Prisma.AssignmentCountArgs) => {
        const where = args.where ?? {};
        if ("attachmentId" in where) return opts.deptAttachmentCount ?? 0;
        return opts.assignmentCount ?? 0;
      },
    },
    user: {
      findUnique: async () => opts.userRow ?? null,
    },
  };
  return stub as unknown as DbClient;
}

describe("permissions matrix", () => {
  it("recognizes exactly the six ERP roles and denies unknown roles/modules", () => {
    assert.equal(ROLES.length, 6);
    assert.equal(isRoleName("ADMIN"), true);
    assert.equal(isRoleName("SUPERUSER"), false);
    assert.equal(accessOf(null, "invoices"), "none");
    assert.equal(accessOf("ADMIN", "nonexistent-module"), "none");
    assert.equal(can("OPERATOR", "invoices", "read"), false);
    assert.equal(can("OPERATOR", "items", "read"), true);
    assert.equal(can("OPERATOR", "items", "write"), false);
    assert.equal(can("ADMIN", "settings", "write"), true);
    assert.equal(can("MANAGER", "settings", "read"), true);
    assert.equal(can("MANAGER", "settings", "write"), false);
    // Every role can land on /home after authorization redirects
    for (const r of ROLES) {
      assert.notEqual(MODULES.dashboard[r], "none", `${r} must have dashboard access`);
    }
  });

  it("maps sensitive page paths and /new write requirements accurately", () => {
    assert.equal(moduleForPath("/settings/numbering"), "numbering");
    assert.equal(moduleForPath("/settings"), "settings");
    assert.equal(moduleForPath("/purchase-suggestions"), "purchase-orders");
    assert.equal(moduleForPath("/reports/trial-balance"), "reports");
    assert.equal(moduleForPath("/approvals"), "approvals");
    assert.equal(moduleForPath("/departments"), "departments");
    assert.equal(requiresWriteForPath("/invoices/new"), true);
    assert.equal(requiresWriteForPath("/invoices/12"), false);
  });
});

describe("API route RBAC (deny-by-default)", () => {
  it("blocks unauthorized roles and allows authorized actions", () => {
    const admin = userOf("ADMIN");
    const manager = userOf("MANAGER");
    const staff = userOf("STAFF");
    const pe = userOf("PROJECT_ENGINEER");
    const op = userOf("OPERATOR");

    assert.equal(authorizeRoute("GET", ["invoices"], op)?.status, 403);
    assert.equal(authorizeRoute("POST", ["invoices"], op)?.status, 403);
    assert.equal(authorizeRoute("GET", ["items"], op), null);

    assert.equal(authorizeRoute("POST", ["users"], staff)?.status, 403);
    assert.equal(authorizeRoute("POST", ["departments"], manager)?.status, 403);
    assert.equal(authorizeRoute("PUT", ["company", "1"], manager)?.status, 403);
    assert.equal(authorizeRoute("PUT", ["numbering", "INV-26"], manager)?.status, 403);
    assert.equal(authorizeRoute("PUT", ["company", "1"], admin), null);

    assert.equal(authorizeRoute("POST", ["purchase-orders", "1", "approve"], staff)?.status, 403);
    assert.equal(authorizeRoute("POST", ["purchase-orders", "1", "approve"], manager), null);
    assert.equal(authorizeRoute("POST", ["reports", "tally-sync"], staff)?.status, 403);
    assert.equal(authorizeRoute("POST", ["reports", "tally-sync"], manager), null);
    assert.equal(authorizeRoute("POST", ["assignments"], pe), null);
    assert.equal(authorizeRoute("POST", ["assignments"], op)?.status, 403);
    assert.equal(authorizeRoute("POST", ["jobcards", "1", "assign"], op)?.status, 403);
    assert.equal(authorizeRoute("POST", ["jobcards", "1", "assign"], pe), null);
  });

  it("requires exact 5 segments for operation status and rejects unknown routes with 404", () => {
    const op = userOf("OPERATOR");
    assert.deepEqual(
      resolveRoutePermission("POST", ["jobcards", "1", "operations", "2", "status"]),
      { kind: "module", module: "jobcardFlow", action: "write" },
    );
    assert.deepEqual(
      resolveRoutePermission("POST", ["jobcards", "1", "operations", "2", "status", "extra"]),
      { kind: "unknown" },
    );
    assert.equal(authorizeRoute("POST", ["jobcards", "1", "operations", "2", "status", "extra"], op)?.status, 404);
    assert.equal(authorizeRoute("DELETE", ["invoices", "1"], userOf("ADMIN"))?.status, 404);
    assert.equal(authorizeRoute("GET", ["does-not-exist"], userOf("ADMIN"))?.status, 404);
    assert.equal(authorizeRoute("POST", ["invoices", "1", "cancel"], userOf("ADMIN"))?.status, 404);
  });
});

describe("row scoping & DB-fresh HSN gate", () => {
  it("scopes OPERATOR and PROJECT_ENGINEER jobcard queries and access checks", async () => {
    const op = userOf("OPERATOR", { id: 7 });
    const where = await jobcardWhereForUser(op, mockScopingDb({ assignedJobcardIds: [3, 9, 3] }));
    assert.deepEqual(where, { OR: [{ assignedOperatorId: 7 }, { id: { in: [3, 9] } }] });

    assert.equal(
      await jobcardAccessError(op, { id: 1, assignedOperatorId: 7, projectEngineerId: null }, mockScopingDb({})),
      null,
    );
    assert.equal(
      (await jobcardAccessError(op, { id: 2, assignedOperatorId: 8, projectEngineerId: null }, mockScopingDb({ assignmentCount: 0 })))?.status,
      403,
    );
    assert.equal(
      await jobcardAccessError(op, { id: 2, assignedOperatorId: 8, projectEngineerId: null }, mockScopingDb({ assignmentCount: 1 })),
      null,
    );

    const pe = userOf("PROJECT_ENGINEER", { id: 4 });
    assert.equal(
      await jobcardAccessError(pe, { id: 5, assignedOperatorId: null, projectEngineerId: 4 }, mockScopingDb({})),
      null,
    );
    assert.equal(
      (await jobcardAccessError(pe, { id: 5, assignedOperatorId: null, projectEngineerId: 99 }, mockScopingDb({ assignmentCount: 0 })))?.status,
      403,
    );
  });

  it("scopes DEPARTMENT_HEAD to their own department and blocks headless accounts", async () => {
    const dhNoDept = userOf("DEPARTMENT_HEAD", { id: 5, departmentId: null });
    assert.deepEqual(await jobcardWhereForUser(dhNoDept, mockScopingDb({})), { id: -1 });
    assert.equal((await departmentAttachmentAccessError(dhNoDept, 1, mockScopingDb({})))?.status, 403);

    const dh = userOf("DEPARTMENT_HEAD", { id: 6, departmentId: 2 });
    assert.deepEqual(await jobcardWhereForUser(dh, mockScopingDb({ deptJobcardIds: [4, 8] })), { id: { in: [4, 8] } });
    assert.equal(await departmentAttachmentAccessError(dh, 11, mockScopingDb({ deptAttachmentCount: 1 })), null);
    assert.equal((await departmentAttachmentAccessError(dh, 12, mockScopingDb({ deptAttachmentCount: 0 })))?.status, 403);
  });

  it("enforces DB-fresh HSN approver gate including isActive revocation", async () => {
    assert.equal(await hsnApproverGate(1, mockScopingDb({ userRow: { role: "ADMIN", canApproveHsn: false, isActive: true } })), true);
    assert.equal(await hsnApproverGate(2, mockScopingDb({ userRow: { role: "STAFF", canApproveHsn: true, isActive: true } })), true);
    assert.equal(await hsnApproverGate(3, mockScopingDb({ userRow: { role: "STAFF", canApproveHsn: true, isActive: false } })), false);
    assert.equal(await hsnApproverGate(4, mockScopingDb({ userRow: { role: "MANAGER", canApproveHsn: false, isActive: true } })), false);
    assert.equal(await hsnApproverGate(5, mockScopingDb({ userRow: null })), false);
  });
});

describe("static security contracts across pages", () => {
  const appRoot = path.resolve(__dirname, "..", "src", "app");

  function walkPages(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkPages(full));
      else if (entry.name === "page.tsx") out.push(full);
    }
    return out;
  }

  it("never exposes storedName in PUBLIC_ATTACHMENT_SELECT", () => {
    assert.equal("storedName" in PUBLIC_ATTACHMENT_SELECT, false);
  });

  it("guards every RSC dashboard and print page with requirePageAccess", () => {
    const pages = [
      ...walkPages(path.join(appRoot, "(dashboard)")),
      ...walkPages(path.join(appRoot, "(print)")),
    ];
    assert.ok(pages.length >= 80, `Expected >= 80 protected pages, found ${pages.length}`);
    const unguarded: string[] = [];
    for (const p of pages) {
      const src = fs.readFileSync(p, "utf8");
      if (src.trimStart().startsWith('"use client"') || src.trimStart().startsWith("'use client'")) {
        continue; // client pages rely on middleware + layout requirePageAccess
      }
      if (!src.includes("requirePageAccess(")) {
        unguarded.push(path.relative(appRoot, p));
      }
    }
    assert.deepEqual(unguarded, [], `Unguarded RSC pages: ${unguarded.join(", ")}`);
  });

  it("guards every [id] page with posInt instead of raw Number(id)", () => {
    const idPages = walkPages(appRoot).filter((p) => p.includes(`${path.sep}[id]${path.sep}`));
    assert.ok(idPages.length >= 20);
    for (const p of idPages) {
      const src = fs.readFileSync(p, "utf8");
      assert.ok(src.includes("posInt("), `Missing posInt guard in ${path.relative(appRoot, p)}`);
      assert.equal(src.includes("Number(id)"), false, `Raw Number(id) left in ${path.relative(appRoot, p)}`);
    }
  });
});
