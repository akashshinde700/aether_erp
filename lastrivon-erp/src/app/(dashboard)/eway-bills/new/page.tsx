import Link from "next/link";
import { FileText, Package, Receipt, Truck } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { HttpError, posInt } from "@/lib/api";
import { fmtDate, fmtMoney } from "@/lib/format";
import { Badge, Card, PageHeader } from "@/components/ui";
import { EwbForm } from "@/components/eway/EwbForm";
import { EWB_DISPLAY, EWB_REF_TYPES, type EwbRefTypeKey } from "@/lib/ewayBill";
import { buildPrefill, ewbSourceChoices, thresholdsFromEnv, type EwbPrefill } from "@/server/api/ewayBills";

export const dynamic = "force-dynamic";

type SP = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const GROUPS: { refType: EwbRefTypeKey; title: string; icon: React.ReactNode; empty: string }[] = [
  { refType: "INVOICE", title: "Issued invoices", icon: <Receipt className="h-4 w-4" aria-hidden="true" />, empty: "No issued invoice of the last 60 days is waiting." },
  { refType: "DISPATCH", title: "Dispatches", icon: <Truck className="h-4 w-4" aria-hidden="true" />, empty: "No dispatch of the last 60 days is waiting." },
  { refType: "DLC", title: "Delivery challans", icon: <Package className="h-4 w-4" aria-hidden="true" />, empty: "No delivery challan of the last 60 days is waiting." },
];

