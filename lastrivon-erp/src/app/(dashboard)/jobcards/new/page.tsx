import { redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { can, canCreateJobcard } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { MAX_UPLOAD_MB } from "@/lib/attachments";
import { loadProcesses } from "@/server/api/processes";
import { JobcardForm, type JobcardBomOption, type JobcardFormInitial, type JobcardProjectOption, type JobcardSoLineOption } from "@/components/jobcard/JobcardForm";
import { bomSelectOptions } from "../../production/new/bomOptions";
import { isBomPickable } from "@/components/bom/lifecycle";
import { fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Quantity from the URL: positive, at most 3 decimals, sane upper bound; anything else is ignored. */
function parseQty(raw: string | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000_000) return null;
  return Math.round(value * 1000) / 1000;
}

export default async function NewJobcardPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await requirePageAccess("jobcards", "write");
  // Department Heads run operations on existing jobcards but cannot create them (API returns 403).
  if (!canCreateJobcard(user.role)) redirect("/jobcards");
  const sp = await searchParams;

  const [parties, items, users, processes, machines, transactions] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" }, select: { id: true, name: true, gstin: true } }),
    prisma.item.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
    prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, name: true, role: true, department: { select: { name: true } } },
      orderBy: { name: "asc" },
    }),
    loadProcesses({ activeOnly: true }),
    prisma.machine.findMany({ where: { status: "ACTIVE" }, orderBy: { name: "asc" }, select: { name: true } }),
    prisma.jobworkTransaction.findMany({
      where: { cancelledAt: null }, orderBy: { id: "desc" }, take: 100,
      include: { inwardParty: { select: { id: true, name: true } }, inwardMovements: { where: { kind: "IN" }, orderBy: { id: "asc" } } },
    }),
  ]);

  // Round 3 · B6 work-order links: status-aware BOM picker, PM projects, open sales-order lines.
  const [bomRows, projectRows, soLineRows] = await Promise.all([
    prisma.bom.findMany({
      where: { status: { not: "SUPERSEDED" } },
      select: {
        id: true, code: true, name: true, revision: true, isActive: true, status: true, projectId: true, finishedItemId: true,
        finishedItem: { select: { name: true } }, project: { select: { code: true } },
      },
      orderBy: { code: "asc" },
      take: 2000,
    }),
    can(user.role, "pm", "read")
      ? prisma.project.findMany({
        where: { status: { in: ["PLANNING", "ACTIVE", "ON_HOLD"] } },
        select: { id: true, code: true, name: true, status: true, salesOrderId: true },
        orderBy: { id: "desc" },
        take: 300,
      })
      : Promise.resolve([]),
    can(user.role, "sales-orders", "read")
      ? prisma.salesOrderLine.findMany({
        where: { salesOrder: { status: { in: ["CONFIRMED", "PROCESSING"] }, closedAt: null } },
        select: {
          id: true, qty: true, qtyDispatched: true, itemId: true, item: { select: { code: true, name: true } },
          salesOrder: { select: { id: true, number: true, partyId: true, party: { select: { name: true } } } },
        },
        orderBy: { id: "desc" },
        take: 300,
      })
      : Promise.resolve([]),
  ]);
  const bomById = new Map(bomRows.map((b) => [b.id, b]));
  const boms: JobcardBomOption[] = bomSelectOptions(bomRows).flatMap((o) => {
    const b = bomById.get(o.value);
    return b ? [{ value: b.id, label: o.label, code: b.code, name: b.name, revision: b.revision, itemId: b.finishedItemId, projectId: b.projectId, isActive: b.isActive }] : [];
  });
  const projectBySo = new Map<number, number>();
  for (const p of projectRows) if (p.salesOrderId && !projectBySo.has(p.salesOrderId)) projectBySo.set(p.salesOrderId, p.id);
  const projects: JobcardProjectOption[] = projectRows.map((p) => ({ value: p.id, label: `${p.code} · ${p.name}${p.status === "ON_HOLD" ? " (on hold)" : ""}`, code: p.code }));
  const soLines: JobcardSoLineOption[] = soLineRows.map((l) => {
    const open = Math.max(0, Math.round((Number(l.qty) - Number(l.qtyDispatched)) * 1000) / 1000);
    return {
      value: l.id,
      label: `${l.salesOrder.number} · ${l.item.code} · ${fmtQty(open)} open · ${l.salesOrder.party.name}`,
      itemId: l.itemId, itemName: l.item.name, partyId: l.salesOrder.partyId, openQty: open,
      projectId: projectBySo.get(l.salesOrder.id) ?? null,
    };
  });

  // Prefill from the BOM planner (/boms/[id] → /jobcards/new?itemId=&bomId=&qty=); invalid values are ignored.
  const initial: JobcardFormInitial = {};
  const bomId = posInt(one(sp.bomId));
  const bom = bomId
    ? await prisma.bom.findUnique({ where: { id: bomId }, select: { id: true, code: true, name: true, revision: true, finishedItemId: true, isActive: true, status: true } })
    : null;
  const requestedItemId = posInt(one(sp.itemId));
  const item = items.find((row) => row.id === (requestedItemId ?? bom?.finishedItemId ?? -1)) ?? null;
  if (item) {
    initial.itemId = item.id;
    initial.itemDescription = item.name;
  }
  // Round 3 · B6: an inactive alternate (BomPlanner links those too) is prefilled as well; the form then
  // asks a non-manager for the reason the server requires. Only a BOM the picker lists is prefilled:
  // never a superseded revision, nor one still in draft, under review or rejected.
  if (bom && isBomPickable(bom.status) && (!item || bom.finishedItemId === item.id)) {
    initial.bom = { id: bom.id, code: bom.code, name: bom.name, revision: bom.revision };
    if (!item) {
      const finished = items.find((row) => row.id === bom.finishedItemId);
      if (finished) {
        initial.itemId = finished.id;
        initial.itemDescription = finished.name;
      }
    }
  }
  initial.qtyOrdered = parseQty(one(sp.qty));
  // ?projectId= (from a PM project) and ?salesOrderLineId= (from a sales order line) prefill the links.
  const projectId = posInt(one(sp.projectId));
  if (projectId && projects.some((p) => p.value === projectId)) initial.projectId = projectId;
  const soLine = soLines.find((l) => l.value === posInt(one(sp.salesOrderLineId))) ?? null;
  if (soLine) {
    initial.salesOrderLineId = soLine.value;
    initial.partyId = soLine.partyId;
    if (soLine.projectId) initial.projectId = soLine.projectId;
    if (!initial.itemId) {
      initial.itemId = soLine.itemId;
      initial.itemDescription = soLine.itemName;
    }
    if (!initial.qtyOrdered && soLine.openQty > 0) initial.qtyOrdered = soLine.openQty;
    if (!initial.bom) {
      const fits = boms.filter((b) => b.itemId === soLine.itemId && b.isActive && (b.projectId === null || b.projectId === (initial.projectId ?? null)));
      const own = fits.filter((b) => b.projectId !== null);
      const only = own.length === 1 ? own[0] : fits.length === 1 ? fits[0] : null;
      if (only) initial.bom = { id: only.value, code: only.code, name: only.name, revision: only.revision };
    }
  }

  // Operators first; Staff are allowed by the API but listed after, with their role shown.
  const operators = users
    .filter((u) => u.role === "OPERATOR" || u.role === "STAFF")
    .sort((a, b) => Number(a.role !== "OPERATOR") - Number(b.role !== "OPERATOR"));
  // A Project Engineer always owns the jobcards they create (the API forces projectEngineerId = self).
  const isEngineer = user.role === "PROJECT_ENGINEER";
  const engineers = users.filter((u) => u.role === "PROJECT_ENGINEER" && (!isEngineer || u.id === user.id));
  const inwardRows = transactions.flatMap((transaction) => transaction.inwardMovements.map((movement) => ({
    value: movement.id,
    label: `#${movement.id} · ${transaction.number} · ${transaction.inwardParty.name} · ${movement.itemDescription} · ${movement.lotBatchNo ?? "no lot"}`,
  })));

  return (
    <JobcardForm
      parties={parties.map((p) => ({ value: p.id, label: p.name, sub: p.gstin ?? undefined }))}
      items={items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` }))}
      operators={operators.map((u) => ({ value: u.id, label: `${u.name} · ${u.role === "OPERATOR" ? "operator" : "staff"}${u.department ? ` (${u.department.name})` : ""}` }))}
      engineers={engineers.map((u) => ({ value: u.id, label: u.name }))}
      isEngineer={isEngineer}
      selfId={user.id}
      transactions={transactions.map((transaction) => ({ value: transaction.id, label: `${transaction.number} · Inward ${transaction.inwardParty.name}` }))}
      inwardRows={inwardRows}
      processes={processes}
      machines={machines.map((m) => m.name)}
      initial={initial}
      maxUploadMb={MAX_UPLOAD_MB}
      boms={boms}
      projects={projects}
      soLines={soLines}
      isManager={user.role === "ADMIN" || user.role === "MANAGER"}
    />
  );
}
