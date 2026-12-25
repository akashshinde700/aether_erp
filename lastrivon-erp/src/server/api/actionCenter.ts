/**
 * Round 3 · C9 actionCenter: everything that needs attention today, most urgent first.
 *
 * GET /action-center (any signed-in user; see ext/actionCenter.ts) returns the sections of
 * src/lib/actionCenter.ts that the caller may read — a section is loaded only when the caller can
 * read its module, and row-scoped data (quality checks, material requirements, vendor work orders,
 * service calls for read-only roles) is filtered by the same scope as its own list. Read only: the
 * centre never changes data; every item links to the page where the action is taken.
 *
 * Sources (imported, not copied): A8 loadLedgerAging (receivables / payables), A5 inventoryPlanning
 * (reorder), C6 approvalCounts (approvals), B9b dispatchUnbilledReport (unbilled dispatches), round-2
 * ewbAttention (e-way bills) and slaStatus (service SLA), A3 materialRequirementWhereForUser, the
 * quality row scope qualityWhereForUser, and the books lock in Company (getControls).
 *
 * A section that fails to load comes back with `error` and no items; the others are still returned.
 * Loaders run one after the other: the caller may pass a transaction client.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, errorResponse, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { businessDay, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { fyLabel, fyRange, getControls, istDayOf, type FyRange } from "@/lib/controls";
import { OPEN_TASK_STATUSES, priorityLabel } from "@/lib/crm";
import { AGING_KIND_LABELS, loadLedgerAging, type LedgerAging, type LedgerAgingRow } from "@/lib/aging";
import { inventoryPlanning, type PlanningRow } from "@/lib/stockReports";
import { OPEN_MR_STATUSES } from "@/lib/materialRequirements";
import { QC_DERIVED_LABELS, qcDerivedStatus } from "@/lib/qcGate/meta";
import { STAGE_LABELS, isQualityStage } from "@/lib/qualityTemplates";
import { slaStatus } from "@/components/service/meta";
import { purposeLabel } from "@/components/dc/meta";
import { APPROVAL_KINDS } from "@/components/approvals/meta";
import {
  ACTION_CENTER_DEFAULT_TAKE,
  ACTION_CENTER_MAX_TAKE,
  ACTION_SECTIONS,
  ACTION_SECTION_KEYS,
  MONEY_EPS,
  RECEIVABLE_CRITICAL_DAYS,
  booksLockReminder,
  criticalReceivables,
  daysBetweenDays,
  ddmmyyyy,
  emptySeverityCounts,
  parseSectionList,
  rankTopParties,
  safeHref,
  sectionAllowed,
  slaSeverity,
  sortActionItems,
  topListAllowed,
  topSeverity,
  type ActionCenter,
  type ActionItem,
  type ActionSection,
  type ActionSectionKey,
  type ActionSectionMeta,
  type ActionSeverity,
  type TopParty,
  type TopPartyList,
} from "@/lib/actionCenter";
import { qualityWhereForUser } from "./qualitySource";
import { materialRequirementWhereForUser } from "./materialRequirements";
import { vendorWorkOrderWhereForUser } from "./vendorFlow";
import { approvalCounts } from "./approvalQueue";
import { ewbAttention, type EwbAttentionRow } from "./ewayBills";
import { dispatchUnbilledReport } from "./dispatchBilling";

export type { ActionCenter, ActionItem, ActionSection, ActionSectionKey, ActionSeverity, TopParty, TopPartyList };

export type ActionCenterOptions = {
  /** Only these sections (default: every section the caller may read). */
  sections?: readonly ActionSectionKey[];
  /** Items listed per section, 1-50 (default 10). Counts are always complete. */
  take?: number;
  /** Include the top receivables / payables lists (default true). */
  lists?: boolean;
  /** Clock (tests). */
  now?: Date;
};

type Ctx = {
  user: SessionUser;
  db: DbClient;
  now: Date;
  /** IST day of `now`, YYYY-MM-DD. */
  today: string;
  /** UTC midnight of that day: date-only fields (due / expected dates) are stored this way. */
  todayDate: Date;
  take: number;
  /** One ledger aging per side for the run (the 90-day section and the top lists share it). */
  aging: Partial<Record<"CUSTOMER" | "SUPPLIER", Promise<LedgerAging>>>;
};

type Loaded = {
  count: number;
  bySeverity: Record<ActionSeverity, number>;
  amount: number | null;
  href: string;
  items: ActionItem[];
};
type Loader = (ctx: Ctx) => Promise<Loaded>;

const DAY = 86_400_000;
const QTY_EPS = 0.0005;
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const joinParts = (parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" · ");
/** IST day of a stored date (date-only fields sit at UTC midnight of their IST day). */
const dayOf = (d: Date | string) => istDayOf(d) ?? new Date(d).toISOString().slice(0, 10);

function item(section: ActionSectionKey, id: string | number, p: Omit<ActionItem, "key" | "section">): ActionItem {
  return { key: `${section}:${id}`, section, ...p };
}

function only(severity: ActionSeverity, count: number): Record<ActionSeverity, number> {
  return { ...emptySeverityCounts(), [severity]: count };
}

