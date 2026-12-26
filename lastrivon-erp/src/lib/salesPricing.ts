/**
 * Round 6 · sales pricing: line discounts, header discount, freight / packing charges with their own
 * GST rate, place of supply and supply type for quotations, sales orders and sales invoices.
 *
 * Pure functions only (no database, no Prisma import), so the create forms (client) preview exactly
 * what the server stores. src/lib/tax.ts wraps them with the party / company lookups.
 *
 * Money model of a sales document (quotation, sales order, invoice):
 *   line amount    = qty × rate × (1 − discountPct / 100), exact decimal, half-up to the paisa
 *   subtotal       = Σ line amounts (net of the line discounts)
 *   discount       = the header discount, spread over the lines pro rata before GST
 *   goods taxable  = subtotal − discount
 *   freight / packing: separate charges, each taxed at its own GST rate (0 / 5 / 12 / 18 / 28)
 *   taxable value  = goods taxable + freight + packing
 *   GST            = CGST + SGST (intra-state), IGST (inter-state), or none (zero-rated under LUT)
 *   total          = taxable value + GST (an invoice then adds its round-off)
 * A sales order stores `subtotal` net of the header discount (as it always did); `discount` beside it.
 */

/** GST rates a freight / packing charge can carry. */
export const CHARGE_GST_RATES = [0, 5, 12, 18, 28] as const;
export const DEFAULT_CHARGE_GST_RATE = 18;
/** SAC codes the charges are reported under (GSTR-1 HSN summary, e-invoice service lines). */
export const FREIGHT_SAC = "9965";
export const PACKING_SAC = "9985";

export const SUPPLY_TYPES = ["B2B", "B2C", "SEZWP", "SEZWOP", "EXPWP", "EXPWOP", "DEXP"] as const;
export type SupplyType = (typeof SUPPLY_TYPES)[number];

export const SUPPLY_TYPE_LABELS: Record<SupplyType, string> = {
  B2B: "B2B · registered buyer",
  B2C: "B2C · unregistered buyer / consumer",
  SEZWP: "SEZ · with payment of IGST",
  SEZWOP: "SEZ · without payment (under LUT)",
  EXPWP: "Export · with payment of IGST",
  EXPWOP: "Export · without payment (under LUT)",
  DEXP: "Deemed export",
};

/** Place-of-supply code for exports ("Other country" in GST returns and e-invoices). */
export const EXPORT_POS = 96;

/** How a document is taxed. */
export type TaxMode = "INTRA" | "INTER" | "ZERO";

export function isSupplyType(v: unknown): v is SupplyType {
  return typeof v === "string" && (SUPPLY_TYPES as readonly string[]).includes(v);
}

/** Zero-rated without payment of tax: needs a LUT / bond number, charges no GST. */
export function isLutSupply(t: string | null | undefined): boolean {
  return t === "SEZWOP" || t === "EXPWOP";
}

/** Exports (with or without payment): place of supply is outside India. */
export function isExportSupply(t: string | null | undefined): boolean {
  return t === "EXPWP" || t === "EXPWOP";
}

/** Default supply type from Party.gstRegType: SEZ → SEZWP, OVERSEAS → EXPWP, unregistered / consumer → B2C, else B2B. */
export function defaultSupplyType(gstRegType: string | null | undefined): SupplyType {
  switch ((gstRegType ?? "").toUpperCase()) {
    case "SEZ":
      return "SEZWP";
    case "OVERSEAS":
      return "EXPWP";
    case "UNREGISTERED":
    case "CONSUMER":
      return "B2C";
    default:
      return "B2B";
  }
}

/**
 * Tax mode of a supply: SEZWOP / EXPWOP → zero (LUT); SEZWP / EXPWP → IGST (inter-state by law, IGST
 * Act s.7(5)); otherwise, deemed exports included, IGST when the place of supply is another state than
 * the company's, else CGST + SGST.
 */
