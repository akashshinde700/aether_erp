/**
 * Service calls and AMC / warranty contracts: shared constants and pure rules (client + server safe).
 *
 *   OPEN → ASSIGNED → IN_PROGRESS ⇄ ON_HOLD (reason) → RESOLVED (resolution, root cause) → CLOSED (customer sign-off)
 *   RESOLVED / CLOSED → REOPENED (reason, fresh SLA clock) → ASSIGNED / IN_PROGRESS …
 *   OPEN / ASSIGNED / IN_PROGRESS / ON_HOLD / REOPENED → CANCELLED (reason; nothing issued, nothing billed)
 *
 * SLA: resolve within SLA_HOURS of the call being logged (calendar hours). A reopened call gets a new clock.
 * Coverage: a serial still under warranty, or an ACTIVE contract of the customer that matches the serial, the
 * product or (party-wide) all equipment on the call date. WARRANTY / CAMC cover labour and spares, AMC covers
 * labour only (spares are billed), no cover = everything chargeable.
 * The server enforces every rule here; the UI uses the same functions to show only the allowed actions.
 */
import { todayISO } from "@/lib/format";

export const r2 = (n: number) => Math.round(n * 100) / 100;
export const r3 = (n: number) => Math.round(n * 1000) / 1000;

/* ───────── priorities and SLA ───────── */

export const PRIORITY_KEYS = ["URGENT", "HIGH", "MEDIUM", "LOW"] as const;
export type PriorityKey = (typeof PRIORITY_KEYS)[number];

/** Resolution target by priority, in hours from the moment the call was logged. */
export const SLA_HOURS: Readonly<Record<PriorityKey, number>> = { URGENT: 4, HIGH: 24, MEDIUM: 48, LOW: 96 };

export const PRIORITY_LABEL: Readonly<Record<PriorityKey, string>> = { URGENT: "Urgent", HIGH: "High", MEDIUM: "Medium", LOW: "Low" };

export function isPriority(v: unknown): v is PriorityKey {
  return typeof v === "string" && (PRIORITY_KEYS as readonly string[]).includes(v);
}

/** SLA due time: the logged time plus the priority's resolution target. */
export function slaDueAt(openedAt: Date, priority: string): Date {
  const hours = isPriority(priority) ? SLA_HOURS[priority] : SLA_HOURS.MEDIUM;
  return new Date(openedAt.getTime() + hours * 3_600_000);
}

/**
 * The due time after a priority change: same clock start (logged, or reopened), new target.
 * The start is recovered from the current due time and the old priority's target.
 */
export function slaDueAfterPriorityChange(currentDue: Date | null, openedAt: Date, oldPriority: string, newPriority: string): Date {
  const start = currentDue && isPriority(oldPriority) ? new Date(currentDue.getTime() - SLA_HOURS[oldPriority] * 3_600_000) : openedAt;
  return slaDueAt(start, newPriority);
}

export type SlaStateKey = "ON_TRACK" | "AT_RISK" | "BREACHED" | "MET" | "MISSED" | "NONE";

export const SLA_STATE_LABEL: Readonly<Record<SlaStateKey, string>> = {
  ON_TRACK: "On track", AT_RISK: "Due soon", BREACHED: "SLA breached", MET: "Within SLA", MISSED: "Resolved late", NONE: "No SLA",
};

/** "45 m", "3 h 20 m", "2 d 4 h". */
export function fmtMinutes(totalMinutes: number): string {
  const m = Math.max(0, Math.round(Math.abs(totalMinutes)));
  if (m < 60) return `${m} m`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h < 24) return rest ? `${h} h ${rest} m` : `${h} h`;
  const d = Math.floor(h / 24);
  const hh = h % 24;
  return hh ? `${d} d ${hh} h` : `${d} d`;
}

/** Hours as "18.5 h" below two days, else "3.2 days". */
export function fmtHours(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return "-";
  if (hours < 48) return `${Math.round(hours * 10) / 10} h`;
  return `${Math.round((hours / 24) * 10) / 10} days`;
}

const toDate = (d: Date | string | null | undefined): Date | null => {
  if (!d) return null;
  const v = d instanceof Date ? d : new Date(d);
  return Number.isNaN(v.getTime()) ? null : v;
};

/**
 * SLA position of a call. Active calls are ON_TRACK, AT_RISK (last quarter of the window, at most 4 h)
 * or BREACHED; resolved / closed calls MET or MISSED their target; cancelled calls have NONE.
 */
