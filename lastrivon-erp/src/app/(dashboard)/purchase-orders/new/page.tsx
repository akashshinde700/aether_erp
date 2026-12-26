import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { manualNumberAllowed } from "@/lib/numbering";
import { pickPrefillParty } from "@/components/party/prefill";
import { PurchaseOrderForm } from "./PurchaseOrderForm";
import { loadPurchaseOrderFormData } from "../_formData";

export const dynamic = "force-dynamic";

/**
 * New purchase order; `?partyId=` (Party 360) preselects an active supplier. Rates default to the
 * supplier's valid last rate on the vendor price list (ItemVendor), else the item's purchase rate;
 * terms default to the company's purchase-order terms.
 */
export default async function NewPurchaseOrderPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("purchase-orders", "write");
  const sp = await searchParams;
  const [data, allowTypedNumber] = await Promise.all([loadPurchaseOrderFormData(), manualNumberAllowed("PO", user.role)]);
  const party = pickPrefillParty(sp.partyId, data.parties, "supplier");
  return (
    <PurchaseOrderForm
      key={party?.id ?? "new"}
      parties={data.parties.map((p) => ({ id: p.id, code: p.code, name: p.name, stateCode: p.stateCode }))}
      items={data.items}
      projects={data.projects}
      vendorTerms={data.vendorTerms}
      defaultPartyId={party?.id ?? null}
      back={party && can(user.role, "parties", "read") ? `/parties/${party.id}` : "/purchase-orders"}
      indentRequired={data.indentRequired}
      companyStateCode={data.companyStateCode}
      defaultTerms={data.defaultTerms}
      allowTypedNumber={allowTypedNumber}
    />
  );
}
