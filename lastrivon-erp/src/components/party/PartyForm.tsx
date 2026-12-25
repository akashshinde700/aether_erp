"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, BadgeCheck, Banknote, Building2, CheckCircle2, ClipboardList, Contact, Landmark, Loader2, MapPin,
  NotebookPen, Plus, Search, Trash2, Truck, UserRound,
} from "lucide-react";
import { Button, Input, Select, Textarea, cn } from "@/components/ui";
import {
  BANK_ACCOUNT_TYPES, GST_REG_TYPES, MSME_TYPES, PARTY_CATEGORIES, PARTY_TYPE_OPTIONS, PAYMENT_TERM_SUGGESTIONS,
  STATE_OPTIONS, TDS_SECTIONS, checkGstin, fieldError, requiresGstin, stateName, suggestNickName,
} from "@/lib/partyMaster";
import { contactKey, emptyPartyValues, type PartyContactRow, type PartyFormValues } from "./partyFormValues";
import { ERR_RING, F, FormSection as Section, SectionNav, Toggle, focusField as focusFieldIn, useCtrlS } from "./formKit";

type Props = {
  mode: "create" | "edit";
  partyId?: number;
  initial: PartyFormValues;
  initialContacts: PartyContactRow[];
  salespeople: { id: number; name: string }[];
  backHref: string;
};

type Key = keyof PartyFormValues;
type Errors = Partial<Record<Key | "contacts", string>>;

type SectionId = "basic" | "gst" | "billing" | "shipping" | "bank" | "commercial" | "contacts" | "notes";
const SECTIONS: { id: SectionId; label: string; icon: typeof UserRound }[] = [
  { id: "basic", label: "Basic details", icon: UserRound },
  { id: "gst", label: "GST & compliance", icon: BadgeCheck },
  { id: "billing", label: "Billing address", icon: MapPin },
  { id: "shipping", label: "Shipping address", icon: Truck },
  { id: "bank", label: "Bank details", icon: Landmark },
  { id: "commercial", label: "Credit & terms", icon: Banknote },
  { id: "contacts", label: "Contact persons", icon: Contact },
  { id: "notes", label: "Notes", icon: NotebookPen },
];
const SECTION_OF: Partial<Record<Key | "contacts", SectionId>> = {
  code: "basic", name: "basic", legalName: "basic", nickName: "basic", type: "basic", category: "basic", contactPerson: "basic",
  mobile: "basic", phone: "basic", altPhone: "basic", email: "basic", website: "basic", salespersonId: "basic", isActive: "basic",
  gstRegType: "gst", gstin: "gst", panNo: "gst", tanNo: "gst", cinNo: "gst", msmeType: "gst", udyamNo: "gst", tdsApplicable: "gst",
  tdsSection: "gst", tcsApplicable: "gst", tallyLedgerName: "gst", msebNo: "gst",
  addressLine: "billing", addressLine2: "billing", city: "billing", district: "billing", stateCode: "billing", pincode: "billing", country: "billing",
  shipSameAsBilling: "shipping", shipName: "shipping", shipAddressLine: "shipping", shipAddressLine2: "shipping", shipCity: "shipping",
  shipStateCode: "shipping", shipPincode: "shipping", shipGstin: "shipping",
  bankIfsc: "bank", bankName: "bank", bankBranch: "bank", bankAccountName: "bank", bankAccountNo: "bank", bankAccountNoConfirm: "bank",
  bankAccountType: "bank", upiId: "bank",
  creditLimit: "commercial", creditDays: "commercial", paymentTerms: "commercial", discountPct: "commercial", transporterName: "commercial",
  openingBalance: "commercial", openingBalanceType: "commercial",
  contacts: "contacts", remarks: "notes",
};

const FORMAT_CHECKED: Key[] = [
  "email", "phone", "mobile", "altPhone", "website", "panNo", "tanNo", "cinNo", "udyamNo", "pincode", "shipPincode", "bankIfsc", "bankAccountNo", "upiId",
];
const CODE_RE = /^[A-Z0-9][A-Z0-9/_-]{1,29}$/;
const UNREGISTERED_TYPES = ["UNREGISTERED", "CONSUMER", "OVERSEAS"];

type IfscInfo = { ifsc: string; bank: string; branch: string; city: string; district: string; state: string; address: string };
type GstUsage = { gstin: string; parties: { id: number; code: string; name: string; city: string | null; isActive: boolean }[] };

function numberError(raw: string, label: string, opts: { min?: number; max?: number; integer?: boolean } = {}): string | null {
  if (!raw.trim()) return null;
  const n = Number(raw.replace(/[,\s₹]/g, ""));
  if (!Number.isFinite(n)) return `${label} must be a number`;
  if (opts.integer && !Number.isInteger(n)) return `${label} must be a whole number`;
  if (opts.min !== undefined && n < opts.min) return `${label} cannot be below ${opts.min}`;
  if (opts.max !== undefined && n > opts.max) return `${label} cannot be above ${opts.max}`;
  return null;
}

