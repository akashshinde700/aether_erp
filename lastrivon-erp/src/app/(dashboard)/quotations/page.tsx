import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { getControls } from "@/lib/controls";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { quotationDaysLeft, quotationDisplayStatus, revisionLabel } from "@/server/api/salesFlow";

export const dynamic = "force-dynamic";

const STATUS_FILTER = [
  { value: "DRAFT", label: "Draft" },
  { value: "SENT", label: "Sent" },
  { value: "APPROVED", label: "Approved by customer" },
  { value: "EXPIRED", label: "Expired" },
  { value: "CONVERTED", label: "Converted" },
  { value: "REJECTED", label: "Rejected" },
  { value: "SUPERSEDED", label: "Superseded (revised)" },
];

const r2 = (n: number) => Math.round(n * 100) / 100;

export default async function QuotationsPage() {
  const user = await requirePageAccess("quotations");
  const canWrite = can(user.role, "quotations", "write");
  const today = todayISO();
  const [quotes, controls] = await Promise.all([
    prisma.quotation.findMany({
      orderBy: { id: "desc" },
      take: 2000,
      include: {
        party: { select: { name: true, code: true } },
        salesperson: { select: { name: true } },
        salesOrder: { select: { number: true } },
        supersededBy: { select: { number: true } },
      },
    }),
    getControls(),
  ]);

  const rows = quotes.map((q) => {
    const status = quotationDisplayStatus(q, today);
    const live = status === "DRAFT" || status === "SENT" || status === "APPROVED";
    const rawLeft = live ? quotationDaysLeft(q.validTill, today) : null;
    // An approval recorded within the validity keeps the offer open after validTill.
    const acceptedInTime = rawLeft !== null && rawLeft < 0;
    const left = rawLeft !== null && rawLeft >= 0 ? rawLeft : null;
    return {
      id: q.id,
      number: q.number,
      revision: revisionLabel(q.revisionNo) || "-",
      date: q.date,
      party: q.party.name,
      salesperson: q.salesperson?.name ?? "-",
      validTill: q.validTill,
      validity: acceptedInTime
        ? <span className="text-emerald-700">accepted within validity</span>
        : left === null
          ? status === "EXPIRED" ? <span className="font-medium text-rose-700">expired</span> : "-"
          : <span className={left === 0 ? "font-medium text-amber-700" : left <= 3 ? "text-amber-700" : "text-slate-500"}>
            {left === 0 ? "last day" : `${left} day${left === 1 ? "" : "s"} left`}
          </span>,
      validityText: acceptedInTime ? "accepted" : left === null ? (status === "EXPIRED" ? "expired" : "") : String(left),
      customerRef: q.customerRef ?? "-",
      total: Number(q.total),
      salesOrder: q.salesOrder?.number ?? (q.supersededBy ? `revised → ${q.supersededBy.number}` : "-"),
      status,
      search: [q.number, q.party.name, q.party.code, q.customerRef, q.salesOrder?.number, q.salesperson?.name].filter(Boolean).join(" "),
      _left: left,
    };
  });

  const sumOf = (pred: (r: (typeof rows)[number]) => boolean) => {
    const list = rows.filter(pred);
    return { count: list.length, value: r2(list.reduce((s, r) => s + r.total, 0)) };
  };
  const awaiting = sumOf((r) => r.status === "SENT");
  const approved = sumOf((r) => r.status === "APPROVED");
  const expiring = sumOf((r) => r._left !== null && r._left <= 7);
  const expired = sumOf((r) => r.status === "EXPIRED");
  const tableRows = rows.map(({ _left, ...r }) => {
    void _left;
    return r;
  });
  const partyNames = [...new Set(rows.map((r) => r.party))].sort((a, b) => a.localeCompare(b));
  const salespeople = [...new Set(rows.map((r) => r.salesperson).filter((s) => s !== "-"))].sort((a, b) => a.localeCompare(b));

  const kpis = [
    { label: "Awaiting the customer", value: String(awaiting.count), sub: `${fmtMoney(awaiting.value)} sent, no answer yet`, href: "/quotations?status=SENT", tone: "text-indigo-700" },
    { label: "Approved — to convert", value: String(approved.count), sub: approved.count ? `${fmtMoney(approved.value)} ready for a sales order` : "no approved offers waiting", href: "/quotations?status=APPROVED", tone: approved.count ? "text-emerald-700" : "text-slate-700" },
    { label: "Expiring within 7 days", value: String(expiring.count), sub: expiring.count ? `${fmtMoney(expiring.value)} — follow up or revise` : "nothing about to lapse", href: "/quotations", tone: expiring.count ? "text-amber-700" : "text-slate-700" },
    { label: "Expired", value: String(expired.count), sub: expired.count ? "validity over — revise to re-offer" : "none past validity", href: "/quotations?status=EXPIRED", tone: expired.count ? "text-rose-700" : "text-slate-700" },
  ];

  return (
    <div>
      <PageHeader title="Quotations"
        subtitle={controls.requireQuotationApproval
          ? "Offers to customers — send, record the customer's approval, then convert into a sales order"
          : "Offers sent to customers — convert winners into sales orders"}
        actions={canWrite ? <LinkButton href="/quotations/new" label="New Quotation" /> : undefined} />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((k) => (
          <Link key={k.label} href={k.href} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 transition hover:ring-indigo-300">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
            <div className={`mt-1 text-2xl font-bold tabular-nums ${k.tone}`}>{k.value}</div>
            <div className="mt-0.5 text-xs text-slate-500">{k.sub}</div>
          </Link>
        ))}
      </div>

      {rows.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">No quotations yet</p>
          <p className="mx-auto mt-1 max-w-xl text-sm text-slate-500">
            Quote a customer with GST worked out from their state. A quotation the customer accepts converts into a sales order in one click;
            a changed offer is revised (Rev 1, Rev 2…) so the history stays intact.
          </p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/quotations/new" label="New Quotation" /></div>}
        </div>
      ) : (
        <DataTable
          rows={tableRows} searchKeys={["search"]} rowHrefPattern="/quotations/"
          searchPlaceholder="Search number, customer, reference, sales order or salesperson"
          dateRangeKey="date"
          exportName="quotations"
          pageSize={15}
          emptyText="No quotations match these filters."
          emptyAction={canWrite ? { href: "/quotations/new", label: "New Quotation" } : undefined}
          filters={[
            { key: "status", label: "Status", options: STATUS_FILTER },
            { key: "party", label: "Customer", options: partyNames.map((p) => ({ value: p, label: p })) },
            ...(salespeople.length ? [{ key: "salesperson", label: "Salesperson", options: salespeople.map((s) => ({ value: s, label: s })) }] : []),
          ]}
          columns={[
            { key: "number", label: "Number", type: "docnum" },
            { key: "revision", label: "Revision" },
            { key: "date", label: "Date", type: "date" },
            { key: "party", label: "Customer" },
            { key: "salesperson", label: "Salesperson" },
            { key: "validTill", label: "Valid till", type: "date" },
            { key: "validity", label: "Validity", exportKey: "validityText" },
            { key: "customerRef", label: "Customer ref." },
            { key: "total", label: "Total", type: "money" },
            { key: "salesOrder", label: "Sales order" },
            { key: "status", label: "Status", type: "status" },
          ]}
        />
      )}
      <p className="mt-3 text-xs text-slate-400">
        A draft, sent or approved quotation past its validity shows as expired and can&apos;t be converted — unless the customer&apos;s approval was recorded within the validity.
        {controls.requireQuotationApproval ? " Company policy: only quotations approved by the customer convert into sales orders." : ""} Today: {fmtDate(today)}.
      </p>
    </div>
  );
}
