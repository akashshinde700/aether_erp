/**
 * Round 3 · B7 opExecution: operation sequence rules on a jobcard (work order).
 *
 * Client-safe (no Prisma, no server imports): the jobcard page, the operator task panel, the
 * in-process QC branch and the server engine (src/server/api/operationEntries.ts) all word the
 * rules the same way.
 *
 * - Sequence groups: operations are ordered by `sequence`; operations that share a sequence number
 *   form one group and may run in parallel.
 * - Blockers: an operation waits for every operation of every earlier group to be COMPLETED or
 *   SKIPPED. A completed operation that needs inspection also waits for its in-process QC: until the
 *   latest one is PASS (or a FAIL dispositioned USE_AS_IS), the next groups stay blocked. Only
 *   enforced when Company.enforceOperationSequence is on (the server decides; a stored manager
 *   override waives it for one operation).
 * - Quantity flow: the first group takes the jobcard's ordered quantity; every later group takes the
 *   smallest good quantity of the nearest earlier group that was not skipped entirely.
 * - Operation ref: `${jobcardNo}/${n}` where n is the sequence when it is already a multiple of 10
 *   (routing-applied operations 10, 20, 30) and the sequence × 10 otherwise (1, 2, 3 → 10, 20, 30).
 * - Display status: NOT_STARTED with someone assigned shows as ASSIGNED (derived, never stored).
 */

export type OpStatusKey = "NOT_STARTED" | "IN_PROGRESS" | "COMPLETED" | "SKIPPED";

export const OPERATION_STATUSES: readonly OpStatusKey[] = ["NOT_STARTED", "IN_PROGRESS", "COMPLETED", "SKIPPED"];

/** Statuses after which an operation no longer holds the next group back (inspection aside). */
export const DONE_OPERATION_STATUSES: readonly string[] = ["COMPLETED", "SKIPPED"];

/** The latest in-process QC of an operation, as the sequence rule reads it. */
export type OpInspection = {
  id: number;
  number: string;
  result: string;
  rejectDisposition?: string | null;
};

/** What the sequence rules need to know about one operation. */
export type SequenceOp = {
  id: number;
  sequence: number;
  processName: string;
  status: string;
  /** JobcardOperation.inspectionRequired or its routing operation's flag. */
  inspectionRequired?: boolean;
  /** Latest in-process gate QC raised for the operation (null when none was raised). */
  inspection?: OpInspection | null;
  /** Good quantity booked so far (sum of the operation's entries). */
  qtyGood?: number;
  /** Rejected / rework quantity booked so far (with qtyGood: what the operation has measured). */
  qtyRejected?: number;
  qtyRework?: number;
  /** Entries booked on the operation (hours-only entries included). */
  entryCount?: number;
};

export type SequenceGroup<T> = { sequence: number; ops: T[] };

const EPS = 0.0005;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

function byPosition<T extends { sequence: number; id: number }>(a: T, b: T): number {
  return a.sequence - b.sequence || a.id - b.id;
}

/** Operations grouped by sequence number, ascending. Operations of one group run in parallel. */
export function sequenceGroups<T extends { sequence: number; id: number }>(ops: readonly T[]): SequenceGroup<T>[] {
  const groups: SequenceGroup<T>[] = [];
  for (const op of [...ops].sort(byPosition)) {
    const last = groups[groups.length - 1];
    if (last && last.sequence === op.sequence) last.ops.push(op);
    else groups.push({ sequence: op.sequence, ops: [op] });
  }
  return groups;
}

/** An inspection no longer holds the next group back: PASS, or FAIL accepted as is (concession). */
export function inspectionCleared(qc: OpInspection | null | undefined): boolean {
  if (!qc) return true; // nothing raised (operations completed before the rule existed)
  if (qc.result === "PASS") return true;
  return qc.result === "FAIL" && qc.rejectDisposition === "USE_AS_IS";
}

export type SequenceBlockerReason = "NOT_DONE" | "INSPECTION_PENDING" | "INSPECTION_FAILED";

export type SequenceBlocker = {
  opId: number;
  sequence: number;
  processName: string;
  status: string;
  reason: SequenceBlockerReason;
  qcId: number | null;
  qcNumber: string | null;
};

/**
 * Earlier operations that hold `op` back, lowest sequence first: every operation of an earlier group
 * that is not COMPLETED / SKIPPED, and every completed earlier operation that needs inspection whose
 * latest in-process QC is not cleared. Operations of the same group never block each other.
 */
export function blockers<T extends SequenceOp>(op: { id: number; sequence: number }, ops: readonly T[]): SequenceBlocker[] {
  const out: SequenceBlocker[] = [];
  for (const o of [...ops].sort(byPosition)) {
    if (o.id === op.id || o.sequence >= op.sequence) continue;
    if (!DONE_OPERATION_STATUSES.includes(o.status)) {
      out.push({ opId: o.id, sequence: o.sequence, processName: o.processName, status: o.status, reason: "NOT_DONE", qcId: null, qcNumber: null });
      continue;
    }
    if (o.status === "COMPLETED" && o.inspectionRequired && !inspectionCleared(o.inspection)) {
      out.push({
        opId: o.id,
        sequence: o.sequence,
        processName: o.processName,
        status: o.status,
        reason: o.inspection?.result === "FAIL" ? "INSPECTION_FAILED" : "INSPECTION_PENDING",
        qcId: o.inspection?.id ?? null,
        qcNumber: o.inspection?.number ?? null,
      });
    }
  }
  return out;
}

