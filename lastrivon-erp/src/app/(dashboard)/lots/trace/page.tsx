import Link from "next/link";
import { ArrowDownLeft, ArrowUpRight, Search, Waypoints } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { Card, LinkButton, PageHeader } from "@/components/ui";
import { LotsTabs } from "@/components/lots/LotsTabs";
import { LotStatusBadge, Note, SerialStatusBadge } from "@/components/lots/LotBits";
import { TraceTree } from "@/components/lots/TraceTree";
import { traceLookup, type TraceHit } from "@/server/api/lots";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const clip = (v: string | undefined) => (v ?? "").trim().slice(0, 80);

function hitHref(h: TraceHit): string {
  return h.kind === "LOT" ? `/lots/trace?lotId=${h.id}` : `/lots/trace?serialId=${h.id}`;
}

function HitBadge({ h }: { h: TraceHit }) {
  return h.kind === "LOT" ? <LotStatusBadge status={h.status} /> : <SerialStatusBadge status={h.status} />;
}

export default async function TracePage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("lots");
  const sp = await searchParams;
  const lot = clip(first(sp.lot));
  const serial = clip(first(sp.serial));
  const q = clip(first(sp.q));
  const item = clip(first(sp.item));
  const lotId = posInt(first(sp.lotId));
  const serialId = posInt(first(sp.serialId));
  const asked = !!(lot || serial || q || lotId || serialId);
  // Links only to records this viewer can open (module and row scope); the rest stay as plain text.
  const result = asked ? await traceLookup({ lot, serial, q, item, lotId, serialId, role: user.role, user }) : null;
  const recent = asked ? [] : await prisma.inventoryLot.findMany({
    where: { qtyAvailable: { gt: 0 } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 8,
    select: { id: true, lotNo: true, status: true, item: { select: { code: true } } },
  });
  const focus = result?.focus ?? null;
  const canService = can(user.role, "service-calls", "write");
  const others = result && focus ? result.hits.filter((h) => !(h.kind === focus.kind && h.id === focus.id)) : [];
  const term = result?.term || q || lot || serial;

  return (
    <div>
      <PageHeader title="Traceability" subtitle="Backward to the supplier and GRN, forward to issues, production, dispatches and customers" />
      <LotsTabs active="trace" />
      <div className="space-y-5">
        <Card>
          <form method="get" action="/lots/trace" role="search" aria-label="Trace a lot or serial" className="flex flex-wrap items-end gap-2">
            <label className="block min-w-[16rem] flex-1">
              <span className="mb-1 block text-[11px] font-medium text-slate-600">Lot no, supplier lot / heat no, or serial no</span>
              <span className="relative block">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
                <input name="q" defaultValue={q || lot || serial || ""} autoFocus={!asked} placeholder="e.g. LOT-261101-001, HT-24531, FLG80-0012"
                  className="w-full rounded-md border-0 bg-white py-2 pl-8 pr-3 font-mono text-sm uppercase ring-1 ring-inset ring-slate-300 placeholder:normal-case placeholder:font-sans placeholder:text-slate-400 focus:ring-2 focus:ring-indigo-500" />
              </span>
            </label>
            <label className="block w-44">
              <span className="mb-1 block text-[11px] font-medium text-slate-600">Item code (optional)</span>
              <input name="item" defaultValue={item} placeholder="Any item" className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm uppercase ring-1 ring-inset ring-slate-300 placeholder:normal-case placeholder:text-slate-400 focus:ring-2 focus:ring-indigo-500" />
            </label>
            <button type="submit" className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300">
              <Waypoints className="h-4 w-4" aria-hidden /> Trace
            </button>
          </form>
        </Card>

        {!asked && (
          <Card title="Start a trace">
            <p className="text-sm text-slate-600">Scan or type a lot number, the supplier&apos;s lot / heat number, or a serial number. A recall usually starts here: trace forward to see every issue, batch, dispatch and customer the lot reached, then hold it (and everything made from it) from the lot page.</p>
            {recent.length > 0 && (
              <div className="mt-3">
                <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">Recent lots with stock</h4>
                <div className="flex flex-wrap gap-1.5">
                  {recent.map((l) => (
                    <Link key={l.id} href={`/lots/trace?lotId=${l.id}`} className="inline-flex items-center gap-1.5 rounded-md bg-slate-50 px-2 py-1 text-xs ring-1 ring-slate-200 hover:bg-indigo-50">
                      <span className="font-mono font-medium text-indigo-700">{l.lotNo}</span><span className="text-slate-500">{l.item.code}</span>
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </Card>
        )}

        {result && !focus && result.hits.length === 0 && (
          <Note tone="warn">Nothing matches <strong className="font-mono">{term}</strong>. Check the number, or search the <Link href={`/lots?q=${encodeURIComponent(term)}`} className="underline">lot list</Link>.</Note>
        )}

        {result && !focus && result.hits.length > 0 && (
          <Card title={result.exact ? `${result.hits.length} matches for ${term}` : `No exact match for ${term} — similar numbers`}>
            <ul className="divide-y divide-slate-100">
              {result.hits.map((h) => (
                <li key={`${h.kind}${h.id}`}>
                  <Link href={hitHref(h)} className="flex flex-wrap items-center gap-2 px-1 py-2 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300">
                    <span className="w-14 text-[10px] font-semibold uppercase tracking-wide text-slate-400">{h.kind === "LOT" ? "Lot" : "Serial"}</span>
                    <span className="font-mono text-sm font-medium text-indigo-700">{h.label}</span>
                    <span className="text-xs text-slate-600">{h.itemCode} · {h.itemName}</span>
                    {h.sub && <span className="text-xs text-slate-400">{h.sub}</span>}
                    <span className="ml-auto"><HitBadge h={h} /></span>
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        )}

        {focus && (
          <>
            <Card>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{focus.kind === "LOT" ? "Lot" : "Serial number"}</p>
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-lg font-bold text-slate-900">{focus.label}</span><HitBadge h={focus} />
                  </p>
                  <p className="text-sm text-slate-600">{focus.itemCode} · {focus.itemName}{focus.sub ? ` · ${focus.sub}` : ""}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {focus.kind === "LOT" && (
                    <Link href={`/lots/${focus.id}`} className="rounded-md bg-white px-3 py-1.5 text-xs font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                      Open lot{can(user.role, "lots", "write") ? " · hold / recall" : ""}
                    </Link>
                  )}
                  {focus.kind !== "LOT" && canService && (
                    <>
                      {/* Both forms prefill the customer, product and serial from ?serialId= */}
                      <LinkButton href={`/service-calls/new?serialId=${focus.id}`} label="Log service call" />
                      <LinkButton href={`/service-calls/contracts/new?serialId=${focus.id}`} label="Add AMC" variant="secondary" />
                    </>
                  )}
                </div>
              </div>
              {others.length > 0 && (
                <p className="mt-2 text-xs text-slate-500">
                  Also matching: {others.map((h, i) => <span key={`${h.kind}${h.id}`}>{i ? ", " : ""}<Link href={hitHref(h)} className="text-indigo-700 hover:underline">{h.label} ({h.itemCode})</Link></span>)}
                </p>
              )}
            </Card>
            <div className="grid gap-5 xl:grid-cols-2">
              <Card title="Backward — where it came from" actions={<ArrowDownLeft className="h-4 w-4 text-slate-400" aria-hidden />}>
                {result?.backward ? <TraceTree root={result.backward} /> : <p className="text-sm text-slate-400">No source recorded.</p>}
              </Card>
              <Card title="Forward — where it went" actions={<ArrowUpRight className="h-4 w-4 text-slate-400" aria-hidden />}>
                {result?.forward ? <TraceTree root={result.forward} /> : <p className="text-sm text-slate-400">No movements recorded.</p>}
              </Card>
            </div>
            <p className="text-[11px] text-slate-400">Traced {fmtDate(new Date())}. Quantities are lot quantities; links open the documents.</p>
          </>
        )}
      </div>
    </div>
  );
}
