/** CRM vocabularies shared by the CRM pages, dashboard and API (client + server safe). */

export const LEAD_STATUSES = [
  { key: "NOT_CONTACTED", label: "Not Contacted", color: "bg-slate-500" },
  { key: "CONTACTED", label: "Contacted", color: "bg-orange-500" },
  { key: "CONTACT_IN_FUTURE", label: "Contact In Future", color: "bg-sky-500" },
  { key: "PRE_QUALIFIED", label: "Pre-Qualified", color: "bg-emerald-600" },
  { key: "QUALIFIED", label: "Qualified", color: "bg-teal-500" },
  { key: "NOT_QUALIFIED", label: "Not Qualified", color: "bg-violet-500" },
  { key: "CONVERTED", label: "Converted", color: "bg-indigo-600" },
  { key: "LOST", label: "Lost Lead", color: "bg-rose-500" },
] as const;
export type LeadStatusKey = (typeof LEAD_STATUSES)[number]["key"];
export const LEAD_STATUS_KEYS = LEAD_STATUSES.map((s) => s.key) as [LeadStatusKey, ...LeadStatusKey[]];
/** Statuses that still need sales follow-up (not converted / dead). */
export const OPEN_LEAD_STATUSES: LeadStatusKey[] = ["NOT_CONTACTED", "CONTACTED", "CONTACT_IN_FUTURE", "PRE_QUALIFIED", "QUALIFIED"];

export const DEAL_STAGES = [
  { key: "NEW_LEAD", label: "New Lead", probability: 10, color: "bg-sky-500" },
  { key: "NEEDS_ANALYSIS", label: "Needs Analysis", probability: 20, color: "bg-cyan-600" },
  { key: "QUALIFIED", label: "Qualified Lead", probability: 40, color: "bg-emerald-600" },
  { key: "PROPOSAL", label: "Proposal / Price Quote", probability: 60, color: "bg-amber-400" },
  { key: "NEGOTIATION", label: "Negotiation / Review", probability: 75, color: "bg-orange-500" },
  { key: "FINAL_NEGOTIATION", label: "Final Negotiation", probability: 90, color: "bg-violet-500" },
  { key: "WON", label: "Won", probability: 100, color: "bg-green-600" },
  { key: "LOST", label: "Lost", probability: 0, color: "bg-rose-500" },
  { key: "LOST_TO_COMPETITION", label: "Lost To Competition", probability: 0, color: "bg-slate-500" },
] as const;
export type DealStageKey = (typeof DEAL_STAGES)[number]["key"];
export const DEAL_STAGE_KEYS = DEAL_STAGES.map((s) => s.key) as [DealStageKey, ...DealStageKey[]];
export const OPEN_DEAL_STAGES: DealStageKey[] = ["NEW_LEAD", "NEEDS_ANALYSIS", "QUALIFIED", "PROPOSAL", "NEGOTIATION", "FINAL_NEGOTIATION"];
export const CLOSED_DEAL_STAGES: DealStageKey[] = ["WON", "LOST", "LOST_TO_COMPETITION"];

export function dealStageLabel(key: string): string {
  return DEAL_STAGES.find((s) => s.key === key)?.label ?? key;
}
export function leadStatusLabel(key: string): string {
  return LEAD_STATUSES.find((s) => s.key === key)?.label ?? key;
}
export function defaultProbability(stage: string): number {
  return DEAL_STAGES.find((s) => s.key === stage)?.probability ?? 10;
}

export const TASK_STATUSES = [
  { key: "WAITING", label: "Waiting for input", color: "bg-amber-400" },
  { key: "NOT_STARTED", label: "Not Started", color: "bg-slate-500" },
  { key: "IN_PROGRESS", label: "In Progress", color: "bg-sky-500" },
  { key: "COMPLETED", label: "Completed", color: "bg-green-600" },
  { key: "DEFERRED", label: "Deferred", color: "bg-violet-500" },
] as const;
export type TaskStatusKey = (typeof TASK_STATUSES)[number]["key"];
export const TASK_STATUS_KEYS = TASK_STATUSES.map((s) => s.key) as [TaskStatusKey, ...TaskStatusKey[]];
export const OPEN_TASK_STATUSES: TaskStatusKey[] = ["NOT_STARTED", "IN_PROGRESS", "WAITING"];
export function taskStatusLabel(key: string): string {
  return TASK_STATUSES.find((s) => s.key === key)?.label ?? key;
}

