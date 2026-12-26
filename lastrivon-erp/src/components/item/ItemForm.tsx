"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, Boxes, CheckCircle2, IndianRupee, Loader2, NotebookPen, Package, Receipt, ScanBarcode, Tags, Truck,
} from "lucide-react";
import { Button, Input, Select, Textarea, cn } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { ERR_RING, F, FormSection, SectionNav, Toggle, focusField, useCtrlS } from "@/components/party/formKit";
import {
  ITEM_TYPE_OPTIONS, OPENING_KEYS, TRACKING_KEYS, emptyItemValues, trackingChanged, trackingErrorField, trackingErrors, trackingOf, withoutTracking,
  type ItemFormValues, type TrackingValues,
} from "./itemFormValues";

type Key = keyof ItemFormValues;
type Errors = Partial<Record<Key, string>>;

const SECTIONS = [
  { id: "basic", label: "Basic details", icon: Package },
  { id: "spec", label: "Specification", icon: ScanBarcode },
  { id: "tax", label: "HSN & GST", icon: Receipt },
  { id: "price", label: "Rates & cost", icon: IndianRupee },
  { id: "stock", label: "Stock & reorder", icon: Boxes },
  { id: "tracking", label: "Lots & serials", icon: Tags },
  { id: "purchase", label: "Purchase & QC", icon: Truck },
  { id: "notes", label: "Notes", icon: NotebookPen },
];
const SECTION_OF: Partial<Record<Key, string>> = {
  code: "basic", name: "basic", type: "basic", categoryId: "basic", uomId: "basic", description: "basic", isActive: "basic",
  partNo: "spec", drawingNo: "spec", brand: "spec", barcode: "spec", metal: "spec", shape: "spec", size: "spec", weightKg: "spec",
  hsnCode: "tax", hsnUrgency: "tax", gstRate: "tax", nonStandardGstRate: "tax",
  purchaseRate: "price", saleRate: "price", standardCost: "price", mrp: "price",
  minStock: "stock", maxStock: "stock", reorderQty: "stock", rack: "stock", altUom: "stock", altFactor: "stock",
  openingQty: "stock", openingWarehouseId: "stock", openingRate: "stock",
  lotTracked: "tracking", serialTracked: "tracking", shelfLifeDays: "tracking",
  leadTimeDays: "purchase", qcRequired: "purchase", preferredVendorId: "purchase",
  remarks: "notes",
};
const CODE_RE = /^[A-Z0-9][A-Z0-9/_.-]{1,39}$/;
/** Select value of the "other rate" choice in the GST picker. */
const GST_OTHER = "other";
const NUMERIC: [Key, string, { max?: number; integer?: boolean }][] = [
  ["gstRate", "GST %", { max: 100 }], ["purchaseRate", "Purchase rate", {}], ["saleRate", "Sale rate", {}], ["standardCost", "Standard cost", {}],
  ["mrp", "MRP", {}], ["minStock", "Min stock", {}], ["maxStock", "Max stock", {}], ["reorderQty", "Reorder quantity", {}],
  ["weightKg", "Weight per piece", {}], ["altFactor", "Alternate unit factor", {}], ["leadTimeDays", "Lead time", { max: 3650, integer: true }],
  ["openingQty", "Opening quantity", {}], ["openingRate", "Opening rate", {}],
];

