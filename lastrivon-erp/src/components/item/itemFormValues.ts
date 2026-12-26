/**
 * Item form value shapes shared by the item pages (server) and ItemForm (client). Pure.
 */

export const ITEM_TYPE_OPTIONS = [
  { value: "RAW_MATERIAL", label: "Raw material" },
  { value: "SEMI_FINISHED", label: "Semi-finished" },
  { value: "FINISHED", label: "Finished good" },
  { value: "CONSUMABLE", label: "Consumable" },
  { value: "SERVICE", label: "Service" },
] as const;

export function itemTypeLabel(v: string | null | undefined): string {
  return ITEM_TYPE_OPTIONS.find((o) => o.value === v)?.label ?? (v ?? "");
}

/** Types made in-house from a bill of materials. */
export function isManufacturedType(v: string | null | undefined): boolean {
  return v === "FINISHED" || v === "SEMI_FINISHED";
}

export type ItemFormValues = {
  code: string;
  name: string;
  type: string;
  categoryId: string;
  uomId: string;
  description: string;
  isActive: boolean;

  partNo: string;
  drawingNo: string;
  brand: string;
  barcode: string;
  metal: string;
  shape: string;
  size: string;
  weightKg: string;

  hsnCode: string;
  hsnUrgency: string;
  gstRate: string;
  /** Round 6: the user confirmed a GST rate outside the standard slabs (the API refuses one without it). */
  nonStandardGstRate: boolean;

  purchaseRate: string;
  saleRate: string;
  standardCost: string;
  mrp: string;

  minStock: string;
  maxStock: string;
  reorderQty: string;
  leadTimeDays: string;
  rack: string;
  altUom: string;
  altFactor: string;
  qcRequired: boolean;
  preferredVendorId: string;

  /** Lot / serial tracking and shelf life: saved through PUT /api/lots/settings/:itemId (the lots guards), not with the item. */
  lotTracked: boolean;
  serialTracked: boolean;
  shelfLifeDays: string;

  remarks: string;

  /** Round 6 · create only: opening stock posted as an OPENING stock entry with the item. */
  openingQty: string;
  openingWarehouseId: string;
  openingRate: string;
};

export function emptyItemValues(type = "RAW_MATERIAL"): ItemFormValues {
  return {
    code: "", name: "", type: ITEM_TYPE_OPTIONS.some((o) => o.value === type) ? type : "RAW_MATERIAL", categoryId: "", uomId: "",
    description: "", isActive: true,
    partNo: "", drawingNo: "", brand: "", barcode: "", metal: "", shape: "", size: "", weightKg: "",
    hsnCode: "", hsnUrgency: "OPTIONAL", gstRate: "18", nonStandardGstRate: false,
    purchaseRate: "", saleRate: "", standardCost: "", mrp: "",
    minStock: "0", maxStock: "", reorderQty: "", leadTimeDays: "", rack: "", altUom: "", altFactor: "", qcRequired: false,
    preferredVendorId: "",
    lotTracked: false, serialTracked: false, shelfLifeDays: "",
    remarks: "",
    openingQty: "", openingWarehouseId: "", openingRate: "",
  };
}

type Num = { toString(): string } | number | string | null | undefined;