export function slaStatus(
  c: { status: string; priority: string; slaDueAt: Date | string | null; resolvedAt: Date | string | null },
  now: Date = new Date(),
): { state: SlaStateKey; minutes: number | null; label: string } {
  const due = toDate(c.slaDueAt);
  if (!due || c.status === "CANCELLED") return { state: "NONE", minutes: null, label: "No SLA" };
  if (c.status === "RESOLVED" || c.status === "CLOSED") {
    const at = toDate(c.resolvedAt) ?? now;
    const late = Math.round((at.getTime() - due.getTime()) / 60_000);
    return late > 0
      ? { state: "MISSED", minutes: late, label: `Resolved ${fmtMinutes(late)} after the SLA` }
      : { state: "MET", minutes: -late, label: "Resolved within SLA" };
  }
  const left = Math.round((due.getTime() - now.getTime()) / 60_000);
  if (left < 0) return { state: "BREACHED", minutes: -left, label: `Overdue by ${fmtMinutes(-left)}` };
  const window = (isPriority(c.priority) ? SLA_HOURS[c.priority] : SLA_HOURS.MEDIUM) * 60;
  const risk = Math.min(window * 0.25, 240);
  return left <= risk
    ? { state: "AT_RISK", minutes: left, label: `Due in ${fmtMinutes(left)}` }
    : { state: "ON_TRACK", minutes: left, label: `Due in ${fmtMinutes(left)}` };
}

/** Logged → resolved, in hours (null while unresolved). */
export function resolutionHours(openedAt: Date | string, resolvedAt: Date | string | null): number | null {
  const a = toDate(openedAt);
  const b = toDate(resolvedAt);
  if (!a || !b) return null;
  return Math.max(0, Math.round(((b.getTime() - a.getTime()) / 3_600_000) * 100) / 100);
}

/* ───────── call types, sources, statuses ───────── */

export const CALL_TYPE_KEYS = ["BREAKDOWN", "INSTALLATION", "PREVENTIVE", "AMC_VISIT", "WARRANTY", "COMPLAINT", "OTHER"] as const;
export type CallTypeKey = (typeof CALL_TYPE_KEYS)[number];
export const CALL_TYPE_LABEL: Readonly<Record<CallTypeKey, string>> = {
  BREAKDOWN: "Breakdown", INSTALLATION: "Installation / commissioning", PREVENTIVE: "Preventive maintenance",
  AMC_VISIT: "AMC visit", WARRANTY: "Warranty claim", COMPLAINT: "Complaint", OTHER: "Other",
};
export const callTypeLabel = (v: string | null | undefined) => (v && v in CALL_TYPE_LABEL ? CALL_TYPE_LABEL[v as CallTypeKey] : v ?? "-");

/** Call types whose resolution must name the root cause (a fault was found). */
export const ROOT_CAUSE_TYPES: readonly CallTypeKey[] = ["BREAKDOWN", "COMPLAINT", "WARRANTY"];

export const CALL_SOURCE_KEYS = ["PHONE", "EMAIL", "WHATSAPP", "VISIT", "PORTAL", "OTHER"] as const;
export type CallSourceKey = (typeof CALL_SOURCE_KEYS)[number];
export const CALL_SOURCE_LABEL: Readonly<Record<CallSourceKey, string>> = {
  PHONE: "Phone call", EMAIL: "Email", WHATSAPP: "WhatsApp", VISIT: "Walk-in / site visit", PORTAL: "Customer portal", OTHER: "Other",
};
export const callSourceLabel = (v: string | null | undefined) => (v && v in CALL_SOURCE_LABEL ? CALL_SOURCE_LABEL[v as CallSourceKey] : v ?? "-");

export const CALL_STATUS_KEYS = ["OPEN", "ASSIGNED", "IN_PROGRESS", "ON_HOLD", "RESOLVED", "CLOSED", "REOPENED", "CANCELLED"] as const;
export type CallStatusKey = (typeof CALL_STATUS_KEYS)[number];
export const CALL_STATUS_LABEL: Readonly<Record<CallStatusKey, string>> = {
  OPEN: "Open", ASSIGNED: "Assigned", IN_PROGRESS: "In progress", ON_HOLD: "On hold", RESOLVED: "Resolved",
  CLOSED: "Closed", REOPENED: "Reopened", CANCELLED: "Cancelled",
};
export const callStatusLabel = (v: string) => (v in CALL_STATUS_LABEL ? CALL_STATUS_LABEL[v as CallStatusKey] : v);

