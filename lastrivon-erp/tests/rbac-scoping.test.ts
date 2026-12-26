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
  isJobcardScopedRole,
  jobcardAccessError,
  jobcardWhereForUser,
  operatorAttachmentAccessError,
  productionBatchAccessError,
  productionBatchWhereForUser,
} from "../src/lib/scoping";
import { noteRefTypeSchema } from "../src/lib/validation";
import { navForRole } from "../src/lib/nav";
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
  deptOperationCount?: number;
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
    jobcardOperation: {
      count: async () => opts.deptOperationCount ?? 0,
    },
    user: {
      findUnique: async () => opts.userRow ?? null,
    },
  };
  return stub as unknown as DbClient;
}

describe("permissions matrix", () => {
  it("recognizes exactly the seven ERP roles and denies unknown roles/modules", () => {
    assert.equal(ROLES.length, 7);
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
    assert.equal(can("VENDOR", "vendor-portal", "read"), true);
    assert.equal(can("VENDOR", "notifications", "read"), true);
    assert.equal(can("VENDOR", "parties", "read"), false);
    assert.equal(can("VENDOR", "grn", "write"), false);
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
    const vendor = userOf("VENDOR");

    assert.equal(authorizeRoute("GET", ["notifications", "unread-count"], vendor), null);
    assert.equal(authorizeRoute("GET", ["notifications"], vendor), null);
    assert.equal(authorizeRoute("POST", ["notifications", "read-all"], vendor), null);
    assert.equal(authorizeRoute("GET", ["parties"], vendor)?.status, 403);
    assert.equal(authorizeRoute("GET", ["invoices"], op)?.status, 403);
    assert.equal(authorizeRoute("POST", ["invoices"], op)?.status, 403);
    assert.equal(authorizeRoute("GET", ["items"], op), null);

    assert.equal(authorizeRoute("POST", ["users"], staff)?.status, 403);
    assert.equal(authorizeRoute("POST", ["departments"], manager)?.status, 403);
    assert.equal(authorizeRoute("PUT", ["company", "1"], manager)?.status, 403);
    assert.equal(authorizeRoute("PUT", ["numbering", "INV-26"], manager)?.status, 403);
    assert.equal(authorizeRoute("PUT", ["company", "1"], admin), null);

    // Round 3 · B1: PO approval is the APPROVE_PO grant, checked in the handler (tests/purchase-controls.test.ts).
    assert.equal(authorizeRoute("POST", ["purchase-orders", "1", "approve"], staff), null);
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
    // Round 6: invoices/cancel is a real action now (invoiceCompliance); an unknown action still 404s.
    assert.equal(authorizeRoute("POST", ["invoices", "1", "void"], userOf("ADMIN"))?.status, 404);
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
    const routed = { operations: { some: { departmentId: 2, status: { not: "SKIPPED" } } } };
    assert.deepEqual(await jobcardWhereForUser(dh, mockScopingDb({ deptJobcardIds: [4, 8] })), { OR: [{ id: { in: [4, 8] } }, routed] });
    assert.deepEqual(await jobcardWhereForUser(dh, mockScopingDb({})), { OR: [routed] });
    const jc = { id: 4, assignedOperatorId: null, projectEngineerId: null };
    assert.equal(await jobcardAccessError(dh, jc, mockScopingDb({ assignmentCount: 1 })), null, "drawing assignment in the department");
    assert.equal(await jobcardAccessError(dh, jc, mockScopingDb({ deptOperationCount: 1 })), null, "operation routed to the department");
    assert.equal((await jobcardAccessError(dh, jc, mockScopingDb({})))?.status, 403);
    assert.equal((await jobcardAccessError(dhNoDept, jc, mockScopingDb({ assignmentCount: 1 })))?.status, 403);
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

  it("scopes operator attachments and production batches consistently", async () => {
    assert.equal(isJobcardScopedRole("OPERATOR"), true);
    assert.equal(isJobcardScopedRole("DEPARTMENT_HEAD"), true);
    assert.equal(isJobcardScopedRole("PROJECT_ENGINEER"), true);
    assert.equal(isJobcardScopedRole("STAFF"), false);
    assert.equal(isJobcardScopedRole("ADMIN"), false);

    const op = userOf("OPERATOR", { id: 7 });
    const staff = userOf("STAFF", { id: 8 });
    const pe = userOf("PROJECT_ENGINEER", { id: 9 });

    assert.equal(
      await operatorAttachmentAccessError(op, 50, { assignedOperatorId: 7 }, mockScopingDb({})),
      null,
    );
    assert.equal(
      await operatorAttachmentAccessError(op, 50, { assignedOperatorId: 99 }, mockScopingDb({ deptAttachmentCount: 1 })),
      null,
    );
    assert.equal(
      (await operatorAttachmentAccessError(op, 50, { assignedOperatorId: 99 }, mockScopingDb({ deptAttachmentCount: 0 })))?.status,
      403,
    );
    assert.equal(
      await operatorAttachmentAccessError(staff, 50, { assignedOperatorId: 99 }, mockScopingDb({ deptAttachmentCount: 0 })),
      null,
    );

    assert.deepEqual(await productionBatchWhereForUser(staff, mockScopingDb({})), {});
    const peWhere = await productionBatchWhereForUser(pe, mockScopingDb({}));
    assert.ok("jobcard" in peWhere);

    assert.equal(await productionBatchAccessError(staff, { jobcardId: null, jobcard: null }, mockScopingDb({})), null);
    assert.equal((await productionBatchAccessError(pe, { jobcardId: null, jobcard: null }, mockScopingDb({})))?.status, 403);
    assert.equal(
      await productionBatchAccessError(pe, { jobcardId: 3, jobcard: { id: 3, assignedOperatorId: null, projectEngineerId: 9 } }, mockScopingDb({})),
      null,
    );
    assert.equal(
      (await productionBatchAccessError(pe, { jobcardId: 3, jobcard: { id: 3, assignedOperatorId: null, projectEngineerId: 12 } }, mockScopingDb({})))?.status,
      403,
    );
  });

  it("restricts credit/debit note refType to allowed document types", () => {
    for (const v of ["JOBWORK", "INVOICE", "VENDOR_BILL", "SALES_RETURN", "PURCHASE_RETURN", "GRN", "OTHER"]) {
      assert.equal(noteRefTypeSchema.safeParse(v).success, true, v);
    }
    assert.equal(noteRefTypeSchema.safeParse("User").success, false);
    assert.equal(noteRefTypeSchema.safeParse("").success, false);
  });
});

describe("static security contracts across pages", () => {
  const srcRoot = path.resolve(__dirname, "..", "src");
  const appRoot = path.join(srcRoot, "app");

  function walkPages(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkPages(full));
      else if (entry.name === "page.tsx") out.push(full);
    }
    return out;
  }

  function walkTs(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkTs(full));
      else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
    }
    return out;
  }

  it("uses Next.js 16 src/proxy.ts instead of deprecated src/middleware.ts", () => {
    assert.equal(fs.existsSync(path.join(srcRoot, "proxy.ts")), true);
    assert.equal(fs.existsSync(path.join(srcRoot, "middleware.ts")), false);
  });

  it("never exposes storedName in PUBLIC_ATTACHMENT_SELECT", () => {
    assert.equal("storedName" in PUBLIC_ATTACHMENT_SELECT, false);
  });

  it("guards every dashboard and print page.tsx with server-side requirePageAccess", () => {
    const pages = [
      ...walkPages(path.join(appRoot, "(dashboard)")),
      ...walkPages(path.join(appRoot, "(print)")),
    ];
    assert.ok(pages.length >= 80, `Expected >= 80 protected pages, found ${pages.length}`);
    const unguarded: string[] = [];
    for (const p of pages) {
      const src = fs.readFileSync(p, "utf8");
      if (!src.includes("requirePageAccess(")) {
        unguarded.push(path.relative(appRoot, p));
      }
    }
    assert.deepEqual(unguarded, [], `Unguarded pages: ${unguarded.join(", ")}`);
  });

  it("uses specific analytics grants for dashboard finance and navigation", () => {
    const home = fs.readFileSync(path.join(appRoot, "(dashboard)", "home", "page.tsx"), "utf8");
    const nav = fs.readFileSync(path.join(srcRoot, "lib", "nav.ts"), "utf8");
    const sidebar = fs.readFileSync(path.join(srcRoot, "components", "Sidebar.tsx"), "utf8");
    /** One top-level declaration: from its head to the next column-0 declaration or doc comment. */
    const declaration = (src: string, head: string) => {
      const start = src.indexOf(head);
      assert.ok(start >= 0, `home/page.tsx must declare ${head}`);
      const rest = src.slice(start + head.length);
      const end = rest.search(/\n(?:export |async function |function |const |\/\*\*)/);
      return head + (end < 0 ? rest : rest.slice(0, end));
    };

    // Dashboard: the finance overview (OfficeHome: to receive / to pay / cash / bank) is only reached
    // through the analytics-sales grant; every other role gets FloorHome, which carries no finance.
    const entry = declaration(home, "export default async function DashboardPage(");
    assert.ok(
      entry.includes('if (can(user.role, "analytics-sales", "read")) return <OfficeHome user={user} />'),
      "the dashboard must gate OfficeHome on analytics-sales read",
    );
    assert.equal(home.split("<OfficeHome").length - 1, 1, "OfficeHome may only be rendered behind the analytics-sales gate");
    const office = declaration(home, "async function OfficeHome(");
    const floor = declaration(home, "async function FloorHome(");
    assert.ok(office.includes("loadOfficeHome(") && office.includes("money.toReceive"), "OfficeHome carries the finance KPIs");
    for (const marker of ["loadOfficeHome(", "money.", '"To receive"', '"To pay"', '"Cash in hand"', '"Bank balance"']) {
      assert.equal(floor.includes(marker), false, `FloorHome (roles without analytics-sales) must not show finance: ${marker}`);
    }

    // Navigation (NAV_GROUPS in src/lib/nav.ts, rendered by the sidebar): every analytics link has its
    // own grant and no link uses the generic "analytics" area.
    for (const analyticsModule of ["sales", "inventory", "production"]) {
      assert.match(
        nav,
        new RegExp(`\\{[^{}]*href:\\s*"/analytics/${analyticsModule}"[^{}]*area:\\s*"analytics-${analyticsModule}"[^{}]*\\}`),
        `nav link /analytics/${analyticsModule} must use area "analytics-${analyticsModule}"`,
      );
    }
    assert.equal(/area:\s*"analytics"/.test(nav), false, "generic analytics access must not expose every analytics link");
    assert.equal(/area:\s*"analytics"/.test(sidebar), false, "the sidebar must not add a generic analytics link");
    assert.ok(sidebar.includes("navForRole("), "the sidebar renders the role-filtered NAV_GROUPS");

    // Behaviour: roles with generic analytics but not analytics-sales exist (Project Engineer, Department
    // Head), and every role sees an analytics link exactly when it holds that link's specific grant.
    assert.ok(
      ROLES.some((role) => can(role, "analytics", "read") && !can(role, "analytics-sales", "read")),
      "some role reads generic analytics without analytics-sales",
    );
    for (const role of ROLES) {
      const hrefs = new Set(navForRole(role).flatMap((group) => group.items.map((item) => item.href)));
      for (const analyticsModule of ["sales", "inventory", "production"]) {
        assert.equal(
          hrefs.has(`/analytics/${analyticsModule}`),
          can(role, `analytics-${analyticsModule}`, "read"),
          `${role}: the /analytics/${analyticsModule} link must follow analytics-${analyticsModule}`,
        );
      }
    }
  });

  it("gates DocActions on every dashboard [id] page with an explicit permission helper", () => {
    const idPages = walkPages(path.join(appRoot, "(dashboard)")).filter((p) => p.includes(`${path.sep}[id]${path.sep}`));
    const ungated: string[] = [];
    for (const p of idPages) {
      const src = fs.readFileSync(p, "utf8");
      if (!src.includes("<DocActions")) continue;
      if (!src.includes("can(") && !src.includes("isManager(")) {
        ungated.push(path.relative(appRoot, p));
      }
    }
    assert.deepEqual(ungated, [], `Ungated DocActions on [id] pages: ${ungated.join(", ")}`);
  });

  it("uses explicit select on every prisma.user.find* call outside login()", () => {
    const files = walkTs(srcRoot);
    const bad: string[] = [];
    for (const f of files) {
      const rel = path.relative(srcRoot, f);
      const src = fs.readFileSync(f, "utf8");
      const re = /\buser\.find(?:Unique|First|Many)\s*\(\s*\{/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        let depth = 1;
        let i = m.index + m[0].length;
        while (i < src.length && depth > 0) {
          if (src[i] === "{") depth++;
          else if (src[i] === "}") depth--;
          i++;
        }
        const body = src.slice(m.index + m[0].length, i - 1);
        // Only login() in lib/auth.ts needs passwordHash for bcrypt.compare.
        if (rel === path.join("lib", "auth.ts") && body.includes("email: email.trim().toLowerCase()")) {
          continue;
        }
        if (!/\bselect\s*:/.test(body)) {
          bad.push(`${rel}: ${src.slice(m.index, Math.min(i, m.index + 80)).replace(/\s+/g, " ")}`);
        }
      }
    }
    assert.deepEqual(bad, [], `user.find* missing explicit select: ${bad.join("; ")}`);
  });

  it("documents a not-found and error boundary for unexpected failures", () => {
    assert.equal(fs.existsSync(path.join(appRoot, "error.tsx")), true, "app/error.tsx error boundary");
    assert.equal(fs.existsSync(path.join(appRoot, "not-found.tsx")), true, "app/not-found.tsx 404 boundary");
    assert.equal(fs.existsSync(path.join(appRoot, "global-error.tsx")), true, "app/global-error.tsx root fallback");
    const errorSrc = fs.readFileSync(path.join(appRoot, "error.tsx"), "utf8");
    assert.match(errorSrc, /reset\(\)/, "error boundary offers recovery");
    assert.equal(errorSrc.includes("error.stack"), false, "stack traces are never rendered");
  });

  it("keeps the documented seed/upload hygiene: no tracked upload PDFs and no hardcoded demo passwords in scripts", () => {
    const pagesHttp = fs.readFileSync(path.join(appRoot, "..", "..", "e2e", "pages-http.mjs"), "utf8");
    for (const password of ["forge123", "manager123", "staff123", "engineer123", "dept123", "operator123", "vendor123"]) {
      assert.equal(pagesHttp.includes(password), false, `e2e/pages-http.mjs must not hardcode ${password}`);
    }
    assert.match(pagesHttp, /process\.env\.TEST_USERS/, "pages-http reads TEST_USERS");
    const flowPy = fs.readFileSync(path.join(appRoot, "..", "..", "..", "scripts", "e2e_business_flow.py"), "utf8");
    for (const password of ["forge123", "operator123"]) {
      assert.equal(flowPy.includes(password), false, `scripts/e2e_business_flow.py must not hardcode ${password}`);
    }
    assert.equal(fs.existsSync(path.join(appRoot, "..", "..", "public", "file.svg")), false, "unused template SVGs removed");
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
