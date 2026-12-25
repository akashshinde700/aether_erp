/**
 * Round 3 · B7 opExecution: running a jobcard's operations on the shop floor.
 *
 * - Status changes (POST /jobcards/:id/operations/:opId/status → actions.ts runOperationStatus →
 *   changeOperationStatus here). The round-1 rules are kept word for word (row scope, operator
 *   tasks, skip needs a manager and a reason) and B7 adds:
 *   · sequence gate (Company.enforceOperationSequence): start / complete with an earlier group open,
 *     or with a completed earlier operation still waiting for its in-process QC, answers 409
 *     {code: "SEQUENCE_BLOCKED", blockers} "Finish operation N (name) first", unless an Admin /
 *     Manager gives `overrideReason` (stored on the operation, audited SEQUENCE_OVERRIDE; it waives
 *     the gate for that operation until it is reset);
 *   · reset guard (always on): IN_PROGRESS → NOT_STARTED stays free while no output is booked;
 *     leaving COMPLETED or SKIPPED (to NOT_STARTED, IN_PROGRESS, …) needs a manager and a `reason`
 *     and answers 409 once a later sequence has started; resetting booked output needs a manager too;
 *   · start: starter recorded (startedById), qtyIn snapshot, the work-order release gate also for a
 *     direct NOT_STARTED → COMPLETED, and a project jobcard's first start moves its PLANNING project
 *     to ACTIVE (startProjectTx, system mode);
 *   · completion: completedById; with no booked output a default entry (good = qtyIn) is written;
 *     an operation that needs inspection (its own flag or its routing operation's) raises a PENDING
 *     IN_PROCESS gate QC (createGateCheck, operationId) unless one is already pending.
 * - Operator task actions (operationTasks.ts) call assertTaskMayStartTx / afterTaskStatusChangeTx
 *   for the same gates and effects when tasks drive the operation status.
 * - Entries (POST /jobcard-operations/:id/entries): good / rejected / rework quantities, hours
 *   (0-720, added to actualHours), machine, operator, date and remarks. qtyIn is the ordered
 *   quantity for the first group, else the smallest good quantity of the previous group; booked
 *   good + rejected + rework may not pass qtyIn × (1 + productionTolerancePct / 100) unless a
 *   manager gives `overrideReason` (422 {code: "QTY_OVER_TOLERANCE"}). `reworkCleared` takes parts
 *   back out of rework (stored as a negative rework on the entry, so the rework balance stays
 *   right). A RETIRED machine is refused (422); an open downtime on the machine is only a warning.
 *   `complete: true` completes the operation after the entry. GET lists entries with the summary.
 *   Hours-only entries (set-up time) measure no output: qtyIn of the next group and the default
 *   entry at completion go by booked quantities, not by the entry count.
 * - Reversal (POST /jobcard-operations/:id/entries/:entryId/reverse {reason}, Admin / Manager, open
 *   operations only): a reversing entry books the negative quantities and hours; entries are never
 *   deleted or edited. It is refused (409) when less good output would leave a later operation
 *   holding more than its input allows. A reset that leaves booked output keeps startedAt, so a
 *   routing "replace" still sees the operation as started and cannot cascade-delete its entries.
 *
 * With Company.enforceOperationSequence off and no new data (entries, inspection flags) the round-1
 * behaviour is unchanged (security-authz-fixes pins: any sequence may start, an in-progress
 * operation goes back to not started without a reason).
 */
import type { Jobcard, Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, ok, optionalStr, posInt } from "@/lib/api";
import { getControls } from "@/lib/controls";
import { grantHolders } from "@/lib/grants";
import { notifyUsers } from "@/lib/notify";
import { jobcardAccessError } from "@/lib/scoping";
import { startProjectTx } from "@/lib/projectGate";
import { createGateCheck } from "@/lib/qcGate";
import { qcDerivedStatus } from "@/lib/qcGate/meta";
import { businessDay, fmtDate, fmtQty, todayISO } from "@/lib/format";
import {
  blockerMessage,
  blockers as sequenceBlockers,
  bookedQty,
  displayOperationStatus,
  operationQtyCap,
  operationQtyIn,
  operationRefs,
  overQtyCap,
  type OpStatusKey,
  type SequenceBlocker,
  type SequenceOp,
} from "@/lib/opSequence";
import { assertWorkOrderReleased } from "./workOrders";

const EPS = 0.0005;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const dec = (v: { toString(): string } | number | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));

/** Remark of the entry written when an operation is completed with no output booked. */
export const DEFAULT_ENTRY_REMARK = "Recorded at completion: no output was booked, so the incoming quantity counts as good";
/** Most hours one entry may book (30 days round the clock). */
export const MAX_ENTRY_HOURS = 720;

/* ═════════════════════════ errors ═════════════════════════ */

/** A gate refusal that carries machine-readable data for the UI (`code` plus extra fields). */
export class OperationGateError extends HttpError {
  readonly code: string;
  readonly extra: Record<string, unknown>;
  constructor(message: string, status: number, code: string, extra: Record<string, unknown> = {}) {
    super(message, status);
    this.name = "OperationGateError";
    this.code = code;
    this.extra = extra;
  }
}

/** JSON response of a gate refusal: {error, code, ...extra}. */
export function gateErrorResponse(error: OperationGateError): Response {
  return NextResponse.json({ error: error.message, code: error.code, ...error.extra }, { status: error.status });
}

function reasonOf(raw: unknown, ask: string): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) throw new HttpError(ask, 422);
  if (text.length < 3) throw new HttpError(`${ask} (at least 3 characters)`, 422);
  if (text.length > 500) throw new HttpError("The reason is limited to 500 characters", 422);
  return text;
}

/* ═════════════════════════ sequence state ═════════════════════════ */

const GATE_QC_WHERE = { OR: [{ stage: "IN_PROCESS" }, { autoCreated: true }] } satisfies Prisma.QualityCheckWhereInput;

const SEQ_OP_SELECT = {
  id: true,
  jobcardId: true,
  sequence: true,
  processName: true,
  status: true,
  assignedTo: true,
  departmentId: true,
  startedAt: true,
  completedAt: true,
  inspectionRequired: true,
  routingOperation: { select: { inspectionRequired: true } },
  qtyIn: true,
  qtyGood: true,
  qtyRejected: true,
  qtyRework: true,
  actualHours: true,
  estimatedHours: true,
  machineId: true,
  overrideReason: true,
  qualityChecks: {
    where: GATE_QC_WHERE,
    orderBy: { id: "desc" },
    take: 1,
    select: { id: true, number: true, result: true, rejectDisposition: true, inspectionStartedAt: true, dispositionPostedAt: true, autoCreated: true, stage: true },
  },
  _count: { select: { entries: true, assignees: true } },
} satisfies Prisma.JobcardOperationSelect;

type SeqOpRow = Prisma.JobcardOperationGetPayload<{ select: typeof SEQ_OP_SELECT }>;

/** One operation as the sequence rules, the quantity flow and the jobcard page read it. */
export type ExecOp = SequenceOp & {
  jobcardId: number;
  status: OpStatusKey;
  assignedTo: string | null;
  departmentId: number | null;
  startedAt: Date | null;
  completedAt: Date | null;
  inspectionRequired: boolean;
  qtyIn: number | null;
  qtyGood: number;
  qtyRejected: number;
  qtyRework: number;
  actualHours: number | null;
  estimatedHours: number | null;
  machineId: number | null;
  overrideReason: string | null;
  entryCount: number;
  taskCount: number;
  inspectionQc: SeqOpRow["qualityChecks"][number] | null;
};

/** Inspection is required by the operation's own flag or by the routing operation it was copied from. */
export function inspectionRequiredFor(op: { inspectionRequired: boolean; routingOperation?: { inspectionRequired: boolean } | null }): boolean {
  return op.inspectionRequired || Boolean(op.routingOperation?.inspectionRequired);
}

