/**
 * Proforma form value shapes and converters (pure; used by the server pages that build the
 * initial values and by the client form). Inputs are kept as strings while editing.
 */

export type ProformaLineValues = {
  key: string;
  itemId: string;
  description: string;
  hsnCode: string;
  qty: string;
  uom: string;
  rate: string;
  discountPct: string;
  gstRate: string;
};

export type AdvanceMode = "NONE" | "PCT" | "AMOUNT";

export type ProformaFormValues = {
  partyId: string;
  date: string;
  validUntil: string;
  customerRef: string;
  placeOfSupplyStateCode: string;
  advanceMode: AdvanceMode;
  advanceRequestedPct: string;
  advanceRequestedAmount: string;
  roundToRupee: boolean;
  paymentInstructions: string;
  terms: string;
  notes: string;
  quotationId: string;
  salesOrderId: string;
  dealId: string;
  lines: ProformaLineValues[];
};

export type ProformaPartyOpt = {
  id: number;
  code: string;
  name: string;
  gstin: string | null;
  stateCode: number | null;
  city: string | null;
  isActive: boolean;
};

export type ProformaItemOpt = {
  id: number;
  code: string;
  name: string;
  hsnCode: string | null;
  uom: string | null;
  gstRate: number;
  rate: number;
  isActive: boolean;
};

/** Linked source documents shown (read only) on the form. */
export type ProformaSourceLinks = {
  quotation: { id: number; number: string } | null;
  salesOrder: { id: number; number: string } | null;
  deal: { id: number; number: string; name: string } | null;
};

let seq = 0;
export function lineKey(): string {
  seq += 1;
  return `l${Date.now().toString(36)}${seq}`;
}

const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export function blankProformaLine(): ProformaLineValues {
  return { key: lineKey(), itemId: "", description: "", hsnCode: "", qty: "1", uom: "", rate: "", discountPct: "", gstRate: "" };
}

export function toLineValues(l: {
  itemId: number | null; description: string; hsnCode: string | null; qty: number; uom: string | null;
  rate: number; discountPct: number; gstRate: number | null;
}, index = 0): ProformaLineValues {
  return {
    key: `p${index}-${l.itemId ?? "x"}`,
    itemId: s(l.itemId),
    description: l.description ?? "",
    hsnCode: s(l.hsnCode),
    qty: s(l.qty),
    uom: s(l.uom),
    rate: s(l.rate),
    discountPct: l.discountPct ? s(l.discountPct) : "",
    gstRate: s(l.gstRate),
  };
}

/** Advance mode of stored values: a percentage wins, then a fixed amount. */
export function advanceModeOf(pct: number | null, amount: number | null): AdvanceMode {
  if (pct !== null && pct > 0) return "PCT";
  if (amount !== null && amount > 0) return "AMOUNT";
  return "NONE";
}

const numOrNull = (v: string) => (v.trim() === "" ? null : Number(v));

/** Form values → API body (POST / PUT /api/proforma-invoices). */
export function proformaBody(v: ProformaFormValues, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    partyId: v.partyId ? Number(v.partyId) : null,
    date: v.date,
    validUntil: v.validUntil,
    customerRef: v.customerRef,
    placeOfSupplyStateCode: v.placeOfSupplyStateCode ? Number(v.placeOfSupplyStateCode) : null,
    advanceMode: v.advanceMode,
    advanceRequestedPct: v.advanceMode === "PCT" ? numOrNull(v.advanceRequestedPct) : null,
    advanceRequestedAmount: v.advanceMode === "AMOUNT" ? numOrNull(v.advanceRequestedAmount) : null,
    roundToRupee: v.roundToRupee,
    paymentInstructions: v.paymentInstructions,
    terms: v.terms,
    notes: v.notes,
    quotationId: v.quotationId ? Number(v.quotationId) : null,
    salesOrderId: v.salesOrderId ? Number(v.salesOrderId) : null,
    dealId: v.dealId ? Number(v.dealId) : null,
    lines: v.lines
      .filter((l) => l.itemId || l.description.trim() || l.rate.trim())
      // HSN / SAC and unit are not sent: the server takes them from the item master.
      .map((l) => ({
        itemId: l.itemId ? Number(l.itemId) : null,
        description: l.description,
        qty: numOrNull(l.qty),
        rate: numOrNull(l.rate),
        discountPct: numOrNull(l.discountPct) ?? 0,
        gstRate: numOrNull(l.gstRate),
      })),
    ...extra,
  };
}
