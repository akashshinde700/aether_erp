/**
 * Pure rules behind the item 360 page (no React, no Prisma): stock-ledger references → document
 * pages and labels, and the round-2 shortcuts (routing, quality templates, RFQs, vendor prices, lot
 * trace, tracking badges). Unit tested in tests/r2-masters-360.test.ts.
 */
import { isManufacturedType } from "@/components/item/itemFormValues";
import type { Allow } from "@/components/party/party360Data";
import { moduleForPath } from "@/lib/permissions";

/** Stock-ledger reference → document page, for the refTypes whose refId is the document id. */
export const REF_PATH: Readonly<Record<string, string>> = {
  GRN: "/grn", DISPATCH: "/dispatch", DISPATCH_CANCEL: "/dispatch",
  DLC: "/delivery-challans", DLC_CANCEL: "/delivery-challans", DLR: "/delivery-challans", // DLR = goods returned against a challan
  SALES_RETURN: "/sales-returns", PURCHASE_RETURN: "/purchase-returns",
  // Service-call spares: issued (SVC, out) and put back (SVC_RETURN, in); refId is the call id.
  SVC: "/service-calls", SVC_RETURN: "/service-calls",
  // Round 3 reversals and transfers, each written with refId = the document id.
  GRN_CANCEL: "/grn", STOCK_ENTRY_CANCEL: "/stock-entries",
  TRANSFER_OUT: "/stock-transfers", TRANSFER_IN: "/stock-transfers", TRANSFER_CANCEL_OUT: "/stock-transfers", TRANSFER_CANCEL_IN: "/stock-transfers",
};

export const REF_LABEL: Readonly<Record<string, string>> = {
  GRN: "Goods receipt", GRN_RETURN: "GRN return", DISPATCH: "Dispatch", DISPATCH_CANCEL: "Dispatch cancelled", DLC: "Delivery challan",
  DLC_CANCEL: "Challan cancelled", DLR: "Challan return", SALES_RETURN: "Sales return", PURCHASE_RETURN: "Purchase return",
  JOBCARD: "Job card", JOBWORK: "Job work", JOBWORK_IN: "Job work in", JOBWORK_OUT: "Job work out", ISSUE_SLIP_IN: "Issue slip in",
  ISSUE_SLIP_OUT: "Issue slip out", ISSUE_SLIP_RETURN: "Issue return", ISSUE_SLIP_RETURN_OUT: "Issue return out", BAY_CONSUME: "Bay consumption",
  OPENING: "Opening stock", ADJUSTMENT: "Adjustment", PRODUCTION: "Production",
  SVC: "Service call spares", SVC_RETURN: "Service spares returned",
  // Round 3 (acronyms the generic fallback would lower-case, e.g. "Grn cancel", "Qc release in").
  GRN_CANCEL: "GRN cancelled", STOCK_ENTRY_CANCEL: "Stock entry cancelled",
  TRANSFER_OUT: "Transfer out", TRANSFER_IN: "Transfer in", TRANSFER_CANCEL_OUT: "Transfer cancelled (out)", TRANSFER_CANCEL_IN: "Transfer cancelled (in)",
  QC_RELEASE_OUT: "QC release out", QC_RELEASE_IN: "QC release in", QC_REWORK_OUT: "QC rework", QC_SCRAP_OUT: "QC scrap",
  PRODUCTION_CANCEL_OUT: "Production cancelled", PRODUCTION_CANCEL_IN: "Production cancelled (material back)",
};