function toExecOp(row: SeqOpRow): ExecOp {
  const qc = row.qualityChecks[0] ?? null;
  return {
    id: row.id,
    jobcardId: row.jobcardId,
    sequence: row.sequence,
    processName: row.processName,
    status: row.status,
    assignedTo: row.assignedTo,
    departmentId: row.departmentId,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    inspectionRequired: inspectionRequiredFor(row),
    inspection: qc ? { id: qc.id, number: qc.number, result: qc.result, rejectDisposition: qc.rejectDisposition } : null,
    inspectionQc: qc,
    qtyIn: dec(row.qtyIn),
    qtyGood: Number(row.qtyGood),
    qtyRejected: Number(row.qtyRejected),
    qtyRework: Number(row.qtyRework),
    actualHours: dec(row.actualHours),
    estimatedHours: dec(row.estimatedHours),
    machineId: row.machineId,
    overrideReason: row.overrideReason,
    entryCount: row._count.entries,
    taskCount: row._count.assignees,
  };
}

/** Every operation of a jobcard in sequence order, with what the B7 rules need. */
export async function loadSequenceOps(db: DbClient, jobcardId: number): Promise<ExecOp[]> {
  const rows = await db.jobcardOperation.findMany({
    where: { jobcardId },
    orderBy: [{ sequence: "asc" }, { id: "asc" }],
    select: SEQ_OP_SELECT,
  });
  return rows.map(toExecOp);
}

/** The first later operation that has started (running, completed or holding booked output), if any. */
function laterStarted(ops: ExecOp[], op: { id: number; sequence: number }): ExecOp | null {
  return ops.find((o) => o.id !== op.id && o.sequence > op.sequence && (o.status === "IN_PROGRESS" || o.status === "COMPLETED" || bookedQty(o) > EPS)) ?? null;
}

/**
 * The sequence gate (Company.enforceOperationSequence) for starting or completing `op`. A no-op with
 * the flag off or without blockers. A stored override waives it; an Admin / Manager may give one now
 * (`overrideReason`, stored and audited SEQUENCE_OVERRIDE). Otherwise 409 {code: SEQUENCE_BLOCKED}.
 */
export async function assertSequenceAllows(
  tx: DbClient,
  input: {
    op: Pick<ExecOp, "id" | "sequence" | "processName" | "overrideReason">;
    ops: ExecOp[];
    action: "start" | "complete";
    user: SessionUser;
    overrideReason?: string | null;
  },
): Promise<{ overridden: string | null; blockers: SequenceBlocker[] }> {
  const controls = await getControls(tx);
  if (!controls.enforceOperationSequence) return { overridden: null, blockers: [] };
  const list = sequenceBlockers(input.op, input.ops);
  if (!list.length) return { overridden: null, blockers: [] };
  if (input.op.overrideReason) return { overridden: input.op.overrideReason, blockers: list };
  const given = typeof input.overrideReason === "string" ? input.overrideReason.trim() : "";
  if (given) {
    if (!isManager(input.user)) throw new HttpError("Only Admin or Manager can override the operation sequence", 403);
    const reason = reasonOf(given, "Give a reason for running this operation out of sequence");
    await tx.jobcardOperation.update({ where: { id: input.op.id }, data: { overrideReason: reason } });
    await audit(input.user.email, "SEQUENCE_OVERRIDE", "JobcardOperation", input.op.id, tx, {
      userId: input.user.id,
      details: {
        action: input.action,
        reason,
        blockers: list.map((b) => `${b.sequence} ${b.processName} (${b.reason.replace(/_/g, " ").toLowerCase()})`),
      },
    });
    return { overridden: reason, blockers: list };
  }
  throw new OperationGateError(blockerMessage(list), 409, "SEQUENCE_BLOCKED", { blockers: list, canOverride: isManager(input.user) });
}

/* ═════════════════════════ access ═════════════════════════ */

type OperationScope = { departmentId: number | null; assignees: { userId: number }[] };
type JobcardScope = { id: number; assignedOperatorId: number | null; projectEngineerId: number | null };

/**
 * Who may move or book an operation (the round-1 runOperationStatus rules): a Department Head only
 * their department's operations, a Project Engineer only the jobcards they own, an operator only the
 * jobcard they are assigned to or an operation they hold a task on.
 */
