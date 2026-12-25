import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 · C10 rbacAndE2e: the cross-module access matrix.
 *
 *  1. every round-3 API route × the 7 roles at route level (the rule each route resolves to, and who
 *     passes authorizeRoute), plus routes that must stay undeclared (404);
 *  2. the module rows those routes rely on, pinned literally (a silent widening fails here);
 *  3. the DB-fresh approval-grant checks inside the handlers: a role that passes the route rule but
 *     holds no grant is refused by the handler, a UserGrant row lets STAFF / PE / DH through, one
 *     grant does not imply another, revoking or deactivating takes effect at once;
 *  4. IDOR: scoped roles cannot list or open material requirements, reservations, cost sheets or
 *     action-centre items of work orders / projects outside their scope;
 *  5. PAGE_MODULES and the server page guards of every round-3 page, and the round-3 nav entries;
 *  6. e2e/flow-round3.mjs read as text: every API call it makes is a declared route its login gets
 *     through, and every page it renders exists (the script itself needs a browser and a server).
 *
 * The database is built from prisma/migrations only (no seed); all flags keep their SQL default (off).
 */

type Role = SessionUser["role"];
type Method = "GET" | "POST" | "PUT" | "DELETE";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };

const A: Role = "ADMIN";
const M: Role = "MANAGER";
const S: Role = "STAFF";
const P: Role = "PROJECT_ENGINEER";
const D: Role = "DEPARTMENT_HEAD";
const O: Role = "OPERATOR";
const V: Role = "VENDOR";
const ALL: Role[] = [A, M, S, P, D, O, V];
const INTERNAL: Role[] = [A, M, S, P, D, O];

/**
 * Literal access rows (plan section 5 for the round-3 modules; round-1/2 rows for the document modules
 * the round-3 routes reuse). `approvals` is checked separately: the orchestrator widens it to
 * STAFF / PE / DH read when the approvals inbox (C6) lands.
 */
const ACCESS: Record<string, { read: Role[]; write: Role[] }> = {
  dashboard: { read: ALL, write: [] },
  warehouses: { read: [A, M, S], write: [A, M] },
  "audit-log": { read: [A, M], write: [] },
  stock: { read: [A, M, S, P], write: [] },
  "stock-reservations": { read: [A, M, S, P, D], write: [A, M, S] },
  "material-requirements": { read: [A, M, S, P, D], write: [A, M, S, P] },
  "stock-transfers": { read: [A, M, S, P], write: [A, M, S] },
  "production-planning": { read: [A, M, S, P, D], write: [A, M, P] },
  "project-costing": { read: [A, M, P], write: [] },
  reports: { read: [A, M, S], write: [] },
  journals: { read: [A, M, S], write: [A, M] },
  boms: { read: [A, M, S, P, D], write: [A, M, S, P] },
  "purchase-orders": { read: [A, M, S, P], write: [A, M, S] },
  requisitions: { read: [A, M, S, P, D], write: [A, M, S, P, D] },
  grn: { read: [A, M, S, P], write: [A, M, S] },
  quality: { read: INTERNAL, write: INTERNAL },
  "vendor-bills": { read: [A, M, S, P], write: [A, M, S] },
  "stock-entries": { read: [A, M, S], write: [A, M, S] },
  quotations: { read: [A, M, S, P], write: [A, M, S, P] },
  "sales-orders": { read: [A, M, S, P], write: [A, M, S] },
  invoices: { read: [A, M, S, P], write: [A, M, S] },
  dispatch: { read: [A, M, S, P], write: [A, M, S] },
  jobcards: { read: INTERNAL, write: [A, M, S, P, D] },
  jobcardFlow: { read: INTERNAL, write: INTERNAL },
  production: { read: INTERNAL, write: [A, M, S, P, D] },
  routing: { read: [A, M, S, P, D], write: [A, M, P] },
  pm: { read: [A, M, S, P, D], write: [A, M, P] },
  machines: { read: [A, M, S, P, D], write: [A, M, S] },
  settings: { read: [A, M], write: [A] },
};
const APPROVALS_BEFORE_C6: Role[] = [A, M];
const APPROVALS_WIDENED: Role[] = [A, M, S, P, D];

type Rule =
  | { kind: "module"; module: string; action: "read" | "write" }
  | { kind: "roles"; roles: Role[] }
  | { kind: "authenticated" };
const R = (module: string): Rule => ({ kind: "module", module, action: "read" });
const W = (module: string): Rule => ({ kind: "module", module, action: "write" });
const ONLY = (...roles: Role[]): Rule => ({ kind: "roles", roles });
const AUTH: Rule = { kind: "authenticated" };

