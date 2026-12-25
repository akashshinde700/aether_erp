/**
 * Round 3 · C1 projectLifecycle: the project closure checklist and the documents linked to a
 * project. Server-only (reads the database); imports only from src/lib, so the pm API, its pages
 * and other modules (project costing) can use it without an import cycle.
 *
 * closureEligibility() — what stands between a project and "complete" / "close":
 * - always enforced (the round-2 rules, same messages): open tasks, open linked jobcards, timesheet
 *   entries waiting for approval or still in draft;
 * - enforced when the project is "strict" — Company.requireProjectApproval is on, or the project
 *   went through approval — and shown as advisory otherwise: a sales-order project has at least one
 *   work order, its quality checks are closed, the order is fully dispatched and the dispatches are
 *   invoiced;
 * - payment (L-10, Dispatch → Invoice → Payment → Closing): every open invoice of the project's work
 *   is paid. Enforced only on "close" of a strict project (the project is already COMPLETED), so
 *   "complete" never waits for the customer's payment; advisory otherwise.
 *
 * projectLinkedDocuments() — every document that carries the project (projectId), its sales order
 * or one of its jobcards (invoices also when they bill one of their challans), grouped by type,
 * limited to the types the viewer's role can read.
 */
import type { InvoiceStatus, Prisma } from "@prisma/client";
import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";
import { can } from "./permissions";
import { getControls } from "./controls";
import { fmtMoney, fmtQty } from "./format";
import { OPEN_INVOICE_STATUSES, invoiceOutstanding } from "./invoice";
import { QC_DERIVED_LABELS, isGateCheck, qcDerivedStatus } from "./qcGate/meta";
import { salesOrderFulfilment } from "./fulfilment";
import { OPEN_TASK_STATUSES, fmtHours, normalizeProjectNo } from "./pm";

const EPS = 0.001;
const n = (v: unknown) => Number(v ?? 0);
const r2 = (v: unknown) => Math.round(n(v) * 100) / 100;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const listOf = (items: string[], max = 5) => items.slice(0, max).join(", ") + (items.length > max ? "…" : "");
const OPEN_JOBCARD_STATUSES: readonly string[] = ["DRAFT", "IN_PROGRESS", "ON_HOLD"];
/** Below half a paisa an invoice counts as paid. */
const MONEY_EPS = 0.005;
/** The payment check reads the open invoices (they may block) and the paid ones (for the message). */
const PAYMENT_CHECK_STATUSES: InvoiceStatus[] = [...OPEN_INVOICE_STATUSES, "PAID"];

/* ───────── project jobcards and quality checks ───────── */

/** Jobcards of a project: Jobcard.projectId, or (legacy) a free-text projectNumber equal to its code. */
export async function projectJobcardIds(p: { id: number; code: string }, db: DbClient = prisma): Promise<number[]> {
  const direct = await db.jobcard.findMany({ where: { projectId: p.id }, select: { id: true } });
  const legacy = await db.jobcard.findMany({
    where: { projectId: null, projectNumber: { contains: p.code } },
    select: { id: true, projectNumber: true },
  });
  const code = normalizeProjectNo(p.code);
  const ids = new Set(direct.map((j) => j.id));
  for (const j of legacy) if (normalizeProjectNo(j.projectNumber) === code) ids.add(j.id);
  return [...ids].sort((a, b) => a - b);
}

const QC_SELECT = {
  id: true, number: true, date: true, result: true, stage: true, autoCreated: true, inspectionStartedAt: true,
  dispositionPostedAt: true, rejectDisposition: true, jobcardId: true, ncrs: { select: { status: true } },
} as const satisfies Prisma.QualityCheckSelect;
type ProjectQc = Prisma.QualityCheckGetPayload<{ select: typeof QC_SELECT }>;

/**
 * Quality checks of the project's work: on its (non-cancelled) jobcards, their production batches
 * and the project's own batches, the project's GRNs, and the dispatches of its sales order or jobcards.
 */