async function assertOperationOwner(tx: DbClient, user: SessionUser, jc: JobcardScope, op: OperationScope): Promise<void> {
  if (user.role === "DEPARTMENT_HEAD") {
    const deptId = user.departmentId !== undefined
      ? user.departmentId
      : (await tx.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId ?? null;
    if (!deptId || op.departmentId !== deptId) {
      throw new HttpError("This operation belongs to another department", 403);
    }
  } else if (user.role === "PROJECT_ENGINEER") {
    if (jc.projectEngineerId !== user.id) {
      throw new HttpError("Only the project's own Project Engineer can update its operations", 403);
    }
  } else if (user.role === "OPERATOR") {
    if (jc.assignedOperatorId !== user.id && !op.assignees.some((task) => task.userId === user.id)) {
      throw new HttpError("This operation is not assigned to you", 403);
    }
  }
}

/** Read access to an operation: the jobcard's row scope, or an operator holding a task on it. */
async function operationReadDenied(db: DbClient, user: SessionUser, jc: JobcardScope, op: OperationScope): Promise<Response | null> {
  if (user.role === "OPERATOR" && op.assignees.some((task) => task.userId === user.id)) return null;
  return jobcardAccessError(user, jc, db);
}

/* ═════════════════════════ effects ═════════════════════════ */

type ProjectStart = { id: number; code: string; started: boolean };

async function startEffectsTx(
  tx: DbClient,
  jc: Pick<Jobcard, "id" | "qtyOrdered" | "projectId">,
  opId: number,
  ops: ExecOp[],
  user: SessionUser,
): Promise<{ qtyIn: number; project: ProjectStart | null; warnings: string[] }> {
  const self = ops.find((o) => o.id === opId);
  const qtyIn = self ? operationQtyIn(self, ops, Number(jc.qtyOrdered)) : r3(Number(jc.qtyOrdered));
  await tx.jobcardOperation.update({ where: { id: opId }, data: { qtyIn } });
  const warnings: string[] = [];
  let project: ProjectStart | null = null;
  if (jc.projectId) {
    const res = await startProjectTx(tx, jc.projectId, user, { system: true });
    if (res.project) project = { id: res.project.id, code: res.project.code, started: res.started };
    if (!res.started && res.project?.status === "PLANNING" && res.reason) warnings.push(`${res.reason} — it stays in planning`);
  }
  return { qtyIn, project, warnings };
}

type CreatedQc = { id: number; number: string; created: boolean };

async function completionEffectsTx(
  tx: DbClient,
  jc: Pick<Jobcard, "id" | "number" | "qtyOrdered">,
  opId: number,
  user: SessionUser,
): Promise<{ qtyIn: number; defaultEntryId: number | null; qualityCheck: CreatedQc | null; ref: string; processName: string }> {
  const ops = await loadSequenceOps(tx, jc.id);
  const self = ops.find((o) => o.id === opId);
  if (!self) throw new HttpError("Operation not found on this jobcard", 404);
  const qtyIn = operationQtyIn(self, ops, Number(jc.qtyOrdered));
  let good = self.qtyGood;
  let defaultEntryId: number | null = null;
  // No quantity booked (no entries, or only set-up hours): the incoming quantity counts as good, so
  // the next operations still receive it. Booked output (even all rejected) is left as booked.
  if (bookedQty(self) <= EPS) {
    const entry = await tx.jobcardOperationEntry.create({
      data: { operationId: opId, date: businessDay(), qtyGood: qtyIn, createdById: user.id, remarks: DEFAULT_ENTRY_REMARK },
      select: { id: true },
    });
    defaultEntryId = entry.id;
    good = qtyIn;
    await tx.jobcardOperation.update({ where: { id: opId }, data: { qtyIn, qtyGood: qtyIn } });
  } else {
    await tx.jobcardOperation.update({ where: { id: opId }, data: { qtyIn } });
  }
  const ref = operationRefs(jc.number, ops).get(opId) ?? `${jc.number}/${self.sequence}`;
  let qualityCheck: CreatedQc | null = null;
  if (self.inspectionRequired) {
    const pending = await tx.qualityCheck.findFirst({
      where: { operationId: opId, result: "PENDING", ...GATE_QC_WHERE },
      orderBy: { id: "desc" },
      select: { id: true, number: true, inspectionStartedAt: true, inspectedQty: true },
    });
    if (pending) {
      // Re-completed after a reopen: the waiting inspection covers the good quantity as it is now
      // (left alone once the inspector has started).
      if (!pending.inspectionStartedAt && Math.abs(Number(pending.inspectedQty ?? 0) - good) > EPS) {
        await tx.qualityCheck.updateMany({ where: { id: pending.id, result: "PENDING", inspectionStartedAt: null }, data: { inspectedQty: r3(good) } });
      }
      qualityCheck = { id: pending.id, number: pending.number, created: false };
    } else {
      const qc = await createGateCheck(tx, {
        stage: "IN_PROCESS",
        refType: "JOBCARD",
        refNo: jc.number,
        jobcardId: jc.id,
        operationId: opId,
        inspectedQty: good,
        remarks: `In-process inspection of ${ref} ${self.processName} (${fmtQty(good)} good)`,
      }, user);
      qualityCheck = { ...qc, created: true };
    }
  }
  return { qtyIn, defaultEntryId, qualityCheck, ref, processName: self.processName };
}

/** Tell the QC sign-off holders that an in-process inspection is waiting (after commit). */
async function notifyInspection(qc: CreatedQc | null, ref: string, processName: string): Promise<void> {
  if (!qc?.created) return;
  try {
    const ids = await grantHolders("QC_SIGNOFF");
    await notifyUsers(ids, {
      type: "APPROVAL",
      title: `In-process inspection ${qc.number}`,
      body: `${ref} ${processName} is completed and waiting for inspection`,
      link: `/quality/${qc.id}`,
    });
  } catch (error) {
    console.warn("[opExecution] inspection notification failed:", error);
  }
}

/* ═════════════════════════ status transitions ═════════════════════════ */

const OP_TRANSITION_INCLUDE = {
  assignees: { select: { userId: true, status: true } },
} satisfies Prisma.JobcardOperationInclude;
type TransitionOp = Prisma.JobcardOperationGetPayload<{ include: typeof OP_TRANSITION_INCLUDE }>;

export type OperationTransitionOutcome = {
  id: number;
  from: OpStatusKey;
  status: OpStatusKey;
  unchanged: boolean;
  override: string | null;
  qtyIn: number | null;
  defaultEntryId: number | null;
  qualityCheck: { id: number; number: string; created: boolean } | null;
  project: ProjectStart | null;
  warnings: string[];
  ref: string | null;
  processName: string;
};

const STATUS_WORDS: Record<OpStatusKey, string> = {
  NOT_STARTED: "not started",
  IN_PROGRESS: "in progress",
  COMPLETED: "completed",
  SKIPPED: "skipped",
};

/**
 * One operation status change inside the caller's transaction. The caller has checked the jobcard
 * (row access, open) and the operation scope; this applies the round-1 task / skip rules and the B7
 * gates and effects (module comment above).
 */
async function transitionTx(
  tx: DbClient,
  c: {
    jc: Jobcard;
    op: TransitionOp;
    st: OpStatusKey;
    user: SessionUser;
    reason: string | null;
    overrideReason: string | null;
    releaseChecked: boolean;
  },
): Promise<OperationTransitionOutcome> {
  const { jc, op, st, user } = c;
  const from = op.status as OpStatusKey;
  const label = `operation ${op.sequence} (${op.processName})`;
  if (["COMPLETED", "SKIPPED"].includes(st) && op.assignees.some((task) => !["COMPLETED", "CANCELLED"].includes(task.status))) {
    throw new HttpError("Every assigned operator task must be submitted and approved before completing or skipping this operation", 409);
  }
  if (st === "SKIPPED") {
    if (!isManager(user)) throw new HttpError("Only Admin or Manager can skip an operation", 403);
    if (!c.reason) throw new HttpError("A reason is required when skipping an operation", 422);
  }
  const outcome: OperationTransitionOutcome = {
    id: op.id, from, status: st, unchanged: false, override: null, qtyIn: null, defaultEntryId: null,
    qualityCheck: null, project: null, warnings: [], ref: null, processName: op.processName,
  };
  if (from === st) {
    // Nothing to record; a running operation still moves a DRAFT jobcard along (round-1 behaviour).
    if (st === "IN_PROGRESS" && jc.status === "DRAFT") {
      await tx.jobcard.update({ where: { id: jc.id }, data: { status: "IN_PROGRESS", workStatus: "IN_PROGRESS" } });
    }
    return { ...outcome, unchanged: true };
  }

  const ops = await loadSequenceOps(tx, jc.id);
  const self = ops.find((o) => o.id === op.id);
  if (!self) throw new HttpError("Operation not found on this jobcard", 404);
  const leavingDone = from === "COMPLETED" || from === "SKIPPED";
  const resetWithOutput = from === "IN_PROGRESS" && st === "NOT_STARTED" && self.entryCount > 0;
  let reopenReason: string | null = null;
  if (leavingDone || resetWithOutput) {
    if (!isManager(user)) {
      throw new HttpError(
        leavingDone
          ? `Only Admin or Manager can reopen a ${STATUS_WORDS[from]} operation`
          : "Output is already booked on this operation — only Admin or Manager can send it back to not started",
        403,
      );
    }
    reopenReason = reasonOf(c.reason, `Give a reason for reopening ${label}`);
    const later = leavingDone ? laterStarted(ops, op) : null;
    if (later) {
      throw new HttpError(`Operation ${later.sequence} (${later.processName}) has already started — reset it before reopening ${label}`, 409);
    }
  }

  const starting = (st === "IN_PROGRESS" || st === "COMPLETED") && (from === "NOT_STARTED" || from === "SKIPPED");
  if (starting && !c.releaseChecked) {
    await assertWorkOrderReleased(tx, jc, st === "COMPLETED" ? "complete its operations" : "start its operations");
  }
  if (st === "IN_PROGRESS" || st === "COMPLETED") {
    const gate = await assertSequenceAllows(tx, { op: self, ops, action: st === "COMPLETED" ? "complete" : "start", user, overrideReason: c.overrideReason });
    outcome.override = gate.overridden;
  }

  const now = new Date();
  const data: Prisma.JobcardOperationUncheckedUpdateManyInput = { status: st };
  let note: string | null = null;
  if (st === "SKIPPED") {
    note = `Skipped by ${user.email}: ${c.reason}`;
    data.completedAt = now;
    data.completedById = user.id;
  } else if (reopenReason) {
    note = `${leavingDone ? "Reopened" : "Sent back"} by ${user.email} (${STATUS_WORDS[from]} → ${STATUS_WORDS[st]}): ${reopenReason}`;
  }
  if (note) data.notes = `${op.notes ? `${op.notes}\n` : ""}${note}`;
  if (st === "IN_PROGRESS") {
    if (!op.startedAt) data.startedAt = now;
    data.completedAt = null;
    data.completedById = null;
  }
  if (st === "COMPLETED") {
    if (!op.startedAt) data.startedAt = now;
    data.completedAt = now;
    data.completedById = user.id;
  }
  if (st === "NOT_STARTED") {
    // Booked output stays on the operation, so its start record stays too: routing "replace", the
    // work-order unrelease and the planner treat a recorded start as started and never delete it
    // (deleting the operation would cascade its entries away).
    if (self.entryCount === 0) data.startedAt = null;
    data.completedAt = null;
    data.completedById = null;
    data.overrideReason = null;
  }
  if (starting) data.startedById = user.id;
  // Claim the status we read: a concurrent change (another click, an operator task) answers 409
  // instead of running the start / completion effects twice.
  const claimed = await tx.jobcardOperation.updateMany({ where: { id: op.id, status: from }, data });
  if (claimed.count !== 1) {
    throw new HttpError(`Operation ${op.sequence} (${op.processName}) changed while you were working on it — refresh and try again`, 409);
  }

  if (starting) {
    const s = await startEffectsTx(tx, jc, op.id, ops, user);
    outcome.qtyIn = s.qtyIn;
    outcome.project = s.project;
    outcome.warnings.push(...s.warnings);
  }
  if (st === "COMPLETED") {
    const done = await completionEffectsTx(tx, jc, op.id, user);
    outcome.qtyIn = done.qtyIn;
    outcome.defaultEntryId = done.defaultEntryId;
    outcome.qualityCheck = done.qualityCheck;
    outcome.ref = done.ref;
  }

  // Round-1 tail: all operations done → TESTING; the first start moves a DRAFT jobcard to IN_PROGRESS.
  const after = await tx.jobcardOperation.findMany({ where: { jobcardId: jc.id }, select: { status: true } });
  const allDone = after.length > 0 && after.every((o) => o.status === "COMPLETED" || o.status === "SKIPPED");
  if (allDone) {
    await tx.jobcard.update({ where: { id: jc.id }, data: { workStatus: "TESTING" } });
  } else if (st === "IN_PROGRESS" && jc.status === "DRAFT") {
    await tx.jobcard.update({ where: { id: jc.id }, data: { status: "IN_PROGRESS", workStatus: "IN_PROGRESS" } });
  } else if (leavingDone && jc.workStatus === "TESTING") {
    await tx.jobcard.update({ where: { id: jc.id }, data: { workStatus: "IN_PROGRESS" } });
  }

  await audit(user.email, reopenReason ? (leavingDone ? "REOPEN" : "RESET") : "STATUS", "JobcardOperation", op.id, tx, {
    userId: user.id,
    details: {
      from,
      to: st,
      ...(reopenReason ? { reason: reopenReason } : {}),
      ...(st === "SKIPPED" ? { reason: c.reason } : {}),
      ...(outcome.override ? { sequenceOverride: outcome.override } : {}),
      ...(outcome.qtyIn !== null ? { qtyIn: outcome.qtyIn } : {}),
      ...(outcome.defaultEntryId ? { defaultEntryId: outcome.defaultEntryId } : {}),
      ...(outcome.qualityCheck ? { qualityCheck: outcome.qualityCheck.number } : {}),
      ...(outcome.project?.started ? { projectStarted: outcome.project.code } : {}),
    },
  });
  return outcome;
}

/**
 * POST /jobcards/:id/operations/:opId/status (via actions.ts runOperationStatus, which parses the
 * status). Body: {status, reason? (skip / reopen), overrideReason? (manager, sequence gate)}.
 */
export async function changeOperationStatus(
  jcId: number,
  opId: number,
  st: OpStatusKey,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  try {
    const outcome = await prisma.$transaction((tx) => changeOperationStatusTx(tx, jcId, opId, st, body, user));
    await notifyInspection(outcome.qualityCheck, outcome.ref ?? "", outcome.processName);
    return ok(statusResponse(outcome));
  } catch (error) {
    if (error instanceof OperationGateError) return gateErrorResponse(error);
    throw error;
  }
}

/**
 * changeOperationStatus inside the caller's transaction (the demo seed uses it). Throws HttpError /
 * OperationGateError / a Response (row access); the in-process QC notification is the caller's.
 */
export async function changeOperationStatusTx(
  tx: Prisma.TransactionClient,
  jcId: number,
  opId: number,
  st: OpStatusKey,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<OperationTransitionOutcome> {
  const reason = optionalStr(body.reason ?? body.skipReason);
  const overrideReason = optionalStr(body.overrideReason);
  const jc = await tx.jobcard.findUnique({ where: { id: jcId } });
  if (!jc) throw new HttpError("Jobcard not found", 404);
  const denied = await jobcardAccessError(user, jc, tx);
  if (denied) throw denied;
  if (jc.status === "CANCELLED" || jc.status === "COMPLETED") {
    throw new HttpError(`Cannot update operations on a ${jc.status.toLowerCase()} jobcard`, 409);
  }
  // Round 3 · B6: Company.requireWorkOrderRelease (no-op when off, released or already running).
  if (st === "IN_PROGRESS") await assertWorkOrderReleased(tx, jc, "start its operations");

  const op = await tx.jobcardOperation.findUnique({ where: { id: opId }, include: OP_TRANSITION_INCLUDE });
  if (!op || op.jobcardId !== jcId) throw new HttpError("Operation not found on this jobcard", 404);
  // Read scope is not write scope: a DH sees every card with a drawing in their
  // department, a PE every card they hold an assignment on, an operator every
  // card with one of their drawings. Each may only move operations they own.
  await assertOperationOwner(tx, user, jc, op);
  if (op.assignees.length && !isManager(user) && !["DEPARTMENT_HEAD", "PROJECT_ENGINEER"].includes(user.role)) {
    throw new HttpError("Use your own operation task actions; the whole operation cannot be updated directly", 403);
  }
  return transitionTx(tx, { jc, op, st, user, reason, overrideReason, releaseChecked: st === "IN_PROGRESS" });
}

function statusResponse(o: OperationTransitionOutcome) {
  return {
    id: o.id,
    status: o.status,
    from: o.from,
    unchanged: o.unchanged,
    sequenceOverride: o.override,
    qtyIn: o.qtyIn,
    defaultEntryId: o.defaultEntryId,
    qualityCheck: o.qualityCheck ? { id: o.qualityCheck.id, number: o.qualityCheck.number } : null,
    projectStarted: o.project?.started ? o.project.code : null,
    warnings: o.warnings,
  };
}

/* ═════════════════════════ operator-task hooks (operationTasks.ts) ═════════════════════════ */

/**
 * Before an operator task starts: when the task will start a NOT_STARTED (or SKIPPED) operation, the
 * work-order release gate and the sequence gate apply (an operator cannot override; a manager's
 * stored override on the operation counts).
 */
export async function assertTaskMayStartTx(
  tx: DbClient,
  jc: { id: number; number: string; status: string; releasedAt: Date | null },
  op: { id: number; status: string },
  user: SessionUser,
): Promise<void> {
  if (op.status !== "NOT_STARTED" && op.status !== "SKIPPED") return;
  await assertWorkOrderReleased(tx, jc, "start its operations");
  const ops = await loadSequenceOps(tx, jc.id);
  const self = ops.find((o) => o.id === op.id);
  if (self) await assertSequenceAllows(tx, { op: self, ops, action: "start", user, overrideReason: null });
}

/** What a task-driven status change did (for notifications after commit). */
export type TaskStatusEffects = { qualityCheck: CreatedQc | null; ref: string; processName: string; warnings: string[] };

/**
 * After an operator task recomputed its operation's status (refreshOperation): the B7 effects of the
 * change, inside the task transaction. `starterId` is the user whose task started the work.
 * - leaving COMPLETED (a reviewer sent a task back for rework, or new operators were assigned):
 *   409 once a later sequence has started;
 * - starting: starter, qtyIn and the project start;
 * - completing: the sequence gate (a manager approving may pass `overrideReason`), completedById,
 *   the default entry and the in-process QC.
 */
export async function afterTaskStatusChangeTx(
  tx: DbClient,
  jcId: number,
  opId: number,
  from: string,
  to: string,
  user: SessionUser,
  opts: { starterId?: number | null; overrideReason?: string | null } = {},
): Promise<TaskStatusEffects | null> {
  if (from === to) return null;
  const jc = await tx.jobcard.findUnique({ where: { id: jcId } });
  if (!jc) throw new HttpError("Jobcard not found", 404);
  const ops = await loadSequenceOps(tx, jcId);
  const self = ops.find((o) => o.id === opId);
  if (!self) return null;
  const effects: TaskStatusEffects = { qualityCheck: null, ref: "", processName: self.processName, warnings: [] };
  if (from === "COMPLETED" && to !== "COMPLETED") {
    const later = laterStarted(ops, self);
    if (later) {
      throw new HttpError(`Operation ${later.sequence} (${later.processName}) has already started — reset it before sending operation ${self.sequence} (${self.processName}) back`, 409);
    }
    await tx.jobcardOperation.update({ where: { id: opId }, data: { completedById: null } });
  }
  if ((to === "IN_PROGRESS" || to === "COMPLETED") && (from === "NOT_STARTED" || from === "SKIPPED")) {
    await tx.jobcardOperation.update({ where: { id: opId }, data: { startedById: opts.starterId ?? user.id } });
    const s = await startEffectsTx(tx, jc, opId, ops, user);
    effects.warnings.push(...s.warnings);
  }
  if (to === "COMPLETED") {
    await assertSequenceAllows(tx, { op: self, ops, action: "complete", user, overrideReason: opts.overrideReason ?? null });
    await tx.jobcardOperation.update({ where: { id: opId }, data: { completedById: user.id } });
    const done = await completionEffectsTx(tx, jc, opId, user);
    effects.qualityCheck = done.qualityCheck;
    effects.ref = done.ref;
  }
  return effects;
}

/** After-commit side of afterTaskStatusChangeTx (QC sign-off notification). */
export async function notifyTaskStatusEffects(effects: TaskStatusEffects | null): Promise<void> {
  if (effects) await notifyInspection(effects.qualityCheck, effects.ref, effects.processName);
}

/* ═════════════════════════ entries ═════════════════════════ */

const qtyValue = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? 0 : Number(v)))
  .refine((v) => Number.isFinite(v) && v >= 0 && v <= 1e9, "must be a quantity of 0 or more");