function nothing(meta: ActionSectionMeta, href = meta.href): Loaded {
  return { count: 0, bySeverity: emptySeverityCounts(), amount: null, href, items: [] };
}

/** "3 days overdue (due 12-12-2026)" from an IST day. */
function lateBy(day: string, today: string, what: string, dateLabel = ""): { days: number; text: string } {
  const days = Math.max(0, daysBetweenDays(day, today));
  return { days, text: `${plural(days, "day")} ${what} (${dateLabel ? `${dateLabel} ` : ""}${ddmmyyyy(day)})` };
}

function agingFor(ctx: Ctx, side: "CUSTOMER" | "SUPPLIER"): Promise<LedgerAging> {
  ctx.aging[side] ??= loadLedgerAging(ctx.db, side, ctx.now, { reconcile: false });
  return ctx.aging[side]!;
}

function partyHref(role: string, partyId: number, side: "CUSTOMER" | "SUPPLIER"): string {
  return can(role, "reports", "read")
    ? `/reports/party-ledger?partyId=${partyId}&side=${side === "CUSTOMER" ? "customer" : "supplier"}`
    : `/parties/${partyId}`;
}

/* ───────────────────────── CRITICAL: CRM tasks overdue ───────────────────────── */

const TASK_SELECT = {
  id: true, subject: true, dueDate: true, priority: true,
  assignedTo: { select: { name: true } },
  lead: { select: { name: true } }, deal: { select: { number: true } }, contact: { select: { name: true } }, party: { select: { name: true } },
} satisfies Prisma.CrmTaskSelect;
type TaskRow = Prisma.CrmTaskGetPayload<{ select: typeof TASK_SELECT }>;

function taskAbout(t: TaskRow): string | null {
  if (t.deal) return `Deal ${t.deal.number}`;
  if (t.lead) return `Lead ${t.lead.name}`;
  if (t.contact) return `Contact ${t.contact.name}`;
  if (t.party) return t.party.name;
  return null;
}

const crmOverdue: Loader = async ({ db, todayDate, today, take }) => {
  const where: Prisma.CrmTaskWhereInput = { status: { in: [...OPEN_TASK_STATUSES] }, dueDate: { lt: todayDate } };
  const count = await db.crmTask.count({ where });
  const rows = count ? await db.crmTask.findMany({ where, orderBy: [{ dueDate: "asc" }, { id: "asc" }], take, select: TASK_SELECT }) : [];
  const items = rows.map((t) => {
    const due = dayOf(t.dueDate!);
    const late = lateBy(due, today, "overdue", "due");
    return item("CRM_OVERDUE", t.id, {
      severity: "CRITICAL", title: t.subject,
      detail: joinParts([late.text, t.assignedTo?.name ?? "Unassigned", `${priorityLabel(t.priority)} priority`, taskAbout(t)]),
      href: `/crm/tasks/${t.id}`, count: 1, amount: null, date: due, days: late.days,
    });
  });
  return { count, bySeverity: only("CRITICAL", count), amount: null, href: ACTION_SECTIONS.CRM_OVERDUE.href, items };
};

/* ───────────────────────── CRITICAL: receivables over 90 days ───────────────────────── */

const receivables90: Loader = async (ctx) => {
  const role = ctx.user.role;
  const aging = await agingFor(ctx, "CUSTOMER");
  // Net of the party's credits (money on account, advances, credit notes): a customer whose credits
  // cover the old dues raises nothing, and the amounts match the top list's "over 90 days".
  const rows = criticalReceivables(aging.rows)
    .sort((a, b) => b.amount - a.amount || b.row.age - a.row.age || a.row.number.localeCompare(b.row.number));
  const amount = r2(rows.reduce((s, r) => s + r.amount, 0));
  const items = rows.slice(0, ctx.take).map(({ row: r, amount: due }: { row: LedgerAgingRow; amount: number }) => {
    const basis = r.dueDate ?? r.date;
    const day = dayOf(basis);
    const netted = due < r.outstanding - MONEY_EPS;
    return item("RECEIVABLES_90", r.key, {
      severity: "CRITICAL",
      title: `${r.number} · ${r.party}`,
      detail: joinParts([
        `${plural(r.age, "day")} past ${r.dueDate ? "the due date" : "the document date"} (${ddmmyyyy(day)})`, AGING_KIND_LABELS[r.kind],
        netted ? `${fmtMoney(due)} due after credits on account (${fmtMoney(r.outstanding)} open)` : `${fmtMoney(r.outstanding)} outstanding`,
      ]),
      // An aging row may link a register the caller cannot open (a debit note: /credit-notes).
      href: safeHref(role, r.href, partyHref(role, r.partyId, "CUSTOMER")), count: 1, amount: due, date: day, days: r.age,
    });
  });
  return {
    count: rows.length, bySeverity: only("CRITICAL", rows.length), amount: rows.length ? amount : null,
    href: can(role, "reports", "read") ? "/reports/receivables-aging" : ACTION_SECTIONS.RECEIVABLES_90.href, items,
  };
};

/* ───────────────────────── CRITICAL / HIGH: books lock at FY end ───────────────────────── */

