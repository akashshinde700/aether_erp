/**
 * Round 3 · C6 approvalsInbox: the decisions waiting on the caller, in one queue.
 *
 * GET /approval-queue (module approvals read) and the /approvals page list ONLY the items the caller
 * can act on now. Each kind applies the rules of the endpoint that decides it, read fresh from the
 * database (grants and limits, row scopes, company flags), so a listed item is one the caller's click
 * will be allowed to decide:
 *
 *   PURCHASE_ORDER  PENDING_APPROVAL; purchase-orders read + APPROVE_PO; total within the caller's limit
 *                   (min of the personal and the company limit); under poMakerChecker not raised by the
 *                   caller (Admin excepted).        → POST /purchase-orders/:id/approve | reject {reason}
 *   REQUISITION     pendingIndentWhere (row scope, PENDING_APPROVAL, not raised by the caller unless
 *                   Admin); requisitions read + APPROVE_INDENT.  → POST /requisitions/:id/approve | reject {reason}
 *   BOM             UNDER_REVIEW; boms read + APPROVE_BOM; not submitted by the caller (Admin excepted).
 *                                                     → POST /boms/:id/approve {replaceActive?, isActive?} | reject {reason}
 *   WORK_ORDER      only with Company.requireWorkOrderRelease: DRAFT, unreleased jobcards that have
 *                   operations, or none yet and an item with an active routing (Release applies it
 *                   first); jobcards read + RELEASE_WO; jobcard row scope.  → POST /jobcards/:id/release
 *                   A jobcard the release would refuse for a fixed reason (no schedule under
 *                   releaseRequiresSchedule, BOM not approved under requireBomApproval, project not
 *                   executable) is listed as Blocked, with the reason and no button. The BOM approval
 *                   applies the same project gate (approve withheld, send back kept).
 *   QUALITY_CHECK   PENDING checks (gate and legacy manual ones) whose source is still open, and decided
 *                   gate checks whose disposition is not posted; quality write + QC_SIGNOFF; quality row
 *                   scope; never the operator who did the work (assertCanSignOff).
 *                                                     → POST /quality/:id/result {result} | /quality/:id/disposition
 *                   Quick pass / fail (all or nothing) only for free-form gate checks with an inspected
 *                   quantity; a partial dispatch verdict is settled on the dispatch inspection instead.
 *   STOCK_ENTRY     stockEntriesAwaitingApproval (module B4: PENDING_APPROVAL, APPROVE_STOCK_ENTRY, not own
 *                   unless Admin).                    → POST /stock-entries/:id/approve | reject {reason}
 *   PROJECT         derived stage PENDING_APPROVAL (projectStage: submitted and not decided since);
 *                   pm read + APPROVE_PROJECT; not submitted by the caller (Admin excepted).
 *                                                     → POST /pm-projects/:id/approve | reject {reason}
 *   HSN             open HSN tasks with a proposed code; HSN approvers only (Admin or canApproveHsn,
 *                   DB-fresh).                        → POST /hsn-approvals/:id/approve | close
 *   TIMESHEET       SUBMITTED hours the caller may decide (round-2 pm approvalQueue: Admin / Manager or the
 *                   project manager, never their own). → POST /timesheets/approve {ids} | reject {ids, reason}
 *
 * The queue is read only: it never changes data. The buttons call the endpoints above, which check
 * everything again (status claims, grants, limits). `approvalCounts(user, db)` gives the per-kind
 * counts for the action centre (module C9). A section that fails to load is reported with `error`
 * and the others are still returned.
 */
import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError } from "@/lib/api";
import { can } from "@/lib/permissions";
import { checkGrant, hasGrant } from "@/lib/grants";
import { getControls, type Controls } from "@/lib/controls";
import { fmtDate, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { hsnApproverGate, jobcardWhereForUser } from "@/lib/scoping";
import { QC_DERIVED_LABELS, isGateCheck, qcDerivedStatus } from "@/lib/qcGate/meta";
import { qcSourceBranch } from "@/lib/qcGate";
import { projectStage } from "@/lib/projectStageMeta";
import { PROJECT_REASON_MIN } from "@/lib/pm";
import { pendingIndentWhere } from "./requisitions";
import { qualityWhereForUser } from "./qualitySource";
import { stockEntriesAwaitingApproval } from "./stockEntryFlow";
import { approvalQueue as timesheetApprovalGroups, isApprover as isTimesheetApprover } from "./pm";
import type { ReleaseRouting } from "./workOrders";
import {
  APPROVAL_KINDS,
  APPROVAL_KIND_LABELS,
  approvalsHref,
  emptyApprovalCounts,
  isApprovalKind,
  kindForTab,
  type ApprovalAction,
  type ApprovalCounts,
  type ApprovalItem,
  type ApprovalKind,
  type ApprovalQueue,
  type ApprovalSection,
} from "@/components/approvals/meta";

export { APPROVAL_KINDS, APPROVAL_KIND_LABELS, approvalsHref };
export type { ApprovalAction, ApprovalCounts, ApprovalItem, ApprovalKind, ApprovalQueue, ApprovalSection };

/** Items listed per kind (the count is always complete). */
export const APPROVAL_QUEUE_MAX_ITEMS = 200;

const DAY_MS = 86_400_000;
/** Same tolerance as the APPROVE_PO limit check in lib/grants. */
const MONEY_EPS = 0.005;
const QTY_EPS = 0.0005;

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const dec = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type Ctx = {
  user: SessionUser;
  db: DbClient;
  now: Date;
  controls: Controls;
  take: number;
  /** approvalCounts: skip loading the rows where a count query answers. */
  countsOnly: boolean;
};

/** What a collector found: null = the caller holds no right for the kind (no section). */
type Collected = { count: number; items: ApprovalItem[]; poLimit?: number | null } | null;
type Collector = (ctx: Ctx) => Promise<Collected>;

/* ───────────────────────── shared helpers ───────────────────────── */

/** UTC midnight of the IST calendar day of `d` (date-only documents are stored that way). */
const istDayMs = (d: Date) => Date.parse(`${todayISO(d)}T00:00:00.000Z`);

/**
 * When an item started waiting and its age in whole IST calendar days (0 = today). Calendar days,
 * not elapsed 24-hour periods: date-only documents are stored at UTC midnight (05:30 IST), so an
 * elapsed-time age called yesterday's PO "today" before 05:30 and last night's submission "today".
 */
function waited(ctx: Ctx, at: Date | null | undefined): { requestedAt: string; ageDays: number } {
  const when = at && !Number.isNaN(at.getTime()) ? at : ctx.now;
  return { requestedAt: when.toISOString(), ageDays: Math.max(0, Math.round((istDayMs(ctx.now) - istDayMs(when)) / DAY_MS)) };
}

type ProjectGateRow = { code: string; status: string; approvedAt: Date | null; closedAt: Date | null };

/**
 * Why work cannot be booked against a project now (lib/projectGate assertProjectExecutable, as a
 * pure check on a loaded row), or null: cancelled / closed / completed / on hold, and — under
 * Company.requireProjectApproval — not approved yet (legacy ACTIVE projects pass).
 */
function projectBlock(p: ProjectGateRow | null | undefined, controls: Controls): string | null {
  if (!p) return null;
  if (p.status === "CANCELLED") return `Project ${p.code} is cancelled`;
  if (p.closedAt) return `Project ${p.code} is closed`;
  if (p.status === "COMPLETED") return `Project ${p.code} is completed`;
  if (p.status === "ON_HOLD") return `Project ${p.code} is on hold`;
  if (controls.requireProjectApproval && !p.approvedAt && p.status !== "ACTIVE") return `Project ${p.code} is not approved yet`;
  return null;
}

/** Display names of users by id (missing ids are left out). */
async function userNames(db: DbClient, ids: (number | null | undefined)[]): Promise<Map<number, string>> {
  const wanted = [...new Set(ids.filter((x): x is number => typeof x === "number" && x > 0))];
  if (!wanted.length) return new Map();
  const rows = await db.user.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true } });
  return new Map(rows.map((u) => [u.id, u.name]));
}