const idValue = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, "must be a valid record");
const textValue = (max: number) => z.union([z.string(), z.null()]).optional()
  .transform((v) => (typeof v === "string" ? v.trim() : ""))
  .refine((v) => v.length <= max, `must be at most ${max} characters`);

const entrySchema = z.object({
  date: z.union([z.string().max(40), z.null()]).optional(),
  qtyGood: qtyValue,
  qtyRejected: qtyValue,
  qtyRework: qtyValue,
  reworkCleared: qtyValue,
  hours: z.union([z.number(), z.string(), z.null()]).optional()
    .transform((v) => (v === null || v === undefined || v === "" ? null : Number(v)))
    .refine((v) => v === null || (Number.isFinite(v) && v >= 0 && v <= MAX_ENTRY_HOURS), `must be between 0 and ${MAX_ENTRY_HOURS}`),
  machineId: idValue,
  operatorId: idValue,
  remarks: textValue(500),
  overrideReason: textValue(500),
  complete: z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
    .transform((v) => v === true || v === "true" || v === "1" || v === 1 || v === "on"),
});

const ENTRY_LABELS: Record<string, string> = {
  date: "Date", qtyGood: "Good qty", qtyRejected: "Rejected qty", qtyRework: "Rework qty", reworkCleared: "Reworked back",
  hours: "Hours", machineId: "Machine", operatorId: "Operator", remarks: "Remarks", overrideReason: "Override reason", complete: "Complete",
};

