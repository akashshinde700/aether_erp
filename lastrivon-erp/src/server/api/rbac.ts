import type { SessionUser } from "@/lib/auth";
import { can, type RoleName } from "@/lib/permissions";
import { bad } from "@/lib/api";
import { API_EXTENSIONS } from "@/server/api/ext";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export type RoutePermission =
  | { kind: "module"; module: string; action: "read" | "write" }
  | { kind: "authenticated" } // e.g. own notifications, filtered global search, attachment/assignment handlers with per-refType RBAC
  | { kind: "roles"; roles: RoleName[]; label: string }
  | { kind: "unknown" };

/** Map API resource slug -> permission-matrix module key. */
export const RESOURCE_MODULE: Record<string, string> = {
  parties: "parties",
  items: "items",
  warehouses: "warehouses",
  accounts: "accounts",
  leads: "crm",
  deals: "crm",
  contacts: "crm",
  "crm-tasks": "crm",
  "crm-activities": "crm",
  "delivery-challans": "delivery-challans",
  requisitions: "requisitions",
  users: "users",
  departments: "departments",
  company: "settings",
  numbering: "numbering",
  quotations: "quotations",
  "sales-orders": "sales-orders",
  invoices: "invoices",
  dispatch: "dispatch",
  "sales-returns": "sales-returns",
  "purchase-orders": "purchase-orders",
  grn: "grn",
  "purchase-returns": "purchase-returns",
  journals: "journals",
  payments: "payments",
  "stock-entries": "stock-entries",
  boms: "boms",
  jobcards: "jobcards",
  "operation-tasks": "jobcardFlow",
  production: "production",
  quality: "quality",
  jobwork: "jobwork",
  "jobwork-transactions": "jobwork-transactions",
  "vendor-work-orders": "vendor-work-orders",
  "vendor-rejections": "vendor-rejections",
  "vendor-portal": "vendor-portal",
  expenses: "expenses",
  machines: "machines",
  processes: "processes",
  "customer-material": "customer-material",
  "vendor-bills": "vendor-bills",
  "back-orders": "back-orders",
  "issue-slips": "issue-slips",
  "credit-notes": "credit-notes",
  "hsn-approvals": "hsn-approvals",
  "rate-history": "items",
  reports: "reports",
};

/**
 * Central route-to-permission resolver (deny-by-default for unmatched actions).
 * Handlers may still enforce stricter row-level or DB-fresh checks (e.g.
 * jobcard scoping, active HSN approver grant, assignment ownership).
 */
