import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { isHsnApprover } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { ItemForm } from "@/components/item/ItemForm";
import { emptyItemValues } from "@/components/item/itemFormValues";
import { vendorOptions } from "@/components/item/vendorOptions";

export const dynamic = "force-dynamic";

export default async function NewItemPage({ searchParams }: { searchParams: Promise<{ type?: string }> }) {
  const me = await requirePageAccess("items", "write");
  const { type } = await searchParams;
  const [categories, uoms, vendors] = await Promise.all([
    prisma.itemCategory.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.uom.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
    vendorOptions(),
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
    />
  );
}
