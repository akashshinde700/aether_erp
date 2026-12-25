import Link from "next/link";
import { notFound } from "next/navigation";
import { CalendarClock, ShieldCheck, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { canOpen } from "@/lib/actionCenter";
import { fmtDate, fmtDateTime, fmtMoney, todayISO } from "@/lib/format";
import { Badge, Card, PageHeader } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { ContractActions } from "@/components/service/ContractActions";
import { CONTRACT_EXPIRY_ALERT_DAYS, CONTRACT_STATUS_LABEL, CONTRACT_STATUS_TONE, CONTRACT_TYPE_HINT, callTypeLabel, type ContractTypeKey } from "@/components/service/meta";
import { contractView, loadContract, serviceItems } from "@/server/api/serviceCalls";

export const dynamic = "force-dynamic";

export default async function ServiceContractPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("service-calls");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const c = await loadContract(id);
  if (!c) notFound();
  const today = todayISO();
  const v = contractView(c, user, today);
  const svcItems = v.actions.bill ? await serviceItems() : [];
  const usedPct = v.visitsIncluded ? Math.min(100, Math.round((v.visitsUsed / v.visitsIncluded) * 100)) : null;
  // Party and invoice pages are other modules: an Operator reads the contract but neither of them, a Department Head no invoices.
  const openParty = canOpen(user.role, `/parties/${v.party.id}`);
  const openInvoice = v.invoice ? canOpen(user.role, `/invoices/${v.invoice.id}`) : false;

  return (
    <div>
      <PageHeader
        title={`${v.typeLabel} ${v.number}`}
        subtitle={`${v.party.name} · ${v.scope}`}
        actions={
          <ContractActions
            contract={{ id: v.id, number: v.number, partyName: v.party.name, value: v.value, visitsIncluded: v.visitsIncluded, renewal: v.renewal }}
            actions={v.actions} serviceItems={svcItems} today={today}
          />
        }
      />

      <div className="mb-4 space-y-2">
        {v.display === "EXPIRING" && (
          <p className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200" role="status">
            <CalendarClock className="h-4 w-4 shrink-0" aria-hidden="true" /> Expires {fmtDate(v.end)} — {v.daysLeft === 0 ? "today" : `${v.daysLeft} day${v.daysLeft === 1 ? "" : "s"} left`} (alert window {CONTRACT_EXPIRY_ALERT_DAYS} days). Renew to keep the equipment covered.
          </p>
        )}
        {v.display === "EXPIRED" && (
          <p className="flex items-center gap-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200" role="status">
            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" /> Ended {fmtDate(v.end)} — new calls are chargeable unless it is renewed.
          </p>
        )}
        {v.display === "UPCOMING" && (
          <p className="flex items-center gap-2 rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-800 ring-1 ring-sky-200"><CalendarClock className="h-4 w-4 shrink-0" aria-hidden="true" /> Starts {fmtDate(v.start)}.</p>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card title="Contract">
            <DetailGrid items={[
              { label: "Status", value: <Badge status={CONTRACT_STATUS_TONE[v.display]} label={CONTRACT_STATUS_LABEL[v.display]} /> },
              { label: "Customer", value: openParty ? <Link href={`/parties/${v.party.id}`} className="text-indigo-700 hover:underline">{v.party.name}</Link> : v.party.name },
              { label: "Type", value: v.typeLabel },
              { label: "Covers", value: v.scope },
              { label: "Start", value: fmtDate(v.start) },
              { label: "End", value: fmtDate(v.end) },
              { label: "Value", value: v.value === null ? "-" : `${fmtMoney(v.value)} + GST` },
              { label: "Invoice", value: v.invoice
                ? (openInvoice
                  ? <Link href={`/invoices/${v.invoice.id}`} className="text-indigo-700 hover:underline">{v.invoice.number} ({v.invoice.status.toLowerCase()})</Link>
                  : `${v.invoice.number} (${v.invoice.status.toLowerCase()})`)
                : "Not billed" },
            ]} />
            <p className="mt-4 flex items-start gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 ring-1 ring-slate-200">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" /> {CONTRACT_TYPE_HINT[v.contractType as ContractTypeKey]}
            </p>
            {v.siteAddress && <p className="mt-3 text-sm text-slate-700"><span className="text-xs font-medium uppercase tracking-wide text-slate-400">Site </span>{v.siteAddress}</p>}
            {v.serial && (
              <p className="mt-2 text-sm text-slate-700">
                <span className="text-xs font-medium uppercase tracking-wide text-slate-400">Serial on record </span>
                {v.serial.serialNo} · {v.serial.status.replace(/_/g, " ").toLowerCase()}{v.serial.warrantyUntil ? ` · warranty until ${fmtDate(v.serial.warrantyUntil)}` : ""}
                {" · "}<Link href={`/lots/trace?serialId=${v.serial.id}`} className="text-indigo-700 hover:underline">trace</Link>
              </p>
            )}
            {v.notes && <p className="mt-3 whitespace-pre-line text-sm text-slate-600">{v.notes}</p>}
          </Card>

          <Card title={`Service calls under this contract (${v.calls.length})`}>
            {v.calls.length === 0 ? (
              <p className="text-sm text-slate-500">
                No calls yet.{v.actions.newCall && <> <Link href={`/service-calls/new?contractId=${v.id}`} className="font-medium text-indigo-700 hover:underline">Log a service call</Link> for this equipment.</>}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-[11px] uppercase tracking-wide text-slate-500"><th className="py-2 pr-3">Call</th><th className="py-2 pr-3">Logged</th><th className="py-2 pr-3">Type</th><th className="py-2 pr-3">Problem</th><th className="py-2 pr-3 text-right">Visits</th><th className="py-2">Status</th></tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {v.calls.map((x) => (
                      <tr key={x.id}>
                        <td className="py-2 pr-3"><Link href={`/service-calls/${x.id}`} className="font-medium text-indigo-700 hover:underline">{x.number}</Link></td>
                        <td className="whitespace-nowrap py-2 pr-3">{fmtDateTime(x.openedAt)}</td>
                        <td className="py-2 pr-3">{callTypeLabel(x.callType)}</td>
                        <td className="py-2 pr-3 text-slate-600">{x.issue}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{x.visits}</td>
                        <td className="py-2"><Badge status={x.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>

        <div className="space-y-4">
          <Card title="Visits">
            <p className="text-3xl font-bold tabular-nums text-slate-900">{v.visitsUsed}<span className="text-base font-medium text-slate-400">{v.visitsIncluded !== null ? ` / ${v.visitsIncluded}` : ""}</span></p>
            <p className="text-xs text-slate-500">{v.visitsIncluded !== null ? "visits used of those included" : "visits logged (no limit set)"}</p>
            {usedPct !== null && (
              <div className="mt-3 h-2 rounded-full bg-slate-100" aria-hidden="true">
                <div className={`h-2 rounded-full ${usedPct >= 100 ? "bg-rose-500" : usedPct >= 75 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${usedPct}%` }} />
              </div>
            )}
            {v.visitsIncluded !== null && v.visitsUsed >= v.visitsIncluded && <p className="mt-2 text-xs font-medium text-rose-700">All included visits are used — further visits may be chargeable as per the contract.</p>}
          </Card>
          <Card title="Renewal">
            <p className="text-sm text-slate-700">Next period: <b className="font-medium">{fmtDate(v.renewal.start)} – {fmtDate(v.renewal.end)}</b></p>
            <p className="mt-1 text-xs text-slate-500">{v.display === "CANCELLED" ? "Cancelled contracts cannot be renewed." : `Renewal alerts start ${CONTRACT_EXPIRY_ALERT_DAYS} days before the end date.`}</p>
          </Card>
        </div>
      </div>
    </div>
  );
}
