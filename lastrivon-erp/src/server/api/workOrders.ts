/**
 * Round 3 · B6 workOrders: the jobcard as a work order.
 *
 * - createDoc("jobcards") hooks (documents.ts): the BOM as a real FK (the "BOM" timeline note is
 *   kept), the inactive-alternate rule shared with production, optional project and sales-order
 *   line links, the approved-BOM rule under Company.requireBomApproval, the duplicate guard and
 *   the planning note text.
 * - Release / unrelease (POST /jobcards/:id/release|unrelease, ext/workOrders.ts): release builds
 *   the work-order material requirement (MR, source WO_RELEASE) for the quantity still to make,
 *   reserves what is free and, on a shortage, refuses (releaseRequiresMaterial) or records a
 *   MATERIAL_SHORT note; autoIndentOnShortage raises the shortage indent either way. A jobcard
 *   without operations gets one per step of its item's active routing first (logic spec #56: the
 *   Apply routing path, in the release transaction); with no routing the release is refused.
 * - Gates (actions.ts hooks; B7/B8a call assertWorkOrderReleased too): with
 *   Company.requireWorkOrderRelease on, an unreleased jobcard cannot start. Jobcards that were
 *   already running count as released (grandfathered).
 * - Cancel (jobcards/status CANCELLED): needs a reason, refused once real work exists (a completed
 *   operation, a live issue slip or production batch), cancels the work-order MRs and releases
 *   every reservation held for the jobcard. CANCELLED is terminal.
 *
 * With every flag off the round-2 behaviour stays: no release is needed, createDoc keeps its call
 * shapes (MRP convert-make passes only bomId) and nothing here blocks.
 */
import type { JobcardStatus, Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, ok, optionalStr, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { getControls } from "@/lib/controls";
import { assertGrant, hasGrant } from "@/lib/grants";
import { assertProjectExecutable, projectForSalesOrder } from "@/lib/projectGate";
import { notifyUsers } from "@/lib/notify";
import { jobcardAccessError, jobcardWriteAccessError } from "@/lib/scoping";
import { explodeBom } from "@/lib/bom";
import { fmtDate, fmtQty } from "@/lib/format";
import { RES_REF, atpSummary, releaseFor } from "@/lib/reservations";
import {
  OPEN_MR_STATUSES,
  buildRequirement,
  cancelRequirementsForJobcard,
  raiseIndentForShortage,
  recordIssue,
  requirementForJobcard,
  requirementLines,
  reserveForRequirement,
  type RequirementLineView,
} from "@/lib/materialRequirements";
import type { ApplyRoutingInput, ApplyRoutingResult } from "./routing";

const EPS = 0.0005;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Jobcard statuses in which a work order is still open (duplicate guard, gates). */
export const OPEN_WORK_ORDER_STATUSES: readonly JobcardStatus[] = ["DRAFT", "IN_PROGRESS", "ON_HOLD"];
/** Sales-order statuses that may take a work order. */
export const WORK_ORDER_SO_STATUSES = ["CONFIRMED", "PROCESSING"] as const;
/** JobcardNote kinds written by this module (the timeline titles them). */
export const WORK_ORDER_NOTE_KINDS = ["RELEASE", "UNRELEASE", "MATERIAL_SHORT", "CANCEL"] as const;

/** The BOM note text that createDoc writes; the detail page and the legacy BOM lookup parse it. */
const BOM_NOTE_RE = /^Planned from BOM (.+?) — /;

/** A required reason: 422 "<ask> (at least 3 characters)" when missing or short, 422 when over 500. */
function reasonOf(v: unknown, ask: string, min = 3, max = 500): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < min) throw new HttpError(`${ask} (at least ${min} characters)`, 422);
  if (s.length > max) throw new HttpError(`The reason is limited to ${max} characters`, 422);
  return s;
}

/** Optional positive id from a body field: absent → null; present but invalid → 422. */
function optionalId(v: unknown, label: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  const id = posInt(v);
  if (!id) throw new HttpError(`Invalid ${label}`, 422);
  return id;
}

const truthy = (v: unknown) => v === true || v === "true" || v === "1" || v === 1;

/* ───────────────────────── createDoc("jobcards") hooks ───────────────────────── */

export type WorkOrderBom = {
  id: number;
  code: string;
  name: string;
  revision: number;
  finishedItemId: number;
  isActive: boolean;
  status: string;
  kind: string;
  projectId: number | null;
};

export type WorkOrderLinks = {
  bom: WorkOrderBom | null;
  /** The BOM is inactive and was used as an alternate (manager, or with a reason). */
  inactiveAlternate: boolean;
  alternateReason: string | null;
  projectId: number | null;
  projectCode: string | null;
  salesOrderLineId: number | null;
  salesOrderLine: {
    id: number;
    itemId: number;
    itemCode: string;
    qty: number;
    salesOrder: { id: number; number: string; partyId: number };
  } | null;
  /** Defaults the jobcard takes from the sales-order line when the body leaves them empty. */
  defaultItemId: number | null;
  defaultPartyId: number | null;
  allowDuplicate: boolean;
  /**
   * The body named the project itself. A project taken over from a project BOM or from the sales
   * order does not arm the duplicate guard (MRP convert-make passes only bomId, also for project BOMs).
   */
  projectGiven: boolean;
};

const BOM_SELECT = {
  id: true, code: true, name: true, revision: true, finishedItemId: true, isActive: true, status: true, kind: true, projectId: true,
} satisfies Prisma.BomSelect;

/**
 * Validate the work-order links of a new jobcard (inside createDoc's transaction):
 * - BOM: must exist (422 "BOM not found"); a SUPERSEDED revision is refused; under
 *   requireBomApproval only an APPROVED BOM; an inactive BOM is an alternate: allowed for
 *   ADMIN/MANAGER or with `alternateBomReason`, else 422 "BOM X is inactive — give a reason to use
 *   this alternate";
 * - salesOrderLineId: the order must be CONFIRMED or PROCESSING and not short-closed;
 * - projectId: given, or taken from the sales order's project or the project BOM; a project BOM
 *   must belong to that project; assertProjectExecutable.
 */
