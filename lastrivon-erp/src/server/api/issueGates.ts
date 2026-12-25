/**
 * Round 3 · B8a issueGates — rules shared by material issue (issue slips) and production batches.
 *
 * - Work-order release (Company.requireWorkOrderRelease): a jobcard counts as released when
 *   `releasedAt` is set; one already IN_PROGRESS is grandfathered (it was started before the gate).
 * - Project of the work: the jobcard's project; without a jobcard an explicit projectId may be given.
 *   Either goes through assertProjectExecutable (cancelled / closed / completed / on-hold projects,
 *   and unapproved ones under requireProjectApproval, take no new work).
 * - BOM use:
 *   - the BOM must exist and be for the item being made (the batch item, or the jobcard item);
 *   - a PROJECT BOM may only be used for its own project's work (422);
 *   - under Company.requireBomApproval a BOM that was never approved (DRAFT, UNDER_REVIEW,
 *     REJECTED) is refused (409); a SUPERSEDED revision was approved and follows the alternate rule;
 *   - an inactive BOM is an alternate: ADMIN / MANAGER may use it, anyone else gives an
 *     `alternateBomReason`; the work order's own BOM needs no reason. The remark recorded on the
 *     document keeps the round-2 text ("Alternate BOM X (rev N, inactive) used instead of the active
 *     BOM Y." / "… — the item has no active BOM.") and appends " Reason: …" when one is given.
 *
 * Server-only. Every check reads the database fresh inside the caller's transaction.
 */
import { z } from "zod";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import type { DbClient } from "@/lib/db";
import { HttpError } from "@/lib/api";
import type { Controls } from "@/lib/controls";
import { assertProjectExecutable, type GateProject } from "@/lib/projectGate";
import { activeBomFor } from "@/lib/bom";
import { bomStatusLabel, isBomUnapproved } from "@/components/bom/lifecycle";

export const EPS = 0.0005;
export const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
export const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/* ───────────────────────── input helpers ───────────────────────── */

/** Optional trimmed text (numbers accepted); blank → null; longer than `max` → zod issue. */
export const optText = (max: number) =>
  z.preprocess(
    (v) => (v === null || v === undefined ? "" : typeof v === "number" ? String(v) : v),
    z.string({ error: "must be text" }).trim().max(max, `must be at most ${max} characters`),
  ).transform((s) => (s ? s : null));

/**
 * Optional positive id: blank / null / undefined → null; anything else must be a positive integer.
 * (A nullable number, not a union: a union reports a bare "Invalid input" for "abc" or 2.5.)
 */
export const optId = (label: string) =>
  z.preprocess(
    (v) => (v === null || v === undefined || v === "" ? null : typeof v === "string" ? Number(v.trim()) : v),
    z.number({ error: `${label} is invalid` }).int(`${label} is invalid`).positive(`${label} is invalid`).nullable(),
  );

/** First zod issue as "<Label>: message" (labels from `labels`, else the path). */
export function zodMessage(error: z.ZodError, labels: Record<string, string> = {}): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid input";
  const key = issue.path.map(String).join(".");
  const label = labels[key] ?? labels[String(issue.path[issue.path.length - 1] ?? "")] ?? key;
  return label ? `${label} ${issue.message}` : issue.message;
}

/** Parse with zod and throw 422 with a readable message. */
export function parseOr422<T>(schema: z.ZodType<T>, value: unknown, labels: Record<string, string> = {}): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(zodMessage(parsed.error, labels), 422);
  return parsed.data;
}

/* ───────────────────────── work-order release ───────────────────────── */

export type ReleaseState = { releasedAt: Date | null; status: string };

/** Released, or grandfathered because it was already IN_PROGRESS when the gate came in. */
export function isWorkOrderReleased(jc: ReleaseState): boolean {
  return Boolean(jc.releasedAt) || jc.status === "IN_PROGRESS";
}

/** 409 "Release the work order first" under Company.requireWorkOrderRelease. */
export function assertWorkOrderReleased(
  jc: ReleaseState & { number: string },
  controls: Pick<Controls, "requireWorkOrderRelease">,
  what: string,
): void {
  if (!controls.requireWorkOrderRelease) return;
  if (isWorkOrderReleased(jc)) return;
  throw new HttpError(`Release the work order first — ${jc.number} is not released yet, so you can't ${what}`, 409);
}

/* ───────────────────────── project of the work ───────────────────────── */

/**
 * The project the work is booked to: the jobcard's project; else the explicit `requestedProjectId`
 * (only allowed without a jobcard project). 422 when both are given and differ. Runs
 * assertProjectExecutable on the result (no-op without a project).
 */
