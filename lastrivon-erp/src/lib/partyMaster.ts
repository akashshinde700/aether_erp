/**
 * Party master: option lists and Indian statutory-ID validators shared by the
 * party form (client) and the parties API (server). Pure functions only.
 */

export const PARTY_CATEGORIES = [
  { value: "OEM", label: "OEM" },
  { value: "DEALER", label: "Dealer" },
  { value: "DISTRIBUTOR", label: "Distributor" },
  { value: "RETAIL", label: "Retail" },
  { value: "PROJECT", label: "Project / EPC" },
  { value: "GOVERNMENT", label: "Government / PSU" },
  { value: "EXPORT", label: "Export" },
  { value: "JOBWORK", label: "Jobwork" },
  { value: "OTHER", label: "Other" },
] as const;

export const GST_REG_TYPES = [
  { value: "REGULAR", label: "Regular" },
  { value: "COMPOSITION", label: "Composition" },
  { value: "UNREGISTERED", label: "Unregistered" },
  { value: "CONSUMER", label: "Consumer (B2C)" },
  { value: "SEZ", label: "SEZ" },
  { value: "OVERSEAS", label: "Overseas / Export" },
] as const;

export const MSME_TYPES = [
  { value: "MICRO", label: "Micro" },
  { value: "SMALL", label: "Small" },
  { value: "MEDIUM", label: "Medium" },
] as const;

export const BANK_ACCOUNT_TYPES = [
  { value: "CURRENT", label: "Current" },
  { value: "SAVINGS", label: "Savings" },
  { value: "CC", label: "Cash credit (CC)" },
  { value: "OD", label: "Overdraft (OD)" },
] as const;

export const TDS_SECTIONS = [
  { value: "194C", label: "194C · Contractors" },
  { value: "194J", label: "194J · Professional / technical fees" },
  { value: "194Q", label: "194Q · Purchase of goods" },
  { value: "194H", label: "194H · Commission / brokerage" },
  { value: "194I", label: "194I · Rent" },
  { value: "194A", label: "194A · Interest" },
] as const;

/** GST state / UT codes (first two digits of a GSTIN). */
export const GST_STATES: Record<number, string> = {
  1: "Jammu & Kashmir", 2: "Himachal Pradesh", 3: "Punjab", 4: "Chandigarh", 5: "Uttarakhand",
  6: "Haryana", 7: "Delhi", 8: "Rajasthan", 9: "Uttar Pradesh", 10: "Bihar", 11: "Sikkim",
  12: "Arunachal Pradesh", 13: "Nagaland", 14: "Manipur", 15: "Mizoram", 16: "Tripura",
  17: "Meghalaya", 18: "Assam", 19: "West Bengal", 20: "Jharkhand", 21: "Odisha",
  22: "Chhattisgarh", 23: "Madhya Pradesh", 24: "Gujarat", 25: "Daman & Diu",
  26: "Dadra & Nagar Haveli and Daman & Diu", 27: "Maharashtra", 29: "Karnataka", 30: "Goa",
  31: "Lakshadweep", 32: "Kerala", 33: "Tamil Nadu", 34: "Puducherry", 35: "Andaman & Nicobar",
  36: "Telangana", 37: "Andhra Pradesh", 38: "Ladakh", 97: "Other Territory", 99: "Centre Jurisdiction",
};

export const STATE_OPTIONS = Object.entries(GST_STATES)
  .map(([code, name]) => ({ value: Number(code), label: `${String(code).padStart(2, "0")} · ${name}` }));

export function stateName(code: number | null | undefined): string {
  if (!code) return "";
  return GST_STATES[code] ?? "";
}

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** 2-digit state + PAN (5 letters, 4 digits, 1 letter) + entity no. + Z (default) + check char. */
export const GSTIN_REGEX = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z][A-Z][0-9A-Z]$/;
export const PAN_REGEX = /^[A-Z]{5}\d{4}[A-Z]$/;
export const TAN_REGEX = /^[A-Z]{4}\d{5}[A-Z]$/;
export const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
export const PINCODE_REGEX = /^[1-9]\d{5}$/;
export const UDYAM_REGEX = /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/;
export const UPI_REGEX = /^[A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9]{1,63}$/;
export const CIN_REGEX = /^[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}$/;
export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** Indian phone: 10-digit mobile (6-9…) or landline with STD code; spaces, dashes and +91 allowed. */
export function isPhone(raw: string): boolean {
  const digits = raw.replace(/[\s\-()]/g, "").replace(/^\+?91/, "").replace(/^0/, "");
  return /^\d{10,11}$/.test(digits);
}

/** GSTIN check character (mod-36 Luhn variant used by GSTN). */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GSTIN_CHARS.indexOf(first14[i]);
    if (v < 0) return "?";
    const prod = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(prod / 36) + (prod % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
}

export type GstinCheck = { ok: true; stateCode: number; pan: string } | { ok: false; error: string };

/**
 * Validate a GSTIN. `verifyChecksum` is skipped for values already on file so that
 * legacy records keep saving; any new or changed GSTIN must pass the check digit.
 */
export function checkGstin(raw: string, verifyChecksum = true): GstinCheck {
  const g = raw.trim().toUpperCase();
  if (!GSTIN_REGEX.test(g)) {
    return { ok: false, error: "GSTIN must be 15 characters: 2-digit state code + PAN + entity number + Z + check digit (e.g. 27AAPFU0939F1ZV)" };
  }
  const stateCode = Number(g.slice(0, 2));
  if (!GST_STATES[stateCode]) return { ok: false, error: `GSTIN state code ${g.slice(0, 2)} is not a valid GST state` };
  if (verifyChecksum && gstinCheckChar(g.slice(0, 14)) !== g[14]) {
    return { ok: false, error: "GSTIN check digit does not match — please re-check the number" };
  }
  return { ok: true, stateCode, pan: g.slice(2, 12) };
}