async function projectQualityChecks(p: { id: number; salesOrderId: number | null }, liveJobcardIds: number[], db: DbClient): Promise<ProjectQc[]> {
  const batchIds = (await db.productionBatch.findMany({
    where: { status: { not: "CANCELLED" }, OR: [{ projectId: p.id }, ...(liveJobcardIds.length ? [{ jobcardId: { in: liveJobcardIds } }] : [])] },
    select: { id: true },
  })).map((b) => b.id);
  const grnIds = (await db.gRN.findMany({ where: { projectId: p.id, status: { not: "CANCELLED" } }, select: { id: true } })).map((g) => g.id);
  const dispatchOr: Prisma.DispatchChallanWhereInput[] = [];
  if (p.salesOrderId) dispatchOr.push({ salesOrderId: p.salesOrderId });
  if (liveJobcardIds.length) dispatchOr.push({ jobcardId: { in: liveJobcardIds } });
  const dispatchIds = dispatchOr.length
    ? (await db.dispatchChallan.findMany({ where: { status: { not: "CANCELLED" }, OR: dispatchOr }, select: { id: true } })).map((d) => d.id)
    : [];
  const or: Prisma.QualityCheckWhereInput[] = [];
  if (liveJobcardIds.length) or.push({ jobcardId: { in: liveJobcardIds } });
  if (batchIds.length) or.push({ productionBatchId: { in: batchIds } });
  if (grnIds.length) or.push({ grnId: { in: grnIds } });
  if (dispatchIds.length) or.push({ dispatchId: { in: dispatchIds } });
  if (!or.length) return [];
  return db.qualityCheck.findMany({ where: { OR: or }, orderBy: { id: "asc" }, select: QC_SELECT });
}

/**
 * Where-clauses (OR) for the sales invoices of the project's work: raised on its sales order or
 * one of the given jobcards, or billing one of their (non-cancelled) dispatch or delivery challans —
 * the invoice-first dispatch (DispatchChallan.invoiceId), the invoice from a dispatch
 * (SalesInvoice.dispatchId) and delivery-challan billing, which may carry neither link. Empty when
 * the project has no sales order and no jobcard (no invoice belongs to it).
 */
async function projectInvoiceOr(p: { salesOrderId: number | null }, jobcardIds: number[], db: DbClient): Promise<Prisma.SalesInvoiceWhereInput[]> {
  const challanOr = [
    ...(p.salesOrderId ? [{ salesOrderId: p.salesOrderId }] : []),
    ...(jobcardIds.length ? [{ jobcardId: { in: jobcardIds } }] : []),
  ];
  if (!challanOr.length) return [];
  const dispatches = await db.dispatchChallan.findMany({ where: { status: { not: "CANCELLED" }, OR: challanOr }, select: { id: true, invoiceId: true } });
  const deliveries = await db.deliveryChallan.findMany({
    where: { status: { not: "CANCELLED" }, invoiceId: { not: null }, OR: challanOr },
    select: { invoiceId: true },
  });
  const billedIds = [...new Set([...dispatches, ...deliveries].map((c) => c.invoiceId).filter((id): id is number => typeof id === "number"))];
  return [
    ...challanOr,
    ...(billedIds.length ? [{ id: { in: billedIds } }] : []),
    ...(dispatches.length ? [{ dispatchId: { in: dispatches.map((d) => d.id) } }] : []),
  ];
}

/**
 * Why a quality check keeps the project open, or null: still pending / under inspection; a gate QC
 * decided without its disposition posted; a legacy (non-gate) FAIL without a closed NCR.
 */
export function qcClosureBlock(q: {
  number: string; result: string; stage?: string | null; autoCreated?: boolean | null; inspectionStartedAt?: Date | string | null;
  dispositionPostedAt?: Date | string | null; rejectDisposition?: string | null; ncrs?: { status: string }[];
}): string | null {
  const derived = qcDerivedStatus(q);
  if (derived === "PENDING" || derived === "UNDER_INSPECTION" || derived === "DISPOSITION_PENDING") {
    return `${q.number} ${QC_DERIVED_LABELS[derived].toLowerCase()}`;
  }
  if (q.result === "FAIL" && !isGateCheck(q) && !(q.ncrs ?? []).some((x) => x.status === "CLOSED")) return `${q.number} failed (no closed NCR)`;
  return null;
}

/* ───────── closure eligibility ───────── */

