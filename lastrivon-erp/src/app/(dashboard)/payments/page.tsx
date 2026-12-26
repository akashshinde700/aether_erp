import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton, Card } from "@/components/ui";
import { can } from "@/lib/permissions";
import { fmtDate, fmtMoney } from "@/lib/format";
import { OPEN_INVOICE_STATUSES, effectiveInvoiceStatus, invoiceOutstanding } from "@/lib/invoice";
import Link from "next/link";
import { paymentModeLabel } from "@/lib/banking";

export const dynamic = "force-dynamic";

/** How many open invoices the "awaiting payment" panel lists (oldest due first). */
const AWAITING_LIMIT = 8;

export default async function PaymentsPage() {
  const user = await requirePageAccess("payments");
  const canReceive = can(user.role, "payments", "write") && can(user.role, "invoices");
  const [rows, openInvoices] = await Promise.all([
    prisma.payment.findMany({
      orderBy: { id: "desc" },
      include: {
        party: true, invoice: { select: { id: true, number: true } }, vendorBill: { select: { id: true, number: true } },
        account: { select: { code: true, name: true } },
        allocations: { select: { invoice: { select: { number: true } }, vendorBill: { select: { number: true } } } },
      },
    }),
    canReceive
      ? prisma.salesInvoice.findMany({
        where: { status: { in: OPEN_INVOICE_STATUSES } },
        orderBy: [{ dueDate: "asc" }, { id: "asc" }],
        select: {
          id: true, number: true, date: true, dueDate: true, status: true, total: true, amountPaid: true,
          amountReturned: true, amountCredited: true, party: { select: { name: true } },
        },
      })
      : Promise.resolve([]),
  ]);
  const canPay = can(user.role, "payments", "write");
  const listOf = (own: string | undefined, many: (string | undefined)[]) => {
    const all = [...new Set([own, ...many].filter((x): x is string => Boolean(x)))];
    return all.length ? all.join(", ") : "-";
  };
  const data = rows.map((p) => ({
    id: p.id, number: p.number, date: p.date, direction: p.direction,
    party: p.party?.name ?? "-",
    invoice: listOf(p.invoice?.number, p.allocations.map((a) => a.invoice?.number)),
    bill: listOf(p.vendorBill?.number, p.allocations.map((a) => a.vendorBill?.number)),
    amount: Number(p.amount), mode: paymentModeLabel(p.mode), isTds: p.mode === "TDS", reference: p.chequeNo ? `Chq ${p.chequeNo}` : p.reference ?? "-",
    ledger: p.account ? `${p.account.code} · ${p.account.name}` : "-",
    // Round 6: every receipt / payment has its own voucher page (allocations, journal, print).
    href: `/payments/${p.id}`,
  }));
  // The tiles count money that moved, whoever the party: a TDS row is a deduction (no cash), and the
  // rows also carry advance refunds (a supplier refunding us is a receipt, refunding a customer a payment).
  const moved = data.filter((d) => !d.isTds);
  const received = moved.filter((d) => d.direction === "RECEIPT").reduce((s, d) => s + d.amount, 0);
  const paid = moved.filter((d) => d.direction === "PAYMENT").reduce((s, d) => s + d.amount, 0);

  const awaiting = openInvoices
    .map((inv) => ({ ...inv, outstanding: invoiceOutstanding(inv), shown: effectiveInvoiceStatus(inv) }))
    .filter((inv) => inv.outstanding > 0);
  const awaitingTotal = awaiting.reduce((s, inv) => s + inv.outstanding, 0);

  return (
    <div>
      <PageHeader title="Payments" subtitle="Receipts from customers and payments to suppliers — each posts a cash journal"
        actions={<>
          {can(user.role, "advances") && <LinkButton href="/advances" label="Party advances" variant="secondary" />}
          {canPay && can(user.role, "vendor-bills") && <LinkButton href="/payments/new?direction=PAYMENT" label="Pay supplier bills" variant="secondary" />}
          <LinkButton href="/payments/new" label="New Payment" />
        </>} />

      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Money received (receipts)</div>
          <div className="text-lg font-semibold text-emerald-700">{fmtMoney(received)}</div>
          <div className="text-[11px] text-slate-400">All parties, incl. advances and refunds · TDS deductions excluded</div>
        </div>
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Money paid out (payments)</div>
          <div className="text-lg font-semibold text-slate-900">{fmtMoney(paid)}</div>
          <div className="text-[11px] text-slate-400">All parties, incl. advances and refunds · TDS deductions excluded</div>
        </div>
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Invoices awaiting payment</div>
          <div className="text-lg font-semibold text-amber-700">{canReceive ? `${fmtMoney(awaitingTotal)} · ${awaiting.length}` : "-"}</div>
        </div>
      </div>

      {canReceive && awaiting.length > 0 && (
        <Card title="Invoices awaiting payment" className="mb-4"
          actions={<Link href="/invoices" className="text-xs text-indigo-700 hover:underline">All invoices</Link>}>
          <ul className="divide-y divide-slate-100">
            {awaiting.slice(0, AWAITING_LIMIT).map((inv) => (
              <li key={inv.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm">
                <span className="min-w-0">
                  <Link href={`/invoices/${inv.id}`} className="font-medium text-indigo-700 hover:underline">{inv.number}</Link>
                  <span className="text-slate-600"> · {inv.party.name}</span>
                  <span className={`block text-xs ${inv.shown === "OVERDUE" ? "text-rose-700" : "text-slate-500"}`}>
                    {inv.shown === "OVERDUE" ? "Overdue" : "Due"} {fmtDate(inv.dueDate ?? inv.date)} · {fmtMoney(inv.outstanding)} outstanding
                  </span>
                </span>
                <LinkButton href={`/payments/new?invoiceId=${inv.id}`} label="Receive" variant="secondary" />
              </li>
            ))}
          </ul>
          {awaiting.length > AWAITING_LIMIT && (
            <p className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500">
              {awaiting.length - AWAITING_LIMIT} more open invoice{awaiting.length - AWAITING_LIMIT === 1 ? "" : "s"}: see the invoice list.
            </p>
          )}
        </Card>
      )}

      <DataTable rows={data} searchKeys={["number", "party", "reference", "invoice", "bill", "ledger"]} rowHrefKey="href" exportName="payments"
        filters={[{ key: "direction", label: "Direction", options: [{ value: "RECEIPT", label: "Receipts" }, { value: "PAYMENT", label: "Payments" }] }]}
        dateRangeKey="date"
        emptyText="No payments yet."
        emptyAction={{ href: "/payments/new", label: "Record a payment" }}
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "direction", label: "Direction", type: "badge" },
          { key: "party", label: "Party" },
          { key: "invoice", label: "Against invoice" },
          { key: "bill", label: "Against bill" },
          { key: "amount", label: "Amount", type: "money" },
          { key: "mode", label: "Mode" },
          { key: "ledger", label: "Bank / cash ledger" },
        ]} />
    </div>
  );
}