export async function resolveWorkOrderLinks(
  tx: DbClient,
  body: Record<string, unknown>,
  bomId: number | null,
  user: SessionUser,
): Promise<WorkOrderLinks> {
  let projectId = optionalId(body.projectId, "project");
  const projectGiven = projectId !== null;
  const salesOrderLineId = optionalId(body.salesOrderLineId, "sales order line");
  const alternateReason = optionalStr(body.alternateBomReason);
  if (alternateReason && alternateReason.length > 500) throw new HttpError("The alternate-BOM reason is limited to 500 characters", 422);
  const allowDuplicate = truthy(body.allowDuplicate);

  let bom: WorkOrderBom | null = null;
  let inactiveAlternate = false;
  if (bomId) {
    bom = (await tx.bom.findUnique({ where: { id: bomId }, select: BOM_SELECT })) as WorkOrderBom | null;
    if (!bom) throw new HttpError("BOM not found", 422);
    if (bom.status === "SUPERSEDED") {
      throw new HttpError(`BOM ${bom.code} was superseded by a newer revision — pick the current revision`, 422);
    }
    if (bom.status !== "APPROVED") {
      const controls = await getControls(tx);
      if (controls.requireBomApproval) {
        throw new HttpError(`BOM ${bom.code} is not approved yet (${bom.status.toLowerCase().replace(/_/g, " ")}) — only approved BOMs can be used for work orders`, 422);
      }
    }
    if (!bom.isActive) {
      if (!isManager(user) && (!alternateReason || alternateReason.length < 3)) {
        throw new HttpError(`BOM ${bom.code} is inactive — give a reason to use this alternate`, 422);
      }
      inactiveAlternate = true;
    }
  }

  let salesOrderLine: WorkOrderLinks["salesOrderLine"] = null;
  let soProject: { id: number; code: string } | null = null;
  if (salesOrderLineId) {
    const line = await tx.salesOrderLine.findUnique({
      where: { id: salesOrderLineId },
      select: {
        id: true, itemId: true, qty: true,
        item: { select: { code: true } },
        salesOrder: { select: { id: true, number: true, status: true, partyId: true, closedAt: true } },
      },
    });
    if (!line) throw new HttpError("Sales order line not found", 422);
    const so = line.salesOrder;
    if (!(WORK_ORDER_SO_STATUSES as readonly string[]).includes(so.status) || so.closedAt) {
      const state = so.closedAt ? "closed" : so.status.toLowerCase().replace(/_/g, " ");
      throw new HttpError(`Sales order ${so.number} is ${state} — only confirmed or in-process orders take work orders`, 409);
    }
    // The jobcard's customer is the order's customer (as its item is the line's item).
    const bodyPartyId = posInt(body.partyId);
    if (bodyPartyId && bodyPartyId !== so.partyId) {
      throw new HttpError(`Sales order ${so.number} is for another customer — the jobcard's customer must be the order's customer`, 422);
    }
    salesOrderLine = {
      id: line.id, itemId: line.itemId, itemCode: line.item.code, qty: num(line.qty),
      salesOrder: { id: so.id, number: so.number, partyId: so.partyId },
    };
    const p = await projectForSalesOrder(so.id, tx);
    if (p) soProject = { id: p.id, code: p.code };
  }

  if (soProject) {
    if (projectId && projectId !== soProject.id) {
      throw new HttpError(`Sales order ${salesOrderLine!.salesOrder.number} belongs to project ${soProject.code} — link the work order to that project`, 422);
    }
    projectId = soProject.id;
  }
  if (bom && bom.kind === "PROJECT" && bom.projectId) {
    if (projectId && projectId !== bom.projectId) {
      throw new HttpError(`BOM ${bom.code} is a project BOM of another project — pick a standard BOM or this project's BOM`, 422);
    }
    projectId = bom.projectId;
  }
  const project = projectId ? await assertProjectExecutable(projectId, tx, "create a work order for it") : null;

  return {
    bom,
    inactiveAlternate,
    alternateReason: inactiveAlternate ? alternateReason : null,
    projectId: project?.id ?? null,
    projectCode: project?.code ?? null,
    salesOrderLineId: salesOrderLine?.id ?? null,
    salesOrderLine,
    defaultItemId: salesOrderLine?.itemId ?? null,
    defaultPartyId: salesOrderLine?.salesOrder.partyId ?? null,
    allowDuplicate,
    projectGiven,
  };
}

/**
 * The jobcard's item against its links, then the duplicate guard:
 * - the BOM must make the jobcard item (the round-1 message is kept);
 * - the sales-order line must be for the jobcard item;
 * - with a BOM plus a sales-order line or a project given in the body, no other open work order
 *   may exist for the same BOM and line (or project): 409, unless ADMIN/MANAGER passes
 *   allowDuplicate (a split lot). MRP convert-make passes only bomId, so the guard never applies to
 *   it — also not when the project is taken over from a project BOM.
 */
export async function assertWorkOrderTarget(tx: DbClient, links: WorkOrderLinks, jobItemId: number | null, user: SessionUser): Promise<void> {
  const { bom, salesOrderLine } = links;
  if (bom && jobItemId !== null && jobItemId !== bom.finishedItemId) {
    throw new HttpError(`BOM ${bom.code} is for a different item than this jobcard`, 422);
  }
  if (salesOrderLine && jobItemId !== null && jobItemId !== salesOrderLine.itemId) {
    throw new HttpError(`Sales order ${salesOrderLine.salesOrder.number} line is for ${salesOrderLine.itemCode}, not this jobcard's item`, 422);
  }
  if (!bom || (!links.salesOrderLineId && !(links.projectGiven && links.projectId))) return;
  const where: Prisma.JobcardWhereInput = {
    bomId: bom.id,
    status: { in: [...OPEN_WORK_ORDER_STATUSES] },
    ...(links.salesOrderLineId ? { salesOrderLineId: links.salesOrderLineId } : { projectId: links.projectId }),
  };
  const dup = await tx.jobcard.findFirst({ where, orderBy: { id: "asc" }, select: { number: true } });
  if (!dup) return;
  if (links.allowDuplicate && isManager(user)) return;
  const on = links.salesOrderLine ? `sales order ${links.salesOrderLine.salesOrder.number}` : `project ${links.projectCode ?? ""}`.trim();
  throw new HttpError(`Work order ${dup.number} is already open for BOM ${bom.code} on ${on} — open it, or cancel it first`, 409);
}

/** Timeline note for the BOM a jobcard was planned from (kind "BOM"; the round-1 text first). */
export function workOrderBomNote(bom: WorkOrderBom, qtyOrdered: number, links: WorkOrderLinks, user: SessionUser): string {
  let text = `Planned from BOM ${bom.code} — ${bom.name} (rev ${bom.revision}) for ${qtyOrdered} unit(s)`;
  if (links.inactiveAlternate) {
    text += links.alternateReason
      ? ` · inactive alternate BOM used: ${links.alternateReason}`
      : ` · inactive alternate BOM used by ${user.role === "ADMIN" ? "an admin" : "a manager"}`;
  }
  if (links.salesOrderLine) text += ` · for sales order ${links.salesOrderLine.salesOrder.number}`;
  if (links.projectCode) text += ` · project ${links.projectCode}`;
  return text;
}

/** Audit details for the jobcard CREATE row. */
export function workOrderCreateDetails(links: WorkOrderLinks, opsCount: number): Record<string, unknown> {
  return {
    bom: links.bom?.code ?? null,
    inactiveAlternate: links.inactiveAlternate || undefined,
    alternateReason: links.alternateReason ?? undefined,
    projectId: links.projectId,
    salesOrderLineId: links.salesOrderLineId,
    salesOrder: links.salesOrderLine?.salesOrder.number ?? null,
    operations: opsCount,
  };
}

