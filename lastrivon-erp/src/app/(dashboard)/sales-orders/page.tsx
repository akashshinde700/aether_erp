import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { isDeliveryOverdue } from "@/server/api/salesFlow";

export const dynamic = "force-dynamic";

const STATUS_FILTER = [
  { value: "DRAFT", label: "Draft" },
  { value: "CONFIRMED", label: "Confirmed" },
  { value: "PROCESSING", label: "Processing" },
  { value: "DISPATCHED", label: "Dispatched" },
  { value: "COMPLETED", label: "Completed" },
  { value: "CANCELLED", label: "Cancelled" },
];
const OPEN = new Set(["CONFIRMED", "PROCESSING", "DISPATCHED"]);
const r2 = (n: number) => Math.round(n * 100) / 100;

export default async function SalesOrdersPage() {
  const user = await requirePageAccess("sales-orders");
  const canWrite = can(user.role, "sales-orders", "write");
  const today = todayISO();
  const orders = await prisma.salesOrder.findMany({
    orderBy: { id: "desc" },
    take: 2000,
    include: {
      party: { select: { name: true, code: true } },
      salesperson: { select: { name: true } },
      quotation: { select: { number: true } },
      lines: { select: { qty: true, qtyDispatched: true } },
    },
  });

  const rows = orders.map((o) => {
    const overdue = isDeliveryOverdue(o, today);
    // Closed with goods still undelivered = short-closed; closed after full delivery = just closed.
    const shortClosed = Boolean(o.closedAt) && o.lines.some((l) => Number(l.qtyDispatched) < Number(l.qty) - 0.0005);
    const flags = [o.creditOverrideAt ? "credit override" : "", o.closedAt ? (shortClosed ? "short-closed" : "closed") : ""].filter(Boolean);
    return {
      id: o.id,
      number: o.number,
      date: o.date,
      party: o.party.name,
      customerPo: o.customerPoNo ?? "-",
      deliveryDate: o.deliveryDate,
      delivery: !o.deliveryDate
        ? "-"
        : overdue
          ? <span className="font-medium text-rose-700">overdue</span>
          : OPEN.has(o.status) ? <span className="text-slate-500">on track</span> : "-",
      deliveryText: overdue ? "overdue" : "",
      salesperson: o.salesperson?.name ?? "-",
      lines: o.lines.length,
      qty: o.lines.reduce((s, l) => s + Number(l.qty), 0),
      total: Number(o.total),
      flags: flags.length
        ? <span className="inline-flex flex-wrap gap-1">
          {flags.map((f) => (
            <span key={f} className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset ${f === "credit override" ? "bg-amber-50 text-amber-800 ring-amber-200" : "bg-slate-100 text-slate-600 ring-slate-200"}`}>{f}</span>
          ))}
        </span>
        : "-",
      flagsText: flags.join(", "),
      status: o.status,
      search: [o.number, o.party.name, o.party.code, o.customerPoNo, o.quotation?.number, o.salesperson?.name].filter(Boolean).join(" "),
      _overdue: overdue,
      _override: Boolean(o.creditOverrideAt) && OPEN.has(o.status),
    };
  });

  const sumOf = (pred: (r: (typeof rows)[number]) => boolean) => {
    const list = rows.filter(pred);
    return { count: list.length, value: r2(list.reduce((s, r) => s + r.total, 0)) };
  };
  const drafts = sumOf((r) => r.status === "DRAFT");
  const open = sumOf((r) => OPEN.has(r.status));
  const overdue = sumOf((r) => r._overdue);
  const overrides = sumOf((r) => r._override);
  const tableRows = rows.map(({ _overdue, _override, ...r }) => {
    void _overdue;
    void _override;
    return r;
  });
  const partyNames = [...new Set(rows.map((r) => r.party))].sort((a, b) => a.localeCompare(b));
  const salespeople = [...new Set(rows.map((r) => r.salesperson).filter((s) => s !== "-"))].sort((a, b) => a.localeCompare(b));

  const kpis = [
    { label: "Drafts to confirm", value: String(drafts.count), sub: drafts.count ? `${fmtMoney(drafts.value)} — credit limit checked on confirm` : "no drafts waiting", href: "/sales-orders?status=DRAFT", tone: drafts.count ? "text-indigo-700" : "text-slate-700" },
    { label: "Open orders", value: String(open.count), sub: `${fmtMoney(open.value)} confirmed, not yet completed`, href: "/sales-orders?status=CONFIRMED", tone: "text-emerald-700" },
    { label: "Delivery overdue", value: String(overdue.count), sub: overdue.count ? `${fmtMoney(overdue.value)} past the promised date` : "all promises on track", href: "/sales-orders", tone: overdue.count ? "text-rose-700" : "text-slate-700" },
    { label: "Open with credit override", value: String(overrides.count), sub: overrides.count ? `${fmtMoney(overrides.value)} confirmed over the credit limit` : "none over the limit", href: "/sales-orders", tone: overrides.count ? "text-amber-700" : "text-slate-700" },
  ];

  return (
    <div>
      <PageHeader title="Sales Orders" subtitle="Confirmed customer orders feeding dispatch and invoicing"
        actions={canWrite ? <LinkButton href="/sales-orders/new" label="New Sales Order" /> : undefined} />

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
          <p className="text-sm font-medium text-slate-700">No sales orders yet</p>
          <p className="mx-auto mt-1 max-w-xl text-sm text-slate-500">
            Convert an accepted quotation, or enter the customer&apos;s purchase order directly with its PO number and the promised delivery date.
          </p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/sales-orders/new" label="New Sales Order" /></div>}
        </div>
      ) : (
        <DataTable
          rows={tableRows} searchKeys={["search"]} rowHrefPattern="/sales-orders/"
          searchPlaceholder="Search number, customer, customer PO, quotation or salesperson"
          dateRangeKey="date"
          exportName="sales-orders"
          pageSize={15}
          emptyText="No sales orders match these filters."
          emptyAction={canWrite ? { href: "/sales-orders/new", label: "New Sales Order" } : undefined}
          filters={[
            { key: "status", label: "Status", options: STATUS_FILTER },
            { key: "party", label: "Customer", options: partyNames.map((p) => ({ value: p, label: p })) },
            ...(salespeople.length ? [{ key: "salesperson", label: "Salesperson", options: salespeople.map((s) => ({ value: s, label: s })) }] : []),
          ]}
          columns={[
            { key: "number", label: "Number", type: "docnum" },
            { key: "date", label: "Date", type: "date" },
            { key: "party", label: "Customer" },
            { key: "customerPo", label: "Customer PO" },
            { key: "deliveryDate", label: "Delivery date", type: "date" },
            { key: "delivery", label: "Delivery", exportKey: "deliveryText" },
            { key: "salesperson", label: "Salesperson" },
            { key: "lines", label: "Lines" },
            { key: "qty", label: "Total qty" },
            { key: "total", label: "Total", type: "money" },
            { key: "flags", label: "Notes", exportKey: "flagsText" },
            { key: "status", label: "Status", type: "status" },
          ]}
        />
      )}
      <p className="mt-3 text-xs text-slate-400">
        Confirming an order checks the customer&apos;s credit limit against what they owe plus their other open orders; going over needs the Credit override right and a reason.
        Today: {fmtDate(today)}.
      </p>
    </div>
  );
}
