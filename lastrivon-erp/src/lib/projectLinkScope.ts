/**
 * Round 4 · project link scope: which document links of the project pages (a project, its cost
 * sheet, an MRP run) the viewer can open.
 *
 * Those pages list the documents of a project's work: its sales order, work orders, issue slips,
 * production batches, quality checks, NCRs, indents, vendor work orders, dispatches and invoices.
 * The pages behind the links check more than the project page does: a role without the page's
 * module is sent home by the proxy, and the detail pages of row-scoped records answer "not found"
 * outside the viewer's row scope (operator, project engineer, department head). openableProjectHrefs
 * keeps the hrefs the viewer can open, with the rules those detail pages apply:
 *
 *   /jobcards/:id               jobcards read + openableJobcardIds (the rule of jobcardAccessError)
 *   /production/:id             production read + productionBatchWhereForUser
 *   /issue-slips/:id            issue-slips read + issueSlipWhereForUser
 *   /quality/:id                quality read + qualityWhereForUser
 *   /quality-templates/ncr/:id  quality read + ncrWhereForUser
 *   /requisitions/:id           requisitions read + requisitionScope
 *   /vendor-work-orders/:id     vendor-work-orders read + vendorWorkOrderWhereForUser
 *   /material-requirements/:id  material-requirements read + materialRequirementWhereForUser
 *   /stock-reservations/:id     stock-reservations read + the jobcard of its ref (JOBCARD, or the
 *                               MATERIAL_REQUIREMENT's work order) open, or no such jobcard
 *   any other href              canOpen: the module of its page (PAGE_MODULES) is readable
 *
 * Being on a project's team or managing it widens no scope: a project manager opens the project's
 * jobcards his role's scope gives him, nothing more (jobcardWhereForUser is unchanged). A row-scoped
 * href also needs its record to exist (its sub-pages, e.g. /quality/:id/print, follow the record).
 * One id-IN query per kind of record. Server only: a page calls it once with every href it may
 * render, links the hrefs in the returned set and shows the others as plain text (the document
 * number stays visible). The href builders of lib/projectClosure.ts are unchanged: the pm API and
 * the closure guard use their output as it is.
 */
import type { SessionUser } from "./auth";
import { prisma, type DbClient } from "./db";
import { can } from "./permissions";
import { canOpen } from "./actionCenter";
import { isJobcardScopedRole, issueSlipWhereForUser, openableJobcardIds, productionBatchWhereForUser } from "./scoping";
import { materialRequirementWhereForUser } from "@/server/api/materialRequirements";
import { qualityWhereForUser } from "@/server/api/qualitySource";
import { ncrWhereForUser } from "@/server/api/qualityTemplates";
import { requisitionScope } from "@/server/api/requisitions";
import { vendorWorkOrderWhereForUser } from "@/server/api/vendorFlow";

/** Largest value of an Int id column: a bigger number names no record (and would fail the query). */
const MAX_ID = 2_147_483_647;

type RowKind = {
  /** The page of one record: group 1 is its id (its sub-pages too). */
  re: RegExp;
  /** The module the page requires. */
  module: string;
  /** The ids among `ids` the viewer may open. */
  openIds: (user: SessionUser, ids: number[], db: DbClient) => Promise<number[]>;
};

const idsOf = (rows: { id: number }[]) => rows.map((r) => r.id);

/**
 * requisitionScope and vendorWorkOrderWhereForUser read the department from the session (the pages'
 * fresh session user carries it); resolve it when the caller's user does not.
 */
async function withDepartment(user: SessionUser, db: DbClient): Promise<SessionUser> {
  if (user.departmentId !== undefined) return user;
  const row = await db.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
  return { ...user, departmentId: row?.departmentId ?? null };
}