/** Round 6: what kind of to-do a CRM task is (CrmTask.type). */
export const TASK_TYPES = [
  { value: "CALL", label: "Call" },
  { value: "MEETING", label: "Meeting" },
  { value: "TASK", label: "Task" },
  { value: "EMAIL", label: "Email" },
] as const;
export type TaskTypeKey = (typeof TASK_TYPES)[number]["value"];
export const TASK_TYPE_KEYS = TASK_TYPES.map((t) => t.value) as [TaskTypeKey, ...TaskTypeKey[]];
export function taskTypeLabel(key: string | null | undefined): string {
  return TASK_TYPES.find((t) => t.value === key)?.label ?? (key || "Task");
}

export const LEAD_SOURCES = [
  { value: "WEBSITE", label: "Website" },
  { value: "REFERRAL", label: "Referral" },
  { value: "INDIAMART", label: "IndiaMART" },
  { value: "TRADEINDIA", label: "TradeIndia" },
  { value: "JUSTDIAL", label: "JustDial" },
  { value: "EXHIBITION", label: "Exhibition / trade fair" },
  { value: "COLD_CALL", label: "Cold call" },
  { value: "EMAIL", label: "Email campaign" },
  { value: "SOCIAL", label: "Social media" },
  { value: "EXISTING_CUSTOMER", label: "Existing customer" },
  { value: "OTHER", label: "Other" },
] as const;

export const LEAD_RATINGS = [
  { value: "HOT", label: "Hot" },
  { value: "WARM", label: "Warm" },
  { value: "COLD", label: "Cold" },
] as const;

export const ACTIVITY_TYPES = [
  { value: "CALL", label: "Call" },
  { value: "MEETING", label: "Meeting" },
  { value: "EMAIL", label: "Email" },
  { value: "WHATSAPP", label: "WhatsApp" },
  { value: "VISIT", label: "Site / office visit" },
  { value: "NOTE", label: "Note" },
] as const;
export type ActivityTypeKey = (typeof ACTIVITY_TYPES)[number]["value"];
export const ACTIVITY_TYPE_KEYS = ACTIVITY_TYPES.map((a) => a.value) as [ActivityTypeKey, ...ActivityTypeKey[]];

export const PRIORITIES = [
  { value: "LOW", label: "Low" },
  { value: "MEDIUM", label: "Medium" },
  { value: "HIGH", label: "High" },
  { value: "URGENT", label: "Highest" },
] as const;
export type PriorityKey = (typeof PRIORITIES)[number]["value"];
export const PRIORITY_KEYS = PRIORITIES.map((p) => p.value) as [PriorityKey, ...PriorityKey[]];

export const DEAL_TYPES = [
  { value: "NEW_BUSINESS", label: "New business" },
  { value: "EXISTING_BUSINESS", label: "Existing business" },
  { value: "REPEAT_ORDER", label: "Repeat order" },
] as const;
export type DealTypeKey = (typeof DEAL_TYPES)[number]["value"];
export const DEAL_TYPE_KEYS = DEAL_TYPES.map((t) => t.value) as [DealTypeKey, ...DealTypeKey[]];

/** Lost stages need a reason; "lost to competition" also names the competitor. */
export const LOST_DEAL_STAGES: DealStageKey[] = ["LOST", "LOST_TO_COMPETITION"];

/** A NOT_CONTACTED lead older than this many days shows up as "needs attention". */
export const STALE_LEAD_DAYS = 2;

export function leadStatusColor(key: string): string {
  return LEAD_STATUSES.find((s) => s.key === key)?.color ?? "bg-slate-400";
}
export function dealStageColor(key: string): string {
  return DEAL_STAGES.find((s) => s.key === key)?.color ?? "bg-slate-400";
}
export function taskStatusColor(key: string): string {
  return TASK_STATUSES.find((s) => s.key === key)?.color ?? "bg-slate-400";
}
export function leadSourceLabel(key: string | null | undefined): string {
  if (!key) return "-";
  return LEAD_SOURCES.find((s) => s.value === key)?.label ?? key;
}
export function activityTypeLabel(key: string): string {
  return ACTIVITY_TYPES.find((a) => a.value === key)?.label ?? key;
}
export function priorityLabel(key: string): string {
  return PRIORITIES.find((p) => p.value === key)?.label ?? key;
}
export function dealTypeLabel(key: string | null | undefined): string {
  if (!key) return "-";
  return DEAL_TYPES.find((t) => t.value === key)?.label ?? key;
}
export function isOpenLeadStatus(key: string): boolean {
  return (OPEN_LEAD_STATUSES as string[]).includes(key);
}
export function isOpenDealStage(key: string): boolean {
  return (OPEN_DEAL_STAGES as string[]).includes(key);
}
export function isOpenTaskStatus(key: string): boolean {
  return (OPEN_TASK_STATUSES as string[]).includes(key);
}