/** Still being worked: the SLA clock runs and the call counts as open. */
export const ACTIVE_STATUSES: readonly CallStatusKey[] = ["OPEN", "ASSIGNED", "IN_PROGRESS", "ON_HOLD", "REOPENED"];
export const isActiveStatus = (s: string) => (ACTIVE_STATUSES as readonly string[]).includes(s);

/** Main line of the status stepper; ON_HOLD, REOPENED and CANCELLED are shown as side states. */
export const CALL_STEPS: readonly { key: CallStatusKey; label: string }[] = [
  { key: "OPEN", label: "Logged" },
  { key: "ASSIGNED", label: "Assigned" },
  { key: "IN_PROGRESS", label: "In progress" },
  { key: "RESOLVED", label: "Resolved" },
  { key: "CLOSED", label: "Closed" },
];

/** Where a status sits on the stepper (ON_HOLD with IN_PROGRESS, REOPENED with ASSIGNED). */
export function stepIndexOf(status: string): number {
  const at = status === "ON_HOLD" ? "IN_PROGRESS" : status === "REOPENED" ? "ASSIGNED" : status;
  return CALL_STEPS.findIndex((s) => s.key === at);
}

/* ───────── status machine ───────── */

export type CallActionKey =
  | "edit" | "assign" | "start" | "hold" | "resume" | "resolve" | "close" | "reopen" | "cancel" | "bill" | "visit" | "spares";

/** Service-desk work (module write). The assigned engineer may take every other action on their own call. */
export const DESK_ONLY_ACTIONS: readonly CallActionKey[] = ["edit", "assign", "cancel", "bill"];

export type CallState = {
  status: string;
  assignedToId: number | null;
  /** A live (not cancelled) invoice is linked. */
  billed: boolean;
  /** Spare lines already issued from stores. */
  issuedSpares: number;
  /** Spare lines still waiting for stores (requested, never issued). */
  waitingSpares: number;
  /** Chargeable amount before GST: service charge (when chargeable) + chargeable spares. */
  billable: number;
  /** The labour / visit charge is billed (no cover, or the cover was overridden). */
  chargeable: boolean;
};

const FROM: Readonly<Record<Exclude<CallActionKey, "edit" | "spares">, readonly CallStatusKey[]>> = {
  assign: ["OPEN", "ASSIGNED", "IN_PROGRESS", "ON_HOLD", "REOPENED"],
  start: ["ASSIGNED", "REOPENED"],
  hold: ["ASSIGNED", "IN_PROGRESS", "REOPENED"],
  resume: ["ON_HOLD"],
  resolve: ["ASSIGNED", "IN_PROGRESS", "REOPENED"],
  close: ["RESOLVED"],
  reopen: ["RESOLVED", "CLOSED"],
  cancel: ["OPEN", "ASSIGNED", "IN_PROGRESS", "ON_HOLD", "REOPENED"],
  bill: ["RESOLVED", "CLOSED"],
  visit: ["ASSIGNED", "IN_PROGRESS", "ON_HOLD", "REOPENED", "RESOLVED"],
};

const lower = (s: string) => callStatusLabel(s).toLowerCase();
/** "A closed call", "An open call". */
const aCall = (s: string) => `${/^[aeiou]/.test(lower(s)) ? "An" : "A"} ${lower(s)} call`;