/** Registration types that must carry a GSTIN (the others must not). */
export const GSTIN_REQUIRED_REG_TYPES = ["REGULAR", "COMPOSITION", "SEZ"] as const;

export function requiresGstin(regType: string | null | undefined): boolean {
  return (GSTIN_REQUIRED_REG_TYPES as readonly string[]).includes(String(regType ?? ""));
}

function labelOf(list: readonly { value: string; label: string }[], value: string | null | undefined): string {
  if (!value) return "";
  return list.find((o) => o.value === value)?.label ?? value;
}
export const gstRegTypeLabel = (v: string | null | undefined) => labelOf(GST_REG_TYPES, v);
export const partyCategoryLabel = (v: string | null | undefined) => labelOf(PARTY_CATEGORIES, v);
export const msmeTypeLabel = (v: string | null | undefined) => labelOf(MSME_TYPES, v);
export const bankAccountTypeLabel = (v: string | null | undefined) => labelOf(BANK_ACCOUNT_TYPES, v);
export const tdsSectionLabel = (v: string | null | undefined) => labelOf(TDS_SECTIONS, v);

export const PARTY_TYPE_OPTIONS = [
  { value: "CUSTOMER", label: "Customer" },
  { value: "SUPPLIER", label: "Supplier" },
  { value: "BOTH", label: "Customer & Supplier" },
] as const;
export const partyTypeLabel = (v: string | null | undefined) => labelOf(PARTY_TYPE_OPTIONS, v);

/** Common payment terms offered as suggestions (free text is still allowed). */
export const PAYMENT_TERM_SUGGESTIONS = [
  "100% advance",
  "50% advance, balance before dispatch",
  "Against delivery",
  "Net 15 days",
  "Net 30 days",
  "Net 45 days",
  "Net 60 days",
  "PDC with order",
] as const;

const LEGAL_SUFFIX = /(?:^|\s)(private|pvt\.?|limited|ltd\.?|llp|l\.l\.p\.?|inc\.?|incorporated|co\.?|company|corporation|corp\.?|opc|&)\s*$/i;

/**
 * Short display/search name from a registered name: drops legal suffixes
 * (Pvt Ltd, Limited, LLP, & Co …) and keeps the first two meaningful words.
 * "Precision Auto Components Pvt Ltd" → "Precision Auto".
 */
export function suggestNickName(name: string): string {
  let s = name.replace(/\s+/g, " ").replace(/[(),]/g, " ").trim();
  for (let i = 0; i < 4 && LEGAL_SUFFIX.test(s); i++) s = s.replace(LEGAL_SUFFIX, "").trim();
  const words = s.split(" ").filter((w) => w && !/^(m\/s\.?|the)$/i.test(w));
  const picked = words.slice(0, 2).join(" ");
  return picked.slice(0, 40);
}

/** Digits for a wa.me link (country code 91 added for 10-digit Indian mobiles); null when unusable. */
export function whatsappNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "").replace(/^0+/, "");
  if (/^[6-9]\d{9}$/.test(digits)) return `91${digits}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return digits;
  return null;
}

/** "27 · Maharashtra" for a GST state code. */
export function stateLabel(code: number | null | undefined): string {
  if (!code) return "";
  const name = GST_STATES[code];
  return name ? `${String(code).padStart(2, "0")} · ${name}` : String(code);
}

/** Client-side hint for the form; mirrors the server rules. Returns null when valid or empty. */
export function fieldError(key: string, raw: unknown): string | null {
  const v = typeof raw === "string" ? raw.trim() : raw == null ? "" : String(raw);
  if (!v) return null;
  const up = v.toUpperCase();
  switch (key) {
    case "gstin":
    case "shipGstin": {
      const r = checkGstin(up);
      return r.ok ? null : r.error;
    }
    case "panNo": return PAN_REGEX.test(up) ? null : "PAN must look like ABCDE1234F";
    case "tanNo": return TAN_REGEX.test(up) ? null : "TAN must look like PNEA12345B";
    case "cinNo": return CIN_REGEX.test(up) ? null : "CIN must be 21 characters (e.g. U28910MH2015PTC123456)";
    case "bankIfsc": return IFSC_REGEX.test(up) ? null : "IFSC must be 11 characters: 4 letters, 0, then 6 letters/digits (e.g. SNHG0001234)";
    case "pincode":
    case "shipPincode": return PINCODE_REGEX.test(v) ? null : "Pincode must be 6 digits";
    case "udyamNo": return UDYAM_REGEX.test(up) ? null : "Udyam number must look like UDYAM-MH-26-0012345";
    case "upiId": return UPI_REGEX.test(v) ? null : "UPI ID must look like name@bank";
    case "email": return EMAIL_REGEX.test(v) ? null : "Enter a valid email address";
    case "phone":
    case "mobile":
    case "altPhone": return isPhone(v) ? null : "Enter a 10-digit mobile or a landline with STD code";
    case "bankAccountNo": return /^\d{6,18}$/.test(v.replace(/\s/g, "")) ? null : "Account number must be 6–18 digits";
    case "website": return /^(https?:\/\/)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(v) ? null : "Enter a valid website (e.g. www.example.com)";
    default: return null;
  }
}