/** [method, path without /api, rule, owning module]. Ids are arbitrary: route rules never read the DB. */
const ROUTES: [Method, string, Rule, string][] = [
  // A1 controlsAdmin
  ["GET", "controls", ONLY(...INTERNAL), "controls"],
  ["PUT", "controls", ONLY(A), "controls"],
  ["GET", "user-grants", ONLY(A, M), "controls"],
  ["POST", "user-grants", ONLY(A), "controls"],
  ["POST", "user-grants/persona", ONLY(A), "controls"],
  ["DELETE", "user-grants/7", ONLY(A), "controls"],
  ["POST", "warehouses", W("warehouses"), "controls"],
  ["PUT", "warehouses/7", W("warehouses"), "controls"],
  // A2 auditTrail
  ["GET", "audit-log", R("audit-log"), "auditLog"],
  ["GET", "audit-log/PurchaseOrder/7", AUTH, "auditLog"],
  // A3 reservationsAndMr
  ["GET", "stock/availability", R("stock"), "reservations"],
  ["GET", "stock-reservations", R("stock-reservations"), "reservations"],
  ["GET", "stock-reservations/7", R("stock-reservations"), "reservations"],
  ["POST", "stock-reservations", W("stock-reservations"), "reservations"],
  ["POST", "stock-reservations/7/release", W("stock-reservations"), "reservations"],
  ["GET", "material-requirements", R("material-requirements"), "materialRequirements"],
  ["GET", "material-requirements/preview", W("material-requirements"), "materialRequirements"],
  ["GET", "material-requirements/7", R("material-requirements"), "materialRequirements"],
  ["POST", "material-requirements", W("material-requirements"), "materialRequirements"],
  ["POST", "material-requirements/7/reserve", W("material-requirements"), "materialRequirements"],
  ["POST", "material-requirements/7/raise-indent", W("material-requirements"), "materialRequirements"],
  ["POST", "material-requirements/7/cancel", W("material-requirements"), "materialRequirements"],
  // A4 stockTransfers
  ["GET", "stock-transfers", R("stock-transfers"), "stockTransfers"],
  ["GET", "stock-transfers/7", R("stock-transfers"), "stockTransfers"],
  ["POST", "stock-transfers", W("stock-transfers"), "stockTransfers"],
  ["PUT", "stock-transfers/7", W("stock-transfers"), "stockTransfers"],
  ["POST", "stock-transfers/7/post", W("stock-transfers"), "stockTransfers"],
  ["POST", "stock-transfers/7/cancel", W("stock-transfers"), "stockTransfers"],
  // A5 stockReports
  ["GET", "stock-reports/statement", R("reports"), "stockReports"],
  ["GET", "stock-reports/bom-variance", R("reports"), "stockReports"],
  ["GET", "stock-reports/inventory-planning", R("reports"), "stockReports"],
  ["GET", "stock-reports/buckets", R("stock"), "stockReports"],
  // A6 bomLifecycle (served by the round-1 boms extension)
  ["POST", "boms/7/submit", W("boms"), "boms"],
  ["POST", "boms/7/revise", W("boms"), "boms"],
  ["POST", "boms/7/approve", R("boms"), "boms"],
  ["POST", "boms/7/reject", R("boms"), "boms"],
  ["GET", "boms/7/revisions", R("boms"), "boms"],
  // A7 productionPlanner
  ["POST", "planner/preview", R("production-planning"), "planner"],
  ["POST", "planner/commit", W("production-planning"), "planner"],
  ["GET", "planner/load", R("production-planning"), "planner"],
  ["PUT", "jobcard-operations/7/plan", W("production-planning"), "planner"],
  // A7 planner guard: plannerGuardExt declares nothing, the round-2 routing rule applies
  ["POST", "jobcards/7/plan-operations", W("routing"), "routing"],
  // A8 financeReports
  ["GET", "reports/payables-aging", R("reports"), "financeReports"],
  ["GET", "reports/trial-balance", R("reports"), "financeReports"],
  ["GET", "reports/pnl", R("reports"), "financeReports"],
  ["GET", "reports/balance-sheet", R("reports"), "financeReports"],
  ["GET", "reports/cash-book", R("reports"), "financeReports"],
  ["GET", "reports/supplier-performance", R("reports"), "financeReports"],
  // A9 booksValuation
  ["GET", "books/status", AUTH, "books"],
  ["POST", "books/lock", ONLY(A, M), "books"],
  ["POST", "books/close-fy", ONLY(A, M), "books"],
  ["POST", "books/reopen", ONLY(A), "books"],
  ["POST", "journals/7/reverse", W("journals"), "books"],
  ["GET", "stock-valuation/preview", ONLY(A, M), "books"],
  ["POST", "stock-valuation/revalue", ONLY(A), "books"],
  // B1 purchaseControls: approve / reject are "read" at route level, APPROVE_PO / APPROVE_INDENT in the handler
  ["POST", "purchase-orders/7/approve", R("purchase-orders"), "purchaseFlow"],
  ["POST", "purchase-orders/7/reject", R("purchase-orders"), "purchaseFlow"],
  ["POST", "purchase-orders/7/cancel", W("purchase-orders"), "purchaseFlow"],
  ["POST", "purchase-orders/7/short-close", W("purchase-orders"), "purchaseFlow"],
  ["GET", "purchase/pending-receipts", R("purchase-orders"), "purchaseFlow"],
  ["POST", "requisitions/7/approve", R("requisitions"), "requisitions"],
  ["POST", "requisitions/7/reject", R("requisitions"), "requisitions"],
  // B2 inwardQc
  ["GET", "grn/pending-qc", R("grn"), "inwardQc"],
  ["GET", "grn/rejections", R("grn"), "inwardQc"],
  ["GET", "grn/7/qc-status", R("grn"), "inwardQc"],
  ["POST", "grn/7/cancel", W("grn"), "inwardQc"],
  ["POST", "quality/7/start-inspection", W("quality"), "inwardQc"],
  // QC gate: qcGateExt declares nothing; /result keeps rbac.ts, /evaluate keeps quality-templates
  ["POST", "quality/7/result", W("quality"), "rbac.ts"],
  ["POST", "quality/7/evaluate", W("quality"), "quality-templates"],
  // B3 apMatch
  ["GET", "reports/three-way-match", R("reports"), "apMatch"],
  ["GET", "vendor-bills/billable-lines", R("vendor-bills"), "apMatch"],
  ["GET", "vendor-bills/7/match", R("vendor-bills"), "apMatch"],
  // B4 stockEntryControls
  ["GET", "stock-entries/7", R("stock-entries"), "stockEntries"],
  ["POST", "stock-entries/7/submit", W("stock-entries"), "stockEntries"],
  ["POST", "stock-entries/7/cancel", W("stock-entries"), "stockEntries"],
  ["POST", "stock-entries/7/approve", R("stock-entries"), "stockEntries"],
  ["POST", "stock-entries/7/reject", R("stock-entries"), "stockEntries"],
  // B5 salesGates (CREDIT_OVERRIDE rides on the unchanged confirm / convert rules)
  ["PUT", "quotations/7", W("quotations"), "salesFlow"],
  ["POST", "quotations/7/send", W("quotations"), "salesFlow"],
  ["POST", "quotations/7/approve", W("quotations"), "salesFlow"],
  ["POST", "quotations/7/reject", W("quotations"), "salesFlow"],
  ["POST", "quotations/7/revise", W("quotations"), "salesFlow"],
  ["GET", "quotations/7/credit", R("quotations"), "salesFlow"],
  ["POST", "sales-orders/7/close", W("sales-orders"), "salesFlow"],
  ["GET", "sales-orders/7/credit", R("sales-orders"), "salesFlow"],
  ["POST", "sales-orders/7/confirm", W("sales-orders"), "rbac.ts"],
  ["POST", "quotations/7/convert", W("sales-orders"), "rbac.ts"],
  // B6 workOrders: release / unrelease are "read" at route level, RELEASE_WO in the handler
  ["POST", "jobcards/7/release", R("jobcards"), "workOrders"],
  ["POST", "jobcards/7/unrelease", R("jobcards"), "workOrders"],
  ["GET", "jobcards/7/release-preview", R("jobcards"), "workOrders"],
  // B7 opExecution
  ["POST", "jobcard-operations/7/entries", W("jobcardFlow"), "operationEntries"],
  ["GET", "jobcard-operations/7/entries", R("jobcards"), "operationEntries"],
  ["POST", "jobcard-operations/7/entries/9/reverse", W("jobcardFlow"), "operationEntries"],
  // B8a issueGates + B8b fgReceiptQc
  ["POST", "production/7/cancel", W("production"), "production"],
  ["GET", "production/7/cancel-check", R("production"), "production"],
  ["GET", "production/7/completion-info", R("production"), "production"],
  ["GET", "production/7/qc-status", R("production"), "production"],
  ["POST", "quality/7/disposition", W("quality"), "production"],
  // B9a dispatchFulfilment
  ["GET", "sales-orders/7/fulfilment", R("sales-orders"), "fulfilment"],
  ["GET", "dispatch/7/inspection", R("dispatch"), "fulfilment"],
  ["POST", "dispatch/7/inspection", W("dispatch"), "fulfilment"],
  // B9b invoiceFromDispatch
  ["POST", "dispatch/7/create-invoice", W("invoices"), "dispatchBilling"],
  ["GET", "dispatch/7/billing", R("invoices"), "dispatchBilling"],
  ["GET", "reports/dispatch-unbilled", R("reports"), "dispatchBilling"],
  // C1 projectLifecycle (served by the round-2 pm extension)
  ["POST", "pm-projects/7/submit", W("pm"), "pm"],
  ["POST", "pm-projects/7/close", W("pm"), "pm"],
  ["POST", "pm-projects/7/approve", R("pm"), "pm"],
  ["POST", "pm-projects/7/reject", R("pm"), "pm"],
  ["GET", "pm-projects/7/closure", R("pm"), "pm"],
  ["GET", "pm-projects/7/documents", R("pm"), "pm"],
  // B5 salesGates: a project prefilled from a confirmed order (served by the round-2 pm extension)
  ["POST", "pm-projects/from-sales-order/7", W("pm"), "pm"],
  // C2 projectCosting
  ["GET", "project-costing", R("project-costing"), "projectCost"],
  ["GET", "project-costing/7", R("project-costing"), "projectCost"],
  // C6 approvalsInbox
  ["GET", "approval-queue", R("approvals"), "approvalQueue"],
  ["GET", "approval-queue/counts", R("approvals"), "approvalQueue"],
  // C7 machinesMaster
  ["GET", "machines/7", R("machines"), "machinesMaster"],
  ["PUT", "machines/7", W("machines"), "machinesMaster"],
  // C9 actionCenter
  ["GET", "action-center", AUTH, "actionCenter"],
];

/** Methods and paths no module declares: deny-by-default answers 404 before any handler runs. */
const UNDECLARED: [Method, string][] = [
  ["POST", "audit-log"], ["PUT", "audit-log/PurchaseOrder/7"], ["DELETE", "audit-log/PurchaseOrder/7"],
  ["POST", "action-center"], ["PUT", "action-center"],
  ["POST", "approval-queue"], ["GET", "approval-queue/everything"],
  ["POST", "project-costing"], ["DELETE", "project-costing/7"],
  ["PUT", "stock-reservations/7"], ["DELETE", "stock-reservations/7"],
  ["POST", "material-requirements/7/delete"],
  ["DELETE", "stock-transfers/7"], ["POST", "stock-transfers/7/approve"],
  ["GET", "stock-reports/unknown"], ["POST", "stock-reports/statement"],
  ["GET", "planner/commit"], ["POST", "planner/load"],
  ["POST", "books/unknown"], ["GET", "books/lock"],
  ["PUT", "controls/1"], ["GET", "user-grants/5"],
  ["GET", "reports/no-such-report"],
  ["POST", "jobcards/7/release/now"],
];

/** Round-3 extensions that serve routes (qcGate and plannerGuard only refuse; they declare none). */
const ROUND3_EXTS = [
  "controls", "auditLog", "reservations", "materialRequirements", "stockTransfers", "stockReports", "planner",
  "financeReports", "books", "purchaseFlow", "inwardQc", "apMatch", "stockEntries", "salesFlow", "workOrders",
  "operationEntries", "production", "fulfilment", "dispatchBilling", "projectCost", "approvalQueue",
  "machinesMaster", "actionCenter",
];

