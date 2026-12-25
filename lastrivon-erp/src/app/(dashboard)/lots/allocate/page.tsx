import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { HttpError, posInt } from "@/lib/api";
import { fmtDate, fmtQty } from "@/lib/format";
import { ALLOC_META, ALLOC_REF_TYPES, isAllocRefType, normalizeCode, type AllocRefType } from "@/lib/lots";
import { Badge, Card, PageHeader, cn } from "@/components/ui";
import { LotsTabs } from "@/components/lots/LotsTabs";
import { Note } from "@/components/lots/LotBits";
import { AllocationForm } from "@/components/lots/AllocationForm";
import { allocationView, pendingLotWork, type AllocationView } from "@/server/api/lots";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Document number → id for the "find a document" box. */
async function findRefId(refType: AllocRefType, refNo: string): Promise<number | null> {
  const number = normalizeCode(refNo);
  if (!number) return null;
  const where = { number };
  const row = refType === "ISSUE_SLIP" ? await prisma.issueSlip.findUnique({ where, select: { id: true } })
    : refType === "DISPATCH" ? await prisma.dispatchChallan.findUnique({ where, select: { id: true } })
      : refType === "DLC" ? await prisma.deliveryChallan.findUnique({ where, select: { id: true } })
        : await prisma.serviceCall.findUnique({ where, select: { id: true } });
  return row?.id ?? null;
}

