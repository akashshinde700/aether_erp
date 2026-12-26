"use client";
import { todayISO } from "@/lib/format";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Select, Textarea, Field, PageHeader } from "./ui";
import { fmtMoney, fmtQty } from "../lib/format";
import { Plus, Trash2 } from "lucide-react";
import { SearchSelect, toSearchOptions, type SearchSelectOption } from "./SearchSelect";
import {
  SUPPLY_TYPE_LABELS,
  computeDocTotals,
  defaultSupplyType,
  isLutSupply,
  isSupplyType,
  lineAmount,
  lineGross,
  nearestRupeeRoundOff,
  supplyTaxMode,
  type SupplyType,
} from "../lib/salesPricing";

export type ItemOpt = {
  id: number; code: string; name: string;
  saleRate?: number | null; purchaseRate?: number | null;
  gstRate?: number | null; weightKg?: number | null;
};
export type PartyOpt = {
  id: number; name: string; stateCode?: number | null;
  /** Round 6 sales pricing: the customer's default line discount % and GST registration type. */
  discountPct?: number | null; gstRegType?: string | null;
};
export type AccountOpt = { id: number; code: string; name: string };
export type Option = { value: string | number; label: string };

export type HeaderField = {
  key: string; label: string;
  /** "shipTo": the selected customer's delivery addresses (GET /api/party-addresses), blank = same as billing. */
  type: "date" | "select" | "text" | "number" | "textarea" | "shipTo";
  opts?: Option[];
  required?: boolean; defaultValue?: string | number; placeholder?: string; wide?: boolean; hint?: string;
  fromParty?: "stateCode"; // internal: track selected party
};
export type LineCol = {
  key: string; label: string;
  kind: "item" | "text" | "number" | "select" | "account";
  opts?: Option[];
  step?: string; placeholder?: string; width?: string; readOnly?: boolean;
  suggest?: string[]; // free text with autocomplete suggestions (datalist)
};

/**
 * Round 6 · sales pricing (quotation, sales order, invoice). With it the line column `discountPct`
 * (Disc %) defaults from the customer's discount, and the totals strip follows lib/salesPricing —
 * the same rules the server stores: line discounts, header `discount`, `freight` / `packing` with
 * their GST rate, place of supply (`placeOfSupplyStateCode`, else the ship-to's / customer's state)
 * and `supplyType` (SEZ / export: IGST, under LUT: no GST).
 */
export type DocPricing = {
  /** Invoices: offer "Round to nearest ₹" (sends roundToNearest + the preview's roundOff). */
  roundOff?: boolean;
  /** Initial state of the round-off toggle. */
  roundOffDefault?: boolean;
  /** Direct invoices: a 409 CREDIT_LIMIT answer offers the credit override reason. */
  creditOverride?: boolean;
};

type ShipToAddress = {
  id: number; label: string; contactName?: string | null; phone?: string | null; gstin?: string | null;
  addressLine?: string | null; city?: string | null; pincode?: string | null; stateCode?: number | null;
  isDefault?: boolean; isActive?: boolean;
};

type CreditBlock = { message: string; canOverride: boolean };

/**
 * Generic document create-form: header fields + line-items editor + GST-aware
 * totals preview. POSTs { ...headers, lines } to `endpoint` and redirects to the
 * created document detail page.
 */
