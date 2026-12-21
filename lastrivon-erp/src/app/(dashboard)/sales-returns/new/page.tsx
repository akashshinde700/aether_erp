import { todayISO } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { SourceReturnForm } from "@/components/SourceReturnForm";
import { RETURNABLE_INVOICE_STATUSES } from "@/lib/invoice";
import { remainingQuantities } from "@/lib/returnSource";

export const dynamic = "force-dynamic";

export default async function NewSalesReturnPage() {
  await requirePageAccess("sales-returns", "write");
  const invoices = await prisma.salesInvoice.findMany({
    where: { status: { in: RETURNABLE_INVOICE_STATUSES } },
    include: { party: true, lines: { include: { item: true }, orderBy: { id: "asc" } } },
    orderBy: { id: "desc" },
    take: 100,
  });
  const invoiceIds = invoices.map((invoice) => invoice.id);
  const [dispatches, priorReturns] = await Promise.all([
    prisma.dispatchChallan.findMany({
      where: { invoiceId: { in: invoiceIds }, status: { in: ["DISPATCHED", "DELIVERED"] } },
      include: { lines: { include: { warehouse: true }, orderBy: { id: "asc" } } },
      orderBy: { id: "asc" },
    }),
    prisma.salesReturn.findMany({
      where: { invoiceId: { in: invoiceIds }, status: { not: "CANCELLED" } },
      include: { lines: true },
    }),
  ]);
  const documents = invoices.flatMap((invoice) => {
    const returns = priorReturns.filter((ret) => ret.invoiceId === invoice.id);
    const dispatchLines = dispatches.filter((challan) => challan.invoiceId === invoice.id).flatMap((challan) => challan.lines);
    const relevantItems = new Set(invoice.lines.map((line) => line.itemId));
    const invoiceRemaining = remainingQuantities(
      invoice.lines,
      returns.flatMap((ret) => ret.lines.map((line) => ({ itemId: line.itemId, qty: line.qty, sourceId: line.invoiceLineId }))),
      relevantItems,
      "Invoice",
      false,
    );
    const dispatchRemaining = remainingQuantities(
      dispatchLines,
      returns.flatMap((ret) => ret.lines.map((line) => ({ itemId: line.itemId, qty: line.qty, sourceId: line.sourceDispatchLineId }))),
      relevantItems,
      "Dispatch",
      false,
    );
    const lines = invoice.lines.flatMap((line) => {
      const available = Math.max(0, invoiceRemaining.get(line.id) ?? 0);
      const dispatchChoices = dispatchLines.filter((dispatchLine) => dispatchLine.itemId === line.itemId).flatMap((dispatchLine) => {
        const dispatchAvailable = Math.max(0, dispatchRemaining.get(dispatchLine.id) ?? 0);
        if (dispatchAvailable <= 0.0005) return [];
        return [{
          id: dispatchLine.id,
          qty: dispatchAvailable,
          sourceQty: Number(dispatchLine.qty),
          warehouse: dispatchLine.warehouse?.name ?? "Legacy warehouse — resolved on save",
        }];
      });
      if (available <= 0.0005 || !dispatchChoices.length) return [];
      return [{
        id: line.id,
        itemId: line.itemId,
        description: `${line.item.code} · ${line.description || line.item.name}`,
        qty: available,
        sourceQty: Number(line.qty),
        rate: Number(line.rate),
        gstRate: Number(line.gstRate),
        warehouse: "Derived from dispatch",
        dispatches: dispatchChoices,
      }];
    });
    return lines.length ? [{ id: invoice.id, number: invoice.number, party: invoice.party.name, lines }] : [];
  });

  return (
    <div>
      <PageHeader title="New Sales Return" subtitle="Available quantities exclude earlier returns · processing restores stock to the actual dispatch warehouse" />
      <SourceReturnForm mode="sales" documents={documents} endpoint="/api/sales-returns" successBase="/sales-returns" defaultDate={todayISO()} />
    </div>
  );
}
