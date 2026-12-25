import type { SessionUser } from "../../../src/lib/auth";
import { todayISO } from "../../../src/lib/format";
import { PROJECT_SO_STATUSES, linkJobcards, projectAction, projectFromSalesOrder, updateProject } from "../../../src/server/api/pm";
import type { SeedCtx } from "../types";

/**
 * Round 3 · C1 projectLifecycle demo rows, written through the real project logic
 * (src/server/api/pm.ts) so the stage, baseline, notifications and audit rows match what the app
 * records. No Company flag is switched on. Idempotent and soft-failing: each part is skipped when its
 * result exists, and a failure is logged while the rest of the seed carries on.
 *
 * 1. Approved project with a locked baseline, linked to the seeded order and work order: the
 *    pipe-spool project (its sales order carries the FG-PIPE-SPOOL-SS304 line; seedR3Boms gave it a
 *    project BOM) gets the pipe-spool jobcard released by seedR3WorkOrders (operation entries booked
 *    by seedR3OpExecution) linked, machine and overhead budgets planned, is submitted by its project
 *    engineer, approved by the Manager (baseline: dates + budgets frozen), started (startProjectTx),
 *    and then revised once — a revised end date with a reason — so the revision history shows.
 * 2. Pending approval: a project raised from the confirmed Aurangabad Auto Ancillaries order (C-0016)
 *    through POST /pm-projects/from-sales-order (customer, contract value = order subtotal, end = the
 *    promised delivery date), budgeted and submitted by the project engineer, waiting for an approver.
 * Fictional data only.
 */
const EMAIL = (local: string) => `${local}@shreeforge.example.com`;

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser | null> {
  const u = await ctx.prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, role: true, departmentId: true, isActive: true },
  });
  return u && u.isActive ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null } : null;
}

async function bodyOf(res: Response | null, what: string): Promise<Record<string, unknown>> {
  if (!res) throw new Error(`${what}: no response`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${what}: ${res.status} ${String(body.error ?? "")}`);
  return body;
}

async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.warn(`seedR3Projects: ${name} skipped — ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** YYYY-MM-DD plus n days. */
const plusDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export async function seedR3Projects(ctx: SeedCtx): Promise<void> {
  const { prisma, itemIds, partyIds } = ctx;
  const manager = (await sessionUser(ctx, EMAIL("manager"))) ?? (await sessionUser(ctx, EMAIL("admin")));
  const engineer = await sessionUser(ctx, EMAIL("pe.rahul"));
  if (!manager) return;

  // 1. Approved, baselined and running: the pipe-spool project with its released work order.
  await scenario("approved pipe-spool project", async () => {
    const spoolId = itemIds["FG-PIPE-SPOOL-SS304"];
    if (!spoolId) return;
    const project = await prisma.project.findFirst({
      where: { status: { in: ["PLANNING", "ACTIVE"] }, closedAt: null, salesOrder: { lines: { some: { itemId: spoolId } } } },
      orderBy: { id: "asc" },
      select: { id: true, code: true, status: true, managerId: true, approvedAt: true, submittedAt: true, endDate: true, startDate: true },
    });
    if (!project || project.approvedAt) return;
    if (project.status !== "PLANNING") throw new Error(`${project.code} is already running without an approval`);
    const owner = project.managerId
      ? await prisma.user.findUnique({ where: { id: project.managerId }, select: { email: true } })
      : null;
    const pm = (owner ? await sessionUser(ctx, owner.email) : null) ?? engineer ?? manager;
    // The approver must not be the submitter.
    const approver = pm.id === manager.id ? await sessionUser(ctx, EMAIL("admin")) : manager;
    if (!approver) return;

    // The work order that makes the spools (released by seedR3WorkOrders), linked to the project.
    const jc = await prisma.jobcard.findFirst({
      where: { itemId: spoolId, releasedAt: { not: null }, status: { not: "CANCELLED" }, OR: [{ projectId: null }, { projectId: project.id }] },
      orderBy: { id: "asc" },
      select: { id: true, number: true, projectId: true },
    });
    if (jc && jc.projectId !== project.id) {
      await bodyOf(await linkJobcards(project.id, { jobcardIds: [jc.id] }, manager), `link ${jc.number} to ${project.code}`);
    }

    // Machine-hour and overhead budgets planned before the approval freezes the baseline.
    await bodyOf(await updateProject(project.id, { budgetMachine: 2400, budgetOverhead: 900 }, pm), `budget ${project.code}`);
    if (!project.submittedAt) await bodyOf(await projectAction(project.id, "submit", {}, pm), `submit ${project.code}`);
    await bodyOf(await projectAction(project.id, "approve", {}, approver), `approve ${project.code}`);
    await bodyOf(await projectAction(project.id, "start", {}, pm), `start ${project.code}`);

    // One revision after the approval: the end moves through the revised end date, with a reason.
    const end = project.endDate ? todayISO(project.endDate) : null;
    if (end) {
      await bodyOf(await updateProject(project.id, {
        revisedEndDate: plusDays(end, 7),
        reason: "Customer issued drawing rev B with changed flange drilling — fit-up and hydro test move by one week",
      }, pm), `revise ${project.code}`);
    }
  });

  // 2. Pending approval: a project raised from a confirmed order, submitted and waiting for an approver.
  await scenario("pending-approval project from a sales order", async () => {
    const partyId = partyIds["C-0016"];
    if (!partyId || !engineer) return;
    const so = await prisma.salesOrder.findFirst({
      where: { partyId, status: { in: [...PROJECT_SO_STATUSES] }, projects: { none: { status: { not: "CANCELLED" } } } },
      orderBy: { id: "desc" },
      select: { id: true, number: true, subtotal: true, party: { select: { name: true } } },
    });
    if (!so) return;
    const value = Number(so.subtotal);
    const created = await bodyOf(await projectFromSalesOrder(so.id, {
      name: `Flange and bolt-kit supply — ${so.number} (${so.party.name})`,
      managerId: engineer.id,
      location: "Machine shop, Bay 2",
      priority: "HIGH",
      budgetMaterial: Math.round(value * 0.45),
      budgetLabour: Math.round(value * 0.12),
      budgetMachine: Math.round(value * 0.1),
      budgetOverhead: Math.round(value * 0.05),
      budgetOther: Math.round(value * 0.03),
      description: "Machining, marking and EN 10204 3.1 certificates for the customer's PO; dispatch in two lots.",
    }, engineer), `project from ${so.number}`);
    await bodyOf(await projectAction(Number(created.id), "submit", {}, engineer), `submit ${String(created.code)}`);
  });
}