export function supplyTaxMode(supplyType: string | null | undefined, posStateCode: number | null | undefined, companyStateCode: number): TaxMode {
  if (isLutSupply(supplyType)) return "ZERO";
  if (supplyType === "SEZWP" || supplyType === "EXPWP") return "INTER";
  const pos = posStateCode ?? companyStateCode;
  return pos === companyStateCode ? "INTRA" : "INTER";
}

/* ───────────────────────── exact decimal money ───────────────────────── */

/** `v` as an integer of 10^-scale units, half-up (exact for decimal input, Prisma Decimal included). */
function scaled(v: unknown, scale: number): bigint {
  let s: string;
  if (v !== null && typeof v === "object") s = String(v);
  else {
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n)) return BigInt(0);
    s = String(n);
    if (/e/i.test(s)) s = n.toFixed(Math.min(20, scale + 8));
  }
  s = s.trim();
  if (!/^-?\d*(\.\d*)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return BigInt(0);
    s = n.toFixed(Math.min(20, scale + 8));
  }
  const neg = s.startsWith("-");
  if (neg) s = s.slice(1);
  const [int, frac = ""] = s.split(".");
  const digits = (frac + "0".repeat(scale + 1)).slice(0, scale + 1);
  const ten = BigInt(10);
  let x = BigInt(int || "0") * ten ** BigInt(scale + 1) + BigInt(digits || "0");
  x = (x + BigInt(5)) / ten;
  return neg ? -x : x;
}

/** Half-up division of non-negative magnitudes, sign kept. */
function divRound(n: bigint, d: bigint): bigint {
  const zero = BigInt(0);
  const neg = n < zero;
  const a = neg ? -n : n;
  const q = (a * BigInt(2) + d) / (d * BigInt(2));
  return neg ? -q : q;
}

/** Clamp a line discount to 0–100 % (non-numbers are 0). */
export function clampDiscountPct(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n >= 100 ? 100 : Math.round(n * 100) / 100;
}

/**
 * Line amount = qty × rate × (1 − discountPct / 100), computed in exact decimals (qty to 3 dp, rate to
 * 2 dp, discount to 2 dp) and rounded half-up to the paisa.
 */
export function lineAmount(qty: unknown, rate: unknown, discountPct: unknown = 0): number {
  const q = scaled(qty, 3);
  const r = scaled(rate, 2);
  const pct = scaled(clampDiscountPct(discountPct), 2);
  const keep = BigInt(10000) - pct;
  // qty·10³ × rate·10² × keep·10⁴ = amount · 10⁹; paise = amount · 10².
  const paise = divRound(q * r * keep, BigInt(10_000_000));
  return Number(paise) / 100;
}

/** Gross value of a line before its discount (qty × rate, to the paisa). */
export function lineGross(qty: unknown, rate: unknown): number {
  return lineAmount(qty, rate, 0);
}

/* ───────────────────────── totals ───────────────────────── */

const r2 = (n: number) => Math.round(n * 100) / 100;

export type PricingLine = { amount: number; gstRate: number };

export type DocCharges = {
  freight?: number | null;
  freightGstRate?: number | null;
  packing?: number | null;
  packingGstRate?: number | null;
};

export type ChargeTax = { cgst: number; sgst: number; igst: number };

/** GST on one charge (rounded to the paisa per head, so a return split reproduces it exactly). */
export function chargeTax(amount: number, rate: number, mode: TaxMode): ChargeTax {
  const a = r2(Math.max(0, Number(amount) || 0));
  const rt = Math.max(0, Number(rate) || 0);
  if (mode === "ZERO" || a <= 0 || rt <= 0) return { cgst: 0, sgst: 0, igst: 0 };
  if (mode === "INTRA") {
    const half = r2((a * rt) / 200);
    return { cgst: half, sgst: half, igst: 0 };
  }
  return { cgst: 0, sgst: 0, igst: r2((a * rt) / 100) };
}

export type DocTotals = {
  /** Σ line amounts (net of line discounts). */
  subtotal: number;
  /** Header discount actually applied (clamped to 0 … subtotal). */
  discount: number;
  freight: number;
  packing: number;
  /** subtotal − discount + freight + packing. */
  taxableValue: number;
  cgst: number;
  sgst: number;
  igst: number;
  /** taxableValue + GST (before an invoice's round-off). */
  total: number;
  /** GST on the charges (part of cgst / sgst / igst). */
  freightTax: ChargeTax;
  packingTax: ChargeTax;
};

