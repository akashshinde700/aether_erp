import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { fmtMoney, fmtDate } from "@/lib/format";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default async function PartyDetail({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("parties");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const p = await prisma.party.findUnique({
    where: { id: recordId },
    include: {
      invoices: { orderBy: { id: "desc" }, take: 8 },
      quotations: { orderBy: { id: "desc" }, take: 5 },
      purchaseOrders: { orderBy: { id: "desc" }, take: 5 },
      payments: { orderBy: { id: "desc" }, take: 5 },
    },
  });
  if (!p) notFound();

  const open = p.invoices.reduce(
    (s, i) => (["ISSUED", "PARTIALLY_PAID", "OVERDUE"].includes(i.status) ? s + Number(i.total) - Number(i.amountPaid) : s),
    0
  );

  return (
    <div>
      <PageHeader title={p.name} subtitle={`${p.code} · ${p.type}`}
        actions={
          <Link href={`/invoices/new`} className="inline-flex items-center rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">
            New invoice
          </Link>
        } />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Type", value: <Badge status="PLAIN" label={p.type} /> },
          { label: "GSTIN", value: p.gstin ?? "-" },
          { label: "MSEB consumer no.", value: p.msebNo ?? "-" },
          { label: "State code", value: p.stateCode ? String(p.stateCode).padStart(2, "0") : "-" },
          { label: "Credit limit", value: fmtMoney(Number(p.creditLimit ?? 0)) },
          { label: "Credit days", value: p.creditDays ?? "-" },
          { label: "Email", value: p.email ?? "-" },
          { label: "Phone", value: p.phone ?? "-" },
          { label: "City", value: p.city ?? "-" },
          { label: "Opening balance", value: fmtMoney(Number(p.openingBalance ?? 0)) },
          { label: "Open receivables", value: <span className="font-bold text-amber-600">{fmtMoney(open)}</span> },
        ]} />
      </div>

      <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Recent invoices">
          {p.invoices.map((i) => (
            <Link key={i.id} href={`/invoices/${i.id}`} className="flex items-center justify-between px-4 py-2 text-sm hover:bg-indigo-50/40">
              <span className="text-slate-700">{i.number} · {fmtDate(i.date)}</span>
              <span className="flex items-center gap-2"><span className="tabular-nums">{fmtMoney(Number(i.total))}</span><Badge status={i.status} /></span>
            </Link>
          ))}
          {p.invoices.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No invoices.</p>}
        </Panel>
        <Panel title="Recent payments">
          {p.payments.map((x) => (
            <div key={x.id} className="flex items-center justify-between px-4 py-2 text-sm">
              <span className="text-slate-700">{x.number} · {fmtDate(x.date)} · {x.mode}</span>
              <span className="tabular-nums text-slate-800">{fmtMoney(Number(x.amount))}</span>
            </div>
          ))}
          {p.payments.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No payments.</p>}
        </Panel>
        <Panel title="Recent quotations">
          {p.quotations.map((q) => (
            <Link key={q.id} href={`/quotations/${q.id}`} className="flex items-center justify-between px-4 py-2 text-sm hover:bg-indigo-50/40">
              <span className="text-slate-700">{q.number} · {fmtDate(q.date)}</span>
              <span className="flex items-center gap-2"><span className="tabular-nums">{fmtMoney(Number(q.total))}</span><Badge status={q.status} /></span>
            </Link>
          ))}
          {p.quotations.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No quotations.</p>}
        </Panel>
        <Panel title="Recent purchase orders">
          {p.purchaseOrders.map((o) => (
            <Link key={o.id} href={`/purchase-orders/${o.id}`} className="flex items-center justify-between px-4 py-2 text-sm hover:bg-indigo-50/40">
              <span className="text-slate-700">{o.number} · {fmtDate(o.date)}</span>
              <span className="flex items-center gap-2"><span className="tabular-nums">{fmtMoney(Number(o.total))}</span><Badge status={o.status} /></span>
            </Link>
          ))}
          {p.purchaseOrders.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No purchase orders.</p>}
        </Panel>
      </div>
    </div>
  );
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">{title}</div>
      <div className="divide-y divide-slate-50">{children}</div>
    </div>
  );
}