export function refLabel(t: string): string {
  return REF_LABEL[t] ?? t.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

/** The document behind a stock-ledger row, or null when it has none or the viewer cannot open it. */
export function stockRefHref(refType: string, refId: number | null | undefined, allow: Allow): string | null {
  const path = refId ? REF_PATH[refType] : undefined;
  if (!path) return null;
  const area = moduleForPath(path);
  return area && allow(area) ? `${path}/${refId}` : null;
}

export type ItemLink = { key: string; href: string; label: string };
type ItemLike = { id: number; code: string; type: string; isActive: boolean; lotTracked: boolean; serialTracked: boolean; shelfLifeDays: number | null };

/** Header actions for the round-2 purchase flow: an RFQ for one unit (active items only, as the RFQ form lists them). */
export function itemActionLinks(item: ItemLike, allow: Allow): ItemLink[] {
  const out: ItemLink[] = [];
  if (item.isActive && allow("rfqs", "write")) out.push({ key: "rfq", href: `/rfqs/new?itemId=${item.id}&qty=1`, label: "Request quotation" });
  return out;
}

/** Read-only views of the item in the round-2 modules, each gated by read on its module. */
export function itemRelatedLinks(item: ItemLike, allow: Allow): ItemLink[] {
  const code = encodeURIComponent(item.code);
  const out: ItemLink[] = [];
  if (isManufacturedType(item.type) && allow("routing")) out.push({ key: "routing", href: `/routings/${item.id}`, label: "Routing" });
  if (allow("rfqs")) out.push({ key: "vendor-prices", href: `/vendor-prices?q=${code}`, label: "Vendor prices" });
  if ((item.lotTracked || item.serialTracked) && allow("lots")) out.push({ key: "trace", href: `/lots/trace?item=${code}`, label: "Trace lots" });
  return out;
}

/**
 * Note next to the Routing link, from the item's *active* operations grouped by route (bomId null =
 * the default route the link opens; a bomId = a BOM-specific route). Archived operations are left out,
 * and alternative routes are not added together (that would double count the same work).
 */
export function routingNote(groups: { bomId: number | null; count: number }[]): string {
  const ops = groups.filter((g) => g.bomId === null).reduce((s, g) => s + g.count, 0);
  const bomRoutes = new Set(groups.filter((g) => g.bomId !== null && g.count > 0).map((g) => g.bomId)).size;
  const parts = [
    ops > 0 ? `${ops} operation${ops === 1 ? "" : "s"}` : "",
    bomRoutes > 0 ? `${bomRoutes} BOM route${bomRoutes === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "not set up";
}

/** Lot / serial / shelf-life badges (each opens the tracking settings when the viewer can read lots). */
export function trackingBadges(item: ItemLike, allow: Allow): { key: string; label: string; href: string | null }[] {
  const href = allow("lots") ? "/lots/settings" : null;
  const out: { key: string; label: string; href: string | null }[] = [];
  if (item.lotTracked) out.push({ key: "lot", label: "Lot tracked", href });
  if (item.serialTracked) out.push({ key: "serial", label: "Serial tracked", href });
  if (item.shelfLifeDays) out.push({ key: "shelf", label: `Shelf life ${item.shelfLifeDays} day${item.shelfLifeDays === 1 ? "" : "s"}`, href });
  return out;
}

/**
 * Quality templates scoped to the item or to its category, its own first ("New" needs
 * quality-templates write). As in rankTemplates, every scope a template sets must match: a template
 * of another item in the same category, or of this item under another category, does not apply.
 */
export function qualityTemplateLinks(
  item: { id: number; categoryId: number | null },
  templates: { id: number; code: string; name: string; stage: string; itemId: number | null; categoryId: number | null }[],
  allow: Allow,
): { rows: (ItemLink & { stage: string; scope: "item" | "category" })[]; create: ItemLink | null } {
  const rows = templates
    .filter((t) => t.itemId === item.id || (item.categoryId !== null && t.categoryId === item.categoryId))
    .filter((t) => (t.itemId === null || t.itemId === item.id) && (t.categoryId === null || t.categoryId === item.categoryId))
    .map((t) => ({ key: `qt-${t.id}`, href: `/quality-templates/${t.id}`, label: `${t.code} · ${t.name}`, stage: t.stage, scope: t.itemId === item.id ? "item" as const : "category" as const }))
    .sort((a, b) => (a.scope === b.scope ? a.label.localeCompare(b.label) : a.scope === "item" ? -1 : 1));
  const create = allow("quality-templates", "write") ? { key: "qt-new", href: `/quality-templates/new?itemId=${item.id}`, label: "New quality template" } : null;
  return { rows, create };
}
