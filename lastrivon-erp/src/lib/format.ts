/** Shared formatting helpers (client + server safe). */

export function fmtMoney(n: number | string | null | undefined, currency = "₹"): string {
  const v = Number(n ?? 0);
  return (
    currency +
    v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  );
}

export function fmtQty(n: number | string | null | undefined): string {
  const v = Number(n ?? 0);
  return v.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 3 });
}

export function fmtDate(d: Date | string | null | undefined): string {
  if (!d) return "-";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (isNaN(dt.getTime())) return "-";
  return dt.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: APP_TIME_ZONE });
}

/**
 * Fixed business timezone. Server (often UTC) and browser must format identically,
 * otherwise client components fail hydration (React error #418) and dates near
 * midnight show the wrong day.
 */
export const APP_TIME_ZONE = "Asia/Kolkata";

/** Today's calendar date in the business timezone, as YYYY-MM-DD (form defaults, "today" filters). */
export function todayISO(now: Date = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE });
}

/**
 * Today's business date as stored for date-only documents: UTC midnight of the IST calendar day.
 * Stock movements must use this (not `new Date()`): a mid-day timestamp sorts after every document
 * dated today, so its stock looked "backdated" and was invisible to same-day dispatches and issues.
 */
export function businessDay(now: Date = new Date()): Date {
  return new Date(`${todayISO(now)}T00:00:00.000Z`);
}

export function fmtDateTime(d: Date | string | null | undefined): string {
  if (!d) return "-";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (isNaN(dt.getTime())) return "-";
  return dt.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: APP_TIME_ZONE,
  });
}

export function fmtDateInput(d: Date | string | null | undefined): string {
  if (!d) return "";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (isNaN(dt.getTime())) return "";
  return dt.toISOString().slice(0, 10);
}

