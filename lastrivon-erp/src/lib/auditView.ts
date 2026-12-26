/**
 * Round 3 · A2 auditTrail: display helpers for audit rows, shared by the server viewer page
 * (/settings/audit) and the client <AuditHistory> panel. Pure and client-safe: no Prisma.
 */
import { fmtDate, fmtDateTime } from "./format";

export type AuditFieldChange = { from: unknown; to: unknown };
/** `{ field: { id: label } }`: names of the records that id-valued diff fields point at. */
export type AuditRefs = Record<string, Record<string, string>>;

/** One audit row as GET /audit-log and GET /audit-log/:entity/:id return it. */
export type AuditHistoryRow = {
  id: number;
  /** ISO timestamp. */
  at: string;
  action: string;
  entity: string;
  entityLabel: string;
  entityId: number | null;
  user: { id: number | null; name: string | null; email: string | null };
  /** Client address; only for audit-log readers. */
  ip: string | null;
  details: unknown;
  diff: Record<string, AuditFieldChange> | null;
  truncated: boolean;
  /** The record the row belongs to; historyHref is null for entities without a history mapping. */
  record: { entity: string; id: number; href: string | null; historyHref: string | null } | null;
};

/** Labels of the fields master-data diffs and round-3 actions record (the form labels). */
const FIELD_LABELS: Readonly<Record<string, string>> = {
  code: "Code", name: "Name", type: "Type", legalName: "Legal name", nickName: "Nick name", category: "Category",
  contactPerson: "Contact person", email: "Email", phone: "Phone", mobile: "Mobile", altPhone: "Alternate phone", website: "Website",
  gstRegType: "GST registration", gstin: "GSTIN", stateCode: "GST state code", panNo: "PAN", tanNo: "TAN", cinNo: "CIN",
  msmeType: "MSME category", udyamNo: "Udyam no.", addressLine: "Address", addressLine2: "Address line 2", city: "City",
  district: "District", pincode: "Pincode", country: "Country", shipSameAsBilling: "Ship to billing address", shipName: "Ship-to name",
  shipAddressLine: "Shipping address", shipAddressLine2: "Shipping address line 2", shipCity: "Shipping city",
  shipStateCode: "Shipping state code", shipPincode: "Shipping pincode", shipGstin: "Shipping GSTIN", creditLimit: "Credit limit",
  creditDays: "Credit days", discountPct: "Discount %", paymentTerms: "Payment terms", openingBalance: "Opening balance",
  openingBalanceType: "Opening balance Dr / Cr", transporterName: "Transporter", salespersonId: "Salesperson", bankName: "Bank name",
  bankAccountName: "Account holder", bankAccountNo: "Account number", bankIfsc: "IFSC", bankBranch: "Branch",
  bankAccountType: "Account type", upiId: "UPI id", tdsApplicable: "TDS applicable", tdsSection: "TDS section",
  tcsApplicable: "TCS applicable", msebNo: "MSEB consumer no.", tallyLedgerName: "Tally ledger name", remarks: "Remarks",
  isActive: "Active", contacts: "Contact persons",
  description: "Description", categoryId: "Category", uomId: "Unit", hsnCode: "HSN code", gstRate: "GST %",
  purchaseRate: "Purchase rate", saleRate: "Sale rate", standardCost: "Standard cost", mrp: "MRP", minStock: "Min stock",
  maxStock: "Max stock", reorderQty: "Reorder quantity", leadTimeDays: "Lead time (days)", weightKg: "Weight per piece (kg)",
  metal: "Metal", shape: "Shape", size: "Size", partNo: "Part no.", drawingNo: "Drawing no.", brand: "Brand / make",
  barcode: "Barcode", altUom: "Alternate unit", altFactor: "Alternate unit factor", rack: "Rack / bin", qcRequired: "QC required",
  preferredVendorId: "Preferred vendor", lotTracked: "Lot tracked", serialTracked: "Serial tracked", shelfLifeDays: "Shelf life (days)",
  status: "Status", reason: "Reason", notes: "Notes", qty: "Quantity", amount: "Amount", total: "Total", date: "Date",
  partyId: "Party", itemId: "Item", warehouseId: "Warehouse", departmentId: "Department", managerId: "Manager",
  inChargeId: "In charge", limitAmount: "Approval limit", grant: "Approval right", filters: "Filters", rows: "Rows", capped: "Capped",
  cogs: "COGS", invoiceId: "Invoice", projectId: "Project", salesOrderLineId: "Sales order line", bomId: "BOM", lines: "Lines",
};

