/**
 * Role → module access matrix, distilled from the audited sources:
 *  - UTech seed.js RolePermission grants (Admin / Plant Head / Project
 *    Engineer / Department Head / Supervisor / Operator / Manager)
 *  - ERPNext module profiles & permission levels
 *  - Lastrivon's own role set (ADMIN / MANAGER / STAFF / PE / DH / OPERATOR)
 *
 * UTech role mapping into Lastrivon roles:
 *   SUPERADMIN+Admin → ADMIN · Plant Head → MANAGER(read-most) ·
 *   Project Engineer → PROJECT_ENGINEER · Department Head → DEPARTMENT_HEAD ·
 *   Operator → OPERATOR · (Supervisor/Team Leader fold into DEPARTMENT_HEAD)
 *
 * "kisko kitna dikhta hai" — this single table drives the sidebar, the API
 * read/write gates and the permission-matrix screen.
 */
export type RoleName =
  | "ADMIN" | "MANAGER" | "STAFF"
  | "PROJECT_ENGINEER" | "DEPARTMENT_HEAD" | "OPERATOR";

export type Access = "read" | "write" | "none";
export const ROLES: RoleName[] = ["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR"];

/** module key → per-role access. Aligned with the API list keys. */
export const MODULES: Record<string, Record<RoleName, Access>> = {
  // workspaces (own-scoped, safe for everyone)
  dashboard:    { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  "my-work":    { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  "my-projects":{ ADMIN: "read", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  department:   { ADMIN: "read", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  approvals:   { ADMIN: "write", MANAGER: "write", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // selling
  parties:      { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  quotations:   { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "sales-orders": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  invoices:     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  dispatch:     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "sales-returns": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // purchasing
  "purchase-orders": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  grn:          { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "purchase-returns": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "vendor-bills": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "credit-notes": { ADMIN: "write", MANAGER: "write", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // inventory
  items:        { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  warehouses:   { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  stock:        { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "stock-entries": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "issue-slips": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  "customer-material": { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  "back-orders": { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // accounting
  accounts:     { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  journals:     { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  payments:     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  expenses:     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  "reports":    { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },

  // manufacturing
  boms:         { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  jobcards:     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "read" },
  production:   { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "read" },
  quality:      { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "write" },
  jobwork:      { ADMIN: "write", MANAGER: "write", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  scheduling:   { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  machines:     { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  processes:    { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  projects:     { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  analytics:    { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },

  // HR & CRM
  employees:    { ADMIN: "write", MANAGER: "write", STAFF: "read", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  departments:  { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  leaves:       { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  leads:        { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  jobcardFlow:  { ADMIN: "write", MANAGER: "write", STAFF: "write", PROJECT_ENGINEER: "write", DEPARTMENT_HEAD: "write", OPERATOR: "write" }, // attachments/assignments/progress

  // admin
  users:        { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "none" },
  settings:     { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  numbering:    { ADMIN: "write", MANAGER: "read", STAFF: "none", PROJECT_ENGINEER: "none", DEPARTMENT_HEAD: "none", OPERATOR: "none" },
  notifications: { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
  tools:        { ADMIN: "read", MANAGER: "read", STAFF: "read", PROJECT_ENGINEER: "read", DEPARTMENT_HEAD: "read", OPERATOR: "read" },
};

/** Sidebar nav key for a module (where a page exists per role). */
export function can(role: RoleName, module: string, action: "read" | "write" = "read"): boolean {
  const row = MODULES[module];
  if (!row) return true; // unmapped modules default open (defensive)
  const access = row[role];
  return access === "write" || (action === "read" && access === "read");
}

export function accessOf(role: RoleName, module: string): Access {
  return MODULES[module]?.[role] ?? "none";
}

/** The full matrix for the admin permission screen. */
export function matrixFor(moduleKeys?: string[]) {
  const keys = moduleKeys ?? Object.keys(MODULES);
  return keys.map((k) => ({ module: k, access: Object.fromEntries(ROLES.map((r) => [r, MODULES[k]?.[r] ?? "none"])) }));
}
