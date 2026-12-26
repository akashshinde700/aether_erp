/**
 * Role -> module access matrix (single source of truth for the sidebar,
 * proxy page guards, API route authorization, and Settings screen).
 */
export type RoleName =
  | "ADMIN"
  | "MANAGER"
  | "STAFF"
  | "PROJECT_ENGINEER"
  | "DEPARTMENT_HEAD"
  | "OPERATOR"
  | "VENDOR";

export type Role = RoleName;

export type Access = "read" | "write" | "none";

export const ROLES: RoleName[] = [
  "ADMIN",
  "MANAGER",
  "STAFF",
  "PROJECT_ENGINEER",
  "DEPARTMENT_HEAD",
  "OPERATOR",
  "VENDOR",
];

const ROLE_SET = new Set<string>(ROLES);

export function isRoleName(value: unknown): value is RoleName {
  return typeof value === "string" && ROLE_SET.has(value);
}

/** Module key -> per-role access. Aligned with API list keys and page routes. */
// VENDOR is deny-by-default on internal modules; only explicitly granted portal
// modules below are visible. Partial rows keep internal role matrices readable.
export const MODULES: Record<string, Partial<Record<RoleName, Access>>> = {
  // workspaces (own-scoped, safe for everyone)
  dashboard:     { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read", VENDOR: "read" },
  "vendor-portal": { VENDOR: "read" },
  "vendor-work-orders": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write" },
  "vendor-rejections": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", VENDOR: "read" },
  "my-work":     { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  "my-projects": { ADMIN: "read", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  department:    { ADMIN: "read", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // Approvals inbox (round 3 · C6): it lists only what the reader can decide (grants, limits, row scope),
  // so the roles that may hold approval grants read it; the decisions stay with each document's endpoint.
  approvals:     { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // HSN queue: Staff may view and propose codes; approve/close require DB-checked HSN approver access.
  "hsn-approvals": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // selling
  parties:         { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  quotations:      { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "sales-orders":  { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  invoices:        { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  dispatch:        { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "sales-returns": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  // GST Rule 55 delivery challans (returnable / non-returnable movements without an invoice)
  "delivery-challans": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },

  // purchasing
  "purchase-orders":  { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  // Indents: any department can raise one; Admin/Manager approve (route rule), purchase converts to a PO.
  requisitions:       { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "none" },
  grn:                { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "purchase-returns": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "vendor-bills":     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "credit-notes":     { ADMIN: "write", MANAGER: "write", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // inventory
  items:               { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  warehouses:          { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  stock:               { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "stock-entries":     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "issue-slips":       { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  "customer-material": { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  "back-orders":       { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // accounting
  accounts: { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  journals: { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  payments: { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  expenses: { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  reports:  { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // manufacturing
  boms:       { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  jobcards:   { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "read" },
  production: { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "read" },
  quality:    { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "write" },
  jobwork:    { ADMIN: "write", MANAGER: "write", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "jobwork-transactions": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  scheduling: { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  machines:   { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  processes:  { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  projects:   { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  analytics:  { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  "analytics-sales": { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "analytics-inventory": { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "analytics-production": { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },

  // CRM & Admin
  departments: { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // CRM: dashboard, leads, deals, contacts, tasks, activity log
  crm:         { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  jobcardFlow: { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "write" },

  // admin
  users:         { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  settings:      { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  numbering:     { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  notifications: { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read", VENDOR: "read" },
  tools:         { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },

  // ── round 2: planning, quality, finance, service, projects ──
  // planning: MRP runs, forecasts and planned purchase / make lines
  mrp:                 { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // purchase: RFQs, supplier quotes, quote comparison, vendor price list (ItemVendor)
  rfqs:                { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  // inventory: lots, serial numbers, lot movements and traceability
  lots:                { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  // quality: inspection templates and parameters (master). Checks, measurements and NCRs use "quality".
  "quality-templates": { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  // manufacturing: work centres, item routings and capacity planning
  routing:             { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // shop floor: shifts, holidays and OEE reports (masters and analysis)
  oee:                 { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // shop floor capture: machine downtime and machine (production) logs
  downtime:            { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "write" },
  // selling: proforma invoices and e-way bills
  "proforma-invoices": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "eway-bills":        { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  // accounting: party advances (same roles as payments) and TDS (same roles as journals: sections,
  // deductions, challans, receivable and returns post journals, so Staff can only view them)
  advances:            { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  tds:                 { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  // service: AMC / warranty contracts, service calls, visits and spare parts. Engineers (Project
  // Engineer, Department Head) read; the route lets them update calls assigned to them (row check).
  "service-calls":     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  // projects: project management (phases, tasks, members). Not the jobcard-based "projects" register.
  pm:                  { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // project timesheets: everyone logs their own hours; approval is checked in the route.
  timesheets:          { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "write" },

  // ── round 3: flow controls, reservations, transfers, planning, costing, audit ──
  // Approval rights are UserGrant rows checked DB-fresh in the handlers (src/lib/grants.ts), not modules.
  // stores: material requirements (BOM / work-order demand per item) and shortage indents
  "material-requirements": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // stores: stock reservations and available-to-promise
  "stock-reservations":    { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // stores: inter-warehouse stock transfer documents (ST-)
  "stock-transfers":       { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  // manufacturing: finite-capacity production planner
  "production-planning":   { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  // projects: project cost sheets (budget vs actual, margin)
  "project-costing":       { ADMIN: "read", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  // admin: audit-log viewer (per-record history is checked per entity module in the route)
  "audit-log":             { ADMIN: "read", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
};

/**
 * Check whether `role` may perform `action` on `module`.
 * Fails closed: unknown roles or unmapped module keys are denied.
 */
export function can(role: RoleName | string | null | undefined, module: string, action: "read" | "write" = "read"): boolean {
  if (!isRoleName(role)) return false;
  const row = MODULES[module];
  if (!row) return false;
  const access = row[role];
  return access === "write" || (action === "read" && access === "read");
}

/**
 * Creating a jobcard. Department Heads have jobcards:write to run their department's operations,
 * but a new jobcard is a project-level record they cannot see once created (row scoping is by
 * department operations), so create is withheld from them in the UI and the API.
 */
export function canCreateJobcard(role: RoleName | string | null | undefined): boolean {
  return role !== "DEPARTMENT_HEAD" && can(role, "jobcards", "write");
}

export function accessOf(role: RoleName | string | null | undefined, module: string): Access {
  if (!isRoleName(role)) return "none";
  return MODULES[module]?.[role] ?? "none";
}

/** The full matrix for the admin permission screen. */
export function matrixFor(moduleKeys?: string[]) {
  const keys = moduleKeys ?? Object.keys(MODULES);
  return keys.map((k) => ({
    module: k,
    access: Object.fromEntries(ROLES.map((r) => [r, MODULES[k]?.[r] ?? "none"])),
  }));
}

/** Path prefix -> permission-matrix module key (longest prefixes first). */
export const PAGE_MODULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/settings\/numbering(\/|$)/, "numbering"],
  // round 3: nested pages whose module differs from their parent's
  [/^\/settings\/audit(\/|$)/, "audit-log"],
  // round 6: bank and cash ledgers are accounts, not company settings
  [/^\/settings\/bank-accounts(\/|$)/, "accounts"],
  [/^\/scheduling\/planner(\/|$)/, "production-planning"],
  [/^\/delivery-challans(\/|$)/, "delivery-challans"],
  [/^\/requisitions(\/|$)/, "requisitions"],
  [/^\/manufacturing(\/|$)/, "analytics-production"],
  [/^\/accounting(\/|$)/, "reports"],
  [/^\/inventory(\/|$)/, "stock"],
  [/^\/purchase(\/|$)/, "purchase-orders"],
  [/^\/sales(\/|$)/, "invoices"],
  [/^\/purchase-suggestions(\/|$)/, "purchase-orders"],
  [/^\/purchase-returns(\/|$)/, "purchase-returns"],
  [/^\/purchase-orders(\/|$)/, "purchase-orders"],
  [/^\/customer-material(\/|$)/, "customer-material"],
  [/^\/hsn-approvals(\/|$)/, "hsn-approvals"],
  [/^\/sales-returns(\/|$)/, "sales-returns"],
  [/^\/stock-entries(\/|$)/, "stock-entries"],
  [/^\/notifications(\/|$)/, "notifications"],
  [/^\/sales-orders(\/|$)/, "sales-orders"],
  [/^\/vendor-bills(\/|$)/, "vendor-bills"],
  [/^\/credit-notes(\/|$)/, "credit-notes"],
  [/^\/vendor-portal(\/|$)/, "vendor-portal"],
  [/^\/vendor-work-orders(\/|$)/, "vendor-work-orders"],
  [/^\/vendor-rejections(\/|$)/, "vendor-rejections"],
  [/^\/my-projects(\/|$)/, "my-projects"],
  [/^\/departments(\/|$)/, "departments"],
  [/^\/back-orders(\/|$)/, "back-orders"],
  [/^\/issue-slips(\/|$)/, "issue-slips"],
  [/^\/gst-returns(\/|$)/, "reports"],
  [/^\/warehouses(\/|$)/, "warehouses"],
  [/^\/production(\/|$)/, "production"],
  [/^\/scheduling(\/|$)/, "scheduling"],
  [/^\/quotations(\/|$)/, "quotations"],
  [/^\/department(\/|$)/, "department"],
  [/^\/approvals(\/|$)/, "approvals"],
  [/^\/processes(\/|$)/, "processes"],
  [/^\/analytics\/sales(\/|$)/, "analytics-sales"],
  [/^\/analytics\/inventory(\/|$)/, "analytics-inventory"],
  [/^\/analytics\/production(\/|$)/, "analytics-production"],
  [/^\/analytics(\/|$)/, "analytics"],
  [/^\/invoices(\/|$)/, "invoices"],
  [/^\/dispatch(\/|$)/, "dispatch"],
  [/^\/accounts(\/|$)/, "accounts"],
  [/^\/journals(\/|$)/, "journals"],
  [/^\/payments(\/|$)/, "payments"],
  [/^\/expenses(\/|$)/, "expenses"],
  [/^\/jobcards(\/|$)/, "jobcards"],
  [/^\/jobwork-transactions(\/|$)/, "jobwork-transactions"],
  [/^\/machines(\/|$)/, "machines"],
  [/^\/projects(\/|$)/, "projects"],
  // round 6: the item masters live under Settings but follow the item master's access
  [/^\/settings\/uoms(\/|$)/, "items"],
  [/^\/settings\/item-categories(\/|$)/, "items"],
  [/^\/settings(\/|$)/, "settings"],
  [/^\/my-work(\/|$)/, "my-work"],
  [/^\/parties(\/|$)/, "parties"],
  [/^\/reports(\/|$)/, "reports"],
  [/^\/quality(\/|$)/, "quality"],
  [/^\/jobwork(\/|$)/, "jobwork"],
  [/^\/items(\/|$)/, "items"],
  [/^\/stock(\/|$)/, "stock"],
  [/^\/leads(\/|$)/, "crm"],
  [/^\/crm(\/|$)/, "crm"],
  [/^\/users(\/|$)/, "users"],
  [/^\/tools(\/|$)/, "tools"],
  [/^\/home(\/|$)/, "dashboard"],
  [/^\/boms(\/|$)/, "boms"],
  [/^\/grn(\/|$)/, "grn"],
  // round 2 (no prefix below overlaps an earlier one; nested routes come before their parent)
  [/^\/proforma-invoices(\/|$)/, "proforma-invoices"],
  [/^\/eway-bills(\/|$)/, "eway-bills"],
  // (API routes such as /api/supplier-quotes, /api/machine-logs or /api/service-contracts are gated by
  // their ext permission(), not by this page map: only real page paths belong here.)
  [/^\/rfqs(\/|$)/, "rfqs"],
  [/^\/vendor-prices(\/|$)/, "rfqs"],
  [/^\/lots(\/|$)/, "lots"],
  [/^\/mrp(\/|$)/, "mrp"],
  [/^\/work-centers(\/|$)/, "routing"],
  [/^\/routings(\/|$)/, "routing"],
  [/^\/capacity(\/|$)/, "routing"],
  [/^\/shifts(\/|$)/, "oee"],
  [/^\/oee(\/|$)/, "oee"],
  [/^\/downtime(\/|$)/, "downtime"],
  // NCR pages live under /quality-templates but check "quality" (checks, measurements and NCRs)
  [/^\/quality-templates\/ncr(\/|$)/, "quality"],
  [/^\/quality-templates(\/|$)/, "quality-templates"],
  [/^\/advances(\/|$)/, "advances"],
  [/^\/tds(\/|$)/, "tds"],
  [/^\/service-calls(\/|$)/, "service-calls"],
  [/^\/pm\/timesheets(\/|$)/, "timesheets"],
  [/^\/pm(\/|$)/, "pm"],
  // round 3 (no overlap with an earlier rule: the /stock rule needs "/" or the end after "stock",
  // so it does not match /stock-transfers or /stock-reservations)
  [/^\/material-requirements(\/|$)/, "material-requirements"],
  [/^\/stock-reservations(\/|$)/, "stock-reservations"],
  [/^\/stock-transfers(\/|$)/, "stock-transfers"],
  [/^\/project-costing(\/|$)/, "project-costing"],
  [/^\/action-center(\/|$)/, "dashboard"],
];

/** Map an app pathname to its module key (or null if unmapped). */
export function moduleForPath(pathname: string): string | null {
  return PAGE_MODULES.find(([re]) => re.test(pathname))?.[1] ?? null;
}

/** True when a page pathname represents a create form requiring write access. */
export function requiresWriteForPath(pathname: string): boolean {
  return /\/new(\/|$)/.test(pathname);
}
