/**
 * Round 3 · C9 actionCenter: one prioritised list of what needs attention today.
 *
 * Client-safe and pure (no Prisma, no server imports): the section catalogue, the module each
 * section needs, the severity rules and the orderings. src/server/api/actionCenter.ts loads the data
 * and the /action-center page renders it, so both word and rank things the same way.
 *
 * Sections (a section is included only when the caller can read its module, see sectionAllowed):
 *
 *   CRITICAL  CRM_OVERDUE        open CRM tasks past their due date (IST day)                  crm
 *             RECEIVABLES_90     customer dues more than 90 days past due (A8 ledger aging), net
 *                                of the party's credits (criticalReceivables)                   invoices
 *             BOOKS_LOCK         an FY has ended and its books are still open (HIGH in the
 *                                last YEAR_END_NOTICE_DAYS days before the FY ends)            settings
 *             SERVICE_SLA        open service calls: BREACHED → CRITICAL, AT_RISK → HIGH         service-calls
 *   HIGH      CRM_UNASSIGNED     open CRM tasks with no owner that are not overdue yet          crm
 *             QC_PENDING         pending checks whose source still waits, decided gate checks
 *                                whose disposition is not posted (row scope of quality)         quality
 *             MR_SHORTAGES       open material requirements with short lines (row scope)       material-requirements
 *             APPROVALS          approvalCounts of the inbox (quality checks are counted in
 *                                QC_PENDING instead, so nothing is counted twice)               approvals
 *             EWAY_BILLS         expired in transit / documents without a bill → HIGH;
 *                                expiring within 24 h / drafts → MEDIUM (ewbAttention)          eway-bills
 *   MEDIUM    JOBWORK_OVERDUE    jobwork challans, vendor work orders and returnable delivery
 *                                challans past their expected return date (any of the three)   jobwork | vendor-work-orders | delivery-challans
 *             REORDER            items at or below the minimum level that no open PO or indent
 *                                covers (A5 inventory planning, toOrder > 0)                    stock
 *             UNBILLED_DISPATCH  dispatched challans not covered by an issued invoice (B9b)     dispatch + invoices
 *
 * Lists: the top TOP_PARTY_LIMIT receivables (invoices read) and payables (vendor-bills read) from
 * the A8 ledger aging, ranked by overdue amount, then outstanding, then party name.
 *
 * The flat `items` list is ordered by severity (CRITICAL first), then by the section order above,
 * then by each section's own order (oldest / largest first).
 */
import { can, moduleForPath } from "./permissions";
import type { SlaStateKey } from "@/components/service/meta";

/* ───────────────────────── severities ───────────────────────── */

export const ACTION_SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM"] as const;
export type ActionSeverity = (typeof ACTION_SEVERITIES)[number];

export const SEVERITY_LABELS: Readonly<Record<ActionSeverity, string>> = { CRITICAL: "Critical", HIGH: "High", MEDIUM: "Medium" };
export const SEVERITY_RANK: Readonly<Record<ActionSeverity, number>> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2 };

export function isActionSeverity(v: unknown): v is ActionSeverity {
  return typeof v === "string" && (ACTION_SEVERITIES as readonly string[]).includes(v);
}

export function emptySeverityCounts(): Record<ActionSeverity, number> {
  return { CRITICAL: 0, HIGH: 0, MEDIUM: 0 };
}

/* ───────────────────────── rules (numbers) ───────────────────────── */

/** Items listed per section by default (counts are always complete). */
export const ACTION_CENTER_DEFAULT_TAKE = 10;
export const ACTION_CENTER_MAX_TAKE = 50;
/** Parties in each top list. */
export const TOP_PARTY_LIMIT = 10;
/** A receivable is critical once it is more than this many days past its due date (the "90+" aging bucket). */
export const RECEIVABLE_CRITICAL_DAYS = 90;
/** The year-end notice (HIGH) starts this many days before the FY ends. */
export const YEAR_END_NOTICE_DAYS = 15;
/** Amounts below this are treated as settled. */
export const MONEY_EPS = 0.005;

/* ───────────────────────── sections ───────────────────────── */