/* ───────────────────────── release state and gates ───────────────────────── */

type GateJobcard = { id: number; number: string; status: string; releasedAt: Date | null };

/** Work has started: an operation started, or a live issue slip or production batch exists. */
export async function workOrderStarted(db: DbClient, jobcardId: number): Promise<boolean> {
  const [ops, slips, batches] = await Promise.all([
    db.jobcardOperation.count({ where: { jobcardId, OR: [{ status: { not: "NOT_STARTED" } }, { startedAt: { not: null } }] } }),
    db.issueSlip.count({ where: { jobcardId, status: { not: "CANCELLED" } } }),
    db.productionBatch.count({ where: { jobcardId, status: { not: "CANCELLED" } } }),
  ]);
  return ops + slips + batches > 0;
}

/**
 * Released, or counts as released: released explicitly, or already running when the release rule
 * came in (IN_PROGRESS / COMPLETED, or ON_HOLD after work started).
 */
export async function isWorkOrderReleased(db: DbClient, jc: GateJobcard): Promise<boolean> {
  if (jc.releasedAt) return true;
  if (jc.status === "IN_PROGRESS" || jc.status === "COMPLETED") return true;
  if (jc.status === "ON_HOLD") return workOrderStarted(db, jc.id);
  return false;
}

/**
 * The release gate (Company.requireWorkOrderRelease): 409 "Release the work order first …" for an
 * unreleased jobcard. A no-op with the flag off and for released or grandfathered jobcards.
 * `what` completes "… so you can't <what>". Callers: operation start, jobcard progress and status
 * (here), operator task start (B7), issue slips and production (B8a).
 */
export async function assertWorkOrderReleased(db: DbClient, jc: GateJobcard, what = "start work on it"): Promise<void> {
  if (jc.releasedAt || jc.status === "IN_PROGRESS" || jc.status === "COMPLETED") return;
  const controls = await getControls(db);
  if (!controls.requireWorkOrderRelease) return;
  if (await isWorkOrderReleased(db, jc)) return;
  throw new HttpError(`Release the work order first: ${jc.number} is not released yet, so you can't ${what}`, 409);
}

/** Same gate by jobcard id (404 when the jobcard is missing). */
export async function assertWorkOrderReleasedById(db: DbClient, jobcardId: number, what?: string): Promise<void> {
  const jc = await db.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, number: true, status: true, releasedAt: true } });
  if (!jc) throw new HttpError("Jobcard not found", 404);
  await assertWorkOrderReleased(db, jc, what);
}

/** The BOM of a jobcard: the bomId FK, else the BOM named in a legacy "BOM" timeline note. */
export async function jobcardBom(db: DbClient, jc: { id: number; bomId: number | null }): Promise<WorkOrderBom | null> {
  if (jc.bomId) return (await db.bom.findUnique({ where: { id: jc.bomId }, select: BOM_SELECT })) as WorkOrderBom | null;
  const note = await db.jobcardNote.findFirst({ where: { jobcardId: jc.id, kind: "BOM" }, orderBy: { id: "asc" }, select: { body: true } });
  const code = note ? BOM_NOTE_RE.exec(note.body)?.[1] ?? null : null;
  return code ? ((await db.bom.findUnique({ where: { code }, select: BOM_SELECT })) as WorkOrderBom | null) : null;
}

/* ───────────────────────── release ───────────────────────── */

export type WorkOrderShortage = Pick<RequirementLineView, "itemId" | "itemCode" | "itemName" | "uom" | "requiredQty" | "reservedQty" | "issuedQty" | "shortQty">;

/** Thrown inside the release transaction to roll it back while keeping the shortage list. */
export class MaterialShortRefusal extends HttpError {
  constructor(message: string, readonly shortages: WorkOrderShortage[]) {
    super(message, 409);
  }
}

function shortageText(shortages: WorkOrderShortage[]): string {
  const head = shortages.slice(0, 4).map((s) => `${s.itemCode} short ${fmtQty(s.shortQty)}${s.uom ? ` ${s.uom}` : ""}`).join(", ");
  return shortages.length > 4 ? `${head} +${shortages.length - 4} more` : head;
}

const RELEASE_JC_SELECT = {
  id: true, number: true, status: true, itemId: true, itemDescription: true, qtyOrdered: true, qtyProduced: true,
  bomId: true, projectId: true, releasedAt: true, releasedById: true, assignedOperatorId: true, projectEngineerId: true,
  scheduleCommittedAt: true,
  operations: { orderBy: { sequence: "asc" }, select: { id: true, sequence: true, processName: true, status: true, startedAt: true, plannedStart: true, plannedEnd: true } },
} satisfies Prisma.JobcardSelect;

type ReleaseJobcard = Prisma.JobcardGetPayload<{ select: typeof RELEASE_JC_SELECT }>;

async function loadForRelease(tx: DbClient, id: number, user: SessionUser): Promise<ReleaseJobcard> {
  const jc = await tx.jobcard.findUnique({ where: { id }, select: RELEASE_JC_SELECT });
  if (!jc) throw new HttpError("Jobcard not found", 404);
  const denied = await jobcardAccessError(user, jc, tx);
  if (denied) throw denied;
  await assertGrant(user, "RELEASE_WO", tx);
  return jc;
}

/** The refusal for a jobcard without operations when no routing can be applied for it. */
export const NO_OPERATIONS_MESSAGE = "Add operations or apply the routing first";

/** Release applies the routing with the Apply routing button's defaults (BOM route the job is built from, else the default route; dates planned). */
const RELEASE_ROUTING_INPUT: ApplyRoutingInput = { mode: "replace", schedule: true };

/** What a release does about a jobcard without operations (null: nothing, it is refused with NO_OPERATIONS_MESSAGE). */
export type ReleaseRouting =
  | { kind: "apply"; source: string; route: string; operations: number; totalHours: number }
  | { kind: "blocked"; message: string; status: number }
  | null;

/**
 * Logic spec #56 — release creates one operation per routing step: for a DRAFT, unreleased jobcard
 * without operations whose item has an active routing, the routing the release applies first
 * (the Apply routing path and its plan). "blocked" when that routing cannot be applied as it
 * stands (its first blocker, e.g. an inactive work center). null — the release keeps refusing with
 * NO_OPERATIONS_MESSAGE — when there is nothing to apply (no item, no active routing), when the
 * jobcard carries a committed finite schedule (Apply routing has its own override for that), or
 * when the releaser could not apply the routing themselves (POST /jobcards/:id/apply-routing:
 * jobcards write and the jobcard write scope).
 */