/** Why `action` cannot be taken in this state (null = allowed). */
export function callActionBlocker(action: CallActionKey, s: CallState): string | null {
  const status = s.status;
  if (action === "edit" || action === "spares") {
    return status === "CLOSED" || status === "CANCELLED" ? `${aCall(status)} cannot be changed` : null;
  }
  const from = FROM[action] as readonly string[];
  if (!from.includes(status)) {
    switch (action) {
      case "resolve": return status === "ON_HOLD" ? "Resume the call before resolving it" : `${aCall(status)} cannot be resolved`;
      case "visit": return status === "OPEN" ? "Assign an engineer before logging a visit" : `Visits cannot be logged on a ${lower(status)} call`;
      case "close": return status === "CLOSED" ? "The call is already closed" : "Resolve the call before closing it";
      case "bill": return isActiveStatus(status) ? "Resolve the call before billing it" : `${aCall(status)} cannot be billed`;
      case "start": return status === "OPEN" ? "Assign an engineer first" : `${aCall(status)} cannot be started`;
      default: return `${aCall(status)} cannot be ${ACTION_PAST[action]}`;
    }
  }
  if ((action === "start" || action === "resolve") && !s.assignedToId) return "Assign an engineer first";
  // A closed call is frozen: a spare line still waiting for stores could then never be issued or removed,
  // and the call would show parts that left no stock movement.
  if (action === "close" && s.waitingSpares > 0) {
    return `Issue or remove the ${s.waitingSpares} spare line${s.waitingSpares === 1 ? "" : "s"} waiting for stores before closing`;
  }
  if (action === "close" && !s.billed) {
    if (s.billable > 0.005) {
      return `Bill the chargeable service (₹${s.billable.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}) before closing, or mark it non-chargeable`;
    }
    if (s.chargeable) return "The call is chargeable but no service charge is set — bill it, or mark it non-chargeable";
  }
  if (action === "cancel") {
    if (s.issuedSpares > 0) return "Return the issued spares to stores before cancelling the call";
    if (s.billed) return "The call is billed — cancel its invoice before cancelling the call";
  }
  if (action === "bill") {
    if (s.billed) return "The call is already billed";
    if (!s.chargeable && s.billable <= 0.005) return "Nothing on this call is chargeable";
  }
  return null;
}

const ACTION_PAST: Readonly<Record<CallActionKey, string>> = {
  edit: "edited", assign: "reassigned", start: "started", hold: "put on hold", resume: "resumed", resolve: "resolved",
  close: "closed", reopen: "reopened", cancel: "cancelled", bill: "billed", visit: "visited", spares: "changed",
};

/** The status a transition leads to (assign keeps IN_PROGRESS / ON_HOLD: the work state does not change). */
export function nextStatus(action: CallActionKey, status: string): CallStatusKey {
  switch (action) {
    case "assign": return status === "IN_PROGRESS" || status === "ON_HOLD" ? status : "ASSIGNED";
    case "start": case "resume": return "IN_PROGRESS";
    case "hold": return "ON_HOLD";
    case "resolve": return "RESOLVED";
    case "close": return "CLOSED";
    case "reopen": return "REOPENED";
    case "cancel": return "CANCELLED";
    case "visit": return status === "ASSIGNED" || status === "REOPENED" ? "IN_PROGRESS" : (status as CallStatusKey);
    default: return status as CallStatusKey;
  }
}

/** Row rule: the service desk (module write) may act on any call; an engineer with read access only on calls assigned to them. */
export function mayActOnCall(action: CallActionKey, ctx: { canWrite: boolean; isAssignee: boolean; status: string }): boolean {
  if (ctx.canWrite) return true;
  if (!ctx.isAssignee) return false;
  if ((DESK_ONLY_ACTIONS as readonly string[]).includes(action)) return false;
  // An engineer may reopen their own resolved call (customer not satisfied), not a closed one.
  if (action === "reopen") return ctx.status === "RESOLVED";
  return true;
}

export type ActionAvailability = { shown: boolean; reason: string | null };

/** For the UI: shown = the user may take the action at all; reason = why it is disabled right now. */
export function callActions(s: CallState, ctx: { canWrite: boolean; isAssignee: boolean; canBill: boolean }): Record<CallActionKey, ActionAvailability> {
  const keys: CallActionKey[] = ["edit", "assign", "start", "hold", "resume", "resolve", "close", "reopen", "cancel", "bill", "visit", "spares"];
  const out = {} as Record<CallActionKey, ActionAvailability>;
  for (const k of keys) {
    const permitted = mayActOnCall(k, { ...ctx, status: s.status }) && (k !== "bill" || ctx.canBill);
    const reason = permitted ? callActionBlocker(k, s) : null;
    const from = k in FROM ? (FROM[k as keyof typeof FROM] as readonly string[]) : null;
    // Hide actions the status machine never offers here; keep reachable ones visible with their reason.
    const relevant = from ? from.includes(s.status) || (k === "close" && s.status === "RESOLVED") : s.status !== "CLOSED" && s.status !== "CANCELLED";
    out[k] = { shown: permitted && relevant, reason };
  }
  return out;
}

/* ───────── contracts and coverage ───────── */