export const ACTION_SECTION_KEYS = [
  "CRM_OVERDUE",
  "RECEIVABLES_90",
  "BOOKS_LOCK",
  "SERVICE_SLA",
  "CRM_UNASSIGNED",
  "QC_PENDING",
  "MR_SHORTAGES",
  "APPROVALS",
  "EWAY_BILLS",
  "JOBWORK_OVERDUE",
  "REORDER",
  "UNBILLED_DISPATCH",
] as const;
export type ActionSectionKey = (typeof ACTION_SECTION_KEYS)[number];

export type ActionSectionMeta = {
  key: ActionSectionKey;
  label: string;
  /** URL form (?section=crm-overdue). */
  slug: string;
  description: string;
  /** The list to work through it (a loader may point somewhere more specific for the caller). */
  href: string;
  /** The highest severity the section raises (shown while it is empty). */
  severity: ActionSeverity;
  /** Read access to at least one of these modules includes the section … */
  anyOf?: readonly string[];
  /** … or to every one of these. */
  allOf?: readonly string[];
};

export const ACTION_SECTIONS: Readonly<Record<ActionSectionKey, ActionSectionMeta>> = {
  CRM_OVERDUE: {
    key: "CRM_OVERDUE", href: "/crm/tasks?due=overdue", label: "Overdue CRM tasks", slug: "crm-overdue", severity: "CRITICAL", anyOf: ["crm"],
    description: "Open follow-ups, calls and visits past their due date",
  },
  RECEIVABLES_90: {
    key: "RECEIVABLES_90", href: "/invoices", label: "Receivables over 90 days", slug: "receivables-90", severity: "CRITICAL", anyOf: ["invoices"],
    description: "Customer dues more than 90 days past the due date, after money on account and credit notes",
  },
  BOOKS_LOCK: {
    key: "BOOKS_LOCK", href: "/settings/books", label: "Books lock", slug: "books-lock", severity: "CRITICAL", anyOf: ["settings"],
    description: "A financial year has ended (or is about to) and its books are still open",
  },
  SERVICE_SLA: {
    key: "SERVICE_SLA", href: "/service-calls", label: "Service calls at SLA risk", slug: "service-sla", severity: "CRITICAL", anyOf: ["service-calls"],
    description: "Open service calls past their SLA (critical) or due within the last quarter of it (high)",
  },
  CRM_UNASSIGNED: {
    key: "CRM_UNASSIGNED", href: "/crm/tasks?assignee=none", label: "Unassigned CRM tasks", slug: "crm-unassigned", severity: "HIGH", anyOf: ["crm"],
    description: "Open tasks nobody owns yet (overdue ones are listed as overdue)",
  },
  QC_PENDING: {
    key: "QC_PENDING", href: "/quality", label: "Quality checks pending", slug: "qc-pending", severity: "HIGH", anyOf: ["quality"],
    description: "Inspections waiting for a result, and decided checks whose stock move is not posted",
  },
  MR_SHORTAGES: {
    key: "MR_SHORTAGES", href: "/material-requirements", label: "Material shortages", slug: "mr-shortages", severity: "HIGH", anyOf: ["material-requirements"],
    description: "Open material requirements with lines that stock does not cover",
  },
  APPROVALS: {
    key: "APPROVALS", href: "/approvals", label: "Approvals waiting", slug: "approvals", severity: "HIGH", anyOf: ["approvals"],
    description: "Decisions waiting for you in the approvals inbox (quality checks are under Quality checks pending)",
  },
  EWAY_BILLS: {
    key: "EWAY_BILLS", href: "/eway-bills", label: "E-way bills", slug: "eway-bills", severity: "HIGH", anyOf: ["eway-bills"],
    description: "Bills expired in transit and documents without a bill (high); bills expiring within 24 hours and drafts (medium)",
  },
  JOBWORK_OVERDUE: {
    key: "JOBWORK_OVERDUE", href: "/delivery-challans", label: "Jobwork past expected return", slug: "jobwork-overdue", severity: "MEDIUM",
    anyOf: ["jobwork", "vendor-work-orders", "delivery-challans"],
    description: "Material with vendors past its expected return date: jobwork challans, vendor work orders, returnable challans",
  },
  REORDER: {
    key: "REORDER", href: "/stock", label: "Items to reorder", slug: "reorder", severity: "MEDIUM", anyOf: ["stock"],
    description: "Items at or below the minimum level that no open purchase order or indent covers",
  },
  UNBILLED_DISPATCH: {
    key: "UNBILLED_DISPATCH", href: "/dispatch", label: "Dispatched, not billed", slug: "unbilled-dispatch", severity: "MEDIUM", allOf: ["dispatch", "invoices"],
    description: "Dispatched or delivered challans not covered by an issued invoice yet",
  },
};

