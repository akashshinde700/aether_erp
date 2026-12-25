import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateInput, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import {
  DC_PURPOSES, DC_STATUS_LABELS, DC_TYPES, OPEN_RETURNABLE_STATUSES, daysBetween,
  invoiceEligibility, isChallanOverdue, lineOutstanding, purposeLabel, typeLabel,
} from "@/components/dc/meta";
import { DLC_PURPOSE_SUB_TYPE, ewbRequirement, ewbThresholds } from "@/lib/ewayBill";

export const dynamic = "force-dynamic";

const VIEWS = [
  { key: "all", label: "All" },
  { key: "out", label: "Out with parties" },
  { key: "overdue", label: "Overdue" },
  { key: "bill", label: "Ready to bill" },
  { key: "draft", label: "Drafts" },
] as const;
type View = (typeof VIEWS)[number]["key"];

export default async function DeliveryChallansPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("delivery-challans");
  const sp = await searchParams;
  const rawView = Array.isArray(sp.view) ? sp.view[0] : sp.view;
  const view: View = (VIEWS.find((v) => v.key === rawView)?.key ?? "all") as View;
  const canWrite = can(user.role, "delivery-challans", "write");
  const today = todayISO();

  const [challans, company] = await Promise.all([
    prisma.deliveryChallan.findMany({
      orderBy: { id: "desc" },
      take: 1000,
      include: {
        party: { select: { name: true, code: true, stateCode: true } },
        lines: { select: { qty: true, returnedQty: true, rate: true, value: true, gstRate: true } },
      },
    }),
    prisma.company.findFirst({ select: { stateCode: true } }),
  ]);
  // Bills the e-way module generated for these challans cover them even when the number was not written
  // back on the challan (a bill recorded against the challan number only), as on the e-way bill dashboard.
  const generated = challans.length
    ? await prisma.ewayBill.findMany({
      where: {
        status: "GENERATED",
        OR: [
          { refType: "DLC", refId: { in: challans.map((d) => d.id) } },
          { supplyType: "OUTWARD", docType: "CHL", docNo: { in: challans.map((d) => d.number) } },
        ],
      },
      orderBy: { id: "desc" },
      select: { refType: true, refId: true, docNo: true, ewbNo: true },
    })
    : [];
  const billById = new Map<number, string>();
  const billByNo = new Map<string, string>();
  for (const b of generated) {
    if (!b.ewbNo) continue;
    if (b.refType === "DLC" && b.refId && !billById.has(b.refId)) billById.set(b.refId, b.ewbNo);
    if (!billByNo.has(b.docNo)) billByNo.set(b.docNo, b.ewbNo);
  }
  // Same rule as the e-way bill module (ewbPanelData / the challan page): the value incl. GST on a supply
  // against the inter- or intra-state limit, and job work sent to another state whatever the value.
  const thresholds = ewbThresholds(process.env);
  const ourState = company?.stateCode ?? null;
  const ewbRequired = (d: (typeof challans)[number]) => {
    const gst = d.purpose === "SUPPLY" ? d.lines.reduce((s, l) => s + (Number(l.value) * Number(l.gstRate)) / 100, 0) : 0;
    const sub = (DLC_PURPOSE_SUB_TYPE[d.purpose] ?? DLC_PURPOSE_SUB_TYPE.OTHER).subSupplyType;
    return ewbRequirement(
      { value: Number(d.totalValue) + gst, fromStateCode: ourState, toStateCode: d.shipToStateCode ?? d.party.stateCode, subSupplyType: sub },
      thresholds,
    ).required;
  };

  const rows = challans.map((d) => {
    const returnable = d.challanType === "RETURNABLE";
    const open = returnable && (OPEN_RETURNABLE_STATUSES as readonly string[]).includes(d.status);
    const outQty = open ? d.lines.reduce((s, l) => s + lineOutstanding(l), 0) : 0;
    const outValue = open ? d.lines.reduce((s, l) => s + lineOutstanding(l) * Number(l.rate), 0) : 0;
    const overdue = isChallanOverdue(d, today);
    const dueIso = d.expectedReturnDate ? fmtDateInput(d.expectedReturnDate) : "";
    const lateBy = overdue && dueIso ? daysBetween(dueIso, today) : 0;
    const dueIn = open && dueIso && !overdue ? daysBetween(today, dueIso) : null;
    const billable = invoiceEligibility(d).ok;
    const billNo = d.ewayBillNo || billById.get(d.id) || billByNo.get(d.number) || null;
    const needsEway = !billNo && d.status !== "CANCELLED" && ewbRequired(d);
    return {
      id: d.id,
      number: d.number,
      date: d.date,
      party: d.party.name,
      partyCode: d.party.code,
      kind: `${purposeLabel(d.purpose)} · ${typeLabel(d.challanType)}`,
      challanType: d.challanType,
      purpose: d.purpose,
      returnBy: d.expectedReturnDate,
      due: overdue
        ? <span className="font-semibold text-rose-700">{lateBy} day{lateBy === 1 ? "" : "s"} overdue</span>
        : dueIn !== null
          ? <span className={dueIn <= 3 ? "text-amber-700" : "text-slate-500"}>{dueIn === 0 ? "due today" : `due in ${dueIn} day${dueIn === 1 ? "" : "s"}`}</span>
          : "-",
      outQty: Math.round(outQty * 1000) / 1000,
      totalValue: Number(d.totalValue),
      eway: billNo ?? (needsEway ? "Needed" : "-"),
      status: d.status,
      search: [d.number, d.party.name, d.party.code, d.vehicleNo, billNo, d.referenceNo, d.lrNo].filter(Boolean).join(" "),
      // view flags (not columns)
      _open: open,
      _overdue: overdue,
      _billable: billable,
      _outValue: outValue,
    };
  });

  const counts: Record<View, number> = {
    all: rows.length,
    out: rows.filter((r) => r._open).length,
    overdue: rows.filter((r) => r._overdue).length,
    bill: rows.filter((r) => r._billable).length,
    draft: rows.filter((r) => r.status === "DRAFT").length,
  };
  const shown = rows.filter((r) =>
    view === "out" ? r._open
      : view === "overdue" ? r._overdue
        : view === "bill" ? r._billable
          : view === "draft" ? r.status === "DRAFT"
            : true);
  const valueOut = rows.reduce((s, r) => s + r._outValue, 0);
  const qtyOut = rows.reduce((s, r) => s + r.outQty, 0);
  const tableRows = shown.map(({ _open, _overdue, _billable, _outValue, ...r }) => {
    void _open; void _overdue; void _billable; void _outValue;
    return r;
  });
  const partyNames = [...new Set(rows.map((r) => r.party))].sort((a, b) => a.localeCompare(b));

  const kpis = [
    { label: "Out with parties", value: String(counts.out), sub: `${fmtQty(qtyOut)} units · ${fmtMoney(valueOut)}`, view: "out" as View, tone: "text-indigo-700" },
    { label: "Overdue returns", value: String(counts.overdue), sub: counts.overdue ? "past the promised return date" : "nothing late", view: "overdue" as View, tone: counts.overdue ? "text-rose-700" : "text-emerald-700" },
    { label: "Ready to bill", value: String(counts.bill), sub: "supply, sample, approval", view: "bill" as View, tone: "text-violet-700" },
    { label: "Drafts", value: String(counts.draft), sub: "not issued yet", view: "draft" as View, tone: "text-slate-700" },
  ];

  return (
    <div>
      <PageHeader
        title="Delivery Challans"
        subtitle="Goods sent out without a sale invoice — job work, repair, approval, samples, exhibitions, branch transfers (GST Rule 55)"
        actions={canWrite ? <LinkButton href="/delivery-challans/new" label="New Delivery Challan" /> : undefined}
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((k) => (
          <Link key={k.label} href={`/delivery-challans?view=${k.view}`}
            className={`rounded-xl bg-white p-4 shadow-sm ring-1 transition hover:ring-indigo-300 ${view === k.view ? "ring-indigo-400" : "ring-slate-200"}`}>
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
            <div className={`mt-1 text-2xl font-bold tabular-nums ${k.tone}`}>{k.value}</div>
            <div className="mt-0.5 text-xs text-slate-500">{k.sub}</div>
          </Link>
        ))}
      </div>

      <nav className="mb-3 flex flex-wrap gap-1 border-b border-slate-200" aria-label="Challan views">
        {VIEWS.map((v) => (
          <Link key={v.key} href={v.key === "all" ? "/delivery-challans" : `/delivery-challans?view=${v.key}`}
            aria-current={view === v.key ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${view === v.key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {v.label} <span className="ml-1 rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{counts[v.key]}</span>
          </Link>
        ))}
      </nav>

      {rows.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">No delivery challans yet</p>
          <p className="mt-1 text-sm text-slate-500">Create one when goods leave for job work, repair, approval or as samples — stock is tracked until they come back.</p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/delivery-challans/new" label="New Delivery Challan" /></div>}
        </div>
      ) : (
        <DataTable
          rows={tableRows}
          rowHrefPattern="/delivery-challans/"
          searchKeys={["search"]}
          dateRangeKey="date"
          exportName="delivery-challans"
          pageSize={15}
          emptyText={view === "overdue" ? "No overdue challans — every returnable challan is within its return date." : "No challans in this view."}
          filters={[
            { key: "status", label: "Status", options: Object.entries(DC_STATUS_LABELS).map(([value, label]) => ({ value, label })) },
            { key: "challanType", label: "Type", options: DC_TYPES.map((t) => ({ value: t.value, label: t.label })) },
            { key: "purpose", label: "Purpose", options: DC_PURPOSES.map((p) => ({ value: p.value, label: p.label })) },
            { key: "party", label: "Party", options: partyNames.map((p) => ({ value: p, label: p })) },
          ]}
          columns={[
            { key: "number", label: "Challan no.", type: "docnum" },
            { key: "date", label: "Date", type: "date" },
            { key: "party", label: "Party", type: "strong" },
            { key: "kind", label: "Purpose / type" },
            { key: "returnBy", label: "Return by", type: "date" },
            { key: "due", label: "Due" },
            { key: "outQty", label: "Still out", type: "qty" },
            { key: "totalValue", label: "Value", type: "money" },
            { key: "eway", label: "E-way bill" },
            { key: "status", label: "Status", type: "status" },
          ]}
        />
      )}
      <p className="mt-3 text-xs text-slate-400">
        Returnable challans past their return date are flagged overdue. An e-way bill is needed when the consignment value incl. GST exceeds {fmtMoney(thresholds.interState)}
        {thresholds.intraState !== thresholds.interState ? ` (${fmtMoney(thresholds.intraState)} within the state)` : ""}, and for job work sent to another state whatever the value. Today: {fmtDate(today)}.
      </p>
    </div>
  );
}
