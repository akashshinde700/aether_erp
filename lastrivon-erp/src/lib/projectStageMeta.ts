/**
 * Round-3 derived project stage: DRAFT / PENDING_APPROVAL / APPROVED / REJECTED while the status is
 * PLANNING (from submittedAt, approvedAt and rejectedAt), RUNNING / ON_HOLD / COMPLETED from the
 * status, CLOSED from closedAt, CANCELLED. The approval lifecycle adds no ProjectStatus values.
 *
 * Pure and client-safe (no Prisma, no server imports), so "use client" components (project pages,
 * the approval panel) import from here. The DB gates (`assertProjectExecutable`,
 * `projectForSalesOrder`, `startProjectTx`) live in ./projectGate, which re-exports everything below.
 */

export const PROJECT_STAGES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "APPROVED",
  "REJECTED",
  "RUNNING",
  "ON_HOLD",
  "COMPLETED",
  "CLOSED",
  "CANCELLED",
] as const;

export type ProjectStage = (typeof PROJECT_STAGES)[number];

export const PROJECT_STAGE_LABELS: Record<ProjectStage, string> = {
  DRAFT: "Draft",
  PENDING_APPROVAL: "Pending approval",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  RUNNING: "Running",
  ON_HOLD: "On hold",
  COMPLETED: "Completed",
  CLOSED: "Closed",
  CANCELLED: "Cancelled",
};

type When = Date | string | null | undefined;

export type ProjectStageInput = {
  status: string;
  submittedAt?: When;
  approvedAt?: When;
  rejectedAt?: When;
  closedAt?: When;
};

const ms = (d: When): number | null => {
  if (d === null || d === undefined || d === "") return null;
  const t = (d instanceof Date ? d : new Date(d)).getTime();
  return Number.isNaN(t) ? null : t;
};

/**
 * Derived lifecycle stage:
 * - CANCELLED (status) > CLOSED (closedAt) > COMPLETED > ON_HOLD > RUNNING (status ACTIVE);
 * - while PLANNING: the latest decision taken at or after the last submission wins
 *   (APPROVED / REJECTED); else PENDING_APPROVAL once submitted; else DRAFT.
 */
export function projectStage(p: ProjectStageInput): ProjectStage {
  if (p.status === "CANCELLED") return "CANCELLED";
  if (ms(p.closedAt) !== null) return "CLOSED";
  if (p.status === "COMPLETED") return "COMPLETED";
  if (p.status === "ON_HOLD") return "ON_HOLD";
  if (p.status === "ACTIVE") return "RUNNING";
  const sub = ms(p.submittedAt);
  const app = ms(p.approvedAt);
  const rej = ms(p.rejectedAt);
  const sinceSubmit = (t: number | null): t is number => t !== null && (sub === null || t >= sub);
  const approved = sinceSubmit(app);
  const rejected = sinceSubmit(rej);
  if (approved && rejected) return (app as number) >= (rej as number) ? "APPROVED" : "REJECTED";
  if (rejected) return "REJECTED";
  if (approved) return "APPROVED";
  if (sub !== null) return "PENDING_APPROVAL";
  return "DRAFT";
}
