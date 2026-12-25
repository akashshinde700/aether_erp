/**
 * Delivery challan (GST Rule 55) vocabulary and pure rules — safe to import from server
 * code, server components and client components alike (no React, no Prisma).
 */

export const DC_TYPES = [
  { value: "RETURNABLE", label: "Returnable" },
  { value: "NON_RETURNABLE", label: "Non-returnable" },
] as const;
export type DcType = (typeof DC_TYPES)[number]["value"];
export const DC_TYPE_KEYS = DC_TYPES.map((t) => t.value) as [DcType, ...DcType[]];

/**
 * `type` is the challan type a purpose implies when the user picks it in the form;
 * `forced` purposes cannot be issued with the other type (see purposeTypeError).
 */
export const DC_PURPOSES = [
  { value: "JOB_WORK", label: "Job work", type: "RETURNABLE", forced: true, hint: "Material sent to a job worker for processing and return (GST s.143)." },
  { value: "REPAIR", label: "Repair / service", type: "RETURNABLE", forced: true, hint: "Goods sent out for repair, calibration or servicing." },
  { value: "APPROVAL", label: "On approval", type: "RETURNABLE", forced: false, hint: "Customer returns what it does not keep; the rest can be billed from the challan." },
  { value: "EXHIBITION", label: "Exhibition / demo", type: "RETURNABLE", forced: false, hint: "Goods for an exhibition, trade fair or demonstration." },
  { value: "SAMPLE", label: "Sample", type: "NON_RETURNABLE", forced: false, hint: "Samples to a customer; can be billed later if the customer pays." },
  { value: "SUPPLY", label: "Supply (bill later)", type: "NON_RETURNABLE", forced: true, hint: "Goods supplied now and invoiced from this challan. Deliveries against a sales order use a Dispatch Challan." },
  { value: "BRANCH_TRANSFER", label: "Branch transfer", type: "NON_RETURNABLE", forced: false, hint: "Own goods moved to another branch / unit under the same GSTIN." },
  { value: "OTHER", label: "Other", type: "RETURNABLE", forced: false, hint: "Any other movement of goods that is not a sale." },
] as const;
export type DcPurpose = (typeof DC_PURPOSES)[number]["value"];
export const DC_PURPOSE_KEYS = DC_PURPOSES.map((p) => p.value) as [DcPurpose, ...DcPurpose[]];

export const DC_STATUS_LABELS: Record<string, string> = {
  DRAFT: "Draft",
  ISSUED: "Issued",
  PARTIALLY_RETURNED: "Partly returned",
  RETURNED: "Returned",
  CLOSED: "Closed",
  INVOICED: "Invoiced",
  CANCELLED: "Cancelled",
};

export const RETURN_CONDITIONS = [
  { value: "OK", label: "OK — good condition" },
  { value: "DAMAGED", label: "Damaged" },
  { value: "REJECTED", label: "Rejected / not usable" },
] as const;
export type ReturnCondition = (typeof RETURN_CONDITIONS)[number]["value"];
export const RETURN_CONDITION_KEYS = RETURN_CONDITIONS.map((c) => c.value) as [ReturnCondition, ...ReturnCondition[]];

export const TRANSPORT_MODES = [
  { value: "ROAD", label: "Road" },
  { value: "RAIL", label: "Rail" },
  { value: "AIR", label: "Air" },
  { value: "SHIP", label: "Ship" },
  { value: "COURIER", label: "Courier" },
  { value: "BY_HAND", label: "By hand" },
] as const;
export const TRANSPORT_MODE_KEYS = TRANSPORT_MODES.map((m) => m.value) as [string, ...string[]];

/** E-way bill is needed for a consignment above this value (CGST Rule 138). */
export const EWAY_BILL_THRESHOLD = 50_000;

export const DEFAULT_RETURNABLE_TERMS =
  "Goods are sent on a returnable basis and remain the property of the consignor. They are to be returned in the same condition by the return date shown on this challan.";
export const DEFAULT_NON_RETURNABLE_TERMS =
  "Goods are sent under this delivery challan; a tax invoice, where applicable, will follow.";

export function purposeLabel(p: string | null | undefined): string {
  return DC_PURPOSES.find((x) => x.value === p)?.label ?? (p ? p.replace(/_/g, " ").toLowerCase() : "-");
}
export function typeLabel(t: string | null | undefined): string {
  return DC_TYPES.find((x) => x.value === t)?.label ?? (t ?? "-");
}
export function dcStatusLabel(s: string): string {
  return DC_STATUS_LABELS[s] ?? s.replace(/_/g, " ").toLowerCase();
}

/** Type a purpose implies (used to preset the form when the purpose changes). */
export function defaultTypeForPurpose(p: string): DcType {
  return (DC_PURPOSES.find((x) => x.value === p)?.type ?? "RETURNABLE") as DcType;
}

/** Job work and repairs always come back; a "supply" never does. Returns an error message or null. */
export function purposeTypeError(type: string, purpose: string): string | null {
  const spec = DC_PURPOSES.find((x) => x.value === purpose);
  if (!spec || !spec.forced || spec.type === type) return null;
  return spec.type === "RETURNABLE"
    ? `A ${spec.label.toLowerCase()} challan must be returnable`
    : `A ${spec.label.toLowerCase()} challan cannot be returnable — use "On approval" for goods the customer may send back`;
}