/** The refusal text for a blocked start / completion: "Finish operation N (name) first", etc. */
export function blockerMessage(list: readonly SequenceBlocker[]): string {
  const first = list[0];
  if (!first) return "";
  const more = list.length - 1;
  const tail = more > 0 ? ` (and ${more} more earlier operation${more === 1 ? "" : "s"})` : "";
  const qc = first.qcNumber ? ` ${first.qcNumber}` : "";
  if (first.reason === "INSPECTION_PENDING") {
    return `Operation ${first.sequence} (${first.processName}) is waiting for its in-process inspection${qc} — record a pass first${tail}`;
  }
  if (first.reason === "INSPECTION_FAILED") {
    return `Operation ${first.sequence} (${first.processName}) failed its in-process inspection${qc} — rework it and pass a re-inspection first${tail}`;
  }
  return `Finish operation ${first.sequence} (${first.processName}) first${tail}`;
}

/** The number in an operation ref: the sequence when it is a positive multiple of 10, else sequence × 10. */
export function operationRefNo(sequence: number): number {
  const seq = Math.trunc(Number(sequence) || 0);
  return seq > 0 && seq % 10 === 0 ? seq : Math.max(seq, 1) * 10;
}

/** Shop-floor reference of an operation, e.g. "JC-26-00001/10". */
export function operationRef(jobcardNo: string, sequence: number): string {
  return `${jobcardNo}/${operationRefNo(sequence)}`;
}

/**
 * Refs of every operation of one jobcard, unique within it: operations that would share a ref
 * (parallel operations of one sequence, or 1-2-3 numbering mixed with 10-20-30) get "-1", "-2", …
 * in sequence / id order.
 */
export function operationRefs<T extends { id: number; sequence: number }>(jobcardNo: string, ops: readonly T[]): Map<number, string> {
  const sorted = [...ops].sort(byPosition);
  const counts = new Map<string, number>();
  for (const op of sorted) {
    const ref = operationRef(jobcardNo, op.sequence);
    counts.set(ref, (counts.get(ref) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const out = new Map<number, string>();
  for (const op of sorted) {
    const ref = operationRef(jobcardNo, op.sequence);
    if ((counts.get(ref) ?? 0) < 2) {
      out.set(op.id, ref);
      continue;
    }
    const n = (seen.get(ref) ?? 0) + 1;
    seen.set(ref, n);
    out.set(op.id, `${ref}-${n}`);
  }
  return out;
}

/** Display status: a NOT_STARTED operation with an operator task or an assigned operator is ASSIGNED. */
export function displayOperationStatus(op: { status: string; taskCount?: number | null; assignedTo?: string | null }): string {
  if (op.status === "NOT_STARTED" && ((op.taskCount ?? 0) > 0 || Boolean(op.assignedTo?.trim()))) return "ASSIGNED";
  return op.status;
}

/** The nearest earlier group with at least one operation that was not skipped (its live operations). */
export function previousLiveGroup<T extends SequenceOp>(op: { id: number; sequence: number }, ops: readonly T[]): T[] | null {
  const groups = sequenceGroups(ops).filter((g) => g.sequence < op.sequence);
  for (let i = groups.length - 1; i >= 0; i--) {
    const live = groups[i].ops.filter((o) => o.status !== "SKIPPED" && o.id !== op.id);
    if (live.length) return live;
  }
  return null;
}

/** Good + rejected + rework booked on an operation. */
export function bookedQty(op: Pick<SequenceOp, "qtyGood" | "qtyRejected" | "qtyRework">): number {
  return r3((Number(op.qtyGood) || 0) + (Number(op.qtyRejected) || 0) + (Number(op.qtyRework) || 0));
}

/**
 * An operation has measured its output once a quantity is booked on it, or once it was completed
 * with entries (a completion with nothing booked writes a default entry, so a completed operation
 * with entries but no quantity really passed nothing on). Hours-only entries (set-up time) measure
 * nothing: the incoming quantity still passes through.
 */
export function outputMeasured(op: Pick<SequenceOp, "status" | "qtyGood" | "qtyRejected" | "qtyRework" | "entryCount">): boolean {
  return bookedQty(op) > EPS || (op.status === "COMPLETED" && (op.entryCount ?? 0) > 0);
}

/**
 * Quantity coming into an operation: the jobcard's ordered quantity for the first group, else the
 * smallest good quantity of the previous (not entirely skipped) group. A previous operation that has
 * not measured its output yet (no quantity booked: not started, only set-up hours booked, or
 * completed before entries existed) passes its own incoming quantity through instead of counting as
 * zero good.
 */
export function operationQtyIn<T extends SequenceOp>(op: { id: number; sequence: number }, ops: readonly T[], qtyOrdered: number): number {
  const ordered = r3(Math.max(0, Number(qtyOrdered) || 0));
  const memo = new Map<number, number>();
  const incoming = (target: { id: number; sequence: number }): number => {
    const cached = memo.get(target.id);
    if (cached !== undefined) return cached;
    const prev = previousLiveGroup(target, ops);
    const value = !prev
      ? ordered
      : r3(Math.max(0, Math.min(...prev.map((o) => (outputMeasured(o) ? Number(o.qtyGood ?? 0) || 0 : incoming(o))))));
    memo.set(target.id, value);
    return value;
  };
  return incoming(op);
}

/** Most an operation may book (good + rejected + rework): qtyIn × (1 + tolerance %). */
export function operationQtyCap(qtyIn: number, tolerancePct: number): number {
  const pct = Number.isFinite(tolerancePct) ? Math.max(0, tolerancePct) : 0;
  return r3(Math.max(0, qtyIn) * (1 + pct / 100));
}

/** True when `booked` goes over the cap (with a small rounding allowance). */
export function overQtyCap(booked: number, cap: number): boolean {
  return booked > cap + EPS;
}