export type OperationEntryInput = z.infer<typeof entrySchema>;

export function parseOperationEntry(body: unknown): OperationEntryInput {
  const res = entrySchema.safeParse(body ?? {});
  if (res.success) return res.data;
  const issue = res.error.issues[0];
  const key = String(issue?.path?.[0] ?? "");
  throw new HttpError(`${ENTRY_LABELS[key] ?? (key || "Entry")}: ${issue?.message ?? "is invalid"}`, 422);
}

/** "YYYY-MM-DD" (or any date) → the IST business day it names, as stored (UTC midnight). */
function entryDay(raw: string | null | undefined): { day: string; date: Date } {
  if (!raw) {
    const day = todayISO();
    return { day, date: new Date(`${day}T00:00:00.000Z`) };
  }
  const text = raw.trim();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : (() => {
    const d = new Date(text);
    if (Number.isNaN(d.getTime())) throw new HttpError("Date: enter a valid date", 422);
    return todayISO(d);
  })();
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) throw new HttpError("Date: enter a valid date", 422);
  return { day, date };
}

const ENTRY_OP_INCLUDE = {
  assignees: { select: { userId: true, status: true } },
  jobcard: true,
  machine: { select: { id: true, code: true, name: true } },
} satisfies Prisma.JobcardOperationInclude;

/**
 * POST /jobcard-operations/:id/entries — book output on an operation (module comment). 201
 * {entry, operation (summary after the entry), warnings, completed, qualityCheck}.
 */
export async function recordOperationEntry(opId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseOperationEntry(body);
  try {
    const result = await prisma.$transaction((tx) => recordOperationEntryTx(tx, opId, input, user));
    await notifyInspection(result.completed?.qualityCheck ?? null, result.completed?.ref ?? "", result.completed?.processName ?? "");
    const view = await operationSummary(prisma, opId);
    return ok({
      entry: { id: result.entryId },
      operation: view,
      warnings: result.warnings,
      started: Boolean(result.started && !result.started.unchanged),
      completed: Boolean(result.completed && !result.completed.unchanged),
      qualityCheck: result.completed?.qualityCheck ? { id: result.completed.qualityCheck.id, number: result.completed.qualityCheck.number } : null,
      projectStarted: result.started?.project?.started ? result.started.project.code : null,
    }, 201);
  } catch (error) {
    if (error instanceof OperationGateError) return gateErrorResponse(error);
    throw error;
  }
}

export type OperationEntryOutcome = {
  entryId: number;
  warnings: string[];
  started: OperationTransitionOutcome | null;
  completed: OperationTransitionOutcome | null;
};

