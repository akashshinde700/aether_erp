import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { LinkButton, PageHeader } from "@/components/ui";
import { PROFORMA_STATUS_LABELS, daysBetweenISO, displayStatus, isoDay, r2 } from "@/components/proforma/meta";
import { advanceSummary } from "@/server/api/proforma";

export const dynamic = "force-dynamic";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function ProformaInvoicesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("proforma-invoices");
  const sp = await searchParams;
  const partyId = posInt(one(sp.partyId) ?? "");
  const canWrite = can(user.role, "proforma-invoices", "write");
  const today = todayISO();

  const [proformas, party] = await Promise.all([
    prisma.proformaInvoice.findMany({
      where: partyId ? { partyId } : undefined,
      orderBy: { id: "desc" },
      take: 1000,
      include: {
        party: { select: { id: true, name: true, code: true } },
        invoice: { select: { number: true, status: true } },
        quotation: { select: { number: true } },
        salesOrder: { select: { number: true } },
        deal: { select: { number: true } },
        advances: { select: { amount: true, refundedAmount: true, status: true } },
      },
    }),
    partyId ? prisma.party.findUnique({ where: { id: partyId }, select: { name: true } }) : Promise.resolve(null),
  ]);

  const rows = proformas.map((p) => {
    const status = displayStatus(p, today);
    const until = isoDay(p.validUntil);
    const open = p.status === "DRAFT" || p.status === "SENT";
    const left = until && open ? daysBetweenISO(today, until) : null;
    const requested = p.advanceRequestedAmount === null ? null : Number(p.advanceRequestedAmount);
    const received = advanceSummary(p.advances).net;
    // Still to collect on live offers only: an expired one has to be revalidated first.
    const pending = requested !== null && (status === "SENT" || status === "ACCEPTED") ? r2(Math.max(0, requested - received)) : 0;
    return {
      id: p.id,
      number: p.number,
      date: p.date,
      party: p.party.name,
      source: p.salesOrder?.number ?? p.quotation?.number ?? p.deal?.number ?? "Direct",
      customerRef: p.customerRef ?? "-",
      validUntil: p.validUntil,
      validity: left === null
        ? "-"
        : <span className={left < 0 ? "font-medium text-rose-700" : left <= 3 ? "text-amber-700" : "text-slate-500"}>
          {left < 0 ? `expired ${-left} day${left === -1 ? "" : "s"} ago` : left === 0 ? "last day" : `${left} day${left === 1 ? "" : "s"} left`}
        </span>,
      validityText: left === null ? "" : String(left),
      total: Number(p.total),
      advance: requested === null ? "-" : `${fmtMoney(received)} of ${fmtMoney(requested)}`,
      invoice: p.invoice?.number ?? "-",
      status,
      search: [p.number, p.party.name, p.party.code, p.customerRef, p.quotation?.number, p.salesOrder?.number, p.deal?.number, p.invoice?.number]
        .filter(Boolean).join(" "),
      _pending: pending,
    };
  });

  const sumOf = (status: string) => {
    const list = rows.filter((r) => r.status === status);
    return { count: list.length, value: r2(list.reduce((s, r) => s + r.total, 0)) };
  };
  const sent = sumOf("SENT");
  const accepted = sumOf("ACCEPTED");
  const expired = sumOf("EXPIRED");
  const pendingAdvance = r2(rows.reduce((s, r) => s + r._pending, 0));
  const pendingCount = rows.filter((r) => r._pending > 0).length;
  const tableRows = rows.map(({ _pending, ...r }) => {
    void _pending;
    return r;
  });
  const partyNames = [...new Set(rows.map((r) => r.party))].sort((a, b) => a.localeCompare(b));
  const base = partyId ? `/proforma-invoices?partyId=${partyId}&` : "/proforma-invoices?";
  const newHref = partyId ? `/proforma-invoices/new?partyId=${partyId}` : "/proforma-invoices/new";

  const kpis = [
    { label: "Awaiting the customer", value: String(sent.count), sub: `${fmtMoney(sent.value)} sent, not yet accepted`, href: `${base}status=SENT`, tone: "text-indigo-700" },
    { label: "Accepted — to invoice", value: String(accepted.count), sub: `${fmtMoney(accepted.value)} ready to convert`, href: `${base}status=ACCEPTED`, tone: "text-emerald-700" },
    { label: "Advance to collect", value: fmtMoney(pendingAdvance), sub: pendingCount ? `on ${pendingCount} sent or accepted proforma${pendingCount === 1 ? "" : "s"}` : "nothing pending", href: partyId ? `/proforma-invoices?partyId=${partyId}` : "/proforma-invoices", tone: pendingAdvance > 0 ? "text-amber-700" : "text-slate-700" },
    { label: "Expired", value: String(expired.count), sub: expired.count ? "validity over — extend or cancel" : "none past validity", href: `${base}status=EXPIRED`, tone: expired.count ? "text-rose-700" : "text-slate-700" },
  ];

  return (
    <div>
      <PageHeader
        title="Proforma Invoices"
        subtitle={party
          ? `Proformas for ${party.name}`
          : "Priced offers with GST sent before the sale — for advance payment, customer approval or LC / import paperwork. Accepted proformas convert into tax invoices."}
        actions={canWrite ? <LinkButton href={newHref} label="New proforma invoice" /> : undefined}
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((k) => (
          <Link key={k.label} href={k.href} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 transition hover:ring-indigo-300">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
            <div className={`mt-1 text-2xl font-bold tabular-nums ${k.tone}`}>{k.value}</div>
            <div className="mt-0.5 text-xs text-slate-500">{k.sub}</div>
          </Link>
        ))}
      </div>

      {partyId && (
        <p className="mb-3 text-sm text-slate-600">
          Showing one customer only. <Link href="/proforma-invoices" className="font-medium text-indigo-700 hover:underline">Show all customers</Link>
        </p>
      )}

      {rows.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">No proforma invoices yet</p>
          <p className="mx-auto mt-1 max-w-xl text-sm text-slate-500">
            Raise one from a quotation, a sales order or a CRM deal (use “Create proforma invoice” there) or start a blank one.
            GST is split exactly like the tax invoice it becomes.
          </p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href={newHref} label="New proforma invoice" /></div>}
        </div>
      ) : (
        <DataTable
          rows={tableRows}
          rowHrefPattern="/proforma-invoices/"
          searchKeys={["search"]}
          searchPlaceholder="Search number, customer, reference, quotation, order or invoice"
          dateRangeKey="date"
          exportName="proforma-invoices"
          pageSize={15}
          emptyText="No proformas match these filters."
          emptyAction={canWrite ? { href: newHref, label: "New proforma invoice" } : undefined}
          filters={[
            { key: "status", label: "Status", options: Object.entries(PROFORMA_STATUS_LABELS).map(([value, label]) => ({ value, label })) },
            { key: "party", label: "Customer", options: partyNames.map((p) => ({ value: p, label: p })) },
          ]}
          columns={[
            { key: "number", label: "Proforma no.", type: "docnum" },
            { key: "date", label: "Date", type: "date" },
            { key: "party", label: "Customer", type: "strong" },
            { key: "source", label: "Against" },
            { key: "customerRef", label: "Customer ref." },
            { key: "validUntil", label: "Valid until", type: "date" },
            { key: "validity", label: "Validity", exportKey: "validityText" },
            { key: "total", label: "Total", type: "money" },
            { key: "advance", label: "Advance received" },
            { key: "invoice", label: "Tax invoice" },
            { key: "status", label: "Status", type: "status" },
          ]}
        />
      )}
      <p className="mt-3 text-xs text-slate-400">
        A draft or sent proforma past its validity date shows as expired. Accepted proformas keep their price until converted. Today: {fmtDate(today)}.
      </p>
    </div>
  );
}