/** Client-side rules mirroring server/api/parties.ts (the server re-checks everything). */
function validate(v: PartyFormValues, contacts: PartyContactRow[], initial: PartyFormValues, mode: "create" | "edit"): Errors {
  const e: Errors = {};
  if (!v.name.trim()) e.name = "Party name is required";
  const code = v.code.trim().toUpperCase();
  if (code && !CODE_RE.test(code)) e.code = "Use letters, digits, / _ - (2–30 characters)";
  for (const k of FORMAT_CHECKED) {
    const msg = fieldError(k, v[k] as string);
    if (msg) e[k] = msg;
  }
  const gstin = v.gstin.trim().toUpperCase();
  if (gstin) {
    const res = checkGstin(gstin, gstin !== initial.gstin.trim().toUpperCase());
    if (!res.ok) e.gstin = res.error;
    else if (v.panNo.trim() && v.panNo.trim().toUpperCase() !== res.pan) e.panNo = `PAN must match the GSTIN (${res.pan})`;
  }
  if (requiresGstin(v.gstRegType) && !gstin) e.gstin = "GSTIN is required for a registered party — or change the registration type";
  if (UNREGISTERED_TYPES.includes(v.gstRegType) && gstin) e.gstRegType = "A party with a GSTIN must be Regular, Composition or SEZ";
  if (!v.shipSameAsBilling) {
    if (!v.shipAddressLine.trim()) e.shipAddressLine = "Enter the shipping address (or tick 'same as billing')";
    if (!v.shipCity.trim()) e.shipCity = "Enter the shipping city";
    const sg = v.shipGstin.trim().toUpperCase();
    if (sg) {
      const res = checkGstin(sg, sg !== initial.shipGstin.trim().toUpperCase());
      if (!res.ok) e.shipGstin = res.error;
    }
  }
  const acct = v.bankAccountNo.replace(/\s/g, "");
  if (acct && !v.bankIfsc.trim()) e.bankIfsc = "Enter the IFSC code for this account";
  if (!acct && v.bankIfsc.trim()) e.bankAccountNo = "Enter the account number for this IFSC";
  if (acct && !v.bankName.trim()) e.bankName = "Enter the bank name (Look up fills it from the IFSC)";
  if (acct && acct !== v.bankAccountNoConfirm.replace(/\s/g, "")) {
    e.bankAccountNoConfirm = mode === "edit" && acct !== initial.bankAccountNo ? "Re-enter the new account number to confirm it" : "Account numbers do not match";
  }
  if (v.tdsApplicable && !v.tdsSection) e.tdsSection = "Pick the TDS section";
  if (v.udyamNo.trim() && !v.msmeType) e.msmeType = "Pick Micro / Small / Medium for the Udyam number";
  const n1 = numberError(v.creditLimit, "Credit limit", { min: 0 }); if (n1) e.creditLimit = n1;
  const n2 = numberError(v.creditDays, "Credit days", { min: 0, max: 3650, integer: true }); if (n2) e.creditDays = n2;
  const n3 = numberError(v.discountPct, "Discount %", { min: 0, max: 100 }); if (n3) e.discountPct = n3;
  const n4 = numberError(v.openingBalance, "Opening balance", { min: 0 }); if (n4) e.openingBalance = n4;
  contacts.forEach((c, i) => {
    if (e.contacts) return;
    const any = [c.name, c.designation, c.department, c.phone, c.email].some((x) => x.trim());
    if (!any) return;
    if (!c.name.trim()) e.contacts = `Contact ${i + 1}: enter a name`;
    else if (fieldError("email", c.email)) e.contacts = `Contact ${i + 1}: ${fieldError("email", c.email)}`;
    else if (fieldError("phone", c.phone)) e.contacts = `Contact ${i + 1}: ${fieldError("phone", c.phone)}`;
  });
  return e;
}

/* ───────── the form ───────── */