export async function resolveWorkProject(
  tx: DbClient,
  input: { jobcard: { number: string; projectId: number | null } | null; requestedProjectId: number | null; what: string },
): Promise<GateProject | null> {
  const fromJobcard = input.jobcard?.projectId ?? null;
  if (fromJobcard && input.requestedProjectId && input.requestedProjectId !== fromJobcard) {
    throw new HttpError(`Work order ${input.jobcard?.number} belongs to another project — leave the project blank to use the work order's project`, 422);
  }
  const projectId = fromJobcard ?? input.requestedProjectId ?? null;
  return assertProjectExecutable(projectId, tx, input.what);
}

/* ───────────────────────── BOM use ───────────────────────── */

export type BomUseRow = {
  id: number;
  code: string;
  name: string;
  revision: number;
  isActive: boolean;
  status: string;
  kind: string;
  projectId: number | null;
  finishedItemId: number;
  project: { code: string } | null;
};

export type BomUse = {
  bom: BomUseRow;
  /** Remark for the document notes when an inactive alternate is used (null otherwise). */
  remark: string | null;
  /** True when the BOM is inactive (an alternate, or the work order's own BOM that has since been retired). */
  alternate: boolean;
  /** The alternate reason that was required and given (null when none was needed or given). */
  reason: string | null;
};

export type BomUseInput = {
  bomId: number;
  /** Item the BOM must make (batch item / jobcard item); null skips the item check. */
  itemId: number | null;
  /** Message for an item mismatch. */
  itemMismatch: string;
  /** Work order the document is for (its own BOM needs no alternate reason). */
  jobcard: { number: string; bomId: number | null } | null;
  /** Project of the work (null = standard work). */
  projectId: number | null;
  user: SessionUser;
  controls: Pick<Controls, "requireBomApproval">;
  alternateBomReason: string | null;
  /** Status for a missing BOM (production keeps its round-2 404, issue slips answer 422). */
  notFoundStatus: number;
  /** "plan production" / "issue material" — used in messages. */
  what: string;
};

const BOM_USE_SELECT = {
  id: true, code: true, name: true, revision: true, isActive: true, status: true, kind: true, projectId: true, finishedItemId: true,
  project: { select: { code: true } },
} as const;

export async function resolveBomUse(tx: DbClient, input: BomUseInput): Promise<BomUse> {
  const bom = (await tx.bom.findUnique({ where: { id: input.bomId }, select: BOM_USE_SELECT })) as BomUseRow | null;
  if (!bom) throw new HttpError("BOM not found", input.notFoundStatus);
  if (input.itemId !== null && bom.finishedItemId !== input.itemId) throw new HttpError(input.itemMismatch, 422);
  if (bom.projectId !== null && bom.projectId !== input.projectId) {
    throw new HttpError(
      `BOM ${bom.code} belongs to project ${bom.project?.code ?? `#${bom.projectId}`} — use it only for that project's work`,
      422,
    );
  }
  if (input.controls.requireBomApproval && isBomUnapproved(bom.status)) {
    throw new HttpError(`BOM ${bom.code} is ${bomStatusLabel(bom.status).toLowerCase()} — only an approved BOM can be used to ${input.what}`, 409);
  }
  if (bom.isActive) return { bom, remark: null, alternate: false, reason: null };

  const ownBom = input.jobcard?.bomId === bom.id;
  const reason = input.alternateBomReason;
  if (!ownBom && !isManager(input.user) && !reason) {
    throw new HttpError(`BOM ${bom.code} is inactive — give a reason to use this alternate`, 422);
  }
  if (reason && reason.length < 3) throw new HttpError("Alternate BOM reason must be at least 3 characters", 422);
  const active = await activeBomFor(bom.finishedItemId, { projectId: input.projectId }, tx);
  const remark = `Alternate BOM ${bom.code} (rev ${bom.revision}, inactive) used`
    + (active ? ` instead of the active BOM ${active.code}.` : " — the item has no active BOM.")
    + (reason ? ` Reason: ${reason}` : "");
  return { bom, remark, alternate: true, reason: reason ?? null };
}

/** Tolerance as a fraction (Company.productionTolerancePct, never negative). */
export function toleranceFactor(controls: Pick<Controls, "productionTolerancePct">): number {
  const pct = Number(controls.productionTolerancePct);
  return 1 + (Number.isFinite(pct) && pct > 0 ? pct : 0) / 100;
}

export function tolerancePct(controls: Pick<Controls, "productionTolerancePct">): number {
  const pct = Number(controls.productionTolerancePct);
  return Number.isFinite(pct) && pct > 0 ? pct : 0;
}
