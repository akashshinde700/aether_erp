import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { fmtMoney, fmtDate } from "@/lib/format";
import Link from "next/link";
import { invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";

export const dynamic = "force-dynamic";

export default async function PartyDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("parties");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const canReadInvoices = can(user.role, "invoices", "read");
  const canWriteInvoices = can(user.role, "invoices", "write");
  const canReadPayments = can(user.role, "payments", "read");
  const canReadQuotations = can(user.role, "quotations", "read");
  const canReadPos = can(user.role, "purchase-orders", "read");

  const p = await prisma.party.findUnique({ where: { id: recordId } });
  if (!p) notFound();

  const [invoices, openInvoices, quotations, purchaseOrders, payments] = await Promise.all([
    canReadInvoices
      ? prisma.salesInvoice.findMany({ where: { partyId: recordId }, orderBy: { id: "desc" }, take: 8 })
      : Promise.resolve([]),
    canReadInvoices
      ? prisma.salesInvoice.findMany({
          where: { partyId: recordId, status: { in: OPEN_INVOICE_STATUSES } },
          select: { total: true, amountPaid: true, amountReturned: true },
        })
      : Promise.resolve([]),
    canReadQuotations
      ? prisma.quotation.findMany({ where: { partyId: recordId }, orderBy: { id: "desc" }, take: 5 })
      : Promise.resolve([]),
    canReadPos
      ? prisma.purchaseOrder.findMany({ where: { partyId: recordId }, orderBy: { id: "desc" }, take: 5 })
      : Promise.resolve([]),
    canReadPayments
      ? prisma.payment.findMany({ where: { partyId: recordId }, orderBy: { id: "desc" }, take: 5 })
      : Promise.resolve([]),
  ]);

  const open = openInvoices.reduce((sum, invoice) => sum + invoiceOutstanding(invoice), 0);

  return (
    <div>
      <PageHeader title={p.name} subtitle={`${p.code} · ${p.type}`}
        actions={canWriteInvoices && p.type !== "SUPPLIER" ? (
          <Link href="/invoices/new" className="inline-flex items-center rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">
            New invoice
          </Link>
        ) : undefined} />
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
          ...(canReadInvoices
            ? [{ label: "Open receivables", value: <span className="font-bold text-amber-600">{fmtMoney(open)}</span> }]
            : []),
        ]} />
      </div>

      {(canReadInvoices || canReadPayments || canReadQuotations || canReadPos) && (
        <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
          {canReadInvoices && (
            <Panel title="Recent invoices">
              {invoices.map((i) => (
                <Link key={i.id} href={`/invoices/${i.id}`} className="flex items-center justify-between px-4 py-2 text-sm hover:bg-indigo-50/40">
                  <span className="text-slate-700">{i.number} · {fmtDate(i.date)}</span>
                  <span className="flex items-center gap-2"><span className="tabular-nums">{fmtMoney(Number(i.total))}</span><Badge status={i.status} /></span>
                </Link>
              ))}
              {invoices.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No invoices.</p>}
            </Panel>
          )}
          {canReadPayments && (
            <Panel title="Recent payments">
              {payments.map((x) => (
                <div key={x.id} className="flex items-center justify-between px-4 py-2 text-sm">
                  <span className="text-slate-700">{x.number} · {fmtDate(x.date)} · {x.mode}</span>
                  <span className="tabular-nums text-slate-800">{fmtMoney(Number(x.amount))}</span>
                </div>
              ))}
              {payments.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No payments.</p>}
            </Panel>
          )}
          {canReadQuotations && (
            <Panel title="Recent quotations">
              {quotations.map((q) => (
                <Link key={q.id} href={`/quotations/${q.id}`} className="flex items-center justify-between px-4 py-2 text-sm hover:bg-indigo-50/40">
                  <span className="text-slate-700">{q.number} · {fmtDate(q.date)}</span>
                  <span className="flex items-center gap-2"><span className="tabular-nums">{fmtMoney(Number(q.total))}</span><Badge status={q.status} /></span>
                </Link>
              ))}
              {quotations.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No quotations.</p>}
            </Panel>
          )}
          {canReadPos && (
            <Panel title="Recent purchase orders">
              {purchaseOrders.map((o) => (
                <Link key={o.id} href={`/purchase-orders/${o.id}`} className="flex items-center justify-between px-4 py-2 text-sm hover:bg-indigo-50/40">
                  <span className="text-slate-700">{o.number} · {fmtDate(o.date)}</span>
                  <span className="flex items-center gap-2"><span className="tabular-nums">{fmtMoney(Number(o.total))}</span><Badge status={o.status} /></span>
                </Link>
              ))}
              {purchaseOrders.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No purchase orders.</p>}
            </Panel>
          )}
        </div>
      )}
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