const n = (v: unknown) => Number(v ?? 0) || 0;
const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** Quantity still with the party on a returnable challan line. */
export function lineOutstanding(line: { qty: unknown; returnedQty: unknown }): number {
  return Math.max(0, round3(n(line.qty) - n(line.returnedQty)));
}

export const OPEN_RETURNABLE_STATUSES = ["ISSUED", "PARTIALLY_RETURNED"] as const;

/** A returnable challan whose goods are still out after the promised return date. */
export function isChallanOverdue(
  dc: { challanType: string; status: string; expectedReturnDate: Date | string | null },
  todayIso: string,
): boolean {
  if (dc.challanType !== "RETURNABLE" || !dc.expectedReturnDate) return false;
  if (!(OPEN_RETURNABLE_STATUSES as readonly string[]).includes(dc.status)) return false;
  const due = typeof dc.expectedReturnDate === "string" ? dc.expectedReturnDate.slice(0, 10) : dc.expectedReturnDate.toISOString().slice(0, 10);
  return due < todayIso;
}

/** Whole days between two YYYY-MM-DD dates (b − a). */
export function daysBetween(aIso: string, bIso: string): number {
  return Math.round((Date.parse(`${bIso}T00:00:00Z`) - Date.parse(`${aIso}T00:00:00Z`)) / 86_400_000);
}

/**
 * Can this challan be billed from the challan itself?
 *  - non-returnable SUPPLY / SAMPLE that has been issued;
 *  - returnable APPROVAL still (partly) with the customer — the unreturned balance is billed.
 */
export function invoiceEligibility(dc: {
  challanType: string; purpose: string; status: string; invoiceId: number | null;
  lines: { qty: unknown; returnedQty: unknown }[];
}): { ok: true } | { ok: false; reason: string } {
  if (dc.invoiceId) return { ok: false, reason: "This challan is already linked to an invoice" };
  if (dc.challanType === "NON_RETURNABLE") {
    if (dc.purpose !== "SUPPLY" && dc.purpose !== "SAMPLE") {
      return { ok: false, reason: "Only supply or sample challans can be billed from the challan" };
    }
    if (dc.status !== "ISSUED") return { ok: false, reason: `Issue the challan before billing it (current: ${dcStatusLabel(dc.status)})` };
    return { ok: true };
  }
  if (dc.purpose !== "APPROVAL") return { ok: false, reason: "Returnable challans can be billed only when sent on approval" };
  if (!(OPEN_RETURNABLE_STATUSES as readonly string[]).includes(dc.status)) {
    return { ok: false, reason: `Nothing left to bill (current: ${dcStatusLabel(dc.status)})` };
  }
  if (!dc.lines.some((l) => lineOutstanding(l) > 0)) return { ok: false, reason: "Every line has been returned — nothing to bill" };
  return { ok: true };
}

export type PartyAddressFields = {
  name: string;
  addressLine?: string | null; addressLine2?: string | null; city?: string | null; district?: string | null;
  pincode?: string | null; stateCode?: number | null;
  shipSameAsBilling?: boolean | null; shipName?: string | null; shipAddressLine?: string | null; shipAddressLine2?: string | null;
  shipCity?: string | null; shipPincode?: string | null; shipStateCode?: number | null;
};

function joinAddress(parts: (string | null | undefined)[]): string {
  return parts.map((p) => (p ?? "").trim()).filter(Boolean).join(", ");
}

/** Consignee block a challan defaults to: the party's shipping address when it has one, else its billing address. */
export function partyShipTo(p: PartyAddressFields): { name: string; address: string; stateCode: number | null } {
  const hasShipping = p.shipSameAsBilling === false && Boolean((p.shipAddressLine ?? "").trim() || (p.shipCity ?? "").trim());
  if (hasShipping) {
    const cityLine = [p.shipCity, p.shipPincode].map((x) => (x ?? "").trim()).filter(Boolean).join(" - ");
    return {
      name: (p.shipName ?? "").trim() || p.name,
      address: joinAddress([p.shipAddressLine, p.shipAddressLine2, cityLine]),
      stateCode: p.shipStateCode ?? p.stateCode ?? null,
    };
  }
  const cityLine = [p.city, p.district && p.district !== p.city ? p.district : null, p.pincode]
    .map((x) => (x ?? "").trim()).filter(Boolean).join(" - ");
  return { name: p.name, address: joinAddress([p.addressLine, p.addressLine2, cityLine]), stateCode: p.stateCode ?? null };
}

/** Steps of the normal lifecycle, for the status stepper. */
export function challanSteps(challanType: string): { key: string; label: string }[] {
  return challanType === "RETURNABLE"
    ? [
        { key: "DRAFT", label: "Draft" },
        { key: "ISSUED", label: "Issued" },
        { key: "PARTIALLY_RETURNED", label: "Partly returned" },
        { key: "RETURNED", label: "Returned" },
        { key: "CLOSED", label: "Closed" },
      ]
    : [
        { key: "DRAFT", label: "Draft" },
        { key: "ISSUED", label: "Issued" },
        { key: "INVOICED", label: "Invoiced / closed" },
      ];
}
