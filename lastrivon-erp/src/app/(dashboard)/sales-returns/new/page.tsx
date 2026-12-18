import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewSalesReturnPage() {
  await requirePageAccess("sales-returns", "write");
  const [invoices, items] = await Promise.all([
    prisma.salesInvoice.findMany({ where: { status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE"] } }, include: { party: true }, orderBy: { id: "desc" } }),
    prisma.item.findMany({ orderBy: { code: "asc" } }),
  ]);
  return (
    <DocForm title="New Sales Return" subtitle="Create against an issued invoice; processing restores stock"
      endpoint="/api/sales-returns" successBase="/sales-returns" back="/sales-returns" taxMode="plain"
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "invoiceId", label: "Invoice", type: "select", required: true, opts: invoices.map((i) => ({ value: i.id, label: `${i.number} · ${i.party.name}` })) },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "reason", label: "Reason", type: "text", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "qty", label: "Qty returned", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "", rate: "" }}
    />
  );
}
