/**
 * Round 3 · C6 approvalsInbox: the kinds, labels and JSON shapes of the approvals inbox.
 *
 * Pure and client-safe (no Prisma, no server imports): the /approvals page components and the
 * server queue (src/server/api/approvalQueue.ts) both import from here, so they word things the same.
 */

/** Every kind of decision the inbox can hold, in display order. */
export const APPROVAL_KINDS = [
  "PURCHASE_ORDER",
  "REQUISITION",
  "BOM",
  "WORK_ORDER",
  "QUALITY_CHECK",
  "STOCK_ENTRY",
  "PROJECT",
  "HSN",
  "TIMESHEET",
] as const;

export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

/** Tab / section titles. */
export const APPROVAL_KIND_LABELS: Record<ApprovalKind, string> = {
  PURCHASE_ORDER: "Purchase orders",
  REQUISITION: "Indents",
  BOM: "BOMs",
  WORK_ORDER: "Work-order release",
  QUALITY_CHECK: "Quality checks",
  STOCK_ENTRY: "Stock adjustments",
  PROJECT: "Projects",
  HSN: "HSN codes",
  TIMESHEET: "Timesheets",
};

/** One item of the kind (row chip in the "All" tab). */
export const APPROVAL_KIND_SINGULAR: Record<ApprovalKind, string> = {
  PURCHASE_ORDER: "Purchase order",
  REQUISITION: "Indent",
  BOM: "BOM",
  WORK_ORDER: "Work order",
  QUALITY_CHECK: "Quality check",
  STOCK_ENTRY: "Stock adjustment",
  PROJECT: "Project",
  HSN: "HSN code",
  TIMESHEET: "Timesheet",
};

/** The right that puts a kind in someone's inbox (the rights summary on the page). */
export const APPROVAL_KIND_RIGHTS: Record<ApprovalKind, string> = {
  PURCHASE_ORDER: "PO approval",
  REQUISITION: "Indent approval",
  BOM: "BOM approval",
  WORK_ORDER: "Work-order release",
  QUALITY_CHECK: "QC sign-off",
  STOCK_ENTRY: "Stock-entry approval",
  PROJECT: "Project approval",
  HSN: "HSN approval",
  TIMESHEET: "Timesheet approval",
};

/** URL slug of each tab: /approvals?tab=<slug>. */
export const APPROVAL_KIND_TABS: Record<ApprovalKind, string> = {
  PURCHASE_ORDER: "purchase-orders",
  REQUISITION: "indents",
  BOM: "boms",
  WORK_ORDER: "work-orders",
  QUALITY_CHECK: "quality",
  STOCK_ENTRY: "stock-adjustments",
  PROJECT: "projects",
  HSN: "hsn",
  TIMESHEET: "timesheets",
};

/** Where the full register of a kind lives (empty-state call to action). */
export const APPROVAL_KIND_REGISTERS: Record<ApprovalKind, { href: string; label: string }> = {
  PURCHASE_ORDER: { href: "/purchase-orders", label: "Open purchase orders" },
  REQUISITION: { href: "/requisitions", label: "Open requisitions" },
  BOM: { href: "/boms", label: "Open BOMs" },
  WORK_ORDER: { href: "/jobcards", label: "Open jobcards" },
  QUALITY_CHECK: { href: "/quality", label: "Open quality checks" },
  STOCK_ENTRY: { href: "/stock-entries", label: "Open stock entries" },
  PROJECT: { href: "/pm/projects", label: "Open projects" },
  HSN: { href: "/hsn-approvals", label: "Open HSN approvals" },
  TIMESHEET: { href: "/pm/timesheets?tab=approvals", label: "Open timesheet approvals" },
};

export function isApprovalKind(v: unknown): v is ApprovalKind {
  return typeof v === "string" && (APPROVAL_KINDS as readonly string[]).includes(v);
}

/** The kind of a tab slug or a kind name (case-insensitive); null for "all", empty or unknown values. */
export function kindForTab(tab: string | null | undefined): ApprovalKind | null {
  const t = String(tab ?? "").trim();
  if (!t) return null;
  const upper = t.toUpperCase().replace(/-/g, "_");
  if (isApprovalKind(upper)) return upper;
  const lower = t.toLowerCase();
  return APPROVAL_KINDS.find((k) => APPROVAL_KIND_TABS[k] === lower) ?? null;
}