/** recordOperationEntry inside the caller's transaction, on a parsed body (the demo seed uses it). */
export async function recordOperationEntryTx(
  tx: Prisma.TransactionClient,
  opId: number,
  input: OperationEntryInput,
  user: SessionUser,
): Promise<OperationEntryOutcome> {
  const reworkNet = r3(input.qtyRework - input.reworkCleared);
  const good = r3(input.qtyGood);
  const rejected = r3(input.qtyRejected);
  const hours = input.hours === null ? null : r3(input.hours);
  if (good + rejected + input.qtyRework + input.reworkCleared + (hours ?? 0) <= EPS) {
    throw new HttpError("Enter a good, rejected or rework quantity, or the hours worked", 422);
  }
  if (input.reworkCleared > EPS && good + rejected + input.qtyRework + EPS < input.reworkCleared) {
    throw new HttpError("Reworked parts must come back as good, rejected or rework again — book where they went", 422);
  }
  const op = await tx.jobcardOperation.findUnique({ where: { id: opId }, include: ENTRY_OP_INCLUDE });
  if (!op) throw new HttpError("Operation not found", 404);
  const jc = op.jobcard;
  const denied = await operationReadDenied(tx, user, jc, op);
  if (denied) throw denied;
  if (jc.status === "CANCELLED" || jc.status === "COMPLETED") {
    throw new HttpError(`Cannot book output on a ${jc.status.toLowerCase()} jobcard`, 409);
  }
  await assertOperationOwner(tx, user, jc, op);
  const label = `Operation ${op.sequence} (${op.processName})`;
  if (op.status === "SKIPPED") throw new HttpError(`${label} was skipped — no output can be booked on it`, 409);
  if (op.status === "COMPLETED") throw new HttpError(`${label} is completed — an Admin or Manager must reopen it to book more output`, 409);
  if (op.status === "NOT_STARTED" && op.assignees.length) {
    throw new HttpError(`${label} starts with its operator tasks — start your task first`, 409);
  }
  await assertWorkOrderReleased(tx, jc, "book output on its operations");

  const warnings: string[] = [];
  let started: OperationTransitionOutcome | null = null;
  if (op.status === "NOT_STARTED") {
    // Booking output starts the operation (same gates as Start).
    started = await transitionTx(tx, {
      jc, op, st: "IN_PROGRESS", user, reason: null, overrideReason: input.overrideReason || null, releaseChecked: true,
    });
    warnings.push(...started.warnings);
  }

  // Date: not in the future, not before the jobcard.
  const { day, date } = entryDay(input.date);
  if (day > todayISO()) throw new HttpError("Date: the entry can't be dated in the future", 422);
  const jcDay = todayISO(jc.date);
  if (day < jcDay) throw new HttpError(`Date: the entry can't be dated before the jobcard (${fmtDate(jc.date)})`, 422);

  // Machine: the entry's, else the operation's. Retired machines are refused; downtime only warns.
  const machineId = input.machineId ?? op.machineId ?? null;
  let machine: { id: number; code: string; name: string } | null = null;
  if (machineId) {
    const m = await tx.machine.findUnique({
      where: { id: machineId },
      select: { id: true, code: true, name: true, status: true, downtimes: { where: { endAt: null }, orderBy: { startAt: "asc" }, take: 1, select: { category: true, startAt: true } } },
    });
    if (!m) throw new HttpError("Machine: not found", 422);
    if (m.status === "RETIRED") throw new HttpError(`Machine ${m.code} is retired — choose a machine in service`, 422);
    const down = m.downtimes[0];
    if (down) warnings.push(`${m.code} has an open ${down.category.replace(/_/g, " ").toLowerCase()} since ${fmtDate(down.startAt)} — check that the machine is running`);
    machine = { id: m.id, code: m.code, name: m.name };
  }

  // Operator: an operator books their own output; others may name an operator or staff member.
  let operatorId: number | null = null;
  if (user.role === "OPERATOR") {
    if (input.operatorId && input.operatorId !== user.id) throw new HttpError("Operators book only their own output", 403);
    operatorId = user.id;
  } else if (input.operatorId) {
    const who = await tx.user.findUnique({ where: { id: input.operatorId }, select: { isActive: true, role: true, departmentId: true } });
    if (!who?.isActive || (who.role !== "OPERATOR" && who.role !== "STAFF")) {
      throw new HttpError("Operator: choose an active Operator or Staff member", 422);
    }
    if (user.role === "DEPARTMENT_HEAD" && user.departmentId && who.departmentId !== user.departmentId) {
      throw new HttpError("Operator: choose someone from your department", 422);
    }
    operatorId = input.operatorId;
  }

  // Quantities: the cap on good + rejected + rework against the incoming quantity.
  const ops = await loadSequenceOps(tx, jc.id);
  const self = ops.find((o) => o.id === op.id);
  if (!self) throw new HttpError("Operation not found", 404);
  if (input.reworkCleared > self.qtyRework + EPS) {
    throw new HttpError(`Reworked back: only ${fmtQty(self.qtyRework)} is waiting for rework on this operation`, 422);
  }
  const controls = await getControls(tx);
  const qtyIn = operationQtyIn(self, ops, Number(jc.qtyOrdered));
  const cap = operationQtyCap(qtyIn, controls.productionTolerancePct);
  const bookedBefore = r3(self.qtyGood + self.qtyRejected + self.qtyRework);
  const bookedAfter = r3(bookedBefore + good + rejected + reworkNet);
  let overrideReason: string | null = null;
  if (overQtyCap(bookedAfter, cap) && bookedAfter > bookedBefore + EPS) {
    if (!input.overrideReason) {
      throw new OperationGateError(
        `${label}: ${fmtQty(bookedAfter)} booked would pass the limit of ${fmtQty(cap)} (${fmtQty(qtyIn)} in + ${controls.productionTolerancePct}% tolerance) — an Admin or Manager can override with a reason`,
        422,
        "QTY_OVER_TOLERANCE",
        { qtyIn, cap, booked: bookedBefore, requested: r3(good + rejected + reworkNet), tolerancePct: controls.productionTolerancePct, canOverride: isManager(user) },
      );
    }
    if (!isManager(user)) throw new HttpError("Only Admin or Manager can book more than the tolerance allows", 403);
    overrideReason = reasonOf(input.overrideReason, "Give a reason for booking over the tolerance");
  }

  const entry = await tx.jobcardOperationEntry.create({
    data: {
      operationId: op.id,
      date,
      qtyGood: good,
      qtyRejected: rejected,
      qtyRework: reworkNet,
      hours,
      machineId: machine?.id ?? null,
      operatorId,
      remarks: input.remarks || null,
      overrideReason,
      createdById: user.id,
    },
    select: { id: true },
  });
  // Claim: the operation must still be running; totals move by increments, then the cap is re-checked
  // on the committed figures, so two bookings racing past the limit cannot both land.
  const opData: Prisma.JobcardOperationUncheckedUpdateManyInput = {
    qtyIn,
    qtyGood: { increment: good },
    qtyRejected: { increment: rejected },
    qtyRework: { increment: reworkNet },
  };
  if (hours !== null && hours > 0) opData.actualHours = self.actualHours === null ? hours : { increment: hours };
  if (!op.machineId && machine) opData.machineId = machine.id;
  const claim = await tx.jobcardOperation.updateMany({ where: { id: op.id, status: "IN_PROGRESS" }, data: opData });
  if (claim.count !== 1) throw new HttpError(`${label} changed while booking — refresh and try again`, 409);
  const totals = await tx.jobcardOperation.findUniqueOrThrow({ where: { id: op.id }, select: { qtyGood: true, qtyRejected: true, qtyRework: true } });
  const bookedNow = r3(Number(totals.qtyGood) + Number(totals.qtyRejected) + Number(totals.qtyRework));
  if (Number(totals.qtyRework) < -EPS) throw new HttpError(`${label} changed while booking — refresh and try again`, 409);
  if (!overrideReason && overQtyCap(bookedNow, cap) && bookedNow > bookedBefore + EPS) {
    throw new HttpError(`${label} changed while booking — refresh and try again`, 409);
  }
  await audit(user.email, "ENTRY", "JobcardOperation", op.id, tx, {
    userId: user.id,
    details: {
      entryId: entry.id, date: day, qtyGood: good, qtyRejected: rejected, qtyRework: reworkNet, hours,
      machine: machine?.code ?? null, operatorId, qtyIn, cap, ...(overrideReason ? { overrideReason } : {}),
    },
  });

  let completed: OperationTransitionOutcome | null = null;
  if (input.complete) {
    const fresh = await tx.jobcardOperation.findUniqueOrThrow({ where: { id: op.id }, include: OP_TRANSITION_INCLUDE });
    const jcNow = await tx.jobcard.findUniqueOrThrow({ where: { id: jc.id } });
    if (fresh.assignees.length && !isManager(user) && !["DEPARTMENT_HEAD", "PROJECT_ENGINEER"].includes(user.role)) {
      throw new HttpError("Use your own operation task actions; the whole operation cannot be updated directly", 403);
    }
    completed = await transitionTx(tx, {
      jc: jcNow, op: fresh, st: "COMPLETED", user, reason: null, overrideReason: input.overrideReason || null, releaseChecked: true,
    });
    warnings.push(...completed.warnings);
  }
  return { entryId: entry.id, warnings, started, completed };
}

