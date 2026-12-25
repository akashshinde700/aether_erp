/**
 * Round 3 · A1 controlsAdmin: the settings-screen vocabulary for the workflow controls, approval
 * grants and personas. Pure and client-safe (no React, no Prisma, no server imports), so the
 * settings pages, the API (src/server/api/controls.ts), the seeds and the tests share one source.
 */
import { CONTROL_FLAGS, type ControlFlag } from "@/lib/controlsMeta";
import { GRANTS, type GrantKey } from "@/lib/grantsMeta";

export type FlagGroup = "Sales" | "Purchase" | "Stores" | "Production" | "Quality" | "Projects" | "Accounts";

/** Display order of the groups on settings/workflow. */
export const FLAG_GROUPS: readonly FlagGroup[] = ["Sales", "Purchase", "Stores", "Production", "Quality", "Projects", "Accounts"];

export type FlagInfo = {
  group: FlagGroup;
  label: string;
  /** What turning the flag on blocks or adds (one sentence, shown under the toggle). */
  blocks: string;
  /**
   * The gate that makes this check mandatory (shown as a hint, not enforced). Only the work-order
   * release checks use it: they run on every release, and releasing is required only under it.
   */
  dependsOn?: ControlFlag;
};

export const FLAG_INFO: Readonly<Record<ControlFlag, FlagInfo>> = {
  requireQuotationApproval: {
    group: "Sales",
    label: "Quotations need customer approval before conversion",
    blocks: "New quotations start as Draft; only a quotation marked Approved (with the customer's approval date and reference) converts to a sales order.",
  },
  autoCreateProjectOnSo: {
    group: "Sales",
    label: "Create a project for every confirmed sales order",
    blocks: "Confirming or converting a sales order opens a project for it when it has none (a failure is reported as a warning and never undoes the confirmation).",
  },
  requireIndentForPo: {
    group: "Purchase",
    label: "Purchase orders must come from an approved indent",
    blocks: "Every PO line must link an approved purchase requisition line; POs without an indent are refused.",
  },
  poMakerChecker: {
    group: "Purchase",
    label: "PO maker-checker",
    blocks: "The user who created a purchase order cannot approve it (Admins are exempt). Approval also needs the PO approval right within its limit.",
  },
  enforceThreeWayMatch: {
    group: "Purchase",
    label: "Three-way match on vendor bills",
    blocks: "A bill whose rate (line-matched) or value (header-only) is above the PO / GRN by more than the rate tolerance is refused unless a manager or PO approver records an override reason. Line-matched bills need the supplier invoice number.",
  },
  requireStockEntryApproval: {
    group: "Stores",
    label: "Stock adjustments need approval",
    blocks: "Stock ADJUSTMENT entries must be submitted and approved by a stock-entry approver other than the maker before they post. Opening stock still posts directly.",
  },
  requireBomApproval: {
    group: "Production",
    label: "BOMs need approval",
    blocks: "New BOMs start as Draft and must be submitted and approved; approved BOMs are read-only (use Revise), and only approved BOMs can be used for work orders and issues.",
  },
  requireWorkOrderRelease: {
    group: "Production",
    label: "Work orders must be released",
    blocks: "Operations, material issues and production on a jobcard are refused until a work-order releaser has released it. Jobcards already in progress count as released.",
  },
  releaseRequiresMaterial: {
    group: "Production",
    label: "Release only with material available",
    blocks: "Releasing a work order is refused while its BOM materials are short (the shortages are listed).",
    dependsOn: "requireWorkOrderRelease",
  },
  releaseRequiresSchedule: {
    group: "Production",
    label: "Release only with a schedule",
    blocks: "Releasing a work order is refused until every operation has a planned start and end.",
    dependsOn: "requireWorkOrderRelease",
  },
  autoIndentOnShortage: {
    group: "Production",
    label: "Raise an indent for release shortages",
    blocks: "Adds rather than blocks: a work-order release with short material raises a purchase requisition for the shortage automatically.",
    dependsOn: "requireWorkOrderRelease",
  },
  enforceOperationSequence: {
    group: "Production",
    label: "Operations run in sequence",
    blocks: "An operation cannot start or complete while an earlier operation is unfinished, unless a manager records an override reason.",
  },
  postProductionVariance: {
    group: "Production",
    label: "Post production variance to the books",
    blocks: "Adds rather than blocks: completing a production batch posts the difference between output value and consumed material value as a variance journal (amounts below ₹0.01 are skipped).",
  },
  enforceQcGate: {
    group: "Quality",
    label: "Quality gate on receipts and production",
    blocks: "Items marked QC required wait for a quality decision: GRN lines stay out of stock and finished goods wait in the QC hold store until a QC sign-off holder decides them.",
  },
  requireDispatchInspection: {
    group: "Quality",
    label: "Pre-dispatch inspection",
    blocks: "A pre-dispatch quality check is created for each dispatch challan, and the challan cannot be dispatched until it is inspected.",
  },
  requireProjectApproval: {
    group: "Projects",
    label: "Projects need approval before execution",
    blocks: "Jobcards, POs, issues and production cannot be linked to a project until a project approver has approved it (legacy active projects count as approved).",
  },
};

