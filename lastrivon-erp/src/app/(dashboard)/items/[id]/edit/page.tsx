import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { isHsnApprover } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { ItemForm } from "@/components/item/ItemForm";
import { itemToFormValues } from "@/components/item/itemFormValues";
import { vendorOptions } from "@/components/item/vendorOptions";
import { itemMasterOptions } from "@/components/item/masterOptions";
import { STANDARD_GST_RATES } from "@/lib/gst-tally";

export const dynamic = "force-dynamic";

export default async function EditItemPage({ params }: { params: Promise<{ id: string }> }) {
  const me = await requirePageAccess("items", "write");
  const { id } = await params;
  const itemId = posInt(id);
  if (!itemId) notFound();
  // The full row, lot / serial tracking and shelf life included (itemToFormValues carries them).
  const item = await prisma.item.findUnique({ where: { id: itemId } });
  if (!item) notFound();
  const tracked = item.lotTracked || item.serialTracked;
  const [{ categories, uoms }, vendors, moves, openHsn, lotsWithStock, serialsInStock] = await Promise.all([
    itemMasterOptions({ uomId: item.uomId, categoryId: item.categoryId }),
    vendorOptions(item.preferredVendorId),
    prisma.stockLedger.count({ where: { itemId } }),
    prisma.hsnTask.findFirst({ where: { itemId, status: "SUBMITTED" }, select: { hsn: true } }),
    // What still blocks turning tracking off (the lots API refuses while these exist).
    tracked ? prisma.inventoryLot.count({ where: { itemId, qtyAvailable: { gt: 0 } } }) : Promise.resolve(0),
    item.serialTracked ? prisma.serialNumber.count({ where: { itemId, status: "IN_STOCK" } }) : Promise.resolve(0),
  ]);
  return (
    <ItemForm
      mode="edit"
      itemId={item.id}
      initial={itemToFormValues(item as unknown as Record<string, unknown>)}
      categories={categories}
      uoms={uoms}
      vendors={vendors}
      hsnApprover={isHsnApprover({ role: me.role, canApproveHsn: me.canApproveHsn ?? false })}
      pendingHsn={openHsn?.hsn ?? null}
      uomLocked={moves > 0}
      backHref={`/items/${item.id}`}
      canTrack={can(me.role, "lots", "write")}
      trackingInfo={{ lotsWithStock, serialsInStock }}
      gstRates={STANDARD_GST_RATES}
    />
  );
}