/** Order of a section in the flat list (within one severity). */
export function sectionOrder(key: ActionSectionKey): number {
  return ACTION_SECTION_KEYS.indexOf(key);
}

/** The caller may see the section: read access to its module(s). */
export function sectionAllowed(role: string | null | undefined, key: ActionSectionKey): boolean {
  const meta = ACTION_SECTIONS[key];
  if (meta.allOf?.length && !meta.allOf.every((m) => can(role, m, "read"))) return false;
  if (meta.anyOf?.length && !meta.anyOf.some((m) => can(role, m, "read"))) return false;
  return Boolean(meta.allOf?.length || meta.anyOf?.length);
}

/** Every section the role may see, in catalogue order. */
export function allowedSections(role: string | null | undefined): ActionSectionKey[] {
  return ACTION_SECTION_KEYS.filter((k) => sectionAllowed(role, k));
}

/** The receivables top list needs invoices read; the payables list vendor-bills read. */
export function topListAllowed(role: string | null | undefined, side: "CUSTOMER" | "SUPPLIER"): boolean {
  return can(role, side === "CUSTOMER" ? "invoices" : "vendor-bills", "read");
}

/** The centre itself: every signed-in internal user may open it, so it is the last fallback of every link. */
export const ACTION_CENTER_HREF = "/action-center";

