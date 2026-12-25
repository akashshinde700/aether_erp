import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { getControls } from "@/lib/controls";
import { todayISO } from "@/lib/format";
import { pickPrefillParty } from "@/components/party/prefill";
import { PurchaseOrderForm, type PoVendorTerms } from "./PurchaseOrderForm";

export const dynamic = "force-dynamic";

/** Item types that can be bought (FINISHED: bought-out / traded goods). */
const PURCHASABLE = ["RAW_MATERIAL", "CONSUMABLE", "SEMI_FINISHED", "FINISHED"] as const;

/**
 * New purchase order; `?partyId=` (Party 360) preselects an active supplier. Rates default to the
 * supplier's valid last rate on the vendor price list (ItemVendor), else the item's purchase rate.
 */
export default async function NewPurchaseOrderPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("purchase-orders", "write");
  const sp = await searchParams;
  const controls = await getControls();
  const [parties, items, projects, priceRows] = await Promise.all([
    prisma.party.findMany({
      where: { isActive: true, OR: [{ type: "SUPPLIER" }, { type: "BOTH" }] },
      orderBy: { name: "asc" },
      select: { id: true, code: true, name: true, type: true, isActive: true },
    }),
    prisma.item.findMany({
      where: { isActive: true, type: { in: [...PURCHASABLE] } },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, purchaseRate: true, gstRate: true, uom: { select: { code: true } } },
    }),
    prisma.project.findMany({
      // The same rule as assertProjectExecutable: with requireProjectApproval only approved (or
      // already running) projects can take a purchase order.
      where: {
        status: { in: ["PLANNING", "ACTIVE"] }, closedAt: null,
        ...(controls.requireProjectApproval ? { OR: [{ status: "ACTIVE" as const }, { approvedAt: { not: null } }] } : {}),
      },
      orderBy: { code: "asc" },
      take: 300,
      select: { id: true, code: true, name: true },
    }),
    prisma.itemVendor.findMany({
      where: { isActive: true, party: { isActive: true, type: { not: "CUSTOMER" } } },
      take: 5000,
      select: { itemId: true, partyId: true, lastRate: true, lastRefNo: true, moq: true, validUntil: true },
    }),
  ]);
  const party = pickPrefillParty(sp.partyId, parties, "supplier");
  const today = todayISO();
  const vendorTerms: PoVendorTerms = {};
  for (const r of priceRows) {
    const expired = r.validUntil ? r.validUntil.toISOString().slice(0, 10) < today : false;
    const rate = r.lastRate === null ? null : Number(r.lastRate);
    const moq = r.moq === null ? null : Number(r.moq);
    vendorTerms[`${r.itemId}:${r.partyId}`] = {
      rate: !expired && rate !== null && rate > 0 ? rate : null,
      moq: moq !== null && moq > 0 ? moq : null,
      ref: !expired ? r.lastRefNo : null,
    };
  }
  return (
    <PurchaseOrderForm
      key={party?.id ?? "new"}
      parties={parties.map((p) => ({ id: p.id, code: p.code, name: p.name }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate), uom: i.uom?.code ?? null }))}
      projects={projects}
      vendorTerms={vendorTerms}
      defaultPartyId={party?.id ?? null}
      back={party && can(user.role, "parties", "read") ? `/parties/${party.id}` : "/purchase-orders"}
      indentRequired={controls.requireIndentForPo}
    />
  );
}