export default async function AllocatePage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("lots");
  const sp = await searchParams;
  const rawType = (first(sp.refType) ?? "").toUpperCase();
  const refType = isAllocRefType(rawType) ? rawType : null;
  const refId = posInt(first(sp.refId));
  const refNo = (first(sp.refNo) ?? "").trim().slice(0, 40);
  let lookupMiss = "";
  if (refType && !refId && refNo) {
    const found = await findRefId(refType, refNo);
    if (found) redirect(`/lots/allocate?refType=${refType}&refId=${found}`);
    lookupMiss = `No ${ALLOC_META[refType].docLabel} numbered ${normalizeCode(refNo)}.`;
  }

  let view: AllocationView | null = null;
  let problem = "";
  if (refType && refId) {
    try {
      view = await allocationView(refType, refId, user);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      problem = e.message;
    }
  }

  if (!view) {
    const pending = await pendingLotWork(user);
    const allowed = ALLOC_REF_TYPES.filter((t) => can(user.role, ALLOC_META[t].module, "read"));
    return (
      <div>
        <PageHeader title="Allocate lots" subtitle="Pick the lots (and serials) that issue slips, dispatches, delivery challans and service calls drew from" />
        <LotsTabs active="allocate" />
        <div className="space-y-5">
          {problem && <Note tone="error">{problem}</Note>}
          {lookupMiss && <Note tone="warn">{lookupMiss}</Note>}
          <Card title="Find a document">
            <form method="get" action="/lots/allocate" className="flex flex-wrap items-end gap-2" role="search" aria-label="Find a document to allocate">
              <label className="block w-48">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Document type</span>
                <select name="refType" defaultValue={refType ?? allowed[0] ?? "ISSUE_SLIP"} className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
                  {allowed.map((t) => <option key={t} value={t}>{ALLOC_META[t].label}</option>)}
                </select>
              </label>
              <label className="block min-w-[12rem] flex-1">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Document no</span>
                <input name="refNo" defaultValue={refNo} placeholder="e.g. IS-26-00001, DC-26-00004" required
                  className="w-full rounded-md border-0 bg-white px-3 py-2 font-mono text-sm uppercase ring-1 ring-inset ring-slate-300 placeholder:normal-case placeholder:font-sans placeholder:text-slate-400 focus:ring-2 focus:ring-indigo-500" />
              </label>
              <button type="submit" className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300">Open</button>
            </form>
          </Card>
          <Card title={`Waiting for allocation (${pending.allocations.length})`}>
            {pending.allocations.length === 0 ? (
              <div className="py-6 text-center">
                <p className="text-sm text-slate-500">Every issued or dispatched tracked quantity is allocated to lots, and nothing is left on cancelled or returned documents.</p>
                <Link href="/lots" className="mt-2 inline-block text-xs font-medium text-indigo-700 hover:underline">Back to lots</Link>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] border-collapse text-sm">
                  <thead>
                    <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      <th className="px-3 py-2">Document</th><th className="px-3 py-2">Type</th><th className="px-3 py-2">Date</th><th className="px-3 py-2">Party</th>
                      <th className="px-3 py-2">Items</th><th className="px-3 py-2 text-right">Allocated</th><th className="px-3 py-2 text-right">Open</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {pending.allocations.map((d) => (
                      <tr key={`${d.refType}${d.refId}`} className="hover:bg-slate-50">
                        <td className="px-3 py-2"><Link href={`/lots/allocate?refType=${d.refType}&refId=${d.refId}`} className="font-medium text-indigo-700 hover:underline">{d.refNo}</Link></td>
                        <td className="px-3 py-2 text-xs text-slate-600">{ALLOC_META[d.refType].label}{d.status === "CANCELLED" ? <span className="ml-1 font-medium text-rose-700">· cancelled</span> : null}</td>
                        <td className="px-3 py-2 text-xs">{fmtDate(d.date)}</td>
                        <td className="px-3 py-2 text-xs">{d.party ?? "-"}</td>
                        <td className="px-3 py-2 text-xs text-slate-600">{d.items.join(", ")}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtQty(d.allocated)} / {fmtQty(d.required)}</td>
                        <td className={cn("px-3 py-2 text-right font-semibold tabular-nums", d.over > 0 ? "text-rose-700" : "text-amber-700")}>{d.over > 0 ? `+${fmtQty(d.over)} over` : fmtQty(d.remaining)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      </div>
    );
  }

  const meta = ALLOC_META[view.doc.refType];
  const canWrite = can(user.role, "lots", "write") && can(user.role, meta.module, "write");
  const stamp = view.lines.map((l) => `${l.key}:${l.allocated}:${l.allocations.length}`).join("|");
  const open = view.lines.reduce((s, l) => s + l.remaining, 0);
  return (
    <div>
      <Link href="/lots/allocate" className="mb-2 inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-700"><ArrowLeft className="h-3.5 w-3.5" aria-hidden /> All documents</Link>
      <PageHeader title={`Allocate lots — ${view.doc.refNo}`}
        subtitle={`${meta.label} · ${fmtDate(view.doc.date)}${view.doc.partyName ? ` · ${view.doc.partyName}` : ""}`}
        actions={
          <Link href={view.doc.href} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <ExternalLink className="h-4 w-4" aria-hidden /> Open {meta.docLabel}
          </Link>
        } />
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
          <Badge status={view.doc.status} />
          <span>{view.lines.length} tracked line{view.lines.length === 1 ? "" : "s"}</span>
          {open > 0 && <span className="font-medium text-amber-700">· {fmtQty(open)} still to allocate</span>}
        </div>
        {!view.doc.allocatable && view.doc.blockedReason && <Note tone="warn">{view.doc.blockedReason}</Note>}
        {!canWrite && view.doc.allocatable && <Note>Your role can view this allocation but not change it.</Note>}
        {view.lines.length === 0 ? (
          <Card>
            <div className="py-6 text-center">
              <p className="text-sm text-slate-600">This {meta.docLabel} has no lot- or serial-tracked lines.</p>
              <Link href="/lots/settings" className="mt-2 inline-block text-xs font-medium text-indigo-700 hover:underline">Item tracking settings</Link>
            </div>
          </Card>
        ) : (
          <>
            <Note>
              Lots are listed earliest expiry first, then oldest receipt (FEFO) and the suggested quantities are filled in. Only released, unexpired lots that held the stock on {fmtDate(view.doc.date)} can be picked.
            </Note>
            <AllocationForm key={stamp} view={view} canWrite={canWrite} />
          </>
        )}
      </div>
    </div>
  );
}