export function DocForm({
  title, subtitle, endpoint, headers, lineCols, lineInit, items,
  parties, companyState = 27, taxMode = "gst", usePurchaseRate = false,
  successBase, submitLabel = "Create", back, defaultLines, defaults, pricing,
}: {
  title: string; subtitle?: string; endpoint: string;
  headers: HeaderField[]; lineCols: LineCol[]; lineInit: Record<string, string | number>;
  items?: ItemOpt[]; parties?: PartyOpt[]; accounts?: AccountOpt[];
  companyState?: number; taxMode?: "gst" | "plain"; usePurchaseRate?: boolean;
  successBase: string; submitLabel?: string; back?: string;
  /** Prefilled line rows (e.g. "create invoice from sales order" automation). */
  defaultLines?: Record<string, string | number>[];
  /** Prefilled header values (override header defaultValue). */
  defaults?: Record<string, string | number>;
  /** Round 6: sales document pricing (see DocPricing). */
  pricing?: DocPricing;
}) {
  const router = useRouter();
  const hasDiscCol = Boolean(pricing) && lineCols.some((c) => c.key === "discountPct");
  const partyDiscount = (partyId: unknown): string => {
    const p = parties?.find((x) => String(x.id) === String(partyId));
    const d = Number(p?.discountPct ?? 0);
    return d > 0 ? String(d) : "";
  };
  const [hv, setHv] = useState<Record<string, string | number>>(() => {
    const v: Record<string, string | number> = {};
    for (const f of headers) {
      if (f.type === "date" && !f.defaultValue) v[f.key] = todayISO();
      // Do not silently pre-select the first option; callers set defaultValue explicitly when desired.
      else if (f.type === "select") v[f.key] = f.defaultValue ?? "";
      else v[f.key] = f.defaultValue ?? "";
    }
    return { ...v, ...defaults };
  });
  const [lines, setLines] = useState<Record<string, string | number>[]>(() => {
    const blank = () => {
      const l: Record<string, string | number> = { ...lineInit };
      for (const c of lineCols) {
        if (l[c.key] === undefined) l[c.key] = "";
      }
      if (hasDiscCol && (l.discountPct === "" || l.discountPct === undefined)) l.discountPct = partyDiscount(defaults?.partyId);
      return l;
    };
    const pre = (defaultLines ?? []).map((row) => {
      const l = blank();
      for (const c of lineCols) {
        if (row[c.key] !== undefined && row[c.key] !== null) l[c.key] = row[c.key];
      }
      return l;
    });
    return pre.length ? pre : [blank()];
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [roundToNearest, setRoundToNearest] = useState(Boolean(pricing?.roundOff && pricing.roundOffDefault));
  const [creditBlock, setCreditBlock] = useState<CreditBlock | null>(null);
  const [overrideReason, setOverrideReason] = useState("");
  // Ship-to addresses of the selected customer (round 6). A missing API / empty list = same as billing.
  const shipToField = headers.find((f) => f.type === "shipTo");
  const shipToKey = shipToField?.key ?? null;
  const [addresses, setAddresses] = useState<{ partyId: string; list: ShipToAddress[] } | null>(null);
  // The ship-to carried in from the source document (e.g. the sales order's): kept even when not listed.
  const [carriedShipTo, setCarriedShipTo] = useState<string>(String(defaults?.shipToAddressId ?? ""));

  function initLine(): Record<string, string | number> {
    const l: Record<string, string | number> = { ...lineInit };
    for (const c of lineCols) {
      if (l[c.key] === undefined) l[c.key] = "";
    }
    if (hasDiscCol && (l.discountPct === "" || l.discountPct === undefined)) l.discountPct = partyDiscount(hv.partyId);
    return l;
  }

  const partyKey = String(hv.partyId ?? "");
  useEffect(() => {
    if (!shipToKey || !partyKey) return;
    let cancelled = false;
    fetch(`/api/party-addresses?partyId=${encodeURIComponent(partyKey)}`)
      .then((res) => (res.ok ? res.json() : { addresses: [] }))
      .catch(() => ({ addresses: [] }))
      .then((data: { addresses?: ShipToAddress[] }) => {
        if (cancelled) return;
        const list = (Array.isArray(data?.addresses) ? data.addresses : []).filter((a) => a && a.isActive !== false);
        setAddresses({ partyId: partyKey, list });
        // Pre-select the customer's default delivery address unless one was carried in (e.g. from the order).
        setHv((s) => {
          const cur = String(s[shipToKey] ?? "");
          if (cur && list.some((a) => String(a.id) === cur)) return s;
          if (cur && cur === carriedShipTo) return s;
          const def = list.find((a) => a.isDefault);
          return { ...s, [shipToKey]: def ? String(def.id) : "" };
        });
      });
    return () => { cancelled = true; };
  }, [partyKey, shipToKey, carriedShipTo]);
  const shipToList = addresses && addresses.partyId === partyKey ? addresses.list : [];

  const itemMap = useMemo(() => {
    const m = new Map<number, ItemOpt>();
    (items ?? []).forEach((i) => m.set(i.id, i));
    return m;
  }, [items]);

  // Type-ahead options (the submitted values are unchanged: the option value as a string).
  const headerOptions = useMemo(
    () => Object.fromEntries(headers.map((f) => [f.key, toSearchOptions(f.opts)])) as Record<string, SearchSelectOption[]>,
    [headers],
  );
  const colOptions = useMemo(
    () => Object.fromEntries(lineCols.map((c) => [c.key, toSearchOptions(c.opts)])) as Record<string, SearchSelectOption[]>,
    [lineCols],
  );
  const itemOptions = useMemo<SearchSelectOption[]>(() => (items ?? []).map((it) => {
    const rate = usePurchaseRate ? it.purchaseRate : it.saleRate;
    const sub = [rate != null && rate !== 0 ? fmtMoney(rate) : null, it.gstRate != null ? `GST ${it.gstRate}%` : null].filter(Boolean).join(" · ");
    return { value: it.id, label: `${it.code} · ${it.name}`, sub: sub || undefined };
  }), [items, usePurchaseRate]);

  const qtyKey = lineCols.find((c) => /qty/i.test(c.key))?.key ?? "qty";
  const rateKey = lineCols.find((c) => /rate/i.test(c.key) && c.kind === "number")?.key;
  // Journals have Debit/Credit columns instead of qty × rate: show Dr/Cr totals and the difference.
  const isJournal = lineCols.some((c) => c.key === "debit") && lineCols.some((c) => c.key === "credit");
  const journalTotals = useMemo(() => {
    if (!isJournal) return null;
    const dr = lines.reduce((sum, l) => sum + (Number(l.debit ?? 0) || 0), 0);
    const cr = lines.reduce((sum, l) => sum + (Number(l.credit ?? 0) || 0), 0);
    const round = (n: number) => Math.round(n * 100) / 100;
    return { dr: round(dr), cr: round(cr), diff: round(dr - cr) };
  }, [isJournal, lines]);

  const selectedParty = parties?.find((p) => String(p.id) === String(hv.partyId));
  const selectedShipTo = shipToKey ? shipToList.find((a) => String(a.id) === String(hv[shipToKey] ?? "")) : undefined;
  const hasSupplyField = headers.some((f) => f.key === "supplyType");
  const autoSupplyType: SupplyType = defaultSupplyType(selectedParty?.gstRegType);
  const supplyType: SupplyType = hasSupplyField && isSupplyType(hv.supplyType) ? hv.supplyType : autoSupplyType;
  const explicitPos = Number(hv.placeOfSupplyStateCode) || null;
  const autoPos = supplyType === "EXPWP" || supplyType === "EXPWOP" ? 96 : selectedShipTo?.stateCode ?? selectedParty?.stateCode ?? companyState;
  const posState = explicitPos ?? autoPos;

  const totals = useMemo(() => {
    const subtotal = lines.reduce((s, l) => {
      const qty = Number(l[qtyKey] ?? 0) || 0;
      const rate = rateKey ? Number(l[rateKey] ?? 0) || 0 : 0;
      return s + qty * rate;
    }, 0);
    const discount = Math.min(Math.max(Number(hv.discount ?? 0) || 0, 0), Math.max(subtotal, 0));
    const taxableTotal = Math.max(0, subtotal - discount);
    if (taxMode !== "gst" || !parties) return { subtotal, discount, cgst: 0, sgst: 0, igst: 0, total: taxableTotal };
    const party = parties.find((p) => String(p.id) === String(hv.partyId));
    const intra = (party?.stateCode ?? companyState) === companyState;
    const factor = subtotal > 0 ? taxableTotal / subtotal : 0;
    let cgst = 0, sgst = 0, igst = 0;
    for (const l of lines) {
      const qty = Number(l[qtyKey] ?? 0) || 0;
      const rate = rateKey ? Number(l[rateKey] ?? 0) || 0 : 0;
      const item = itemMap.get(Number(l.itemId));
      const gstRate = Number(item?.gstRate ?? l.gstRate ?? 0) || 0;
      const tax = qty * rate * factor * (gstRate / 100);
      if (intra) { cgst += tax / 2; sgst += tax / 2; } else igst += tax;
    }
    const c = Math.round(cgst * 100) / 100;
    const s = Math.round(sgst * 100) / 100;
    const ig = Math.round(igst * 100) / 100;
    const total = taxableTotal + c + s + ig;
    return { subtotal, discount, cgst: c, sgst: s, igst: ig, total };
  }, [lines, hv.partyId, hv.discount, parties, companyState, taxMode, itemMap, qtyKey, rateKey]);

  // Round 6: the sales-document strip, computed exactly as the server stores it (lib/salesPricing).
  const sales = useMemo(() => {
    if (!pricing || !rateKey) return null;
    let gross = 0;
    let qtyTotal = 0;
    const priced = lines.map((l) => {
      const qty = Number(l[qtyKey] ?? 0) || 0;
      const rate = Number(l[rateKey] ?? 0) || 0;
      if (!(qty > 0) || !(rate >= 0)) return { amount: 0, gstRate: 0 };
      const d = hasDiscCol ? Number(l.discountPct ?? 0) || 0 : 0;
      gross += lineGross(qty, rate);
      qtyTotal += qty;
      const item = itemMap.get(Number(l.itemId));
      const explicitGst = l.gstRate !== undefined && l.gstRate !== "" ? Number(l.gstRate) : NaN;
      const gstRate = Number.isFinite(explicitGst) ? explicitGst : Number(item?.gstRate ?? 18) || 0;
      return { amount: lineAmount(qty, rate, d), gstRate };
    });
    const mode = supplyTaxMode(supplyType, posState, companyState);
    const t = computeDocTotals(priced, mode, Number(hv.discount ?? 0) || 0, {
      freight: Number(hv.freight ?? 0) || 0,
      freightGstRate: hv.freightGstRate === undefined || hv.freightGstRate === "" ? undefined : Number(hv.freightGstRate),
      packing: Number(hv.packing ?? 0) || 0,
      packingGstRate: hv.packingGstRate === undefined || hv.packingGstRate === "" ? undefined : Number(hv.packingGstRate),
    });
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const roundOff = pricing.roundOff && roundToNearest ? nearestRupeeRoundOff(t.total) : 0;
    return {
      ...t,
      gross: r2(gross),
      lineDiscounts: r2(gross - t.subtotal),
      goodsTaxable: r2(t.subtotal - t.discount),
      roundOff,
      grandTotal: r2(t.total + roundOff),
      qtyTotal: Math.round(qtyTotal * 1000) / 1000,
      mode,
    };
  }, [pricing, rateKey, lines, qtyKey, hasDiscCol, itemMap, supplyType, posState, companyState, hv.discount, hv.freight, hv.freightGstRate, hv.packing, hv.packingGstRate, roundToNearest]);

  function setLine(i: number, key: string, value: string | number) {
    setLines((ls) => ls.map((l, idx) => {
      if (idx !== i) return l;
      const next = { ...l, [key]: value };
      if (key === "itemId" && items) {
        const it = itemMap.get(Number(value));
        if (it) {
          if (rateKey && next[rateKey] !== undefined) {
            next[rateKey] = usePurchaseRate ? (it.purchaseRate ?? 0) : (it.saleRate ?? 0);
          }
          if (next.description !== undefined && !next.description) next.description = it.name;
        }
      }
      return next;
    }));
  }

  /** Header change; a new customer also re-defaults the line discounts and the ship-to. */
  function setHeader(key: string, value: string | number) {
    if (key === "partyId" && hasDiscCol && String(value) !== String(hv.partyId ?? "")) {
      const prev = partyDiscount(hv.partyId);
      const next = partyDiscount(value);
      setLines((ls) => ls.map((l) => {
        const cur = String(l.discountPct ?? "");
        return cur === "" || cur === prev ? { ...l, discountPct: next } : l;
      }));
    }
    if (key === "partyId" && shipToKey && String(value) !== String(hv.partyId ?? "")) setCarriedShipTo("");
    setHv((s) => {
      const out = { ...s, [key]: value };
      if (key === "partyId" && shipToKey && String(value) !== String(s.partyId ?? "")) out[shipToKey] = "";
      return out;
    });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    await save(false);
  }

  async function save(withOverride: boolean) {
    setBusy(true); setError("");
    try {
      const payload: Record<string, unknown> = { ...hv, lines: lines.filter((l) => hasContent(l)) };
      if (pricing?.roundOff) {
        payload.roundToNearest = roundToNearest;
        payload.roundOff = sales?.roundOff ?? 0;
      }
      if (withOverride) payload.creditOverrideReason = overrideReason.trim();
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && pricing?.creditOverride && data.code === "CREDIT_LIMIT") {
        setCreditBlock({ message: String(data.error ?? "Credit limit exceeded"), canOverride: Boolean(data.canOverride) });
        return;
      }
      if (!res.ok) throw new Error(data.error || "Save failed");
      setCreditBlock(null);
      const createdId = data.id ?? data.doc?.id;
      router.push(createdId ? `${successBase}/${createdId}` : successBase);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  function hasContent(l: Record<string, string | number>) {
    return lineCols.some((c) => c.key !== "discountPct" && String(l[c.key] ?? "").trim() !== "");
  }

  const partyState = selectedParty?.stateCode;
  const lutRequired = isLutSupply(supplyType);

  function headerHint(f: HeaderField): string | undefined {
    if (f.hint) return f.hint;
    if (f.key === "partyId" && partyState != null) {
      if (pricing && sales) {
        const how = sales.mode === "ZERO" ? "zero-rated: no GST" : sales.mode === "INTRA" ? "intra-state: CGST+SGST" : "inter-state: IGST";
        return `GST state ${String(partyState).padStart(2, "0")} (${how})`;
      }
      return `GST state ${String(partyState).padStart(2, "0")} ${partyState === companyState ? "(intra-state: CGST+SGST)" : "(inter-state: IGST)"}`;
    }
    return undefined;
  }

  function headerOpts(f: HeaderField): Option[] | undefined {
    if (f.key === "supplyType") {
      return [{ value: "", label: `Auto — ${SUPPLY_TYPE_LABELS[autoSupplyType]}` }, ...(f.opts ?? [])];
    }
    if (f.key === "placeOfSupplyStateCode") {
      return [{ value: "", label: `Auto — ${String(autoPos).padStart(2, "0")} (${selectedShipTo ? "ship-to" : supplyType.startsWith("EXP") ? "export" : "customer"} state)` }, ...(f.opts ?? [])];
    }
    return f.opts;
  }

  const visibleHeaders = headers.filter((f) => !(f.key === "lutNumber" && pricing && !lutRequired && !String(hv.lutNumber ?? "").trim()));

  return (
    <form onSubmit={submit}>
      <PageHeader title={title} subtitle={subtitle} actions={
        <>
          {back && <Button variant="secondary" onClick={() => router.push(back)}>Cancel</Button>}
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : submitLabel}</Button>
        </>
      } />
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {creditBlock && (
        <div role="alert" className="mb-4 rounded-md bg-amber-50 px-3 py-3 text-sm text-amber-900 ring-1 ring-amber-200" data-testid="credit-limit-block">
          <p>{creditBlock.message}</p>
          {creditBlock.canOverride && (
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
              <Field label="Credit override reason" className="flex-1" hint="Recorded in the audit trail; managers are notified">
                <Input value={overrideReason} maxLength={500} placeholder="e.g. Advance cheque deposited today"
                  onChange={(e) => setOverrideReason(e.target.value)} />
              </Field>
              <Button variant="danger" disabled={busy || overrideReason.trim().length < 3}
                onClick={() => { void save(true); }}>
                Save with credit override
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          {visibleHeaders.map((f) => {
            const opts = headerOpts(f);
            return (
              <Field key={f.key} label={f.key === "lutNumber" && lutRequired ? `${f.label} *` : f.label} className={f.wide ? "sm:col-span-2" : ""}
                hint={headerHint(f)}>
                {f.type === "shipTo" ? (
                  <Select value={hv[f.key] ?? ""} onChange={(e) => setHeader(f.key, e.target.value)}>
                    <option value="">{hv.partyId ? "Same as billing address" : "Select the customer first"}</option>
                    {shipToList.map((a) => (
                      <option key={a.id} value={a.id}>
                        {[a.label, a.city, a.stateCode ? String(a.stateCode).padStart(2, "0") : null].filter(Boolean).join(" · ")}{a.isDefault ? " (default)" : ""}
                      </option>
                    ))}
                    {carriedShipTo && !shipToList.some((a) => String(a.id) === carriedShipTo) && (
                      <option value={carriedShipTo}>Address on the source document</option>
                    )}
                  </Select>
                ) : f.type === "select" && wantsSearch(f.key, opts) ? (
                  <SearchSelect value={hv[f.key]} required={f.required} label={f.label} placeholder="Select…"
                    options={opts === f.opts ? headerOptions[f.key] : toSearchOptions(opts)} onChange={(v) => setHeader(f.key, v)} />
                ) : f.type === "select" ? (
                  <Select value={hv[f.key]} required={f.required} onChange={(e) => setHeader(f.key, e.target.value)}>
                    {!hasBlankOption(opts) && <option value="">Select…</option>}
                    {opts?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </Select>
                ) : f.type === "textarea" ? (
                  <Textarea value={hv[f.key]} placeholder={f.placeholder} onChange={(e) => setHeader(f.key, e.target.value)} />
                ) : (
                  <Input type={f.type} step={f.type === "number" ? "any" : undefined} min={f.type === "number" && pricing ? 0 : undefined}
                    value={hv[f.key]} required={f.required || (f.key === "lutNumber" && lutRequired)}
                    placeholder={f.placeholder} onChange={(e) => setHeader(f.key, e.target.value)} />
                )}
              </Field>
            );
          })}
        </div>

        {/* Line items */}
        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                {lineCols.map((c) => <th key={c.key} className="px-2 py-2 text-left font-semibold">{c.label}</th>)}
                {sales && <th className="px-2 py-2 text-right font-semibold">Amount</th>}
                <th className="relative w-10"><span className="sr-only">Remove</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {lines.map((l, i) => (
                <tr key={i}>
                  {lineCols.map((c) => (
                    <td key={c.key} className="px-2 py-1.5">
                      {c.kind === "item" ? (
                        <SearchSelect value={l[c.key]} onChange={(v) => setLine(i, c.key, v)} className="!py-1 min-w-44"
                          options={itemOptions} placeholder="Select item…" clearable={false}
                          label={c.label} aria-label={`${c.label}, line ${i + 1}`} />
                      ) : (c.kind === "account" || (c.kind === "select" && wantsSearch(c.key, c.opts))) ? (
                        <SearchSelect value={l[c.key]} onChange={(v) => setLine(i, c.key, v)} className="!py-1 min-w-36"
                          options={colOptions[c.key]} placeholder="Select…" clearable={false}
                          label={c.label} aria-label={`${c.label}, line ${i + 1}`} />
                      ) : c.kind === "select" ? (
                        <Select value={l[c.key]} onChange={(e) => setLine(i, c.key, e.target.value)} className="!py-1 min-w-36"
                          aria-label={`${c.label}, line ${i + 1}`}>
                          {!hasBlankOption(c.opts) && <option value="">Select…</option>}
                          {c.opts?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </Select>
                      ) : (
                        <>
                          <Input type={c.kind === "number" ? "number" : "text"} step={c.step ?? "any"} placeholder={c.placeholder}
                            min={c.key === "discountPct" ? 0 : undefined} max={c.key === "discountPct" ? 100 : undefined}
                            value={l[c.key]} readOnly={c.readOnly} list={c.suggest ? `dl-${c.key}` : undefined}
                            aria-label={`${c.label}, line ${i + 1}`}
                            onChange={(e) => setLine(i, c.key, e.target.value)}
                            className={c.suggest ? "!py-1 min-w-36" : c.key === "discountPct" ? "!py-1 !w-20" : "!py-1 !w-24"} />
                          {c.suggest && (
                            <datalist id={`dl-${c.key}`}>
                              {c.suggest.map((s) => <option key={s} value={s} />)}
                            </datalist>
                          )}
                        </>
                      )}
                    </td>
                  ))}
                  {sales && rateKey && (
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-700">
                      {fmtMoney(Number(l[qtyKey] ?? 0) > 0 && Number(l[rateKey] ?? 0) >= 0
                        ? lineAmount(Number(l[qtyKey]) || 0, Number(l[rateKey]) || 0, hasDiscCol ? Number(l.discountPct ?? 0) || 0 : 0)
                        : 0)}
                    </td>
                  )}
                  <td className="px-2">
                    <button type="button" onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, x) => x !== i) : ls))}
                      className="text-slate-400 hover:text-rose-500" aria-label={`Remove line ${i + 1}`}><Trash2 className="h-4 w-4" aria-hidden="true" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setLines((ls) => [...ls, initLine()])}>
          <Plus className="h-3.5 w-3.5" /> Add line
        </Button>

        {/* Totals preview: Dr/Cr for journals, money only when lines carry a rate. */}
        {journalTotals && (
          <div className="mt-4 ml-auto w-full max-w-xs space-y-1 text-sm">
            <Row label="Debit total" value={fmtMoney(journalTotals.dr)} />
            <Row label="Credit total" value={fmtMoney(journalTotals.cr)} />
            <div className={`flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold ${journalTotals.diff === 0 ? "text-emerald-700" : "text-rose-700"}`}>
              <span>Difference</span><span className="tabular-nums">{fmtMoney(Math.abs(journalTotals.diff))}{journalTotals.diff === 0 ? " · balanced" : journalTotals.diff > 0 ? " Dr" : " Cr"}</span>
            </div>
          </div>
        )}
        {!journalTotals && rateKey && sales && (
          <div className="mt-4 ml-auto w-full max-w-sm space-y-1 text-sm" data-testid="sales-totals">
            <Row label="Subtotal" value={fmtMoney(sales.gross)} />
            {sales.lineDiscounts > 0 && <Row label="Line discounts" value={`−${fmtMoney(sales.lineDiscounts)}`} />}
            {sales.discount > 0 && <Row label="Discount" value={`−${fmtMoney(sales.discount)}`} />}
            <Row label="Taxable value" value={fmtMoney(sales.goodsTaxable)} />
            {sales.freight > 0 && <Row label="Freight" value={fmtMoney(sales.freight)} />}
            {sales.packing > 0 && <Row label="Packing" value={fmtMoney(sales.packing)} />}
            {sales.cgst > 0 && <Row label="CGST" value={fmtMoney(sales.cgst)} />}
            {sales.sgst > 0 && <Row label="SGST" value={fmtMoney(sales.sgst)} />}
            {sales.igst > 0 && <Row label="IGST" value={fmtMoney(sales.igst)} />}
            {sales.mode === "ZERO" && <Row label="GST" value="Zero-rated (LUT)" />}
            {pricing?.roundOff && (
              <div className="flex items-center justify-between text-slate-600">
                <label className="inline-flex items-center gap-2">
                  <input type="checkbox" checked={roundToNearest} onChange={(e) => setRoundToNearest(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                  <span>Round-off <span className="text-[11px] text-slate-400">(round to nearest ₹)</span></span>
                </label>
                <span className="tabular-nums">{sales.roundOff > 0 ? "+" : sales.roundOff < 0 ? "−" : ""}{fmtMoney(Math.abs(sales.roundOff))}</span>
              </div>
            )}
            <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
              <span>Total</span><span className="tabular-nums">{fmtMoney(sales.grandTotal)}</span>
            </div>
            <Row label="Total qty" value={fmtQty(sales.qtyTotal)} />
            <p className="text-[11px] text-slate-400">
              Place of supply {String(posState).padStart(2, "0")} · {SUPPLY_TYPE_LABELS[supplyType]}. The server recomputes on save.
            </p>
          </div>
        )}
        {!journalTotals && rateKey && !sales && (
        <div className="mt-4 ml-auto w-full max-w-xs space-y-1 text-sm">
          <Row label="Subtotal" value={fmtMoney(totals.subtotal)} />
          {taxMode === "gst" && parties && (
            <>
              {totals.cgst > 0 && <Row label="CGST" value={fmtMoney(Math.round(totals.cgst * 100) / 100)} />}
              {totals.sgst > 0 && <Row label="SGST" value={fmtMoney(Math.round(totals.sgst * 100) / 100)} />}
              {totals.igst > 0 && <Row label="IGST" value={fmtMoney(Math.round(totals.igst * 100) / 100)} />}
            </>
          )}
          <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
            <span>Total</span><span>{fmtMoney(Math.round(totals.total * 100) / 100)}</span>
          </div>
        </div>
        )}
      </div>
    </form>
  );
}

/** Entity pickers (party, item, account…) and long lists get the type-ahead select. */
const SEARCHABLE_KEY = /(party|customer|supplier|vendor|item|account)/i;
function wantsSearch(key: string, opts?: Option[]): boolean {
  return (SEARCHABLE_KEY.test(key) && /Id$/.test(key)) || (opts?.length ?? 0) > 8;
}

/** Callers often include their own "— none —" option with value ""; don't add a second blank. */
function hasBlankOption(opts?: Option[]): boolean {
  return Boolean(opts?.some((o) => String(o.value) === ""));
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between text-slate-600">
      <span>{label}</span><span className="tabular-nums">{value}</span>
    </div>
  );
}