async function releaseRouting(db: DbClient, jc: ReleaseJobcard, user: SessionUser): Promise<ReleaseRouting> {
  if (jc.operations.length || jc.status !== "DRAFT" || jc.releasedAt || !jc.itemId || jc.scheduleCommittedAt) return null;
  if (!can(user.role, "jobcards", "write") || jobcardWriteAccessError(user, jc)) return null;
  const { planApplyRouting } = await import("./routing");
  const plan = await planApplyRouting(db, jc.id, RELEASE_ROUTING_INPUT);
  if (!plan.source || !plan.operations.length) return null;
  const route = plan.source.routeKind === "BOM" ? `the ${plan.source.bomCode} route of ${plan.source.code}` : `the routing of ${plan.source.code}`;
  const blocker = plan.blockers[0];
  if (blocker) return { kind: "blocked", message: `${NO_OPERATIONS_MESSAGE} — ${route} cannot be applied: ${blocker.message}`, status: blocker.status };
  return { kind: "apply", source: plan.source.code, route, operations: plan.operations.length, totalHours: plan.totalHours };
}

/**
 * releaseRouting for a jobcard by id, for lists that show what Release would do (the approvals inbox
 * lists jobcards without operations whose item has a routing). null when the jobcard is gone.
 */
export async function releaseRoutingFor(db: DbClient, jobcardId: number, user: SessionUser): Promise<ReleaseRouting> {
  const jc = await db.jobcard.findUnique({ where: { id: jobcardId }, select: RELEASE_JC_SELECT });
  return jc ? releaseRouting(db, jc, user) : null;
}

/** Why the jobcard cannot be released now (material aside), or [] — the release action's order. */
async function releaseBlockers(
  tx: DbClient,
  jc: ReleaseJobcard,
  bom: WorkOrderBom | null,
  controls: Awaited<ReturnType<typeof getControls>>,
  routing: ReleaseRouting = null,
): Promise<{ message: string; status: number }[]> {
  const out: { message: string; status: number }[] = [];
  if (jc.status === "CANCELLED" || jc.status === "COMPLETED") {
    out.push({ message: `Jobcard ${jc.number} is ${jc.status.toLowerCase()} — it cannot be released`, status: 409 });
  } else if (jc.releasedAt) out.push({ message: `Work order ${jc.number} is already released`, status: 409 });
  else if (jc.status !== "DRAFT") {
    out.push({
      message: jc.status === "ON_HOLD"
        ? `Jobcard ${jc.number} is on hold — move it back to Draft before releasing`
        : `Jobcard ${jc.number} is already in progress — it counts as released`,
      status: 409,
    });
  }
  // No operations: the routing the release applies (its steps get planned dates), else refused.
  if (!jc.operations.length && routing?.kind !== "apply") {
    out.push(routing?.kind === "blocked" ? { message: routing.message, status: routing.status } : { message: NO_OPERATIONS_MESSAGE, status: 409 });
  }
  if (controls.releaseRequiresSchedule) {
    const missing = jc.operations.filter((o) => !o.plannedStart || !o.plannedEnd);
    if (missing.length) {
      const list = missing.slice(0, 5).map((o) => `${o.sequence} (${o.processName})`).join(", ");
      out.push({ message: `Schedule every operation first — no planned start/end on operation ${list}${missing.length > 5 ? ` +${missing.length - 5} more` : ""}`, status: 409 });
    }
  }
  if (bom && controls.requireBomApproval && bom.status !== "APPROVED") {
    out.push({
      message: bom.status === "SUPERSEDED"
        ? `BOM ${bom.code} was superseded by a newer revision — cancel this jobcard and plan the work order on the current revision`
        : `BOM ${bom.code} is not approved (${bom.status.toLowerCase().replace(/_/g, " ")}) — approve it before releasing`,
      status: 409,
    });
  }
  if (jc.projectId) {
    try {
      await assertProjectExecutable(jc.projectId, tx, "release a work order for it");
    } catch (e) {
      if (e instanceof HttpError) out.push({ message: e.message, status: e.status });
      else throw e;
    }
  }
  return out;
}

const releaseSchema = (body: Record<string, unknown>) => {
  const warehouseId = optionalId(body.warehouseId, "warehouse");
  const notes = optionalStr(body.notes);
  if (notes && notes.length > 500) throw new HttpError("Release notes are limited to 500 characters", 422);
  return { warehouseId, notes };
};

/** The operations a release created from the routing (null when the jobcard already had operations). */
export type ReleaseRoutingApplied = { route: string; operations: number; totalHours: number; plannedStart: string | null; plannedFinish: string | null };

export type ReleaseOutcome =
  | {
    released: true;
    number: string;
    mr: { id: number; number: string } | null;
    reserved: number;
    shortages: WorkOrderShortage[];
    indent: { id: number; number: string; created: boolean } | null;
    routing: ReleaseRoutingApplied | null;
    recipients: number[];
  }
  | {
    released: false;
    number: string;
    mr: { id: number; number: string };
    shortages: WorkOrderShortage[];
    indent: { id: number; number: string; created: boolean } | null;
    /** Kept like the MR and the indent: the operations stay on the unreleased jobcard. */
    routing: ReleaseRoutingApplied | null;
  };

/** Stakeholders told about a release: operator, project engineer, operation department heads. */
async function releaseRecipients(db: DbClient, jc: { id: number; assignedOperatorId: number | null; projectEngineerId: number | null }, actorId: number): Promise<number[]> {
  const heads = await db.jobcardOperation.findMany({
    where: { jobcardId: jc.id, departmentId: { not: null } },
    select: { department: { select: { headUserId: true } } },
  });
  const ids = [jc.assignedOperatorId, jc.projectEngineerId, ...heads.map((h) => h.department?.headUserId)]
    .filter((x): x is number => typeof x === "number" && x !== actorId);
  return [...new Set(ids)];
}

/**
 * A work-order MR built at release for a jobcard that already has material on live issue slips
 * (issued before any MR existed, e.g. while the release rule was off): the net quantity on those
 * slips (issued − returned, less the share the quantity already produced used) is recorded as
 * issued on the new MR, so release reserves only what is still to issue — never the same material
 * twice. Slips without an MR are linked to it, so their later returns come off it. Returns the
 * number of MR lines credited.
 */
async function creditEarlierIssues(tx: DbClient, mrId: number, jc: { id: number; qtyProduced: unknown }, remaining: number): Promise<number> {
  const slips = { jobcardId: jc.id, status: { not: "CANCELLED" as const } };
  const rows = await tx.issueSlipLine.groupBy({
    by: ["itemId"],
    where: { slip: { is: slips } },
    _sum: { qty: true, qtyReturned: true },
  });
  if (!rows.length) return 0;
  const lines = await tx.materialRequirementLine.findMany({ where: { requirementId: mrId }, select: { itemId: true, requiredQty: true } });
  const produced = num(jc.qtyProduced);
  let credited = 0;
  for (const r of rows) {
    const line = lines.find((l) => l.itemId === r.itemId);
    if (!line) continue;
    const net = r3(num(r._sum.qty) - num(r._sum.qtyReturned));
    const usedByProduced = remaining > EPS && produced > EPS ? r3((num(line.requiredQty) / remaining) * produced) : 0;
    const qty = r3(net - usedByProduced);
    if (qty <= EPS) continue;
    await recordIssue(tx, { mrId, itemId: r.itemId, qty });
    credited++;
  }
  await tx.issueSlip.updateMany({ where: { ...slips, materialRequirementId: null }, data: { materialRequirementId: mrId } });
  return credited;
}