function num(raw: string): number | null {
  if (!raw.trim()) return null;
  const n = Number(raw.replace(/[,\s₹]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

/** True when `raw` (a GST % typed or picked) is one of the standard rates. */
function isStandardRate(raw: string, rates: readonly number[]): boolean {
  const n = num(raw);
  return n !== null && !Number.isNaN(n) && rates.some((r) => Math.abs(r - n) < 0.005);
}

type Rules = { rates: readonly number[]; initialGst: string; opening: boolean };

function validate(v: ItemFormValues, mode: "create" | "edit", initialHsn: string, canTrack: boolean, rules: Rules): Errors {
  const e: Errors = {};
  if (!v.name.trim()) e.name = "Item name is required";
  const code = v.code.trim().toUpperCase();
  if (code && !CODE_RE.test(code)) e.code = "Use letters, digits and / _ . - (2–40 characters)";
  if (mode === "edit" && !code) e.code = "Item code cannot be blank";
  const hsn = v.hsnCode.trim();
  if (hsn && hsn !== initialHsn && !/^\d{4,8}$/.test(hsn)) e.hsnCode = "HSN code must be 4–8 digits";
  for (const [k, label, o] of NUMERIC) {
    const n = num(v[k] as string);
    if (n === null) continue;
    if (Number.isNaN(n)) e[k] = `${label} must be a number`;
    else if (n < 0) e[k] = `${label} cannot be negative`;
    else if (o.max !== undefined && n > o.max) e[k] = `${label} cannot be above ${o.max}`;
    else if (o.integer && !Number.isInteger(n)) e[k] = `${label} must be a whole number`;
  }
  const min = num(v.minStock) ?? 0;
  const max = num(v.maxStock);
  if (!e.maxStock && max !== null && max > 0 && max < min) e.maxStock = "Max stock cannot be below min stock";
  if (v.altUom.trim() && !v.altFactor.trim()) e.altFactor = "How many alternate units make one stock unit?";
  if (!v.altUom.trim() && v.altFactor.trim()) e.altUom = "Enter the alternate unit for this factor";
  if (!e.altFactor && v.altFactor.trim() && num(v.altFactor) === 0) e.altFactor = "Factor must be more than 0";
  if (v.barcode.trim() && /\s/.test(v.barcode.trim())) e.barcode = "Barcode cannot contain spaces";
  if (canTrack) Object.assign(e, trackingErrors(v));
  // Round 6: a rate outside the GST slabs must be confirmed (a legacy rate kept unchanged on edit is fine).
  const gstUnchanged = mode === "edit" && num(v.gstRate) === num(rules.initialGst);
  if (!e.gstRate && v.gstRate.trim() && !isStandardRate(v.gstRate, rules.rates) && !gstUnchanged && !v.nonStandardGstRate) {
    e.nonStandardGstRate = "Not a standard GST rate — tick the box to confirm it";
  }
  if (rules.opening && mode === "create") {
    const q = num(v.openingQty);
    if (!e.openingQty && q !== null && q > 0 && !v.openingWarehouseId) e.openingWarehouseId = "Pick the warehouse that holds the opening stock";
    if (v.type === "SERVICE" && q !== null && q > 0) e.openingQty = "Services hold no stock";
  }
  return e;
}

/** Checkbox row like formKit's Toggle, which can also be read-only and carry an inline error. */
function CheckToggle({ k, checked, onChange, label, hint, disabled, error }: {
  k: Key; checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean; error?: string | null;
}) {
  return (
    <label id={`pf-wrap-${k}`} className={cn("flex items-start gap-2.5 rounded-lg px-1 py-1.5", disabled ? "cursor-not-allowed opacity-70" : "cursor-pointer")}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-invalid={Boolean(error)}
        className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
      <span>
        <span className="block text-sm font-medium text-slate-700">{label}</span>
        {error ? (
          <span className="mt-0.5 flex items-start gap-1 text-[11px] font-medium text-rose-600" role="alert"><AlertTriangle className="mt-px h-3 w-3 shrink-0" />{error}</span>
        ) : hint ? <span className="block text-[11px] text-slate-400">{hint}</span> : null}
      </span>
    </label>
  );
}

export function ItemForm({
  mode, itemId, initial, categories, uoms, vendors, hsnApprover, pendingHsn, uomLocked, backHref, canTrack = false, trackingInfo,
  gstRates, warehouses = [], canOpening = false,
}: {
  mode: "create" | "edit";
  itemId?: number;
  initial: ItemFormValues;
  categories: { id: number; name: string }[];
  uoms: { id: number; code: string; name: string }[];
  vendors: SearchSelectOption[];
  hsnApprover: boolean;
  /** Edit: an HSN proposal waiting for approval. */
  pendingHsn?: string | null;
  /** Edit: stock movements exist, so the unit can no longer change. */
  uomLocked?: boolean;
  backHref: string;
  /** The viewer may change lot / serial tracking (lots write); saved through the lots API after the item. */
  canTrack?: boolean;
  /** Edit: lots still holding stock and serials in stock (tracking cannot be turned off while they exist). */
  trackingInfo?: { lotsWithStock: number; serialsInStock: number };
  /** Round 6: the standard GST rates offered in the picker (lib/gst-tally STANDARD_GST_RATES). */
  gstRates: readonly number[];
  /** Round 6 · create: stores for the opening stock, offered when the viewer may post stock entries. */
  warehouses?: { id: number; code: string; name: string }[];
  canOpening?: boolean;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [v, setV] = useState<ItemFormValues>(initial);
  const [touched, setTouched] = useState<Partial<Record<string, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Errors>({});
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  // The item once it exists (edit, or created by this form while its tracking still failed), the HSN
  // it was last saved with, the stored tracking settings and the item payload last saved: a retry
  // after a tracking error skips an unchanged item and never creates the item twice.
  const [savedId, setSavedId] = useState<number | null>(mode === "edit" ? itemId ?? null : null);
  const [hsnBase, setHsnBase] = useState(initial.hsnCode);
  const [trackBase, setTrackBase] = useState<TrackingValues>(() => trackingOf(initial));
  const lastSaved = useRef<string | null>(null);
  // Ctrl+S calls requestSubmit(), which ignores the disabled Save button: without this a second press
  // while the first save is still running would POST the new item twice.
  const inFlight = useRef(false);
  const effMode: "create" | "edit" = savedId !== null ? "edit" : mode;
  const showOpening = mode === "create" && canOpening && warehouses.length > 0;
  const rules = useMemo<Rules>(() => ({ rates: gstRates, initialGst: initial.gstRate, opening: showOpening }), [gstRates, initial.gstRate, showOpening]);
  const [gstOther, setGstOther] = useState(() => Boolean(initial.gstRate.trim()) && !isStandardRate(initial.gstRate, gstRates));

  const errors = useMemo(() => validate(v, effMode, hsnBase, canTrack, rules), [v, effMode, hsnBase, canTrack, rules]);
  const shown = (k: Key): string | null => serverErrors[k] ?? ((submitted || touched[k]) ? errors[k] ?? null : null);
  const errorKeys = useMemo(() => [...new Set([...Object.keys(errors), ...Object.keys(serverErrors).filter((k) => serverErrors[k as Key])])] as Key[], [errors, serverErrors]);
  const sectionErrors = (id: string) => errorKeys.filter((k) => SECTION_OF[k] === id && (submitted || touched[k] || serverErrors[k])).length;
  const totalErrors = errorKeys.filter((k) => submitted || touched[k] || serverErrors[k]).length;

  const set = useCallback(<K extends Key>(k: K, val: ItemFormValues[K]) => {
    setV((s) => ({ ...s, [k]: val }));
    setServerErrors((s) => (s[k] ? { ...s, [k]: undefined } : s));
  }, []);
  const touch = (k: string) => setTouched((t) => (t[k] ? t : { ...t, [k]: true }));

  const input = (k: Key, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => {
    const { className, ...rest } = extra;
    return (
      <Input {...rest} value={v[k] as string} onChange={(e) => set(k, e.target.value as ItemFormValues[typeof k])} onBlur={() => touch(k)}
        aria-invalid={Boolean(shown(k))} className={cn(className, shown(k) && ERR_RING)} />
    );
  };

  const uomCode = uoms.find((u) => String(u.id) === v.uomId)?.code ?? "unit";
  const purchase = num(v.purchaseRate);
  const sale = num(v.saleRate);
  const margin = purchase !== null && sale !== null && !Number.isNaN(purchase) && !Number.isNaN(sale) && sale > 0 ? (sale - purchase) / sale : null;
  const hsnChanged = v.hsnCode.trim() !== hsnBase.trim();
  const tracking = trackingChanged(trackBase, v);
  const holding = trackingInfo && (trackingInfo.lotsWithStock > 0 || trackingInfo.serialsInStock > 0) ? trackingInfo : null;

  /** PUT the tracking settings through the lots API (its guards: services, lots or serials still in stock). Returns the error. */
  async function saveTracking(id: number): Promise<string | null> {
    try {
      const res = await fetch(`/api/lots/settings/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(trackingOf(v)),
      });
      if (res.ok) return null;
      const data = await res.json().catch(() => ({}));
      return typeof data.error === "string" && data.error ? data.error : `Tracking settings could not be saved (HTTP ${res.status})`;
    } catch {
      return "Could not reach the server — check your connection and try again";
    }
  }

  function showTrackingError(message: string, prefix: string) {
    const field = trackingErrorField(message);
    setServerErrors((s) => ({ ...s, [field]: message }));
    setFormError(`${prefix}${message}`);
    focusField(field, "tracking");
  }

  async function submit(andNew = false) {
    if (inFlight.current) return;
    setSubmitted(true);
    setFormError("");
    setNotice("");
    setServerErrors((s) => (TRACKING_KEYS.some((k) => s[k]) ? { ...s, lotTracked: undefined, serialTracked: undefined, shelfLifeDays: undefined } : s));
    const current = validate(v, effMode, hsnBase, canTrack, rules);
    const first = Object.keys(current)[0];
    if (first) {
      setFormError(`Please fix ${Object.keys(current).length} field${Object.keys(current).length > 1 ? "s" : ""} before saving.`);
      focusField(first, SECTION_OF[first as Key]);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    // Set once the form navigates to the saved item: it then stays locked (and "Saving…") until the
    // page changes, since a create form whose item is not yet marked saved would POST it again.
    let leaving = false;
    try {
      const wantTracking = canTrack && tracking;
      let id = savedId;
      let code = v.code.trim().toUpperCase();
      let hsnPending = false;
      // Turning tracking off while the item becomes a service: the lots API must agree first (it
      // refuses while lots or serials still hold stock), or the item would end up a tracked service.
      const trackingFirst = wantTracking && id !== null && v.type === "SERVICE" && (trackBase.lotTracked || trackBase.serialTracked);
      if (trackingFirst && id !== null) {
        const err = await saveTracking(id);
        if (err) { showTrackingError(err, "Nothing was saved — "); return; }
        setTrackBase(trackingOf(v));
      }

      // 1. The item itself (tracking keys are not part of it).
      const snapshot = JSON.stringify(withoutTracking({ ...v, code }));
      let itemSent: "created" | "updated" | null = null;
      if (!(id !== null && lastSaved.current === snapshot)) {
        const payload: Record<string, unknown> = { ...withoutTracking(v), code };
        if (id !== null || !showOpening) for (const k of OPENING_KEYS) delete payload[k];
        if (!payload.nonStandardGstRate) delete payload.nonStandardGstRate;
        if (id === null) {
          if (!payload.code) delete payload.code;
          delete payload.isActive;
        } else {
          delete payload.hsnUrgency;
          if (!hsnChanged) delete payload.hsnCode;
          if (uomLocked) delete payload.uomId;
        }
        const res = await fetch(id === null ? "/api/items" : `/api/items/${id}`, {
          method: id === null ? "POST" : "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const field = typeof data.field === "string" ? (data.field as Key) : null;
          if (field) {
            setServerErrors({ [field]: data.error || "Invalid value" });
            focusField(field, SECTION_OF[field]);
          }
          setFormError(`${trackingFirst ? "Lot / serial tracking was turned off, but the item was not saved: " : ""}${data.error || "Save failed"}`);
          return;
        }
        itemSent = id === null ? "created" : "updated";
        if (typeof data.id === "number") id = data.id;
        if (typeof data.code === "string" && data.code) code = data.code;
        hsnPending = Boolean(data.hsnPendingApproval);
        lastSaved.current = JSON.stringify(withoutTracking({ ...v, code }));
        setHsnBase(v.hsnCode.trim());
      }

      // 2. Lot / serial tracking through the lots API. A failure keeps the item save and the form on
      //    this item, with the error next to the tracking field, so a second save retries only this.
      if (wantTracking && !trackingFirst && id !== null) {
        const err = await saveTracking(id);
        if (err) {
          setSavedId(id);
          if (itemSent === "created") setV((s) => ({ ...s, code }));
          showTrackingError(err, itemSent === "created"
            ? `Item ${code} was created, but its lot / serial settings were not saved: `
            : itemSent === "updated" ? "Item changes were saved, but the lot / serial settings were not: " : "Lot / serial settings were not saved: ");
          return;
        }
        setTrackBase(trackingOf(v));
      }

      if (andNew && mode === "create" && savedId === null) {
        const keep = {
          type: v.type, categoryId: v.categoryId, uomId: v.uomId, gstRate: v.gstRate, nonStandardGstRate: v.nonStandardGstRate,
          openingWarehouseId: v.openingWarehouseId,
          lotTracked: v.lotTracked, serialTracked: v.serialTracked, shelfLifeDays: v.shelfLifeDays,
        };
        setV({ ...emptyItemValues(v.type), ...keep });
        setTouched({});
        setSubmitted(false);
        setServerErrors({});
        setSavedId(null);
        setHsnBase("");
        setTrackBase(trackingOf(emptyItemValues(v.type)));
        lastSaved.current = null;
        setNotice(`Saved ${code} · ${v.name.trim()}${hsnPending ? " (HSN sent for approval)" : ""} — enter the next item.`);
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      leaving = true;
      router.push(`/items/${id ?? itemId}`);
      router.refresh();
    } catch {
      leaving = false;
      setFormError("Could not reach the server — check your connection and try again.");
    } finally {
      if (!leaving) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  useCtrlS(useCallback(() => formRef.current?.requestSubmit(), []));
  // The save lock is kept while navigating to the saved item; release it if the page is hidden
  // instead of unmounted (Next.js Activity with cacheComponents), so the form never returns stuck.
  useLayoutEffect(() => () => { inFlight.current = false; setBusy(false); }, []);

  return (
    <form ref={formRef} noValidate onSubmit={(e) => { e.preventDefault(); void submit(false); }} className="pb-4">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">{mode === "create" ? "New item" : `Edit ${initial.code}`}</h1>
          <p className="mt-0.5 text-sm text-slate-500">
            {mode === "create" ? "Only the name is mandatory — the code is generated from the type if you leave it blank." : initial.name}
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
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {formError}
            {mode === "create" && savedId !== null && (
              <> <Link href={`/items/${savedId}`} className="font-semibold underline">Open the item</Link> or fix the settings below and save again.</>
            )}
          </span>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[200px_minmax(0,1fr)]">
        <SectionNav sections={SECTIONS} errorsFor={sectionErrors} />

        <div className="space-y-5">
          <FormSection id="basic" title="Basic details" icon={Package} errorCount={sectionErrors("basic")}>
            <F label="Code" k="code" error={shown("code")} hint={mode === "create" ? "Blank = automatic (RM-0001, FG-0001 …)" : "Unique item code"}>
              <Input value={v.code} onChange={(e) => set("code", e.target.value.toUpperCase())} onBlur={() => touch("code")}
                placeholder={mode === "create" ? "Auto" : ""} className={cn("font-mono uppercase", shown("code") && ERR_RING)} />
            </F>
            <F label="Name" k="name" required error={shown("name")} className="sm:col-span-2" hint="What the shop floor and customers call it">
              <Input value={v.name} onChange={(e) => set("name", e.target.value)} onBlur={() => touch("name")} autoFocus={mode === "create"}
                placeholder="e.g. SS304 Round Bar 40 mm" className={shown("name") ? ERR_RING : undefined} />
            </F>
            <F label="Type" k="type" error={shown("type")}>
              <Select value={v.type} onChange={(e) => set("type", e.target.value)}>
                {ITEM_TYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </F>
            <F label="Category" k="categoryId" error={shown("categoryId")}>
              <Select value={v.categoryId} onChange={(e) => set("categoryId", e.target.value)}>
                <option value="">— Not set —</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </F>
            <F label="UOM" k="uomId" error={shown("uomId")} hint={uomLocked ? "Locked — stock already moved in this unit" : "Stock is kept in this unit"}>
              <Select value={v.uomId} onChange={(e) => set("uomId", e.target.value)} disabled={uomLocked}>
                <option value="">— Not set —</option>
                {uoms.map((u) => <option key={u.id} value={u.id}>{u.code} — {u.name}</option>)}
              </Select>
            </F>
            <F label="Description" k="description" error={shown("description")} className="sm:col-span-2 lg:col-span-3" hint="Printed on quotations, orders and invoices">
              <Textarea rows={2} value={v.description} onChange={(e) => set("description", e.target.value)} />
            </F>
            {mode === "edit" && (
              <div><Toggle checked={v.isActive} onChange={(b) => set("isActive", b)} label="Active" hint="Inactive items are hidden from new documents" /></div>
            )}
          </FormSection>

          <FormSection id="spec" title="Specification" icon={ScanBarcode} errorCount={sectionErrors("spec")} subtitle="Helps everyone find the right item">
            <F label="Metal" k="metal" error={shown("metal")}>{input("metal", { placeholder: "SS304, EN8, MS…" })}</F>
            <F label="Shape" k="shape" error={shown("shape")}>{input("shape", { placeholder: "Round, sheet, pipe…" })}</F>
            <F label="Size" k="size" error={shown("size")}>{input("size", { placeholder: "40 mm, DN50, 2×4 in" })}</F>
            <F label="Weight per piece (kg)" k="weightKg" error={shown("weightKg")}>{input("weightKg", { inputMode: "decimal" })}</F>
            <F label="Part no." k="partNo" error={shown("partNo")} hint="Customer / manufacturer part number">{input("partNo")}</F>
            <F label="Drawing no." k="drawingNo" error={shown("drawingNo")} hint="With revision, e.g. DRG-1102 Rev B">{input("drawingNo")}</F>
            <F label="Brand / make" k="brand" error={shown("brand")}>{input("brand")}</F>
            <F label="Barcode" k="barcode" error={shown("barcode")} hint="EAN / internal label — must be unique">{input("barcode", { className: "font-mono" })}</F>
          </FormSection>

          <FormSection id="tax" title="HSN & GST" icon={Receipt} errorCount={sectionErrors("tax")}>
            <F label="HSN code" k="hsnCode" error={shown("hsnCode")}
              hint={hsnApprover ? "You can approve HSN codes — the code is saved directly" : hsnChanged && v.hsnCode.trim() ? "Will be sent to an HSN approver before it is used" : "Blank = an approval task reminds the team to fill it"}>
              {input("hsnCode", { inputMode: "numeric", maxLength: 8, className: "font-mono", placeholder: "72221111" })}
            </F>
            {mode === "create" && (
              <F label="HSN urgency (if HSN unknown)" k="hsnUrgency" error={shown("hsnUrgency")} hint="Urgent tasks are flagged to the approvers">
                <Select value={v.hsnUrgency} onChange={(e) => set("hsnUrgency", e.target.value)}>
                  <option value="OPTIONAL">Optional</option>
                  <option value="URGENT">Urgent</option>
                </Select>
              </F>
            )}
            {mode === "edit" && pendingHsn && (
              <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
                HSN <b>{pendingHsn}</b> is waiting for approval.
              </div>
            )}
            <F label="GST %" k="gstRate" error={shown("gstRate")} hint={gstOther ? "Type the rate and confirm it below" : "Standard GST slabs"}>
              <div className="flex gap-2">
                <Select aria-label="GST rate" value={gstOther ? GST_OTHER : String(num(v.gstRate) ?? "")}
                  onChange={(e) => {
                    if (e.target.value === GST_OTHER) { setGstOther(true); return; }
                    setGstOther(false);
                    set("gstRate", e.target.value);
                    set("nonStandardGstRate", false);
                  }}
                  className={cn("w-32", shown("gstRate") && ERR_RING)}>
                  {gstRates.map((r) => <option key={r} value={String(r)}>{r}%</option>)}
                  <option value={GST_OTHER}>Other rate…</option>
                </Select>
                {gstOther && input("gstRate", { inputMode: "decimal", className: "w-24", "aria-label": "Other GST rate (%)" })}
              </div>
            </F>
            {(gstOther || shown("nonStandardGstRate")) && !isStandardRate(v.gstRate, gstRates) && (
              <CheckToggle k="nonStandardGstRate" checked={v.nonStandardGstRate} onChange={(b) => set("nonStandardGstRate", b)}
                label="Confirm non-standard GST rate" hint={`${v.gstRate || "?"}% is not one of the notified GST slabs`} error={shown("nonStandardGstRate")} />
            )}
          </FormSection>

          <FormSection id="price" title="Rates & cost" icon={IndianRupee} errorCount={sectionErrors("price")}
            subtitle={margin !== null ? `Margin on sale rate: ${(margin * 100).toFixed(1)}%` : undefined}>
            <F label="Purchase rate (₹)" k="purchaseRate" error={shown("purchaseRate")} hint={`Last / standard buying price per ${uomCode}`}>
              {input("purchaseRate", { inputMode: "decimal" })}
            </F>
            <F label="Sale rate (₹)" k="saleRate" error={shown("saleRate")} hint={`Default selling price per ${uomCode}`}>
              {input("saleRate", { inputMode: "decimal" })}
            </F>
            <F label="Standard cost (₹)" k="standardCost" error={shown("standardCost")} hint="For costing and BOM roll-up">
              {input("standardCost", { inputMode: "decimal" })}
            </F>
            <F label="MRP (₹)" k="mrp" error={shown("mrp")}>{input("mrp", { inputMode: "decimal" })}</F>
            {margin !== null && margin < 0 && (
              <div className="flex items-start gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200 sm:col-span-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />The sale rate is below the purchase rate.
              </div>
            )}
          </FormSection>

          <FormSection id="stock" title="Stock & reorder" icon={Boxes} errorCount={sectionErrors("stock")} subtitle="Drives purchase suggestions and low-stock alerts">
            <F label="Min stock" k="minStock" error={shown("minStock")} hint={`Reorder when stock falls below this (${uomCode})`}>{input("minStock", { inputMode: "decimal" })}</F>
            <F label="Max stock" k="maxStock" error={shown("maxStock")} hint="Do not stock above this">{input("maxStock", { inputMode: "decimal" })}</F>
            <F label="Reorder quantity" k="reorderQty" error={shown("reorderQty")} hint="Usual order size">{input("reorderQty", { inputMode: "decimal" })}</F>
            <F label="Rack / bin" k="rack" error={shown("rack")} hint="Where it sits in the store">{input("rack", { placeholder: "R2-B04" })}</F>
            <F label="Alternate unit" k="altUom" error={shown("altUom")} hint="e.g. PCS for an item stocked in KG">{input("altUom", { className: "uppercase" })}</F>
            <F label="Alternate unit factor" k="altFactor" error={shown("altFactor")}
              hint={v.altUom.trim() ? `1 ${uomCode} = ${v.altFactor || "?"} ${v.altUom.trim().toUpperCase()}` : "Alternate units in one stock unit"}>
              {input("altFactor", { inputMode: "decimal" })}
            </F>
            {showOpening && (
              <>
                <div className="border-t border-slate-100 pt-3 text-xs font-semibold uppercase tracking-wide text-slate-500 sm:col-span-2 lg:col-span-3">
                  Opening stock <span className="font-normal normal-case tracking-normal text-slate-400">— optional; posted as an opening stock entry with the item</span>
                </div>
                <F label={`Opening quantity (${uomCode})`} k="openingQty" error={shown("openingQty")} hint="Stock on hand today; blank = none">
                  {input("openingQty", { inputMode: "decimal" })}
                </F>
                <F label="Opening warehouse" k="openingWarehouseId" error={shown("openingWarehouseId")}>
                  <Select value={v.openingWarehouseId} onChange={(e) => set("openingWarehouseId", e.target.value)} onBlur={() => touch("openingWarehouseId")}
                    className={shown("openingWarehouseId") ? ERR_RING : undefined}>
                    <option value="">— Pick a store —</option>
                    {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
                  </Select>
                </F>
                <F label="Opening rate (₹)" k="openingRate" error={shown("openingRate")} hint={`Value per ${uomCode}; blank = the purchase rate`}>
                  {input("openingRate", { inputMode: "decimal" })}
                </F>
              </>
            )}
          </FormSection>

          <FormSection id="tracking" title="Lots & serials" icon={Tags} errorCount={sectionErrors("tracking")}
            subtitle={canTrack ? "Traceability from receipt to dispatch" : "Read only — changing tracking needs write access to Lots"}>
            <CheckToggle k="lotTracked" checked={v.lotTracked} disabled={!canTrack} onChange={(b) => set("lotTracked", b)} label="Lot tracked"
              hint="Receipts and production create lots / batches; issues pick them, earliest expiry first" error={shown("lotTracked")} />
            <CheckToggle k="serialTracked" checked={v.serialTracked} disabled={!canTrack} onChange={(b) => set("serialTracked", b)} label="Serial tracked"
              hint="Every unit gets its own serial number, followed to the customer, warranty and service calls" error={shown("serialTracked")} />
            <F label="Shelf life (days)" k="shelfLifeDays" error={shown("shelfLifeDays")}
              hint={v.lotTracked ? "Lot expiry = manufacturing date + these days; blank = no expiry" : "Sets the expiry of lots — used once lot tracking is on"}>
              {input("shelfLifeDays", { inputMode: "numeric", placeholder: "e.g. 365", disabled: !canTrack })}
            </F>
            {canTrack && v.type === "SERVICE" && !v.lotTracked && !v.serialTracked && (
              <p className="text-xs text-slate-500 sm:col-span-2 lg:col-span-3">Services are not stocked, so they are never lot or serial tracked.</p>
            )}
            {holding && (
              <div className="flex items-start gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200 sm:col-span-2 lg:col-span-3">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {[holding.lotsWithStock ? `${holding.lotsWithStock} lot${holding.lotsWithStock === 1 ? "" : "s"} still hold stock` : "",
                    holding.serialsInStock ? `${holding.serialsInStock} serial number${holding.serialsInStock === 1 ? " is" : "s are"} in stock` : ""].filter(Boolean).join(" and ")}
                  {" "}— tracking cannot be turned off until they are used up.
                </span>
              </div>
            )}
            {canTrack && v.lotTracked && !trackBase.lotTracked && uomLocked && (
              <p className="text-xs text-slate-500 sm:col-span-2 lg:col-span-3">
                Stock already on hand stays outside lots until opening lots are added on the lot reconciliation page.
              </p>
            )}
          </FormSection>

          <FormSection id="purchase" title="Purchase & QC" icon={Truck} errorCount={sectionErrors("purchase")}>
            <F label="Preferred vendor" k="preferredVendorId" error={shown("preferredVendorId")} className="sm:col-span-2" hint="Suggested first on purchase orders">
              <SearchSelect value={v.preferredVendorId} options={vendors} label="Preferred vendor" placeholder="— None —"
                onChange={(val) => set("preferredVendorId", val)} />
            </F>
            <F label="Lead time (days)" k="leadTimeDays" error={shown("leadTimeDays")} hint="From order to receipt">{input("leadTimeDays", { inputMode: "numeric" })}</F>
            <div className="sm:col-span-2 lg:col-span-3">
              <Toggle checked={v.qcRequired} onChange={(b) => set("qcRequired", b)} label="Quality check required on receipt" hint="GRNs of this item wait for a QC result before stock is accepted" />
            </div>
          </FormSection>

          <section id="sec-notes" data-section="notes" className="scroll-mt-4 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-3">
              <NotebookPen className="h-4 w-4 text-indigo-500" />
              <h2 className="text-sm font-semibold text-slate-800">Notes</h2>
              <span className="text-xs text-slate-400">Internal — not printed</span>
            </div>
            <div className="p-5">
              <F label="Remarks" k="remarks" error={shown("remarks")}>
                <Textarea rows={3} value={v.remarks} onChange={(e) => set("remarks", e.target.value)} placeholder="Storage, handling, inspection notes…" />
              </F>
            </div>
          </section>
        </div>
      </div>

      <div className="sticky bottom-0 z-20 mt-5 flex flex-wrap items-center gap-3 rounded-xl bg-white/95 px-4 py-3 shadow-lg ring-1 ring-slate-200 backdrop-blur">
        <div className="text-xs">
          {totalErrors > 0
            ? <span className="flex items-center gap-1.5 font-medium text-rose-600"><AlertTriangle className="h-4 w-4" />{totalErrors} field{totalErrors > 1 ? "s" : ""} need attention</span>
            : <span className="flex items-center gap-1.5 text-slate-500"><CheckCircle2 className="h-4 w-4 text-emerald-500" />Looks good</span>}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="secondary" onClick={() => router.push(mode === "create" && savedId !== null ? `/items/${savedId}` : backHref)} disabled={busy}>
            {mode === "create" && savedId !== null ? "Close" : "Cancel"}
          </Button>
          {mode === "create" && savedId === null && <Button variant="secondary" onClick={() => void submit(true)} disabled={busy}>Save & add another</Button>}
          <Button type="submit" disabled={busy}>{busy ? <><Loader2 className="h-4 w-4 animate-spin" />Saving…</> : mode === "create" && savedId === null ? "Save item" : "Save changes"}</Button>
        </div>
      </div>
    </form>
  );
}
