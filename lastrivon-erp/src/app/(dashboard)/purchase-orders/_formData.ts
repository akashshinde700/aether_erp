import { prisma } from "@/lib/db";
import { getControls } from "@/lib/controls";
import { todayISO } from "@/lib/format";
import type { PoItemOpt, PoPartyOpt, PoProjectOpt, PoVendorTerms } from "./new/PurchaseOrderForm";

/** Item types that can be bought (FINISHED: bought-out / traded goods). */
const PURCHASABLE = ["RAW_MATERIAL", "CONSUMABLE", "SEMI_FINISHED", "FINISHED"] as const;

export type PoFormData = {
  parties: (PoPartyOpt & { type: string; isActive: boolean })[];
  items: PoItemOpt[];
  projects: PoProjectOpt[];
  vendorTerms: PoVendorTerms;
  companyStateCode: number;
  defaultTerms: string;
  indentRequired: boolean;
};

/**
 * Options for the purchase-order form (new / edit / amend): active suppliers, purchasable items,
 * projects that can take a PO, the vendor price list and the company's state and default terms.
 * `keep` adds the supplier, items and project an existing PO already uses, even when they would no
 * longer be offered (an inactive supplier or item, a project that moved on).
 */
export async function loadPurchaseOrderFormData(keep: { partyId?: number; itemIds?: number[]; projectId?: number | null } = {}): Promise<PoFormData> {
  const controls = await getControls();
  const keepItems = [...new Set(keep.itemIds ?? [])];
  const [parties, items, projects, priceRows, company] = await Promise.all([
    prisma.party.findMany({
      where: { OR: [{ isActive: true, type: { in: ["SUPPLIER", "BOTH"] } }, ...(keep.partyId ? [{ id: keep.partyId }] : [])] },
      orderBy: { name: "asc" },
      select: { id: true, code: true, name: true, type: true, isActive: true, stateCode: true },
    }),
    prisma.item.findMany({
      where: { OR: [{ isActive: true, type: { in: [...PURCHASABLE] } }, ...(keepItems.length ? [{ id: { in: keepItems } }] : [])] },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, purchaseRate: true, gstRate: true, uom: { select: { code: true } } },
    }),
    prisma.project.findMany({
      // The same rule as assertProjectExecutable: with requireProjectApproval only approved (or
      // already running) projects can take a purchase order.
      where: {
        OR: [
          {
            status: { in: ["PLANNING", "ACTIVE"] }, closedAt: null,
            ...(controls.requireProjectApproval ? { OR: [{ status: "ACTIVE" as const }, { approvedAt: { not: null } }] } : {}),
          },
          ...(keep.projectId ? [{ id: keep.projectId }] : []),
        ],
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
    prisma.company.findFirst({ orderBy: { id: "asc" }, select: { stateCode: true, purchaseOrderTerms: true } }),
  ]);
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
  return {
    parties: parties.map((p) => ({ id: p.id, code: p.code, name: p.name, type: p.type, isActive: p.isActive, stateCode: p.stateCode })),
    items: items.map((i) => ({ id: i.id, code: i.code, name: i.name, purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate), uom: i.uom?.code ?? null })),
    projects,
    vendorTerms,
    companyStateCode: company?.stateCode ?? 27,
    defaultTerms: company?.purchaseOrderTerms ?? "",
    indentRequired: controls.requireIndentForPo,
  };
}