export const CLOSURE_CHECK_KEYS = ["tasks", "jobcards", "timesheets", "workOrders", "quality", "dispatch", "billing", "payment"] as const;
export type ClosureCheckKey = (typeof CLOSURE_CHECK_KEYS)[number];
export type ClosureRef = { label: string; href: string | null };
export type ClosureCheck = {
  key: ClosureCheckKey;
  label: string;
  ok: boolean;
  /** A failing enforced check refuses complete / close; the others are advisory. */
  enforced: boolean;
  message: string;
  refs: ClosureRef[];
};
export type ClosureEligibility = {
  projectId: number;
  code: string;
  /** The round-3 checks are enforced: approval is required (Company flag) or the project was approved. */
  strict: boolean;
  /** Every enforced check passes. */
  eligible: boolean;
  checks: ClosureCheck[];
  /** Messages of the failing enforced checks in check order; complete / close refuse with the first. */
  blockers: string[];
};

/**
 * The closure checklist of a project (404 when it does not exist). `opts.strict` overrides the
 * derived strictness (tests, previews).
 */
export async function closureEligibility(projectId: number, db: DbClient = prisma, opts: { strict?: boolean } = {}): Promise<ClosureEligibility> {
  const p = await db.project.findUnique({ where: { id: projectId }, select: { id: true, code: true, status: true, salesOrderId: true, approvedAt: true } });
  if (!p) throw new HttpError("Project not found", 404);
  const strict = opts.strict ?? (p.approvedAt !== null || (await getControls(db)).requireProjectApproval);
  const checks: ClosureCheck[] = [];

  // 1. Tasks (round 2).
  const openTasks = await db.projectTask.count({ where: { projectId, status: { in: [...OPEN_TASK_STATUSES] } } });
  checks.push({
    key: "tasks", label: "Tasks done or cancelled", ok: openTasks === 0, enforced: true, refs: [],
    message: openTasks
      ? `${plural(openTasks, "task is", "tasks are")} still open — mark them done or cancel them before completing the project`
      : "Every task is done or cancelled",
  });

  // 2. Linked jobcards closed (round 2): every non-cancelled jobcard is completed.
  const jobcardIds = await projectJobcardIds(p, db);
  const jobcards = jobcardIds.length
    ? await db.jobcard.findMany({ where: { id: { in: jobcardIds } }, select: { id: true, number: true, status: true }, orderBy: { id: "asc" } })
    : [];
  const openCards = jobcards.filter((j) => OPEN_JOBCARD_STATUSES.includes(j.status));
  const one = openCards.length === 1;
  checks.push({
    key: "jobcards", label: "Work orders completed", ok: openCards.length === 0, enforced: true,
    refs: openCards.slice(0, 10).map((j) => ({ label: j.number, href: `/jobcards/${j.id}` })),
    message: openCards.length
      ? `Jobcard${one ? "" : "s"} ${listOf(openCards.map((j) => j.number))} ${one ? "is" : "are"} still open — complete or cancel ${one ? "it" : "them"}, or unlink ${one ? "it" : "them"} from the project`
      : jobcards.length ? "Every linked jobcard is completed or cancelled" : "No jobcard is linked",
  });

  // 3. Timesheets (round 2): nothing waiting for approval, nothing left in draft.
  const pending = await db.timesheet.count({ where: { projectId, status: "SUBMITTED" } });
  const drafts = await db.timesheet.aggregate({ where: { projectId, status: "DRAFT" }, _count: true, _sum: { hours: true } });
  const draftCount = Number(drafts._count ?? 0);
  checks.push({
    key: "timesheets", label: "Hours approved", ok: pending === 0 && draftCount === 0, enforced: true, refs: [],
    message: pending
      ? `${plural(pending, "timesheet entry is", "timesheet entries are")} waiting for approval — approve or reject ${pending === 1 ? "it" : "them"} first`
      : draftCount
        ? `${plural(draftCount, "timesheet entry", "timesheet entries")} (${fmtHours(n(drafts._sum.hours))}) ${draftCount === 1 ? "is" : "are"} not submitted yet — the team must submit or delete ${draftCount === 1 ? "it" : "them"} before the project is completed`
        : "No hours are waiting for approval or still in draft",
  });

  // 4. At least one work order on a sales-order project (round 3).
  const live = jobcards.filter((j) => j.status !== "CANCELLED");
  checks.push({
    key: "workOrders", label: "Work order on the project", enforced: strict, refs: [],
    ok: !p.salesOrderId || live.length > 0,
    message: !p.salesOrderId
      ? "Not required — the project has no sales order"
      : live.length
        ? `${plural(live.length, "work order")} linked`
        : `${p.code} has no work order — link the jobcards that produced the order before completing the project`,
  });

  // 5. Quality checks closed (round 3).
  const liveIds = live.map((j) => j.id);
  const qcs = await projectQualityChecks(p, liveIds, db);
  const qcBlocks = qcs.map((q) => ({ q, why: qcClosureBlock(q) })).filter((x): x is { q: ProjectQc; why: string } => x.why !== null);
  const blockedQcIds = new Set(qcBlocks.map((x) => x.q.id));
  const ncrOr: Prisma.QualityNcrWhereInput[] = [];
  if (liveIds.length) ncrOr.push({ jobcardId: { in: liveIds } });
  if (qcs.length) ncrOr.push({ checkId: { in: qcs.map((q) => q.id) } });
  const openNcrs = ncrOr.length
    ? await db.qualityNcr.findMany({ where: { status: { not: "CLOSED" }, OR: ncrOr }, select: { id: true, number: true, checkId: true }, orderBy: { id: "asc" } })
    : [];
  const ncrBlocks = openNcrs.filter((x) => x.checkId === null || !blockedQcIds.has(x.checkId));
  const qualityItems = [...qcBlocks.map((x) => x.why), ...ncrBlocks.map((x) => `${x.number} open`)];
  checks.push({
    key: "quality", label: "Quality checks closed", ok: qualityItems.length === 0, enforced: strict,
    refs: [
      ...qcBlocks.slice(0, 10).map((x) => ({ label: x.q.number, href: `/quality/${x.q.id}` })),
      ...ncrBlocks.slice(0, 5).map((x) => ({ label: x.number, href: `/quality-templates/ncr/${x.id}` })),
    ],
    message: qualityItems.length
      ? `${plural(qualityItems.length, "quality item")} ${qualityItems.length === 1 ? "is" : "are"} not closed (${listOf(qualityItems)}) — record the results, post the dispositions and close the NCRs before completing the project`
      : qcs.length ? `All ${plural(qcs.length, "quality check")} closed` : "No quality check on the project's work",
  });

  // 6 + 7. The sales order dispatched and invoiced (round 3).
  const fulfil = p.salesOrderId ? await salesOrderFulfilment(p.salesOrderId, db) : null;
  if (!fulfil) {
    checks.push({ key: "dispatch", label: "Sales order dispatched", ok: true, enforced: strict, refs: [], message: "Not required — the project has no sales order" });
  } else if (fulfil.status === "CANCELLED") {
    checks.push({ key: "dispatch", label: "Sales order dispatched", ok: true, enforced: strict, refs: [], message: `Sales order ${fulfil.number} is cancelled — nothing to dispatch` });
  } else {
    const soRef = { label: fulfil.number, href: `/sales-orders/${fulfil.salesOrderId}` };
    const pendingLines = fulfil.closedAt ? [] : fulfil.lines.filter((l) => l.pending > EPS);
    const draftChallans = await db.dispatchChallan.findMany({
      where: { salesOrderId: fulfil.salesOrderId, status: "DRAFT" },
      select: { id: true, number: true },
      orderBy: { id: "asc" },
    });
    const ld = draftChallans.length === 1;
    checks.push({
      key: "dispatch", label: "Sales order dispatched", enforced: strict,
      ok: pendingLines.length === 0 && draftChallans.length === 0,
      refs: [soRef, ...draftChallans.slice(0, 5).map((c) => ({ label: c.number, href: `/dispatch/${c.id}` }))],
      message: pendingLines.length
        ? `Sales order ${fulfil.number} still has ${plural(pendingLines.length, "line")} to dispatch (${listOf(pendingLines.map((l) => `${l.itemCode} ${fmtQty(l.pending)}${l.uom ? ` ${l.uom}` : ""}`), 3)}) — dispatch ${pendingLines.length === 1 ? "it" : "them"} or close the order's balance first`
        : draftChallans.length
          ? `Dispatch challan${ld ? "" : "s"} ${listOf(draftChallans.map((c) => c.number))} ${ld ? "is" : "are"} still in draft — dispatch or cancel ${ld ? "it" : "them"} first`
          : fulfil.closedAt ? `Sales order ${fulfil.number} is closed — nothing left to dispatch` : `Everything on ${fulfil.number} is dispatched`,
    });
  }

  // Billing: what the order shipped is invoiced (the SO completion rule), and dispatches made
  // straight from the project's jobcards without the order carry an invoice.
  const unbilledLines = fulfil && fulfil.status !== "CANCELLED" ? fulfil.lines.filter((l) => l.dispatched - l.invoicedDelivered > EPS) : [];
  const unbilledLooseRows = liveIds.length
    ? await db.dispatchChallan.findMany({
      where: {
        jobcardId: { in: liveIds }, transactionId: null, invoiceId: null, status: { in: ["DISPATCHED", "DELIVERED"] },
        ...(p.salesOrderId ? { OR: [{ salesOrderId: null }, { salesOrderId: { not: p.salesOrderId } }] } : { salesOrderId: null }),
      },
      select: { id: true, number: true, lines: { select: { qty: true, invoicedQty: true } } },
      orderBy: { id: "asc" },
    })
    : [];
  const unbilledLoose = unbilledLooseRows.filter((c) => c.lines.some((l) => n(l.qty) - n(l.invoicedQty) > EPS));
  const unbilledSoChallans = unbilledLines.length && fulfil
    ? await db.dispatchChallan.findMany({
      where: { salesOrderId: fulfil.salesOrderId, invoiceId: null, status: { in: ["DISPATCHED", "DELIVERED"] } },
      select: { id: true, number: true },
      orderBy: { id: "asc" },
      take: 5,
    })
    : [];
  const billingParts: string[] = [];
  if (unbilledLines.length && fulfil) {
    billingParts.push(`goods shipped on ${fulfil.number} are not invoiced yet (${listOf(unbilledLines.map((l) => `${l.itemCode} ${fmtQty(l.dispatched - l.invoicedDelivered)}${l.uom ? ` ${l.uom}` : ""}`), 3)})`);
  }
  if (unbilledLoose.length) {
    billingParts.push(`dispatch challan${unbilledLoose.length === 1 ? "" : "s"} ${listOf(unbilledLoose.map((c) => c.number))} ${unbilledLoose.length === 1 ? "has" : "have"} no invoice`);
  }
  const billingMsg = billingParts.join("; ");
  checks.push({
    key: "billing", label: "Dispatches invoiced", enforced: strict, ok: billingParts.length === 0,
    refs: [...unbilledSoChallans, ...unbilledLoose.slice(0, 5)].map((c) => ({ label: c.number, href: `/dispatch/${c.id}` })),
    message: billingParts.length
      ? `${billingMsg.charAt(0).toUpperCase()}${billingMsg.slice(1)} — invoice the dispatches before completing the project`
      : fulfil || liveIds.length ? "Everything dispatched is invoiced" : "Nothing dispatched",
  });

  // 8. Payment (L-10): the project closes only once the customer has paid its invoices. Enforced
  // when a strict project is closed — it is COMPLETED by then — so "complete" never waits for it.
  const invoiceOr = await projectInvoiceOr(p, liveIds, db);
  const invoices = invoiceOr.length
    ? await db.salesInvoice.findMany({
      where: { status: { in: PAYMENT_CHECK_STATUSES }, OR: invoiceOr },
      select: { id: true, number: true, status: true, total: true, amountPaid: true, amountReturned: true, amountCredited: true },
      orderBy: { id: "asc" },
    })
    : [];
  const unpaid = invoices
    .filter((i) => OPEN_INVOICE_STATUSES.includes(i.status))
    .map((i) => ({ id: i.id, number: i.number, outstanding: invoiceOutstanding(i) }))
    .filter((i) => i.outstanding > MONEY_EPS);
  const outstanding = r2(unpaid.reduce((sum, i) => sum + i.outstanding, 0));
  checks.push({
    key: "payment", label: "Invoices paid", enforced: strict && p.status === "COMPLETED", ok: unpaid.length === 0,
    refs: unpaid.slice(0, 10).map((i) => ({ label: i.number, href: `/invoices/${i.id}` })),
    message: unpaid.length
      ? `${plural(unpaid.length, "invoice")} still ${unpaid.length === 1 ? "has" : "have"} ${fmtMoney(outstanding)} outstanding (${listOf(unpaid.map((i) => `${i.number} ${fmtMoney(i.outstanding)}`), 3)}) — record the customer's payment before closing the project`
      : invoices.length ? "Every invoice is paid" : "No invoice to collect",
  });

  const blockers = checks.filter((c) => c.enforced && !c.ok).map((c) => c.message);
  return { projectId: p.id, code: p.code, strict, eligible: blockers.length === 0, checks, blockers };
}

