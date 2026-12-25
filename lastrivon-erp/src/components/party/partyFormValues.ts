/**
 * Party form value shapes, shared by the server pages (which build the initial values
 * from the stored row) and the PartyForm client component. Pure — no React, no Prisma.
 */

export type PartyFormValues = {
  code: string;
  name: string;
  legalName: string;
  nickName: string;
  type: string;
  category: string;
  contactPerson: string;
  mobile: string;
  phone: string;
  altPhone: string;
  email: string;
  website: string;
  salespersonId: string;
  isActive: boolean;

  gstRegType: string;
  gstin: string;
  stateCode: string;
  panNo: string;
  tanNo: string;
  cinNo: string;
  msmeType: string;
  udyamNo: string;
  tdsApplicable: boolean;
  tdsSection: string;
  tcsApplicable: boolean;
  tallyLedgerName: string;
  msebNo: string;

  addressLine: string;
  addressLine2: string;
  city: string;
  district: string;
  pincode: string;
  country: string;

  shipSameAsBilling: boolean;
  shipName: string;
  shipAddressLine: string;
  shipAddressLine2: string;
  shipCity: string;
  shipStateCode: string;
  shipPincode: string;
  shipGstin: string;

  bankIfsc: string;
  bankName: string;
  bankBranch: string;
  bankAccountName: string;
  bankAccountNo: string;
  bankAccountNoConfirm: string;
  bankAccountType: string;
  upiId: string;

  creditLimit: string;
  creditDays: string;
  paymentTerms: string;
  discountPct: string;
  transporterName: string;
  openingBalance: string;
  openingBalanceType: string;

  remarks: string;
};

export type PartyContactRow = {
  key: string;
  id?: number;
  name: string;
  designation: string;
  department: string;
  phone: string;
  email: string;
  isPrimary: boolean;
};

export function emptyPartyValues(type: string = "CUSTOMER"): PartyFormValues {
  const t = type === "SUPPLIER" || type === "BOTH" ? type : "CUSTOMER";
  return {
    code: "", name: "", legalName: "", nickName: "", type: t, category: "", contactPerson: "", mobile: "", phone: "",
    altPhone: "", email: "", website: "", salespersonId: "", isActive: true,
    // No GSTIN yet → Unregistered; the form switches to Regular as soon as a valid GSTIN is typed.
    gstRegType: "UNREGISTERED", gstin: "", stateCode: "", panNo: "", tanNo: "", cinNo: "", msmeType: "", udyamNo: "",
    tdsApplicable: false, tdsSection: "", tcsApplicable: false, tallyLedgerName: "", msebNo: "",
    addressLine: "", addressLine2: "", city: "", district: "", pincode: "", country: "India",
    shipSameAsBilling: true, shipName: "", shipAddressLine: "", shipAddressLine2: "", shipCity: "", shipStateCode: "",
    shipPincode: "", shipGstin: "",
    bankIfsc: "", bankName: "", bankBranch: "", bankAccountName: "", bankAccountNo: "", bankAccountNoConfirm: "",
    bankAccountType: "CURRENT", upiId: "",
    creditLimit: "", creditDays: t === "SUPPLIER" ? "45" : "30", paymentTerms: "", discountPct: "", transporterName: "",
    openingBalance: "", openingBalanceType: t === "SUPPLIER" ? "CR" : "DR",
    remarks: "",
  };
}

type Decimalish = { toString(): string } | number | string | null | undefined;

/** Stored party row (any subset of Party columns) → form values. */
export function partyToFormValues(p: Record<string, unknown>): PartyFormValues {
  const s = (k: string) => (p[k] == null ? "" : String(p[k]));
  const n = (k: string) => {
    const raw = p[k] as Decimalish;
    if (raw == null) return "";
    const v = Number(raw.toString());
    return Number.isFinite(v) && v !== 0 ? String(v) : "";
  };
  const b = (k: string, fallback: boolean) => (typeof p[k] === "boolean" ? (p[k] as boolean) : fallback);
  return {
    code: s("code"), name: s("name"), legalName: s("legalName"), nickName: s("nickName"), type: s("type") || "CUSTOMER",
    category: s("category"), contactPerson: s("contactPerson"), mobile: s("mobile"), phone: s("phone"), altPhone: s("altPhone"),
    email: s("email"), website: s("website"), salespersonId: s("salespersonId"), isActive: b("isActive", true),
    gstRegType: s("gstRegType") || (p.gstin ? "REGULAR" : "UNREGISTERED"), gstin: s("gstin"), stateCode: s("stateCode"),
    panNo: s("panNo"), tanNo: s("tanNo"), cinNo: s("cinNo"), msmeType: s("msmeType"), udyamNo: s("udyamNo"),
    tdsApplicable: b("tdsApplicable", false), tdsSection: s("tdsSection"), tcsApplicable: b("tcsApplicable", false),
    tallyLedgerName: s("tallyLedgerName"), msebNo: s("msebNo"),
    addressLine: s("addressLine"), addressLine2: s("addressLine2"), city: s("city"), district: s("district"), pincode: s("pincode"),
    country: s("country") || "India",
    shipSameAsBilling: b("shipSameAsBilling", true), shipName: s("shipName"), shipAddressLine: s("shipAddressLine"),
    shipAddressLine2: s("shipAddressLine2"), shipCity: s("shipCity"), shipStateCode: s("shipStateCode"), shipPincode: s("shipPincode"),
    shipGstin: s("shipGstin"),
    bankIfsc: s("bankIfsc"), bankName: s("bankName"), bankBranch: s("bankBranch"), bankAccountName: s("bankAccountName"),
    bankAccountNo: s("bankAccountNo"), bankAccountNoConfirm: s("bankAccountNo"), bankAccountType: s("bankAccountType"), upiId: s("upiId"),
    creditLimit: n("creditLimit"), creditDays: p.creditDays == null ? "" : String(p.creditDays), paymentTerms: s("paymentTerms"),
    discountPct: n("discountPct"), transporterName: s("transporterName"), openingBalance: n("openingBalance"),
    openingBalanceType: s("openingBalanceType") || "DR",
    remarks: s("remarks"),
  };
}

let contactSeq = 0;
export function contactKey(): string {
  contactSeq += 1;
  return `c${Date.now().toString(36)}${contactSeq}`;
}

export function contactToRow(c: { id: number; name: string; designation?: string | null; department?: string | null; phone?: string | null; email?: string | null; isPrimary?: boolean | null }): PartyContactRow {
  return {
    key: `id${c.id}`, id: c.id, name: c.name, designation: c.designation ?? "", department: c.department ?? "",
    phone: c.phone ?? "", email: c.email ?? "", isPrimary: Boolean(c.isPrimary),
  };
}