export const CONTRACT_TYPE_KEYS = ["AMC", "CAMC", "WARRANTY"] as const;
export type ContractTypeKey = (typeof CONTRACT_TYPE_KEYS)[number];
export const CONTRACT_TYPE_LABEL: Readonly<Record<ContractTypeKey, string>> = {
  AMC: "AMC (labour only)", CAMC: "Comprehensive AMC", WARRANTY: "Warranty",
};
export const CONTRACT_TYPE_HINT: Readonly<Record<ContractTypeKey, string>> = {
  AMC: "Visits and labour are covered; spares are billed.",
  CAMC: "Visits, labour and spares are covered.",
  WARRANTY: "Repairs and replacement parts are free while the warranty runs.",
};
export const contractTypeLabel = (v: string | null | undefined) => (v && v in CONTRACT_TYPE_LABEL ? CONTRACT_TYPE_LABEL[v as ContractTypeKey] : v ?? "-");

/** Contracts ending within this many days are flagged on the contracts page. */
export const CONTRACT_EXPIRY_ALERT_DAYS = 30;

export type ContractLike = {
  id: number;
  number: string;
  contractType: string;
  status: string;
  partyId: number;
  itemId: number | null;
  serialId: number | null;
  serialNo: string | null;
  /** YYYY-MM-DD */
  start: string;
  /** YYYY-MM-DD */
  end: string;
};

export const normSerial = (s: string | null | undefined) => (s ?? "").trim().toUpperCase();

/** What a contract is written for: one serial, one product, or all of the customer's equipment. */
export function contractScope(c: Pick<ContractLike, "itemId" | "serialId" | "serialNo">): "SERIAL" | "ITEM" | "PARTY" {
  if (c.serialId || normSerial(c.serialNo)) return "SERIAL";
  if (c.itemId) return "ITEM";
  return "PARTY";
}

export type CoverageInput = {
  partyId: number;
  itemId: number | null;
  serialId: number | null;
  serialNo: string | null;
  /** Call date, YYYY-MM-DD (IST). */
  day: string;
  /** Warranty end of the serial on record (YYYY-MM-DD), if any. */
  serialWarrantyUntil: string | null;
};

/** Does an ACTIVE contract cover this equipment on that day? */
export function contractCovers(c: ContractLike, input: CoverageInput): boolean {
  if (c.status !== "ACTIVE" || c.partyId !== input.partyId) return false;
  if (input.day < c.start || input.day > c.end) return false;
  const scope = contractScope(c);
  if (scope === "SERIAL") {
    if (c.serialId && input.serialId && c.serialId === input.serialId) return true;
    const a = normSerial(c.serialNo);
    return !!a && a === normSerial(input.serialNo) && (!c.itemId || !input.itemId || c.itemId === input.itemId);
  }
  if (scope === "ITEM") return !!input.itemId && c.itemId === input.itemId;
  return true;
}

const SCOPE_RANK = { SERIAL: 3, ITEM: 2, PARTY: 1 } as const;
const TYPE_RANK: Record<string, number> = { CAMC: 3, WARRANTY: 3, AMC: 1 };

/** The best covering contract: most specific scope first, then fuller cover, then the one running longest. */
export function pickContract<T extends ContractLike>(contracts: T[], input: CoverageInput): T | null {
  const hits = contracts.filter((c) => contractCovers(c, input));
  hits.sort((a, b) =>
    SCOPE_RANK[contractScope(b)] - SCOPE_RANK[contractScope(a)]
    || (TYPE_RANK[b.contractType] ?? 0) - (TYPE_RANK[a.contractType] ?? 0)
    || b.end.localeCompare(a.end)
    || b.id - a.id);
  return hits[0] ?? null;
}

export type Coverage<T extends ContractLike = ContractLike> = {
  covered: boolean;
  underWarranty: boolean;
  warrantySource: "SERIAL" | "CONTRACT" | null;
  contract: T | null;
  /** Default for the call: is the service (labour / visit) charge billed? */
  labourChargeable: boolean;
  /** Default for new spare lines. */
  sparesChargeable: boolean;
  summary: string;
};

