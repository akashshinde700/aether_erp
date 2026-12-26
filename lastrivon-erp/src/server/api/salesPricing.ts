/**
 * Round 6 · sales pricing — request parsing and lookups shared by the quotation / sales-order
 * (salesFlow.ts) and invoice (dispatchBilling.ts) create paths. The money rules themselves are pure
 * (src/lib/salesPricing.ts), so the forms preview the same figures.
 *
 * Body fields (all optional; absent = the document's default, see each create path):
 *   lines[].discountPct      0–100 (line discount %)
 *   discount                 header discount (₹, before GST) — parsed by the callers as before
 *   freight, packing         ≥ 0 (₹)            freightGstRate, packingGstRate  0 / 5 / 12 / 18 / 28
 *   terms                    text (≤ 4000)      — default: Company.quotationTerms / salesOrderTerms / invoiceTerms
 *   shipToAddressId          a PartyAddress of the same customer (null / "" = same as billing)
 *   invoices only: placeOfSupplyStateCode (1–99), supplyType (B2B | B2C | SEZWP | SEZWOP | EXPWP |
 *   EXPWOP | DEXP), lutNumber (required for SEZWOP / EXPWOP), roundToNearest (flag),
 *   creditOverrideReason (direct invoices over the customer's credit limit).
 */
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { HttpError } from "@/lib/api";
import { CHARGE_GST_RATES, DEFAULT_CHARGE_GST_RATE, SUPPLY_TYPES, clampDiscountPct, isLutSupply, type SupplyType } from "@/lib/salesPricing";

const LABEL: Record<string, string> = {
  freight: "Freight",
  freightGstRate: "Freight GST %",
  packing: "Packing",
  packingGstRate: "Packing GST %",
  terms: "Terms",
  shipToAddressId: "Ship to",
  placeOfSupplyStateCode: "Place of supply",
  supplyType: "Supply type",
  lutNumber: "LUT / bond no.",
  creditOverrideReason: "Credit override reason",
  roundToNearest: "Round to nearest ₹",
};

const blank = (v: unknown) => v === null || v === "" || (typeof v === "string" && v.trim() === "");

const amount = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : blank(v) ? 0 : Number(v)))
  .refine((v) => v === undefined || (Number.isFinite(v) && v >= 0 && v <= 1e11), { message: "must be an amount of 0 or more" })
  .transform((v) => (v === undefined ? undefined : Math.round(v * 100) / 100));

const chargeRate = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : blank(v) ? DEFAULT_CHARGE_GST_RATE : Number(v)))
  .refine((v) => v === undefined || (CHARGE_GST_RATES as readonly number[]).includes(v), { message: `must be one of ${CHARGE_GST_RATES.join(" / ")} %` });

const text = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null ? null : String(v).trim() || null))
  .refine((v) => v === undefined || v === null || v.length <= max, { message: `must be at most ${max} characters` });

const optionalId = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    if (blank(v)) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : -1;
  })
  .refine((v) => v !== -1, { message: "is not a valid id" });

const stateCode = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    if (blank(v)) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 1 && n <= 99 ? n : -1;
  })
  .refine((v) => v !== -1, { message: "must be a GST state code (01–99)" });

const supplyType = z.union([z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : blank(v) ? null : String(v).trim().toUpperCase()))
  .refine((v) => v === undefined || v === null || (SUPPLY_TYPES as readonly string[]).includes(v), { message: `must be one of ${SUPPLY_TYPES.join(", ")}` })
  .transform((v) => v as SupplyType | null | undefined);

const flag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => v === true || v === 1 || v === "1" || v === "true" || v === "on" || v === "yes");

const pricingSchema = z.object({
  freight: amount,
  freightGstRate: chargeRate,
  packing: amount,
  packingGstRate: chargeRate,
  terms: text(4000),
  shipToAddressId: optionalId,
});

const invoiceExtraSchema = z.object({
  placeOfSupplyStateCode: stateCode,
  supplyType,
  lutNumber: text(60),
  creditOverrideReason: text(500),
  roundToNearest: flag,
});