/** Every round-3 page: [route, page file under src/app/(dashboard), module the page checks, needs write]. */
const PAGES: [string, string, string, boolean][] = [
  ["/action-center", "action-center/page.tsx", "dashboard", false],
  ["/stock-transfers", "stock-transfers/page.tsx", "stock-transfers", false],
  ["/stock-transfers/new", "stock-transfers/new/page.tsx", "stock-transfers", true],
  ["/stock-transfers/12", "stock-transfers/[id]/page.tsx", "stock-transfers", false],
  ["/stock-transfers/12/edit", "stock-transfers/[id]/edit/page.tsx", "stock-transfers", true],
  ["/stock-reservations", "stock-reservations/page.tsx", "stock-reservations", false],
  ["/stock-reservations/new", "stock-reservations/new/page.tsx", "stock-reservations", true],
  ["/stock-reservations/12", "stock-reservations/[id]/page.tsx", "stock-reservations", false],
  ["/stock/availability", "stock/availability/page.tsx", "stock", false],
  ["/material-requirements", "material-requirements/page.tsx", "material-requirements", false],
  ["/material-requirements/new", "material-requirements/new/page.tsx", "material-requirements", true],
  ["/material-requirements/12", "material-requirements/[id]/page.tsx", "material-requirements", false],
  ["/reports/stock-statement", "reports/stock-statement/page.tsx", "reports", false],
  ["/reports/inventory-planning", "reports/inventory-planning/page.tsx", "reports", false],
  ["/reports/bom-variance", "reports/bom-variance/page.tsx", "reports", false],
  ["/reports/three-way-match", "reports/three-way-match/page.tsx", "reports", false],
  ["/reports/supplier-performance", "reports/supplier-performance/page.tsx", "reports", false],
  ["/reports/dispatch-unbilled", "reports/dispatch-unbilled/page.tsx", "reports", false],
  ["/reports/payables-aging", "reports/payables-aging/page.tsx", "reports", false],
  ["/reports/balance-sheet", "reports/balance-sheet/page.tsx", "reports", false],
  ["/reports/cash-book", "reports/cash-book/page.tsx", "reports", false],
  ["/purchase/pending-receipts", "purchase/pending-receipts/page.tsx", "purchase-orders", false],
  ["/grn/pending-qc", "grn/pending-qc/page.tsx", "grn", false],
  ["/grn/rejections", "grn/rejections/page.tsx", "grn", false],
  ["/scheduling/planner", "scheduling/planner/page.tsx", "production-planning", false],
  ["/project-costing", "project-costing/page.tsx", "project-costing", false],
  ["/project-costing/12", "project-costing/[id]/page.tsx", "project-costing", false],
  ["/settings/workflow", "settings/workflow/page.tsx", "settings", false],
  ["/settings/approvers", "settings/approvers/page.tsx", "settings", false],
  ["/settings/bank", "settings/bank/page.tsx", "settings", false],
  ["/settings/books", "settings/books/page.tsx", "settings", false],
  ["/settings/books/valuation", "settings/books/valuation/page.tsx", "settings", false],
  ["/settings/audit", "settings/audit/page.tsx", "audit-log", false],
  ["/settings/audit/PurchaseOrder/12", "settings/audit/[entity]/[id]/page.tsx", "audit-log", false],
  ["/machines/12", "machines/[id]/page.tsx", "machines", false],
  ["/machines/12/edit", "machines/[id]/edit/page.tsx", "machines", true],
  // A1 warehouse master and C4 quotation edit / revise
  ["/warehouses/12", "warehouses/[id]/page.tsx", "warehouses", false],
  ["/quotations/12/edit", "quotations/[id]/edit/page.tsx", "quotations", true],
  ["/quotations/12/revise", "quotations/[id]/revise/page.tsx", "quotations", true],
];

/** The round-3 nav entries of plan section 5 (the orchestrator adds them to src/lib/nav.ts). */
const NAV_R3: { href: string; area: string; group: string; newHref?: string }[] = [
  { href: "/action-center", area: "dashboard", group: "home" },
  { href: "/stock-transfers", area: "stock-transfers", group: "inventory", newHref: "/stock-transfers/new" },
  { href: "/stock-reservations", area: "stock-reservations", group: "inventory" },
  { href: "/stock/availability", area: "stock", group: "inventory" },
  { href: "/material-requirements", area: "material-requirements", group: "inventory", newHref: "/material-requirements/new" },
  { href: "/reports/stock-statement", area: "reports", group: "inventory" },
  { href: "/reports/inventory-planning", area: "reports", group: "inventory" },
  { href: "/purchase/pending-receipts", area: "purchase-orders", group: "purchase" },
  { href: "/grn/pending-qc", area: "grn", group: "purchase" },
  { href: "/grn/rejections", area: "grn", group: "purchase" },
  { href: "/reports/three-way-match", area: "reports", group: "purchase" },
  { href: "/reports/supplier-performance", area: "reports", group: "purchase" },
  { href: "/scheduling/planner", area: "production-planning", group: "manufacturing" },
  { href: "/reports/bom-variance", area: "reports", group: "manufacturing" },
  { href: "/reports/dispatch-unbilled", area: "reports", group: "sales" },
  { href: "/reports/payables-aging", area: "reports", group: "accounting" },
  { href: "/reports/balance-sheet", area: "reports", group: "accounting" },
  { href: "/reports/cash-book", area: "reports", group: "accounting" },
  { href: "/project-costing", area: "project-costing", group: "projects" },
  { href: "/settings/workflow", area: "settings", group: "admin" },
  { href: "/settings/approvers", area: "settings", group: "admin" },
  { href: "/settings/bank", area: "settings", group: "admin" },
  { href: "/settings/books", area: "settings", group: "admin" },
  { href: "/settings/audit", area: "audit-log", group: "admin" },
];

function sessionOf(role: Role, id = 9000): SessionUser {
  return { id, email: `${role.toLowerCase()}@rbac3.test`, name: role, role, departmentId: null };
}
const segs = (p: string) => p.split("/");
const sorted = (roles: readonly Role[]) => [...roles].sort();

/* ───────── e2e/flow-round3.mjs, read as text (running it needs a browser and a server) ───────── */

const APP_ROOT = path.resolve(__dirname, "..", "src", "app", "(dashboard)");
const flowSource = () => fs.readFileSync(path.resolve(__dirname, "..", "e2e", "flow-round3.mjs"), "utf8");
/** The script's session variables and as("…") logins → the role of that E2E user. */
const FLOW_ROLE: Record<string, Role> = { p: A, admin: A, eng: P, engineer: P, staff: S };

/** The source of the call whose "(" is at `open`, up to its matching ")" (skips strings and line comments). */
function callSource(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < src.length && (src[j] !== ch || src[j - 1] === "\\")) j++;
      i = j;
    } else if (ch === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && --depth === 0) {
      return src.slice(open, i + 1);
    }
  }
  throw new Error(`flow-round3.mjs: unbalanced call at offset ${open}`);
}