type AuditMark = { at: Date; userId: number | null; email: string | null };

/**
 * The latest audit row of each record whose action starts with one of `prefixes` ("SUBMIT" for the
 * submission time of POs and indents, "CREATE" for a jobcard's creator).
 */
async function auditMarks(db: DbClient, entity: string, ids: number[], prefixes: string[]): Promise<Map<number, AuditMark>> {
  if (!ids.length) return new Map();
  const rows = await db.auditLog.findMany({
    where: { entity, entityId: { in: ids }, OR: prefixes.map((p) => ({ action: { startsWith: p } })) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { entityId: true, createdAt: true, userId: true, userEmail: true },
  });
  const out = new Map<number, AuditMark>();
  for (const r of rows) if (r.entityId !== null) out.set(r.entityId, { at: r.createdAt, userId: r.userId, email: r.userEmail });
  return out;
}

/** Names for audit actors: by user id, else by e-mail (rows written before round 3 carry no id). */
async function actorNames(db: DbClient, marks: Iterable<AuditMark>): Promise<(m: AuditMark | undefined) => string | null> {
  const list = [...marks];
  const ids = await userNames(db, list.map((m) => m.userId));
  const emails = [...new Set(list.filter((m) => m.userId === null && m.email).map((m) => m.email as string))];
  const byEmail = new Map(
    (emails.length ? await db.user.findMany({ where: { email: { in: emails } }, select: { email: true, name: true } }) : []).map((u) => [u.email, u.name]),
  );
  return (m) => (m ? (m.userId !== null ? ids.get(m.userId) ?? null : (m.email ? byEmail.get(m.email) ?? m.email : null)) : null);
}

const approveAction = (endpoint: string, confirm: string, extra: Partial<ApprovalAction> = {}): ApprovalAction => ({
  kind: "approve", label: "Approve", endpoint, tone: "success", confirm, ...extra,
});

const rejectAction = (
  endpoint: string,
  title: string,
  opts: { key?: string; minLength?: number; message?: string; label?: string; confirmLabel?: string; body?: Record<string, unknown> } = {},
): ApprovalAction => ({
  kind: "reject",
  label: opts.label ?? "Reject",
  endpoint,
  tone: "danger",
  ...(opts.body ? { body: opts.body } : {}),
  reason: {
    key: opts.key ?? "reason",
    title,
    label: "Reason",
    minLength: opts.minLength ?? 3,
    ...(opts.message ? { message: opts.message } : {}),
    confirmLabel: opts.confirmLabel ?? opts.label ?? "Reject",
  },
});

const byWaiting = (a: ApprovalItem, b: ApprovalItem) => a.requestedAt.localeCompare(b.requestedAt) || a.number.localeCompare(b.number);

/* ───────────────────────── purchase orders ───────────────────────── */

const purchaseOrders: Collector = async (ctx) => {
  const { user, db } = ctx;
  if (!can(user.role, "purchase-orders", "read")) return null;
  const grant = await checkGrant(user, "APPROVE_PO", db);
  if (!grant.ok) return null;
  const makerChecker = ctx.controls.poMakerChecker && user.role !== "ADMIN";
  const and: Prisma.PurchaseOrderWhereInput[] = [{ status: "PENDING_APPROVAL" }];
  if (grant.limit !== null) and.push({ total: { lte: grant.limit + MONEY_EPS } });
  if (makerChecker) and.push({ OR: [{ createdById: null }, { createdById: { not: user.id } }] });
  const where: Prisma.PurchaseOrderWhereInput = { AND: and };
  const count = await db.purchaseOrder.count({ where });
  if (ctx.countsOnly || !count) return { count, items: [], poLimit: grant.limit };
  const rows = await db.purchaseOrder.findMany({
    where,
    orderBy: [{ date: "asc" }, { id: "asc" }],
    take: ctx.take,
    select: {
      id: true, number: true, date: true, expectedDate: true, total: true, createdById: true,
      party: { select: { name: true } },
      project: { select: { code: true } },
      _count: { select: { lines: true } },
    },
  });
  const submitted = await auditMarks(db, "PurchaseOrder", rows.map((r) => r.id), ["SUBMIT"]);
  const names = await userNames(db, rows.map((r) => r.createdById));
  const items = rows.map((r): ApprovalItem => {
    const total = r2(Number(r.total));
    const own = r.createdById === user.id;
    const title = [plural(r._count.lines, "line"), r.expectedDate ? `expected ${fmtDate(r.expectedDate)}` : null, r.project ? `project ${r.project.code}` : null]
      .filter(Boolean).join(" · ");
    return {
      key: `PURCHASE_ORDER:${r.id}`, kind: "PURCHASE_ORDER", id: r.id, number: r.number, title,
      party: r.party.name, amount: total, qty: null, uom: null,
      status: "PENDING_APPROVAL", statusLabel: "Pending approval",
      ...waited(ctx, submitted.get(r.id)?.at ?? r.date),
      requester: r.createdById ? names.get(r.createdById) ?? null : null,
      link: `/purchase-orders/${r.id}`,
      approveEndpoint: `/api/purchase-orders/${r.id}/approve`,
      rejectEndpoint: `/api/purchase-orders/${r.id}/reject`,
      actions: [
        approveAction(`/api/purchase-orders/${r.id}/approve`, `Approve ${r.number} (${r.party.name}) for ${fmtMoney(total)}? The supplier can then be sent the order.`),
        rejectAction(`/api/purchase-orders/${r.id}/reject`, `Reject ${r.number}`, { message: "The buyer who raised it sees this reason. A rejected PO is final and gives its indent quantity back." }),
      ],
      notes: own ? ["You raised this purchase order"] : [],
    };
  });
  return { count, items, poLimit: grant.limit };
};

/* ───────────────────────── indents (purchase requisitions) ───────────────────────── */

const requisitions: Collector = async (ctx) => {
  const { user, db } = ctx;
  if (!can(user.role, "requisitions", "read")) return null;
  if (!(await hasGrant(user, "APPROVE_INDENT", db))) return null;
  const where = pendingIndentWhere(user);
  const count = await db.purchaseRequisition.count({ where });
  if (ctx.countsOnly || !count) return { count, items: [] };
  const rows = await db.purchaseRequisition.findMany({
    where,
    orderBy: [{ date: "asc" }, { id: "asc" }],
    take: ctx.take,
    select: {
      id: true, number: true, date: true, requiredBy: true, priority: true, purpose: true, createdAt: true, requestedById: true,
      department: { select: { name: true } },
      requestedBy: { select: { name: true } },
      project: { select: { code: true } },
      jobcard: { select: { number: true } },
      lines: { orderBy: { id: "asc" }, select: { qty: true, estRate: true, item: { select: { code: true } } } },
    },
  });
  const submitted = await auditMarks(db, "PurchaseRequisition", rows.map((r) => r.id), ["SUBMIT"]);
  const items = rows.map((r): ApprovalItem => {
    const priced = r.lines.filter((l) => l.estRate !== null);
    const estimate = priced.length ? r2(priced.reduce((s, l) => s + Number(l.qty) * Number(l.estRate), 0)) : null;
    const head = r.lines.slice(0, 2).map((l) => `${l.item.code} × ${fmtQty(Number(l.qty))}`).join(", ");
    const more = r.lines.length > 2 ? ` +${r.lines.length - 2} more` : "";
    const title = [r.purpose?.trim() || null, `${head}${more}`, r.project ? `project ${r.project.code}` : null, r.jobcard ? `for ${r.jobcard.number}` : null]
      .filter(Boolean).join(" · ");
    const notes: string[] = [];
    if (r.priority === "URGENT" || r.priority === "HIGH") notes.push(`${r.priority === "URGENT" ? "Urgent" : "High"} priority`);
    if (r.requiredBy) notes.push(`Needed by ${fmtDate(r.requiredBy)}`);
    if (estimate !== null && priced.length < r.lines.length) notes.push("Estimate covers only the lines with an estimated rate");
    return {
      key: `REQUISITION:${r.id}`, kind: "REQUISITION", id: r.id, number: r.number, title,
      party: r.department?.name ?? null, amount: estimate, qty: null, uom: null,
      status: "PENDING_APPROVAL", statusLabel: "Pending approval",
      ...waited(ctx, submitted.get(r.id)?.at ?? r.createdAt),
      requester: r.requestedBy?.name ?? null,
      link: `/requisitions/${r.id}`,
      approveEndpoint: `/api/requisitions/${r.id}/approve`,
      rejectEndpoint: `/api/requisitions/${r.id}/reject`,
      actions: [
        approveAction(`/api/requisitions/${r.id}/approve`, `Approve indent ${r.number}? Purchasing can then convert it into purchase orders.`),
        rejectAction(`/api/requisitions/${r.id}/reject`, `Reject indent ${r.number}`, { message: "The requester is notified with this reason." }),
      ],
      notes,
    };
  });
  return { count, items };
};

/* ───────────────────────── BOMs under review ───────────────────────── */

const boms: Collector = async (ctx) => {
  const { user, db } = ctx;
  if (!can(user.role, "boms", "read")) return null;
  if (!(await hasGrant(user, "APPROVE_BOM", db))) return null;
  const where: Prisma.BomWhereInput = {
    status: "UNDER_REVIEW",
    ...(user.role === "ADMIN" ? {} : { OR: [{ submittedById: null }, { submittedById: { not: user.id } }] }),
  };
  const count = await db.bom.count({ where });
  if (ctx.countsOnly || !count) return { count, items: [] };
  const rows = await db.bom.findMany({
    where,
    orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    take: ctx.take,
    select: {
      id: true, code: true, name: true, revision: true, kind: true, submittedAt: true, submittedById: true, updatedAt: true,
      finishedItem: { select: { code: true, name: true, isActive: true, type: true } },
      project: { select: { code: true, status: true, approvedAt: true, closedAt: true } },
      supersedes: { select: { code: true } },
      _count: { select: { items: true } },
    },
  });
  const names = await userNames(db, rows.map((r) => r.submittedById));
  const items = rows.map((r): ApprovalItem => {
    const title = [`${r.name} · rev ${r.revision}`, plural(r._count.items, "component"), r.supersedes ? `replaces ${r.supersedes.code}` : null, r.project ? `project ${r.project.code}` : null]
      .filter(Boolean).join(" · ");
    // approveBom refuses while the finished item is inactive or a service (assertReviewable) and, for
    // a project BOM, while the project is not executable: the approval waits, sending back does not.
    const project = projectBlock(r.project, ctx.controls);
    const item = !r.finishedItem.isActive
      ? `Finished item ${r.finishedItem.code} is inactive — reactivate it to approve the BOM`
      : r.finishedItem.type === "SERVICE" ? `Finished item ${r.finishedItem.code} is a service — a BOM must produce a stocked item` : null;
    const blocked = Boolean(project || item);
    const notes: string[] = [];
    if (r.kind === "PROJECT") notes.push("Project BOM: used only for its project's work orders");
    if (item) notes.push(item);
    if (project) notes.push(`${project} — the BOM can be approved once the project is open and approved (it can still be sent back)`);
    return {
      key: `BOM:${r.id}`, kind: "BOM", id: r.id, number: r.code, title,
      party: `${r.finishedItem.code} — ${r.finishedItem.name}`, amount: null, qty: null, uom: null,
      status: "UNDER_REVIEW", statusLabel: project ? "Waiting for project" : item ? "Blocked" : "Under review",
      ...waited(ctx, r.submittedAt ?? r.updatedAt),
      requester: r.submittedById ? names.get(r.submittedById) ?? null : null,
      link: `/boms/${r.id}`,
      approveEndpoint: `/api/boms/${r.id}/approve`,
      rejectEndpoint: `/api/boms/${r.id}/reject`,
      actions: [
        ...(blocked ? [] : [approveAction(
          `/api/boms/${r.id}/approve`,
          `Approve BOM ${r.code} rev ${r.revision} for ${r.finishedItem.code}? Its standard cost is frozen${r.supersedes ? ` and it replaces ${r.supersedes.code}` : ""}.`,
          {
            onConflict: {
              ACTIVE_BOM_EXISTS: [
                { label: "Approve and make it the active BOM", body: { replaceActive: true }, tone: "success" },
                { label: "Approve as an inactive alternate", body: { isActive: false }, tone: "secondary" },
              ],
            },
          },
        )]),
        rejectAction(`/api/boms/${r.id}/reject`, `Send back BOM ${r.code}`, {
          label: "Send back", message: "The engineer who submitted it sees this reason and can edit and resubmit the BOM.",
        }),
      ],
      notes,
    };
  });
  return { count, items };
};

/* ───────────────────────── work orders waiting for release ───────────────────────── */

/** The round-1 BOM link of a jobcard without bomId: its first "Planned from BOM <code> — " note. */
const BOM_NOTE_RE = /^Planned from BOM (.+?) — /;

/**
 * BOMs of jobcards linked only through their BOM timeline note, by jobcard id — the fallback of
 * workOrders jobcardBom (the release reads the BOM that way), batched for the listed rows.
 */
async function bomsFromNotes(db: DbClient, jobcardIds: number[]): Promise<Map<number, { code: string; status: string }>> {
  const out = new Map<number, { code: string; status: string }>();
  if (!jobcardIds.length) return out;
  const notes = await db.jobcardNote.findMany({
    where: { jobcardId: { in: jobcardIds }, kind: "BOM" },
    orderBy: { id: "asc" },
    select: { jobcardId: true, body: true },
  });
  const seen = new Set<number>();
  const codeOf = new Map<number, string>();
  for (const n of notes) {
    if (seen.has(n.jobcardId)) continue; // jobcardBom reads the first BOM note only
    seen.add(n.jobcardId);
    const code = BOM_NOTE_RE.exec(n.body)?.[1];
    if (code) codeOf.set(n.jobcardId, code);
  }
  const codes = [...new Set(codeOf.values())];
  if (!codes.length) return out;
  const boms = new Map((await db.bom.findMany({ where: { code: { in: codes } }, select: { code: true, status: true } })).map((b) => [b.code, b]));
  for (const [jobcardId, code] of codeOf) {
    const b = boms.get(code);
    if (b) out.set(jobcardId, b);
  }
  return out;
}

const workOrders: Collector = async (ctx) => {
  const { user, db, controls } = ctx;
  if (!controls.requireWorkOrderRelease) return null;
  if (!can(user.role, "jobcards", "read")) return null;
  if (!(await hasGrant(user, "RELEASE_WO", db))) return null;
  const scope = await jobcardWhereForUser(user, db);
  const where: Prisma.JobcardWhereInput = {
    AND: [scope, {
      status: "DRAFT", releasedAt: null,
      // With operations, or none yet and an item with an active routing step: Release then creates the
      // operations from the routing first (logic spec #56, workOrders releaseRouting).
      OR: [{ operations: { some: {} } }, { operations: { none: {} }, item: { routingOperations: { some: { isActive: true } } } }],
    }],
  };
  const count = await db.jobcard.count({ where });
  if (ctx.countsOnly || !count) return { count, items: [] };
  const rows = await db.jobcard.findMany({
    where,
    orderBy: [{ date: "asc" }, { id: "asc" }],
    take: ctx.take,
    select: {
      id: true, number: true, date: true, endDate: true, itemDescription: true, qtyOrdered: true, qtyProduced: true, priority: true,
      item: { select: { code: true, uom: { select: { code: true } } } },
      party: { select: { name: true } },
      project: { select: { code: true, status: true, approvedAt: true, closedAt: true } },
      bom: { select: { code: true, status: true } },
      _count: { select: { operations: true } },
    },
  });
  const unscheduled = controls.releaseRequiresSchedule
    ? new Map((await db.jobcardOperation.groupBy({
      by: ["jobcardId"],
      where: { jobcardId: { in: rows.map((r) => r.id) }, OR: [{ plannedStart: null }, { plannedEnd: null }] },
      _count: { _all: true },
    })).map((g) => [g.jobcardId, g._count._all]))
    : new Map<number, number>();
  const created = await auditMarks(db, "Jobcard", rows.map((r) => r.id), ["CREATE"]);
  const nameOf = await actorNames(db, created.values());
  const notedBoms = await bomsFromNotes(db, rows.filter((r) => !r.bom).map((r) => r.id));
  // Jobcards without operations: what Release does about them for this user (the routing it applies,
  // or why it cannot), exactly as the release endpoint and the Release panel decide it.
  const unrouted = rows.filter((r) => !r._count.operations);
  const wo = unrouted.length ? await import("./workOrders") : null;
  const routings = new Map<number, ReleaseRouting>();
  for (const r of unrouted) routings.set(r.id, await wo!.releaseRoutingFor(db, r.id, user));
  const today = todayISO(ctx.now);
  const items = rows.map((r): ApprovalItem => {
    const bom = r.bom ?? notedBoms.get(r.id) ?? null;
    const toMake = r3(Math.max(0, Number(r.qtyOrdered) - Number(r.qtyProduced)));
    const uom = r.item?.uom?.code ?? null;
    const routing = r._count.operations ? null : routings.get(r.id) ?? null;
    const applies = routing?.kind === "apply" ? routing : null;
    // The release endpoint's deterministic refusals (workOrders releaseBlockers): while one holds, a
    // Release button could only answer 409, so the item waits with the reason instead.
    const blockers: string[] = [];
    if (!r._count.operations && !applies) blockers.push(routing?.kind === "blocked" ? routing.message : wo!.NO_OPERATIONS_MESSAGE);
    const missing = unscheduled.get(r.id) ?? 0;
    if (missing > 0) blockers.push(`${plural(missing, "operation")} not scheduled yet — the release needs planned start and end dates`);
    if (controls.requireBomApproval && bom && bom.status !== "APPROVED") {
      blockers.push(bom.status === "SUPERSEDED"
        ? `BOM ${bom.code} was superseded by a newer revision — plan the work order on the current revision`
        : `BOM ${bom.code} is ${bom.status.toLowerCase().replace(/_/g, " ")} — approve it before releasing`);
    }
    const project = projectBlock(r.project, controls);
    if (project) blockers.push(`${project} — the work order can be released once the project is open and approved`);
    const notes = [...blockers];
    if (r.endDate && todayISO(r.endDate) < today) notes.push(`Was due ${fmtDate(r.endDate)}`);
    if (r.priority === "URGENT" || r.priority === "HIGH") notes.push(`${r.priority === "URGENT" ? "Urgent" : "High"} priority`);
    const operations = r._count.operations
      ? plural(r._count.operations, "operation")
      : applies ? `no operations yet — Release creates ${plural(applies.operations, "operation")} from ${applies.route}` : "no operations";
    const title = [r.itemDescription, operations, bom ? `BOM ${bom.code}` : "no BOM", r.project ? `project ${r.project.code}` : null]
      .filter(Boolean).join(" · ");
    const routingStep = applies ? ` It first creates ${plural(applies.operations, "operation")} from ${applies.route} (${fmtQty(applies.totalHours)} h), with planned dates.` : "";
    const material = bom
      ? ` Its material requirement is built for ${fmtQty(toMake)}${uom ? ` ${uom}` : ""} and free stock is reserved.${controls.releaseRequiresMaterial
        ? " A material shortage stops the release."
        : " A shortage does not stop the release — open the work order afterwards to see what is short."}`
      : " No BOM is linked, so no material is planned for it.";
    return {
      key: `WORK_ORDER:${r.id}`, kind: "WORK_ORDER", id: r.id, number: r.number, title,
      party: r.party?.name ?? (r.item ? r.item.code : null), amount: null, qty: toMake, uom,
      status: blockers.length ? "ON_HOLD" : "DRAFT", statusLabel: blockers.length ? "Blocked" : "Not released",
      ...waited(ctx, created.get(r.id)?.at ?? r.date),
      requester: nameOf(created.get(r.id)),
      link: `/jobcards/${r.id}`,
      approveEndpoint: `/api/jobcards/${r.id}/release`,
      rejectEndpoint: null,
      actions: blockers.length ? [] : [{
        kind: "release", label: "Release", endpoint: `/api/jobcards/${r.id}/release`, tone: "success",
        confirm: `Release work order ${r.number}?${routingStep}${material}`,
      }],
      notes,
    };
  });
  return { count, items };
};

/* ───────────────────────── quality checks ───────────────────────── */

const STAGE_LABELS: Record<string, string> = {
  INCOMING: "Incoming inspection",
  IN_PROCESS: "In-process inspection",
  FINAL: "Final inspection",
  PRE_DISPATCH: "Pre-dispatch inspection",
};
const DISPOSITION_LABELS: Record<string, string> = {
  REWORK: "Rework",
  SCRAP: "Scrap",
  USE_AS_IS: "Use as is",
  RETURN_TO_VENDOR: "Return to vendor",
};

const QC_SELECT = {
  id: true, number: true, date: true, refType: true, refNo: true, result: true, stage: true, autoCreated: true, templateId: true,
  inspectedQty: true, acceptedQty: true, rejectedQty: true, reworkQty: true, scrapQty: true, rejectDisposition: true,
  inspectionStartedAt: true, decidedAt: true, dispositionPostedAt: true,
  grnId: true, grnLineId: true, operationId: true, productionBatchId: true, dispatchId: true, jobcardId: true,
  _count: { select: { lines: true } },
  template: { select: { name: true } },
  grn: { select: { number: true, party: { select: { name: true } } } },
  grnLine: { select: { item: { select: { code: true, uom: { select: { code: true } } } } } },
  productionBatch: { select: { number: true, status: true, item: { select: { code: true, uom: { select: { code: true } } } } } },
  operation: { select: { sequence: true, processName: true } },
  jobcard: { select: { number: true, item: { select: { code: true, uom: { select: { code: true } } } } } },
  dispatch: { select: { number: true, party: { select: { name: true } } } },
} satisfies Prisma.QualityCheckSelect;
type QcRow = Prisma.QualityCheckGetPayload<{ select: typeof QC_SELECT }>;

/** Quality checks the caller may decide now (see the file header). */
async function qualityWhere(ctx: Ctx): Promise<Prisma.QualityCheckWhereInput> {
  const { user, db } = ctx;
  const scope = await qualityWhereForUser(user, db);
  const gate: Prisma.QualityCheckWhereInput = { OR: [{ autoCreated: true }, { stage: { not: null } }] };
  // A pending check is decided only while its source still waits for it: the GRN is pending, the
  // challan is a draft, the batch and jobcard are not cancelled (B2: checks of rejected or accepted
  // GRNs are left behind and must not be offered).
  const pendingLive: Prisma.QualityCheckWhereInput = {
    AND: [
      { result: "PENDING" },
      { OR: [{ grnId: null }, { grn: { is: { status: "PENDING" } } }] },
      { OR: [{ dispatchId: null }, { dispatch: { is: { status: "DRAFT" } } }] },
      { OR: [{ productionBatchId: null }, { productionBatch: { is: { status: { not: "CANCELLED" } } } }] },
      { OR: [{ jobcardId: null }, { jobcard: { is: { status: { not: "CANCELLED" } } } }] },
    ],
  };
  const dispositionPending: Prisma.QualityCheckWhereInput = {
    AND: [
      gate,
      { result: { not: "PENDING" } },
      { dispositionPostedAt: null },
      { OR: [{ grnId: null }, { grn: { is: { status: { notIn: ["REJECTED", "CANCELLED"] } } } }] },
      { OR: [{ dispatchId: null }, { dispatch: { is: { status: { not: "CANCELLED" } } } }] },
      { OR: [{ productionBatchId: null }, { productionBatch: { is: { status: { not: "CANCELLED" } } } }] },
    ],
  };
  // assertCanSignOff: the operator who started, is assigned to or logged entries on the operation
  // cannot sign off its in-process check.
  const independent: Prisma.QualityCheckWhereInput = {
    NOT: {
      operation: {
        is: {
          OR: [
            { startedById: user.id },
            { assignees: { some: { userId: user.id } } },
            { entries: { some: { operatorId: user.id } } },
          ],
        },
      },
    },
  };
  return { AND: [scope, independent, { OR: [pendingLive, dispositionPending] }] };
}

function qcItem(ctx: Ctx, r: QcRow): ApprovalItem {
  const gate = isGateCheck(r);
  const derived = qcDerivedStatus(r);
  const branch = qcSourceBranch(r);
  const item = r.grnLine?.item ?? r.productionBatch?.item ?? r.jobcard?.item ?? null;
  const uom = item?.uom?.code ?? null;
  const inspected = dec(r.inspectedQty);
  const stage = r.stage ? STAGE_LABELS[r.stage] ?? r.stage : gate ? "Gate inspection" : "Manual check";
  const where = r.operation ? `op ${r.operation.sequence} ${r.operation.processName}` : null;
  const title = [stage, `${r.refType} ${r.refNo}`, item?.code ?? null, where, r.template ? `template ${r.template.name}` : null].filter(Boolean).join(" · ");
  const party = r.grn?.party.name ?? r.dispatch?.party.name ?? null;
  const resultEp = `/api/quality/${r.id}/result`;
  const dispositionEp = `/api/quality/${r.id}/disposition`;
  const qtyOf = (n: number) => `${fmtQty(n)}${uom ? ` ${uom}` : ""}`;
  const notes: string[] = [];
  const actions: ApprovalAction[] = [];
  let approveEndpoint: string | null = null;
  let rejectEndpoint: string | null = null;
  let link = `/quality/${r.id}`;

  if (r.result === "PENDING") {
    if (!gate) {
      notes.push("Manual check — record its result on the check");
    } else if (r.templateId || r._count.lines > 0) {
      notes.push(r.templateId ? "Template inspection — record the measurements on the check" : "Record a result for every inspection line on the check");
    } else if (inspected === null || inspected <= QTY_EPS) {
      // An all-or-nothing verdict needs a quantity: without one a FAIL is refused (422 "must have a
      // rejected quantity") and a PASS would accept nothing.
      notes.push("No inspected quantity on the check — record the accepted and rejected quantities on it");
    } else {
      approveEndpoint = resultEp;
      rejectEndpoint = resultEp;
      const all = qtyOf(inspected);
      // What the decision posts at once (recordGateDecisionTx → postQcDisposition, by source branch).
      const passNext = branch === "DISPATCH"
        ? ` Everything on ${r.dispatch?.number ?? "the challan"} is cleared to ship.`
        : branch === "OPERATION" ? " The next operation may then start." : "";
      const failNext = branch === "GRN"
        ? "None of it is taken into stock: it goes back to the supplier."
        : branch === "DISPATCH"
          ? `Nothing ships: the draft challan ${r.dispatch?.number ?? ""} is cancelled.`.replace("  ", " ")
          : branch === "OPERATION"
            ? "Nothing is posted: the operation has to be reworked and inspected again. To accept it as is, open the check instead."
            : branch === "PRODUCTION" && r.productionBatchId
              ? "Choose what happens to it (rework, scrap or use as is) next."
              : "Nothing is held in stock for this check.";
      actions.push(
        {
          kind: "pass", label: "Pass", endpoint: resultEp, body: { result: "PASS" }, tone: "success",
          confirm: `Pass ${r.number} and accept all ${all}?${passNext} For a partial acceptance open the check instead.`,
        },
        {
          kind: "fail", label: "Fail", endpoint: resultEp, body: { result: "FAIL" }, tone: "danger",
          reason: {
            key: "remarks", title: `Fail ${r.number}`, label: "What failed", minLength: 3, confirmLabel: "Fail all",
            message: `Rejects all ${all}. ${failNext} For a partial rejection open the check instead.`,
          },
        },
      );
    }
    if (r.inspectionStartedAt) notes.push(`Under inspection since ${fmtDate(r.inspectionStartedAt)}`);
  } else {
    // Decided gate check whose disposition is not posted yet (productionFlow recordQcDisposition).
    const rejected = dec(r.rejectedQty) ?? (r.result === "FAIL" ? inspected ?? 0 : 0);
    const accepted = dec(r.acceptedQty) ?? (r.result === "PASS" ? inspected ?? 0 : 0);
    // Return to vendor can never post on the output of a completed batch (resolveProductionSplit
    // refuses it whatever the split): such a record has to be chosen again.
    const unusable = branch === "PRODUCTION" && r.productionBatch?.status === "COMPLETED" && r.rejectDisposition === "RETURN_TO_VENDOR";
    const recorded = !unusable && (r.rejectDisposition !== null || r.reworkQty !== null || r.scrapQty !== null);
    const choices = (branch === "GRN" ? ["RETURN_TO_VENDOR", "USE_AS_IS", "SCRAP", "REWORK"] : ["REWORK", "SCRAP", "USE_AS_IS"])
      .map((value) => ({ value, label: DISPOSITION_LABELS[value] }));
    const chooser = (label: string, tone: ApprovalAction["tone"]): ApprovalAction => ({
      kind: "disposition", label, endpoint: dispositionEp, tone, dispositions: choices,
      reason: {
        key: "reason", title: `Disposition of ${r.number}`, label: "Reason", minLength: 3, confirmLabel: "Post disposition",
        message: `${qtyOf(rejected)} rejected.${branch === "PRODUCTION" ? " A rework / scrap split is recorded on the check." : ""}`,
      },
    });
    if (branch === "DISPATCH" && rejected > QTY_EPS && accepted > QTY_EPS) {
      // A partial verdict over the challan waits for the per-line split, which the dispatch
      // inspection records (and then posts this check) — a disposition alone cannot settle it.
      notes.push(`${qtyOf(accepted)} accepted, ${qtyOf(rejected)} rejected — record the per-line split on the dispatch inspection of ${r.dispatch?.number ?? "the challan"}`);
      if (r.dispatchId) link = `/dispatch/${r.dispatchId}`;
    } else if (rejected <= QTY_EPS || recorded) {
      approveEndpoint = dispositionEp;
      if (r.rejectDisposition) notes.push(`Disposition: ${DISPOSITION_LABELS[r.rejectDisposition] ?? r.rejectDisposition}`);
      actions.push({
        kind: "disposition", label: "Post disposition", endpoint: dispositionEp, body: {}, tone: "primary",
        confirm: `Post the disposition of ${r.number} now? Its stock moves are posted if they can be.`,
      });
      if (rejected > QTY_EPS) actions.push(chooser("Change disposition", "secondary"));
    } else {
      approveEndpoint = dispositionEp;
      notes.push(`${qtyOf(rejected)} rejected — choose what happens to it${branch === "PRODUCTION" ? " (split rework / scrap on the check)" : ""}`);
      if (unusable) notes.push("Return to vendor does not apply to own production — choose rework, scrap or use as is");
      actions.push(chooser("Record disposition", "primary"));
    }
  }
  return {
    key: `QUALITY_CHECK:${r.id}`, kind: "QUALITY_CHECK", id: r.id, number: r.number, title,
    party, amount: null, qty: inspected, uom,
    status: derived, statusLabel: QC_DERIVED_LABELS[derived],
    ...waited(ctx, r.result === "PENDING" ? r.date : r.decidedAt ?? r.date),
    requester: null,
    link,
    approveEndpoint, rejectEndpoint,
    actions, notes,
  };
}

const qualityChecks: Collector = async (ctx) => {
  const { user, db } = ctx;
  if (!can(user.role, "quality", "write")) return null;
  if (!(await hasGrant(user, "QC_SIGNOFF", db))) return null;
  const where = await qualityWhere(ctx);
  const count = await db.qualityCheck.count({ where });
  if (ctx.countsOnly || !count) return { count, items: [] };
  const rows = await db.qualityCheck.findMany({ where, orderBy: [{ date: "asc" }, { id: "asc" }], take: ctx.take, select: QC_SELECT });
  return { count, items: rows.map((r) => qcItem(ctx, r)) };
};

/* ───────────────────────── stock adjustments (module B4) ───────────────────────── */

const stockEntries: Collector = async (ctx) => {
  const { user, db } = ctx;
  if (!can(user.role, "stock-entries", "read")) return null;
  if (!(await hasGrant(user, "APPROVE_STOCK_ENTRY", db))) return null;
  if (ctx.countsOnly) {
    // Same filter as stockEntriesAwaitingApproval, without valuing every entry (badges only count).
    const count = await db.stockEntry.count({
      where: { status: "PENDING_APPROVAL", ...(user.role === "ADMIN" ? {} : { OR: [{ createdById: null }, { createdById: { not: user.id } }] }) },
    });
    return { count, items: [] };
  }
  const rows = await stockEntriesAwaitingApproval(user, db);
  const items = rows.slice(0, ctx.take).map((r): ApprovalItem => {
    const value = r2(r.value);
    return {
      key: `STOCK_ENTRY:${r.id}`, kind: "STOCK_ENTRY", id: r.id, number: r.number,
      title: [r.reasonCode ? r.reason : null, plural(r.lines, "line"), `dated ${fmtDate(r.date)}`].filter(Boolean).join(" · "),
      party: r.warehouse, amount: value, qty: null, uom: null,
      status: "PENDING_APPROVAL", statusLabel: "Pending approval",
      ...waited(ctx, r.submittedAt ?? r.date),
      requester: r.createdBy,
      link: r.link,
      approveEndpoint: `/api/stock-entries/${r.id}/approve`,
      rejectEndpoint: `/api/stock-entries/${r.id}/reject`,
      actions: [
        approveAction(
          `/api/stock-entries/${r.id}/approve`,
          `Approve and post ${r.number}? The stock moves and the ${value < 0 ? "write-off" : "stock"} journal (${fmtMoney(Math.abs(value))}) are posted now.`,
        ),
        rejectAction(`/api/stock-entries/${r.id}/reject`, `Reject ${r.number}`, { message: "The store keeper who raised it sees this reason. Nothing is posted." }),
      ],
      notes: value < 0 ? [`Write-off of ${fmtMoney(Math.abs(value))} at today's valuation`] : [],
    };
  });
  return { count: rows.length, items };
};

/* ───────────────────────── projects pending approval ───────────────────────── */

const projects: Collector = async (ctx) => {
  const { user, db } = ctx;
  if (!can(user.role, "pm", "read")) return null;
  if (!(await hasGrant(user, "APPROVE_PROJECT", db))) return null;
  // "Pending approval" is derived (projectStage): submitted while planning and not decided since.
  const candidates = await db.project.findMany({
    where: {
      status: "PLANNING",
      submittedAt: { not: null },
      closedAt: null,
      ...(user.role === "ADMIN" ? {} : { OR: [{ submittedById: null }, { submittedById: { not: user.id } }] }),
    },
    orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    select: {
      id: true, code: true, name: true, status: true, submittedAt: true, submittedById: true, approvedAt: true, rejectedAt: true,
      closedAt: true, startDate: true, endDate: true, contractValue: true, rejectReason: true,
      party: { select: { name: true } },
      manager: { select: { name: true } },
      salesOrder: { select: { number: true } },
    },
  });
  const pending = candidates.filter((p) => projectStage(p) === "PENDING_APPROVAL");
  if (ctx.countsOnly) return { count: pending.length, items: [] };
  const rows = pending.slice(0, ctx.take);
  const names = await userNames(db, rows.map((r) => r.submittedById));
  const items = rows.map((r): ApprovalItem => {
    const value = r2(Number(r.contractValue));
    const dates = r.startDate || r.endDate ? `${r.startDate ? fmtDate(r.startDate) : "?"} → ${r.endDate ? fmtDate(r.endDate) : "?"}` : null;
    const title = [r.name, dates, r.salesOrder ? `SO ${r.salesOrder.number}` : null, r.manager ? `PM ${r.manager.name}` : null].filter(Boolean).join(" · ");
    const notes: string[] = [];
    if (r.rejectedAt) notes.push(`Resubmitted after a rejection${r.rejectReason ? `: ${r.rejectReason}` : ""}`);
    return {
      key: `PROJECT:${r.id}`, kind: "PROJECT", id: r.id, number: r.code, title,
      party: r.party?.name ?? null, amount: value > 0 ? value : null, qty: null, uom: null,
      status: "PENDING_APPROVAL", statusLabel: "Pending approval",
      ...waited(ctx, r.submittedAt),
      requester: r.submittedById ? names.get(r.submittedById) ?? null : null,
      link: `/pm/projects/${r.id}`,
      approveEndpoint: `/api/pm-projects/${r.id}/approve`,
      rejectEndpoint: `/api/pm-projects/${r.id}/reject`,
      actions: [
        approveAction(`/api/pm-projects/${r.id}/approve`, `Approve project ${r.code}? Its baseline (planned dates and budget) is locked.`),
        rejectAction(`/api/pm-projects/${r.id}/reject`, `Reject project ${r.code}`, {
          minLength: PROJECT_REASON_MIN.reject, message: "The project manager can fix the plan and submit it again.",
        }),
      ],
      notes,
    };
  });
  return { count: pending.length, items };
};

/* ───────────────────────── HSN codes ───────────────────────── */

const hsnTasks: Collector = async (ctx) => {
  const { user, db } = ctx;
  if (!(await hsnApproverGate(user.id, db))) return null;
  const where: Prisma.HsnTaskWhereInput = { status: { in: ["PENDING", "SUBMITTED"] }, AND: [{ hsn: { not: null } }, { hsn: { not: "" } }] };
  const count = await db.hsnTask.count({ where });
  if (ctx.countsOnly || !count) return { count, items: [] };
  const rows = await db.hsnTask.findMany({
    where,
    orderBy: [{ dueAt: "asc" }, { id: "asc" }],
    take: ctx.take,
    select: { id: true, itemId: true, hsn: true, urgency: true, requestedById: true, requestedAt: true, submittedAt: true, dueAt: true, item: { select: { code: true, name: true, hsnCode: true } } },
  });
  const names = await userNames(db, rows.map((r) => r.requestedById));
  const items = rows.map((r): ApprovalItem => {
    const notes: string[] = [];
    if (r.urgency === "URGENT") notes.push("Urgent");
    if (r.dueAt.getTime() < ctx.now.getTime()) notes.push(`Was due ${fmtDate(r.dueAt)}`);
    if (r.item.hsnCode) notes.push(`Replaces HSN ${r.item.hsnCode}`);
    return {
      key: `HSN:${r.id}`, kind: "HSN", id: r.id, number: r.item.code,
      title: `HSN ${r.hsn} proposed for ${r.item.name}`,
      party: null, amount: null, qty: null, uom: null,
      status: "SUBMITTED", statusLabel: "Proposed",
      ...waited(ctx, r.submittedAt ?? r.requestedAt),
      requester: r.requestedById ? names.get(r.requestedById) ?? null : null,
      link: `/items/${r.itemId}`,
      approveEndpoint: `/api/hsn-approvals/${r.id}/approve`,
      rejectEndpoint: null,
      actions: [
        approveAction(`/api/hsn-approvals/${r.id}/approve`, `Write HSN ${r.hsn} onto ${r.item.code}? Invoices raised from now on use it.`),
        {
          kind: "close", label: "Close", endpoint: `/api/hsn-approvals/${r.id}/close`, tone: "secondary",
          confirm: `Close the HSN task of ${r.item.code} without changing the item${r.item.hsnCode ? ` (it keeps ${r.item.hsnCode})` : ""}?`,
        },
      ],
      notes,
    };
  });
  return { count, items };
};

/* ───────────────────────── timesheets (round-2 rule) ───────────────────────── */

const timesheets: Collector = async (ctx) => {
  const { user, db } = ctx;
  if (!can(user.role, "timesheets", "write")) return null;
  if (!(await isTimesheetApprover(user, db))) return null;
  const groups = await timesheetApprovalGroups(user, db);
  if (ctx.countsOnly) return { count: groups.length, items: [] };
  const items = groups.slice(0, ctx.take).map((g): ApprovalItem => {
    const ids = g.entries.map((e) => e.id);
    const weekOf = fmtDate(`${g.weekStart}T00:00:00.000Z`);
    const hours = `${fmtQty(g.hours)} h`;
    return {
      key: `TIMESHEET:${g.userId}|${g.weekStart}|${g.projectId}`, kind: "TIMESHEET", id: ids[0] ?? 0,
      number: `${g.projectCode} · ${g.userName}`,
      title: [`Week of ${weekOf}`, plural(g.entries.length, "entry", "entries"), g.billableHours > 0 ? `${fmtQty(g.billableHours)} h billable` : null].filter(Boolean).join(" · "),
      party: g.projectName, amount: g.cost, qty: g.hours, uom: "h",
      status: "SUBMITTED", statusLabel: "Submitted",
      ...waited(ctx, g.submittedAt ? new Date(g.submittedAt) : new Date(`${g.weekStart}T00:00:00.000Z`)),
      requester: g.userName,
      link: `/pm/timesheets?tab=approvals&week=${g.weekStart}`,
      approveEndpoint: "/api/timesheets/approve",
      rejectEndpoint: "/api/timesheets/reject",
      actions: [
        approveAction("/api/timesheets/approve", `Approve ${hours} of ${g.userName} on ${g.projectCode} for the week of ${weekOf}? The labour cost is booked to the project.`, { body: { ids } }),
        rejectAction("/api/timesheets/reject", `Reject ${g.userName}'s hours on ${g.projectCode}`, { body: { ids }, message: "They see this reason and can correct and resubmit the week." }),
      ],
      notes: [],
    };
  });
  return { count: groups.length, items };
};

/* ───────────────────────── the queue ───────────────────────── */

const COLLECTORS: Record<ApprovalKind, Collector> = {
  PURCHASE_ORDER: purchaseOrders,
  REQUISITION: requisitions,
  BOM: boms,
  WORK_ORDER: workOrders,
  QUALITY_CHECK: qualityChecks,
  STOCK_ENTRY: stockEntries,
  PROJECT: projects,
  HSN: hsnTasks,
  TIMESHEET: timesheets,
};

export type ApprovalQueueOptions = {
  /** Only these kinds (default: all). */
  kinds?: readonly ApprovalKind[];
  /** Items listed per kind, 1-500 (default APPROVAL_QUEUE_MAX_ITEMS). */
  take?: number;
  /** Clock for the ages (tests). */
  now?: Date;
};

type Run = { kind: ApprovalKind; found: Collected; error?: string };

async function runCollectors(user: SessionUser, db: DbClient, opts: ApprovalQueueOptions, countsOnly: boolean): Promise<Run[]> {
  const asked = Number(opts.take);
  const take = Number.isFinite(asked) ? Math.min(500, Math.max(1, Math.floor(asked))) : APPROVAL_QUEUE_MAX_ITEMS;
  const ctx: Ctx = { user, db, now: opts.now ?? new Date(), controls: await getControls(db), take, countsOnly };
  const kinds = opts.kinds?.length ? APPROVAL_KINDS.filter((k) => opts.kinds!.includes(k)) : [...APPROVAL_KINDS];
  const out: Run[] = [];
  // One after the other: callers may pass a transaction client, which runs one query at a time.
  for (const kind of kinds) {
    try {
      out.push({ kind, found: await COLLECTORS[kind](ctx) });
    } catch (error) {
      // One broken list must not hide the rest of the inbox.
      console.error(`[approvalQueue] ${kind} could not be loaded:`, error);
      out.push({ kind, found: { count: 0, items: [] }, error: error instanceof HttpError ? error.message : "This list could not be loaded — try again" });
    }
  }
  return out;
}

/**
 * Everything waiting on `user` that they can decide now, one section per kind they hold the right
 * for (sections may be empty), oldest first within a section.
 */
export async function approvalQueue(user: SessionUser, db: DbClient = prisma, opts: ApprovalQueueOptions = {}): Promise<ApprovalQueue> {
  const runs = await runCollectors(user, db, opts, false);
  const counts = emptyApprovalCounts();
  const sections: ApprovalSection[] = [];
  let poLimit: number | null | undefined;
  for (const run of runs) {
    if (!run.found) continue;
    const items = [...run.found.items].sort(byWaiting);
    const amounts = items.map((i) => i.amount).filter((a): a is number => a !== null);
    counts[run.kind] = run.found.count;
    if (run.kind === "PURCHASE_ORDER") poLimit = run.found.poLimit ?? null;
    sections.push({
      kind: run.kind,
      label: APPROVAL_KIND_LABELS[run.kind],
      count: run.found.count,
      amount: amounts.length ? r2(amounts.reduce((s, a) => s + a, 0)) : null,
      truncated: run.found.count > items.length,
      items,
      ...(run.error ? { error: run.error } : {}),
    });
  }
  return {
    generatedAt: (opts.now ?? new Date()).toISOString(),
    total: Object.values(counts).reduce((s, n) => s + n, 0),
    counts,
    rights: sections.map((s) => s.kind),
    ...(poLimit !== undefined ? { poLimit } : {}),
    sections,
  };
}

/** Per-kind counts of approvalQueue (same rules, rows not loaded where a count answers). For C9. */
export async function approvalCounts(user: SessionUser, db: DbClient = prisma, opts: Pick<ApprovalQueueOptions, "kinds" | "now"> = {}): Promise<ApprovalCounts> {
  const runs = await runCollectors(user, db, opts, true);
  const byKind = emptyApprovalCounts();
  const rights: ApprovalKind[] = [];
  for (const run of runs) {
    if (!run.found) continue;
    rights.push(run.kind);
    byKind[run.kind] = run.found.count;
  }
  return {
    total: Object.values(byKind).reduce((s, n) => s + n, 0),
    byKind,
    rights,
    sections: rights.filter((k) => byKind[k] > 0).map((k) => ({ kind: k, label: APPROVAL_KIND_LABELS[k], count: byKind[k], href: approvalsHref(k) })),
  };
}

/**
 * `?kind=` of GET /approval-queue: kind names or tab slugs, comma separated ("all" or empty = every
 * kind). 422 for an unknown value.
 */
export function parseApprovalKinds(raw: string | null | undefined): ApprovalKind[] | undefined {
  const parts = String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.some((p) => p.toLowerCase() === "all")) return undefined;
  const kinds: ApprovalKind[] = [];
  for (const p of parts.slice(0, APPROVAL_KINDS.length * 2)) {
    const k = isApprovalKind(p) ? p : kindForTab(p);
    if (!k) throw new HttpError(`Unknown approval kind "${p.slice(0, 40)}" — use one of ${APPROVAL_KINDS.join(", ")}`, 422);
    if (!kinds.includes(k)) kinds.push(k);
  }
  return kinds;
}
