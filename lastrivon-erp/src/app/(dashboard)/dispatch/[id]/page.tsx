import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtDate, fmtQty } from "@/lib/format";
import { can } from "@/lib/permissions";
import { isManager } from "@/lib/auth";
import { BillToShiftPanel } from "@/components/BillToShiftPanel";
import { findJobworkTransaction } from "@/server/api/jobworkTransactions";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default async function DispatchDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("dispatch");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const d = await prisma.dispatchChallan.findUnique({
    where: { id: recordId },
    include: {
      party: true,
      lines: { include: { item: true } },
      salesOrder: { include: { lines: true } },
      jobcard: { select: { id: true, number: true, inwardMovementId: true } },
    },
  });
  if (!d) notFound();
  const canAct = can(user?.role ?? "STAFF", "dispatch", "write");
  const transaction = d.transactionId ? await findJobworkTransaction(d.transactionId) : null;
  const shiftParties = transaction ? await prisma.party.findMany({
    where: { isActive: true, type: { in: ["CUSTOMER", "BOTH"] } },
    orderBy: { name: "asc" }, select: { id: true, name: true, code: true },
  }) : [];

  // per-item shipped vs ordered (UTech's assertInvoiceCoversDispatch visibility)
  const shipped = new Map<number, number>();
  if (d.invoiceId) {
    const prior = await prisma.dispatchChallan.findMany({
      where: { invoiceId: d.invoiceId, status: { not: "CANCELLED" } },
      include: { lines: true },
    });
    for (const ch of prior) for (const l of ch.lines) shipped.set(l.itemId, (shipped.get(l.itemId) ?? 0) + Number(l.qty));
  }
  const invoice = d.invoiceId ? await prisma.salesInvoice.findUnique({ where: { id: d.invoiceId } }) : null;

  return (
    <div className="space-y-5">
      <PageHeader title={`Dispatch Challan ${d.number}`} subtitle={`Customer: ${d.party.name}`}
        actions={<DocActions backHref="/dispatch" actions={[
          { label: "Dispatch (stock OUT)", endpoint: `/api/dispatch/${d.id}/dispatch`, variant: "primary",
            hidden: !canAct || d.status !== "DRAFT", confirm: `Dispatch ${d.number}? Stock goes OUT from Main Store.` },
          { label: "Mark delivered", endpoint: `/api/dispatch/${d.id}/deliver`, variant: "success",
            hidden: !canAct || d.status !== "DISPATCHED" },
          { label: "Cancel", endpoint: `/api/dispatch/${d.id}/cancel`, variant: "danger",
            hidden: !canAct || !["DRAFT", "DISPATCHED"].includes(d.status),
            confirm: d.status === "DISPATCHED" ? `Cancel ${d.number}? Stock returns IN and the sales order is restored.` : `Cancel ${d.number}?` },
        ]} />} />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex items-center gap-2">
          <Badge status={d.status} />
          {d.deliveredAt && <span className="text-xs text-slate-400">delivered {fmtDate(d.deliveredAt)}</span>}
        </div>
        <DetailGrid items={[
          { label: "Date", value: fmtDate(d.date) },
          { label: "Transaction", value: transaction ? <Link href={`/jobwork-transactions/${transaction.id}`} className="text-indigo-700 hover:underline">{transaction.number}</Link> : "-" },
          { label: "Inward Party", value: transaction?.inwardParty.name ?? "-" },
          { label: "Outward Party", value: transaction?.outwardParty.name ?? d.party.name },
          { label: "Bill To Party", value: transaction?.billToParty.name ?? "-" },
          { label: "Original Party", value: transaction?.originalBillToParty.name ?? "-" },
          { label: "Jobcard / Inward", value: d.jobcard ? <Link href={`/jobcards/${d.jobcard.id}`} className="text-indigo-700 hover:underline">{d.jobcard.number} · Inward #{d.jobcard.inwardMovementId ?? "-"}</Link> : "-" },
          { label: "Sales order", value: d.salesOrder ? <Link href={`/sales-orders/${d.salesOrder.id}`} className="text-indigo-700 hover:underline">{d.salesOrder.number}</Link> : "-" },
          { label: "Invoice", value: invoice ? <Link href={`/invoices/${invoice.id}`} className="text-indigo-700 hover:underline">{invoice.number}</Link> : "-" },
          { label: "Vehicle", value: d.vehicleNo ?? "-" },
          { label: "Driver", value: d.driverName ? `${d.driverName}${d.driverPhone ? ` · ${d.driverPhone}` : ""}` : "-" },
          { label: "E-way bill", value: d.ewayBillNo ?? "-" },
          { label: "GSTIN", value: d.party.gstin ?? "-" },
          { label: "State", value: d.party.stateCode ? String(d.party.stateCode).padStart(2, "0") : "-" },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Item" }, { label: "Code" }, { label: "Qty" }, { label: "Vs invoice" }]}
            rows={d.lines.map((l) => {
              const sent = shipped.get(l.itemId);
              return { key: l.id, cells: [
                l.item.name, l.item.code, fmtQty(Number(l.qty)),
                sent !== undefined ? `${fmtQty(sent)} shipped` : "-",
              ] };
            })} />
        </div>
        {d.notes && <p className="mt-3 text-sm text-slate-500">{d.notes}</p>}
        {d.salesOrder && (
          <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
            Order coverage: {d.salesOrder.lines.map((l) => `${fmtQty(Number(l.qtyDispatched))}/${fmtQty(Number(l.qty))}`).join(" · ")} dispatched
          </p>
        )}
      </div>

      {transaction && (
        <BillToShiftPanel
          transactionId={transaction.id}
          currentBillToParty={transaction.billToParty}
          originalBillToParty={transaction.originalBillToParty}
          parties={shiftParties}
          shifts={transaction.billToShifts}
          canRequest={can(user.role, "jobwork-transactions", "write")}
          canConfirm={isManager(user)}
        />
      )}

      <div className="rounded-xl bg-white p-5 text-xs shadow-sm ring-1 ring-slate-200">
        <span className="font-semibold text-slate-700">Lifecycle:</span>
        <span className="text-slate-500"> DRAFT → DISPATCHED (stock OUT, order qty tracked) → DELIVERED · CANCEL restores stock and the order.
          Dispatch is refused when it exceeds the linked sales order or invoice (UTech guards).</span>
      </div>
    </div>
  );
}