export function coverageOf<T extends ContractLike>(input: CoverageInput, contracts: T[]): Coverage<T> {
  const contract = pickContract(contracts, input);
  const serialWarranty = !!input.serialWarrantyUntil && input.day <= input.serialWarrantyUntil;
  const underWarranty = serialWarranty || contract?.contractType === "WARRANTY";
  const covered = underWarranty || !!contract;
  const sparesFree = underWarranty || contract?.contractType === "CAMC" || contract?.contractType === "WARRANTY";
  let summary: string;
  if (contract && contract.contractType !== "WARRANTY") {
    summary = `Covered by ${contract.number} (${contractTypeLabel(contract.contractType)}) until ${contract.end}`
      + (serialWarranty ? `; the serial is also under warranty until ${input.serialWarrantyUntil}` : "")
      + (sparesFree ? " — no charge" : " — labour free, spares billed");
  } else if (contract) {
    summary = `Under warranty ${contract.number} until ${contract.end} — no charge`;
  } else if (serialWarranty) {
    summary = `Serial under warranty until ${input.serialWarrantyUntil} — no charge`;
  } else if (input.serialWarrantyUntil) {
    summary = `Warranty ended on ${input.serialWarrantyUntil} and no contract covers it — chargeable`;
  } else {
    summary = "No warranty or contract covers this — chargeable";
  }
  return {
    covered, underWarranty, warrantySource: serialWarranty ? "SERIAL" : contract?.contractType === "WARRANTY" ? "CONTRACT" : null,
    contract, labourChargeable: !covered, sparesChargeable: !sparesFree, summary,
  };
}

/** Default chargeability of a new spare line on an existing call. */
export function sparesChargeableFor(call: { underWarranty: boolean; contractType: string | null }): boolean {
  if (call.underWarranty) return false;
  return !(call.contractType === "CAMC" || call.contractType === "WARRANTY");
}

/** ISO day of a date-only value (stored as UTC midnight of its calendar day). */
export const isoDay = (d: Date | string) => (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);

/** Whole days from `from` to `to` (YYYY-MM-DD; negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Default end of a contract starting `start`: one year, inclusive (1 Apr → 31 Mar). */
export function defaultContractEnd(start: string): string {
  const d = new Date(`${start}T00:00:00Z`);
  const end = new Date(Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), d.getUTCDate()));
  return addDays(end.toISOString().slice(0, 10), -1);
}

/** Renewal: starts the day after the old end and runs as long as the old contract did. */
export function renewalDates(start: string, end: string): { start: string; end: string } {
  const nextStart = addDays(end, 1);
  const spanDays = daysBetween(start, end);
  const oneYear = defaultContractEnd(start) === end;
  return { start: nextStart, end: oneYear ? defaultContractEnd(nextStart) : addDays(nextStart, spanDays) };
}

export type ContractDisplayStatus = "ACTIVE" | "EXPIRING" | "UPCOMING" | "EXPIRED" | "CANCELLED";

/** ACTIVE contracts are shown as UPCOMING before their start, EXPIRING in their last 30 days and EXPIRED after the end. */
export function contractDisplayStatus(c: { status: string; start: string; end: string }, today: string = todayISO()): ContractDisplayStatus {
  if (c.status === "CANCELLED") return "CANCELLED";
  if (c.status === "EXPIRED" || today > c.end) return "EXPIRED";
  if (today < c.start) return "UPCOMING";
  return daysBetween(today, c.end) <= CONTRACT_EXPIRY_ALERT_DAYS ? "EXPIRING" : "ACTIVE";
}

export const CONTRACT_STATUS_LABEL: Readonly<Record<ContractDisplayStatus, string>> = {
  ACTIVE: "Active", EXPIRING: "Expiring soon", UPCOMING: "Upcoming", EXPIRED: "Expired", CANCELLED: "Cancelled",
};
/** Badge tone key per display status (statusTone in lib/format). */
export const CONTRACT_STATUS_TONE: Readonly<Record<ContractDisplayStatus, string>> = {
  ACTIVE: "ACTIVE", EXPIRING: "PENDING", UPCOMING: "PLANNED", EXPIRED: "EXPIRED", CANCELLED: "CANCELLED",
};

/* ───────── visits ───────── */

/** Hours between two instants, to 0.01 h (0 when the end is not after the start). */
export function hoursBetween(start: Date, end: Date): number {
  const h = (end.getTime() - start.getTime()) / 3_600_000;
  return h > 0 ? Math.round(h * 100) / 100 : 0;
}

/** The instant of an IST wall-clock time on a calendar day ("2026-12-24", "10:30"). */
export function istInstant(day: string, hhmm: string): Date {
  return new Date(`${day}T${hhmm}:00+05:30`);
}