/**
 * Comparable phone number: digits only, without the +91 / leading-0 trunk prefix, so
 * "+91 98220 12345", "098220-12345" and "9822012345" match. "" when too short to compare.
 */
export function normalizePhone(raw: string | null | undefined): string {
  const digits = String(raw ?? "").replace(/\D/g, "");
  const local = digits.length === 12 && digits.startsWith("91") ? digits.slice(2)
    : digits.length === 11 && digits.startsWith("0") ? digits.slice(1)
      : digits;
  return local.length >= 6 ? local : "";
}

export function normalizeEmail(raw: string | null | undefined): string {
  return String(raw ?? "").trim().toLowerCase();
}

export function isCrmManager(role: string): boolean {
  return role === "ADMIN" || role === "MANAGER";
}

/**
 * Who may change a CRM record: Admin / Manager always; otherwise its owner (or a task's
 * assignee) or the user who created it; a record nobody owns is open to every CRM user.
 * Pages use the same rule to hide controls the API would refuse.
 */
export function crmCanEdit(
  user: { id: number; role: string },
  rec: { ownerId?: number | null; assignedToId?: number | null; createdById?: number | null },
): boolean {
  if (isCrmManager(user.role)) return true;
  const owner = rec.ownerId !== undefined ? rec.ownerId : rec.assignedToId;
  if (owner === null || owner === undefined) return true;
  return owner === user.id || rec.createdById === user.id;
}

/* ───────── Round 3 (crmRules): lead transition matrix, deal rules, follow-ups, lost reasons, new enquiries ───────── */

/**
 * Where a lead may move from each status. Two rules sit on top of the matrix (leadTransitionProblem):
 * nothing goes back to Not Contacted once a lead has left it, and re-opening a Lost / Not Qualified
 * lead (moving it to an open status) is for its owner or an Admin / Manager only. Converted is final
 * and only Convert reaches it. Every other move between open statuses is free (e.g. Not Contacted →
 * Qualified when the enquiry is already a firm requirement).
 */
export const LEAD_TRANSITIONS: Record<LeadStatusKey, LeadStatusKey[]> = {
  NOT_CONTACTED: ["CONTACTED", "CONTACT_IN_FUTURE", "PRE_QUALIFIED", "QUALIFIED", "NOT_QUALIFIED", "LOST"],
  CONTACTED: ["CONTACT_IN_FUTURE", "PRE_QUALIFIED", "QUALIFIED", "NOT_QUALIFIED", "LOST"],
  CONTACT_IN_FUTURE: ["CONTACTED", "PRE_QUALIFIED", "QUALIFIED", "NOT_QUALIFIED", "LOST"],
  PRE_QUALIFIED: ["CONTACTED", "CONTACT_IN_FUTURE", "QUALIFIED", "NOT_QUALIFIED", "LOST"],
  QUALIFIED: ["CONTACTED", "CONTACT_IN_FUTURE", "PRE_QUALIFIED", "NOT_QUALIFIED", "LOST"],
  NOT_QUALIFIED: ["CONTACTED", "CONTACT_IN_FUTURE", "PRE_QUALIFIED", "QUALIFIED", "LOST"],
  LOST: ["CONTACTED", "CONTACT_IN_FUTURE", "PRE_QUALIFIED", "QUALIFIED", "NOT_QUALIFIED"],
  CONVERTED: [],
};

/** Dead lead statuses: leaving them for an open status re-opens the lead. */
export const DEAD_LEAD_STATUSES: LeadStatusKey[] = ["LOST", "NOT_QUALIFIED"];
export function isDeadLeadStatus(key: string): boolean {
  return (DEAD_LEAD_STATUSES as string[]).includes(key);
}

