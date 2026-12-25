import Link from "next/link";
import { BadgeIndianRupee, CalendarClock, CalendarX2, ShieldCheck, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";
import { Badge, LinkButton, PageHeader } from "@/components/ui";
import { ContractActions } from "@/components/service/ContractActions";
import {
  CONTRACT_EXPIRY_ALERT_DAYS, CONTRACT_STATUS_LABEL, CONTRACT_STATUS_TONE, CONTRACT_TYPE_KEYS, CONTRACT_TYPE_LABEL, renewalDates,
} from "@/components/service/meta";
import { contractKpis, contractRows, serviceItems } from "@/server/api/serviceCalls";
import { one } from "../_data";

export const dynamic = "force-dynamic";

export default async function ServiceContractsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("service-calls");
  const sp = await searchParams;
  const canWrite = can(user.role, "service-calls", "write");
  const today = todayISO();
  const partyId = posInt(one(sp.partyId) ?? "");
  const [all, party] = await Promise.all([
    contractRows({ partyId }, today),
    partyId ? prisma.party.findUnique({ where: { id: partyId }, select: { name: true } }) : Promise.resolve(null),
  ]);
  const kpis = contractKpis(all);
  const svcItems = canWrite ? await serviceItems() : [];
  const alerts = all
    .filter((r) => !r.renewedBy && r.status !== "CANCELLED" && (r.display === "EXPIRING" || (r.display === "EXPIRED" && r.daysLeft >= -CONTRACT_EXPIRY_ALERT_DAYS)))
    .sort((a, b) => a.daysLeft - b.daysLeft);
  const rows = all.map((r) => ({
    ...r,
    statusChip: <Badge status={CONTRACT_STATUS_TONE[r.display]} label={CONTRACT_STATUS_LABEL[r.display]} />,
    displayLabel: CONTRACT_STATUS_LABEL[r.display],
    period: `${fmtDate(r.start)} – ${fmtDate(r.end)}`,
    left: r.display === "EXPIRED" || r.display === "CANCELLED" ? "-" : r.display === "UPCOMING" ? "not started" : `${r.daysLeft} day${r.daysLeft === 1 ? "" : "s"}`,
    billing: r.invoiceNumber || (r.value ? "Not billed" : "-"),
    renewal: r.renewedBy ?? "",
  }));
  const parties = [...new Map(all.map((r) => [r.partyId, r.party])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const newHref = partyId ? `/service-calls/contracts/new?partyId=${partyId}` : "/service-calls/contracts/new";

  return (
    <div>
      <PageHeader
        title="AMC / Warranty Contracts"
        subtitle={party ? `Contracts of ${party.name}` : "Annual maintenance, comprehensive AMC and warranty cover. Calls logged for covered equipment are free by default."}
        actions={<>
          <LinkButton href="/service-calls" label="Service calls" variant="secondary" />
          {canWrite && <LinkButton href={newHref} label="New contract" />}
        </>}
      />

      <KpiGrid cols={4} className="mb-4">
        <KpiCard label="Active contracts" value={kpis.active} sub={`${fmtMoney(kpis.activeValue)} contract value`} icon={<ShieldCheck className="h-5 w-5" />} tone="green" />
        <KpiCard label={`Expiring in ${CONTRACT_EXPIRY_ALERT_DAYS} days`} value={kpis.expiring} sub={kpis.expiring ? "renew before cover lapses" : "nothing due for renewal"} icon={<CalendarClock className="h-5 w-5" />} tone={kpis.expiring ? "amber" : "slate"} />
        <KpiCard label="Lapsed, not renewed" value={kpis.lapsed} sub={`ended in the last ${CONTRACT_EXPIRY_ALERT_DAYS} days`} icon={<CalendarX2 className="h-5 w-5" />} tone={kpis.lapsed ? "red" : "slate"} />
        <KpiCard label="Not billed" value={kpis.unbilled} sub="contracts with a value and no invoice" icon={<BadgeIndianRupee className="h-5 w-5" />} tone={kpis.unbilled ? "violet" : "slate"} />
      </KpiGrid>

      {alerts.length > 0 && (
        <div className="mb-4 rounded-xl bg-amber-50 p-4 ring-1 ring-amber-200" role="status">
          <p className="flex items-center gap-2 text-sm font-semibold text-amber-900"><TriangleAlert className="h-4 w-4" aria-hidden="true" /> Renewal alerts</p>
          <ul className="mt-2 divide-y divide-amber-200/70">
            {alerts.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                <Link href={`/service-calls/contracts/${a.id}`} className="font-medium text-indigo-700 hover:underline">{a.number}</Link>
                <span className="text-slate-800">{a.party}</span>
                <span className="text-xs text-slate-500">{a.typeLabel} · {a.scope}</span>
                <span className={`text-xs font-medium ${a.daysLeft < 0 ? "text-rose-700" : "text-amber-800"}`}>
                  {a.daysLeft < 0 ? `ended ${fmtDate(a.end)} (${-a.daysLeft} day${a.daysLeft === -1 ? "" : "s"} ago)` : a.daysLeft === 0 ? "ends today" : `ends ${fmtDate(a.end)} (${a.daysLeft} day${a.daysLeft === 1 ? "" : "s"} left)`}
                </span>
                {a.value ? <span className="text-xs text-slate-500">{fmtMoney(a.value)}</span> : null}
                {canWrite && (
                  <span className="ml-auto">
                    <ContractActions compact today={today} serviceItems={svcItems}
                      contract={{ id: a.id, number: a.number, partyName: a.party, value: a.value, visitsIncluded: a.visitsIncluded, renewal: renewalDates(a.start, a.end) }}
                      actions={{ edit: false, renew: true, cancel: false, delete: false, bill: false, newCall: false }} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {all.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <ShieldCheck className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No service contracts yet</p>
          <p className="mx-auto mt-1 max-w-xl text-sm text-slate-500">Record AMC, comprehensive AMC and warranty cover so service calls for that equipment are marked free and renewals are flagged {CONTRACT_EXPIRY_ALERT_DAYS} days ahead.</p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href={newHref} label="New contract" /></div>}
        </div>
      ) : (
        <DataTable
          rows={rows}
          rowHrefPattern="/service-calls/contracts/"
          searchKeys={["number", "party", "scope", "typeLabel", "billing", "renewal"]}
          searchPlaceholder="Search contract no., customer, product or serial"
          exportName="service-contracts"
          pageSize={20}
          emptyText="No contracts match these filters."
          emptyAction={canWrite ? { href: newHref, label: "New contract" } : undefined}
          filters={[
            { key: "display", label: "Status", options: (Object.keys(CONTRACT_STATUS_LABEL) as (keyof typeof CONTRACT_STATUS_LABEL)[]).map((k) => ({ value: k, label: CONTRACT_STATUS_LABEL[k] })) },
            { key: "contractType", label: "Type", options: CONTRACT_TYPE_KEYS.map((k) => ({ value: k, label: CONTRACT_TYPE_LABEL[k] })) },
            { key: "partyId", label: "Customer", options: parties.map(([value, label]) => ({ value, label })) },
          ]}
          columns={[
            { key: "number", label: "Contract no.", type: "docnum" },
            { key: "party", label: "Customer", type: "strong" },
            { key: "typeLabel", label: "Type" },
            { key: "scope", label: "Covers" },
            { key: "period", label: "Period" },
            { key: "left", label: "Days left" },
            { key: "statusChip", label: "Status", exportKey: "displayLabel" },
            { key: "visits", label: "Visits used" },
            { key: "value", label: "Value", type: "money" },
            { key: "billing", label: "Invoice" },
            { key: "renewal", label: "Renewed as" },
          ]}
        />
      )}
    </div>
  );
}
