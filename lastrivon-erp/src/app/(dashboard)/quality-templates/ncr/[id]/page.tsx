import Link from "next/link";
import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { openableHrefs } from "@/lib/openableLinks";
import { fmtDate, fmtDateTime, fmtMoney, fmtQty } from "@/lib/format";
import { Badge, PageHeader } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { Stepper } from "@/components/quality/bits";
import { NcrDetailForm } from "@/components/quality/NcrDetailForm";
import {
  NCR_DISPOSITION_LABELS, NCR_SOURCE_LABELS, NCR_STATUS_LABELS, NCR_STEPS, ageDays,
  type NcrDispositionKey, type NcrSourceKey, type NcrStatusKey,
} from "@/lib/qualityTemplates";
import { ncrFormOptions, ncrWhereForUser } from "@/server/api/qualityTemplates";

export const dynamic = "force-dynamic";

export default async function NcrDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("quality");
  const { id } = await params;
  const ncrId = posInt(id);
  if (!ncrId) notFound();
  const scope = await ncrWhereForUser(user);
  const n = await prisma.qualityNcr.findFirst({
    where: { AND: [{ id: ncrId }, scope] },
    include: {
      item: { select: { id: true, code: true, name: true } }, party: { select: { id: true, code: true, name: true } },
      lot: { select: { id: true, lotNo: true } }, jobcard: { select: { id: true, number: true } },
      qualityCheck: { select: { id: true, number: true, result: true, refType: true, refNo: true } }, owner: { select: { id: true, name: true } },
    },
  });
  if (!n) notFound();
  const canWrite = can(user.role, "quality", "write");
  const canManage = user.role === "ADMIN" || user.role === "MANAGER";
  const canClose = canWrite && (canManage || n.ownerId === user.id);
  const [options, history, people, linkable] = await Promise.all([
    ncrFormOptions(user),
    prisma.auditLog.findMany({ where: { entity: "QualityNcr", entityId: n.id }, orderBy: { id: "desc" }, take: 30 }),
    prisma.user.findMany({ where: { id: { in: [n.createdById, n.closedById].filter((x): x is number => !!x) } }, select: { id: true, name: true } }),
    // An NCR the viewer owns or raised can point at a check or jobcard outside their row scope: link only what opens.
    openableHrefs(user, [n.qualityCheck ? `/quality/${n.qualityCheck.id}` : null, n.jobcard ? `/jobcards/${n.jobcard.id}` : null]),
  ]);
  // Keep the NCR's own links selectable even when they fall outside the user's option lists.
  if (n.jobcard && !options.jobcards.some((j) => j.value === n.jobcard!.id)) options.jobcards.unshift({ value: n.jobcard.id, label: n.jobcard.number, sub: "" });
  if (n.item && !options.items.some((i) => i.value === n.item!.id)) options.items.unshift({ value: n.item.id, label: `${n.item.code} · ${n.item.name}`, sub: "inactive" });
  if (n.party && !options.parties.some((p) => p.value === n.party!.id)) options.parties.unshift({ value: n.party.id, label: n.party.name, sub: n.party.code, type: "BOTH" });
  const nameOf = (uid: number | null) => people.find((p) => p.id === uid)?.name ?? "—";
  const age = ageDays(n.date, n.closedAt ?? new Date());

  return (
    <div>
      <PageHeader title={`NCR ${n.number}`} subtitle={`${n.source ? NCR_SOURCE_LABELS[n.source as NcrSourceKey] ?? n.source : "Non-conformance"} · ${fmtDate(n.date)} · ${n.status === "CLOSED" ? `closed after ${age} d` : `open ${age} d`}`}
        actions={<Link href="/quality-templates/ncr" className="rounded-md px-3.5 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">← NCRs</Link>} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white px-5 py-4 shadow-sm ring-1 ring-slate-200">
        <Stepper steps={NCR_STEPS} current={n.status} finished={n.status === "CLOSED"} />
        <div className="flex items-center gap-2">
          {n.disposition && <Badge status={n.disposition} label={NCR_DISPOSITION_LABELS[n.disposition as NcrDispositionKey]} />}
          <Badge status={n.status} label={NCR_STATUS_LABELS[n.status as NcrStatusKey]} />
        </div>
      </div>
      <div className="mb-4 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Inspection", value: n.qualityCheck
            ? (linkable.has(`/quality/${n.qualityCheck.id}`)
              ? <Link href={`/quality/${n.qualityCheck.id}`} className="text-indigo-700 hover:underline">{n.qualityCheck.number} · {n.qualityCheck.result}</Link>
              : `${n.qualityCheck.number} · ${n.qualityCheck.result}`)
            : "—" },
          { label: "Against", value: n.qualityCheck ? `${n.qualityCheck.refType} ${n.qualityCheck.refNo}` : n.jobcard
            ? (linkable.has(`/jobcards/${n.jobcard.id}`) ? <Link href={`/jobcards/${n.jobcard.id}`} className="text-indigo-700 hover:underline">{n.jobcard.number}</Link> : n.jobcard.number)
            : "—" },
          { label: "Item", value: n.item ? `${n.item.code} · ${n.item.name}` : "—" },
          { label: "Party", value: n.party ? `${n.party.name} (${n.party.code})` : "—" },
          { label: "Lot", value: n.lot?.lotNo ?? "—" },
          { label: "Quantity", value: fmtQty(Number(n.qty)) },
          { label: "Owner", value: n.owner?.name ?? "—" },
          { label: "Raised by", value: nameOf(n.createdById) },
          { label: "Cost impact", value: n.costImpact === null ? "—" : fmtMoney(Number(n.costImpact)) },
          { label: "Closed", value: n.closedAt ? `${fmtDateTime(n.closedAt)} · ${nameOf(n.closedById)}` : "—" },
        ]} />
      </div>
      <NcrDetailForm me={user.id} options={options} canWrite={canWrite} canClose={canClose} canManage={canManage}
        ncr={{
          id: n.id, number: n.number, status: n.status, source: n.source, itemId: n.itemId, partyId: n.partyId, jobcardId: n.jobcardId, checkId: n.checkId,
          description: n.description, defectType: n.defectType, qty: Number(n.qty), disposition: n.disposition, rootCause: n.rootCause,
          correctiveAction: n.correctiveAction, preventiveAction: n.preventiveAction, costImpact: n.costImpact === null ? null : Number(n.costImpact), ownerId: n.ownerId,
        }} />
      <div className="mt-4 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h3 className="mb-3 text-sm font-semibold text-slate-800">History</h3>
        {history.length ? (
          <ol className="space-y-2 text-xs">
            {history.map((h) => (
              <li key={h.id} className="flex flex-wrap justify-between gap-2">
                <span className="text-slate-700">{h.action}</span>
                <span className="text-slate-400">{h.userEmail} · {fmtDateTime(h.createdAt)}</span>
              </li>
            ))}
          </ol>
        ) : <p className="text-sm text-slate-500">No history recorded.</p>}
      </div>
    </div>
  );
}