const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const fyWindow = (r: FyRange) => ({ label: r.label, from: isoOf(r.from), to: isoOf(r.to) });

const booksLock: Loader = async ({ db, today }) => {
  const meta = ACTION_SECTIONS.BOOKS_LOCK;
  const controls = await getControls(db);
  if (controls.companyId === null) return nothing(meta);
  const start = controls.fyStartMonth;
  const startYear = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) >= start ? 0 : 1);
  const current = fyRange(fyLabel(startYear, start), start);
  const previous = fyRange(fyLabel(startYear - 1, start), start);
  const lockedUntil = controls.booksLockedUntil ? istDayOf(controls.booksLockedUntil) : null;
  // An FY with no entries has nothing to protect: no reminder for a company that started later. The
  // lock guards ledger and stock postings, so either counts (cancelled journals do not).
  const inPrevious = { gte: previous.from, lt: previous.toExclusive };
  const previousHasEntries = !(lockedUntil && lockedUntil >= isoOf(previous.to))
    && ((await db.journalEntry.count({ where: { date: inPrevious, status: { not: "CANCELLED" } } })) > 0
      || (await db.stockLedger.count({ where: { date: inPrevious } })) > 0);
  const reminder = booksLockReminder({ today, lockedUntil, previous: fyWindow(previous), current: fyWindow(current), previousHasEntries });
  if (!reminder) return nothing(meta);
  return {
    count: 1, bySeverity: only(reminder.severity, 1), amount: null, href: meta.href,
    items: [item("BOOKS_LOCK", reminder.fy, {
      severity: reminder.severity, title: reminder.title, detail: reminder.detail, href: meta.href,
      count: 1, amount: null, date: reminder.date, days: reminder.days,
    })],
  };
};

/* ───────────────────────── CRITICAL / HIGH: service SLA ───────────────────────── */

/** AT_RISK starts at most 4 h before the SLA (slaStatus: min(25 % of the window, 240 min)). */
const SLA_RISK_HORIZON_MS = 4 * 3_600_000;

const serviceSla: Loader = async ({ db, user, now, take }) => {
  // Read-only roles see the calls assigned to them (the service-calls list opens on "mine" for them too).
  const mine = !can(user.role, "service-calls", "write");
  const where: Prisma.ServiceCallWhereInput = {
    status: { notIn: ["RESOLVED", "CLOSED", "CANCELLED"] },
    slaDueAt: { not: null, lte: new Date(now.getTime() + SLA_RISK_HORIZON_MS) },
    ...(mine ? { assignedToId: user.id } : {}),
  };
  const rows = await db.serviceCall.findMany({
    where, orderBy: [{ slaDueAt: "asc" }, { id: "asc" }], take: 5000,
    select: {
      id: true, number: true, status: true, priority: true, slaDueAt: true, resolvedAt: true, issue: true,
      party: { select: { name: true } }, assignedTo: { select: { name: true } },
    },
  });
  const bySeverity = emptySeverityCounts();
  const listed: ActionItem[] = [];
  for (const c of rows) {
    const sla = slaStatus(c, now);
    const severity = slaSeverity(sla.state);
    if (!severity) continue;
    bySeverity[severity] += 1;
    const due = c.slaDueAt!;
    listed.push(item("SERVICE_SLA", c.id, {
      severity, title: `${c.number} · ${c.party.name}`,
      detail: joinParts([sla.label, `${priorityLabel(c.priority)} priority`, c.assignedTo?.name ?? "Unassigned", c.issue.length > 80 ? `${c.issue.slice(0, 77)}…` : c.issue]),
      href: `/service-calls/${c.id}`, count: 1, amount: null, date: dayOf(due),
      days: Math.floor(Math.abs(now.getTime() - due.getTime()) / DAY),
    }));
  }
  // Breached calls first (longest overdue first), then the ones about to breach (least time left first).
  const items = sortActionItems(listed).slice(0, take);
  // The "SLA overdue" view lists breached calls only: with nothing breached, open the active calls.
  return {
    count: bySeverity.CRITICAL + bySeverity.HIGH, bySeverity, amount: null,
    href: mine ? "/service-calls?view=mine" : bySeverity.CRITICAL ? "/service-calls?view=overdue" : "/service-calls?view=open", items,
  };
};

/* ───────────────────────── HIGH: unassigned CRM tasks ───────────────────────── */

const crmUnassigned: Loader = async ({ db, todayDate, today, take }) => {
  // Overdue ones are already listed (critical) under CRM_OVERDUE: each task is counted once.
  const where: Prisma.CrmTaskWhereInput = {
    status: { in: [...OPEN_TASK_STATUSES] }, assignedToId: null,
    OR: [{ dueDate: null }, { dueDate: { gte: todayDate } }],
  };
  const count = await db.crmTask.count({ where });
  const rows = count
    ? await db.crmTask.findMany({ where, orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { id: "asc" }], take, select: TASK_SELECT })
    : [];
  const items = rows.map((t) => {
    const due = t.dueDate ? dayOf(t.dueDate) : null;
    const left = due ? daysBetweenDays(today, due) : null;
    return item("CRM_UNASSIGNED", t.id, {
      severity: "HIGH", title: t.subject,
      detail: joinParts([
        due ? (left === 0 ? `Due today (${ddmmyyyy(due)})` : `Due in ${plural(left ?? 0, "day")} (${ddmmyyyy(due)})`) : "No due date",
        `${priorityLabel(t.priority)} priority`, taskAbout(t),
      ]),
      href: `/crm/tasks/${t.id}`, count: 1, amount: null, date: due, days: left,
    });
  });
  return { count, bySeverity: only("HIGH", count), amount: null, href: ACTION_SECTIONS.CRM_UNASSIGNED.href, items };
};

