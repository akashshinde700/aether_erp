/**
 * Round 6 · sales pricing: DocForm configuration shared by the quotation, sales-order and invoice
 * create pages (server-safe, no React). The server rules live in src/server/api/salesPricing.ts and
 * src/lib/salesPricing.ts; these fields only collect the values.
 */
import type { HeaderField, LineCol, PartyOpt } from "./DocForm";
import { CHARGE_GST_RATES, DEFAULT_CHARGE_GST_RATE, EXPORT_POS, SUPPLY_TYPES, SUPPLY_TYPE_LABELS, lineGross } from "@/lib/salesPricing";
import { fmtMoney } from "@/lib/format";
import { STATE_OPTIONS } from "@/lib/partyMaster";

const RATE_OPTS = CHARGE_GST_RATES.map((r) => ({ value: r, label: `${r}%` }));

/** Header discount (₹, before GST). */
export function discountField(hint = "Spread over the lines before GST"): HeaderField {
  return { key: "discount", label: "Discount (₹)", type: "number", placeholder: "0.00", hint };
}

/** Freight and packing with their own GST rate (default 18 %). */
export function chargeFields(defaults: { freight?: number; packing?: number; freightGstRate?: number; packingGstRate?: number; freightHint?: string } = {}): HeaderField[] {
  return [
    { key: "freight", label: "Freight (₹)", type: "number", placeholder: "0.00", defaultValue: defaults.freight || "", hint: defaults.freightHint },
    { key: "freightGstRate", label: "Freight GST %", type: "select", opts: RATE_OPTS, defaultValue: defaults.freightGstRate ?? DEFAULT_CHARGE_GST_RATE },
    { key: "packing", label: "Packing (₹)", type: "number", placeholder: "0.00", defaultValue: defaults.packing || "" },
    { key: "packingGstRate", label: "Packing GST %", type: "select", opts: RATE_OPTS, defaultValue: defaults.packingGstRate ?? DEFAULT_CHARGE_GST_RATE },
  ];
}

/** Ship-to select (the customer's PartyAddress rows; blank = same as billing). */
export function shipToField(): HeaderField {
  return { key: "shipToAddressId", label: "Ship to", type: "shipTo", hint: "Delivery address; its state is the default place of supply" };
}

/** Invoice supply fields: supply type, place of supply and the LUT / bond number. */
export function supplyFields(): HeaderField[] {
  return [
    {
      key: "supplyType", label: "Supply type", type: "select",
      opts: SUPPLY_TYPES.map((t) => ({ value: t, label: SUPPLY_TYPE_LABELS[t] })),
      hint: "SEZ / export: IGST; under LUT: no GST",
    },
    {
      key: "placeOfSupplyStateCode", label: "Place of supply", type: "select",
      opts: [...STATE_OPTIONS, { value: EXPORT_POS, label: `${EXPORT_POS} · Other country (export)` }],
      hint: "IGST when it differs from the company's state",
    },
    { key: "lutNumber", label: "LUT / bond no.", type: "text", placeholder: "e.g. AD270326000123X", hint: "Needed for a zero-rated supply under LUT" },
  ];
}

/** Terms textarea, prefilled from the company default. */
export function termsField(defaultTerms: string | null | undefined, label = "Terms & conditions"): HeaderField {
  return { key: "terms", label, type: "textarea", wide: true, defaultValue: defaultTerms ?? "", placeholder: "Payment, delivery, warranty …" };
}

/** The Disc % line column. */
export const DISCOUNT_COL: LineCol = { key: "discountPct", label: "Disc %", kind: "number", placeholder: "0" };

/** Parties as DocForm options, with the round-6 pricing defaults (discount %, GST registration type). */
export function pricingParties(parties: { id: number; name: string; stateCode: number | null; discountPct?: unknown; gstRegType?: string | null }[]): PartyOpt[] {
  return parties.map((p) => ({
    id: p.id, name: p.name, stateCode: p.stateCode,
    discountPct: p.discountPct === null || p.discountPct === undefined ? null : Number(p.discountPct),
    gstRegType: p.gstRegType ?? null,
  }));
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Detail-page totals for a priced sales document: TotalsBox's subtotal (gross, before line
 * discounts) and the rows between it and the GST (line discounts, discount, freight, packing,
 * taxable value, round-off). Line amounts are stored net of the line discount only.
 */
export function pricingTotals(
  doc: { discount?: unknown; freight?: unknown; packing?: unknown; roundOff?: unknown },
  lines: { qty: unknown; rate: unknown; amount: unknown }[],
): { subtotal: number; extra: { label: string; value: string }[] } {
  const gross = r2(lines.reduce((s, l) => s + lineGross(l.qty, l.rate), 0));
  const net = r2(lines.reduce((s, l) => s + (Number(l.amount) || 0), 0));
  const lineDisc = r2(gross - net);
  const discount = r2(Number(doc.discount) || 0);
  const freight = r2(Number(doc.freight) || 0);
  const packing = r2(Number(doc.packing) || 0);
  const roundOff = r2(Number(doc.roundOff) || 0);
  const extra: { label: string; value: string }[] = [];
  if (lineDisc > 0) extra.push({ label: "Line discounts", value: `−${fmtMoney(lineDisc)}` });
  if (discount > 0) extra.push({ label: "Discount", value: `−${fmtMoney(discount)}` });
  if (freight > 0) extra.push({ label: "Freight", value: fmtMoney(freight) });
  if (packing > 0) extra.push({ label: "Packing", value: fmtMoney(packing) });
  if (lineDisc > 0 || discount > 0 || freight > 0 || packing > 0) {
    extra.push({ label: "Taxable value", value: fmtMoney(r2(net - discount + freight + packing)) });
  }
  if (roundOff !== 0) extra.push({ label: "Round-off", value: `${roundOff > 0 ? "+" : "−"}${fmtMoney(Math.abs(roundOff))}` });
  return { subtotal: gross, extra };
}

/** "Label · city · state" for a ship-to address row on a detail page. */
export function shipToText(a: { label?: string | null; addressLine?: string | null; city?: string | null; pincode?: string | null; stateCode?: number | null; gstin?: string | null } | null | undefined): string {
  if (!a) return "Same as billing";
  return [a.label, a.addressLine, a.city, a.pincode, a.stateCode ? `State ${String(a.stateCode).padStart(2, "0")}` : null, a.gstin ? `GSTIN ${a.gstin}` : null]
    .filter((x) => x && String(x).trim()).join(" · ");
}

/**
 * Round 6 · number series: a typed document number, offered only when Settings → Number series allows it
 * and the user is an Admin or Manager (lib/numbering.ts manualNumberAllowed). Blank draws from the series.
 */
export function typedNumberField(label: string): HeaderField {
  return { key: "number", label, type: "text", placeholder: "Auto", hint: "Leave blank for the next number in the series (up to 16 letters, digits, / or -)" };
}