/** The role may open the page `href` points to (its PAGE_MODULES module is readable; the query is ignored). */
export function canOpen(role: string | null | undefined, href: string | null | undefined): boolean {
  if (!href || !href.startsWith("/")) return false;
  const area = moduleForPath(href.split(/[?#]/)[0]);
  return Boolean(area && can(role, area, "read"));
}

/**
 * The first of `href`, then `fallbacks`, that the role may open, else the action centre. Source links
 * (e.g. an aging row's "/credit-notes") can point to modules the caller cannot read; every link the
 * centre returns must open for its caller.
 */
export function safeHref(role: string | null | undefined, href: string | null | undefined, ...fallbacks: (string | null | undefined)[]): string {
  for (const h of [href, ...fallbacks]) if (canOpen(role, h)) return h!;
  return ACTION_CENTER_HREF;
}

export function isActionSectionKey(v: unknown): v is ActionSectionKey {
  return typeof v === "string" && (ACTION_SECTION_KEYS as readonly string[]).includes(v);
}

/** A section key from its key or slug (case-insensitive), else null. */
export function sectionForParam(raw: string): ActionSectionKey | null {
  const s = raw.trim();
  if (!s) return null;
  const upper = s.toUpperCase().replace(/-/g, "_");
  if (isActionSectionKey(upper)) return upper;
  const lower = s.toLowerCase();
  return ACTION_SECTION_KEYS.find((k) => ACTION_SECTIONS[k].slug === lower) ?? null;
}

/**
 * `?section=` list: keys or slugs, comma separated ("all" or empty = every section).
 * Unknown values come back in `unknown` (the server answers 422).
 */
export function parseSectionList(raw: string | null | undefined): { keys: ActionSectionKey[] | undefined; unknown: string[] } {
  const parts = String(raw ?? "").split(",").map((p) => p.trim()).filter(Boolean).slice(0, ACTION_SECTION_KEYS.length * 2);
  if (!parts.length || parts.some((p) => p.toLowerCase() === "all")) return { keys: undefined, unknown: [] };
  const keys: ActionSectionKey[] = [];
  const unknown: string[] = [];
  for (const p of parts) {
    const k = sectionForParam(p);
    if (!k) unknown.push(p.slice(0, 40));
    else if (!keys.includes(k)) keys.push(k);
  }
  return { keys, unknown };
}

/* ───────────────────────── result shapes ───────────────────────── */

export type ActionItem = {
  /** Unique in the result, e.g. "CRM_OVERDUE:12" or "EWAY_BILLS:MISSING". */
  key: string;
  section: ActionSectionKey;
  severity: ActionSeverity;
  title: string;
  detail: string;
  href: string;
  /** Records behind the item: 1 for one document, N for a summary line ("7 documents without an e-way bill"). */
  count: number;
  /** Money involved (rupees, 2 decimals) where it means something, else null. */
  amount: number | null;
  /** IST day the item is measured from (due, expected-return or dispatch date), YYYY-MM-DD. */
  date: string | null;
  /** Days overdue / waiting, when the item has a date. */
  days: number | null;
};

export type ActionSection = {
  key: ActionSectionKey;
  label: string;
  slug: string;
  description: string;
  /** Highest severity that has records; the nominal one while the section is empty. */
  severity: ActionSeverity;
  /** Records needing action (complete; `items` may list fewer). */
  count: number;
  bySeverity: Record<ActionSeverity, number>;
  /** Total money of the section's records where it applies (receivables, unbilled value), else null. */
  amount: number | null;
  /** The list to work through it. */
  href: string;
  items: ActionItem[];
  /** More records exist than `items` covers. */
  truncated: boolean;
  /** The section could not be loaded (the others still are). */
  error?: string;
};

export type TopParty = {
  partyId: number;
  party: string;
  /** Open balance (signed sum of the party's open items; only positive balances are listed). */
  outstanding: number;
  /** Past-due part of the positive items. */
  overdue: number;
  /** Part more than RECEIVABLE_CRITICAL_DAYS days past due. */
  over90: number;
  /** Age in days of the oldest past-due item (0 when nothing is overdue). */
  oldestDays: number;
  /** Open positive documents (invoices / bills / opening balance). */
  documents: number;
  href: string;
};

export type TopPartyList = {
  side: "CUSTOMER" | "SUPPLIER";
  label: string;
  asOf: string;
  parties: TopParty[];
  /** Parties with a positive balance (all of them, not only the listed ones). */
  partyCount: number;
  outstanding: number;
  overdue: number;
  href: string;
  error?: string;
};

export type ActionCenter = {
  generatedAt: string;
  /** IST day of the run, YYYY-MM-DD. */
  asOf: string;
  /** Records needing action over every included section. */
  total: number;
  counts: Record<ActionSeverity, number>;
  /** Every section the caller may see (and asked for), in catalogue order, empty ones included. */
  sections: ActionSection[];
  /** The listed items of all sections: severity first, then section order, then each section's order. */
  items: ActionItem[];
  receivables: TopPartyList | null;
  payables: TopPartyList | null;
};

/* ───────────────────────── orderings ───────────────────────── */

/** Severity, then section order; Array.prototype.sort is stable, so each section keeps its own order. */
export function compareActionItems(a: Pick<ActionItem, "severity" | "section">, b: Pick<ActionItem, "severity" | "section">): number {
  return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || sectionOrder(a.section) - sectionOrder(b.section);
}

export function sortActionItems<T extends Pick<ActionItem, "severity" | "section">>(items: readonly T[]): T[] {
  return [...items].sort(compareActionItems);
}

/** Highest severity with records, else the fallback. */
export function topSeverity(bySeverity: Record<ActionSeverity, number>, fallback: ActionSeverity): ActionSeverity {
  return ACTION_SEVERITIES.find((s) => bySeverity[s] > 0) ?? fallback;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * The top list: parties with a positive balance, most overdue first, then the largest balance,
 * then by name; at most `limit` of them.
 */
export function rankTopParties<T extends Pick<TopParty, "party" | "outstanding" | "overdue">>(rows: readonly T[], limit = TOP_PARTY_LIMIT): T[] {
  return rows
    .filter((r) => r.outstanding > MONEY_EPS)
    .sort((a, b) => r2(b.overdue) - r2(a.overdue) || r2(b.outstanding) - r2(a.outstanding) || a.party.localeCompare(b.party))
    .slice(0, Math.max(0, limit));
}

/* ───────────────────────── severity rules ───────────────────────── */

/** Service call SLA: BREACHED → CRITICAL, AT_RISK → HIGH, anything else is not listed. */
export function slaSeverity(state: SlaStateKey): ActionSeverity | null {
  if (state === "BREACHED") return "CRITICAL";
  if (state === "AT_RISK") return "HIGH";
  return null;
}

/** A receivable row is critical when it is a positive, past-due balance more than 90 days old. */
export function isCriticalReceivable(r: { outstanding: number; overdue: boolean; age: number }): boolean {
  return r.outstanding > MONEY_EPS && r.overdue && r.age > RECEIVABLE_CRITICAL_DAYS;
}

type AgingLike = { key: string; partyId: number; outstanding: number; overdue: boolean; age: number };

/**
 * The receivables more than RECEIVABLE_CRITICAL_DAYS past due that the customer really still owes.
 * A party's credits (money on account, unadjusted advances, credit notes, credit balances: the negative
 * aging rows) count against its newer items first, so its critical part is
 * min(Σ critical rows, net balance) — the same `over90` as its row in the top receivables list. That
 * amount goes to the oldest rows first; a party whose credits cover its balance raises nothing.
 * `amount` is the critical part of each listed row (≤ its outstanding).
 */
export function criticalReceivables<T extends AgingLike>(rows: readonly T[]): { row: T; amount: number }[] {
  const net = new Map<number, number>();
  const critical = new Map<number, T[]>();
  for (const r of rows) {
    net.set(r.partyId, (net.get(r.partyId) ?? 0) + r.outstanding);
    if (!isCriticalReceivable(r)) continue;
    const list = critical.get(r.partyId) ?? [];
    list.push(r);
    critical.set(r.partyId, list);
  }
  const out: { row: T; amount: number }[] = [];
  for (const [partyId, list] of critical) {
    let budget = r2(Math.min(list.reduce((s, r) => s + r.outstanding, 0), net.get(partyId) ?? 0));
    for (const r of [...list].sort((a, b) => b.age - a.age || a.key.localeCompare(b.key))) {
      if (budget <= MONEY_EPS) break;
      const amount = r2(Math.min(r.outstanding, budget));
      budget = r2(budget - amount);
      out.push({ row: r, amount });
    }
  }
  return out;
}

/** Whole days from `fromDay` to `toDay` (both YYYY-MM-DD). */
export function daysBetweenDays(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000);
}

/** DD-MM-YYYY of a YYYY-MM-DD day (no time zone shift). */
export function ddmmyyyy(day: string): string {
  const [y, m, d] = day.split("-");
  return y && m && d ? `${d}-${m}-${y}` : day;
}

export type FyWindow = { label: string; from: string; to: string };

export type BooksLockReminder = { severity: ActionSeverity; title: string; detail: string; date: string; days: number; fy: string };

/**
 * The books-lock reminder:
 *  - CRITICAL once the previous FY has ended and the books are not locked through its last day
 *    (only when that FY has entries — an empty year needs no lock);
 *  - otherwise HIGH during the last YEAR_END_NOTICE_DAYS days of the current FY while it is open;
 *  - else nothing.
 * Days are IST calendar days (YYYY-MM-DD); `lockedUntil` is the last locked day or null.
 */
export function booksLockReminder(input: {
  today: string;
  lockedUntil: string | null;
  previous: FyWindow;
  current: FyWindow;
  previousHasEntries: boolean;
}): BooksLockReminder | null {
  const { today, lockedUntil, previous, current } = input;
  if (input.previousHasEntries && today > previous.to && (!lockedUntil || lockedUntil < previous.to)) {
    const days = daysBetweenDays(previous.to, today);
    return {
      severity: "CRITICAL",
      fy: previous.label,
      title: `Lock the books of FY ${previous.label}`,
      detail: `FY ${previous.label} ended on ${ddmmyyyy(previous.to)}, ${days} day${days === 1 ? "" : "s"} ago; ${
        lockedUntil ? `the books are locked only up to ${ddmmyyyy(lockedUntil)}` : "its books are not locked"
      }, so back-dated entries can still change it`,
      date: previous.to,
      days,
    };
  }
  const left = daysBetweenDays(today, current.to);
  if (left >= 0 && left <= YEAR_END_NOTICE_DAYS && (!lockedUntil || lockedUntil < current.to)) {
    return {
      severity: "HIGH",
      fy: current.label,
      title: `FY ${current.label} ends ${left === 0 ? "today" : `in ${left} day${left === 1 ? "" : "s"}`}`,
      detail: `Year end on ${ddmmyyyy(current.to)}: post the closing entries, then lock the books`,
      date: current.to,
      days: left,
    };
  }
  return null;
}
