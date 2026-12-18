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
};