/** Charge amount and rate as stored: amount ≥ 0 to the paisa, rate defaults to 18 %. */
export function normalCharges(c: DocCharges | null | undefined) {
  const rate = (v: unknown) => {
    if (v === null || v === undefined || (v as unknown) === "") return DEFAULT_CHARGE_GST_RATE;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_CHARGE_GST_RATE;
  };
  return {
    freight: r2(Math.max(0, Number(c?.freight ?? 0) || 0)),
    freightGstRate: rate(c?.freightGstRate),
    packing: r2(Math.max(0, Number(c?.packing ?? 0) || 0)),
    packingGstRate: rate(c?.packingGstRate),
  };
}

/**
 * Document totals (pure): the header discount is deducted before GST, pro-rated across the lines
 * with the rounding residual on the last positive line (Indian GST valuation); each line is taxed
 * at its rate in the given mode; freight and packing are added with their own GST rate.
 * With no charges this is exactly the round-1 computeTaxTotals.
 */
export function computeDocTotals(lines: PricingLine[], mode: TaxMode, discount = 0, charges?: DocCharges | null): DocTotals {
  const subtotal = r2(lines.reduce((s, l) => s + Number(l.amount || 0), 0));
  const clampedDiscount = r2(Math.min(Math.max(Number(discount || 0), 0), Math.max(subtotal, 0)));
  const taxableTotal = r2(subtotal - clampedDiscount);

  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  let remainingDiscount = clampedDiscount;
  const lastPositiveIdx = lines.reduce((idx, l, i) => (Number(l.amount || 0) > 0 ? i : idx), -1);
  for (let i = 0; i < lines.length; i++) {
    const gross = Number(lines[i].amount || 0);
    let lineDiscount = 0;
    if (subtotal > 0 && clampedDiscount > 0 && gross > 0) {
      lineDiscount = i === lastPositiveIdx ? r2(remainingDiscount) : r2((gross / subtotal) * clampedDiscount);
      remainingDiscount = r2(remainingDiscount - lineDiscount);
    }
    const taxable = Math.max(0, gross - lineDiscount);
    const rate = Number(lines[i].gstRate || 0);
    const tax = mode === "ZERO" ? 0 : (taxable * rate) / 100;
    if (mode === "INTRA") {
      cgst += tax / 2;
      sgst += tax / 2;
    } else {
      igst += tax;
    }
  }
  cgst = r2(cgst);
  sgst = r2(sgst);
  igst = r2(igst);

  const c = normalCharges(charges);
  const freightTax = chargeTax(c.freight, c.freightGstRate, mode);
  const packingTax = chargeTax(c.packing, c.packingGstRate, mode);
  cgst = r2(cgst + freightTax.cgst + packingTax.cgst);
  sgst = r2(sgst + freightTax.sgst + packingTax.sgst);
  igst = r2(igst + freightTax.igst + packingTax.igst);

  const taxableValue = r2(taxableTotal + c.freight + c.packing);
  const total = r2(taxableValue + cgst + sgst + igst);
  return { subtotal, discount: clampedDiscount, freight: c.freight, packing: c.packing, taxableValue, cgst, sgst, igst, total, freightTax, packingTax };
}

/** Round-off that brings `total` to the nearest rupee (half-up), within ±0.50. */
export function nearestRupeeRoundOff(total: number): number {
  const t = r2(Number(total) || 0);
  return r2(Math.round(t) - t);
}

/** Tax mode a stored document was taxed in, read back from its header (for splits of old rows too). */
export function storedTaxMode(doc: { supplyType?: string | null; cgst: unknown; sgst: unknown; igst: unknown }): TaxMode {
  if (isLutSupply(doc.supplyType ?? null)) return "ZERO";
  if (Number(doc.igst) > 0) return "INTER";
  if (Number(doc.cgst) > 0 || Number(doc.sgst) > 0) return "INTRA";
  return "ZERO";
}