/**
 * The release itself, inside the caller's transaction (the API handler, the demo seed). Throws
 * HttpError on a blocker (MaterialShortRefusal when releaseRequiresMaterial refuses without an
 * indent, so the caller's transaction rolls back); returns released: false when the refusal keeps
 * the MR, its reservations and the shortage indent (autoIndentOnShortage). A jobcard without
 * operations first gets one per step of its item's active routing (releaseRouting): the Apply
 * routing path with its ROUTING note and APPLY_ROUTING audit row, rolled back with any refusal.
 */
export async function releaseWorkOrderTx(
  tx: DbClient,
  id: number,
  input: { warehouseId?: number | null; notes?: string | null },
  user: SessionUser,
): Promise<ReleaseOutcome> {
  let jc = await loadForRelease(tx, id, user);
  const controls = await getControls(tx);
  const bom = await jobcardBom(tx, jc);
  const routingPlan = await releaseRouting(tx, jc, user);
  const blockers = await releaseBlockers(tx, jc, bom, controls, routingPlan);
  if (blockers.length) throw new HttpError(blockers[0].message, blockers[0].status);

  // Logic spec #56: one operation per routing step, created before the material is planned.
  let routing: ReleaseRoutingApplied | null = null;
  if (routingPlan?.kind === "apply") {
    const { applyRoutingTx } = await import("./routing");
    const applied: ApplyRoutingResult = await applyRoutingTx(tx, jc.id, RELEASE_ROUTING_INPUT, { id: user.id, email: user.email });
    routing = {
      route: routingPlan.route, operations: applied.created, totalHours: applied.totalHours,
      plannedStart: applied.plannedStart, plannedFinish: applied.plannedFinish,
    };
    jc = await tx.jobcard.findUniqueOrThrow({ where: { id: jc.id }, select: RELEASE_JC_SELECT });
    // The schedule rule now reads the operations just created (their planned dates).
    const after = await releaseBlockers(tx, jc, bom, controls);
    if (after.length) throw new HttpError(after[0].message, after[0].status);
  }
  const routingNote = routing ? ` · ${routing.operations} operation(s) from ${routing.route}` : "";
  const routingDetails = routing ? { routingApplied: { route: routing.route, operations: routing.operations, totalHours: routing.totalHours } } : {};

  // Material: the work-order MR for what is still to make, reserved from free stock.
  let mr: { id: number; number: string } | null = null;
  let reserved = 0;
  let issuedEarlier = 0;
  let shortages: WorkOrderShortage[] = [];
  const remaining = r3(num(jc.qtyOrdered) - num(jc.qtyProduced));
  if (bom && remaining > EPS) {
    const open = await requirementForJobcard(jc.id, tx);
    if (open) mr = { id: open.id, number: open.number };
    else {
      try {
        mr = await buildRequirement(tx, {
          source: "WO_RELEASE", bomId: bom.id, qty: remaining, jobcardId: jc.id, projectId: jc.projectId,
          warehouseId: input.warehouseId, notes: input.notes ?? `Released work order ${jc.number}`,
        }, user);
      } catch (e) {
        // A BOM of service items only has nothing to stock or reserve: release without an MR.
        if (!(e instanceof HttpError) || e.status !== 422 || !/no stocked materials/.test(e.message)) throw e;
      }
    }
    if (mr && !open) issuedEarlier = await creditEarlierIssues(tx, mr.id, jc, remaining);
    if (mr) {
      // Material issued before the MR existed may already cover it (ISSUED): nothing left to reserve.
      const now = await tx.materialRequirement.findUnique({ where: { id: mr.id }, select: { status: true } });
      if (now && (OPEN_MR_STATUSES as readonly string[]).includes(now.status)) {
        reserved = (await reserveForRequirement(tx, mr.id, user)).reserved;
      }
      shortages = (await requirementLines(mr.id, tx)).filter((l) => l.shortQty > EPS);
    }
  }

  let indent: { id: number; number: string; created: boolean } | null = null;
  if (mr && shortages.length && controls.autoIndentOnShortage) {
    const r = await raiseIndentForShortage(tx, mr.id, user);
    if (r.requisitionId && r.number) indent = { id: r.requisitionId, number: r.number, created: r.created };
  }
  if (mr && shortages.length && controls.releaseRequiresMaterial) {
    const message = `Material is short — release refused: ${shortageText(shortages)}`
      + (indent ? ` · shortage indent ${indent.number} ${indent.created ? "raised" : "is open"}` : "");
    if (!indent) throw new MaterialShortRefusal(message, shortages);
    // Keep the MR, its reservations and the indent so purchasing can act; the jobcard stays unreleased.
    await audit(user.email, "RELEASE_REFUSED", "Jobcard", jc.id, tx, {
      userId: user.id,
      details: { materialRequirement: mr.number, requisition: indent.number, shortages: shortages.map((s) => ({ item: s.itemCode, short: s.shortQty })), ...routingDetails },
    });
    return { released: false, number: jc.number, mr, shortages, indent, routing };
  }

  const claim = await tx.jobcard.updateMany({
    where: { id: jc.id, status: "DRAFT", releasedAt: null },
    data: { releasedAt: new Date(), releasedById: user.id, ...(bom && !jc.bomId ? { bomId: bom.id } : {}) },
  });
  if (claim.count !== 1) throw new HttpError("The jobcard changed while releasing — refresh and try again", 409);
  if (shortages.length) {
    await tx.jobcardNote.create({
      data: {
        jobcardId: jc.id, kind: "MATERIAL_SHORT", authorId: user.id,
        body: `Released with material short (${mr?.number ?? "no MR"}): ${shortageText(shortages)}${indent ? ` · shortage indent ${indent.number}` : ""}`.slice(0, 1000),
      },
    });
  }
  await tx.jobcardNote.create({
    data: {
      jobcardId: jc.id, kind: "RELEASE", authorId: user.id,
      body: `Work order released by ${user.name}${routingNote}${mr ? ` · material requirement ${mr.number}, ${fmtQty(reserved)} reserved` : bom ? "" : " · no BOM, no material planned"}${input.notes ? ` · ${input.notes}` : ""}`.slice(0, 1000),
    },
  });
  await audit(user.email, "RELEASE", "Jobcard", jc.id, tx, {
    userId: user.id,
    details: {
      bom: bom?.code ?? null, qty: remaining, materialRequirement: mr?.number ?? null, reserved,
      ...(issuedEarlier ? { linesIssuedBeforeRelease: issuedEarlier } : {}),
      shortages: shortages.map((s) => ({ item: s.itemCode, short: s.shortQty })), requisition: indent?.number ?? null,
      ...routingDetails,
    },
  });
  return { released: true, number: jc.number, mr, reserved, shortages, indent, routing, recipients: await releaseRecipients(tx, jc, user.id) };
}

