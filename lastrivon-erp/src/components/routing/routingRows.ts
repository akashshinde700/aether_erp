/**
 * Rows of the routing editor and their checks (pure: no React, so they can be unit tested).
 * A step may still point at a master that was deactivated after it was saved; the checks flag
 * it inline (the server refuses to save it) instead of the grid silently showing a blank choice.
 */

export type EditorWorkCenter = { id: number; code: string; name: string; costPerHour: number; isActive: boolean; departmentName: string | null };
/** isActive false: an inactive process still referenced by a step (shown so it can be replaced). */
export type EditorProcess = { id: number; code: string; name: string; departmentName: string | null; isActive?: boolean };
/** blockedReason: why a vendor still referenced by a step can no longer be chosen ("inactive", "a customer"). */
export type EditorVendor = { id: number; code: string; name: string; blockedReason?: string | null };
export type EditorOperation = {
  id: number;
  sequence: number;
  operationName: string;
  workCenterId: number | null;
  processId: number | null;
  setupMinutes: number;
  runMinutesPerUnit: number;
  queueMinutes: number;
  moveMinutes: number;
  isOutsourced: boolean;
  vendorId: number | null;
  outsourceRate: number | null;
  inspectionRequired: boolean;
  instructions: string | null;
  usedOnJobcards: number;
};
export type CopySource = { itemId: number; code: string; name: string; routes: { bomId: number | null; label: string; ops: number }[] };

export type Row = {
  key: string;
  id: number | null;
  sequence: string;
  operationName: string;
  workCenterId: string;
  processId: string;
  setupMinutes: string;
  runMinutesPerUnit: string;
  queueMinutes: string;
  moveMinutes: string;
  isOutsourced: boolean;
  vendorId: string;
  outsourceRate: string;
  inspectionRequired: boolean;
  instructions: string;
  usedOnJobcards: number;
  showDetails: boolean;
};

export type RowErrors = Partial<Record<keyof Row, string>>;

let keySeq = 0;
export const newKey = () => `r${Date.now().toString(36)}${(keySeq += 1)}`;
const str = (n: number | null | undefined) => (n === null || n === undefined ? "" : String(n));
export const toNum = (s: string) => (s.trim() === "" ? 0 : Number(s));

export function toRow(op: EditorOperation): Row {
  return {
    key: newKey(),
    id: op.id,
    sequence: String(op.sequence),
    operationName: op.operationName,
    workCenterId: str(op.workCenterId),
    processId: str(op.processId),
    setupMinutes: str(op.setupMinutes),
    runMinutesPerUnit: str(op.runMinutesPerUnit),
    queueMinutes: str(op.queueMinutes),
    moveMinutes: str(op.moveMinutes),
    isOutsourced: op.isOutsourced,
    vendorId: str(op.vendorId),
    outsourceRate: str(op.outsourceRate),
    inspectionRequired: op.inspectionRequired,
    instructions: op.instructions ?? "",
    usedOnJobcards: op.usedOnJobcards,
    showDetails: Boolean(op.instructions) || op.isOutsourced || Number(op.queueMinutes) > 0 || Number(op.moveMinutes) > 0,
  };
}

export function blankRow(sequence: number): Row {
  return {
    key: newKey(), id: null, sequence: String(sequence), operationName: "", workCenterId: "", processId: "",
    setupMinutes: "0", runMinutesPerUnit: "0", queueMinutes: "0", moveMinutes: "0", isOutsourced: false, vendorId: "",
    outsourceRate: "", inspectionRequired: false, instructions: "", usedOnJobcards: 0, showDetails: false,
  };
}

export function rowSignature(rows: Row[]): string {
  return JSON.stringify(rows.map((r) => [r.id, r.sequence, r.operationName, r.workCenterId, r.processId, r.setupMinutes, r.runMinutesPerUnit,
    r.queueMinutes, r.moveMinutes, r.isOutsourced, r.vendorId, r.outsourceRate, r.inspectionRequired, r.instructions]));
}

export type Masters = { wcById: Map<number, EditorWorkCenter>; processById: Map<number, EditorProcess>; vendorById: Map<number, EditorVendor> };

/** Why a step's process cannot be saved (inactive), else undefined. */
export function processProblem(r: Row, processById: Map<number, EditorProcess>): string | undefined {
  const proc = r.processId ? processById.get(Number(r.processId)) : undefined;
  return proc && proc.isActive === false ? `${proc.code} is inactive — choose another process or none` : undefined;
}

/** Why an outsourced step's vendor cannot be saved (inactive or not a supplier), else undefined. */
export function vendorProblem(r: Row, vendorById: Map<number, EditorVendor>): string | undefined {
  if (!r.isOutsourced || !r.vendorId) return undefined;
  const v = vendorById.get(Number(r.vendorId));
  return v?.blockedReason ? `${v.name} is ${v.blockedReason} — choose another vendor` : undefined;
}

export function validateRows(rows: Row[], { wcById, processById, vendorById }: Masters): RowErrors[] {
  const seqCount = new Map<string, number>();
  for (const r of rows) seqCount.set(r.sequence.trim(), (seqCount.get(r.sequence.trim()) ?? 0) + 1);
  return rows.map((r) => {
    const e: RowErrors = {};
    const seq = Number(r.sequence);
    if (!r.sequence.trim() || !Number.isInteger(seq) || seq < 1 || seq > 9999) e.sequence = "1–9999";
    else if ((seqCount.get(r.sequence.trim()) ?? 0) > 1) e.sequence = "Duplicate";
    if (!r.operationName.trim() && !r.processId) e.operationName = "Name or process required";
    if (r.operationName.length > 120) e.operationName = "Max 120 characters";
    for (const k of ["setupMinutes", "runMinutesPerUnit", "queueMinutes", "moveMinutes"] as const) {
      const n = toNum(r[k]);
      if (!Number.isFinite(n) || n < 0 || n > 100_000) e[k] = "0–100000";
    }
    if (r.isOutsourced && r.outsourceRate.trim() !== "") {
      const n = Number(r.outsourceRate);
      if (!Number.isFinite(n) || n < 0 || n > 10_000_000) e.outsourceRate = "Must be 0 or more";
    }
    if (r.instructions.length > 2000) e.instructions = "Max 2000 characters";
    const wc = r.workCenterId ? wcById.get(Number(r.workCenterId)) : undefined;
    if (wc && !wc.isActive) e.workCenterId = `${wc.code} is inactive`;
    const proc = processProblem(r, processById);
    if (proc) e.processId = proc;
    const vendor = vendorProblem(r, vendorById);
    if (vendor) e.vendorId = vendor;
    return e;
  });
}
