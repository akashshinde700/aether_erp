import Link from "next/link";
import { AlarmClock, CircleCheck, FileText, Hourglass, TriangleAlert, Truck } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtMoney } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { Badge, Card, LinkButton, PageHeader } from "@/components/ui";
import { EwbBulkExport, type BulkDraft } from "@/components/eway/EwbBulkExport";
import {
  EWB_DISPLAY, EWB_REF_TYPES, EWB_SUB_SUPPLY_TYPES, EXTENSION_WINDOW_HOURS, PORTAL_SCHEMA_NOTE, asEwbDoc, durationText, validateEwb,
  type EwbDisplayStatus,
} from "@/lib/ewayBill";
import { ewbAttention, ewbListRows, sourceDrift, thresholdsFromEnv } from "@/server/api/ewayBills";

export const dynamic = "force-dynamic";

const TABS: { key: EwbDisplayStatus | "all"; label: string }[] = [
  { key: "all", label: "All" },
  { key: "DRAFT", label: "Drafts" },
  { key: "ACTIVE", label: "Active" },
  { key: "PART_B_PENDING", label: "Part-B pending" },
  { key: "EXPIRED", label: "Expired" },
  { key: "CANCELLED", label: "Cancelled" },
];

export default async function EwayBillsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("eway-bills");
  const sp = await searchParams;
  const rawTab = Array.isArray(sp.display) ? sp.display[0] : sp.display;
  const tab = TABS.find((t) => t.key === rawTab)?.key ?? "all";
  const canWrite = can(user.role, "eway-bills", "write");
  const now = new Date();
  const thresholds = thresholdsFromEnv();
  const [rows, att, drafts, company] = await Promise.all([
    ewbListRows(now),
    ewbAttention(now, prisma, thresholds),
    canWrite
      ? prisma.ewayBill.findMany({ where: { status: "DRAFT" }, include: { items: { orderBy: { sequence: "asc" } } }, orderBy: { id: "desc" }, take: 50 })
      : Promise.resolve([]),
    prisma.company.findFirst({ select: { gstin: true } }),
  ]);

  const counts = Object.fromEntries(TABS.map((t) => [t.key, t.key === "all" ? rows.length : rows.filter((r) => r.display === t.key).length])) as Record<string, number>;
  const tableRows = rows.map((r) => ({
    ...r,
    statusCell: <Badge status={EWB_DISPLAY[r.display].tone} label={EWB_DISPLAY[r.display].label} />,
    search: [r.number, r.ewbNo, r.docNo, r.refNo, r.toName, r.vehicleNo, r.toPlace].filter(Boolean).join(" "),
  }));
  // portal checks plus drift from the source document (a stale draft is refused by the export too)
  const bulk: BulkDraft[] = await Promise.all(drafts.map(async (d) => {
    const c = validateEwb(asEwbDoc(d), { now, thresholds, ownGstin: company?.gstin });
    const errors = [...(await sourceDrift(d)), ...c.errors.map((e) => e.message)];
    return {
      id: d.id, number: d.number, docLabel: `${d.docType} ${d.docNo}`, toName: d.toName, value: Number(d.totalValue),
      errors: errors.length, firstError: errors[0] ?? "",
    };
  }));
  const activeValue = rows.filter((r) => r.display === "ACTIVE").reduce((s, r) => s + r.value, 0);

  const tiles = [
    { label: "Active", value: att.counts.active, sub: `${fmtMoney(activeValue)} on the road`, href: "/eway-bills?display=ACTIVE", tone: "text-emerald-700", icon: <CircleCheck className="h-4 w-4" /> },
    { label: "Expiring in 24 h", value: att.expiring.length, sub: att.expiring.length ? "extend before the window closes" : "nothing about to lapse", href: "#expiring", tone: att.expiring.length ? "text-amber-700" : "text-slate-700", icon: <AlarmClock className="h-4 w-4" /> },
    { label: "Expired in transit", value: att.expiredInTransit.length, sub: att.expiredInTransit.length ? "goods may be moving without a valid bill" : "none", href: "#expired", tone: att.expiredInTransit.length ? "text-rose-700" : "text-slate-700", icon: <Hourglass className="h-4 w-4" /> },
    { label: "Missing e-way bills", value: att.counts.missing, sub: "documents of the last 30 days", href: "#missing", tone: att.counts.missing ? "text-rose-700" : "text-emerald-700", icon: <TriangleAlert className="h-4 w-4" /> },
    { label: "Drafts", value: att.counts.draft, sub: att.counts.partBPending ? `${att.counts.partBPending} generated without Part-B` : "not generated yet", href: "/eway-bills?display=DRAFT", tone: "text-slate-700", icon: <FileText className="h-4 w-4" /> },
  ];

  return (
    <div>
      <PageHeader
        title="E-way Bills"
        subtitle="Part A / Part B for invoices, dispatches and delivery challans (CGST Rule 138): prepare, upload to the portal, track validity"
        actions={canWrite ? <LinkButton href="/eway-bills/new" label="New e-way bill" /> : undefined}
      />

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {tiles.map((t) => (
          <Link key={t.label} href={t.href} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 transition hover:ring-indigo-300">
            <div className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wide text-slate-400">
              {t.label} <span className="text-slate-300" aria-hidden="true">{t.icon}</span>
            </div>
            <div className={`mt-1 text-2xl font-bold tabular-nums ${t.tone}`}>{t.value}</div>
            <div className="mt-0.5 text-xs text-slate-500">{t.sub}</div>
          </Link>
        ))}
      </div>

      <div className="mb-5 grid grid-cols-1 gap-4 lg:grid-cols-3">
        <section id="expiring" aria-label="Expiring within 24 hours">
          <Card title="Expiring within 24 hours" className="h-full">
            {att.expiring.length ? (
              <ul className="divide-y divide-slate-100">
                {att.expiring.map((r) => (
                  <li key={r.id} className="py-2">
                    <div className="flex items-baseline justify-between gap-2">
                      <Link href={`/eway-bills/${r.id}`} className="text-sm font-semibold text-indigo-700 hover:underline">{r.ewbNo || r.number}</Link>
                      <span className="text-xs font-medium text-amber-700">{durationText(new Date(r.validUntil).getTime() - now.getTime())} left</span>
                    </div>
                    <p className="truncate text-xs text-slate-500">{r.docLabel} · {r.toName}</p>
                    <p className="truncate text-xs text-slate-400">{r.note}</p>
                  </li>
                ))}
              </ul>
            ) : <p className="py-4 text-sm text-slate-400">No e-way bill expires in the next 24 hours.</p>}
          </Card>
        </section>
        <section id="expired" aria-label="Expired while in transit">
          <Card title="Expired while in transit" className="h-full">
            {att.expiredInTransit.length ? (
              <ul className="divide-y divide-slate-100">
                {att.expiredInTransit.map((r) => {
                  const since = now.getTime() - new Date(r.validUntil).getTime();
                  const extendable = since <= EXTENSION_WINDOW_HOURS * 3_600_000;
                  return (
                    <li key={r.id} className="py-2">
                      <div className="flex items-baseline justify-between gap-2">
                        <Link href={`/eway-bills/${r.id}`} className="text-sm font-semibold text-indigo-700 hover:underline">{r.ewbNo || r.number}</Link>
                        <span className={`text-xs font-medium ${extendable ? "text-amber-700" : "text-rose-700"}`}>
                          {extendable ? `extend within ${durationText(EXTENSION_WINDOW_HOURS * 3_600_000 - since)}` : `${durationText(since)} ago`}
                        </span>
                      </div>
                      <p className="truncate text-xs text-slate-500">{r.docLabel} · {r.toName}</p>
                      <p className="truncate text-xs text-slate-400">{r.note}</p>
                    </li>
                  );
                })}
              </ul>
            ) : <p className="py-4 text-sm text-slate-400">No goods are on the road on an expired e-way bill.</p>}
          </Card>
        </section>
        <section id="missing" aria-label="Documents without an e-way bill">
          <Card title="Above the limit, no e-way bill" className="h-full">
            {att.missing.length ? (
              <ul className="max-h-80 divide-y divide-slate-100 overflow-y-auto">
                {att.missing.map((m) => (
                  <li key={m.key} className="flex items-start justify-between gap-2 py-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-800">
                        {m.no} <span className="text-xs font-normal text-slate-400">{fmtDate(m.date)}</span>
                      </p>
                      <p className="truncate text-xs text-slate-500">{m.partyName} · {fmtMoney(m.value)}</p>
                      <p className="truncate text-xs text-slate-400" title={m.reason}>{m.draftNumber ? `Draft ${m.draftNumber} not generated yet` : m.reason}</p>
                    </div>
                    {canWrite && (
                      <Link href={m.href} className="shrink-0 rounded-md bg-indigo-50 px-2 py-1 text-xs font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100">
                        {m.draftId ? "Open draft" : "Prepare"}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            ) : <p className="py-4 text-sm text-slate-400">Every invoice, dispatch and challan of the last 30 days above the limit has an e-way bill.</p>}
            {att.counts.missing > att.missing.length && (
              <p className="mt-2 text-xs text-slate-500">Showing the newest {att.missing.length} of {att.counts.missing} documents.</p>
            )}
          </Card>
        </section>
      </div>

      {canWrite && bulk.length > 0 && (
        <Card title={`Drafts for bulk generation (${bulk.length})`} className="mb-5">
          <EwbBulkExport drafts={bulk} note={PORTAL_SCHEMA_NOTE} />
        </Card>
      )}

      <nav className="mb-3 flex flex-wrap gap-1 border-b border-slate-200" aria-label="E-way bill views">
        {TABS.map((t) => (
          <Link key={t.key} href={t.key === "all" ? "/eway-bills" : `/eway-bills?display=${t.key}`}
            aria-current={tab === t.key ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {t.label} <span className="ml-1 rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{counts[t.key]}</span>
          </Link>
        ))}
      </nav>

      {rows.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <Truck className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No e-way bills yet</p>
          <p className="mt-1 text-sm text-slate-500">Prepare one from an issued invoice, a dispatch or a delivery challan; the values come from the document.</p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/eway-bills/new" label="Prepare an e-way bill" /></div>}
        </div>
      ) : (
        <DataTable
          rows={tableRows}
          rowHrefPattern="/eway-bills/"
          searchKeys={["search"]}
          searchPlaceholder="Search number, EWB no., document, party, vehicle"
          dateRangeKey="docDate"
          exportName="eway-bills"
          pageSize={15}
          emptyText="No e-way bills in this view."
          filters={[
            { key: "display", label: "Status", options: TABS.filter((t) => t.key !== "all").map((t) => ({ value: t.key, label: t.label })) },
            { key: "refType", label: "Source", options: EWB_REF_TYPES.map((r) => ({ value: r.value, label: r.label })) },
            { key: "reason", label: "Reason", options: EWB_SUB_SUPPLY_TYPES.map((s) => ({ value: s.label, label: s.label })) },
          ]}
          columns={[
            { key: "number", label: "Number", type: "docnum" },
            { key: "statusCell", label: "Status", exportKey: "statusLabel" },
            { key: "ewbNo", label: "EWB no." },
            { key: "docLabel", label: "Document" },
            { key: "docDate", label: "Doc date", type: "date" },
            { key: "toName", label: "To", type: "strong" },
            { key: "toPlace", label: "Place" },
            { key: "value", label: "Value", type: "money" },
            { key: "validUntilText", label: "Valid until" },
            { key: "vehicleNo", label: "Vehicle" },
            { key: "reason", label: "Reason" },
          ]}
        />
      )}

      <p className="mt-3 text-xs text-slate-400">
        Needed when the consignment value including GST exceeds {fmtMoney(thresholds.interState)}
        {thresholds.intraState !== thresholds.interState ? ` (${fmtMoney(thresholds.intraState)} within the state)` : ""}; goods sent to a job worker in another state always need one.
        Validity: one day per 200 km (20 km for over dimensional cargo), each day ending at midnight; cancel within 24 hours; extend from 8 hours before to 8 hours after expiry.
        Limits come from EWAY_BILL_THRESHOLD and EWAY_BILL_INTRA_STATE_THRESHOLD. {PORTAL_SCHEMA_NOTE} Updated {fmtDateTime(now)}.
      </p>
    </div>
  );
}