export type PricingInput = z.infer<typeof pricingSchema>;
export type InvoiceExtraInput = z.infer<typeof invoiceExtraSchema>;

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body ?? {});
  if (res.success) return res.data;
  const first = res.error.issues[0];
  const key = first?.path?.[0];
  const where = key !== undefined ? `${LABEL[String(key)] ?? String(key)}: ` : "";
  throw new HttpError(`${where}${first?.message ?? "invalid value"}`, 422);
}

/** Charges, terms and ship-to of a quotation / sales-order / invoice body (422 on a bad value). */
export function parsePricing(body: Record<string, unknown>): PricingInput {
  return parse(pricingSchema, body);
}

/** Invoice-only fields: place of supply, supply type, LUT, round-off toggle, credit override reason. */
export function parseInvoiceExtras(body: Record<string, unknown>): InvoiceExtraInput {
  const x = parse(invoiceExtraSchema, body);
  if (x.supplyType && isLutSupply(x.supplyType) && !x.lutNumber) {
    throw new HttpError("LUT / bond no.: a zero-rated supply without payment of IGST (SEZ / export under LUT) needs the LUT or bond number", 422);
  }
  return x;
}

/**
 * A line's discount %: absent (undefined / null / "") → null (the caller's default), else 0–100
 * (422 otherwise, naming the line).
 */
export function lineDiscountPct(raw: unknown, index: number): number | null {
  if (raw === undefined || blank(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(`Line ${index + 1}: discount must be between 0 and 100%`, 422);
  return clampDiscountPct(n);
}

/** Stored charge columns: an absent value falls back to `fallback` (else 0 / 18 %). */
export function chargeColumns(
  p: Partial<Pick<PricingInput, "freight" | "freightGstRate" | "packing" | "packingGstRate">>,
  fallback?: { freight?: unknown; freightGstRate?: unknown; packing?: unknown; packingGstRate?: unknown } | null,
) {
  const n = (v: unknown, d: number) => {
    const x = Number(v);
    return v === undefined || v === null || !Number.isFinite(x) ? d : x;
  };
  return {
    freight: p.freight ?? n(fallback?.freight, 0),
    freightGstRate: p.freightGstRate ?? n(fallback?.freightGstRate, DEFAULT_CHARGE_GST_RATE),
    packing: p.packing ?? n(fallback?.packing, 0),
    packingGstRate: p.packingGstRate ?? n(fallback?.packingGstRate, DEFAULT_CHARGE_GST_RATE),
  };
}

export type ShipTo = { id: number; stateCode: number | null; label: string };

/**
 * The ship-to address to store: undefined → undefined (not given), null → null (same as billing),
 * else an active PartyAddress of `partyId` (422 otherwise). `keepId` (the address the source document
 * already carries, e.g. the order's on an invoice) is accepted even if it was deactivated since.
 */
export async function resolveShipTo(
  db: DbClient,
  partyId: number,
  id: number | null | undefined,
  keepId?: number | null,
): Promise<ShipTo | null | undefined> {
  if (id === undefined || id === null) return id;
  const a = await db.partyAddress.findUnique({ where: { id }, select: { id: true, partyId: true, isActive: true, stateCode: true, label: true } });
  if (!a || a.partyId !== partyId) throw new HttpError("Ship to: the address does not belong to this customer", 422);
  if (!a.isActive && a.id !== keepId) throw new HttpError(`Ship to: address "${a.label}" is inactive — pick another one`, 422);
  return { id: a.id, stateCode: a.stateCode, label: a.label };
}

/** The ship-to of a stored document (null when it has none or the row is gone). */
export async function shipToOf(db: DbClient, id: number | null | undefined): Promise<ShipTo | null> {
  if (!id) return null;
  const a = await db.partyAddress.findUnique({ where: { id }, select: { id: true, stateCode: true, label: true } });
  return a ? { id: a.id, stateCode: a.stateCode, label: a.label } : null;
}

export type TermsKind = "quotationTerms" | "salesOrderTerms" | "invoiceTerms";

/** Terms to store: the body's (null when blanked), else the company's default for the document. */
export async function termsFor(db: DbClient, given: string | null | undefined, kind: TermsKind, fallback?: string | null): Promise<string | null> {
  if (given !== undefined) return given;
  if (fallback) return fallback;
  const company = await db.company.findFirst({ select: { quotationTerms: true, salesOrderTerms: true, invoiceTerms: true } });
  return company?.[kind]?.trim() || null;
}