export default async function NewEwayBillPage({ searchParams }: { searchParams: SP }) {
  const user = await requirePageAccess("eway-bills", "write");
  const sp = await searchParams;
  const rawType = (one(sp.refType) ?? "").toUpperCase();
  const refId = posInt(one(sp.refId));
  const partyId = posInt(one(sp.partyId));
  const refType = EWB_REF_TYPES.find((r) => r.value === rawType)?.value;

  if (!refType) {
    const [choices, parties] = await Promise.all([
      ewbSourceChoices(user),
      can(user.role, "parties", "read")
        ? prisma.party.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, take: 1000, select: { id: true, code: true, name: true, city: true } })
        : [],
    ]);
    return (
      <div>
        <PageHeader title="New e-way bill" subtitle="Pick the document the goods move on; its values, HSN codes and parties are filled in for you" />
        {rawType && <p role="alert" className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">Unknown source type &quot;{rawType}&quot;.</p>}
        <div className="grid gap-4 lg:grid-cols-3">
          {GROUPS.map((g) => {
            const list = choices.filter((c) => c.refType === g.refType);
            return (
              <Card key={g.refType} title={g.title}>
                {list.length ? (
                  <ul className="max-h-96 divide-y divide-slate-100 overflow-y-auto">
                    {list.map((c) => (
                      <li key={c.refId}>
                        <Link href={`/eway-bills/new?refType=${c.refType}&refId=${c.refId}`} className="flex items-center justify-between gap-2 rounded px-1 py-2 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
                          <span className="min-w-0">
                            <span className="flex items-center gap-1.5 text-sm font-semibold text-indigo-700">{g.icon}{c.no}</span>
                            <span className="block truncate text-xs text-slate-500">{c.party} · {fmtDate(c.date)}</span>
                          </span>
                          <span className="shrink-0 text-right text-xs text-slate-500">
                            {c.value ? <span className="block tabular-nums text-slate-700">{fmtMoney(c.value)}</span> : null}
                            <Badge status={c.status} />
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : <p className="py-4 text-sm text-slate-400">{g.empty}</p>}
              </Card>
            );
          })}
        </div>
        <Card title="Other movement" className="mt-4">
          <form action="/eway-bills/new" method="get" className="flex flex-wrap items-end justify-between gap-3">
            <input type="hidden" name="refType" value="OTHER" />
            <p className="max-w-xl text-sm text-slate-600">
              Goods moving on another document (sales return pickup, own-use transfer, inward job work return): enter the details by hand.
              Pick the party to fill in its GSTIN and address.
            </p>
            <div className="flex flex-wrap items-end gap-2">
              {parties.length > 0 && (
                <label className="block text-xs font-medium text-slate-600">
                  Party
                  <select name="partyId" defaultValue="" className="mt-1 block w-72 max-w-full rounded-md border-0 bg-white px-2.5 py-2 text-sm text-slate-800 ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500">
                    <option value="">No party (enter by hand)</option>
                    {parties.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.code}{p.city ? `, ${p.city}` : ""})</option>)}
                  </select>
                </label>
              )}
              <button type="submit" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                <FileText className="h-4 w-4" aria-hidden="true" /> Enter manually
              </button>
            </div>
          </form>
        </Card>
      </div>
    );
  }

  let prefill: EwbPrefill | null = null;
  let problem = "";
  try {
    prefill = await buildPrefill(refType, refId, user, { partyId });
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    problem = err.message;
  }

  if (!prefill) {
    return (
      <div>
        <PageHeader title="New e-way bill" />
        <Card>
          <p role="alert" className="text-sm text-rose-700">{problem}</p>
          <div className="mt-3 flex gap-3 text-sm">
            <Link href="/eway-bills/new" className="font-medium text-indigo-700 hover:underline">Choose another document</Link>
            <Link href="/eway-bills" className="text-slate-500 hover:underline">Back to e-way bills</Link>
          </div>
        </Card>
      </div>
    );
  }

  if (prefill.active) {
    const a = prefill.active;
    return (
      <div>
        <PageHeader title="New e-way bill" subtitle={prefill.ref.label} />
        <Card>
          {a.via ? (
            <p className="text-sm text-slate-700">
              The goods of this document already move under e-way bill <Link href={`/eway-bills/${a.id}`} className="font-semibold text-indigo-700 hover:underline">{a.number}</Link>{" "}
              <Badge status={EWB_DISPLAY[a.display].tone} label={EWB_DISPLAY[a.display].label} />
              {a.ewbNo ? <> (no. {a.ewbNo})</> : null}, made on {a.via}. One movement takes one e-way bill: a whole-invoice bill and bills on its
              dispatch lots cannot both be live. Delete or cancel that bill first if the goods move differently.
            </p>
          ) : (
            <p className="text-sm text-slate-700">
              This document already has e-way bill <Link href={`/eway-bills/${a.id}`} className="font-semibold text-indigo-700 hover:underline">{a.number}</Link>{" "}
              <Badge status={EWB_DISPLAY[a.display].tone} label={EWB_DISPLAY[a.display].label} />
              {a.ewbNo ? <> (no. {a.ewbNo})</> : null}. The portal allows one e-way bill per document: open it to update the vehicle, extend or cancel it.
            </p>
          )}
          <div className="mt-3 flex gap-3 text-sm">
            <Link href={`/eway-bills/${a.id}`} className="font-medium text-indigo-700 hover:underline">Open {a.number}</Link>
            {prefill.ref.href && <Link href={prefill.ref.href} className="text-slate-500 hover:underline">Back to {prefill.ref.label}</Link>}
          </div>
        </Card>
      </div>
    );
  }

  const company = await prisma.company.findFirst({ select: { gstin: true } });
  const cancelled = prefill.existing.filter((e) => e.status === "CANCELLED");
  const notices = cancelled.length
    ? [...prefill.notices, `Cancelled earlier: ${cancelled.map((c) => `${c.number}${c.ewbNo ? ` (${c.ewbNo})` : ""}`).join(", ")}.`]
    : prefill.notices;
  return (
    <div>
      <PageHeader title="New e-way bill" subtitle={`${prefill.ref.label} · fill in transport (Part-B), check the warnings, save the draft`} />
      <EwbForm
        mode="create"
        initial={prefill.data}
        locks={prefill.locks}
        notices={notices}
        thresholds={thresholdsFromEnv()}
        ownGstin={company?.gstin ?? null}
        refLabel={prefill.ref.label}
        refHref={prefill.ref.href}
        cancelHref={prefill.ref.href ?? "/eway-bills"}
        nowIso={new Date().toISOString()}
      />
    </div>
  );
}
