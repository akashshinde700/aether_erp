import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { DocForm } from "@/components/DocForm";
import { DISCOUNT_COL, chargeFields, discountField, pricingParties, shipToField, termsField, typedNumberField } from "@/components/salesDocFields";
import { manualNumberAllowed } from "@/lib/numbering";
import { pickPrefillParty } from "@/components/party/prefill";

export const dynamic = "force-dynamic";

/** New sales order; `?partyId=` (Party 360) preselects an active customer. */
export default async function NewSalesOrderPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("sales-orders", "write");
  const allowTypedNumber = await manualNumberAllowed("SO", user.role);
  const sp = await searchParams;
  const [parties, items, salespeople, company] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ orderBy: { code: "asc" } }),
    prisma.user.findMany({ where: { isActive: true, role: { not: "VENDOR" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    // Round 6: default order terms and the company's GST state.
    prisma.company.findFirst({ select: { stateCode: true, salesOrderTerms: true } }),
  ]);
  const party = pickPrefillParty(sp.partyId, parties, "customer");
  // The customer PO date and the delivery promise start blank (a date field otherwise defaults to today).
  const defaults: Record<string, string | number> = { customerPoDate: "", deliveryDate: "" };
  if (party) defaults.partyId = party.id;
  return (
    <DocForm
      key={party?.id ?? "new"}
      title="New Sales Order" subtitle="Customer order — starts in draft, then confirm to release for dispatch (the customer's credit limit is checked on confirm)"
      endpoint="/api/sales-orders" successBase="/sales-orders"
      back={party && can(user.role, "parties", "read") ? `/parties/${party.id}` : "/sales-orders"}
      parties={pricingParties(parties)}
      companyState={company?.stateCode ?? 27}
      pricing={{}}
      items={items.map((i) => ({
        id: i.id, code: i.code, name: i.name,
        saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate),
      }))}
      taxMode="gst"
      defaults={defaults}
      headers={[
        ...(allowTypedNumber ? [typedNumberField("Order number")] : []),
        { key: "partyId", label: "Customer", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "customerPoNo", label: "Customer PO no.", type: "text", placeholder: "e.g. PO/2026/0412" },
        { key: "customerPoDate", label: "Customer PO date", type: "date" },
        { key: "deliveryDate", label: "Delivery date", type: "date", hint: "Promised to the customer; can't be before the order date" },
        {
          key: "salespersonId", label: "Salesperson", type: "select",
          hint: "Blank = the customer's salesperson",
          opts: [{ value: "", label: "— From customer master —" }, ...salespeople.map((u) => ({ value: u.id, label: u.name }))],
        },
        shipToField(),
        discountField(),
        ...chargeFields(),
        { key: "notes", label: "Notes", type: "textarea", wide: true },
        termsField(company?.salesOrderTerms),
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "description", label: "Description", kind: "text" },
        { key: "qty", label: "Qty", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
        DISCOUNT_COL,
      ]}
      lineInit={{ itemId: "", description: "", qty: "", rate: "", discountPct: "" }}
    />
  );
}