/** 409 with the first failing enforced check (complete / close). */
export async function assertClosureEligible(projectId: number, db: DbClient = prisma, opts: { strict?: boolean } = {}): Promise<ClosureEligibility> {
  const result = await closureEligibility(projectId, db, opts);
  if (result.blockers.length) throw new HttpError(result.blockers[0], 409);
  return result;
}

/* ───────── linked documents ───────── */

export type LinkedDocRow = {
  id: number;
  number: string;
  /** ISO timestamp (pages format it as the IST day). */
  date: string | null;
  status: string | null;
  amount: number | null;
  note: string | null;
  href: string | null;
};
export type LinkedDocSection = { key: string; label: string; module: string; count: number; rows: LinkedDocRow[] };

const DOC_TAKE = 50;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/**
 * Documents linked to the project, grouped by type (newest first, at most 50 rows per type with the
 * full count), only the types the role can read and only non-empty groups. 404 for an unknown project.
 */
export async function projectLinkedDocuments(projectId: number, role: string, db: DbClient = prisma): Promise<LinkedDocSection[]> {
  const p = await db.project.findUnique({ where: { id: projectId }, select: { id: true, code: true, salesOrderId: true } });
  if (!p) throw new HttpError("Project not found", 404);
  const jcIds = await projectJobcardIds(p, db);
  const sections: LinkedDocSection[] = [];
  const add = async (key: string, label: string, module: string, load: () => Promise<{ count: number; rows: LinkedDocRow[] }>) => {
    if (!can(role, module, "read")) return;
    const r = await load();
    if (r.count > 0) sections.push({ key, label, module, ...r });
  };
  const byProjectOrJobcard = () => [{ projectId: p.id }, ...(jcIds.length ? [{ jobcardId: { in: jcIds } }] : [])];
  const soOrJobcard: Prisma.DispatchChallanWhereInput[] = [];
  if (p.salesOrderId) soOrJobcard.push({ salesOrderId: p.salesOrderId });
  if (jcIds.length) soOrJobcard.push({ jobcardId: { in: jcIds } });

  await add("salesOrder", "Sales order", "sales-orders", async () => {
    if (!p.salesOrderId) return { count: 0, rows: [] };
    const so = await db.salesOrder.findUnique({ where: { id: p.salesOrderId }, select: { id: true, number: true, date: true, status: true, total: true, deliveryDate: true } });
    if (!so) return { count: 0, rows: [] };
    return {
      count: 1,
      rows: [{ id: so.id, number: so.number, date: iso(so.date), status: so.status, amount: r2(so.total), note: so.deliveryDate ? `Delivery promised ${so.deliveryDate.toISOString().slice(0, 10)}` : null, href: `/sales-orders/${so.id}` }],
    };
  });
  await add("jobcards", "Work orders (jobcards)", "jobcards", async () => {
    if (!jcIds.length) return { count: 0, rows: [] };
    const rows = await db.jobcard.findMany({
      where: { id: { in: jcIds } }, orderBy: { id: "desc" }, take: DOC_TAKE,
      select: { id: true, number: true, date: true, status: true, itemDescription: true, qtyOrdered: true, projectId: true },
    });
    return {
      count: jcIds.length,
      rows: rows.map((j) => ({
        id: j.id, number: j.number, date: iso(j.date), status: j.status, amount: null,
        note: `${j.itemDescription} · qty ${fmtQty(n(j.qtyOrdered))}${j.projectId === null ? " · linked by project number" : ""}`, href: `/jobcards/${j.id}`,
      })),
    };
  });
  await add("boms", "Bills of material", "boms", async () => {
    const where = { projectId: p.id };
    const [count, rows] = [await db.bom.count({ where }), await db.bom.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, code: true, name: true, revision: true, status: true, createdAt: true } })];
    return { count, rows: rows.map((b) => ({ id: b.id, number: `${b.code} r${b.revision}`, date: iso(b.createdAt), status: b.status, amount: null, note: b.name, href: `/boms/${b.id}` })) };
  });
  await add("materialRequirements", "Material requirements", "material-requirements", async () => {
    const where: Prisma.MaterialRequirementWhereInput = { OR: byProjectOrJobcard() };
    const [count, rows] = [await db.materialRequirement.count({ where }), await db.materialRequirement.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true, source: true } })];
    return { count, rows: rows.map((m) => ({ id: m.id, number: m.number, date: iso(m.date), status: m.status, amount: null, note: m.source.replace(/_/g, " ").toLowerCase(), href: `/material-requirements/${m.id}` })) };
  });
  await add("reservations", "Stock reservations", "stock-reservations", async () => {
    const where: Prisma.StockReservationWhereInput = { OR: [{ projectId: p.id }, { refType: "PROJECT", refId: p.id }] };
    const [count, rows] = [await db.stockReservation.count({ where }), await db.stockReservation.findMany({
      where, orderBy: { id: "desc" }, take: DOC_TAKE,
      select: { id: true, qty: true, consumedQty: true, status: true, refType: true, createdAt: true, item: { select: { code: true, name: true } } },
    })];
    return {
      count,
      rows: rows.map((r) => ({
        id: r.id, number: r.item.code, date: iso(r.createdAt), status: r.status, amount: null,
        note: `${r.item.name} · ${fmtQty(n(r.qty))} reserved${n(r.consumedQty) > EPS ? `, ${fmtQty(n(r.consumedQty))} used` : ""} · for ${r.refType.replace(/_/g, " ").toLowerCase()}`,
        href: `/stock-reservations/${r.id}`,
      })),
    };
  });
  await add("requisitions", "Purchase requisitions", "requisitions", async () => {
    const where: Prisma.PurchaseRequisitionWhereInput = { OR: byProjectOrJobcard() };
    const [count, rows] = [await db.purchaseRequisition.count({ where }), await db.purchaseRequisition.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true } })];
    return { count, rows: rows.map((r) => ({ id: r.id, number: r.number, date: iso(r.date), status: r.status, amount: null, note: null, href: `/requisitions/${r.id}` })) };
  });
  await add("purchaseOrders", "Purchase orders", "purchase-orders", async () => {
    const where = { projectId: p.id };
    const [count, rows] = [await db.purchaseOrder.count({ where }), await db.purchaseOrder.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true, total: true, party: { select: { name: true } } } })];
    return { count, rows: rows.map((o) => ({ id: o.id, number: o.number, date: iso(o.date), status: o.status, amount: r2(o.total), note: o.party.name, href: `/purchase-orders/${o.id}` })) };
  });
  await add("grns", "Goods receipts", "grn", async () => {
    const where = { projectId: p.id };
    const [count, rows] = [await db.gRN.count({ where }), await db.gRN.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true, party: { select: { name: true } } } })];
    return { count, rows: rows.map((g) => ({ id: g.id, number: g.number, date: iso(g.date), status: g.status, amount: null, note: g.party.name, href: `/grn/${g.id}` })) };
  });
  await add("vendorBills", "Vendor bills", "vendor-bills", async () => {
    const where = { projectId: p.id };
    const [count, rows] = [await db.vendorBill.count({ where }), await db.vendorBill.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true, total: true, party: { select: { name: true } } } })];
    return { count, rows: rows.map((b) => ({ id: b.id, number: b.number, date: iso(b.date), status: b.status, amount: r2(b.total), note: b.party.name, href: `/vendor-bills/${b.id}` })) };
  });
  await add("issueSlips", "Issue slips", "issue-slips", async () => {
    const where: Prisma.IssueSlipWhereInput = { OR: byProjectOrJobcard() };
    const [count, rows] = [await db.issueSlip.count({ where }), await db.issueSlip.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true } })];
    return { count, rows: rows.map((s) => ({ id: s.id, number: s.number, date: iso(s.date), status: s.status, amount: null, note: null, href: `/issue-slips/${s.id}` })) };
  });
  await add("stockTransfers", "Stock transfers", "stock-transfers", async () => {
    const where: Prisma.StockTransferWhereInput = { OR: byProjectOrJobcard() };
    const [count, rows] = [await db.stockTransfer.count({ where }), await db.stockTransfer.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true } })];
    return { count, rows: rows.map((t) => ({ id: t.id, number: t.number, date: iso(t.date), status: t.status, amount: null, note: null, href: `/stock-transfers/${t.id}` })) };
  });
  await add("production", "Production batches", "production", async () => {
    const where: Prisma.ProductionBatchWhereInput = { OR: byProjectOrJobcard() };
    const [count, rows] = [await db.productionBatch.count({ where }), await db.productionBatch.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true } })];
    return { count, rows: rows.map((b) => ({ id: b.id, number: b.number, date: iso(b.date), status: b.status, amount: null, note: null, href: `/production/${b.id}` })) };
  });
  await add("quality", "Quality checks", "quality", async () => {
    const live = jcIds.length ? (await db.jobcard.findMany({ where: { id: { in: jcIds }, status: { not: "CANCELLED" } }, select: { id: true } })).map((j) => j.id) : [];
    const qcs = await projectQualityChecks(p, live, db);
    const rows = [...qcs].reverse().slice(0, DOC_TAKE);
    return {
      count: qcs.length,
      rows: rows.map((q) => ({ id: q.id, number: q.number, date: iso(q.date), status: q.result, amount: null, note: QC_DERIVED_LABELS[qcDerivedStatus(q)], href: `/quality/${q.id}` })),
    };
  });
  await add("dispatches", "Dispatch challans", "dispatch", async () => {
    if (!soOrJobcard.length) return { count: 0, rows: [] };
    const where: Prisma.DispatchChallanWhereInput = { OR: soOrJobcard };
    const [count, rows] = [await db.dispatchChallan.count({ where }), await db.dispatchChallan.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true, invoiceId: true } })];
    return { count, rows: rows.map((c) => ({ id: c.id, number: c.number, date: iso(c.date), status: c.status, amount: null, note: c.invoiceId ? "Invoiced" : null, href: `/dispatch/${c.id}` })) };
  });
  await add("invoices", "Sales invoices", "invoices", async () => {
    // Raised on the order or a jobcard, or billing one of their challans (as the payment check finds them).
    const or = await projectInvoiceOr(p, jcIds, db);
    if (!or.length) return { count: 0, rows: [] };
    const where: Prisma.SalesInvoiceWhereInput = { OR: or };
    const [count, rows] = [await db.salesInvoice.count({ where }), await db.salesInvoice.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, status: true, total: true } })];
    return { count, rows: rows.map((i) => ({ id: i.id, number: i.number, date: iso(i.date), status: i.status, amount: r2(i.total), note: null, href: `/invoices/${i.id}` })) };
  });
  await add("mrpRuns", "MRP runs", "mrp", async () => {
    const where = { projectId: p.id };
    const [count, rows] = [await db.mrpRun.count({ where }), await db.mrpRun.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, runDate: true, status: true } })];
    return { count, rows: rows.map((r) => ({ id: r.id, number: r.number, date: iso(r.runDate), status: r.status, amount: null, note: null, href: `/mrp/${r.id}` })) };
  });
  await add("expenses", "Expenses", "expenses", async () => {
    const where = { projectId: p.id };
    const [count, rows] = [await db.expense.count({ where }), await db.expense.findMany({ where, orderBy: { id: "desc" }, take: DOC_TAKE, select: { id: true, number: true, date: true, category: true, description: true, amount: true } })];
    return { count, rows: rows.map((e) => ({ id: e.id, number: e.number, date: iso(e.date), status: null, amount: r2(e.amount), note: `${e.category} · ${e.description}`, href: null })) };
  });
  return sections;
}
