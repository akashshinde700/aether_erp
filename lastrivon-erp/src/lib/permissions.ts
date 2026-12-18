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
  approvals:     { ADMIN: "write", MANAGER: "write", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  // HSN queue: Staff may view and propose codes; approve/close require DB-checked HSN approver access.
  "hsn-approvals": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // selling
  parties:         { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  quotations:      { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "sales-orders":  { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  invoices:        { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  dispatch:        { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "sales-returns": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // purchasing
  "purchase-orders":  { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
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

  // HR & CRM
  employees:   { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  departments: { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  leaves:      { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  leads:       { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  jobcardFlow: { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "write" },

  // admin
  users:         { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  settings:      { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  numbering:     { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  notifications: { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read", VENDOR: "read" },
  tools:         { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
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
  [/^\/employees(\/|$)/, "employees"],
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
  [/^\/settings(\/|$)/, "settings"],
  [/^\/my-work(\/|$)/, "my-work"],
  [/^\/parties(\/|$)/, "parties"],
  [/^\/reports(\/|$)/, "reports"],
  [/^\/quality(\/|$)/, "quality"],
  [/^\/jobwork(\/|$)/, "jobwork"],
  [/^\/leaves(\/|$)/, "leaves"],
  [/^\/items(\/|$)/, "items"],
  [/^\/stock(\/|$)/, "stock"],
  [/^\/leads(\/|$)/, "leads"],
  [/^\/users(\/|$)/, "users"],
  [/^\/tools(\/|$)/, "tools"],
  [/^\/home(\/|$)/, "dashboard"],
  [/^\/boms(\/|$)/, "boms"],
  [/^\/grn(\/|$)/, "grn"],
];

/** Map an app pathname to its module key (or null if unmapped). */
export function moduleForPath(pathname: string): string | null {
  return PAGE_MODULES.find(([re]) => re.test(pathname))?.[1] ?? null;
}

/** True when a page pathname represents a create form requiring write access. */
export function requiresWriteForPath(pathname: string): boolean {
  return /\/new(\/|$)/.test(pathname);
}