export function resolveRoutePermission(method: HttpMethod, segments: string[]): RoutePermission {
  const [a, b, c, d, e] = segments;
  if (!a) return { kind: "unknown" };

  // Self-contained API modules declare the permission for the routes they serve.
  for (const ext of API_EXTENSIONS) {
    const declared = ext.permission?.(method, segments);
    if (declared) return declared;
  }

  if (method === "GET") {
    if (a === "reports" && b) {
      if (b === "purchase-suggestions") return { kind: "module", module: "purchase-orders", action: "read" };
      if (["general-ledger", "gstr-1", "gstr-3b", "receivables-aging", "tally-masters", "tally-vouchers"].includes(b)) {
        return { kind: "module", module: "reports", action: "read" };
      }
      return { kind: "unknown" };
    }
    if (a === "invoices" && b && c === "e-invoice" && !d) {
      return { kind: "module", module: "invoices", action: "read" };
    }
    if (a === "search" && !b) return { kind: "authenticated" };
    if (a === "notifications" && (!b || (b === "unread-count" && !c))) {
      return { kind: "module", module: "notifications", action: "read" };
    }
    if (a === "attachments" && b && c && !d) {
      // Per-refType RBAC (JOBCARD / JOBWORK / VENDOR_BILL / INVOICE) is enforced in attachments.ts
      return { kind: "authenticated" };
    }
    if (a === "assignments" && !b) {
      return { kind: "module", module: "jobcardFlow", action: "read" };
    }
    if (a === "boms" && b && c === "explosion" && !d) {
      return { kind: "module", module: "boms", action: "read" };
    }
    // Bare list routes. /reports has no list of its own: only /reports/<name> above is served.
    if (!b && a !== "reports" && RESOURCE_MODULE[a]) {
      return { kind: "module", module: RESOURCE_MODULE[a], action: "read" };
    }
    if (a === "jobwork-transactions" && b && !c) {
      return { kind: "module", module: "jobwork-transactions", action: "read" };
    }
    return { kind: "unknown" };
  }

  if (method === "POST") {
    if (a === "attachments" && b && b !== "file" && c && !d) {
      return { kind: "authenticated" };
    }
    if (a === "notifications" && ((b === "read-all" && !c) || (b && c === "read" && !d))) {
      return { kind: "module", module: "notifications", action: "read" };
    }
    if (a === "reports" && b === "tally-sync" && !c) {
      return { kind: "roles", roles: ["ADMIN", "MANAGER"], label: "send data directly to Tally" };
    }
    if (a === "vendor-portal" && b === "deliveries" && !c) {
      return { kind: "roles", roles: ["VENDOR"], label: "submit vendor delivery challans" };
    }
    // 5-segment operation status update: POST /jobcards/:id/operations/:opId/status
    if (segments.length === 5 && a === "jobcards" && b && c === "operations" && d && (e === "status" || e === "assignees")) {
      return { kind: "module", module: "jobcardFlow", action: "write" };
    }
    if (a === "assignments" && b === "delegate" && !c) {
      return { kind: "roles", roles: ["DEPARTMENT_HEAD"], label: "delegate multi-operator department tasks" };
    }
    // 4-segment legacy operation status update: POST /operations/:jcId/status/:opId
    if (a === "operations" && b && c === "status" && d && !e) {
      return { kind: "module", module: "jobcardFlow", action: "write" };
    }
    if (!b) {
      if (a === "assignments") {
        return {
          kind: "roles",
          roles: ["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"],
          label: "delegate drawing work",
        };
      }
      if (a === "users" || a === "departments") {
        return { kind: "roles", roles: ["ADMIN"], label: `create ${a}` };
      }
      if (a === "credit-notes") {
        return { kind: "module", module: "credit-notes", action: "write" };
      }
      if (RESOURCE_MODULE[a] && a !== "company" && a !== "numbering" && a !== "rate-history" && a !== "reports" && a !== "accounts" && a !== "hsn-approvals") {
        return { kind: "module", module: RESOURCE_MODULE[a], action: "write" };
      }
      return { kind: "unknown" };
    }

    // 3-segment action: POST /:resource/:id/:action
    if (b && c && !d) {
      switch (`${a}/${c}`) {
        case "quotations/convert":
          return { kind: "module", module: "sales-orders", action: "write" };
        case "sales-orders/confirm":
        case "sales-orders/process":
          return { kind: "module", module: "sales-orders", action: "write" };
        case "invoices/issue":
        case "invoices/cancel":
        case "invoices/irn":
        case "invoices/irn-cancel":
          return { kind: "module", module: "invoices", action: "write" };
        case "invoices/payments":
          return { kind: "module", module: "payments", action: "write" };
        case "dispatch/dispatch":
        case "dispatch/deliver":
        case "dispatch/cancel":
        case "dispatch/transport":
          return { kind: "module", module: "dispatch", action: "write" };
        case "sales-returns/process":
          return { kind: "module", module: "sales-returns", action: "write" };
        case "purchase-orders/submit":
          return { kind: "module", module: "purchase-orders", action: "write" };
        case "purchase-orders/approve":
        case "purchase-orders/reject":
          return { kind: "roles", roles: ["ADMIN", "MANAGER"], label: "approve or reject purchase orders" };
        case "grn/accept":
        case "grn/reject":
          return { kind: "module", module: "grn", action: "write" };
        case "purchase-returns/process":
          return { kind: "module", module: "purchase-returns", action: "write" };
        case "journals/post":
          return { kind: "module", module: "journals", action: "write" };
        case "stock-entries/post":
          return { kind: "module", module: "stock-entries", action: "write" };
        case "production/complete":
        case "production/rework":
          return { kind: "module", module: "production", action: "write" };
        case "vendor-work-orders/issue":
          return { kind: "module", module: "vendor-work-orders", action: "write" };
        case "vendor-work-orders/submit":
          return { kind: "roles", roles: ["VENDOR"], label: "submit vendor work" };
        case "vendor-rejections/dispose":
          return { kind: "module", module: "vendor-rejections", action: "write" };
        case "quality/result":
          return { kind: "module", module: "quality", action: "write" };
        case "jobwork/receive":
          return { kind: "module", module: "jobwork", action: "write" };
        case "hsn-approvals/submit":
        case "hsn-approvals/urgency":
          return { kind: "module", module: "hsn-approvals", action: "write" };
        case "hsn-approvals/approve":
        case "hsn-approvals/close":
          // Strict DB-fresh hsnApproverGate runs inside handler (allows granted STAFF as well as ADMIN)
          return { kind: "authenticated" };
        case "issue-slips/consume":
          return { kind: "module", module: "issue-slips", action: "write" };
        case "leads/status":
        case "leads/convert":
        case "deals/stage":
        case "crm-tasks/status":
          return { kind: "module", module: "crm", action: "write" };
        case "delivery-challans/issue":
        case "delivery-challans/return":
        case "delivery-challans/close":
        case "delivery-challans/cancel":
          return { kind: "module", module: "delivery-challans", action: "write" };
        case "delivery-challans/invoice":
          return { kind: "module", module: "invoices", action: "write" };
        case "requisitions/submit":
        case "requisitions/cancel":
          return { kind: "module", module: "requisitions", action: "write" };
        case "requisitions/approve":
        case "requisitions/reject":
          return { kind: "roles", roles: ["ADMIN", "MANAGER"], label: "approve or reject purchase requisitions" };
        case "requisitions/convert":
          return { kind: "module", module: "purchase-orders", action: "write" };
        case "assignments/start":
        case "assignments/complete":
        case "assignments/reopen":
        case "assignments/approve":
        case "assignments/rework":
        case "assignments/cancel":
        case "operation-tasks/start":
        case "operation-tasks/submit":
        case "operation-tasks/approve":
        case "operation-tasks/rework":
          return { kind: "module", module: "jobcardFlow", action: "write" };
        case "jobcards/assign":
          return { kind: "roles", roles: ["ADMIN", "MANAGER", "PROJECT_ENGINEER"], label: "assign jobcards" };
        case "jobcards/progress":
        case "jobcards/notes":
          return { kind: "module", module: "jobcardFlow", action: "write" };
        case "jobcards/complete":
        case "jobcards/status":
          return { kind: "module", module: "jobcards", action: "write" };
        case "jobwork-transactions/shift-request":
        case "jobwork-transactions/shift-confirm":
        case "jobwork-transactions/shift-cancel":
        case "jobwork-transactions/cancel":
          return { kind: "module", module: "jobwork-transactions", action: "write" };
        case "vendor-bills/post":
        case "vendor-bills/cancel":
          return { kind: "module", module: "vendor-bills", action: "write" };
        case "vendor-bills/pay":
          return { kind: "module", module: "payments", action: "write" };
        case "back-orders/fulfill":
        case "back-orders/cancel":
          return { kind: "module", module: "back-orders", action: "write" };
        case "machines/retire":
        case "machines/activate":
          return { kind: "module", module: "machines", action: "write" };
        default:
          return { kind: "unknown" };
      }
    }
    return { kind: "unknown" };
  }

  if (method === "PUT" && b && !c) {
    if (a === "company") return { kind: "roles", roles: ["ADMIN"], label: "update company settings" };
    if (a === "users") return { kind: "roles", roles: ["ADMIN"], label: "edit users" };
    if (a === "numbering") return { kind: "roles", roles: ["ADMIN"], label: "change number series" };
    if (a === "back-orders") return { kind: "roles", roles: ["ADMIN", "MANAGER"], label: "edit back orders" };
    if (a === "parties" || a === "items" || a === "boms") {
      return { kind: "module", module: a, action: "write" };
    }
    if (a === "leads" || a === "deals" || a === "contacts" || a === "crm-tasks") {
      return { kind: "module", module: "crm", action: "write" };
    }
    return { kind: "unknown" };
  }

  if (method === "DELETE" && a === "attachments" && b === "file" && c && !d) {
    // Per-refType RBAC enforced in attachments.ts
    return { kind: "authenticated" };
  }

  return { kind: "unknown" };
}

/**
 * Enforce route-level RBAC before executing any handler.
 * Returns null if permitted, a 403 Response if forbidden, or a 404 Response if unmapped.
 */
export function authorizeRoute(
  method: HttpMethod,
  segments: string[],
  user: SessionUser,
): Response | null {
  const perm = resolveRoutePermission(method, segments);
  if (perm.kind === "unknown") {
    return bad(`Unknown endpoint: /${segments.join("/")}`, 404);
  }
  if (perm.kind === "authenticated") {
    return null;
  }
  if (perm.kind === "roles") {
    if (!perm.roles.includes(user.role)) {
      return bad(`Your role (${user.role}) cannot ${perm.label}`, 403);
    }
    return null;
  }
  if (!can(user.role, perm.module, perm.action)) {
    return bad(`Your role (${user.role}) cannot ${perm.action} ${perm.module}`, 403);
  }
  return null;
}