/** "HH:MM" of an instant on the IST clock. */
export function istClock(d: Date | string | null | undefined): string {
  const v = toDate(d);
  if (!v) return "";
  return v.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
}

/** datetime-local value ("2026-12-24T10:30") of an instant on the IST clock. */
export function istLocalInput(d: Date | string | null | undefined): string {
  const v = toDate(d);
  if (!v) return "";
  return `${todayISO(v)}T${istClock(v)}`;
}

/* ───────── billing ───────── */

export type SpareForBilling = { id: number; isChargeable: boolean; qty: number; rate: number; issued: boolean };

export function billingSummary(call: { isChargeable: boolean; serviceCharge: number }, spares: SpareForBilling[]) {
  const labour = call.isChargeable ? r2(Math.max(0, call.serviceCharge)) : 0;
  const chargeable = spares.filter((s) => s.isChargeable);
  const sparesValue = r2(chargeable.reduce((sum, p) => sum + r2(p.qty * p.rate), 0));
  return {
    labour,
    spares: sparesValue,
    total: r2(labour + sparesValue),
    chargeableSpares: chargeable.length,
    unissued: chargeable.filter((s) => !s.issued).length,
    unpriced: chargeable.filter((s) => !(s.rate > 0)).length,
  };
}

export type InvoiceLinePlan = { itemId: number; description: string; qty: number; rate: number; gstRate: number };

/**
 * The createDoc("invoices") body for a service call: one service-charge line (the service item, qty 1) when the
 * labour is chargeable, plus one line per chargeable spare at its call rate. Spares were already issued from
 * stores on the call, so the notes tell the user not to dispatch them again.
 */
export function serviceInvoiceBody(input: {
  partyId: number;
  callNumber: string;
  date: string;
  dueDate?: string | null;
  labour: { itemId: number; rate: number; gstRate: number; description: string } | null;
  spares: { itemId: number; description: string; qty: number; rate: number; gstRate: number }[];
  context?: string | null;
}): { body: Record<string, unknown>; lines: InvoiceLinePlan[]; subtotal: number } {
  const lines: InvoiceLinePlan[] = [];
  if (input.labour && input.labour.rate > 0) {
    lines.push({ itemId: input.labour.itemId, description: input.labour.description, qty: 1, rate: r2(input.labour.rate), gstRate: input.labour.gstRate });
  }
  for (const s of input.spares) {
    if (!(s.qty > 0)) continue;
    lines.push({ itemId: s.itemId, description: s.description, qty: r3(s.qty), rate: r2(s.rate), gstRate: s.gstRate });
  }
  const subtotal = r2(lines.reduce((sum, l) => sum + r2(l.qty * l.rate), 0));
  const notes = [
    `Against service call ${input.callNumber}`,
    input.context || null,
    input.spares.length ? "Spares were issued from stores on the service call; do not dispatch them again" : null,
  ].filter(Boolean).join(" · ");
  return {
    lines,
    subtotal,
    body: {
      partyId: input.partyId,
      date: input.date,
      ...(input.dueDate ? { dueDate: input.dueDate } : {}),
      notes,
      lines: lines.map((l) => ({ itemId: l.itemId, description: l.description, qty: l.qty, rate: l.rate, gstRate: l.gstRate })),
    },
  };
}

/** Description of the service-charge line, e.g. "Service charges — SC-26-00004 (2 visits, 5.5 h)". */
export function serviceChargeDescription(callNumber: string, visits: number, hours: number): string {
  const parts: string[] = [];
  if (visits > 0) parts.push(`${visits} visit${visits === 1 ? "" : "s"}`);
  if (hours > 0) parts.push(`${Math.round(hours * 100) / 100} h`);
  return `Service charges — ${callNumber}${parts.length ? ` (${parts.join(", ")})` : ""}`;
}

/** Stock-ledger refTypes written by service calls (refId = the call id, refNo = the call number). */
export const SVC_STOCK_OUT = "SVC";
export const SVC_STOCK_IN = "SVC_RETURN";

/** Journal narrations of the cost of one spare line; the return reverses exactly what the issue posted. */
export const SVC_NARRATION = {
  issue: (callNo: string, partId: number) => `Service call ${callNo} — spare line #${partId} issued (cost of spares)`,
  ret: (callNo: string, partId: number) => `Service call ${callNo} — spare line #${partId} returned to stores (cost reversal)`,
};