const ROW_KINDS: readonly RowKind[] = [
  {
    re: /^\/quality-templates\/ncr\/(\d+)(?:\/|$)/, module: "quality",
    openIds: async (user, ids, db) => idsOf(await db.qualityNcr.findMany({
      where: { AND: [await ncrWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/jobcards\/(\d+)(?:\/|$)/, module: "jobcards",
    openIds: (user, ids, db) => openableJobcardIds(user, ids, db),
  },
  {
    re: /^\/production\/(\d+)(?:\/|$)/, module: "production",
    openIds: async (user, ids, db) => idsOf(await db.productionBatch.findMany({
      where: { AND: [await productionBatchWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/issue-slips\/(\d+)(?:\/|$)/, module: "issue-slips",
    openIds: async (user, ids, db) => idsOf(await db.issueSlip.findMany({
      where: { AND: [await issueSlipWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/quality\/(\d+)(?:\/|$)/, module: "quality",
    openIds: async (user, ids, db) => idsOf(await db.qualityCheck.findMany({
      where: { AND: [await qualityWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/requisitions\/(\d+)(?:\/|$)/, module: "requisitions",
    openIds: async (user, ids, db) => idsOf(await db.purchaseRequisition.findMany({
      where: { AND: [requisitionScope(user), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/vendor-work-orders\/(\d+)(?:\/|$)/, module: "vendor-work-orders",
    openIds: async (user, ids, db) => idsOf(await db.vendorWorkOrder.findMany({
      where: { AND: [await vendorWorkOrderWhereForUser(user), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/material-requirements\/(\d+)(?:\/|$)/, module: "material-requirements",
    openIds: async (user, ids, db) => idsOf(await db.materialRequirement.findMany({
      where: { AND: [await materialRequirementWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/stock-reservations\/(\d+)(?:\/|$)/, module: "stock-reservations",
    openIds: openableReservationIds,
  },
];

/**
 * The rule of getReservationData (server/api/reservations.ts: jobcardAccessError on the ref's
 * jobcard, then the list's hidden-ref check): a jobcard-scoped role opens a reservation whose ref
 * is not a work order, or is a MATERIAL_REQUIREMENT without one, or whose work order (refType
 * JOBCARD, or the requirement's jobcard) is in its jobcard scope. Other roles open every one that exists.
 */
async function openableReservationIds(user: SessionUser, ids: number[], db: DbClient): Promise<number[]> {
  const rows = await db.stockReservation.findMany({ where: { id: { in: ids } }, select: { id: true, refType: true, refId: true } });
  if (!isJobcardScopedRole(user.role)) return idsOf(rows);
  const mrIds = [...new Set(rows.filter((r) => r.refType === "MATERIAL_REQUIREMENT").map((r) => r.refId))];
  const mrJobcard = new Map(
    (mrIds.length ? await db.materialRequirement.findMany({ where: { id: { in: mrIds } }, select: { id: true, jobcardId: true } }) : [])
      .map((m) => [m.id, m.jobcardId] as const),
  );
  const jobcardOf = (r: (typeof rows)[number]): number | null =>
    r.refType === "JOBCARD" ? r.refId : r.refType === "MATERIAL_REQUIREMENT" ? mrJobcard.get(r.refId) ?? null : null;
  const jcIds = [...new Set(rows.map(jobcardOf).filter((id): id is number => id !== null))];
  const open = new Set(jcIds.length ? await openableJobcardIds(user, jcIds, db) : []);
  return rows.filter((r) => {
    const jcId = jobcardOf(r);
    return jcId === null || open.has(jcId);
  }).map((r) => r.id);
}

/**
 * The hrefs among `hrefs` that `user` can open (see the module comment). Empty and null entries are
 * ignored; the set holds the hrefs exactly as given (query and hash included).
 */
export async function openableProjectHrefs(
  user: SessionUser,
  hrefs: Iterable<string | null | undefined>,
  db: DbClient = prisma,
): Promise<Set<string>> {
  const open = new Set<string>();
  const wanted = new Map<RowKind, Map<number, string[]>>();
  for (const href of new Set(hrefs)) {
    // The page's module first: the proxy and requirePageAccess turn everything else away.
    if (!href || !canOpen(user.role, href)) continue;
    const path = href.split(/[?#]/)[0];
    const kind = ROW_KINDS.find((k) => k.re.test(path));
    if (!kind) {
      open.add(href);
      continue;
    }
    const id = Number(kind.re.exec(path)?.[1]);
    if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_ID || !can(user.role, kind.module, "read")) continue;
    const byId = wanted.get(kind) ?? new Map<number, string[]>();
    byId.set(id, [...(byId.get(id) ?? []), href]);
    wanted.set(kind, byId);
  }
  if (!wanted.size) return open;
  const viewer = await withDepartment(user, db);
  await Promise.all([...wanted].map(async ([kind, byId]) => {
    for (const id of await kind.openIds(viewer, [...byId.keys()], db)) {
      for (const href of byId.get(id) ?? []) open.add(href);
    }
  }));
  return open;
}
