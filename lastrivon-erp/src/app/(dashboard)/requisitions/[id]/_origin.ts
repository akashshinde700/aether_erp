import type { SessionUser } from "@/lib/auth";
import { prisma, type DbClient } from "@/lib/db";
import { can } from "@/lib/permissions";
import { isJobcardScopedRole, openableJobcardIds } from "@/lib/scoping";

/** PurchaseRequisition.source (round 3 · B1): how the indent came about; null is a legacy manual indent. */
export const REQ_SOURCE_LABELS: Readonly<Record<string, string>> = {
  MANUAL: "Manual indent",
  MR_SHORTAGE: "Shortage on a material requirement",
  MRP: "MRP planned purchase",
};

export function requisitionSourceLabel(source: string | null | undefined): string {
  const key = source || "MANUAL";
  return REQ_SOURCE_LABELS[key] ?? key.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
}

/** The demand links of an indent as the detail page loads them. */
export type RequisitionOriginLinks = {
  project: { id: number; code: string; name: string } | null;
  jobcard: { id: number; number: string; status: string } | null;
  materialRequirement: { id: number; number: string; status: string; jobcardId: number | null } | null;
};

/** One origin row: `href` is null when the viewer cannot open that page (the row shows plain text). */
export type RequisitionOriginRow = { label: string; text: string; status: string | null; href: string | null };

const statusText = (status: string) => status.toLowerCase().replace(/_/g, " ");

/**
 * The Project, Work order and Material requirement rows of an indent. Each links only when the
 * viewer can open that page: /pm/projects/:id needs pm read; /jobcards/:id the jobcard read scope
 * (openableJobcardIds, the rule jobcardAccessError applies on that page); /material-requirements/:id
 * needs material-requirements read and, for a jobcard-scoped role, access to the requirement's own
 * work order (its readAccessError).
 */
export async function requisitionOrigin(
  req: RequisitionOriginLinks,
  user: SessionUser,
  db: DbClient = prisma,
): Promise<RequisitionOriginRow[]> {
  const mr = req.materialRequirement;
  const jobcardIds = [req.jobcard?.id, mr?.jobcardId].filter((x): x is number => typeof x === "number");
  const openable = new Set(await openableJobcardIds(user, jobcardIds, db));
  const rows: RequisitionOriginRow[] = [];
  if (req.project) {
    rows.push({
      label: "Project",
      text: `${req.project.code} · ${req.project.name}`,
      status: null,
      href: can(user.role, "pm", "read") ? `/pm/projects/${req.project.id}` : null,
    });
  }
  if (req.jobcard) {
    rows.push({
      label: "Work order",
      text: req.jobcard.number,
      status: statusText(req.jobcard.status),
      href: openable.has(req.jobcard.id) ? `/jobcards/${req.jobcard.id}` : null,
    });
  }
  if (mr) {
    const opens = can(user.role, "material-requirements", "read")
      && (mr.jobcardId === null || !isJobcardScopedRole(user.role) || openable.has(mr.jobcardId));
    rows.push({
      label: "Material requirement",
      text: mr.number,
      status: statusText(mr.status),
      href: opens ? `/material-requirements/${mr.id}` : null,
    });
  }
  return rows;
}