/* ───────────────────────── HIGH: quality checks pending ───────────────────────── */

/** A pending check that its source still waits for (as the approvals inbox lists them). */
const QC_PENDING_LIVE: Prisma.QualityCheckWhereInput = {
  AND: [
    { result: "PENDING" },
    { OR: [{ grnId: null }, { grn: { is: { status: "PENDING" } } }] },
    { OR: [{ dispatchId: null }, { dispatch: { is: { status: "DRAFT" } } }] },
    { OR: [{ productionBatchId: null }, { productionBatch: { is: { status: { not: "CANCELLED" } } } }] },
    { OR: [{ jobcardId: null }, { jobcard: { is: { status: { not: "CANCELLED" } } } }] },
  ],
};
/** A decided gate check whose disposition (stock move) is not posted yet. */
const QC_DISPOSITION_PENDING: Prisma.QualityCheckWhereInput = {
  AND: [
    { OR: [{ autoCreated: true }, { stage: { not: null } }] },
    { result: { not: "PENDING" } },
    { dispositionPostedAt: null },
    { OR: [{ grnId: null }, { grn: { is: { status: { notIn: ["REJECTED", "CANCELLED"] } } } }] },
    { OR: [{ dispatchId: null }, { dispatch: { is: { status: { not: "CANCELLED" } } } }] },
    { OR: [{ productionBatchId: null }, { productionBatch: { is: { status: { not: "CANCELLED" } } } }] },
  ],
};

const qcPending: Loader = async ({ db, user, today, take }) => {
  const scope = await qualityWhereForUser(user, db);
  const pendingWhere: Prisma.QualityCheckWhereInput = { AND: [scope, QC_PENDING_LIVE] };
  const dispositionWhere: Prisma.QualityCheckWhereInput = { AND: [scope, QC_DISPOSITION_PENDING] };
  const pending = await db.qualityCheck.count({ where: pendingWhere });
  const disposition = await db.qualityCheck.count({ where: dispositionWhere });
  const count = pending + disposition;
  const rows = count
    ? await db.qualityCheck.findMany({
      where: { AND: [scope, { OR: [QC_PENDING_LIVE, QC_DISPOSITION_PENDING] }] },
      orderBy: [{ date: "asc" }, { id: "asc" }], take,
      select: {
        id: true, number: true, date: true, refType: true, refNo: true, result: true, stage: true, inspector: true,
        inspectionStartedAt: true, dispositionPostedAt: true, rejectDisposition: true, autoCreated: true, decidedAt: true,
      },
    })
    : [];
  const items = rows.map((q) => {
    const derived = qcDerivedStatus(q);
    const since = dayOf(q.result === "PENDING" ? q.date : q.decidedAt ?? q.date);
    const days = Math.max(0, daysBetweenDays(since, today));
    return item("QC_PENDING", q.id, {
      severity: "HIGH", title: `${q.number} · ${q.refType} ${q.refNo}`,
      detail: joinParts([
        QC_DERIVED_LABELS[derived], isQualityStage(q.stage) ? STAGE_LABELS[q.stage] : null,
        derived === "DISPOSITION_PENDING" ? "decided, stock move not posted" : `waiting ${plural(days, "day")}`,
        q.inspector ? `Inspector ${q.inspector}` : null,
      ]),
      href: `/quality/${q.id}`, count: 1, amount: null, date: since, days,
    });
  });
  return {
    count, bySeverity: only("HIGH", count), amount: null,
    href: disposition ? ACTION_SECTIONS.QC_PENDING.href : "/quality?result=PENDING", items,
  };
};

/* ───────────────────────── HIGH: material shortages ───────────────────────── */