/**
 * POST /jobcards/:id/release {warehouseId?, notes?} (route: jobcards read; RELEASE_WO checked here).
 * Answers 200 {id, released: true, materialRequirement, reserved, shortages, requisition, routing}
 * or 409 {error, shortages, materialRequirementId?, requisitionId?, requisitionNumber?, routing?} when
 * releaseRequiresMaterial refuses a short release. `routing` describes the operations the release
 * created from the routing (null when the jobcard already had operations).
 */
export async function releaseWorkOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = releaseSchema(body);
  let outcome: ReleaseOutcome;
  try {
    outcome = await prisma.$transaction((tx) => releaseWorkOrderTx(tx, id, input, user), { timeout: 30_000, maxWait: 10_000 });
  } catch (e) {
    if (e instanceof MaterialShortRefusal) {
      return NextResponse.json({ error: e.message, shortages: e.shortages }, { status: 409 });
    }
    throw e;
  }

  if (!outcome.released) {
    return NextResponse.json({
      error: `Material is short — release refused: ${shortageText(outcome.shortages)}${outcome.indent ? ` · shortage indent ${outcome.indent.number} ${outcome.indent.created ? "raised" : "is open"}` : ""}`,
      shortages: outcome.shortages,
      materialRequirementId: outcome.mr.id,
      materialRequirementNumber: outcome.mr.number,
      requisitionId: outcome.indent?.id ?? null,
      requisitionNumber: outcome.indent?.number ?? null,
      routing: outcome.routing,
    }, { status: 409 });
  }
  if (outcome.recipients.length) {
    await notifyUsers(outcome.recipients, {
      type: "INFO",
      title: `Work order ${outcome.number} released${outcome.shortages.length ? " with material short" : ""}`,
      body: outcome.mr
        ? `${outcome.mr.number}: ${fmtQty(outcome.reserved)} reserved${outcome.shortages.length ? ` · short: ${shortageText(outcome.shortages)}` : ""}`
        : `Released by ${user.name}`,
      link: `/jobcards/${id}`,
    });
  }
  return ok({
    id,
    released: true,
    materialRequirement: outcome.mr,
    reserved: outcome.reserved,
    shortages: outcome.shortages,
    requisition: outcome.indent,
    routing: outcome.routing,
  });
}

/* ───────────────────────── unrelease ───────────────────────── */

/** Why a released work order cannot be unreleased, or null. */
async function unreleaseBlocker(db: DbClient, jc: ReleaseJobcard): Promise<string | null> {
  if (!jc.releasedAt) return `Work order ${jc.number} is not released`;
  if (jc.status !== "DRAFT" && jc.status !== "ON_HOLD") {
    return `Jobcard ${jc.number} is ${jc.status.toLowerCase().replace(/_/g, " ")} — it can no longer be unreleased`;
  }
  const started = jc.operations.find((o) => o.status !== "NOT_STARTED" || o.startedAt);
  if (started) return `Operation ${started.sequence} (${started.processName}) has started — the work order can no longer be unreleased`;
  const slip = await db.issueSlip.findFirst({ where: { jobcardId: jc.id, status: { not: "CANCELLED" } }, select: { number: true } });
  if (slip) return `Material was issued on ${slip.number} — return it and cancel the slip before unreleasing`;
  const batch = await db.productionBatch.findFirst({ where: { jobcardId: jc.id, status: { not: "CANCELLED" } }, select: { number: true } });
  if (batch) return `Production batch ${batch.number} exists — cancel it before unreleasing`;
  return null;
}

/** POST /jobcards/:id/unrelease {reason} (route: jobcards read; RELEASE_WO checked here). */
export async function unreleaseWorkOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const reason = reasonOf(body.reason, "Give a reason for unreleasing the work order");
  const result = await prisma.$transaction(async (tx) => {
    const jc = await loadForRelease(tx, id, user);
    const blocker = await unreleaseBlocker(tx, jc);
    if (blocker) throw new HttpError(blocker, 409);
    const claim = await tx.jobcard.updateMany({
      where: { id: jc.id, status: jc.status, releasedAt: { not: null } },
      data: { releasedAt: null, releasedById: null },
    });
    if (claim.count !== 1) throw new HttpError("The jobcard changed while unreleasing — refresh and try again", 409);
    const mrs = await cancelRequirementsForJobcard(tx, jc.id, `Work order ${jc.number} unreleased: ${reason}`, user);
    const released = await releaseFor(tx, RES_REF.JOBCARD, jc.id, `Work order ${jc.number} unreleased: ${reason}`);
    await tx.jobcardNote.create({ data: { jobcardId: jc.id, kind: "UNRELEASE", authorId: user.id, body: `Unreleased: ${reason}`.slice(0, 1000) } });
    await audit(user.email, "UNRELEASE", "Jobcard", jc.id, tx, {
      userId: user.id,
      details: { reason, materialRequirementsCancelled: mrs, jobcardReservationsReleased: released },
    });
    return { number: jc.number, mrs, recipients: await releaseRecipients(tx, jc, user.id) };
  }, { timeout: 30_000, maxWait: 10_000 });
  if (result.recipients.length) {
    await notifyUsers(result.recipients, { type: "INFO", title: `Work order ${result.number} unreleased`, body: reason, link: `/jobcards/${id}` });
  }
  return ok({ id, released: false, materialRequirementsCancelled: result.mrs });
}

/* ───────────────────────── cancel (jobcards/status CANCELLED) ───────────────────────── */

/** Why the jobcard cannot be cancelled, or null. */
export async function cancelBlocker(db: DbClient, jobcardId: number): Promise<string | null> {
  const done = await db.jobcardOperation.findFirst({ where: { jobcardId, status: "COMPLETED" }, orderBy: { sequence: "asc" }, select: { sequence: true, processName: true } });
  if (done) return `Operation ${done.sequence} (${done.processName}) is completed — a jobcard with finished work cannot be cancelled`;
  const slip = await db.issueSlip.findFirst({ where: { jobcardId, status: { not: "CANCELLED" } }, orderBy: { id: "asc" }, select: { number: true, status: true } });
  if (slip?.status === "CONSUMED") return `Material on issue slip ${slip.number} was consumed — a jobcard that used material cannot be cancelled`;
  if (slip) return `Issue slip ${slip.number} is live — return the material and cancel the slip first`;
  const batch = await db.productionBatch.findFirst({ where: { jobcardId, status: { not: "CANCELLED" } }, orderBy: { id: "asc" }, select: { number: true } });
  if (batch) return `Production batch ${batch.number} exists — cancel it first`;
  // An open vendor work order would be orphaned (and a draft one could still be issued to the vendor).
  const vwo = await db.vendorWorkOrder.findFirst({
    where: { jobcardId, status: { notIn: ["COMPLETED", "CANCELLED"] } },
    orderBy: { id: "asc" },
    select: { number: true, status: true },
  });
  if (vwo) return `Vendor work order ${vwo.number} is ${vwo.status.toLowerCase().replace(/_/g, " ")} — complete or cancel it first`;
  return null;
}