type FlowCall = { method: Method; path: string; role: Role; want: number[]; line: number };
/** Every api / get / post call of the script with a literal path (ids become 7, the query string is dropped). */
function flowCalls(): FlowCall[] {
  const src = flowSource();
  const site = /\b(api|get|post)\(\s*(?:await as\("(\w+)"\)|(\w+))\s*,\s*(?:"(GET|POST|PUT|DELETE)"\s*,\s*)?(["`])([^"`]*)\5/g;
  const calls: FlowCall[] = [];
  for (const m of src.matchAll(site)) {
    const [, helper, login, variable, verb, , raw] = m;
    // api(page, "GET", path, …) inside the get / post helpers themselves: no literal path.
    if (helper === "api" && !verb) continue;
    const who = login ?? variable;
    const role = FLOW_ROLE[who];
    const line = src.slice(0, m.index).split("\n").length;
    assert.ok(role, `flow-round3.mjs line ${line}: unknown session "${who}"`);
    const text = callSource(src, (m.index ?? 0) + helper.length);
    const want = /,\s*\[\s*(\d{3}(?:\s*,\s*\d{3})*)\s*\]\s*\)$/.exec(text)?.[1].split(/\s*,\s*/).map(Number) ?? [200, 201];
    const method = (helper === "api" ? verb : helper.toUpperCase()) as Method;
    calls.push({ method, path: raw.replace(/\$\{[^}]*\}/g, "7").split("?")[0], role, want, line });
  }
  return calls;
}

/** The page file (relative to src/app/(dashboard)) that serves `route`, or null. */
function pageFileFor(route: string): string | null {
  let dir = APP_ROOT;
  const parts: string[] = [];
  for (const seg of route.split("?")[0].split("/").filter(Boolean)) {
    const exact = path.join(dir, seg);
    const name = fs.existsSync(exact) && fs.statSync(exact).isDirectory()
      ? seg
      : fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.isDirectory() && /^\[[^.\]]+\]$/.test(e.name))?.name;
    if (!name) return null;
    parts.push(name);
    dir = path.join(dir, name);
  }
  return fs.existsSync(path.join(dir, "page.tsx")) ? [...parts, "page.tsx"].join("/") : null;
}

async function call(promise: Promise<Response | null> | (() => Promise<Response | null>)): Promise<CallResult> {
  try {
    const response = await (typeof promise === "function" ? promise() : promise);
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json().catch(() => ({})) };
  } catch (error) {
    // Some read helpers throw the 403 Response of a row-scope check instead of an HttpError.
    if (error instanceof Response) return { status: error.status, body: await error.json().catch(() => ({})) };
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
async function data<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; status: number; error: string }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    if (error instanceof Response) return { ok: false, status: error.status, error: String((await error.json().catch(() => ({}))).error ?? "") };
    const domain = error as { status?: number; message?: string };
    return { ok: false, status: domain.status ?? 500, error: domain.message ?? String(error) };
  }
}

/** The handler refused for a missing approval right (assertGrant / hasGrant wording). */
const GRANT_DENIAL = /You need the .+ right|exceeds your approval limit/;

describe("round 3 RBAC matrix (C10)", () => {
  let db: TestDb;
  let rbac: typeof import("../src/server/api/rbac");
  let perms: typeof import("../src/lib/permissions");
  let extIndex: typeof import("../src/server/api/ext/index");

  before(async () => {
    db = await setupPrismaTestDb();
    rbac = await import("../src/server/api/rbac");
    perms = await import("../src/lib/permissions");
    extIndex = await import("../src/server/api/ext/index");
  });

  after(async () => {
    await db?.cleanup();
  });

  /** Who may read approvals right now: the round-2 rows, or the C6 widening once the orchestrator applied it. */
  function approvalReaders(): Role[] {
    const now = ALL.filter((r) => perms.can(r, "approvals", "read"));
    const known = [APPROVALS_BEFORE_C6, APPROVALS_WIDENED].some((x) => sorted(x).join() === sorted(now).join());
    assert.ok(known, `approvals readers are ${now.join(", ")} — expected Admin/Manager, or + Staff/PE/DH after C6`);
    return now;
  }

  function allowedBy(rule: Rule): Role[] {
    if (rule.kind === "authenticated") return ALL;
    if (rule.kind === "roles") return rule.roles;
    if (rule.module === "approvals") return rule.action === "read" ? approvalReaders() : [A, M];
    const row = ACCESS[rule.module];
    assert.ok(row, `no literal access row for ${rule.module}`);
    return row[rule.action];
  }

  /* ───────── 1 · module rows ───────── */

  it("pins the access rows of every module a round-3 route checks", () => {
    for (const [mod, row] of Object.entries(ACCESS)) {
      for (const role of ALL) {
        assert.equal(perms.can(role, mod, "read"), row.read.includes(role), `${role} read ${mod}`);
        assert.equal(perms.can(role, mod, "write"), row.write.includes(role), `${role} write ${mod}`);
      }
    }
    // Vendors read nothing internal on the round-3 surface; operators only the shop-floor modules.
    for (const mod of Object.keys(ACCESS)) {
      if (mod !== "dashboard") assert.equal(perms.can(V, mod, "read"), false, `VENDOR must not read ${mod}`);
    }
    assert.deepEqual(
      Object.keys(ACCESS).filter((m) => perms.can(O, m, "read")).sort(),
      ["dashboard", "jobcardFlow", "jobcards", "production", "quality"],
    );
    approvalReaders();
    assert.equal(perms.can(S, "approvals", "write"), false);
    for (const role of ALL) assert.equal(perms.can(role, "approvals", "write"), role === A || role === M, `${role} write approvals`);
  });

  /* ───────── 2 · route matrix ───────── */

  it("resolves every round-3 route to its declared rule and lets exactly the right roles through", () => {
    const seen = new Set<string>();
    for (const [method, p, rule, owner] of ROUTES) {
      const key = `${method} /${p}`;
      assert.equal(seen.has(key), false, `duplicate matrix row ${key}`);
      seen.add(key);
      const resolved = rbac.resolveRoutePermission(method, segs(p));
      if (rule.kind === "roles") {
        assert.equal(resolved.kind, "roles", `${key} (${owner}) resolves to ${JSON.stringify(resolved)}`);
        assert.deepEqual(sorted((resolved as { roles: Role[] }).roles), sorted(rule.roles), `${key} role list`);
      } else {
        assert.deepEqual(resolved, rule, `${key} (${owner})`);
      }
      const allowed = allowedBy(rule);
      for (const role of ALL) {
        const denied = rbac.authorizeRoute(method, segs(p), sessionOf(role));
        if (allowed.includes(role)) {
          assert.equal(denied, null, `${role} must pass ${key}`);
        } else {
          assert.ok(denied, `${role} must be refused ${key}`);
          assert.equal(denied.status, 403, `${role} on ${key}`);
        }
      }
    }
  });

  it("keeps undeclared round-3 methods and paths at 404 for every role", () => {
    for (const [method, p] of UNDECLARED) {
      assert.deepEqual(rbac.resolveRoutePermission(method, segs(p)), { kind: "unknown" }, `${method} /${p}`);
      for (const role of ALL) assert.equal(rbac.authorizeRoute(method, segs(p), sessionOf(role))?.status, 404, `${role} ${method} /${p}`);
    }
  });

  it("covers every round-3 extension, and the refusal-only guards declare no route", () => {
    const exts = extIndex.API_EXTENSIONS;
    const owners = new Set<string>();
    for (const [method, p] of ROUTES) {
      const ext = exts.find((e) => e.permission?.(method, segs(p)) !== undefined);
      if (ext) owners.add(ext.name);
    }
    const missing = ROUND3_EXTS.filter((name) => !owners.has(name));
    assert.deepEqual(missing, [], `round-3 extensions without a row in the matrix: ${missing.join(", ")}`);
    for (const name of ROUND3_EXTS) assert.ok(exts.some((e) => e.name === name), `extension ${name} is registered`);

    const qcGate = exts.find((e) => e.name === "qcGate");
    const plannerGuard = exts.find((e) => e.name === "plannerGuard");
    assert.ok(qcGate && plannerGuard);
    for (const p of ["quality/7/result", "quality/7/evaluate"]) assert.equal(qcGate.permission?.("POST", segs(p)), undefined, p);
    for (const p of ["jobcards/7/plan-operations", "jobcards/7/apply-routing"]) assert.equal(plannerGuard.permission?.("POST", segs(p)), undefined, p);
    // Registry order: the guards run before the round-2 handlers they protect.
    const order = exts.map((e) => e.name);
    assert.ok(order.indexOf("qcGate") < order.indexOf("quality-templates"), "qcGate before quality-templates");
    assert.ok(order.indexOf("plannerGuard") < order.indexOf("routing"), "plannerGuard before routing");
  });

  it("declares no other round-3 route on the paths it knows (every method of every matrix, undeclared and e2e path)", () => {
    const exts = extIndex.API_EXTENSIONS;
    const round3 = new Set(ROUND3_EXTS);
    // Ids are arbitrary: user-grants/5 and user-grants/7 are the same route.
    const shape = (method: Method, p: string) => `${method} /${p.split("/").map((s) => (/^\d+$/.test(s) ? ":id" : s)).join("/")}`;
    const inMatrix = new Set(ROUTES.map(([m, p]) => shape(m, p)));
    const paths = new Set([...ROUTES.map(([, p]) => p), ...UNDECLARED.map(([, p]) => p), ...flowCalls().map((c) => c.path)]);
    const extra: string[] = [];
    for (const p of paths) {
      for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
        // The first extension that declares a route decides its rule (registry order).
        const owner = exts.find((e) => e.permission?.(method, segs(p)) !== undefined);
        if (owner && round3.has(owner.name) && !inMatrix.has(shape(method, p))) extra.push(`${shape(method, p)} (${owner.name})`);
      }
    }
    assert.deepEqual(extra, [], "round-3 routes missing from the matrix");
  });

  it("keeps the approval endpoints at module read so the DB-fresh grant decides (no role shortcut)", () => {
    // A STAFF / PE / DH session reaches each decision handler; only the grant (section 3) decides.
    const decisions: [string, Role[]][] = [
      ["purchase-orders/7/approve", [S, P]], ["requisitions/7/approve", [S, P, D]], ["boms/7/approve", [S, P, D]],
      ["jobcards/7/release", [S, P, D, O]], ["stock-entries/7/approve", [S]], ["pm-projects/7/approve", [S, P, D]],
    ];
    for (const [p, roles] of decisions) {
      for (const role of roles) assert.equal(rbac.authorizeRoute("POST", segs(p), sessionOf(role)), null, `${role} reaches POST /${p}`);
      assert.equal(rbac.authorizeRoute("POST", segs(p), sessionOf(V))?.status, 403, `VENDOR never reaches POST /${p}`);
    }
  });

  /* ───────── 3 · handler grant checks (DB-fresh) ───────── */

  describe("approval rights in the handlers", () => {
    type Who = "admin" | "mgr" | "staff" | "staffG" | "staffIndent" | "pe" | "peG" | "dh" | "dhG" | "op" | "vendor" | "inactiveG";
    const u = {} as Record<Who | "maker", SessionUser>;
    let deptId = 0;
    let supplierId = 0;
    let customerId = 0;
    let itemId = 0;
    let seq = 0;
    const day = new Date("2026-12-20T00:00:00.000Z");

    /**
     * What the caller gets: refused by the route rule, refused by the handler for the missing grant,
     * refused by the handler for another reason (row scope), or through the grant check.
     */
    type Outcome = "route" | "grant" | "deny" | "pass";

    async function outcome(method: Method, p: string, user: SessionUser, handler: () => Promise<Response | null>): Promise<{ o: Outcome; r: CallResult | null }> {
      const denied = rbac.authorizeRoute(method, segs(p), user);
      if (denied) {
        assert.equal(denied.status, 403);
        // Defence in depth for the roles that can never hold a grant: the handler refuses them on its own
        // (the grant, or the row scope) even when the route rule is bypassed. Grantable roles rely on the
        // route rule for module access, so they are not called directly.
        if (user.role === "OPERATOR" || user.role === "VENDOR") {
          const direct = await call(handler);
          assert.equal(direct.status, 403, `${user.role} called ${method} /${p} directly: ${direct.status} ${JSON.stringify(direct.body)}`);
        }
        return { o: "route", r: null };
      }
      const r = await call(handler);
      if (r.status === 403 && GRANT_DENIAL.test(String(r.body?.error ?? ""))) return { o: "grant", r };
      if (r.status === 403) return { o: "deny", r };
      return { o: "pass", r };
    }

    async function expectMatrix(label: string, method: Method, p: (who: Who) => string, expected: Record<Who, Outcome>, handler: (who: Who, user: SessionUser) => Promise<Response | null>) {
      for (const who of Object.keys(expected) as Who[]) {
        const user = u[who];
        const { o, r } = await outcome(method, p(who), user, () => handler(who, user));
        assert.equal(o, expected[who], `${label}: ${who} (${user.role}) got ${o}${r ? ` — ${r.status} ${JSON.stringify(r.body)}` : ""}`);
        if (o === "pass") assert.ok(r && r.status < 500, `${label}: ${who} passed the grant but the handler failed: ${JSON.stringify(r?.body)}`);
      }
    }

    before(async () => {
      const { prisma } = db;
      await prisma.company.create({ data: { name: "RBAC3 Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
      deptId = (await prisma.department.create({ data: { code: "MACH", name: "Machining" } })).id;
      const mk = async (key: Who | "maker", role: Role, opts: { dept?: boolean; isActive?: boolean } = {}) => {
        const row = await prisma.user.create({
          data: { email: `${key.toLowerCase()}@rbac3.test`, name: `RBAC3 ${key}`, passwordHash: "unused", role, isActive: opts.isActive ?? true, departmentId: opts.dept ? deptId : null },
        });
        u[key] = { id: row.id, email: row.email, name: row.name, role, departmentId: row.departmentId };
      };
      await mk("admin", A); await mk("mgr", M); await mk("staff", S); await mk("staffG", S); await mk("staffIndent", S);
      await mk("pe", P); await mk("peG", P); await mk("dh", D, { dept: true }); await mk("dhG", D, { dept: true });
      await mk("op", O); await mk("vendor", V); await mk("inactiveG", S, { isActive: false }); await mk("maker", S);
      const all = ["APPROVE_INDENT", "APPROVE_PO", "APPROVE_BOM", "RELEASE_WO", "QC_SIGNOFF", "APPROVE_STOCK_ENTRY", "CREDIT_OVERRIDE", "APPROVE_PROJECT"] as const;
      for (const who of ["staffG", "peG", "dhG", "inactiveG"] as const) {
        for (const grant of all) {
          await prisma.userGrant.create({ data: { userId: u[who].id, grant, limitAmount: grant === "APPROVE_PO" ? 100000 : null, grantedById: u.admin.id } });
        }
      }
      // Grants do not leak into each other: this user may approve indents only.
      await prisma.userGrant.create({ data: { userId: u.staffIndent.id, grant: "APPROVE_INDENT" } });
      // Operators and vendors never hold grants, even with a row.
      await prisma.userGrant.create({ data: { userId: u.op.id, grant: "RELEASE_WO" } });
      await prisma.userGrant.create({ data: { userId: u.op.id, grant: "QC_SIGNOFF" } });

      supplierId = (await prisma.party.create({ data: { code: "SUP-R3", name: "Nirmal Steel Traders", type: "SUPPLIER", stateCode: 27 } })).id;
      customerId = (await prisma.party.create({ data: { code: "CUS-R3", name: "Kaveri Pumps", type: "CUSTOMER", stateCode: 27, creditLimit: 1000 } })).id;
      itemId = (await prisma.item.create({ data: { code: "RM-R3", name: "EN8 round bar 40", type: "RAW_MATERIAL", gstRate: 18, hsnCode: "72142090" } })).id;
    });

    const DENIED_BY_ROUTE = { op: "route", vendor: "route" } as const;

    it("APPROVE_INDENT: requisition approve / reject", async () => {
      const { prisma } = db;
      const { requisitionAction } = await import("../src/server/api/requisitions");
      // Holders get past the grant to the lookup (404 for a missing indent); non-holders are refused first.
      await expectMatrix("requisition approve", "POST", () => "requisitions/999999/approve", {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "pass", pe: "grant", peG: "pass",
        dh: "grant", dhG: "pass", ...DENIED_BY_ROUTE, inactiveG: "grant",
      }, (_who, user) => requisitionAction(999999, "approve", {}, user));

      const pending = async () => (await prisma.purchaseRequisition.create({
        data: {
          number: `PR-R3-${++seq}`, date: day, status: "PENDING_APPROVAL", requestedById: u.maker.id, departmentId: deptId,
          lines: { create: [{ itemId, qty: 10 }] },
        },
      })).id;
      const first = await pending();
      const approved = await call(requisitionAction(first, "approve", {}, u.staffIndent));
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.equal((await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: first } })).status, "APPROVED");
      assert.equal((await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: first } })).approvedById, u.staffIndent.id);
      // The department head with the right reviews their department's indent.
      const second = await pending();
      assert.equal((await call(requisitionAction(second, "reject", { reason: "Duplicate of an open indent" }, u.dhG))).status, 200);
      assert.equal((await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: second } })).status, "REJECTED");
      // Revoking the row takes effect on the next request (the session is not trusted).
      await prisma.userGrant.delete({ where: { userId_grant: { userId: u.staffIndent.id, grant: "APPROVE_INDENT" } } });
      const third = await pending();
      const revoked = await call(requisitionAction(third, "approve", {}, u.staffIndent));
      assert.equal(revoked.status, 403);
      assert.match(String(revoked.body.error), /Indent approval right/);
      assert.equal((await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: third } })).status, "PENDING_APPROVAL");
      await prisma.userGrant.create({ data: { userId: u.staffIndent.id, grant: "APPROVE_INDENT" } });
    });

    it("APPROVE_PO: purchase-order approve, per-user and company limits", async () => {
      const { prisma } = db;
      const { runAction } = await import("../src/server/api/actions");
      const po = async (status: "DRAFT" | "PENDING_APPROVAL", total: number) => (await prisma.purchaseOrder.create({
        data: {
          number: `PO-R3-${++seq}`, date: day, partyId: supplierId, status, subtotal: total, total, createdById: u.maker.id,
          lines: { create: [{ itemId, description: "EN8 round bar 40", qty: 10, rate: total / 10, amount: total }] },
        },
      })).id;
      // The PO is loaded first, so a DRAFT PO tells the outcomes apart: holders reach the status check (409).
      const draft = await po("DRAFT", 5000);
      await expectMatrix("PO approve", "POST", () => `purchase-orders/${draft}/approve`, {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "grant", pe: "grant", peG: "pass",
        dh: "route", dhG: "route", ...DENIED_BY_ROUTE, inactiveG: "grant",
      }, (_who, user) => runAction("purchase-orders", draft, "approve", undefined, {}, user));
      assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: draft } })).status, "DRAFT");

      // Within the holder's own limit (₹1,00,000) it is approved; above it the handler refuses.
      const small = await po("PENDING_APPROVAL", 50000);
      assert.equal((await call(runAction("purchase-orders", small, "approve", undefined, {}, u.staffG))).status, 200);
      assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: small } })).status, "APPROVED");
      const big = await po("PENDING_APPROVAL", 150000);
      const over = await call(runAction("purchase-orders", big, "approve", undefined, {}, u.staffG));
      assert.equal(over.status, 403);
      assert.match(String(over.body.error), /exceeds your approval limit/);
      // A manager is capped only by the company limit; an admin never.
      await prisma.company.updateMany({ data: { poApprovalLimit: 120000 } });
      assert.equal((await call(runAction("purchase-orders", big, "approve", undefined, {}, u.mgr))).status, 403);
      assert.equal((await call(runAction("purchase-orders", big, "approve", undefined, {}, u.admin))).status, 200);
      await prisma.company.updateMany({ data: { poApprovalLimit: null } });
      assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: big } })).approvedById, u.admin.id);
    });

    it("APPROVE_STOCK_ENTRY: stock-entry approve / reject", async () => {
      const { stockEntryAction } = await import("../src/server/api/stockEntryFlow");
      await expectMatrix("stock entry approve", "POST", () => "stock-entries/999999/approve", {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "grant", pe: "route", peG: "route",
        dh: "route", dhG: "route", ...DENIED_BY_ROUTE, inactiveG: "grant",
      }, (_who, user) => stockEntryAction(999999, "approve", {}, user));
      await expectMatrix("stock entry reject", "POST", () => "stock-entries/999999/reject", {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "grant", pe: "route", peG: "route",
        dh: "route", dhG: "route", ...DENIED_BY_ROUTE, inactiveG: "grant",
      }, (_who, user) => stockEntryAction(999999, "reject", { reason: "Recount does not match" }, user));
    });

    it("APPROVE_BOM and APPROVE_PROJECT: BOM and project decisions", async () => {
      const { bomAction } = await import("../src/server/api/boms");
      const { projectAction } = await import("../src/server/api/pm");
      const expected = {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "grant", pe: "grant", peG: "pass",
        dh: "grant", dhG: "pass", ...DENIED_BY_ROUTE, inactiveG: "grant",
      } as const;
      await expectMatrix("BOM approve", "POST", () => "boms/999999/approve", expected, (_who, user) => bomAction(999999, "approve", {}, user));
      await expectMatrix("project approve", "POST", () => "pm-projects/999999/approve", expected, (_who, user) => projectAction(999999, "approve", {}, user));
      await expectMatrix("project reject", "POST", () => "pm-projects/999999/reject", expected,
        (_who, user) => projectAction(999999, "reject", { reason: "Budget not agreed with the customer" }, user));

      // A real decision by a grant holder that is not a manager.
      const { prisma } = db;
      const project = await prisma.project.create({
        data: {
          code: `PRJ-R3-${++seq}`, name: "Pump skid revamp", status: "PLANNING", managerId: u.maker.id,
          startDate: day, endDate: new Date("2027-02-28T00:00:00.000Z"),
          submittedAt: day, submittedById: u.maker.id, createdById: u.maker.id,
        },
      });
      const decided = await call(projectAction(project.id, "approve", {}, u.peG));
      assert.equal(decided.status, 200, JSON.stringify(decided.body));
      const row = await prisma.project.findUniqueOrThrow({ where: { id: project.id } });
      assert.ok(row.approvedAt, "approvedAt is set");
      assert.equal(row.approvedById, u.peG.id);
    });

    it("RELEASE_WO: work-order release after the jobcard row scope", async () => {
      const { prisma } = db;
      const { releaseWorkOrder } = await import("../src/server/api/workOrders");
      const jc = async (data: { projectEngineerId?: number; assignedOperatorId?: number }) => (await prisma.jobcard.create({
        data: { number: `JC-R3-${++seq}`, date: day, itemDescription: "Pump shaft 25 mm", qtyOrdered: 5, ...data },
      })).id;
      const open = await jc({});
      const ofPe = await jc({ projectEngineerId: u.pe.id });
      const ofPeG = await jc({ projectEngineerId: u.peG.id });
      const ofOp = await jc({ assignedOperatorId: u.op.id });
      const target = (who: Who) => (who === "pe" ? ofPe : who === "peG" ? ofPeG : who === "op" ? ofOp : open);
      await expectMatrix("jobcard release", "POST", (who) => `jobcards/${target(who)}/release`, {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "grant",
        // PE: inside their own jobcard the grant decides
        pe: "grant", peG: "pass",
        // DH: no drawing assignment of their department on the jobcard, so the row scope refuses first
        dh: "deny", dhG: "deny",
        // An operator reaches the handler (jobcards read) but never holds a grant, even with a UserGrant row.
        op: "grant", vendor: "route", inactiveG: "grant",
      }, (who, user) => releaseWorkOrder(target(who), {}, user));
      // A project engineer outside the jobcard is refused by the row scope, whatever their grants.
      const outside = await call(releaseWorkOrder(ofPe, {}, u.peG));
      assert.equal(outside.status, 403);
      assert.doesNotMatch(String(outside.body.error), GRANT_DENIAL);
    });

    it("QC_SIGNOFF: dispatch inspection, gate-QC disposition and stock leaving QC hold", async () => {
      const { prisma } = db;
      const { recordDispatchInspection } = await import("../src/server/api/fulfilment");
      const { recordQcDisposition } = await import("../src/server/api/productionFlow");
      const { createTransfer } = await import("../src/server/api/stockTransfers");
      const body = { lines: [{ lineId: 1, accepted: 1, rejected: 0 }] };
      await expectMatrix("dispatch inspection", "POST", () => "dispatch/999999/inspection", {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "grant", pe: "route", peG: "route",
        dh: "route", dhG: "route", ...DENIED_BY_ROUTE, inactiveG: "grant",
      }, (_who, user) => recordDispatchInspection(999999, body, user));

      // A gate QC (auto-created pre-dispatch check): only a QC sign-off holder may post its disposition.
      const qc = await prisma.qualityCheck.create({
        data: { number: `QC-R3-${++seq}`, date: day, refType: "DISPATCH", refNo: "DC-R3-1", autoCreated: true },
      });
      await expectMatrix("QC disposition", "POST", () => `quality/${qc.id}/disposition`, {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "grant",
        // Project engineers / department heads open pre-dispatch checks only with the sign-off right.
        pe: "deny", peG: "pass", dh: "deny", dhG: "pass",
        op: "deny", vendor: "route", inactiveG: "grant",
      }, (_who, user) => recordQcDisposition(qc.id, { rejectDisposition: "SCRAP", reason: "Cracked casting" }, user));

      // Moving stock out of QC hold needs the right even to raise the draft; a normal transfer does not.
      const qcHold = await prisma.warehouse.create({ data: { code: "WH-QC", name: "QC Hold" } });
      const rm = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw Material Store" } });
      const fg = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished Goods Store" } });
      const out = (from: number, to: number) => ({ fromWarehouseId: from, toWarehouseId: to, reason: "Released after re-inspection", lines: [{ itemId, qty: 2 }] });
      await expectMatrix("transfer out of QC hold", "POST", () => "stock-transfers", {
        admin: "pass", mgr: "pass", staff: "grant", staffG: "pass", staffIndent: "grant", pe: "route", peG: "route",
        dh: "route", dhG: "route", ...DENIED_BY_ROUTE, inactiveG: "grant",
      }, (_who, user) => createTransfer(out(qcHold.id, rm.id), user));
      const plain = await call(createTransfer(out(rm.id, fg.id), u.staff));
      assert.equal(plain.status, 201, JSON.stringify(plain.body));
    });

    it("CREDIT_OVERRIDE: the credit gate of confirm / convert", async () => {
      const { prisma } = db;
      const { enforceCreditLimit } = await import("../src/lib/creditExposure");
      const holders: Who[] = ["admin", "mgr", "staffG", "peG", "dhG"];
      for (const who of ["admin", "mgr", "staff", "staffG", "staffIndent", "pe", "peG", "dh", "dhG", "op", "vendor", "inactiveG"] as Who[]) {
        const user = u[who];
        const holder = holders.includes(who);
        // Over the limit with no reason: 409 CREDIT_LIMIT, telling the caller whether they could override.
        const bare = await data(prisma.$transaction((tx) => enforceCreditLimit(tx, { party: customerId, orderTotal: 5000, user })));
        assert.equal(bare.ok, false, who);
        if (!bare.ok) assert.equal(bare.status, 409, `${who}: ${bare.error}`);
        // With a reason: the override is recorded for holders, 403 for everyone else.
        const withReason = await data(prisma.$transaction((tx) => enforceCreditLimit(tx, {
          party: customerId, orderTotal: 5000, user, overrideReason: "Advance cheque deposited today",
        })));
        if (holder) {
          assert.equal(withReason.ok, true, `${who} holds CREDIT_OVERRIDE: ${withReason.ok ? "" : withReason.error}`);
          if (withReason.ok) assert.equal(withReason.value.override?.byId, user.id);
        } else {
          assert.equal(withReason.ok, false, `${who} must not override`);
          if (!withReason.ok) {
            assert.equal(withReason.status, 403, `${who}: ${withReason.error}`);
            assert.match(withReason.error, /Credit override right/);
          }
        }
      }
      // Within the limit nobody needs the right.
      const within = await data(prisma.$transaction((tx) => enforceCreditLimit(tx, { party: customerId, orderTotal: 500, user: u.staff })));
      assert.equal(within.ok, true);
      if (within.ok) assert.equal(within.value.override, null);
    });

    it("user grants: the view, persona and revoke the e2e flow relies on to add rights and put them back", async () => {
      const { prisma } = db;
      const { listUserGrants, applyPersona, upsertUserGrant, deleteUserGrant } = await import("../src/server/api/controls");
      const target = await prisma.user.create({ data: { email: "e2e-grant@rbac3.test", name: "RBAC3 e2e grant user", passwordHash: "unused", role: S } });
      const view = async () => {
        const r = await call(listUserGrants(u.admin));
        assert.equal(r.status, 200, JSON.stringify(r.body));
        return r.body;
      };
      const held = async (): Promise<Json[]> => ((await view()).rows as Json[]).filter((r) => r.userId === target.id);

      // `grants` lists the right definitions; `rows` are the grant rows, each with its id (the restore revokes by id).
      const first = await view();
      assert.ok(first.grants.length > 0 && first.grants.every((g: Json) => typeof g.key === "string" && g.userId === undefined && g.id === undefined));
      assert.ok(first.users.some((x: Json) => x.id === target.id && x.email === target.email), "the user is listed with its login email");
      assert.deepEqual(await held(), []);

      // A held PO cap: the persona adds the missing right and resets the cap to its default (₹5,00,000).
      assert.equal((await call(upsertUserGrant({ userId: target.id, grant: "APPROVE_PO", limitAmount: 200000 }, u.admin))).status, 200);
      const applied = await call(applyPersona({ userId: target.id, persona: "PURCHASE_MANAGER" }, u.admin));
      assert.equal(applied.status, 200, JSON.stringify(applied.body));
      const after = await held();
      assert.deepEqual(after.map((r) => r.grant).sort(), ["APPROVE_INDENT", "APPROVE_PO"]);
      assert.equal(after.find((r) => r.grant === "APPROVE_PO")?.limitAmount, 500000, "the persona default replaced the held cap");
      assert.ok(after.every((r) => Number.isInteger(r.id)));

      // The restore: revoke the added row by id and put the cap back.
      const added = after.find((r) => r.grant === "APPROVE_INDENT");
      assert.equal((await call(deleteUserGrant(added.id, u.admin))).status, 200);
      assert.equal((await call(upsertUserGrant({ userId: target.id, grant: "APPROVE_PO", limitAmount: 200000 }, u.admin))).status, 200);
      assert.deepEqual((await held()).map((r) => [r.grant, r.limitAmount]), [["APPROVE_PO", 200000]]);

      // Only Admin hands out rights.
      assert.equal((await call(applyPersona({ userId: target.id, persona: "QC_MANAGER" }, u.staffG))).status, 403);
      await prisma.userGrant.deleteMany({ where: { userId: target.id } });
    });
  });

  /* ───────── 4 · IDOR: row scope on the round-3 read models ───────── */

  describe("row scope (IDOR)", () => {
    const u = {} as Record<"staff" | "pe" | "pe2" | "dh" | "op" | "vendor" | "mgr" | "admin", SessionUser>;
    const id = {} as Record<"jcA" | "jcB" | "mrA" | "mrB" | "mrC" | "resA" | "resB" | "resC" | "prjA" | "prjB", number>;

    before(async () => {
      const { prisma } = db;
      const dept = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
      const mk = async (key: keyof typeof u, role: Role, departmentId: number | null = null) => {
        const row = await prisma.user.create({ data: { email: `idor-${key}@rbac3.test`, name: `IDOR ${key}`, passwordHash: "unused", role, departmentId } });
        u[key] = { id: row.id, email: row.email, name: row.name, role, departmentId };
      };
      await mk("admin", A); await mk("mgr", M); await mk("staff", S); await mk("pe", P); await mk("pe2", P);
      await mk("dh", D, dept.id); await mk("op", O); await mk("vendor", V);
      const item = await prisma.item.create({ data: { code: "RM-IDOR", name: "SS304 plate 6 mm", type: "RAW_MATERIAL" } });
      const day = new Date("2026-12-18T00:00:00.000Z");
      id.jcA = (await prisma.jobcard.create({ data: { number: "JC-IDOR-A", date: day, itemDescription: "Valve body A", qtyOrdered: 4, projectEngineerId: u.pe.id } })).id;
      id.jcB = (await prisma.jobcard.create({ data: { number: "JC-IDOR-B", date: day, itemDescription: "Valve body B", qtyOrdered: 4, projectEngineerId: u.pe2.id } })).id;
      const mr = async (number: string, jobcardId: number | null) => (await prisma.materialRequirement.create({
        data: {
          number, date: day, source: "MANUAL", qty: 4, jobcardId,
          lines: { create: [{ itemId: item.id, requiredQty: 8, shortQty: 8 }] },
        },
      })).id;
      id.mrA = await mr("MR-IDOR-A", id.jcA);
      id.mrB = await mr("MR-IDOR-B", id.jcB);
      id.mrC = await mr("MR-IDOR-C", null);
      id.resA = (await prisma.stockReservation.create({ data: { itemId: item.id, qty: 3, refType: "JOBCARD", refId: id.jcA } })).id;
      id.resB = (await prisma.stockReservation.create({ data: { itemId: item.id, qty: 3, refType: "MATERIAL_REQUIREMENT", refId: id.mrB } })).id;
      id.resC = (await prisma.stockReservation.create({ data: { itemId: item.id, qty: 1, refType: "MANUAL", refId: 0, notes: "Customer sample" } })).id;
      id.prjA = (await prisma.project.create({ data: { code: "PRJ-IDOR-A", name: "Engineer A project", managerId: u.pe.id } })).id;
      id.prjB = (await prisma.project.create({ data: { code: "PRJ-IDOR-B", name: "Engineer B project", managerId: u.pe2.id, members: { create: [{ userId: u.pe2.id }] } } })).id;
    });

    it("material requirements: engineers see their own work orders and the unlinked ones only", async () => {
      const { listRequirementsData, getRequirementData } = await import("../src/server/api/materialRequirements");
      const numbers = async (user: SessionUser) => (await listRequirementsData({}, user)).rows.map((r) => r.number).filter((n) => n.startsWith("MR-IDOR")).sort();
      assert.deepEqual(await numbers(u.staff), ["MR-IDOR-A", "MR-IDOR-B", "MR-IDOR-C"]);
      assert.deepEqual(await numbers(u.pe), ["MR-IDOR-A", "MR-IDOR-C"]);
      assert.deepEqual(await numbers(u.pe2), ["MR-IDOR-B", "MR-IDOR-C"]);
      assert.deepEqual(await numbers(u.dh), ["MR-IDOR-C"], "a department head without assignments sees no work-order demand");
      const own = await data(getRequirementData(id.mrA, u.pe));
      assert.equal(own.ok, true);
      const foreign = await data(getRequirementData(id.mrB, u.pe));
      assert.equal(foreign.ok, false);
      if (!foreign.ok) assert.equal(foreign.status, 403);
      const dhForeign = await data(getRequirementData(id.mrA, u.dh));
      assert.equal(dhForeign.ok, false);
      if (!dhForeign.ok) assert.equal(dhForeign.status, 403);
      // Route level: operators and vendors never reach the list.
      for (const user of [u.op, u.vendor]) assert.equal(rbac.authorizeRoute("GET", ["material-requirements"], user)?.status, 403);
    });

    it("reservations: holds of foreign work orders are hidden from lists and refused on open", async () => {
      const { listReservationsData, getReservationData } = await import("../src/server/api/reservations");
      const ids = async (user: SessionUser) => {
        const list = await listReservationsData({ status: "ALL" }, user);
        return { ids: list.rows.map((r) => r.id).filter((x) => [id.resA, id.resB, id.resC].includes(x)).sort((a, b) => a - b), hidden: list.hidden };
      };
      assert.deepEqual((await ids(u.staff)).ids, [id.resA, id.resB, id.resC].sort((a, b) => a - b));
      const pe = await ids(u.pe);
      assert.deepEqual(pe.ids, [id.resA, id.resC].sort((a, b) => a - b), "PE sees its jobcard's hold and the manual one");
      assert.ok(pe.hidden >= 1, "the foreign hold is counted as hidden");
      const pe2 = await ids(u.pe2);
      assert.deepEqual(pe2.ids, [id.resB, id.resC].sort((a, b) => a - b), "a hold through the MR of a foreign jobcard is scoped too");
      const foreign = await data(getReservationData(id.resB, u.pe));
      assert.equal(foreign.ok, false);
      if (!foreign.ok) assert.equal(foreign.status, 403);
      assert.equal((await data(getReservationData(id.resA, u.pe))).ok, true);
      assert.equal((await data(getReservationData(id.resC, u.pe))).ok, true);
      for (const user of [u.op, u.vendor]) assert.equal(rbac.authorizeRoute("GET", ["stock-reservations", String(id.resA)], user)?.status, 403);
    });

    it("project costing: engineers cost only the projects they manage, created or belong to", async () => {
      const { projectCostRows, getCostSheet } = await import("../src/server/api/projectCost");
      const codes = async (user: SessionUser) => (await projectCostRows(user)).map((r) => r.code).filter((c) => c.startsWith("PRJ-IDOR")).sort();
      assert.deepEqual(await codes(u.mgr), ["PRJ-IDOR-A", "PRJ-IDOR-B"]);
      assert.deepEqual(await codes(u.pe), ["PRJ-IDOR-A"]);
      assert.deepEqual(await codes(u.pe2), ["PRJ-IDOR-B"]);
      const foreign = await data(getCostSheet(id.prjB, u.pe));
      assert.equal(foreign.ok, false);
      if (!foreign.ok) assert.equal(foreign.status, 403);
      assert.equal((await data(getCostSheet(id.prjA, u.pe))).ok, true);
      // STAFF and DH have no costing access at all: refused at the route and in the handler.
      for (const user of [u.staff, u.dh, u.op, u.vendor]) {
        assert.equal(rbac.authorizeRoute("GET", ["project-costing", String(id.prjA)], user)?.status, 403, user.role);
        const direct = await data(getCostSheet(id.prjA, user));
        assert.equal(direct.ok, false, user.role);
        if (!direct.ok) assert.equal(direct.status, 403, user.role);
      }
    });

    it("action centre: shortages of foreign work orders never surface; vendors and operators get no internal section", async () => {
      const { actionCenter } = await import("../src/server/api/actionCenter");
      const shortageHrefs = async (user: SessionUser) => {
        const centre = await actionCenter(user, db.prisma, { sections: ["MR_SHORTAGES"], lists: false });
        const section = centre.sections.find((s) => s.key === "MR_SHORTAGES");
        return section ? section.items.map((i) => i.href).filter((h) => /\/material-requirements\/\d+$/.test(h)).sort() : null;
      };
      const href = (mrId: number) => `/material-requirements/${mrId}`;
      assert.deepEqual(await shortageHrefs(u.mgr), [href(id.mrA), href(id.mrB), href(id.mrC)].sort());
      assert.deepEqual(await shortageHrefs(u.pe), [href(id.mrA), href(id.mrC)].sort());
      assert.deepEqual(await shortageHrefs(u.pe2), [href(id.mrB), href(id.mrC)].sort());
      assert.equal(await shortageHrefs(u.op), null, "operators cannot read material requirements: no section");
      const vendorCentre = await actionCenter(u.vendor, db.prisma, {});
      assert.deepEqual(vendorCentre.sections, [], "a vendor login sees no internal section");
      assert.equal(vendorCentre.receivables, null);
      assert.equal(vendorCentre.payables, null);
      const opCentre = await actionCenter(u.op, db.prisma, {});
      for (const s of opCentre.sections) {
        for (const i of s.items) assert.ok(perms.moduleForPath(i.href.split("?")[0]) === null || perms.can(O, perms.moduleForPath(i.href.split("?")[0]) ?? "", "read"), `operator link ${i.href}`);
      }
    });
  });

  /* ───────── 5 · pages and nav ───────── */

  it("maps every round-3 page to the module its server guard checks (PAGE_MODULES = requirePageAccess)", () => {
    const appRoot = path.resolve(__dirname, "..", "src", "app", "(dashboard)");
    for (const [route, file, mod, write] of PAGES) {
      assert.equal(perms.moduleForPath(route), mod, `PAGE_MODULES ${route}`);
      const full = path.join(appRoot, file);
      assert.ok(fs.existsSync(full), `page file ${file}`);
      const src = fs.readFileSync(full, "utf8");
      const guard = /requirePageAccess\(\s*"([^"]+)"(?:\s*,\s*"(read|write)")?\s*\)/.exec(src);
      assert.ok(guard, `${file} calls requirePageAccess("<module>")`);
      assert.equal(guard[1], mod, `${file} guards ${guard[1]}, the page map says ${mod}`);
      assert.equal(guard[2] === "write", write, `${file} ${write ? "needs" : "must not need"} write access`);
      if (perms.requiresWriteForPath(route)) assert.equal(write, true, `${route} is a create form`);
      assert.match(src, /export const dynamic = "force-dynamic"/, `${file} renders per request`);
    }
    // First-match order: nested round-3 prefixes resolve before their parents.
    assert.equal(perms.moduleForPath("/settings/audit"), "audit-log");
    assert.equal(perms.moduleForPath("/settings/auditing"), "settings");
    assert.equal(perms.moduleForPath("/scheduling/planner"), "production-planning");
    assert.equal(perms.moduleForPath("/scheduling"), "scheduling");
    assert.equal(perms.moduleForPath("/stock"), "stock");
    assert.equal(perms.moduleForPath("/stock-transfers-x"), null);
  });

  it("discovers no round-3 page whose guard disagrees with the page map", () => {
    const appRoot = path.resolve(__dirname, "..", "src", "app", "(dashboard)");
    const prefixes = PAGES.map(([, file]) => file.split("/")[0]).filter((x, i, all) => all.indexOf(x) === i);
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? walk(full) : e.name === "page.tsx" ? [full] : [];
    });
    const bad: string[] = [];
    for (const top of prefixes) {
      const dir = path.join(appRoot, top);
      if (!fs.existsSync(dir)) continue;
      for (const file of walk(dir)) {
        const rel = path.relative(appRoot, file).split(path.sep).join("/");
        const route = "/" + rel.replace(/\/?page\.tsx$/, "").replace(/\[[^\]]+\]/g, "12");
        const guard = /requirePageAccess\(\s*"([^"]+)"/.exec(fs.readFileSync(file, "utf8"));
        const mapped = perms.moduleForPath(route);
        if (!guard || guard[1] !== mapped) bad.push(`${rel}: guard ${guard?.[1] ?? "none"}, page map ${mapped}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it("lists every round-3 page in the nav with its module, keywords and create form", async () => {
    const nav = await import("../src/lib/nav");
    const missing = NAV_R3.filter((n) => !nav.ALL_NAV_LINKS.some((l) => l.href === n.href)).map((n) => n.href);
    assert.deepEqual(missing, [], `round-3 nav entries not in src/lib/nav.ts yet: ${missing.join(", ")}`);
    for (const want of NAV_R3) {
      const link = nav.ALL_NAV_LINKS.find((l) => l.href === want.href)!;
      assert.equal(link.area, want.area, `${want.href} area`);
      assert.equal(perms.moduleForPath(want.href), link.area, `${want.href}: area equals the page map`);
      assert.ok((link.keywords ?? []).length > 0, `${want.href} keywords`);
      const group = nav.NAV_GROUPS.find((g) => g.items.some((l) => l.href === want.href));
      assert.equal(group?.id, want.group, `${want.href} sits in ${group?.id}, plan section 5 says ${want.group}`);
      if (want.newHref) {
        assert.equal(link.newHref, want.newHref, `${want.href} create form`);
        for (const role of ALL) {
          assert.equal(nav.canOpenCreateForm(role, want.newHref), perms.can(role, want.area, "write"), `${role} create ${want.newHref}`);
        }
      }
      for (const role of ALL) {
        const shown = nav.visibleNavLinks(role).some((l) => l.href === want.href);
        // a page that redirects vendors to the vendor portal (the action centre) is no link for them
        const redirected: boolean = role === V && nav.VENDOR_REDIRECTED_HREFS.includes(want.href);
        assert.equal(shown, perms.can(role, want.area, "read") && !redirected, `${role} sees ${want.href}`);
      }
    }
    // Operators get only the action centre among the round-3 pages; vendors no round-3 page at all, and
    // neither /home nor /action-center (both send a vendor login on to /vendor-portal).
    const r3 = new Set(NAV_R3.map((n) => n.href));
    assert.deepEqual(nav.visibleNavLinks(O).filter((l) => r3.has(l.href)).map((l) => l.href), ["/action-center"]);
    const vendor = nav.visibleNavLinks(V).map((l) => l.href);
    assert.deepEqual(vendor.filter((href) => r3.has(href)), [], "vendor sees a round-3 page");
    for (const href of ["/home", "/action-center"]) assert.equal(vendor.includes(href), false, `vendor sees ${href}`);
    assert.ok(vendor.includes("/vendor-portal"), "the vendor keeps the vendor portal");
  });

  /* ───────── 6 · e2e/flow-round3.mjs against the routes and pages ───────── */

  it("e2e flow: every API call is a declared route that its login gets through", () => {
    const calls = flowCalls();
    assert.ok(calls.length >= 80, `read ${calls.length} API calls from e2e/flow-round3.mjs`);
    const problems: string[] = [];
    for (const c of calls) {
      const where = `line ${c.line}: ${c.method} /api/${c.path}`;
      if (rbac.resolveRoutePermission(c.method, segs(c.path)).kind === "unknown") {
        problems.push(`${where} is no route (404)`);
        continue;
      }
      // A call that does not expect a refusal must pass the route rule for the login that makes it.
      if (!c.want.includes(403) && rbac.authorizeRoute(c.method, segs(c.path), sessionOf(c.role))) problems.push(`${where} is refused to ${c.role}`);
    }
    assert.deepEqual(problems, []);
    // The refusals the flow expects (staff on the controls, the engineer on the PO, staff on the project) are read too.
    const refusals = calls.filter((c) => c.want.includes(403)).map((c) => `${c.role} ${c.method} /${c.path}`);
    assert.ok(refusals.includes("PROJECT_ENGINEER POST /purchase-orders/7/approve"), refusals.join(", "));
    assert.ok(refusals.includes("STAFF POST /pm-projects/7/approve"), refusals.join(", "));
    assert.ok(refusals.includes("STAFF PUT /controls"), refusals.join(", "));
  });

  it("e2e flow: renders every round-3 page, each an existing page the admin may open", () => {
    const src = flowSource();
    const start = src.indexOf("const paths = [");
    assert.ok(start > 0, "the pages step lists its paths");
    const block = src.slice(start, src.indexOf("];", start));
    const routes = [...block.matchAll(/["`](\/[^"`]*)["`]/g), ...src.matchAll(/\brender\(\s*\w+\s*,\s*["`](\/[^"`]*)["`]/g)]
      .map((m) => m[1].replace(/\$\{[^}]*\}/g, "7"));
    assert.ok(routes.length >= 40, `read ${routes.length} page paths`);
    const files = new Set<string>();
    for (const route of routes) {
      const file = pageFileFor(route);
      assert.ok(file, `${route}: no page under src/app/(dashboard)`);
      files.add(file);
      const mod = perms.moduleForPath(route);
      assert.ok(mod && perms.can(A, mod, "read"), `${route}: page map ${mod}`);
    }
    const missing = PAGES.filter(([, file]) => !files.has(file)).map(([route]) => route);
    assert.deepEqual(missing, [], "round-3 pages the flow does not render");
  });
});