/** Who may re-open a lost / not-qualified lead: its owner, or an Admin / Manager (not merely its creator). */
export function canReopenLead(user: { id: number; role: string }, lead: { ownerId?: number | null }): boolean {
  return isCrmManager(user.role) || (lead.ownerId !== null && lead.ownerId !== undefined && lead.ownerId === user.id);
}

export type LeadTransitionProblem = { status: 403 | 409 | 422; message: string };

/**
 * Why a lead may not move `from → to` for this user (null = allowed). Pure: the API turns it into an
 * error (assertLeadTransition in server/api/crm.ts) and the pages use it to offer only allowed moves.
 * Edit rights on the lead itself (crmCanEdit) are checked separately, before this.
 */
export function leadTransitionProblem(
  from: string,
  to: string,
  user: { id: number; role: string },
  lead: { ownerId?: number | null },
): LeadTransitionProblem | null {
  if (from === to) return null;
  if (from === "CONVERTED") return { status: 409, message: "A converted lead's status can't be changed; work the deal instead" };
  if (to === "CONVERTED") return { status: 422, message: "Use Convert to turn a lead into a deal / customer" };
  if (to === "NOT_CONTACTED") {
    return { status: 422, message: `This lead has already been worked (${leadStatusLabel(from)}); it can't go back to Not Contacted` };
  }
  const allowed = LEAD_TRANSITIONS[from as LeadStatusKey];
  if (!allowed || !(allowed as string[]).includes(to)) {
    return { status: 422, message: `A lead can't move from ${leadStatusLabel(from)} to ${leadStatusLabel(to)}` };
  }
  if (isDeadLeadStatus(from) && isOpenLeadStatus(to) && !canReopenLead(user, lead)) {
    return { status: 403, message: `Only the lead's owner or a manager can re-open a ${leadStatusLabel(from).toLowerCase()} lead` };
  }
  return null;
}

/** The statuses a lead's status picker offers this user: the current one plus every allowed move. */
export function leadStatusOptions(
  from: string,
  user: { id: number; role: string },
  lead: { ownerId?: number | null },
): LeadStatusKey[] {
  return LEAD_STATUSES.map((s) => s.key).filter((k) => k === from || (k !== "CONVERTED" && !leadTransitionProblem(from, k, user, lead)));
}

/** Refusal when a deal without a customer is marked won (the API answers 422 with this text). */
export const DEAL_WON_NEEDS_PARTY = "Convert the lead to a customer before marking the deal won";

/** Refusal for any change to a won deal whose quotation has become a sales order (409). */
export function dealFinalMessage(dealNumber: string, salesOrderNumber: string): string {
  return `Deal ${dealNumber} is won with sales order ${salesOrderNumber}`;
}

/** A won deal is final once its quotation became a sales order that is not cancelled. */
export function isDealFinal(deal: {
  stage: string;
  quotation?: { salesOrder?: { status: string } | null } | null;
}): boolean {
  return deal.stage === "WON" && !!deal.quotation?.salesOrder && deal.quotation.salesOrder.status !== "CANCELLED";
}

/**
 * The lead page's "Quote" link once the lead is converted: /quotations/new for its open deal (the
 * saved quotation is then linked to that deal) and / or its customer; null before conversion or when
 * there is neither a customer nor an open deal to quote.
 */
export function leadQuoteHref(lead: { status: string; partyId: number | null }, openDealId: number | null): string | null {
  if (lead.status !== "CONVERTED" || (!lead.partyId && !openDealId)) return null;
  const qs = new URLSearchParams();
  if (lead.partyId) qs.set("partyId", String(lead.partyId));
  if (openDealId) qs.set("dealId", String(openDealId));
  return `/quotations/new?${qs.toString()}`;
}

const DAY_MS = 86_400_000;