/** "creditLimit" → "Credit limit" (known fields use their form label). */
export function fieldLabel(key: string): string {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}

/** "UPDATE" → "Update", "DEMO_LOGIN" → "Demo login", "STATUS:APPROVED" → "Status: approved". */
export function actionLabel(action: string): string {
  return action
    .split(":")
    .map((part, i) => {
      const s = part.replace(/_/g, " ").toLowerCase();
      return i === 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s;
    })
    .join(": ");
}

const ACTION_TONE: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(CREATE|ADD|UPLOAD|OPEN|RAISE|NEW)/, "bg-emerald-50 text-emerald-700 ring-emerald-200"],
  [/^(DELETE|REMOVE|CANCEL|REJECT|VOID|REVERSE|RETIRE)/, "bg-rose-50 text-rose-700 ring-rose-200"],
  [/^(APPROVE|POST|RELEASE|ISSUE|ACCEPT|CONFIRM|COMPLETE|CLOSE|SIGN)/, "bg-indigo-50 text-indigo-700 ring-indigo-200"],
  [/^(LOGIN|DEMO_LOGIN|EXPORT|DOWNLOAD|VENDOR_DOWNLOAD|VIEW)/, "bg-slate-100 text-slate-600 ring-slate-200"],
  [/^(UPDATE|EDIT|CHANGE|STATUS|CONVERT|REVISE|SUBMIT)/, "bg-amber-50 text-amber-800 ring-amber-200"],
];

/** Tailwind classes of an action chip. */
export function actionTone(action: string): string {
  return ACTION_TONE.find(([re]) => re.test(action))?.[1] ?? "bg-slate-100 text-slate-700 ring-slate-200";
}

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** A nested `{ from, to }` member of round-3 details, e.g. `{ from: "SENT", to: "SUPERSEDED", total: { from: 1200, to: 1500 } }`. */
function isChange(v: unknown): v is AuditFieldChange {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 2 && keys.includes("from") && keys.includes("to");
}

/** A JSON object such as one dispatch line (not an array, a Date or another class instance). */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * A stored value as text: "—" for blanks, Yes/No, dates in IST, ids resolved through `refs`. An
 * object reads as "Label: value" pairs ("Item: 19, Quantity: 5, Sales order line id: —"); a list of
 * objects gives one such entry per element, separated by "; ".
 */
export function formatAuditValue(v: unknown, field = "", refs: AuditRefs = {}): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number") {
    const ref = refs[field]?.[String(v)];
    if (ref) return ref;
    return v.toLocaleString("en-IN", { maximumFractionDigits: 4 });
  }
  if (typeof v === "string") {
    if (ISO_TS.test(v)) return v.endsWith("T00:00:00.000Z") ? fmtDate(v) : fmtDateTime(v);
    return v;
  }
  if (Array.isArray(v)) {
    if (!v.length) return "—";
    return v.map((x) => formatAuditValue(x, field, refs)).join(v.some(isPlainObject) ? "; " : "\n");
  }
  if (isChange(v)) return `${formatAuditValue(v.from, field, refs)} → ${formatAuditValue(v.to, field, refs)}`;
  if (isPlainObject(v)) {
    const pairs = Object.entries(v).map(([k, x]) => `${fieldLabel(k)}: ${formatAuditValue(x, k, refs)}`);
    return pairs.length ? pairs.join(", ") : "—";
  }
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Who did it: the user's name, else the e-mail, else "System". */
export function auditActor(row: Pick<AuditHistoryRow, "user">): string {
  return row.user.name ?? row.user.email ?? "System";
}

/** Short text of the changed fields, e.g. "City, Credit limit +2 more". */
export function changedFieldsSummary(diff: Record<string, AuditFieldChange> | null, max = 3): string {
  const fields = diff ? Object.keys(diff) : [];
  if (!fields.length) return "";
  return `${fields.slice(0, max).map(fieldLabel).join(", ")}${fields.length > max ? ` +${fields.length - max} more` : ""}`;
}
