import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { isHsnApprover } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { ItemForm } from "@/components/item/ItemForm";
import { emptyItemValues } from "@/components/item/itemFormValues";
import { vendorOptions } from "@/components/item/vendorOptions";
import { itemMasterOptions } from "@/components/item/masterOptions";
import { STANDARD_GST_RATES } from "@/lib/gst-tally";

export const dynamic = "force-dynamic";

export default async function NewItemPage({ searchParams }: { searchParams: Promise<{ type?: string }> }) {
  const me = await requirePageAccess("items", "write");
  const { type } = await searchParams;
  const canOpening = can(me.role, "stock-entries", "write");
  const [{ categories, uoms }, vendors, warehouses] = await Promise.all([
    itemMasterOptions(),
    vendorOptions(),
    // Round 6: opening stock is posted as an OPENING stock entry (stock-entries write).
    canOpening
      ? prisma.warehouse.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true } })
      : Promise.resolve([]),
  ]);
  return (
    <ItemForm
      mode="create"
      initial={emptyItemValues(String(type ?? "").toUpperCase())}
      categories={categories}
      uoms={uoms}
      vendors={vendors}
      hsnApprover={isHsnApprover({ role: me.role, canApproveHsn: me.canApproveHsn ?? false })}
      backHref="/items"
      // Lot / serial tracking is saved through the lots API right after the item is created.
      canTrack={can(me.role, "lots", "write")}
      gstRates={STANDARD_GST_RATES}
      warehouses={warehouses}
      canOpening={canOpening}
    />
  );
}