/** IST calendar day ("2027-01-05") of an instant or of a date-only value stored at UTC midnight. */
function istDay(d: Date): string {
  return new Date(d.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/** The earlier of two optional dates. */
export function earlierDate(a: Date | null | undefined, b: Date | null | undefined): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

export type FollowUpEvent = {
  /** The follow-up date given on the activity just logged: it replaces older activity / explicit dates. */
  activityFollowUpAt?: Date | null;
  /** When a real touch-point (not a note, not in the future) was just logged without a new follow-up date. */
  touchedAt?: Date | null;
  /** Due date of a task that just stopped being an open follow-up of the lead (done, deleted, moved, rescheduled). */
  removedTaskDue?: Date | null;
};

/**
 * A lead's next follow-up after a CRM event: the earliest due date of its open tasks, or the latest
 * activity's follow-up date, whichever is earlier. The stored value stands for the latest activity's
 * (or an explicitly set) date and is kept, except that
 *  - a new activity follow-up date replaces it;
 *  - a touch-point logged on or after its day fulfils it (cleared);
 *  - it is dropped when it came from the task that just closed / moved (same day as that task's due date).
 * A Contact In Future lead (`status`) always keeps a date to contact it on: events can move that date
 * but never clear it (create, the status action and PUT insist on one too).
 */
export function nextFollowUp(input: { current: Date | null; earliestOpenTaskDue: Date | null; status?: string } & FollowUpEvent): Date | null {
  let kept: Date | null = input.current;
  if (input.activityFollowUpAt) kept = input.activityFollowUpAt;
  else if (kept && input.touchedAt && istDay(input.touchedAt) >= istDay(kept)) kept = null;
  if (kept && input.removedTaskDue && istDay(kept) === istDay(input.removedTaskDue)) kept = null;
  const next = earlierDate(kept, input.earliestOpenTaskDue);
  return next ?? (input.status === "CONTACT_IN_FUTURE" ? input.current : null);
}

/** "n new" enquiries: leads still Not Contacted that arrived within the last STALE_LEAD_DAYS days. */
export function isNewEnquiry(lead: { status: string; createdAt: Date }, now: Date = new Date()): boolean {
  return lead.status === "NOT_CONTACTED" && lead.createdAt.getTime() >= now.getTime() - STALE_LEAD_DAYS * DAY_MS;
}

/** Instant from which a Not Contacted lead still counts as a new enquiry. */
export function newEnquirySince(now: Date = new Date()): Date {
  return new Date(now.getTime() - STALE_LEAD_DAYS * DAY_MS);
}

export type LostReasonRow = { key: string; label: string; count: number; leads: number; deals: number; value: number };

/** Comparable form of a free-text lost reason ("Price too high." ~ "price too high"). */
export function lostReasonKey(reason: string | null | undefined): string {
  return String(reason ?? "").trim().replace(/\s+/g, " ").replace(/[.!;,:]+$/, "").toLowerCase();
}

/**
 * Lost-reason histogram over lost / not-qualified leads and lost deals: reasons grouped
 * case- and punctuation-insensitively, most frequent first (ties by value), the first `top`
 * reasons shown and the rest folded into "Other reasons". Blank reasons count as "No reason given".
 */
export function lostReasonHistogram(
  rows: { reason: string | null | undefined; kind: "lead" | "deal"; value?: number }[],
  top = 8,
): LostReasonRow[] {
  const map = new Map<string, LostReasonRow & { labels: Map<string, number> }>();
  for (const r of rows) {
    const key = lostReasonKey(r.reason) || "-";
    const label = key === "-" ? "No reason given" : String(r.reason).trim().replace(/\s+/g, " ").replace(/[.!;,:]+$/, "");
    const cur = map.get(key) ?? { key, label, count: 0, leads: 0, deals: 0, value: 0, labels: new Map<string, number>() };
    cur.count += 1;
    if (r.kind === "lead") cur.leads += 1;
    else cur.deals += 1;
    cur.value += Number.isFinite(r.value) ? Number(r.value) : 0;
    cur.labels.set(label, (cur.labels.get(label) ?? 0) + 1);
    map.set(key, cur);
  }
  const all = [...map.values()].map(({ labels, ...row }) => {
    // Show the spelling used most often for the reason.
    const best = [...labels.entries()].sort((a, b) => b[1] - a[1])[0];
    return { ...row, label: best ? best[0] : row.label, value: Math.round(row.value * 100) / 100 };
  });
  all.sort((a, b) => b.count - a.count || b.value - a.value || a.label.localeCompare(b.label));
  if (all.length <= top) return all;
  const shown = all.slice(0, top);
  const rest = all.slice(top);
  shown.push({
    key: "__other", label: `Other reasons (${rest.length})`,
    count: rest.reduce((s, r) => s + r.count, 0), leads: rest.reduce((s, r) => s + r.leads, 0),
    deals: rest.reduce((s, r) => s + r.deals, 0), value: Math.round(rest.reduce((s, r) => s + r.value, 0) * 100) / 100,
  });
  return shown;
}