const mrShortages: Loader = async ({ db, user, today, take }) => {
  const scope = await materialRequirementWhereForUser(user, db);
  const where: Prisma.MaterialRequirementWhereInput = {
    AND: [scope, { status: { in: [...OPEN_MR_STATUSES] } }, { lines: { some: { shortQty: { gt: 0 } } } }],
  };
  const count = await db.materialRequirement.count({ where });
  const rows = count
    ? await db.materialRequirement.findMany({
      where, orderBy: [{ date: "asc" }, { id: "asc" }], take,
      select: {
        id: true, number: true, date: true, status: true,
        jobcard: { select: { number: true } }, project: { select: { code: true } },
        lines: {
          where: { shortQty: { gt: 0 } }, orderBy: { id: "asc" },
          select: { shortQty: true, requisitionLineId: true, item: { select: { code: true, uom: { select: { code: true } } } } },
        },
      },
    })
    : [];
  const items = rows.map((mr) => {
    const lines = mr.lines.filter((l) => num(l.shortQty) > QTY_EPS);
    const noIndent = lines.filter((l) => l.requisitionLineId === null).length;
    const sample = lines.slice(0, 3).map((l) => `${l.item.code} ${fmtQty(num(l.shortQty))}${l.item.uom?.code ? ` ${l.item.uom.code}` : ""}`).join(", ");
    const day = dayOf(mr.date);
    const days = Math.max(0, daysBetweenDays(day, today));
    return item("MR_SHORTAGES", mr.id, {
      severity: "HIGH", title: `${mr.number} · ${plural(lines.length, "item")} short`,
      detail: joinParts([
        `${sample}${lines.length > 3 ? ` +${lines.length - 3} more` : ""}`,
        noIndent ? `${noIndent} without an indent` : "indents raised",
        mr.jobcard ? `Jobcard ${mr.jobcard.number}` : null, mr.project ? `Project ${mr.project.code}` : null,
        `open ${plural(days, "day")}`,
      ]),
      href: `/material-requirements/${mr.id}`, count: 1, amount: null, date: day, days,
    });
  });
  return { count, bySeverity: only("HIGH", count), amount: null, href: ACTION_SECTIONS.MR_SHORTAGES.href, items };
};

/* ───────────────────────── HIGH: approvals waiting ───────────────────────── */

const approvals: Loader = async ({ db, user, now, take }) => {
  // Quality checks are listed under QC_PENDING (every approvals reader can read quality).
  const kinds = APPROVAL_KINDS.filter((k) => k !== "QUALITY_CHECK");
  const counts = await approvalCounts(user, db, { kinds, now });
  const items = counts.sections.slice(0, take).map((s) => item("APPROVALS", s.kind, {
    severity: "HIGH", title: s.label, detail: `${s.count} waiting for your decision`,
    href: s.href, count: s.count, amount: null, date: null, days: null,
  }));
  return { count: counts.total, bySeverity: only("HIGH", counts.total), amount: null, href: ACTION_SECTIONS.APPROVALS.href, items };
};

/* ───────────────────────── HIGH / MEDIUM: e-way bills ───────────────────────── */

function ewbSample(rows: EwbAttentionRow[]): string {
  const shown = rows.slice(0, 2).map((r) => `${r.ewbNo || r.number} (${r.docLabel})`).join(", ");
  return rows.length > 2 ? `${shown} +${rows.length - 2} more` : shown;
}

const ewayBills: Loader = async ({ db, now, take }) => {
  const href = ACTION_SECTIONS.EWAY_BILLS.href;
  const a = await ewbAttention(now, db);
  const missingSample = a.missing.slice(0, 2).map((m) => `${m.no} (${m.partyName})`).join(", ");
  const parts: { id: string; severity: ActionSeverity; count: number; title: string; detail: string }[] = [
    {
      id: "EXPIRED_IN_TRANSIT", severity: "HIGH", count: a.expiredInTransit.length, title: "E-way bills expired in transit",
      detail: joinParts([ewbSample(a.expiredInTransit), "extend them or mark the goods delivered"]),
    },
    {
      id: "MISSING", severity: "HIGH", count: a.counts.missing, title: "Documents without an e-way bill",
      detail: joinParts([missingSample && `${missingSample}${a.counts.missing > 2 ? ` +${a.counts.missing - 2} more` : ""}`, "last 30 days, above the e-way bill limit"]),
    },
    {
      id: "EXPIRING", severity: "MEDIUM", count: a.expiring.length, title: "E-way bills expiring within 24 hours",
      detail: joinParts([ewbSample(a.expiring), "extension opens 8 hours before expiry"]),
    },
    {
      id: "DRAFT", severity: "MEDIUM", count: a.counts.draft, title: "Draft e-way bills not generated",
      detail: "Generate them on the e-way bill portal and record the EWB number",
    },
  ];
  const bySeverity = emptySeverityCounts();
  const items: ActionItem[] = [];
  for (const p of parts) {
    if (p.count <= 0) continue;
    bySeverity[p.severity] += p.count;
    items.push(item("EWAY_BILLS", p.id, { severity: p.severity, title: p.title, detail: p.detail, href, count: p.count, amount: null, date: null, days: null }));
  }
  return { count: bySeverity.HIGH + bySeverity.MEDIUM, bySeverity, amount: null, href, items: items.slice(0, take) };
};

/* ───────────────────────── MEDIUM: jobwork past expected return ───────────────────────── */

/** Vendor work orders still out with the vendor (as the manufacturing dashboard counts them). */
const VWO_OUT = ["ISSUED", "IN_PROGRESS", "SUBMITTED"] as const;

type OutRow = { key: string; number: string; party: string; due: Date; kind: string; href: string };