export function PartyForm({ mode, partyId, initial, initialContacts, salespeople, backHref }: Props) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [v, setV] = useState<PartyFormValues>(initial);
  const [contacts, setContacts] = useState<PartyContactRow[]>(initialContacts);
  const [touched, setTouched] = useState<Partial<Record<string, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Errors>({});
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [nickTouched, setNickTouched] = useState(mode === "edit" && Boolean(initial.nickName));
  const [openingTypeTouched, setOpeningTypeTouched] = useState(mode === "edit");
  // New parties: the registration type follows the GSTIN (Regular ⇄ Unregistered) until picked by hand.
  const regTypeAuto = useRef(mode === "create");
  const [gstUsage, setGstUsage] = useState<GstUsage | null>(null);
  const [ifsc, setIfsc] = useState<{ status: "idle" | "loading" | "ok" | "error"; message?: string; info?: IfscInfo; looked?: string }>({ status: "idle" });
  const lastLookup = useRef<{ bank: string; branch: string } | null>(null);

  const errors = useMemo(() => validate(v, contacts, initial, mode), [v, contacts, initial, mode]);
  const shown = (k: Key | "contacts"): string | null => serverErrors[k] ?? ((submitted || touched[k]) ? errors[k] ?? null : null);
  const errorKeys = useMemo(() => {
    const keys = new Set<string>([...Object.keys(errors), ...Object.keys(serverErrors)]);
    return [...keys] as (Key | "contacts")[];
  }, [errors, serverErrors]);
  const sectionErrors = (id: SectionId) => (submitted ? errorKeys.filter((k) => SECTION_OF[k] === id).length : errorKeys.filter((k) => SECTION_OF[k] === id && (touched[k] || serverErrors[k])).length);

  const set = useCallback(<K extends Key>(k: K, val: PartyFormValues[K]) => {
    setV((s) => ({ ...s, [k]: val }));
    setServerErrors((s) => (s[k] ? { ...s, [k]: undefined } : s));
  }, []);
  const touch = (k: string) => setTouched((t) => (t[k] ? t : { ...t, [k]: true }));

  /* derived GSTIN facts */
  const gstinUpper = v.gstin.trim().toUpperCase();
  const gstinCheck = gstinUpper.length === 15 ? checkGstin(gstinUpper, gstinUpper !== initial.gstin.trim().toUpperCase()) : null;
  const gstinValid = Boolean(gstinCheck?.ok);
  const effectiveState = gstinCheck && gstinCheck.ok ? String(gstinCheck.stateCode) : v.stateCode;

  function onGstinChange(raw: string) {
    const g = raw.toUpperCase().replace(/\s/g, "").slice(0, 15);
    setV((s) => {
      const next = { ...s, gstin: g };
      const prevPan = s.gstin.length === 15 ? s.gstin.slice(2, 12).toUpperCase() : "";
      if (g.length === 15) {
        const res = checkGstin(g, g !== initial.gstin.trim().toUpperCase());
        if (res.ok) {
          next.stateCode = String(res.stateCode);
          if (!s.panNo.trim() || s.panNo.trim().toUpperCase() === prevPan) next.panNo = res.pan;
          if (UNREGISTERED_TYPES.includes(s.gstRegType)) next.gstRegType = "REGULAR";
        }
      } else if (!g && regTypeAuto.current && requiresGstin(s.gstRegType)) {
        next.gstRegType = "UNREGISTERED";
        if (prevPan && s.panNo.trim().toUpperCase() === prevPan) next.panNo = "";
      }
      return next;
    });
    setServerErrors((s) => ({ ...s, gstin: undefined, panNo: undefined, stateCode: undefined, gstRegType: undefined }));
  }

  // Duplicate-GSTIN warning (branches may share a GSTIN — this only informs).
  // Only a lookup for the GSTIN currently typed is shown, so an older answer never lingers.
  const gstDupes = gstinValid && gstUsage?.gstin === gstinUpper ? gstUsage : null;
  useEffect(() => {
    if (!gstinValid) return;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const qs = new URLSearchParams({ gstin: gstinUpper, ...(partyId ? { excludeId: String(partyId) } : {}) });
        const res = await fetch(`/api/parties/check-gstin?${qs}`, { signal: ctrl.signal });
        if (!res.ok) return;
        const data = (await res.json()) as GstUsage;
        setGstUsage(data);
      } catch { /* ignore aborted / offline */ }
    }, 350);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [gstinValid, gstinUpper, partyId]);

  function onNameChange(name: string) {
    setV((s) => ({ ...s, name, ...(nickTouched ? {} : { nickName: suggestNickName(name) }) }));
    setServerErrors((s) => ({ ...s, name: undefined }));
  }

  function onTypeChange(type: string) {
    setV((s) => ({
      ...s, type,
      ...(openingTypeTouched ? {} : { openingBalanceType: type === "SUPPLIER" ? "CR" : "DR" }),
      ...(mode === "create" && (s.creditDays === "30" || s.creditDays === "45") ? { creditDays: type === "SUPPLIER" ? "45" : "30" } : {}),
    }));
  }

  const lookupIfsc = useCallback(async (raw?: string) => {
    const code = (raw ?? v.bankIfsc).trim().toUpperCase();
    if (fieldError("bankIfsc", code) || !code) {
      setIfsc({ status: "error", message: "Enter a valid 11-character IFSC first (e.g. SNHG0001234)" });
      return;
    }
    setIfsc({ status: "loading", looked: code });
    try {
      const res = await fetch(`/api/lookup/ifsc/${encodeURIComponent(code)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setIfsc({ status: "error", message: data.error || "Lookup failed", looked: code }); return; }
      const info = data as IfscInfo;
      setV((s) => {
        const prev = lastLookup.current;
        const fillBank = !s.bankName.trim() || (prev && s.bankName === prev.bank);
        const fillBranch = !s.bankBranch.trim() || (prev && s.bankBranch === prev.branch);
        const branch = [info.branch, info.city && info.city !== info.branch ? info.city : ""].filter(Boolean).join(", ");
        lastLookup.current = { bank: info.bank, branch };
        return { ...s, ...(fillBank ? { bankName: info.bank } : {}), ...(fillBranch ? { bankBranch: branch } : {}) };
      });
      setServerErrors((s) => ({ ...s, bankName: undefined, bankIfsc: undefined }));
      setIfsc({ status: "ok", info, looked: code });
    } catch {
      setIfsc({ status: "error", message: "Could not reach the bank lookup — fill the bank name and branch yourself", looked: code });
    }
  }, [v.bankIfsc]);

  /* contacts */
  function updateContact(key: string, patch: Partial<PartyContactRow>) {
    setContacts((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : patch.isPrimary ? { ...r, isPrimary: false } : r)));
    setServerErrors((s) => ({ ...s, contacts: undefined }));
  }
  function addContact() {
    setContacts((rows) => [...rows, { key: contactKey(), name: "", designation: "", department: "", phone: "", email: "", isPrimary: rows.length === 0 }]);
  }
  function removeContact(key: string) {
    setContacts((rows) => {
      const next = rows.filter((r) => r.key !== key);
      if (next.length && !next.some((r) => r.isPrimary)) next[0] = { ...next[0], isPrimary: true };
      return next;
    });
  }

  function copyBillingToShipping() {
    setV((s) => ({
      ...s, shipName: s.shipName || s.name, shipAddressLine: s.addressLine, shipAddressLine2: s.addressLine2, shipCity: s.city,
      shipStateCode: s.stateCode, shipPincode: s.pincode, shipGstin: s.shipGstin || s.gstin,
    }));
  }

  const focusField = (k: string) => focusFieldIn(k, SECTION_OF[k as Key] ?? "basic");

  async function submit(andNew = false) {
    setSubmitted(true);
    setFormError("");
    setNotice("");
    const current = validate(v, contacts, initial, mode);
    const first = Object.keys(current)[0];
    if (first) {
      setFormError(`Please fix ${Object.keys(current).length} field${Object.keys(current).length > 1 ? "s" : ""} before saving.`);
      focusField(first);
      return;
    }
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        ...v,
        code: v.code.trim().toUpperCase(),
        gstin: gstinUpper,
        stateCode: effectiveState || null,
        shipStateCode: v.shipStateCode || null,
        salespersonId: v.salespersonId || null,
        contacts: contacts
          .filter((c) => [c.name, c.designation, c.department, c.phone, c.email].some((x) => x.trim()))
          .map((c) => { const row: Partial<PartyContactRow> = { ...c }; delete row.key; return row; }),
      };
      if (mode === "create" && !payload.code) delete payload.code;
      if (!v.bankAccountNo.trim()) delete payload.bankAccountNoConfirm;
      const res = await fetch(mode === "create" ? "/api/parties" : `/api/parties/${partyId}`, {
        method: mode === "create" ? "POST" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const field = typeof data.field === "string" ? (data.field as Key) : null;
        if (field) {
          setServerErrors({ [field]: data.error || "Invalid value" });
          setFormError(data.error || "Save failed");
          focusField(field);
        } else setFormError(data.error || "Save failed");
        return;
      }
      if (andNew) {
        // Stay on the form, keep the type, start a fresh record.
        setV(emptyPartyValues(v.type));
        setContacts([]);
        setTouched({});
        setSubmitted(false);
        setServerErrors({});
        setNickTouched(false);
        setOpeningTypeTouched(false);
        regTypeAuto.current = true;
        setIfsc({ status: "idle" });
        lastLookup.current = null;
        setNotice(`Saved ${data.code ?? ""} · ${v.name.trim()} — enter the next party.`);
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      router.push(`/parties/${data.id ?? partyId}`);
      router.refresh();
    } catch {
      setFormError("Could not reach the server — check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  // Ctrl/Cmd+S saves from anywhere on the page.
  useCtrlS(useCallback(() => formRef.current?.requestSubmit(), []));

  const totalErrors = submitted ? errorKeys.length : errorKeys.filter((k) => touched[k] || serverErrors[k]).length;
  const isSupplierSide = v.type === "SUPPLIER" || v.type === "BOTH";
  const stateLocked = gstinValid;
  // A valid GSTIN decides the state (its first two digits).

  const input = (k: Key, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => {
    const { className, ...rest } = extra;
    return (
      <Input
        {...rest}
        value={v[k] as string}
        onChange={(e) => set(k, e.target.value as PartyFormValues[typeof k])}
        onBlur={() => touch(k)}
        aria-invalid={Boolean(shown(k))}
        className={cn(className, shown(k) && ERR_RING)}
      />
    );
  };

  return (
    <form ref={formRef} noValidate onSubmit={(e) => { e.preventDefault(); void submit(false); }} className="pb-4">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">{mode === "create" ? "New party" : `Edit ${initial.name}`}</h1>
          <p className="mt-0.5 text-sm text-slate-500">
            {mode === "create" ? "Customer, supplier or both — only the name is mandatory; GSTIN fills the state and PAN for you." : `${initial.code} · update master details, bank, GST and contacts`}
          </p>
        </div>
        <span className="hidden text-xs text-slate-400 sm:block">Press <kbd className="rounded border border-slate-300 bg-slate-50 px-1">Ctrl</kbd>+<kbd className="rounded border border-slate-300 bg-slate-50 px-1">S</kbd> to save</span>
      </div>

      {notice && !formError && (
        <div className="mb-4 flex items-start gap-2 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 ring-1 ring-emerald-200" role="status">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /><span>{notice}</span>
          <button type="button" onClick={() => setNotice("")} className="ml-auto text-xs text-emerald-700 hover:underline">Dismiss</button>
        </div>
      )}
      {formError && (
        <div className="mb-4 flex items-start gap-2 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span>{formError}</span>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[210px_minmax(0,1fr)]">
        {/* section nav */}
        <SectionNav sections={SECTIONS} errorsFor={(id) => sectionErrors(id as SectionId)} footer={
          <div className="mt-3 hidden rounded-xl bg-white p-3 text-xs text-slate-500 shadow-sm ring-1 ring-slate-200 lg:block">
            <div className="font-semibold text-slate-700">{v.name.trim() || "Unnamed party"}</div>
            {v.nickName && <div className="text-slate-400">“{v.nickName}”</div>}
            <div className="mt-1.5 flex flex-wrap gap-1">
              <span className="rounded-full bg-slate-100 px-2 py-0.5">{PARTY_TYPE_OPTIONS.find((o) => o.value === v.type)?.label}</span>
              {v.stateCode && <span className="rounded-full bg-slate-100 px-2 py-0.5">{stateName(Number(v.stateCode))}</span>}
              {gstinValid && <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-700">GSTIN ✓</span>}
            </div>
          </div>
        } />

        <div className="space-y-5">
          {/* ── basic ── */}
          <Section id="basic" title="Basic details" icon={UserRound} errorCount={sectionErrors("basic")}>
            <F label="Name" k="name" required error={shown("name")} hint="As per GST records / registered name" className="sm:col-span-2">
              <Input value={v.name} onChange={(e) => onNameChange(e.target.value)} onBlur={() => touch("name")} autoFocus={mode === "create"}
                placeholder="e.g. Sahyadri Valves Pvt Ltd" aria-invalid={Boolean(shown("name"))} className={shown("name") ? ERR_RING : undefined} />
            </F>
            <F label="Type" k="type" error={shown("type")}>
              <Select value={v.type} onChange={(e) => onTypeChange(e.target.value)}>
                {PARTY_TYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </F>
            <F label="Nick name" k="nickName" error={shown("nickName")} hint="Short name for search and lists — suggested from the name">
              <Input value={v.nickName} onChange={(e) => { setNickTouched(true); set("nickName", e.target.value); }} onBlur={() => touch("nickName")} placeholder="e.g. Sahyadri" />
            </F>
            <F label="Legal name" k="legalName" error={shown("legalName")} hint="Only if the trade name differs from the registered name">
              {input("legalName", { placeholder: "Registered / legal name" })}
            </F>
            <F label="Code" k="code" error={shown("code")} hint={mode === "create" ? "Leave blank to auto-number (C-0001 / S-0001 / B-0001)" : "Unique party code"}>
              <Input value={v.code} onChange={(e) => set("code", e.target.value.toUpperCase())} onBlur={() => touch("code")} placeholder={mode === "create" ? "Auto" : ""} />
            </F>
            <F label="Category" k="category" error={shown("category")}>
              <Select value={v.category} onChange={(e) => set("category", e.target.value)}>
                <option value="">— Not set —</option>
                {PARTY_CATEGORIES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </F>
            <F label="Contact person" k="contactPerson" error={shown("contactPerson")}>
              {input("contactPerson", { placeholder: "Main person to talk to" })}
            </F>
            <F label="Mobile" k="mobile" error={shown("mobile")} hint="Used for calls and WhatsApp reminders">
              {input("mobile", { inputMode: "tel", placeholder: "98220 12345" })}
            </F>
            <F label="Phone" k="phone" error={shown("phone")}>
              {input("phone", { inputMode: "tel", placeholder: "Landline or mobile" })}
            </F>
            <F label="Alt. phone" k="altPhone" error={shown("altPhone")}>
              {input("altPhone", { inputMode: "tel" })}
            </F>
            <F label="Email" k="email" error={shown("email")}>
              {input("email", { type: "email", placeholder: "accounts@example.com" })}
            </F>
            <F label="Website" k="website" error={shown("website")}>
              {input("website", { placeholder: "www.example.com" })}
            </F>
            <F label="Salesperson" k="salespersonId" error={shown("salespersonId")} hint="Account owner for follow-ups">
              <Select value={v.salespersonId} onChange={(e) => set("salespersonId", e.target.value)}>
                <option value="">— Not assigned —</option>
                {salespeople.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </Select>
            </F>
            {mode === "edit" && (
              <div className="flex items-end">
                <Toggle checked={v.isActive} onChange={(b) => set("isActive", b)} label="Active" hint="Inactive parties are hidden from new documents" />
              </div>
            )}
          </Section>

          {/* ── GST & compliance ── */}
          <Section id="gst" title="GST & compliance" icon={BadgeCheck} errorCount={sectionErrors("gst")} subtitle="GSTIN auto-fills state & PAN">
            <F label="Registration type" k="gstRegType" error={shown("gstRegType")}
              hint={requiresGstin(v.gstRegType) ? "GSTIN required" : "No GSTIN for this type"}>
              <Select value={v.gstRegType} onChange={(e) => { regTypeAuto.current = false; set("gstRegType", e.target.value); }}>
                {GST_REG_TYPES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </F>
            <F label="GSTIN" k="gstin" error={shown("gstin")} className="sm:col-span-2"
              hint={gstinValid ? <span className="font-medium text-emerald-600">Valid GSTIN · {stateName(gstinCheck && gstinCheck.ok ? gstinCheck.stateCode : null)} · PAN {gstinUpper.slice(2, 12)}</span> : "15 characters, e.g. 27AAPFU0939F1ZV"}>
              <Input value={v.gstin} onChange={(e) => onGstinChange(e.target.value)} onBlur={() => touch("gstin")} maxLength={15}
                placeholder="27ABCDE1234F1Z0" className={cn("font-mono uppercase tracking-wide", shown("gstin") && ERR_RING)} aria-invalid={Boolean(shown("gstin"))} />
            </F>
            {gstDupes && gstDupes.parties.length > 0 && (
              <div className="sm:col-span-2 lg:col-span-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
                <span className="font-semibold">This GSTIN is already on file:</span>{" "}
                {gstDupes.parties.map((p, i) => (
                  <span key={p.id}>{i > 0 ? ", " : ""}<Link href={`/parties/${p.id}`} target="_blank" className="font-medium underline">{p.code} · {p.name}{p.city ? ` (${p.city})` : ""}</Link>{p.isActive ? "" : " — inactive"}</span>
                ))}
                . That is fine for another branch in the same state; otherwise open the existing party instead of creating a duplicate.
              </div>
            )}
            <F label="PAN" k="panNo" error={shown("panNo")} hint={gstinValid ? "Taken from the GSTIN" : "ABCDE1234F"}>
              {input("panNo", { maxLength: 10, className: "font-mono uppercase", placeholder: "ABCDE1234F" })}
            </F>
            <F label="TAN" k="tanNo" error={shown("tanNo")} hint="For TDS deductors">
              {input("tanNo", { maxLength: 10, className: "font-mono uppercase" })}
            </F>
            <F label="CIN" k="cinNo" error={shown("cinNo")} hint="Company identification number">
              {input("cinNo", { maxLength: 21, className: "font-mono uppercase" })}
            </F>
            <F label="MSME category" k="msmeType" error={shown("msmeType")} hint={isSupplierSide ? "MSME suppliers must be paid within 45 days (MSMED Act)" : undefined}>
              <Select value={v.msmeType} onChange={(e) => set("msmeType", e.target.value)}>
                <option value="">— Not MSME —</option>
                {MSME_TYPES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </F>
            <F label="Udyam registration no." k="udyamNo" error={shown("udyamNo")} hint="UDYAM-MH-26-0012345">
              {input("udyamNo", { className: "font-mono uppercase" })}
            </F>
            <F label="MSEB consumer no." k="msebNo" error={shown("msebNo")} hint="Electricity consumer number, if you bill power-linked jobwork">
              {input("msebNo")}
            </F>
            <div className="space-y-1">
              <Toggle checked={v.tdsApplicable} onChange={(b) => { set("tdsApplicable", b); if (!b) set("tdsSection", ""); }} label="TDS applicable" hint="Deduct TDS on payments to this party" />
              <Toggle checked={v.tcsApplicable} onChange={(b) => set("tcsApplicable", b)} label="TCS applicable" hint="Collect TCS on sales to this party" />
            </div>
            {v.tdsApplicable && (
              <F label="TDS section" k="tdsSection" error={shown("tdsSection")} required>
                <Select value={v.tdsSection} onChange={(e) => set("tdsSection", e.target.value)} onBlur={() => touch("tdsSection")}>
                  <option value="">— Pick section —</option>
                  {TDS_SECTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              </F>
            )}
            <F label="Tally ledger name" k="tallyLedgerName" error={shown("tallyLedgerName")} hint="Only if it differs from the name in Tally">
              {input("tallyLedgerName")}
            </F>
          </Section>

          {/* ── billing ── */}
          <Section id="billing" title="Billing address" icon={MapPin} errorCount={sectionErrors("billing")} subtitle="Printed on invoices and orders">
            <F label="Address" k="addressLine" error={shown("addressLine")} className="sm:col-span-2 lg:col-span-3">
              {input("addressLine", { placeholder: "Plot / building, street" })}
            </F>
            <F label="Address line 2" k="addressLine2" error={shown("addressLine2")} className="sm:col-span-2">
              {input("addressLine2", { placeholder: "Area, landmark" })}
            </F>
            <F label="City" k="city" error={shown("city")}>
              {input("city", { placeholder: "Pune" })}
            </F>
            <F label="District" k="district" error={shown("district")}>
              {input("district")}
            </F>
            <F label="State" k="stateCode" error={shown("stateCode")} hint={stateLocked ? "Set by the GSTIN" : "Decides CGST+SGST vs IGST"}>
              <Select value={effectiveState} disabled={stateLocked} onChange={(e) => set("stateCode", e.target.value)}>
                <option value="">— Pick state —</option>
                {STATE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </F>
            <F label="Pincode" k="pincode" error={shown("pincode")}>
              {input("pincode", { inputMode: "numeric", maxLength: 6, placeholder: "411001" })}
            </F>
            <F label="Country" k="country" error={shown("country")}>
              {input("country")}
            </F>
          </Section>

          {/* ── shipping ── */}
          <Section id="shipping" title="Shipping address" icon={Truck} errorCount={sectionErrors("shipping")}
            actions={!v.shipSameAsBilling ? <Button size="sm" variant="secondary" onClick={copyBillingToShipping}>Copy billing address</Button> : undefined}>
            <div className="sm:col-span-2 lg:col-span-3">
              <Toggle checked={v.shipSameAsBilling} onChange={(b) => set("shipSameAsBilling", b)} label="Same as billing address"
                hint="Untick to deliver to a different site / warehouse (shown as Ship-to / consignee on challans)" />
            </div>
            {!v.shipSameAsBilling && (
              <>
                <F label="Ship-to name" k="shipName" error={shown("shipName")} hint="Consignee, if different">
                  {input("shipName", { placeholder: v.name || "Consignee name" })}
                </F>
                <F label="Ship-to address" k="shipAddressLine" error={shown("shipAddressLine")} required className="sm:col-span-2">
                  {input("shipAddressLine")}
                </F>
                <F label="Ship-to address line 2" k="shipAddressLine2" error={shown("shipAddressLine2")} className="sm:col-span-2">
                  {input("shipAddressLine2")}
                </F>
                <F label="Ship-to city" k="shipCity" error={shown("shipCity")} required>
                  {input("shipCity")}
                </F>
                <F label="Ship-to state" k="shipStateCode" error={shown("shipStateCode")}>
                  <Select value={v.shipStateCode} onChange={(e) => set("shipStateCode", e.target.value)}>
                    <option value="">— Pick state —</option>
                    {STATE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </Select>
                </F>
                <F label="Ship-to pincode" k="shipPincode" error={shown("shipPincode")}>
                  {input("shipPincode", { inputMode: "numeric", maxLength: 6 })}
                </F>
                <F label="Ship-to GSTIN" k="shipGstin" error={shown("shipGstin")} hint="Only if the site has its own GSTIN">
                  {input("shipGstin", { maxLength: 15, className: "font-mono uppercase" })}
                </F>
              </>
            )}
          </Section>

          {/* ── bank ── */}
          <Section id="bank" title="Bank details" icon={Landmark} errorCount={sectionErrors("bank")}
            subtitle={isSupplierSide ? "Used for vendor payments and payment advice" : "Used for refunds"}>
            <F label="IFSC" k="bankIfsc" error={shown("bankIfsc")}
              hint={ifsc.status === "ok" && ifsc.info ? (
                <span className="font-medium text-emerald-600">{ifsc.info.bank} · {ifsc.info.branch}{ifsc.info.city ? `, ${ifsc.info.city}` : ""}</span>
              ) : ifsc.status === "error" ? <span className="text-amber-600">{ifsc.message}</span> : "Look up fills the bank and branch"}>
              <div className="flex gap-2">
                <Input value={v.bankIfsc} maxLength={11} className={cn("font-mono uppercase", shown("bankIfsc") && ERR_RING)}
                  onChange={(e) => { set("bankIfsc", e.target.value.toUpperCase().replace(/\s/g, "")); if (ifsc.status !== "idle") setIfsc({ status: "idle" }); }}
                  onBlur={(e) => {
                    touch("bankIfsc");
                    const code = e.target.value.trim().toUpperCase();
                    if (code && !fieldError("bankIfsc", code) && ifsc.looked !== code) void lookupIfsc(code);
                  }}
                  placeholder="SNHG0001234" aria-invalid={Boolean(shown("bankIfsc"))} />
                <Button variant="secondary" onClick={() => void lookupIfsc()} disabled={ifsc.status === "loading"} title="Look up bank and branch from the IFSC">
                  {ifsc.status === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                  <span className="hidden sm:inline">Look up</span>
                </Button>
              </div>
            </F>
            <F label="Bank name" k="bankName" error={shown("bankName")}>
              {input("bankName", { placeholder: "Sinhagad Bank" })}
            </F>
            <F label="Branch" k="bankBranch" error={shown("bankBranch")}>
              {input("bankBranch")}
            </F>
            <F label="Account holder name" k="bankAccountName" error={shown("bankAccountName")} hint="As per bank records">
              {input("bankAccountName", { placeholder: v.legalName || v.name || "" })}
            </F>
            <F label="Account no." k="bankAccountNo" error={shown("bankAccountNo")}>
              {input("bankAccountNo", { inputMode: "numeric", autoComplete: "off", className: "font-mono" })}
            </F>
            <F label="Confirm account no." k="bankAccountNoConfirm" error={shown("bankAccountNoConfirm")} hint="Type it again to avoid payment to a wrong account">
              <Input value={v.bankAccountNoConfirm} inputMode="numeric" autoComplete="off" className={cn("font-mono", shown("bankAccountNoConfirm") && ERR_RING)}
                onChange={(e) => set("bankAccountNoConfirm", e.target.value)} onBlur={() => touch("bankAccountNoConfirm")}
                onPaste={(e) => e.preventDefault()} aria-invalid={Boolean(shown("bankAccountNoConfirm"))} />
            </F>
            <F label="Account type" k="bankAccountType" error={shown("bankAccountType")}>
              <Select value={v.bankAccountType} onChange={(e) => set("bankAccountType", e.target.value)}>
                <option value="">— Not set —</option>
                {BANK_ACCOUNT_TYPES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </F>
            <F label="UPI ID" k="upiId" error={shown("upiId")}>
              {input("upiId", { placeholder: "name@bank" })}
            </F>
            <p className="self-end text-[11px] text-slate-400 sm:col-span-2 lg:col-span-1">
              Bank lookup sends only the IFSC code to the public RBI branch directory (ifsc.razorpay.com).
            </p>
          </Section>

          {/* ── commercial ── */}
          <Section id="commercial" title="Credit & terms" icon={Banknote} errorCount={sectionErrors("commercial")}>
            <F label="Credit limit (₹)" k="creditLimit" error={shown("creditLimit")} hint="0 or blank = no limit check">
              {input("creditLimit", { inputMode: "decimal", placeholder: "0" })}
            </F>
            <F label="Credit days" k="creditDays" error={shown("creditDays")} hint="Due date = invoice date + credit days">
              {input("creditDays", { inputMode: "numeric" })}
            </F>
            <F label="Discount %" k="discountPct" error={shown("discountPct")} hint="Default trade discount">
              {input("discountPct", { inputMode: "decimal" })}
            </F>
            <F label="Payment terms" k="paymentTerms" error={shown("paymentTerms")} className="sm:col-span-2">
              <Input value={v.paymentTerms} list="party-payment-terms" onChange={(e) => set("paymentTerms", e.target.value)} placeholder="e.g. 50% advance, balance before dispatch" />
              <datalist id="party-payment-terms">{PAYMENT_TERM_SUGGESTIONS.map((t) => <option key={t} value={t} />)}</datalist>
            </F>
            <F label="Transporter" k="transporterName" error={shown("transporterName")} hint="Preferred transporter for dispatch">
              {input("transporterName")}
            </F>
            <F label="Opening balance (₹)" k="openingBalance" error={shown("openingBalance")} hint="Balance carried from the old books">
              {input("openingBalance", { inputMode: "decimal", placeholder: "0" })}
            </F>
            <div className="sm:col-span-2">
              <span className="mb-1 block text-xs font-medium text-slate-600">Opening balance is</span>
              <div className="flex flex-wrap gap-2">
                {[
                  { value: "DR", title: "Dr — party owes us", hint: "receivable (customer dues, supplier advance)" },
                  { value: "CR", title: "Cr — we owe the party", hint: "payable (supplier dues, customer advance)" },
                ].map((o) => (
                  <button key={o.value} type="button" onClick={() => { setOpeningTypeTouched(true); set("openingBalanceType", o.value); }}
                    className={cn("rounded-lg px-3 py-2 text-left text-xs ring-1 transition-colors",
                      v.openingBalanceType === o.value ? "bg-indigo-50 text-indigo-800 ring-indigo-300" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50")}>
                    <span className="block font-semibold">{o.title}</span>
                    <span className="block text-[11px] opacity-80">{o.hint}</span>
                  </button>
                ))}
              </div>
            </div>
          </Section>

          {/* ── contacts ── */}
          <section id="sec-contacts" data-section="contacts" className="scroll-mt-4 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-3">
              <Contact className="h-4 w-4 text-indigo-500" />
              <h2 className="text-sm font-semibold text-slate-800">Contact persons</h2>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{contacts.length}</span>
              <div className="ml-auto"><Button size="sm" variant="secondary" onClick={addContact}><Plus className="h-3.5 w-3.5" />Add contact</Button></div>
            </div>
            {shown("contacts") && <p className="mx-5 mt-3 text-xs font-medium text-rose-600" role="alert">{shown("contacts")}</p>}
            {contacts.length === 0 ? (
              <div className="px-5 py-6 text-center text-sm text-slate-400">
                No contact persons yet — add purchase, accounts or stores contacts so the team knows whom to call.
              </div>
            ) : (
              <div className="overflow-x-auto p-3">
                <table className="w-full min-w-[720px] text-sm">
                  <thead>
                    <tr className="text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      <th className="px-2 py-1.5">Contact name</th><th className="px-2 py-1.5">Designation</th><th className="px-2 py-1.5">Department</th>
                      <th className="px-2 py-1.5">Phone</th><th className="px-2 py-1.5">Email</th><th className="px-2 py-1.5 text-center">Primary</th><th />
                    </tr>
                  </thead>
                  <tbody>
                    {contacts.map((c, i) => (
                      <tr key={c.key} className="align-top">
                        <td className="px-1.5 py-1"><Input aria-label={`Contact ${i + 1} name`} value={c.name} onChange={(e) => updateContact(c.key, { name: e.target.value })} placeholder="Full name" /></td>
                        <td className="px-1.5 py-1"><Input aria-label={`Contact ${i + 1} designation`} value={c.designation} onChange={(e) => updateContact(c.key, { designation: e.target.value })} placeholder="Purchase Manager" /></td>
                        <td className="px-1.5 py-1"><Input aria-label={`Contact ${i + 1} department`} value={c.department} onChange={(e) => updateContact(c.key, { department: e.target.value })} placeholder="Purchase" /></td>
                        <td className="px-1.5 py-1">
                          <Input aria-label={`Contact ${i + 1} phone`} value={c.phone} inputMode="tel" onChange={(e) => updateContact(c.key, { phone: e.target.value })}
                            className={c.phone && fieldError("phone", c.phone) ? ERR_RING : undefined} />
                        </td>
                        <td className="px-1.5 py-1">
                          <Input aria-label={`Contact ${i + 1} email`} value={c.email} type="email" onChange={(e) => updateContact(c.key, { email: e.target.value })}
                            className={c.email && fieldError("email", c.email) ? ERR_RING : undefined} />
                        </td>
                        <td className="px-1.5 py-1 text-center">
                          <input type="radio" name="primary-contact" aria-label={`Contact ${i + 1} is primary`} checked={c.isPrimary}
                            onChange={() => updateContact(c.key, { isPrimary: true })} className="mt-2.5 h-4 w-4 text-indigo-600" />
                        </td>
                        <td className="px-1 py-1">
                          <button type="button" onClick={() => removeContact(c.key)} title="Remove contact"
                            className="mt-1 rounded-md p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"><Trash2 className="h-4 w-4" /></button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* ── notes ── */}
          <section id="sec-notes" data-section="notes" className="scroll-mt-4 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-3">
              <NotebookPen className="h-4 w-4 text-indigo-500" />
              <h2 className="text-sm font-semibold text-slate-800">Notes</h2>
              <span className="text-xs text-slate-400">Internal only — never printed on documents</span>
            </div>
            <div className="p-5">
              <F label="Internal notes" k="remarks" error={shown("remarks")}>
                <Textarea rows={3} value={v.remarks} onChange={(e) => set("remarks", e.target.value)} placeholder="Delivery timings, special instructions, history…" />
              </F>
            </div>
          </section>
        </div>
      </div>

      {/* sticky save bar */}
      <div className="sticky bottom-0 z-20 mt-5 flex flex-wrap items-center gap-3 rounded-xl bg-white/95 px-4 py-3 shadow-lg ring-1 ring-slate-200 backdrop-blur">
        <div className="flex items-center gap-2 text-xs">
          {totalErrors > 0 ? (
            <span className="flex items-center gap-1.5 font-medium text-rose-600"><AlertTriangle className="h-4 w-4" />{totalErrors} field{totalErrors > 1 ? "s" : ""} need attention</span>
          ) : (
            <span className="flex items-center gap-1.5 text-slate-500"><CheckCircle2 className="h-4 w-4 text-emerald-500" />Looks good</span>
          )}
          <span className="hidden text-slate-300 md:inline">|</span>
          <span className="hidden items-center gap-1 text-slate-400 md:flex"><Building2 className="h-3.5 w-3.5" />{v.city || "City not set"}{v.stateCode ? ` · ${stateName(Number(v.stateCode))}` : ""}</span>
          <span className="hidden items-center gap-1 text-slate-400 md:flex"><ClipboardList className="h-3.5 w-3.5" />{contacts.length} contact{contacts.length === 1 ? "" : "s"}</span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="secondary" onClick={() => router.push(backHref)} disabled={busy}>Cancel</Button>
          {mode === "create" && (
            <Button variant="secondary" onClick={() => void submit(true)} disabled={busy}>Save & add another</Button>
          )}
          <Button type="submit" disabled={busy}>{busy ? <><Loader2 className="h-4 w-4 animate-spin" />Saving…</> : mode === "create" ? "Save party" : "Save changes"}</Button>
        </div>
      </div>
    </form>
  );
}