/**
 * jobcards/status → CANCELLED with {cancelReason | reason}: refused once real work exists; cancels
 * the work-order MRs (their shortage indents are withdrawn) and releases every JOBCARD reservation.
 */
export async function cancelJobcard(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const reason = reasonOf(body.cancelReason ?? body.reason, "Give a reason for cancelling the jobcard");
  const result = await prisma.$transaction(async (tx) => {
    const jc = await tx.jobcard.findUnique({ where: { id }, select: { id: true, number: true, status: true, assignedOperatorId: true, projectEngineerId: true } });
    if (!jc) throw new HttpError("Jobcard not found", 404);
    if (jc.status === "CANCELLED") throw new HttpError(`Jobcard ${jc.number} is already cancelled`, 409);
    if (jc.status === "COMPLETED") throw new HttpError(`Jobcard ${jc.number} is completed — revert it before cancelling`, 409);
    const blocker = await cancelBlocker(tx, jc.id);
    if (blocker) throw new HttpError(blocker, 409);
    const claim = await tx.jobcard.updateMany({
      where: { id, status: jc.status },
      data: { status: "CANCELLED", cancelReason: reason, cancelledAt: new Date() },
    });
    if (claim.count !== 1) throw new HttpError("The jobcard changed while cancelling — refresh and try again", 409);
    const why = `Jobcard ${jc.number} cancelled: ${reason}`;
    const mrs = await cancelRequirementsForJobcard(tx, jc.id, why, user);
    const released = await releaseFor(tx, RES_REF.JOBCARD, jc.id, why);
    await tx.jobcardNote.create({ data: { jobcardId: jc.id, kind: "CANCEL", authorId: user.id, body: `Cancelled: ${reason}`.slice(0, 1000) } });
    await audit(user.email, "CANCEL", "Jobcard", jc.id, tx, {
      userId: user.id,
      details: { from: jc.status, to: "CANCELLED", reason, materialRequirementsCancelled: mrs, jobcardReservationsReleased: released },
    });
    return { number: jc.number, mrs, recipients: await releaseRecipients(tx, jc, user.id) };
  });
  if (result.recipients.length) {
    await notifyUsers(result.recipients, { type: "INFO", title: `Jobcard ${result.number} cancelled`, body: reason, link: `/jobcards/${id}` });
  }
  return ok({ id, status: "CANCELLED", materialRequirementsCancelled: result.mrs });
}

/**
 * Hook for actions.ts jobcards/status (after the COMPLETED-revert branch): CANCELLED is terminal and
 * runs the cancel flow; IN_PROGRESS passes the release gate. Returns a Response when it handled the
 * request, null to let the plain status update run.
 */
