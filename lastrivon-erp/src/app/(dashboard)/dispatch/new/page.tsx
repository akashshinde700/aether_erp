import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewDispatchPage() {
  await requirePageAccess("dispatch", "write");
  const [parties, items, sos, invoices] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { type: { not: "RAW_MATERIAL" } }, orderBy: { code: "asc" } }),
    prisma.salesOrder.findMany({ where: { status: { in: ["CONFIRMED", "PROCESSING"] } }, include: { party: true } }),
    prisma.salesInvoice.findMany({ where: { status: { not: "CANCELLED" } }, include: { party: true } }),
  ]);
  return (
    <DocForm title="New Dispatch Challan" subtitle="Dispatching posts stock OUT from FG / Main Store · shipment can never exceed the linked order or invoice"
      endpoint="/api/dispatch" successBase="/dispatch" back="/dispatch" taxMode="plain"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "partyId", label: "Customer", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "salesOrderId", label: "Sales order (optional)", type: "select", opts: sos.map((s) => ({ value: s.id, label: `${s.number} · ${s.party.name}` })) },
        { key: "invoiceId", label: "Invoice (optional)", type: "select", hint: "guards shipped qty ≤ invoiced qty (UTech rule)",
          opts: invoices.map((i) => ({ value: i.id, label: `${i.number} · ${i.party.name} · ₹${Number(i.total)}` })) },
        { key: "vehicleNo", label: "Vehicle no", type: "text", placeholder: "MH12 AB 1234" },
        { key: "driverName", label: "Driver name", type: "text", placeholder: "Ramesh Yadav" },
        { key: "driverPhone", label: "Driver phone", type: "text", placeholder: "98XX XXXXXX" },
        { key: "ewayBillNo", label: "E-way bill no", type: "text", placeholder: "from NIC portal" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "qty", label: "Qty to dispatch", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "" }}
    />
  );
}
