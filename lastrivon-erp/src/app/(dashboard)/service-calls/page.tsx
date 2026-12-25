import Link from "next/link";
import { AlarmClock, CircleCheck, Headset, Receipt, Timer, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { fmtMoney } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";
import { LinkButton, PageHeader } from "@/components/ui";
import { SlaChip } from "@/components/service/SlaChip";
import { ACTIVE_STATUSES, CALL_STATUS_KEYS, CALL_STATUS_LABEL, CALL_TYPE_KEYS, CALL_TYPE_LABEL, PRIORITY_KEYS, PRIORITY_LABEL, fmtHours } from "@/components/service/meta";
import { canBillService, serviceCallKpis, serviceCallRows, type CallListFilters } from "@/server/api/serviceCalls";
import { one } from "./_data";

export const dynamic = "force-dynamic";

const VIEWS = ["all", "mine", "open", "overdue", "unassigned", "tobill"] as const;
type View = (typeof VIEWS)[number];

export default async function ServiceCallsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("service-calls");
  const sp = await searchParams;
  const canWrite = can(user.role, "service-calls", "write");
  const canBill = canBillService(user.role);
  const now = new Date();
  const q = one(sp.q) ?? "";
  const rawView = one(sp.view) ?? "";
  const view: View = (VIEWS as readonly string[]).includes(rawView) ? (rawView as View) : !canWrite && !q ? "mine" : "all";
  const partyId = posInt(one(sp.partyId) ?? "");

  const filters: CallListFilters = { partyId, limit: 1000 };
  if (view === "mine") filters.assignedToId = user.id;
  if (view === "open") filters.status = "ACTIVE";
  if (view === "overdue") filters.status = "OVERDUE";
  if (view === "unassigned") { filters.status = "ACTIVE"; filters.assignedToId = "none"; }
  if (view === "tobill") filters.status = "TO_BILL";

  const [kpis, rows, mineOpen, party, anyCall] = await Promise.all([
    serviceCallKpis(now),
    serviceCallRows(filters, now),
    prisma.serviceCall.count({ where: { assignedToId: user.id, status: { in: [...ACTIVE_STATUSES] } } }),
    partyId ? prisma.party.findUnique({ where: { id: partyId }, select: { name: true } }) : Promise.resolve(null),
    prisma.serviceCall.findFirst({ select: { id: true } }),
  ]);
  const breaches = view === "overdue" ? [] : (await serviceCallRows({ status: "OVERDUE", limit: 6 }, now));

  const tableRows = rows.map((r) => ({
    ...r,
    equipment: [r.product !== "-" ? r.product : null, r.serialNo ? `S/N ${r.serialNo}` : null].filter(Boolean).join(" · ") || "-",
    sla: <SlaChip state={r.slaState} label={r.slaLabel} />,
    billing: r.invoiceNumber ? r.invoiceNumber : r.toBill ? `To bill ${fmtMoney(r.billable)}` : r.cover,
  }));
  const engineers = [...new Map(rows.map((r) => [r.engineerId, r.engineer])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const parties = [...new Map(rows.map((r) => [r.partyId, r.party])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const qs = (v: View) => `/service-calls?view=${v}${partyId ? `&partyId=${partyId}` : ""}`;
  const tabs: { key: View; label: string; count?: number; show: boolean }[] = [
    { key: "all", label: "All calls", show: true },
    { key: "mine", label: "My calls", count: mineOpen, show: true },
    { key: "open", label: "Open", count: kpis.open, show: true },
    { key: "overdue", label: "SLA overdue", count: kpis.overdue, show: true },
    { key: "unassigned", label: "Unassigned", count: kpis.unassigned, show: canWrite },
    { key: "tobill", label: "To bill", count: kpis.toBillCount, show: canBill },
  ];

  return (
    <div>
      <PageHeader
        title="Service Calls"
        subtitle={party ? `Service calls for ${party.name}` : "Breakdowns, installations, AMC visits and warranty claims — SLA tracked from the moment a call is logged."}
        actions={<>
          <LinkButton href="/service-calls/contracts" label="AMC / warranty contracts" variant="secondary" />
          {canWrite && <LinkButton href={partyId ? `/service-calls/new?partyId=${partyId}` : "/service-calls/new"} label="New service call" />}
        </>}
      />

      <KpiGrid cols={5} className="mb-4">
        <KpiCard label="Open calls" value={kpis.open} sub={`${kpis.unassigned} unassigned · ${kpis.urgent} urgent`} icon={<Headset className="h-5 w-5" />} tone="blue" href={qs("open")} />
        <KpiCard label="SLA overdue" value={kpis.overdue} sub={kpis.overdue ? "past the resolution target" : "all open calls within SLA"} icon={<AlarmClock className="h-5 w-5" />} tone={kpis.overdue ? "red" : "green"} href={qs("overdue")} />
        <KpiCard label="Resolved this month" value={kpis.resolvedThisMonth} sub={kpis.slaMetPct === null ? "none resolved yet" : `${kpis.slaMetPct}% within SLA`} icon={<CircleCheck className="h-5 w-5" />} tone="green" />
        <KpiCard label="Avg resolution time" value={fmtHours(kpis.avgResolutionHours)} sub="logged → resolved, this month" icon={<Timer className="h-5 w-5" />} tone="violet" />
        {canBill
          ? <KpiCard label="To bill" value={fmtMoney(kpis.toBillAmount)} sub={`${kpis.toBillCount} resolved call${kpis.toBillCount === 1 ? "" : "s"} not invoiced`} icon={<Receipt className="h-5 w-5" />} tone={kpis.toBillCount ? "amber" : "slate"} href={qs("tobill")} />
          : <KpiCard label="My open calls" value={mineOpen} sub="assigned to you" icon={<Headset className="h-5 w-5" />} tone="teal" href={qs("mine")} />}
      </KpiGrid>

      {breaches.length > 0 && (
        <div className="mb-4 rounded-xl bg-rose-50 p-4 ring-1 ring-rose-200" role="status">
          <p className="flex items-center gap-2 text-sm font-semibold text-rose-800"><TriangleAlert className="h-4 w-4" aria-hidden="true" /> {kpis.overdue} call{kpis.overdue === 1 ? " has" : "s have"} breached the SLA</p>
          <ul className="mt-2 grid gap-1 text-sm sm:grid-cols-2">
            {breaches.slice(0, 6).map((b) => (
              <li key={b.id} className="flex flex-wrap items-center gap-2">
                <Link href={`/service-calls/${b.id}`} className="font-medium text-indigo-700 hover:underline">{b.number}</Link>
                <span className="text-slate-700">{b.party}</span>
                <SlaChip state={b.slaState} label={b.slaLabel} />
                <span className="text-xs text-slate-500">{b.engineer}</span>
              </li>
            ))}
          </ul>
          {kpis.overdue > 6 && <Link href={qs("overdue")} className="mt-2 inline-block text-xs font-medium text-rose-800 hover:underline">See all {kpis.overdue}</Link>}
        </div>
      )}

      <nav className="mb-3 flex flex-wrap gap-1.5" aria-label="Views">
        {tabs.filter((t) => t.show).map((t) => (
          <Link key={t.key} href={qs(t.key)} aria-current={view === t.key ? "page" : undefined}
            className={`rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset ${view === t.key ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"}`}>
            {t.label}{t.count !== undefined && <span className={`ml-1.5 tabular-nums ${view === t.key ? "text-indigo-100" : "text-slate-400"}`}>{t.count}</span>}
          </Link>
        ))}
        {partyId && <Link href="/service-calls" className="rounded-full px-3 py-1 text-xs font-medium text-indigo-700 hover:underline">Show all customers</Link>}
      </nav>

      {!anyCall ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <Headset className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No service calls yet</p>
          <p className="mx-auto mt-1 max-w-xl text-sm text-slate-500">
            Log a call when a customer reports a breakdown or asks for an installation or AMC visit. Cover is checked against the serial&apos;s warranty and the customer&apos;s AMC contracts automatically.
          </p>
          <div className="mt-4 flex justify-center gap-2">
            {canWrite && <LinkButton href="/service-calls/new" label="Log a service call" />}
            <LinkButton href="/service-calls/contracts" label="Set up AMC contracts" variant="secondary" />
          </div>
        </div>
      ) : (
        <DataTable
          rows={tableRows}
          rowHrefPattern="/service-calls/"
          searchKeys={["number", "party", "equipment", "contact", "issue", "engineer", "billing"]}
          searchPlaceholder="Search call no., customer, serial, contact or problem"
          dateRangeKey="openedAt"
          exportName="service-calls"
          pageSize={20}
          emptyText={view === "mine" ? "No calls are assigned to you." : "No calls match these filters."}
          emptyAction={canWrite ? { href: "/service-calls/new", label: "New service call" } : undefined}
          filters={[
            { key: "status", label: "Status", options: CALL_STATUS_KEYS.map((k) => ({ value: k, label: CALL_STATUS_LABEL[k] })) },
            { key: "callType", label: "Type", options: CALL_TYPE_KEYS.map((k) => ({ value: k, label: CALL_TYPE_LABEL[k] })) },
            { key: "priority", label: "Priority", options: PRIORITY_KEYS.map((k) => ({ value: k, label: PRIORITY_LABEL[k] })) },
            { key: "engineerId", label: "Engineer", options: engineers.map(([value, label]) => ({ value, label })) },
            { key: "partyId", label: "Customer", options: parties.map(([value, label]) => ({ value, label })) },
          ]}
          columns={[
            { key: "number", label: "Call no.", type: "docnum" },
            { key: "openedAt", label: "Logged", type: "date" },
            { key: "party", label: "Customer", type: "strong" },
            { key: "equipment", label: "Equipment" },
            { key: "callTypeLabel", label: "Type" },
            { key: "priority", label: "Priority", type: "status" },
            { key: "status", label: "Status", type: "status" },
            { key: "engineer", label: "Engineer" },
            { key: "sla", label: "SLA", exportKey: "slaLabel" },
            { key: "billing", label: "Cover / billing" },
          ]}
        />
      )}
    </div>
  );
}
