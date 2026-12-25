/**
 * Round-3 approval grants: the keys, labels and role rules. Pure and client-safe (no Prisma, no
 * server imports), so "use client" components (settings/approvers, approval buttons) import the
 * labels from here. The DB-fresh checks (`hasGrant`, `assertGrant`, `grantHolders`) live in
 * ./grants, which re-exports everything below.
 */
import type { ApprovalGrant } from "@prisma/client";

export const GRANTS = [
  "APPROVE_INDENT",
  "APPROVE_PO",
  "APPROVE_BOM",
  "RELEASE_WO",
  "QC_SIGNOFF",
  "APPROVE_STOCK_ENTRY",
  "CREDIT_OVERRIDE",
  "APPROVE_PROJECT",
] as const satisfies readonly ApprovalGrant[];

export type GrantKey = (typeof GRANTS)[number];

/** Short noun labels: settings/approvers matrix and the "You need the <label> right" message. */
export const GRANT_LABELS: Record<GrantKey, string> = {
  APPROVE_INDENT: "Indent approval",
  APPROVE_PO: "PO approval",
  APPROVE_BOM: "BOM approval",
  RELEASE_WO: "Work-order release",
  QC_SIGNOFF: "QC sign-off",
  APPROVE_STOCK_ENTRY: "Stock-entry approval",
  CREDIT_OVERRIDE: "Credit override",
  APPROVE_PROJECT: "Project approval",
};

/** What each grant allows (settings/approvers help text). */
export const GRANT_HINTS: Record<GrantKey, string> = {
  APPROVE_INDENT: "Approve or reject purchase requisitions (indents)",
  APPROVE_PO: "Approve purchase orders up to the approval limit",
  APPROVE_BOM: "Approve BOM revisions for production",
  RELEASE_WO: "Release work orders (jobcards) to the shop floor",
  QC_SIGNOFF: "Decide quality checks, post dispositions and move stock out of QC hold / rejection",
  APPROVE_STOCK_ENTRY: "Approve stock adjustments",
  CREDIT_OVERRIDE: "Confirm sales orders beyond the customer's credit limit",
  APPROVE_PROJECT: "Approve projects and lock their baseline",
};

/** Roles that can hold a grant through a UserGrant row. */
export const GRANTABLE_ROLES = ["STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"] as const;
/** Roles that hold every grant implicitly. */
export const IMPLICIT_GRANT_ROLES = ["ADMIN", "MANAGER"] as const;

export function isGrant(v: unknown): v is GrantKey {
  return typeof v === "string" && (GRANTS as readonly string[]).includes(v);
}