/** Status → badge tone classes used across the app. */
export const statusTone: Record<string, string> = {
  // shared
  DRAFT: "bg-slate-100 text-slate-700 ring-slate-200",
  CANCELLED: "bg-rose-50 text-rose-700 ring-rose-200",
  REJECTED: "bg-rose-50 text-rose-700 ring-rose-200",
  // docs
  SENT: "bg-sky-50 text-sky-700 ring-sky-200",
  APPROVED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  CONVERTED: "bg-violet-50 text-violet-700 ring-violet-200",
  PROCESSED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  POSTED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  // orders
  CONFIRMED: "bg-sky-50 text-sky-700 ring-sky-200",
  PROCESSING: "bg-amber-50 text-amber-700 ring-amber-200",
  DISPATCHED: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  DELIVERED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  COMPLETED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  PENDING: "bg-amber-50 text-amber-700 ring-amber-200",
  PENDING_APPROVAL: "bg-amber-50 text-amber-700 ring-amber-200",
  ACCEPTED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  // invoices
  ISSUED: "bg-sky-50 text-sky-700 ring-sky-200",
  PARTIALLY_PAID: "bg-amber-50 text-amber-700 ring-amber-200",
  PAID: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  OVERDUE: "bg-rose-50 text-rose-700 ring-rose-200",
  // work
  IN_PROGRESS: "bg-amber-50 text-amber-700 ring-amber-200",
  ON_HOLD: "bg-slate-100 text-slate-700 ring-slate-200",
  NOT_STARTED: "bg-slate-100 text-slate-700 ring-slate-200",
  SKIPPED: "bg-rose-50 text-rose-700 ring-rose-200",
  PLANNED: "bg-slate-100 text-slate-700 ring-slate-200",
  PASS: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  FAIL: "bg-rose-50 text-rose-700 ring-rose-200",
  WON: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  LOST: "bg-rose-50 text-rose-700 ring-rose-200",
  NEW: "bg-sky-50 text-sky-700 ring-sky-200",
  CONTACTED: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  QUALIFIED: "bg-amber-50 text-amber-700 ring-amber-200",
  PROPOSAL: "bg-violet-50 text-violet-700 ring-violet-200",
  URGENT: "bg-rose-50 text-rose-700 ring-rose-200",
  HIGH: "bg-orange-50 text-orange-700 ring-orange-200",
  MEDIUM: "bg-sky-50 text-sky-700 ring-sky-200",
  LOW: "bg-slate-100 text-slate-700 ring-slate-200",
  ISSUEDJW: "bg-sky-50 text-sky-700 ring-sky-200",
  PARTIAL_RECEIVED: "bg-amber-50 text-amber-700 ring-amber-200",
  RECEIVED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  RECEIPT: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  PAYMENT: "bg-rose-50 text-rose-700 ring-rose-200",
  OPENING: "bg-slate-100 text-slate-700 ring-slate-200",
  ADJUSTMENT: "bg-amber-50 text-amber-700 ring-amber-200",
  // assignment chain (UTech flow)
  ASSIGNED: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  REOPENED: "bg-amber-50 text-amber-700 ring-amber-200",
  TESTING: "bg-violet-50 text-violet-700 ring-violet-200",
  ACTIVE: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  INACTIVE: "bg-slate-100 text-slate-700 ring-slate-200",
  // CRM — lead qualification
  NOT_CONTACTED: "bg-slate-100 text-slate-700 ring-slate-200",
  CONTACT_IN_FUTURE: "bg-sky-50 text-sky-700 ring-sky-200",
  PRE_QUALIFIED: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  NOT_QUALIFIED: "bg-rose-50 text-rose-700 ring-rose-200",
  // CRM — deal pipeline
  NEW_LEAD: "bg-sky-50 text-sky-700 ring-sky-200",
  NEEDS_ANALYSIS: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  NEGOTIATION: "bg-amber-50 text-amber-700 ring-amber-200",
  FINAL_NEGOTIATION: "bg-orange-50 text-orange-700 ring-orange-200",
  LOST_TO_COMPETITION: "bg-rose-50 text-rose-700 ring-rose-200",
  // CRM — tasks & activities
  WAITING: "bg-amber-50 text-amber-700 ring-amber-200",
  DEFERRED: "bg-slate-100 text-slate-700 ring-slate-200",
  CALL: "bg-sky-50 text-sky-700 ring-sky-200",
  MEETING: "bg-violet-50 text-violet-700 ring-violet-200",
  EMAIL: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  WHATSAPP: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  VISIT: "bg-amber-50 text-amber-700 ring-amber-200",
  NOTE: "bg-slate-100 text-slate-700 ring-slate-200",
  // delivery challans
  RETURNABLE: "bg-sky-50 text-sky-700 ring-sky-200",
  NON_RETURNABLE: "bg-slate-100 text-slate-700 ring-slate-200",
  PARTIALLY_RETURNED: "bg-amber-50 text-amber-700 ring-amber-200",
  RETURNED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  CLOSED: "bg-slate-100 text-slate-700 ring-slate-200",
  INVOICED: "bg-violet-50 text-violet-700 ring-violet-200",
  // purchase requisitions
  ORDERED: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  // BOM types
  MANUFACTURE: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  KIT: "bg-teal-50 text-teal-700 ring-teal-200",
  // ── round 2 ──
  // shared by MRP lines, NCRs, advances and service calls (also back orders)
  OPEN: "bg-sky-50 text-sky-700 ring-sky-200",
  // MRP runs, lines, actions and demand sources
  FIRMED: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  IGNORED: "bg-slate-100 text-slate-700 ring-slate-200",
  PURCHASE: "bg-sky-50 text-sky-700 ring-sky-200",
  MAKE: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  SALES_ORDER: "bg-sky-50 text-sky-700 ring-sky-200",
  MIN_STOCK: "bg-amber-50 text-amber-700 ring-amber-200",
  FORECAST: "bg-violet-50 text-violet-700 ring-violet-200",
  MANUAL: "bg-slate-100 text-slate-700 ring-slate-200",
  // RFQs, supplier invitations and supplier quotes
  QUOTED: "bg-violet-50 text-violet-700 ring-violet-200",
  AWARDED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  PARTIALLY_AWARDED: "bg-amber-50 text-amber-700 ring-amber-200",
  INVITED: "bg-sky-50 text-sky-700 ring-sky-200",
  RESPONDED: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  DECLINED: "bg-rose-50 text-rose-700 ring-rose-200",
  // lots and serial numbers
  QUARANTINE: "bg-amber-50 text-amber-700 ring-amber-200",
  RELEASED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  CONSUMED: "bg-slate-100 text-slate-700 ring-slate-200",
  EXPIRED: "bg-rose-50 text-rose-700 ring-rose-200",
  IN_STOCK: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  RESERVED: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  SCRAPPED: "bg-rose-50 text-rose-700 ring-rose-200",
  IN_SERVICE: "bg-violet-50 text-violet-700 ring-violet-200",
  // quality: measurement results, inspection stages, NCR dispositions
  OK: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  NG: "bg-rose-50 text-rose-700 ring-rose-200",
  INCOMING: "bg-sky-50 text-sky-700 ring-sky-200",
  IN_PROCESS: "bg-amber-50 text-amber-700 ring-amber-200",
  FINAL: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  PRE_DISPATCH: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  REWORK: "bg-amber-50 text-amber-700 ring-amber-200",
  SCRAP: "bg-rose-50 text-rose-700 ring-rose-200",
  USE_AS_IS: "bg-sky-50 text-sky-700 ring-sky-200",
  RETURN_TO_VENDOR: "bg-violet-50 text-violet-700 ring-violet-200",
  // machine status (ACTIVE is shared above)
  RETIRED: "bg-slate-100 text-slate-700 ring-slate-200",
  // work centre kinds and downtime categories
  MACHINE: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  LABOUR: "bg-amber-50 text-amber-700 ring-amber-200",
  ASSEMBLY: "bg-teal-50 text-teal-700 ring-teal-200",
  OUTSOURCE: "bg-violet-50 text-violet-700 ring-violet-200",
  PLANNED_MAINTENANCE: "bg-sky-50 text-sky-700 ring-sky-200",
  BREAKDOWN: "bg-rose-50 text-rose-700 ring-rose-200",
  SETUP_CHANGEOVER: "bg-amber-50 text-amber-700 ring-amber-200",
  NO_MATERIAL: "bg-orange-50 text-orange-700 ring-orange-200",
  NO_OPERATOR: "bg-orange-50 text-orange-700 ring-orange-200",
  POWER_FAILURE: "bg-rose-50 text-rose-700 ring-rose-200",
  QUALITY_ISSUE: "bg-violet-50 text-violet-700 ring-violet-200",
  // downtime category and service call type
  OTHER: "bg-slate-100 text-slate-700 ring-slate-200",
  // e-way bills
  GENERATED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  // party advances and TDS
  PARTIALLY_ADJUSTED: "bg-amber-50 text-amber-700 ring-amber-200",
  ADJUSTED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  REFUNDED: "bg-violet-50 text-violet-700 ring-violet-200",
  PENDING_DEPOSIT: "bg-amber-50 text-amber-700 ring-amber-200",
  DEPOSITED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  // service calls, call types and contracts
  RESOLVED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  INSTALLATION: "bg-sky-50 text-sky-700 ring-sky-200",
  PREVENTIVE: "bg-teal-50 text-teal-700 ring-teal-200",
  AMC_VISIT: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  WARRANTY: "bg-violet-50 text-violet-700 ring-violet-200",
  COMPLAINT: "bg-amber-50 text-amber-700 ring-amber-200",
  AMC: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  CAMC: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  // projects, tasks and timesheets
  PLANNING: "bg-sky-50 text-sky-700 ring-sky-200",
  TODO: "bg-slate-100 text-slate-700 ring-slate-200",
  BLOCKED: "bg-rose-50 text-rose-700 ring-rose-200",
  DONE: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  SUBMITTED: "bg-sky-50 text-sky-700 ring-sky-200",
  // ── round 3 ── (PENDING_APPROVAL, RELEASED, INVOICED, EXPIRED, ACTIVE, CONSUMED, OPEN, ISSUED and CLOSED are above)
  // BOM lifecycle
  UNDER_REVIEW: "bg-amber-50 text-amber-700 ring-amber-200",
  SUPERSEDED: "bg-violet-50 text-violet-700 ring-violet-200",
  // purchase orders (PARTIALLY_RECEIVED is the round-1 PO status, which had no tone)
  PARTIALLY_RECEIVED: "bg-amber-50 text-amber-700 ring-amber-200",
  SHORT_CLOSED: "bg-orange-50 text-orange-700 ring-orange-200",
  // work orders and material requirements
  MATERIAL_SHORT: "bg-orange-50 text-orange-700 ring-orange-200",
  PARTIALLY_ISSUED: "bg-amber-50 text-amber-700 ring-amber-200",
  // quality gates (derived states)
  QC_PENDING: "bg-amber-50 text-amber-700 ring-amber-200",
  UNDER_INSPECTION: "bg-sky-50 text-sky-700 ring-sky-200",
  REWORK_REQUIRED: "bg-orange-50 text-orange-700 ring-orange-200",
  DISPOSITION_PENDING: "bg-orange-50 text-orange-700 ring-orange-200",
  // sales-order line fulfilment
  PARTIALLY_DISPATCHED: "bg-amber-50 text-amber-700 ring-amber-200",
  // derived project stage (projectStage): a started, approved project
  RUNNING: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  // older statuses that rendered as plain slate badges: fulfilled back orders (BackOrderStatus) and
  // part-resolved vendor rejections (VendorRejectionStatus)
  FULFILLED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  PARTIAL: "bg-amber-50 text-amber-700 ring-amber-200",
};