const jobworkOverdue: Loader = async ({ db, user, todayDate, today, take }) => {
  const role = user.role;
  const rows: OutRow[] = [];
  let count = 0;
  const pastDue = { expectedReturnDate: { lt: todayDate } };
  if (can(role, "jobwork", "read")) {
    const where: Prisma.JobworkChallanWhereInput = { status: { in: ["ISSUED", "PARTIAL_RECEIVED"] }, ...pastDue };
    count += await db.jobworkChallan.count({ where });
    for (const r of await db.jobworkChallan.findMany({
      where, orderBy: [{ expectedReturnDate: "asc" }, { id: "asc" }], take,
      select: { id: true, number: true, status: true, expectedReturnDate: true, party: { select: { name: true } } },
    })) {
      rows.push({
        key: `JW:${r.id}`, number: r.number, party: r.party.name, due: r.expectedReturnDate!, href: `/jobwork/${r.id}`,
        kind: r.status === "PARTIAL_RECEIVED" ? "Jobwork challan, partly received" : "Jobwork challan",
      });
    }
  }
  if (role !== "VENDOR" && can(role, "vendor-work-orders", "read")) {
    const scope = await vendorWorkOrderWhereForUser(user);
    const where: Prisma.VendorWorkOrderWhereInput = { AND: [scope, { status: { in: [...VWO_OUT] } }, pastDue] };
    count += await db.vendorWorkOrder.count({ where });
    for (const r of await db.vendorWorkOrder.findMany({
      where, orderBy: [{ expectedReturnDate: "asc" }, { id: "asc" }], take,
      select: { id: true, number: true, status: true, expectedReturnDate: true, party: { select: { name: true } }, jobcard: { select: { number: true } } },
    })) {
      rows.push({
        key: `VWO:${r.id}`, number: r.number, party: r.party.name, due: r.expectedReturnDate!, href: `/vendor-work-orders/${r.id}`,
        kind: joinParts([r.status === "SUBMITTED" ? "Vendor work order, submitted by the vendor" : "Vendor work order", r.jobcard ? `Jobcard ${r.jobcard.number}` : null]),
      });
    }
  }
  if (can(role, "delivery-challans", "read")) {
    const where: Prisma.DeliveryChallanWhereInput = { challanType: "RETURNABLE", status: { in: ["ISSUED", "PARTIALLY_RETURNED"] }, ...pastDue };
    count += await db.deliveryChallan.count({ where });
    for (const r of await db.deliveryChallan.findMany({
      where, orderBy: [{ expectedReturnDate: "asc" }, { id: "asc" }], take,
      select: { id: true, number: true, status: true, purpose: true, expectedReturnDate: true, party: { select: { name: true } } },
    })) {
      rows.push({
        key: `DLC:${r.id}`, number: r.number, party: r.party.name, due: r.expectedReturnDate!, href: `/delivery-challans/${r.id}`,
        kind: `Returnable challan (${purposeLabel(r.purpose).toLowerCase()})${r.status === "PARTIALLY_RETURNED" ? ", partly returned" : ""}`,
      });
    }
  }
  rows.sort((a, b) => a.due.getTime() - b.due.getTime() || a.number.localeCompare(b.number));
  const items = rows.slice(0, take).map((r) => {
    const due = dayOf(r.due);
    const late = lateBy(due, today, "past the expected return");
    return item("JOBWORK_OVERDUE", r.key, {
      severity: "MEDIUM", title: `${r.number} · ${r.party}`, detail: joinParts([r.kind, late.text]),
      href: r.href, count: 1, amount: null, date: due, days: late.days,
    });
  });
  const href = can(role, "delivery-challans", "read") ? "/delivery-challans"
    : can(role, "vendor-work-orders", "read") ? "/vendor-work-orders" : "/jobwork";
  return { count, bySeverity: only("MEDIUM", count), amount: null, href, items };
};

/* ───────────────────────── MEDIUM: items to reorder ───────────────────────── */

/** How far the available quantity is from the minimum level (lower = more urgent). */
const coverage = (r: PlanningRow) => (r.minStock > 0 ? r.atp / r.minStock : r.atp < 0 ? -1 : 0);

const reorder: Loader = async ({ db, user, now, take }) => {
  const role = user.role;
  const plan = await inventoryPlanning({ reorderOnly: true }, db, now);
  const rows = plan.rows.filter((r) => r.toOrder > QTY_EPS).sort((a, b) => coverage(a) - coverage(b) || a.code.localeCompare(b.code));
  const items = rows.slice(0, take).map((r) => {
    const uom = r.uom ? ` ${r.uom}` : "";
    return item("REORDER", r.itemId, {
      severity: "MEDIUM", title: `${r.code} · ${r.name}`,
      detail: joinParts([
        `Available ${fmtQty(r.atp)}${uom}`, `minimum ${fmtQty(r.minStock)}${uom}`, `order ${fmtQty(r.toOrder)}${uom}`,
        r.onOrder > QTY_EPS || r.openIndent > QTY_EPS ? `${fmtQty(r.onOrder + r.openIndent)}${uom} already on order / indented` : null,
        r.preferredVendor ? `from ${r.preferredVendor}` : null,
      ]),
      href: `/items/${r.itemId}`, count: 1, amount: null, date: null, days: null,
    });
  });
  const href = can(role, "reports", "read") ? "/reports/inventory-planning?reorder=REORDER"
    : can(role, "purchase-orders", "read") ? "/purchase-suggestions" : ACTION_SECTIONS.REORDER.href;
  return { count: rows.length, bySeverity: only("MEDIUM", rows.length), amount: null, href, items };
};