/** Link to the inbox, optionally opened on one kind's tab. */
export function approvalsHref(kind?: ApprovalKind | null): string {
  return kind ? `/approvals?tab=${APPROVAL_KIND_TABS[kind]}` : "/approvals";
}

/* ───────── JSON shapes (GET /approval-queue) ───────── */

export type ApprovalActionKind = "approve" | "reject" | "release" | "pass" | "fail" | "disposition" | "close";

/** A follow-up offered when the endpoint answers 409 with this `code` (e.g. ACTIVE_BOM_EXISTS). */
export type ApprovalConflictOption = {
  label: string;
  /** Merged over the action's body for the retry. */
  body: Record<string, unknown>;
  tone: "success" | "primary" | "secondary";
};

export type ApprovalAction = {
  kind: ApprovalActionKind;
  label: string;
  /** POST endpoint, "/api/…". */
  endpoint: string;
  /** Fixed JSON body (the reason / disposition are added to it). */
  body?: Record<string, unknown>;
  tone: "success" | "danger" | "primary" | "secondary";
  /** Ask this question before calling (approve, release, pass, post, close). */
  confirm?: string;
  /** Ask for a reason (ReasonDialog) and send it as body[key]. */
  reason?: { key: string; title: string; label: string; minLength: number; message?: string; confirmLabel?: string };
  /** Ask for a disposition (and a reason) and send it as body.rejectDisposition / body.reason. */
  dispositions?: { value: string; label: string }[];
  /** Follow-ups keyed by the 409 `code` of the response. */
  onConflict?: Record<string, ApprovalConflictOption[]>;
};

export type ApprovalItem = {
  /** Unique in the queue: `${kind}:${id}` (timesheets: `${kind}:${userId}|${weekStart}|${projectId}`). */
  key: string;
  kind: ApprovalKind;
  /** Record id (timesheets: the first entry of the group). */
  id: number;
  number: string;
  title: string;
  /** Supplier / customer / department / item / person, whichever names the item best. */
  party: string | null;
  /** Value in ₹ when the kind has one (PO total, indent estimate, adjustment value, contract value, labour cost). */
  amount: number | null;
  /** Quantity context (inspected qty, work-order qty, hours). */
  qty: number | null;
  uom: string | null;
  /** Badge status key (statusTone) and its label. */
  status: string;
  statusLabel: string;
  /** When it started waiting (submission, decision or creation), ISO. */
  requestedAt: string;
  /** Whole days waited (0 = today). */
  ageDays: number;
  requester: string | null;
  /** Detail page. */
  link: string;
  /** The approving call ("/api/…") and the rejecting call, or null when the kind has none. */
  approveEndpoint: string | null;
  rejectEndpoint: string | null;
  actions: ApprovalAction[];
  /** Short hints shown under the row (blocked release, urgency, "record the measurements", …). */
  notes: string[];
};

export type ApprovalSection = {
  kind: ApprovalKind;
  label: string;
  /** Everything waiting, also beyond the listed items. */
  count: number;
  /** Sum of the listed items' amounts (null when the kind has no amounts). */
  amount: number | null;
  /** More items wait than are listed. */
  truncated: boolean;
  items: ApprovalItem[];
  /** Set when this list could not be loaded (the other sections still are). */
  error?: string;
};

export type ApprovalQueue = {
  generatedAt: string;
  /** Items waiting on the caller, all kinds. */
  total: number;
  counts: Record<ApprovalKind, number>;
  /** Kinds the caller can decide at all, in display order (one section each, possibly empty). */
  rights: ApprovalKind[];
  /** The caller's effective PO approval limit: a number, null = no limit, undefined = no PO right. */
  poLimit?: number | null;
  sections: ApprovalSection[];
};

export type ApprovalCounts = {
  total: number;
  byKind: Record<ApprovalKind, number>;
  rights: ApprovalKind[];
  /** Non-empty kinds with their inbox links (action centre). */
  sections: { kind: ApprovalKind; label: string; count: number; href: string }[];
};

export function emptyApprovalCounts(): Record<ApprovalKind, number> {
  return Object.fromEntries(APPROVAL_KINDS.map((k) => [k, 0])) as Record<ApprovalKind, number>;
}