/* ═════════════════════════ reversal ═════════════════════════ */

/** Remark prefix of a reversing entry ("Reversal of entry #12: reason"); entries are never deleted. */
export const REVERSAL_REMARK_PREFIX = "Reversal of entry #";
const reversalPrefixFor = (entryId: number) => `${REVERSAL_REMARK_PREFIX}${entryId}:`;
/** The entry id a reversing entry reverses (null for an ordinary entry). */
export function reversedEntryId(remarks: string | null | undefined): number | null {
  const m = /^Reversal of entry #(\d+):/.exec(remarks ?? "");
  return m ? Number(m[1]) : null;
}

/**
 * POST /jobcard-operations/:id/entries/:entryId/reverse {reason} — Admin / Manager. A booking made
 * by mistake (or the default entry of a reopened operation) is cancelled by a reversing entry with
 * the negative quantities and hours, so the trail stays complete. The operation must be open (reopen
 * a completed one first); an entry is reversed once; rework already cleared must be reversed first.
 */
export async function reverseOperationEntry(opId: number, entryId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!isManager(user)) throw new HttpError("Only Admin or Manager can reverse an output entry", 403);
  const reason = reasonOf(body.reason, "Give a reason for reversing this entry");
  const result = await prisma.$transaction(async (tx) => {
    const op = await tx.jobcardOperation.findUnique({ where: { id: opId }, include: ENTRY_OP_INCLUDE });
    if (!op) throw new HttpError("Operation not found", 404);
    const denied = await jobcardAccessError(user, op.jobcard, tx);
    if (denied) throw denied;
    if (op.jobcard.status === "CANCELLED" || op.jobcard.status === "COMPLETED") {
      throw new HttpError(`Cannot change output on a ${op.jobcard.status.toLowerCase()} jobcard`, 409);
    }
    const label = `Operation ${op.sequence} (${op.processName})`;
    if (op.status === "COMPLETED" || op.status === "SKIPPED") {
      throw new HttpError(`${label} is ${STATUS_WORDS[op.status]} — reopen it before reversing its output`, 409);
    }
    const entry = await tx.jobcardOperationEntry.findUnique({ where: { id: entryId } });
    if (!entry || entry.operationId !== opId) throw new HttpError("Entry not found on this operation", 404);
    if (reversedEntryId(entry.remarks) !== null) throw new HttpError("A reversing entry cannot be reversed — book the output again instead", 409);
    const already = await tx.jobcardOperationEntry.findFirst({ where: { operationId: opId, remarks: { startsWith: reversalPrefixFor(entryId) } }, select: { id: true } });
    if (already) throw new HttpError(`Entry #${entryId} is already reversed`, 409);
    // Signs flip through neg() so a zero field books 0, never -0.
    const neg = (n: number) => (n === 0 ? 0 : -n);
    const good = r3(Number(entry.qtyGood));
    const rejected = r3(Number(entry.qtyRejected));
    const rework = r3(Number(entry.qtyRework));
    const hours = entry.hours === null ? null : r3(Number(entry.hours));
    if (Math.abs(good) + Math.abs(rejected) + Math.abs(rework) + Math.abs(hours ?? 0) <= EPS) {
      throw new HttpError(`Entry #${entryId} books nothing to reverse`, 409);
    }
    const day = todayISO();
    const reversal = await tx.jobcardOperationEntry.create({
      data: {
        operationId: opId,
        date: new Date(`${day}T00:00:00.000Z`),
        qtyGood: neg(good),
        qtyRejected: neg(rejected),
        qtyRework: neg(rework),
        hours: hours === null ? null : neg(hours),
        machineId: entry.machineId,
        operatorId: entry.operatorId,
        remarks: `${reversalPrefixFor(entryId)} ${reason}`.slice(0, 500),
        createdById: user.id,
      },
      select: { id: true },
    });
    const data: Prisma.JobcardOperationUncheckedUpdateManyInput = {
      qtyGood: { decrement: good },
      qtyRejected: { decrement: rejected },
      qtyRework: { decrement: rework },
    };
    if (hours !== null && hours !== 0 && op.actualHours !== null) data.actualHours = { decrement: hours };
    // Less good output means less input for the next group: snapshot the caps to compare below.
    const before = good > EPS ? await loadSequenceOps(tx, op.jobcardId) : null;
    const claim = await tx.jobcardOperation.updateMany({ where: { id: opId, status: { in: ["NOT_STARTED", "IN_PROGRESS"] } }, data });
    if (claim.count !== 1) throw new HttpError(`${label} changed while reversing — refresh and try again`, 409);
    const totals = await tx.jobcardOperation.findUniqueOrThrow({ where: { id: opId }, select: { qtyGood: true, qtyRejected: true, qtyRework: true, actualHours: true } });
    if (Number(totals.qtyRework) < -EPS) {
      throw new HttpError(`${label}: parts of this rework were already booked back — reverse that later entry first`, 409);
    }
    if (Number(totals.qtyGood) < -EPS || Number(totals.qtyRejected) < -EPS || Number(totals.actualHours ?? 0) < -EPS) {
      throw new HttpError(`${label}: the totals would go below zero — reverse the later entries first`, 409);
    }
    if (before) {
      // A later operation that now holds more than its input allows (and did not before) is refused;
      // one already over its cap by a manager's override is left as it was.
      const after = await loadSequenceOps(tx, op.jobcardId);
      const { productionTolerancePct: pct } = await getControls(tx);
      const qtyOrdered = Number(op.jobcard.qtyOrdered);
      const capOf = (o: ExecOp, ops: ExecOp[]) => operationQtyCap(operationQtyIn(o, ops, qtyOrdered), pct);
      const squeezed = after.find((o) => {
        if (o.sequence <= op.sequence || o.status === "SKIPPED") return false;
        const prev = before.find((b) => b.id === o.id);
        const booked = bookedQty(o);
        return booked > capOf(o, after) + EPS && (!prev || booked <= capOf(prev, before) + EPS);
      });
      if (squeezed) {
        throw new HttpError(
          `Operation ${squeezed.sequence} (${squeezed.processName}) already booked ${fmtQty(bookedQty(squeezed))}, more than ${label} would hand on after this reversal — reverse its entries first`,
          409,
        );
      }
    }
    await audit(user.email, "ENTRY_REVERSE", "JobcardOperation", opId, tx, {
      userId: user.id,
      details: { entryId, reversalId: reversal.id, reason, qtyGood: neg(good), qtyRejected: neg(rejected), qtyRework: neg(rework), hours: hours === null ? null : neg(hours) },
    });
    return { reversalId: reversal.id };
  });
  return ok({ entry: { id: result.reversalId }, reversed: entryId, operation: await operationSummary(prisma, opId) }, 201);
}

/* ═════════════════════════ read models ═════════════════════════ */

export type OperationInspectionView = {
  id: number;
  number: string;
  result: string;
  derived: string;
  cleared: boolean;
};

/** One operation as the jobcard page, the entry form and GET …/entries show it. */
export type OperationExecSummary = {
  id: number;
  jobcardId: number;
  jobcardNumber: string;
  ref: string;
  sequence: number;
  processName: string;
  status: OpStatusKey;
  displayStatus: string;
  qtyIn: number;
  cap: number;
  tolerancePct: number;
  qtyGood: number;
  qtyRejected: number;
  qtyRework: number;
  booked: number;
  actualHours: number | null;
  estimatedHours: number | null;
  machineId: number | null;
  inspectionRequired: boolean;
  inspection: OperationInspectionView | null;
  sequenceEnforced: boolean;
  blockers: SequenceBlocker[];
  /** The sequence gate would refuse a start / completion now (flag on, blockers, no stored override). */
  locked: boolean;
  overrideReason: string | null;
  entryCount: number;
  taskCount: number;
};