/** Stored item row → form values (decimals as plain strings, null → ""). */
export function itemToFormValues(i: Record<string, unknown>): ItemFormValues {
  const s = (k: string) => (i[k] == null ? "" : String(i[k]));
  const n = (k: string) => {
    const raw = i[k] as Num;
    if (raw == null) return "";
    const v = Number(raw.toString());
    return Number.isFinite(v) ? String(v) : "";
  };
  return {
    code: s("code"), name: s("name"), type: s("type") || "RAW_MATERIAL", categoryId: s("categoryId"), uomId: s("uomId"),
    description: s("description"), isActive: i.isActive !== false,
    partNo: s("partNo"), drawingNo: s("drawingNo"), brand: s("brand"), barcode: s("barcode"), metal: s("metal"), shape: s("shape"),
    size: s("size"), weightKg: n("weightKg"),
    hsnCode: s("hsnCode"), hsnUrgency: "OPTIONAL", gstRate: n("gstRate"), nonStandardGstRate: false,
    purchaseRate: n("purchaseRate"), saleRate: n("saleRate"), standardCost: n("standardCost"), mrp: n("mrp"),
    minStock: n("minStock"), maxStock: n("maxStock"), reorderQty: n("reorderQty"), leadTimeDays: s("leadTimeDays"), rack: s("rack"),
    altUom: s("altUom"), altFactor: n("altFactor"), qcRequired: i.qcRequired === true, preferredVendorId: s("preferredVendorId"),
    lotTracked: i.lotTracked === true, serialTracked: i.serialTracked === true, shelfLifeDays: s("shelfLifeDays"),
    remarks: s("remarks"),
    openingQty: "", openingWarehouseId: "", openingRate: "",
  };
}

/** Round 6: the opening-stock fields (create form only; never sent on an edit). */
export const OPENING_KEYS = ["openingQty", "openingWarehouseId", "openingRate"] as const;

/* ───────── lot / serial tracking (lots API) ───────── */

export const TRACKING_KEYS = ["lotTracked", "serialTracked", "shelfLifeDays"] as const;
export type TrackingKey = (typeof TRACKING_KEYS)[number];
export type TrackingValues = Pick<ItemFormValues, TrackingKey>;
export const SHELF_LIFE_MAX_DAYS = 36500;

export function trackingOf(v: TrackingValues): TrackingValues {
  return { lotTracked: v.lotTracked, serialTracked: v.serialTracked, shelfLifeDays: v.shelfLifeDays.trim() };
}

/** True when the form's tracking differs from what is stored (only then is the lots API called). */
export function trackingChanged(stored: TrackingValues, v: TrackingValues): boolean {
  const a = trackingOf(stored);
  const b = trackingOf(v);
  return a.lotTracked !== b.lotTracked || a.serialTracked !== b.serialTracked || Number(a.shelfLifeDays || 0) !== Number(b.shelfLifeDays || 0)
    || (a.shelfLifeDays === "") !== (b.shelfLifeDays === "");
}

/** Client-side mirror of the lots rules: services are never tracked; shelf life is 1–36500 whole days or blank. */
export function trackingErrors(v: Pick<ItemFormValues, "type" | TrackingKey>): Partial<Record<TrackingKey, string>> {
  const e: Partial<Record<TrackingKey, string>> = {};
  if (v.type === "SERVICE" && (v.lotTracked || v.serialTracked)) e[v.lotTracked ? "lotTracked" : "serialTracked"] = "Services cannot be lot or serial tracked";
  const shelf = v.shelfLifeDays.trim();
  if (shelf && !(/^\d+$/.test(shelf) && Number(shelf) >= 1 && Number(shelf) <= SHELF_LIFE_MAX_DAYS)) {
    e.shelfLifeDays = `Shelf life must be whole days between 1 and ${SHELF_LIFE_MAX_DAYS}, or blank`;
  }
  return e;
}

/** Which tracking field a lots-API error belongs to (shown inline next to it). */
export function trackingErrorField(message: string): TrackingKey {
  if (/^shelfLifeDays|shelf life/i.test(message)) return "shelfLifeDays";
  if (/serial numbers?\b|serial tracking/i.test(message)) return "serialTracked";
  return "lotTracked";
}

/** The item part of the form, as sent to /api/items: the tracking fields go to the lots API instead. */
export function withoutTracking(v: ItemFormValues): Omit<ItemFormValues, TrackingKey> {
  const rest: Partial<ItemFormValues> = { ...v };
  for (const k of TRACKING_KEYS) delete rest[k];
  return rest as Omit<ItemFormValues, TrackingKey>;
}
