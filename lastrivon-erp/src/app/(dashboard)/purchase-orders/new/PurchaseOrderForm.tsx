"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2, TriangleAlert } from "lucide-react";
import { Button, Field, Input, PageHeader, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { takeCreatePreset } from "@/lib/createPreset";
import { STATE_OPTIONS, stateName } from "@/lib/partyMaster";
import { DEFAULT_CHARGE_GST_RATE, PO_GST_RATES, computePoTotals, poIntraState } from "@/lib/purchaseOrder";

export type PoItemOpt = { id: number; code: string; name: string; purchaseRate: number; gstRate: number; uom: string | null };
export type PoPartyOpt = { id: number; name: string; code: string; stateCode?: number | null };
export type PoProjectOpt = { id: number; code: string; name: string };
/** Vendor price list per "itemId:partyId": a valid last rate (or null), the MOQ, where the rate came from. */
export type PoVendorTerms = Record<string, { rate: number | null; moq: number | null; ref: string | null }>;

/** An existing PO line for the edit / amend form. */
export type PoInitialLine = {
  id: number; itemId: number; description: string; qty: number; rate: number; discountPct: number; gstRate: number;
  deliveryDate: string | null; requisitionLineId: number | null;
  /** Received + short-closed: the quantity cannot go below it. */
  floor: number;
  /** Goods were received against it: item, rate and discount are fixed and it cannot be removed. */
  locked: boolean;
};

/** An existing PO for the edit (DRAFT / REJECTED) or amend (APPROVED / partly received) form. */
export type PoInitial = {
  id: number; number: string; status: string; amendmentNo: number;
  partyId: number; date: string; expectedDate: string; notes: string; receiptTolerancePct: number; projectId: number | null;
  terms: string; shipToName: string; shipToAddress: string; shipToStateCode: number | null;
  discount: number; freight: number; freightGstRate: number; pnf: number; pnfGstRate: number;
  lines: PoInitialLine[];
};

type Line = {
  id: number | null;
  itemId: string; description: string; qty: string; rate: string; rateAuto: boolean;
  discountPct: string; gstRate: string; deliveryDate: string; dateAuto: boolean;
  requisitionLineId: number | null; floor: number; locked: boolean;
};

type Preset = {
  partyId?: unknown; vendorId?: unknown; expectedDate?: unknown; notes?: unknown; projectId?: unknown;
  lines?: { itemId?: unknown; qty?: unknown; rate?: unknown; description?: unknown; requisitionLineId?: unknown }[];
};

const GST_CHOICES = PO_GST_RATES.map(String);
/** The standard rates plus an item's own master rate when it is not one of them. */
const gstChoices = (own: string) => (own && !GST_CHOICES.includes(own) ? [...GST_CHOICES, own].sort((a, b) => Number(a) - Number(b)) : GST_CHOICES);

const blank = (deliveryDate = ""): Line => ({
  id: null, itemId: "", description: "", qty: "", rate: "", rateAuto: true, discountPct: "", gstRate: "", deliveryDate, dateAuto: true,
  requisitionLineId: null, floor: 0, locked: false,
});
const key = (itemId: string | number, partyId: string | number) => `${itemId}:${partyId}`;
const posId = (v: unknown) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const numStr = (n: number) => (n ? String(n) : "");

/**
 * Purchase order form: new (round 3 · B1), edit a DRAFT / REJECTED order and amend an approved one
 * (round 6). The rate defaults to the supplier's valid last rate from the vendor price list
 * (ItemVendor), else the item's purchase rate; GST % defaults to the item master rate (standard rates
 * only); a line's delivery date follows the expected date until it is changed. Line discount %, a
 * header discount (spread before GST), freight and P&F with their own GST rates, terms and a ship-to;
 * the totals strip previews the stored CGST / SGST / IGST split (lib/purchaseOrder). The markup keeps
 * the shape the e2e flow drives: "Supplier" / "Expected delivery" / "Notes" fields, the line table
 * (item select, then description, qty and rate inputs) and the "Create" button.
 */
export function PurchaseOrderForm({
  parties, items, projects, vendorTerms, defaultPartyId, back, indentRequired, companyStateCode, defaultTerms, mode = "create", initial, allowTypedNumber = false,
}: {
  parties: PoPartyOpt[];
  items: PoItemOpt[];
  projects: PoProjectOpt[];
  vendorTerms: PoVendorTerms;
  defaultPartyId: number | null;
  back: string;
  indentRequired: boolean;
  companyStateCode: number;
  /** Company.purchaseOrderTerms, prefilled on a new order. */
  defaultTerms: string;
  mode?: "create" | "edit" | "amend";
  initial?: PoInitial;
  /** Settings → Number series allows a typed PO number and the user is an Admin or Manager. */
  allowTypedNumber?: boolean;
}) {
  const router = useRouter();
  const amend = mode === "amend";
  const [partyId, setPartyId] = useState<string>(initial ? String(initial.partyId) : defaultPartyId ? String(defaultPartyId) : "");
  const [date, setDate] = useState(initial?.date ?? todayISO());
  const [expectedDate, setExpectedDate] = useState(initial?.expectedDate ?? "");
  const [tolerance, setTolerance] = useState(initial ? numStr(initial.receiptTolerancePct) : "");
  const [projectId, setProjectId] = useState(initial?.projectId ? String(initial.projectId) : "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [terms, setTerms] = useState(initial ? initial.terms : defaultTerms);
  const [typedNumber, setTypedNumber] = useState("");
  const [shipToName, setShipToName] = useState(initial?.shipToName ?? "");
  const [shipToAddress, setShipToAddress] = useState(initial?.shipToAddress ?? "");
  const [shipToState, setShipToState] = useState(initial?.shipToStateCode ? String(initial.shipToStateCode) : "");
  const [discount, setDiscount] = useState(initial ? numStr(initial.discount) : "");
  const [freight, setFreight] = useState(initial ? numStr(initial.freight) : "");
  const [freightGst, setFreightGst] = useState(String(initial?.freightGstRate ?? DEFAULT_CHARGE_GST_RATE));
  const [pnf, setPnf] = useState(initial ? numStr(initial.pnf) : "");
  const [pnfGst, setPnfGst] = useState(String(initial?.pnfGstRate ?? DEFAULT_CHARGE_GST_RATE));
  const [reason, setReason] = useState("");
  const [lines, setLines] = useState<Line[]>(() => (initial?.lines.length
    ? initial.lines.map((l) => ({
      id: l.id, itemId: String(l.itemId), description: l.description, qty: String(l.qty), rate: String(l.rate), rateAuto: false,
      discountPct: numStr(l.discountPct), gstRate: String(l.gstRate), deliveryDate: l.deliveryDate ?? "",
      dateAuto: (l.deliveryDate ?? "") === (initial.expectedDate ?? ""), requisitionLineId: l.requisitionLineId, floor: l.floor, locked: l.locked,
    }))
    : [blank()]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const itemMap = useMemo(() => new Map(items.map((i) => [String(i.id), i])), [items]);
  const partyOptions = useMemo<SearchSelectOption[]>(() => parties.map((p) => ({ value: p.id, label: p.name, sub: p.code })), [parties]);
  const itemOptions = useMemo<SearchSelectOption[]>(() => items.map((i) => ({
    value: i.id,
    label: `${i.code} · ${i.name}`,
    sub: [i.purchaseRate ? fmtMoney(i.purchaseRate) : null, `GST ${i.gstRate}%`].filter(Boolean).join(" · "),
  })), [items]);

  const defaultRate = (itemId: string, party: string): string => {
    const listed = party ? vendorTerms[key(itemId, party)]?.rate ?? null : null;
    const item = itemMap.get(itemId);
    const rate = listed ?? item?.purchaseRate ?? 0;
    return rate ? String(rate) : "0";
  };
  const itemGst = (itemId: string) => {
    const item = itemMap.get(itemId);
    return item ? String(item.gstRate) : String(DEFAULT_CHARGE_GST_RATE);
  };

  // One-shot hand-off from another screen (setCreatePreset("/purchase-orders/new", …)).
  useEffect(() => {
    if (mode !== "create") return;
    const preset = takeCreatePreset<Preset>("/purchase-orders/new");
    if (!preset) return;
    const party = posId(preset.partyId ?? preset.vendorId);
    const partyStr = party && parties.some((p) => p.id === party) ? String(party) : "";
    /* eslint-disable react-hooks/set-state-in-effect -- applying a one-shot preset once on mount */
    if (partyStr) setPartyId(partyStr);
    const presetDate = typeof preset.expectedDate === "string" ? preset.expectedDate.slice(0, 10) : "";
    if (presetDate) setExpectedDate(presetDate);
    if (typeof preset.notes === "string") setNotes(preset.notes);
    const project = posId(preset.projectId);
    if (project && projects.some((p) => p.id === project)) setProjectId(String(project));
    const pre = (preset.lines ?? []).flatMap((l): Line[] => {
      const itemId = posId(l.itemId);
      if (!itemId || !itemMap.has(String(itemId))) return [];
      const item = itemMap.get(String(itemId))!;
      const rate = Number(l.rate);
      return [{
        ...blank(presetDate),
        itemId: String(itemId),
        description: typeof l.description === "string" ? l.description : item.name,
        qty: Number(l.qty) > 0 ? String(l.qty) : "",
        rate: Number.isFinite(rate) && rate >= 0 && l.rate !== undefined && l.rate !== null && l.rate !== "" ? String(rate) : defaultRate(String(itemId), partyStr),
        rateAuto: !(l.rate !== undefined && l.rate !== null && l.rate !== ""),
        gstRate: String(item.gstRate),
        requisitionLineId: posId(l.requisitionLineId),
      }];
    });
    if (pre.length) setLines(pre);
    /* eslint-enable react-hooks/set-state-in-effect */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function changeParty(value: string) {
    setPartyId(value);
    // Rates the user did not type follow the newly chosen supplier's price list.
    setLines((ls) => ls.map((l) => (l.itemId && l.rateAuto && !l.locked ? { ...l, rate: defaultRate(l.itemId, value) } : l)));
  }

  function changeExpected(value: string) {
    setExpectedDate(value);
    // Line delivery dates nobody changed follow the PO's expected date.
    setLines((ls) => ls.map((l) => (l.dateAuto ? { ...l, deliveryDate: value } : l)));
  }

  function setLine(i: number, patch: Partial<Line>) {
    setLines((ls) => ls.map((l, idx) => {
      if (idx !== i) return l;
      const next = { ...l, ...patch };
      if (patch.itemId !== undefined && patch.itemId !== l.itemId) {
        const item = itemMap.get(patch.itemId);
        next.rate = patch.itemId ? defaultRate(patch.itemId, partyId) : "";
        next.rateAuto = true;
        next.gstRate = patch.itemId ? itemGst(patch.itemId) : "";
        next.requisitionLineId = l.id ? l.requisitionLineId : null;
        if (item && !l.description) next.description = item.name;
      }
      if (patch.rate !== undefined) next.rateAuto = false;
      if (patch.deliveryDate !== undefined) next.dateAuto = patch.deliveryDate === expectedDate;
      return next;
    }));
  }

  const supplierState = parties.find((p) => String(p.id) === partyId)?.stateCode ?? null;
  const shipToCode = shipToState ? Number(shipToState) : null;
  const intraState = poIntraState(supplierState, shipToCode, companyStateCode);
  const counted = lines.filter((l) => l.itemId && Number(l.qty) > 0).length;
  const totals = computePoTotals({
    lines: lines.map((l) => ({
      qty: l.itemId ? Number(l.qty) || 0 : 0,
      rate: Number(l.rate) || 0,
      discountPct: Number(l.discountPct) || 0,
      gstRate: Number(l.gstRate || (l.itemId ? itemGst(l.itemId) : 0)) || 0,
    })),
    discount: Number(discount) || 0,
    freight: Number(freight) || 0,
    freightGstRate: Number(freightGst),
    pnf: Number(pnf) || 0,
    pnfGstRate: Number(pnfGst),
    intraState,
  });
  const maxDiscount = Math.round((totals.subtotal - totals.lineDiscount) * 100) / 100;
  const discountTooHigh = (Number(discount) || 0) > maxDiscount + 0.005;

  const hint = (l: Line): { text: string; warn: boolean } | null => {
    if (!l.itemId) return null;
    if (l.locked || l.floor > 0) return { text: `Received ${fmtQty(l.floor)}: the quantity cannot go below it${l.locked ? "; item and rate are fixed" : ""}`, warn: false };
    const terms = partyId ? vendorTerms[key(l.itemId, partyId)] : undefined;
    const qty = Number(l.qty) || 0;
    if (terms?.moq && qty > 0 && qty < terms.moq) return { text: `Below this supplier's MOQ of ${terms.moq}`, warn: true };
    if (terms?.rate) return { text: `Last rate ${fmtMoney(terms.rate)}${terms.ref ? ` (${terms.ref})` : ""}${terms.moq ? ` · MOQ ${terms.moq}` : ""}`, warn: false };
    if (terms?.moq) return { text: `MOQ ${terms.moq}`, warn: false };
    return null;
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const payload = {
        partyId,
        date,
        expectedDate,
        notes,
        receiptTolerancePct: tolerance,
        projectId,
        terms,
        shipToName,
        shipToAddress,
        shipToStateCode: shipToState,
        discount,
        freight,
        freightGstRate: freightGst,
        pnf,
        pnfGstRate: pnfGst,
        ...(amend ? { reason } : {}),
        ...(mode === "create" && allowTypedNumber && typedNumber.trim() ? { number: typedNumber.trim() } : {}),
        lines: lines
          .filter((l) => l.itemId || l.description.trim() || l.qty || l.rate)
          .map((l) => ({
            ...(l.id ? { id: l.id } : {}),
            itemId: l.itemId, description: l.description, qty: l.qty, rate: l.rate, discountPct: l.discountPct,
            gstRate: l.gstRate, deliveryDate: l.deliveryDate, requisitionLineId: l.requisitionLineId,
          })),
      };
      const target = initial
        ? amend ? { url: `/api/purchase-orders/${initial.id}/amend`, method: "POST" } : { url: `/api/purchase-orders/${initial.id}`, method: "PUT" }
        : { url: "/api/purchase-orders", method: "POST" };
      const res = await fetch(target.url, { method: target.method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      const id = data.id ?? initial?.id;
      router.push(id ? `/purchase-orders/${id}` : "/purchase-orders");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  const title = !initial ? "New Purchase Order"
    : amend ? `Amend ${initial.number} (amendment ${initial.amendmentNo + 1})` : `Edit ${initial.number}`;
  const subtitle = !initial ? "Submit for approval; goods receipt (GRN) brings stock in"
    : amend ? "A higher total (or one above the approver's limit) sends the order back for approval"
      : initial.status === "REJECTED" ? "Saving puts the rejected order back to draft: submit it again for approval" : "Draft: change anything, then submit for approval";
  const strip: [string, number, boolean?][] = [
    ["Subtotal", totals.subtotal],
    ["Line discounts", -totals.lineDiscount],
    ["Discount", -totals.discount],
    ["Taxable", totals.taxable, true],
    ["Freight", totals.freight],
    ["P&F", totals.pnf],
    ["CGST", totals.cgst],
    ["SGST", totals.sgst],
    ["IGST", totals.igst],
  ];

  return (
    <form onSubmit={submit}>
      <PageHeader title={title} subtitle={subtitle} actions={
        <>
          <Button variant="secondary" onClick={() => router.push(back)}>Cancel</Button>
          <Button type="submit" disabled={busy || discountTooHigh}>{busy ? "Saving…" : !initial ? "Create" : amend ? "Save amendment" : "Save changes"}</Button>
        </>
      } />
      {indentRequired && mode === "create" && (
        <p className="mb-4 flex flex-wrap items-center gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          <TriangleAlert className="h-4 w-4" />
          Company policy: purchase orders are raised from approved indents.
          <Link href="/requisitions?tab=approved" className="font-medium underline">Open approved requisitions</Link>
        </p>
      )}
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        {amend && (
          <Field label="Reason for the amendment" className="mb-4" hint="Required: kept on the order and in its history">
            <Textarea value={reason} required minLength={3} maxLength={500} rows={2} onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Supplier revised the freight; quantity increased for the new batch" />
          </Field>
        )}
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Supplier" hint={parties.length ? (amend ? "The supplier of an approved order cannot change" : undefined) : "No active supplier yet — add one under Parties"}>
            <SearchSelect value={partyId} required label="Supplier" placeholder="Select…" options={partyOptions} disabled={amend} onChange={(v) => changeParty(v)} />
          </Field>
          {mode === "create" && allowTypedNumber && (
            <Field label="PO number" hint="Leave blank for the next number in the series">
              <Input value={typedNumber} maxLength={16} placeholder="Auto" onChange={(e) => setTypedNumber(e.target.value.toUpperCase())}
                pattern="[A-Za-z0-9][A-Za-z0-9/\-]{0,15}" title="Up to 16 letters, digits, / or -" />
            </Field>
          )}
          <Field label="PO date">
            <Input type="date" value={date} required disabled={amend} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Expected delivery" hint="Lines are due on this date unless they have their own">
            <Input type="date" value={expectedDate} onChange={(e) => changeExpected(e.target.value)} />
          </Field>
          <Field label="Receipt tolerance %" hint="Over-receipt allowed on a GRN (0–25 %)">
            <Input type="number" step="any" min={0} max={25} value={tolerance} placeholder="0" onChange={(e) => setTolerance(e.target.value)} />
          </Field>
          {projects.length > 0 && (
            <Field label="Project" hint={amend ? "The project of an approved order cannot change" : "Optional: book this material to a project"}>
              <Select value={projectId} disabled={amend} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">— none —</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
              </Select>
            </Field>
          )}
          <Field label="Notes" className="sm:col-span-2">
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>

        <fieldset className="mt-5 rounded-lg bg-slate-50 p-4 ring-1 ring-slate-200">
          <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Deliver to (optional)</legend>
          <p className="mb-3 text-[11px] text-slate-500">
            Leave blank to deliver to our works. A job-worker or site in another state changes the GST split.
          </p>
          <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-3">
            <Field label="Ship-to name">
              <Input value={shipToName} maxLength={200} onChange={(e) => setShipToName(e.target.value)} placeholder="e.g. a job-worker or project site" />
            </Field>
            <Field label="Ship-to address">
              <Input value={shipToAddress} maxLength={1000} onChange={(e) => setShipToAddress(e.target.value)} />
            </Field>
            <Field label="Ship-to state" hint={`GST place of delivery (blank = ${stateName(companyStateCode) || "the company's state"})`}>
              <Select value={shipToState} onChange={(e) => setShipToState(e.target.value)}>
                <option value="">— our state —</option>
                {STATE_OPTIONS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </Select>
            </Field>
          </div>
        </fieldset>

        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2 text-left font-semibold">Item</th>
                <th className="px-2 py-2 text-left font-semibold">Description</th>
                <th className="px-2 py-2 text-left font-semibold">Qty</th>
                <th className="px-2 py-2 text-left font-semibold">Rate</th>
                <th className="px-2 py-2 text-left font-semibold">Disc %</th>
                <th className="px-2 py-2 text-left font-semibold">GST %</th>
                <th className="px-2 py-2 text-left font-semibold">Delivery</th>
                <th className="px-2 py-2 text-right font-semibold">Taxable</th>
                <th className="px-2 py-2 text-left font-semibold">Price list</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {lines.map((l, i) => {
                const h = hint(l);
                const own = l.gstRate || (l.itemId ? itemGst(l.itemId) : "");
                return (
                  <tr key={l.id ?? `new-${i}`}>
                    <td className="px-2 py-1.5">
                      <SearchSelect value={l.itemId} onChange={(v) => setLine(i, { itemId: v })} className="!py-1 min-w-44" disabled={l.locked}
                        options={itemOptions} placeholder="Select item…" clearable={false} label="Item" aria-label={`Item, line ${i + 1}`} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input value={l.description} aria-label={`Description, line ${i + 1}`} onChange={(e) => setLine(i, { description: e.target.value })} className="!py-1 min-w-36" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" step="any" min={l.floor || undefined} value={l.qty} aria-label={`Quantity, line ${i + 1}`}
                        onChange={(e) => setLine(i, { qty: e.target.value })} className="!py-1 !w-24" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" step="any" value={l.rate} aria-label={`Rate, line ${i + 1}`} readOnly={l.locked}
                        onChange={(e) => setLine(i, { rate: e.target.value })} className="!py-1 !w-24" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" step="any" min={0} max={100} value={l.discountPct} placeholder="0" aria-label={`Discount %, line ${i + 1}`} readOnly={l.locked}
                        onChange={(e) => setLine(i, { discountPct: e.target.value })} className="!py-1 !w-16" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Select value={own} aria-label={`GST %, line ${i + 1}`} disabled={!l.itemId}
                        onChange={(e) => setLine(i, { gstRate: e.target.value })} className="!py-1 !w-20">
                        {!own && <option value="">—</option>}
                        {gstChoices(own).map((r) => <option key={r} value={r}>{r}%</option>)}
                      </Select>
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="date" value={l.deliveryDate} aria-label={`Delivery date, line ${i + 1}`}
                        onChange={(e) => setLine(i, { deliveryDate: e.target.value })} className="!py-1 !w-36" />
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-700">
                      {l.itemId && Number(l.qty) > 0 ? fmtMoney(totals.lines[i]?.taxable ?? 0) : <span className="text-slate-300">—</span>}
                    </td>
                    <td className="px-2 py-1.5 text-xs">
                      {h ? <span className={h.warn ? "font-medium text-amber-700" : "text-slate-500"}>{h.text}</span> : <span className="text-slate-300">—</span>}
                      {l.requisitionLineId ? <span className="ml-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-700">indent</span> : null}
                    </td>
                    <td className="px-2">
                      <button type="button" aria-label={`Remove line ${i + 1}`} disabled={l.locked} title={l.locked ? "Goods were received against this line" : undefined}
                        onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, x) => x !== i) : ls))}
                        className="text-slate-400 hover:text-rose-500 disabled:cursor-not-allowed disabled:opacity-30"><Trash2 className="h-4 w-4" /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setLines((ls) => [...ls, blank(expectedDate)])}>
          <Plus className="h-3.5 w-3.5" /> Add line
        </Button>

        <div className="mt-5 grid gap-6 lg:grid-cols-[1fr_minmax(16rem,20rem)]">
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
              <Field label="Discount (₹)" hint={discountTooHigh ? `At most ${fmtMoney(maxDiscount)}` : "Spread over the lines before GST"}>
                <Input type="number" step="any" min={0} value={discount} placeholder="0" onChange={(e) => setDiscount(e.target.value)}
                  aria-invalid={discountTooHigh || undefined} />
              </Field>
              <Field label="Freight (₹)">
                <Input type="number" step="any" min={0} value={freight} placeholder="0" onChange={(e) => setFreight(e.target.value)} />
              </Field>
              <Field label="Freight GST %">
                <Select value={freightGst} onChange={(e) => setFreightGst(e.target.value)}>
                  {GST_CHOICES.map((r) => <option key={r} value={r}>{r}%</option>)}
                </Select>
              </Field>
              <div className="hidden sm:block" />
              <Field label="Packing & forwarding (₹)">
                <Input type="number" step="any" min={0} value={pnf} placeholder="0" onChange={(e) => setPnf(e.target.value)} />
              </Field>
              <Field label="P&F GST %">
                <Select value={pnfGst} onChange={(e) => setPnfGst(e.target.value)}>
                  {GST_CHOICES.map((r) => <option key={r} value={r}>{r}%</option>)}
                </Select>
              </Field>
            </div>
            <Field label="Terms & conditions" hint={mode === "create" ? "Prefilled from the company's purchase-order terms; printed on the PO" : "Printed on the PO"}>
              <Textarea value={terms} rows={4} maxLength={4000} onChange={(e) => setTerms(e.target.value)} />
            </Field>
          </div>

          <section className="space-y-1 text-sm" aria-label="Order totals">
            <p className="mb-1 text-[11px] text-slate-500">
              {intraState ? "Intra-state supply: CGST + SGST" : "Inter-state supply: IGST"}
              {counted ? ` · ${counted} line${counted === 1 ? "" : "s"}` : ""}
            </p>
            {strip.map(([label, value, strong]) => (
              <div key={label} className={`flex justify-between ${strong ? "border-t border-slate-200 pt-1 font-medium text-slate-800" : "text-slate-600"}`}>
                <span>{label}</span><span className="tabular-nums">{value < 0 ? `−${fmtMoney(-value)}` : fmtMoney(value)}</span>
              </div>
            ))}
            <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
              <span>Total</span><span className="tabular-nums">{fmtMoney(totals.total)}</span>
            </div>
          </section>
        </div>
      </div>
    </form>
  );
}
