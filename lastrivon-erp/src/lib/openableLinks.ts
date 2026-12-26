/**
 * Which related-record links of a document page the viewer can actually open.
 *
 * Detail pages link the records around a document: a lot's quality checks, NCRs and production
 * batches, a BOM's batches, a GRN's inward QC and purchase returns, a PO's or RFQ's indent, a
 * challan's work order, an NCR's inspection. A module check alone (canOpen, visibleHref) is not
 * enough: the detail pages of row-scoped records answer "not found" outside the viewer's row scope,
 * so jobcard-scoped roles (operator, project engineer, department head) were offered links that
 * opened the not-found page. openableHrefs keeps only the hrefs the viewer can open:
 *
 *   /jobcards/:id               jobcards read + openableJobcardIds (the rule of jobcardAccessError)
 *   /production/:id             production read + productionBatchWhereForUser
 *   /issue-slips/:id            issue-slips read + issueSlipWhereForUser
 *   /quality/:id                quality read + qualityWhereForUser
 *   /requisitions/:id           requisitions read + requisitionScope
 *   /quality-templates/ncr/:id  quality read + ncrWhereForUser
 *   /jobwork-transactions/:id   jobwork-transactions read + jobworkTransactionWhereForUser (the
 *                               page's rule: a scoped role needs one of its jobcards in scope)
 *   /material-requirements/:id  material-requirements read + materialRequirementWhereForUser
 *   /vendor-work-orders/:id     vendor-work-orders read + vendorWorkOrderWhereForUser (department /
 *                               project scope; the viewer's department is read back when the
 *                               session user does not carry it)
 *   any other href              canOpen: the module of its page (PAGE_MODULES) is readable
 *
 * A row-scoped link also needs its record to exist (and so do its sub-pages, e.g. /quality/:id/print).
 * One id-IN query per kind; each scope builder is applied as it is (they return {} for unscoped
 * roles), nothing here widens a scope. Server only: call it once per page with every related href
 * the page may render, then link the hrefs in the returned set and show the others as plain text
 * (the document number stays visible).
 */
import type { SessionUser } from "./auth";
import { prisma, type DbClient } from "./db";
import { can } from "./permissions";
import { canOpen } from "./actionCenter";
import {
  issueSlipWhereForUser, jobworkTransactionWhereForUser, openableJobcardIds, productionBatchWhereForUser,
} from "./scoping";
import { materialRequirementWhereForUser } from "@/server/api/materialRequirements";
import { qualityWhereForUser } from "@/server/api/qualitySource";
import { requisitionScope } from "@/server/api/requisitions";
import { ncrWhereForUser } from "@/server/api/qualityTemplates";
import { vendorWorkOrderWhereForUser } from "@/server/api/vendorFlow";

type OpenableIds = (user: SessionUser, ids: number[], db: DbClient) => Promise<number[]>;

/** vendorWorkOrderWhereForUser reads the head's department from the session user; resolve it when absent. */
async function withDepartment(user: SessionUser, db: DbClient): Promise<SessionUser> {
  if (user.departmentId !== undefined) return user;
  const row = await db.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
  return { ...user, departmentId: row?.departmentId ?? null };
}

/** Largest id an Int column holds (a bigger number cannot name a record and would fail the query). */
const MAX_ID = 2_147_483_647;

const idsOf = (rows: { id: number }[]) => rows.map((r) => r.id);

/** Row-scoped detail pages: the path of one record (id = group 1), the module its page requires, the rows the viewer may open. */
const SCOPED: ReadonlyArray<{ re: RegExp; module: string; openable: OpenableIds }> = [
  {
    re: /^\/quality-templates\/ncr\/(\d+)(?:\/|$)/, module: "quality",
    openable: async (user, ids, db) => idsOf(await db.qualityNcr.findMany({
      where: { AND: [await ncrWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/jobcards\/(\d+)(?:\/|$)/, module: "jobcards",
    openable: (user, ids, db) => openableJobcardIds(user, ids, db),
  },
  {
    re: /^\/production\/(\d+)(?:\/|$)/, module: "production",
    openable: async (user, ids, db) => idsOf(await db.productionBatch.findMany({
      where: { AND: [await productionBatchWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/issue-slips\/(\d+)(?:\/|$)/, module: "issue-slips",
    openable: async (user, ids, db) => idsOf(await db.issueSlip.findMany({
      where: { AND: [await issueSlipWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/quality\/(\d+)(?:\/|$)/, module: "quality",
    openable: async (user, ids, db) => idsOf(await db.qualityCheck.findMany({
      where: { AND: [await qualityWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/requisitions\/(\d+)(?:\/|$)/, module: "requisitions",
    openable: async (user, ids, db) => idsOf(await db.purchaseRequisition.findMany({
      where: { AND: [requisitionScope(user), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/jobwork-transactions\/(\d+)(?:\/|$)/, module: "jobwork-transactions",
    openable: async (user, ids, db) => idsOf(await db.jobworkTransaction.findMany({
      where: { AND: [await jobworkTransactionWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/material-requirements\/(\d+)(?:\/|$)/, module: "material-requirements",
    openable: async (user, ids, db) => idsOf(await db.materialRequirement.findMany({
      where: { AND: [await materialRequirementWhereForUser(user, db), { id: { in: ids } }] }, select: { id: true },
    })),
  },
  {
    re: /^\/vendor-work-orders\/(\d+)(?:\/|$)/, module: "vendor-work-orders",
    openable: async (user, ids, db) => idsOf(await db.vendorWorkOrder.findMany({
      where: { AND: [await vendorWorkOrderWhereForUser(await withDepartment(user, db)), { id: { in: ids } }] }, select: { id: true },
    })),
  },
];

/**
 * The hrefs among `hrefs` that `user` can open (see the module comment). Empty and null entries
 * are ignored; the returned set holds the hrefs exactly as given.
 */
export async function openableHrefs(
  user: SessionUser,
  hrefs: ReadonlyArray<string | null | undefined>,
  db: DbClient = prisma,
): Promise<Set<string>> {
  const open = new Set<string>();
  const wanted = new Map<(typeof SCOPED)[number], Map<number, string[]>>();
  for (const href of new Set(hrefs)) {
    // The page's module first: the proxy and requirePageAccess turn anything else away.
    if (!href || !canOpen(user.role, href)) continue;
    const path = href.split(/[?#]/)[0];
    const target = SCOPED.find((s) => s.re.test(path));
    if (!target) {
      open.add(href);
      continue;
    }
    const id = Number(target.re.exec(path)?.[1]);
    if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_ID || !can(user.role, target.module, "read")) continue;
    const byId = wanted.get(target) ?? new Map<number, string[]>();
    byId.set(id, [...(byId.get(id) ?? []), href]);
    wanted.set(target, byId);
  }
  await Promise.all([...wanted].map(async ([target, byId]) => {
    for (const id of await target.openable(user, [...byId.keys()], db)) {
      for (const href of byId.get(id) ?? []) open.add(href);
    }
  }));
  return open;
}