/* ───────────────────────── MEDIUM: dispatched, not billed ───────────────────────── */

const unbilledDispatch: Loader = async ({ db, user, take }) => {
  const role = user.role;
  const report = await dispatchUnbilledReport(db);
  type Group = { id: number; number: string; party: string; date: string; ageDays: number; unbilled: number; value: number; onDrafts: number; drafts: Set<string> };
  const groups = new Map<number, Group>();
  for (const r of report.rows) {
    let g = groups.get(r.dispatchId);
    if (!g) {
      g = { id: r.dispatchId, number: r.dispatchNumber, party: r.partyName, date: r.date, ageDays: r.ageDays, unbilled: 0, value: 0, onDrafts: 0, drafts: new Set() };
      groups.set(r.dispatchId, g);
    }
    g.unbilled += r.unbilled;
    g.value += r.unbilledValue;
    g.onDrafts += r.onDrafts;
    for (const d of r.draftNumbers.split(",").map((s) => s.trim()).filter(Boolean)) g.drafts.add(d);
  }
  const list = [...groups.values()]
    .filter((g) => g.unbilled > QTY_EPS || g.onDrafts > QTY_EPS)
    .sort((a, b) => b.ageDays - a.ageDays || a.number.localeCompare(b.number));
  const amount = r2(list.reduce((s, g) => s + g.value, 0));
  const items = list.slice(0, take).map((g) => item("UNBILLED_DISPATCH", g.id, {
    severity: "MEDIUM", title: `${g.number} · ${g.party}`,
    detail: joinParts([
      `Dispatched ${ddmmyyyy(g.date)}, ${plural(g.ageDays, "day")} ago`,
      g.unbilled > QTY_EPS ? `${fmtMoney(r2(g.value))} not billed` : null,
      g.drafts.size ? `draft invoice ${[...g.drafts].join(", ")} not issued` : null,
    ]),
    href: `/dispatch/${g.id}`, count: 1, amount: g.value > MONEY_EPS ? r2(g.value) : null, date: g.date, days: g.ageDays,
  }));
  return {
    count: list.length, bySeverity: only("MEDIUM", list.length), amount: list.length ? amount : null,
    href: can(role, "reports", "read") ? "/reports/dispatch-unbilled" : ACTION_SECTIONS.UNBILLED_DISPATCH.href, items,
  };
};

/* ───────────────────────── registry ───────────────────────── */

const LOADERS: Record<ActionSectionKey, Loader> = {
  CRM_OVERDUE: crmOverdue,
  RECEIVABLES_90: receivables90,
  BOOKS_LOCK: booksLock,
  SERVICE_SLA: serviceSla,
  CRM_UNASSIGNED: crmUnassigned,
  QC_PENDING: qcPending,
  MR_SHORTAGES: mrShortages,
  APPROVALS: approvals,
  EWAY_BILLS: ewayBills,
  JOBWORK_OVERDUE: jobworkOverdue,
  REORDER: reorder,
  UNBILLED_DISPATCH: unbilledDispatch,
};

function toSection(meta: ActionSectionMeta, loaded: Loaded, role: string, error?: string): ActionSection {
  // Every link must open for the caller: a link into a module they cannot read falls back to the section's list.
  const href = safeHref(role, loaded.href, meta.href);
  const items = sortActionItems(loaded.items).map((i) => ({ ...i, href: safeHref(role, i.href, href) }));
  return {
    key: meta.key, label: meta.label, slug: meta.slug, description: meta.description,
    severity: topSeverity(loaded.bySeverity, meta.severity),
    count: loaded.count, bySeverity: loaded.bySeverity, amount: loaded.amount, href, items,
    truncated: loaded.count > items.reduce((s, i) => s + i.count, 0),
    ...(error ? { error } : {}),
  };
}

/* ───────────────────────── top receivables / payables ───────────────────────── */