/** Flags of one group, in CONTROL_FLAGS order. */
export function flagsOfGroup(group: FlagGroup): ControlFlag[] {
  return CONTROL_FLAGS.filter((f) => FLAG_INFO[f].group === group);
}

/** The control values edited on settings/workflow, with their allowed ranges (enforced by PUT /controls). */
export const VALUE_INFO = {
  poApprovalLimit: {
    group: "Purchase" as FlagGroup,
    label: "Company PO approval limit (₹)",
    hint: "Caps the PO approval right of managers and granted users. Leave empty for no company cap; Admins are never capped.",
    min: 0,
    max: null as number | null,
  },
  matchRateTolerancePct: {
    group: "Purchase" as FlagGroup,
    label: "Three-way match rate tolerance (%)",
    hint: "Allowed excess of the bill rate or value over the PO / GRN, 0-25%.",
    min: 0,
    max: 25,
  },
  productionTolerancePct: {
    group: "Production" as FlagGroup,
    label: "Production tolerance (%)",
    hint: "Allowed over-production and material over-issue, 0-50%.",
    min: 0,
    max: 50,
  },
  overheadPct: {
    group: "Projects" as FlagGroup,
    label: "Project overhead (%)",
    hint: "Overhead loaded on the direct cost in project costing, 0-500%.",
    min: 0,
    max: 500,
  },
  fyStartMonth: {
    group: "Accounts" as FlagGroup,
    label: "Financial year starts in",
    hint: "April for the Indian financial year (April-March).",
    min: 1,
    max: 12,
  },
} as const;

export type ControlValueKey = keyof typeof VALUE_INFO;

export const MONTHS = [
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
] as const;

/**
 * The only flags the demo seed turns on (prisma/seeds/round3/flowControls.ts). They are safe for the
 * round-1/2 e2e flow: Admin is exempt from PO maker-checker, opening stock needs no approval, no e2e
 * item is QC required and the e2e header-only bill equals its GRN value.
 */
export const SEED_FLAGS: readonly ControlFlag[] = ["enforceQcGate", "poMakerChecker", "requireStockEntryApproval", "enforceThreeWayMatch"];

/* ───────── personas (approval grants on top of a role) ───────── */

export type PersonaKey =
  | "PURCHASE_MANAGER"
  | "STORE_MANAGER"
  | "PRODUCTION_MANAGER"
  | "QC_MANAGER"
  | "PROJECT_MANAGER"
  | "SALES_HEAD"
  | "ACCOUNTANT";

export type Persona = {
  key: PersonaKey;
  label: string;
  /** The role the persona is built on. */
  role: "STAFF" | "PROJECT_ENGINEER" | "MANAGER";
  grants: GrantKey[];
  /** Personal APPROVE_PO cap the preset applies (₹). */
  poLimit?: number;
  note: string;
};

export const PERSONAS: readonly Persona[] = [
  {
    key: "PURCHASE_MANAGER",
    label: "Purchase Manager",
    role: "STAFF",
    grants: ["APPROVE_INDENT", "APPROVE_PO"],
    poLimit: 500000,
    note: "Approves indents and purchase orders up to ₹5,00,000.",
  },
  {
    key: "STORE_MANAGER",
    label: "Store Manager",
    role: "STAFF",
    grants: ["APPROVE_STOCK_ENTRY"],
    note: "Approves stock adjustments raised by the stores team.",
  },
  {
    key: "PRODUCTION_MANAGER",
    label: "Production Manager",
    role: "PROJECT_ENGINEER",
    grants: ["RELEASE_WO", "APPROVE_BOM"],
    note: "Approves BOMs and releases work orders to the shop floor.",
  },
  {
    key: "QC_MANAGER",
    label: "QC Manager",
    role: "STAFF",
    grants: ["QC_SIGNOFF"],
    note: "Decides quality checks and dispositions; sees every quality check.",
  },
  {
    key: "PROJECT_MANAGER",
    label: "Project Manager",
    role: "PROJECT_ENGINEER",
    grants: ["APPROVE_PROJECT"],
    note: "Runs projects (project write through the Project Engineer role) and approves them.",
  },
  {
    key: "SALES_HEAD",
    label: "Sales Head",
    role: "STAFF",
    grants: ["CREDIT_OVERRIDE"],
    note: "Confirms sales orders beyond a customer's credit limit with a recorded reason.",
  },
  {
    key: "ACCOUNTANT",
    label: "Accountant",
    role: "MANAGER",
    grants: [],
    note: "Use the Manager role: journal posting is manager-only (a separate journal-posting right is not available yet).",
  },
];

export function personaOf(key: string): Persona | undefined {
  return PERSONAS.find((p) => p.key === key);
}

/** Every grant key, in matrix-column order. */
export const GRANT_COLUMNS: readonly GrantKey[] = GRANTS;

/** "••••4455" for an account number (the last four characters); null when empty. */
export function maskAccountNo(v: string | null | undefined): string | null {
  const s = String(v ?? "").replace(/\s/g, "");
  if (!s) return null;
  return s.length <= 4 ? "••••" : `••••${s.slice(-4)}`;
}
