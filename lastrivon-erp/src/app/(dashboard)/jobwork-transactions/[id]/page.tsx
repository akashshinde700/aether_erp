import Link from "next/link";
import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { isManager } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { fmtDate, fmtQty } from "@/lib/format";
import { can } from "@/lib/permissions";
import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { Badge, Card, LinkButton, PageHeader } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { BillToShiftPanel } from "@/components/BillToShiftPanel";
import { findJobworkTransaction, withTransactionPending } from "@/server/api/jobworkTransactions";

export const dynamic = "force-dynamic";

export default async function JobworkTransactionDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("jobwork-transactions");
  const id = posInt((await params).id);
  if (!id) notFound();
  const transaction = await findJobworkTransaction(id);
  if (!transaction) notFound();
  if (["PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR"].includes(user.role)) {
    const scope = await jobcardWhereForUser(user);
    const allowed = await prisma.jobcard.count({ where: { AND: [scope, { transactionId: id }] } });
    if (!allowed) notFound();
  }
  const view = withTransactionPending(transaction);
  const pending = view.pending;
  const parties = await prisma.party.findMany({
    where: { isActive: true, type: { in: ["CUSTOMER", "BOTH"] } },
    orderBy: { name: "asc" },
    select: { id: true, name: true, code: true },
  });

  return (
    <div className="space-y-5">
      <PageHeader
        title={`Transaction ${transaction.number}`}
        subtitle="Inward → Job Card → Outward → Billing · all links use database IDs, not party names"
        actions={<LinkButton href="/jobwork-transactions" label="← Back to transactions" variant="secondary" />}
      />

      <Card title="Parties and transaction status">
        <div className="mb-4 flex flex-wrap gap-2">
          <Badge status={pending.transactionStatus} />
          <Badge status={pending.billingStatus} />
          {transaction.cancelledAt && <Badge status="CANCELLED" label={`Cancelled ${fmtDate(transaction.cancelledAt)}`} />}
        </div>
        <DetailGrid items={[
          { label: "Transaction / date", value: `${transaction.number} · ${fmtDate(transaction.date)}` },
          { label: "Inward Party (preserved)", value: <Link className="text-indigo-700 hover:underline" href={`/parties/${transaction.inwardPartyId}`}>{transaction.inwardParty.name}</Link> },
          { label: "Outward Party", value: <Link className="text-indigo-700 hover:underline" href={`/parties/${transaction.outwardPartyId}`}>{transaction.outwardParty.name}</Link> },
          { label: "Current Bill To Party", value: <Link className="text-indigo-700 hover:underline" href={`/parties/${transaction.billToPartyId}`}>{transaction.billToParty.name}</Link> },
          { label: "Original Bill To Party", value: transaction.originalBillToParty.name },
          { label: "Inward Pending", value: <span className={pending.totals.inwardPendingQty > 0 ? "font-bold text-amber-700" : "font-bold text-emerald-700"}>{fmtQty(pending.totals.inwardPendingQty)}</span> },
          { label: "Outward Pending", value: fmtQty(pending.totals.outwardPendingQty) },
          { label: "Billing Pending", value: fmtQty(pending.totals.billingPendingQty) },
        ]} />
        {transaction.notes && <p className="mt-3 text-sm text-slate-500">{transaction.notes}</p>}
        {transaction.cancellationReason && <p className="mt-3 text-sm text-rose-600">Cancellation reason: {transaction.cancellationReason}</p>}
      </Card>

      <BillToShiftPanel
        transactionId={transaction.id}
        currentBillToParty={transaction.billToParty}
        originalBillToParty={transaction.originalBillToParty}
        parties={parties}
        shifts={transaction.billToShifts}
        canRequest={can(user.role, "jobwork-transactions", "write")}
        canConfirm={isManager(user)}
      />

      <Card title="Pending Inward by explicit Inward ID / Material / Lot">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1000px] text-left text-xs">
            <thead className="bg-slate-50 text-slate-500"><tr><th className="px-3 py-2">Inward ID</th><th className="px-3 py-2">Material / Lot</th><th className="px-3 py-2 text-right">Received</th><th className="px-3 py-2 text-right">Good Processed</th><th className="px-3 py-2 text-right">Dispatched</th><th className="px-3 py-2 text-right">Invoiced</th><th className="px-3 py-2 text-right">Inward Pending</th><th className="px-3 py-2 text-right">Outward Pending</th><th className="px-3 py-2">Status</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {pending.rows.map((row) => (
                <tr key={row.inwardMovementId}>
                  <td className="px-3 py-3 font-medium text-indigo-700">#{row.inwardMovementId}</td>
                  <td className="px-3 py-3"><div className="font-medium text-slate-800">{row.itemDescription || `Item #${row.itemId ?? "-"}`}</div><div className="text-slate-400">{row.itemId ? `Material ID ${row.itemId}` : "No Item master"} · {row.uom} · Lot/Batch {row.lotBatchNo ?? "-"}</div></td>
                  <td className="px-3 py-3 text-right">{fmtQty(row.receivedQty)}</td><td className="px-3 py-3 text-right">{fmtQty(row.processedQty)}</td><td className="px-3 py-3 text-right">{fmtQty(row.dispatchedQty)}</td><td className="px-3 py-3 text-right">{fmtQty(row.invoicedQty)}</td>
                  <td className="px-3 py-3 text-right font-semibold text-amber-700">{fmtQty(row.inwardPendingQty)}</td><td className="px-3 py-3 text-right">{fmtQty(row.outwardPendingQty)}</td><td className="px-3 py-3"><Badge status={row.status} /></td>
                </tr>
              ))}
              {pending.rows.length === 0 && <tr><td colSpan={9} className="px-3 py-6 text-center text-slate-400">No IN customer-material rows linked yet. Record an Inward movement with this transaction ID.</td></tr>}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-3">
        <Card title="Job Cards">
          <div className="divide-y divide-slate-100">
            {transaction.jobcards.map((card) => {
              const status = pending.jobcards.find((row) => row.id === card.id);
              return <div key={card.id} className="px-4 py-3 text-sm"><Link href={`/jobcards/${card.id}`} className="font-medium text-indigo-700 hover:underline">{card.number}</Link><div className="mt-1 text-xs text-slate-500">Inward #{card.inwardMovementId ?? "-"} · {fmtQty(Number(card.qtyProduced))}/{fmtQty(Number(card.qtyOrdered))} good · Lot {card.lotBatchNo ?? "-"}</div><div className="mt-2 flex gap-2"><Badge status={card.status} /><Badge status={status?.status ?? "PENDING"} /></div>{status?.operationsPending && <p className="mt-1 text-xs text-amber-700">Operations or approvals still pending</p>}</div>;
            })}
            {transaction.jobcards.length === 0 && <p className="px-4 py-5 text-xs text-slate-400">No Jobcard linked. Create one from the Inward ID; do not create a duplicate during Bill To shift.</p>}
          </div>
        </Card>
        <Card title="Outward / Dispatch">
          <div className="divide-y divide-slate-100">
            {transaction.dispatches.map((dispatch) => <div key={dispatch.id} className="px-4 py-3 text-sm"><Link href={`/dispatch/${dispatch.id}`} className="font-medium text-indigo-700 hover:underline">{dispatch.number}</Link><div className="mt-1 text-xs text-slate-500">{dispatch.party.name} · Jobcard {dispatch.jobcard?.number ?? "-"} · {fmtDate(dispatch.date)}</div><div className="mt-2"><Badge status={dispatch.status} /></div></div>)}
            {transaction.dispatches.length === 0 && <p className="px-4 py-5 text-xs text-slate-400">No Outward challan linked.</p>}
          </div>
        </Card>
        <Card title="Billing / Invoices">
          <div className="divide-y divide-slate-100">
            {transaction.invoices.map((invoice) => <div key={invoice.id} className="px-4 py-3 text-sm"><Link href={`/invoices/${invoice.id}`} className="font-medium text-indigo-700 hover:underline">{invoice.number}</Link><div className="mt-1 text-xs text-slate-500">Bill To: {invoice.party.name} · Jobcard {invoice.jobcard?.number ?? "-"} · {fmtDate(invoice.date)}</div><div className="mt-2"><Badge status={invoice.status} /></div>{invoice.billToShift && <p className="mt-1 text-xs text-slate-400">Shift #{invoice.billToShift.id} applied at creation</p>}</div>)}
            {transaction.invoices.length === 0 && <p className="px-4 py-5 text-xs text-slate-400">No invoice linked. New invoices use the latest confirmed Bill To Party.</p>}
          </div>
        </Card>
      </div>
    </div>
  );
}