async function topList(ctx: Ctx, side: "CUSTOMER" | "SUPPLIER"): Promise<TopPartyList> {
  const role = ctx.user.role;
  const reports = can(role, "reports", "read");
  const label = side === "CUSTOMER" ? "Top receivables" : "Top payables";
  const href = side === "CUSTOMER" ? (reports ? "/reports/receivables-aging" : "/invoices") : (reports ? "/reports/payables-aging" : "/vendor-bills");
  try {
    const aging = await agingFor(ctx, side);
    const byParty = new Map<number, TopParty & { overdueGross: number; over90Gross: number }>();
    for (const r of aging.rows) {
      let p = byParty.get(r.partyId);
      if (!p) {
        p = {
          partyId: r.partyId, party: r.party, outstanding: 0, overdue: 0, over90: 0, oldestDays: 0, documents: 0,
          href: partyHref(role, r.partyId, side), overdueGross: 0, over90Gross: 0,
        };
        byParty.set(r.partyId, p);
      }
      p.outstanding += r.outstanding;
      if (r.outstanding > MONEY_EPS) {
        p.documents += 1;
        if (r.overdue) {
          p.overdueGross += r.outstanding;
          p.oldestDays = Math.max(p.oldestDays, r.age);
          if (r.age > RECEIVABLE_CRITICAL_DAYS) p.over90Gross += r.outstanding;
        }
      }
    }
    const positive: TopParty[] = [];
    for (const p of byParty.values()) {
      const outstanding = r2(p.outstanding);
      if (outstanding <= MONEY_EPS) continue;
      // Credits on account (advances, receipts not applied) reduce what is really due: overdue never exceeds the balance.
      const overdue = r2(Math.min(p.overdueGross, outstanding));
      positive.push({
        partyId: p.partyId, party: p.party, outstanding, overdue, over90: r2(Math.min(p.over90Gross, overdue)),
        oldestDays: overdue > MONEY_EPS ? p.oldestDays : 0, documents: p.documents, href: p.href,
      });
    }
    return {
      side, label, asOf: aging.asOf, parties: rankTopParties(positive), partyCount: positive.length,
      outstanding: r2(positive.reduce((s, p) => s + p.outstanding, 0)), overdue: r2(positive.reduce((s, p) => s + p.overdue, 0)), href,
    };
  } catch (error) {
    console.error(`[actionCenter] ${label} could not be loaded:`, error);
    return {
      side, label, asOf: ctx.today, parties: [], partyCount: 0, outstanding: 0, overdue: 0, href,
      error: error instanceof HttpError ? error.message : "This list could not be loaded — try again",
    };
  }
}

/* ───────────────────────── entry points ───────────────────────── */

/**
 * The action centre of `user`: every section they may read (and asked for), empty ones included,
 * the flat item list by severity, and the top receivables / payables when they may read them.
 */
export async function actionCenter(user: SessionUser, db: DbClient = prisma, opts: ActionCenterOptions = {}): Promise<ActionCenter> {
  const now = opts.now ?? new Date();
  const asked = Number(opts.take);
  const take = Number.isFinite(asked) && asked >= 1 ? Math.min(ACTION_CENTER_MAX_TAKE, Math.floor(asked)) : ACTION_CENTER_DEFAULT_TAKE;
  const ctx: Ctx = { user, db, now, today: todayISO(now), todayDate: businessDay(now), take, aging: {} };
  const wanted = opts.sections?.length ? ACTION_SECTION_KEYS.filter((k) => opts.sections!.includes(k)) : [...ACTION_SECTION_KEYS];
  const sections: ActionSection[] = [];
  for (const key of wanted) {
    if (!sectionAllowed(user.role, key)) continue;
    const meta = ACTION_SECTIONS[key];
    try {
      sections.push(toSection(meta, await LOADERS[key](ctx), user.role));
    } catch (error) {
      // One broken source must not hide the rest of the centre.
      console.error(`[actionCenter] ${key} could not be loaded:`, error);
      sections.push(toSection(meta, nothing(meta), user.role, error instanceof HttpError ? error.message : "This section could not be loaded — try again"));
    }
  }
  const lists = opts.lists !== false;
  const receivables = lists && topListAllowed(user.role, "CUSTOMER") ? await topList(ctx, "CUSTOMER") : null;
  const payables = lists && topListAllowed(user.role, "SUPPLIER") ? await topList(ctx, "SUPPLIER") : null;
  const counts = emptySeverityCounts();
  for (const s of sections) for (const sev of Object.keys(counts) as ActionSeverity[]) counts[sev] += s.bySeverity[sev];
  return {
    generatedAt: now.toISOString(),
    asOf: ctx.today,
    total: counts.CRITICAL + counts.HIGH + counts.MEDIUM,
    counts,
    sections,
    items: sortActionItems(sections.flatMap((s) => s.items)),
    receivables,
    payables,
  };
}

/** `?section=` of GET /action-center: keys or slugs, comma separated; 422 on an unknown one. */
export function parseActionSections(raw: string | null | undefined): ActionSectionKey[] | undefined {
  const { keys, unknown } = parseSectionList(raw);
  if (unknown.length) {
    throw new HttpError(`Unknown action centre section "${unknown[0]}" — use one of ${ACTION_SECTION_KEYS.map((k) => ACTION_SECTIONS[k].slug).join(", ")}`, 422);
  }
  return keys;
}

const querySchema = z.object({
  section: z.string().max(400).optional(),
  take: z.coerce.number().int().min(1).max(ACTION_CENTER_MAX_TAKE).optional(),
  lists: z.enum(["0", "1", "false", "true"]).optional(),
});

/** GET /action-center?section=&take=&lists= */
export async function getActionCenter(params: URLSearchParams, user: SessionUser): Promise<Response> {
  try {
    const raw = Object.fromEntries(params.entries());
    const parsed = querySchema.safeParse({ section: raw.section || undefined, take: raw.take || undefined, lists: raw.lists || undefined });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return Response.json({ error: `${issue?.path.join(".") || "query"}: ${issue?.message ?? "invalid"}` }, { status: 422 });
    }
    const sections = parseActionSections(parsed.data.section);
    const lists = parsed.data.lists === undefined ? true : parsed.data.lists === "1" || parsed.data.lists === "true";
    return ok(await actionCenter(user, prisma, { sections, take: parsed.data.take, lists }));
  } catch (error) {
    return errorResponse(error);
  }
}