export async function jobcardStatusHook(
  jc: { id: number; number: string; status: string; releasedAt: Date | null },
  requested: string,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response | null> {
  if (jc.status === "CANCELLED") {
    throw new HttpError(
      requested === "CANCELLED" ? `Jobcard ${jc.number} is already cancelled` : `Jobcard ${jc.number} is cancelled — create a new jobcard instead of reopening it`,
      409,
    );
  }
  if (requested === "CANCELLED") return cancelJobcard(jc.id, body, user);
  if (requested === "IN_PROGRESS") await assertWorkOrderReleased(prisma, jc, "start it");
  return null;
}

/* ───────────────────────── read model for the detail page and GET ───────────────────────── */

export type WorkOrderMaterialLine = {
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  requiredQty: number;
  reservedQty: number;
  issuedQty: number;
  /** Free to promise (ATP, any nettable store); null when the viewer cannot read stock. */
  freeQty: number | null;
  shortQty: number;
};

export type WorkOrderReleaseView = {
  jobcardId: number;
  number: string;
  status: string;
  released: boolean;
  /** Counts as released without an explicit release (already running). */
  grandfathered: boolean;
  releasedAt: string | null;
  releasedBy: string | null;
  flags: {
    requireWorkOrderRelease: boolean;
    releaseRequiresMaterial: boolean;
    releaseRequiresSchedule: boolean;
    autoIndentOnShortage: boolean;
    requireBomApproval: boolean;
  };
  /** The viewer holds RELEASE_WO and can see the jobcard. */
  canRelease: boolean;
  /** Reasons the Release action would refuse now (material aside), first one first. */
  blockers: string[];
  unreleaseBlocker: string | null;
  bom: { id: number; code: string; revision: number; status: string; isActive: boolean; fromNote: boolean } | null;
  remainingQty: number;
  requirement: { id: number; number: string; status: string } | null;
  /** MR lines when an MR exists, else a preview of the BOM explosion against free stock. */
  material: WorkOrderMaterialLine[];
  materialPreview: boolean;
  shortCount: number;
  indent: { id: number; number: string; status: string } | null;
  scheduleMissing: { sequence: number; processName: string }[];
  /**
   * The jobcard has no operations and Release creates them from this routing first (one per step,
   * planned dates); null otherwise. A routing that cannot be applied shows up in `blockers`.
   */
  routingOnRelease: { route: string; operations: number; totalHours: number } | null;
};

/** Everything the Release panel and GET /jobcards/:id/release-preview show. Read-only. */
export async function workOrderReleaseView(user: SessionUser, jobcardId: number, db: DbClient = prisma): Promise<WorkOrderReleaseView> {
  const jc = await db.jobcard.findUnique({ where: { id: jobcardId }, select: RELEASE_JC_SELECT });
  if (!jc) throw new HttpError("Jobcard not found", 404);
  const denied = await jobcardAccessError(user, jc, db);
  if (denied) throw denied;
  const [controls, bom, canRelease, releasedBy] = await Promise.all([
    getControls(db),
    jobcardBom(db, jc),
    hasGrant(user, "RELEASE_WO", db),
    jc.releasedById ? db.user.findUnique({ where: { id: jc.releasedById }, select: { name: true } }) : Promise.resolve(null),
  ]);
  const released = await isWorkOrderReleased(db, jc);
  const routing = canRelease ? await releaseRouting(db, jc, user) : null;
  const blockers = (await releaseBlockers(db, jc, bom, controls, routing)).map((b) => b.message);
  const unreleaseBlockerText = jc.releasedAt ? await unreleaseBlocker(db, jc) : null;
  const remaining = Math.max(0, r3(num(jc.qtyOrdered) - num(jc.qtyProduced)));
  const canStock = can(user.role, "stock", "read");

  const open = await requirementForJobcard(jc.id, db);
  const latest = open
    ? { id: open.id, number: open.number, status: open.status }
    : await db.materialRequirement.findFirst({
      where: { jobcardId: jc.id, source: { not: "BOM_APPROVAL" } },
      orderBy: { id: "desc" },
      select: { id: true, number: true, status: true },
    });
  let material: WorkOrderMaterialLine[] = [];
  let materialPreview = false;
  if (latest && latest.status !== "CANCELLED") {
    const lines = open ? open.lines : await requirementLines(latest.id, db);
    const atp = canStock && lines.length ? await atpSummary(lines.map((l) => l.itemId), db) : null;
    material = lines.map((l) => ({
      itemId: l.itemId, itemCode: l.itemCode, itemName: l.itemName, uom: l.uom,
      requiredQty: l.requiredQty, reservedQty: l.reservedQty, issuedQty: l.issuedQty,
      freeQty: atp ? Math.max(0, atp.get(l.itemId)?.atp ?? 0) : null,
      shortQty: l.shortQty,
    }));
  } else if (bom && remaining > EPS) {
    try {
      const { leaves } = await explodeBom(bom.id, remaining, db);
      const merged = new Map<number, WorkOrderMaterialLine>();
      for (const l of leaves) {
        const cur = merged.get(l.itemId) ?? {
          itemId: l.itemId, itemCode: l.itemCode, itemName: l.itemName, uom: l.uom ?? null,
          requiredQty: 0, reservedQty: 0, issuedQty: 0, freeQty: null, shortQty: 0,
        };
        cur.requiredQty = r3(cur.requiredQty + num(l.qtyPlanned));
        merged.set(l.itemId, cur);
      }
      const service = new Set(
        (await db.item.findMany({ where: { id: { in: [...merged.keys()] }, type: "SERVICE" }, select: { id: true } })).map((i) => i.id),
      );
      const rows = [...merged.values()].filter((l) => !service.has(l.itemId) && l.requiredQty > EPS);
      const atp = rows.length ? await atpSummary(rows.map((l) => l.itemId), db) : null;
      material = rows.map((l) => {
        const free = Math.max(0, atp?.get(l.itemId)?.atp ?? 0);
        return { ...l, freeQty: canStock ? free : null, shortQty: Math.max(0, r3(l.requiredQty - free)) };
      });
      materialPreview = true;
    } catch (e) {
      if (!(e instanceof HttpError)) throw e; // a broken BOM explodes nothing; release reports it
    }
  }
  const indent = await db.purchaseRequisition.findFirst({
    where: { jobcardId: jc.id, source: "MR_SHORTAGE" },
    orderBy: { id: "desc" },
    select: { id: true, number: true, status: true },
  });
  return {
    jobcardId: jc.id,
    number: jc.number,
    status: jc.status,
    released,
    grandfathered: released && !jc.releasedAt,
    releasedAt: jc.releasedAt ? jc.releasedAt.toISOString() : null,
    releasedBy: releasedBy?.name ?? null,
    flags: {
      requireWorkOrderRelease: controls.requireWorkOrderRelease,
      releaseRequiresMaterial: controls.releaseRequiresMaterial,
      releaseRequiresSchedule: controls.releaseRequiresSchedule,
      autoIndentOnShortage: controls.autoIndentOnShortage,
      requireBomApproval: controls.requireBomApproval,
    },
    canRelease,
    blockers,
    unreleaseBlocker: unreleaseBlockerText,
    bom: bom ? { id: bom.id, code: bom.code, revision: bom.revision, status: bom.status, isActive: bom.isActive, fromNote: !jc.bomId } : null,
    remainingQty: remaining,
    requirement: latest ? { id: latest.id, number: latest.number, status: latest.status } : null,
    material,
    materialPreview,
    shortCount: material.filter((l) => l.shortQty > EPS).length,
    indent: indent ? { id: indent.id, number: indent.number, status: indent.status } : null,
    scheduleMissing: jc.operations.filter((o) => !o.plannedStart || !o.plannedEnd).map((o) => ({ sequence: o.sequence, processName: o.processName })),
    routingOnRelease: routing?.kind === "apply" ? { route: routing.route, operations: routing.operations, totalHours: routing.totalHours } : null,
  };
}

/* ───────────────────────── completion readiness items ───────────────────────── */

export type WorkOrderReadinessItem = {
  key: "released" | "material";
  label: string;
  ok: boolean;
  blocking: boolean;
  detail: string;
  status: number;
};

/**
 * Extra "Ready to complete?" rows: "Work order released" (blocking, only while
 * requireWorkOrderRelease is on) and "Material requirement issued" (advisory, only when the
 * jobcard has a work-order MR). Nothing is added with the flag off and no MR, so legacy readiness
 * is unchanged.
 */
export async function workOrderReadinessItems(
  db: DbClient,
  jc: { id: number; number: string; status: string; releasedAt: Date | null },
): Promise<{ released: WorkOrderReadinessItem | null; material: WorkOrderReadinessItem | null }> {
  const controls = await getControls(db);
  let released: WorkOrderReadinessItem | null = null;
  if (controls.requireWorkOrderRelease) {
    const isReleased = await isWorkOrderReleased(db, jc);
    released = {
      key: "released", label: "Work order released", blocking: true, ok: isReleased, status: 409,
      detail: isReleased
        ? jc.releasedAt ? `Released ${fmtDate(jc.releasedAt)}` : "Counts as released (work had already started)"
        : `Release the work order first: ${jc.number} is not released yet`,
    };
  }
  const mrs = await db.materialRequirement.findMany({
    where: { jobcardId: jc.id, source: { not: "BOM_APPROVAL" }, status: { not: "CANCELLED" } },
    orderBy: { id: "asc" },
    select: { number: true, status: true, lines: { select: { requiredQty: true, issuedQty: true } } },
  });
  let material: WorkOrderReadinessItem | null = null;
  if (mrs.length) {
    const openOnes = mrs.filter((m) => (OPEN_MR_STATUSES as readonly string[]).includes(m.status));
    const lines = mrs.flatMap((m) => m.lines);
    const issuedLines = lines.filter((l) => num(l.issuedQty) >= num(l.requiredQty) - EPS).length;
    material = {
      key: "material", label: "Material requirement issued", blocking: false, ok: openOnes.length === 0, status: 200,
      detail: openOnes.length
        ? `${openOnes.map((m) => m.number).join(", ")}: ${issuedLines} of ${lines.length} material line(s) fully issued`
        : `${mrs.map((m) => m.number).join(", ")} ${mrs.length === 1 ? "is" : "are"} issued or closed`,
    };
  }
  return { released, material };
}