export type OperationExecutionView = {
  sequenceEnforced: boolean;
  tolerancePct: number;
  ops: OperationExecSummary[];
};

function summarize(jc: { id: number; number: string; qtyOrdered: unknown }, ops: ExecOp[], refs: Map<number, string>, enforced: boolean, tolerancePct: number, o: ExecOp): OperationExecSummary {
  const computedIn = operationQtyIn(o, ops, Number(jc.qtyOrdered));
  const qtyIn = o.status === "COMPLETED" || o.status === "SKIPPED" ? (o.qtyIn ?? computedIn) : computedIn;
  const list = sequenceBlockers(o, ops);
  const qc = o.inspectionQc;
  return {
    id: o.id,
    jobcardId: jc.id,
    jobcardNumber: jc.number,
    ref: refs.get(o.id) ?? `${jc.number}/${o.sequence}`,
    sequence: o.sequence,
    processName: o.processName,
    status: o.status,
    displayStatus: displayOperationStatus({ status: o.status, taskCount: o.taskCount, assignedTo: o.assignedTo }),
    qtyIn,
    cap: operationQtyCap(qtyIn, tolerancePct),
    tolerancePct,
    qtyGood: o.qtyGood,
    qtyRejected: o.qtyRejected,
    qtyRework: o.qtyRework,
    booked: r3(o.qtyGood + o.qtyRejected + o.qtyRework),
    actualHours: o.actualHours,
    estimatedHours: o.estimatedHours,
    machineId: o.machineId,
    inspectionRequired: o.inspectionRequired,
    inspection: qc
      ? {
        id: qc.id,
        number: qc.number,
        result: qc.result,
        derived: qcDerivedStatus(qc),
        cleared: qc.result === "PASS" || (qc.result === "FAIL" && qc.rejectDisposition === "USE_AS_IS"),
      }
      : null,
    sequenceEnforced: enforced,
    blockers: list,
    locked: enforced && list.length > 0 && !o.overrideReason && (o.status === "NOT_STARTED" || o.status === "IN_PROGRESS"),
    overrideReason: o.overrideReason,
    entryCount: o.entryCount,
    taskCount: o.taskCount,
  };
}

/** Execution view of every operation of a jobcard (the jobcard page). Row access is the caller's job. */
export async function operationExecutionView(db: DbClient, jobcardId: number): Promise<OperationExecutionView> {
  const [jc, controls, ops] = await Promise.all([
    db.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, number: true, qtyOrdered: true } }),
    getControls(db),
    loadSequenceOps(db, jobcardId),
  ]);
  if (!jc) return { sequenceEnforced: controls.enforceOperationSequence, tolerancePct: controls.productionTolerancePct, ops: [] };
  const refs = operationRefs(jc.number, ops);
  return {
    sequenceEnforced: controls.enforceOperationSequence,
    tolerancePct: controls.productionTolerancePct,
    ops: ops.map((o) => summarize(jc, ops, refs, controls.enforceOperationSequence, controls.productionTolerancePct, o)),
  };
}

/** The summary of one operation (null when it does not exist). */
export async function operationSummary(db: DbClient, opId: number): Promise<OperationExecSummary | null> {
  const row = await db.jobcardOperation.findUnique({ where: { id: opId }, select: { jobcardId: true } });
  if (!row) return null;
  const view = await operationExecutionView(db, row.jobcardId);
  return view.ops.find((o) => o.id === opId) ?? null;
}

export type OperationEntryRow = {
  id: number;
  date: string;
  qtyGood: number;
  qtyRejected: number;
  qtyRework: number;
  hours: number | null;
  machine: { id: number; code: string; name: string } | null;
  operator: { id: number; name: string } | null;
  remarks: string | null;
  overrideReason: string | null;
  createdBy: string | null;
  createdAt: string;
  isDefault: boolean;
  /** This row reverses entry N (a reversing entry). */
  reversesId: number | null;
  /** The reversing entry that cancelled this row, if any. */
  reversedById: number | null;
};

export type OperationEntriesPayload = {
  operation: OperationExecSummary;
  entries: OperationEntryRow[];
  machines: { id: number; code: string; name: string; workCenterId: number | null; down: boolean }[];
  operators: { id: number; name: string; role: string }[];
  canOverride: boolean;
  defaults: { date: string; machineId: number | null };
};

/** GET /jobcard-operations/:id/entries — the operation summary, its entries and the form's options. */
export async function operationEntriesView(opId: number, user: SessionUser, db: DbClient = prisma): Promise<OperationEntriesPayload> {
  const op = await db.jobcardOperation.findUnique({
    where: { id: opId },
    select: {
      id: true, departmentId: true, machineId: true, workCenterId: true,
      assignees: { select: { userId: true } },
      jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } },
    },
  });
  if (!op) throw new HttpError("Operation not found", 404);
  const denied = await operationReadDenied(db, user, op.jobcard, op);
  if (denied) throw denied;
  const summary = await operationSummary(db, opId);
  if (!summary) throw new HttpError("Operation not found", 404);
  const rows = await db.jobcardOperationEntry.findMany({
    where: { operationId: opId },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: 200,
    include: { machine: { select: { id: true, code: true, name: true } } },
  });
  const reversedBy = new Map<number, number>();
  for (const r of rows) {
    const target = reversedEntryId(r.remarks);
    if (target !== null) reversedBy.set(target, r.id);
  }
  const people = [...new Set(rows.flatMap((r) => [r.operatorId, r.createdById]).filter((x): x is number => typeof x === "number"))];
  const names = new Map((await db.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const machines = await db.machine.findMany({
    where: { status: "ACTIVE" },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true, workCenterId: true, downtimes: { where: { endAt: null }, select: { id: true }, take: 1 } },
  });
  const sortedMachines = machines
    .map((m) => ({ id: m.id, code: m.code, name: m.name, workCenterId: m.workCenterId, down: m.downtimes.length > 0 }))
    .sort((a, b) => Number(b.workCenterId === op.workCenterId && op.workCenterId !== null) - Number(a.workCenterId === op.workCenterId && op.workCenterId !== null) || a.code.localeCompare(b.code));
  let operators: { id: number; name: string; role: string }[] = [];
  if (user.role !== "OPERATOR") {
    const deptId = user.role === "DEPARTMENT_HEAD" ? user.departmentId ?? -1 : null;
    operators = await db.user.findMany({
      where: { isActive: true, role: { in: ["OPERATOR", "STAFF"] }, ...(deptId !== null ? { departmentId: deptId } : {}) },
      orderBy: { name: "asc" },
      select: { id: true, name: true, role: true },
    });
  }
  return {
    operation: summary,
    entries: rows.map((r) => ({
      id: r.id,
      date: todayISO(r.date),
      qtyGood: Number(r.qtyGood),
      qtyRejected: Number(r.qtyRejected),
      qtyRework: Number(r.qtyRework),
      hours: dec(r.hours),
      machine: r.machine,
      operator: r.operatorId ? { id: r.operatorId, name: names.get(r.operatorId) ?? `#${r.operatorId}` } : null,
      remarks: r.remarks,
      overrideReason: r.overrideReason,
      createdBy: r.createdById ? names.get(r.createdById) ?? null : null,
      createdAt: r.createdAt.toISOString(),
      isDefault: r.remarks === DEFAULT_ENTRY_REMARK,
      reversesId: reversedEntryId(r.remarks),
      reversedById: reversedBy.get(r.id) ?? null,
    })),
    machines: sortedMachines,
    operators,
    canOverride: isManager(user),
    defaults: { date: todayISO(), machineId: op.machineId ?? null },
  };
}
