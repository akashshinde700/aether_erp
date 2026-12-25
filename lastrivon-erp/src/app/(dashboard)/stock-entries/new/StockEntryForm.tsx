"use client";

import { useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Info, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { Button, Field, Input, PageHeader, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { fmtQty, todayISO } from "@/lib/format";
import {
  ADJUST_REASON_LABELS,
  REASON_DIRECTION,
  REASON_HINTS,
  isAdjustReason,
  isRestrictedKind,
  reasonsForKind,
  type AdjustReasonKey,
} from "../_meta";

type ItemOpt = { id: number; code: string; name: string; uom: string | null; purchaseRate: number };
type WarehouseOpt = { id: number; code: string; name: string; kind: string; kindLabel: string };
type Line = { itemId: string; qty: string; rate: string };
type EntryType = "OPENING" | "ADJUSTMENT";

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const MISSING_QTY = "Enter a quantity";
const blankLine = (itemId = ""): Line => ({ itemId, qty: "", rate: "" });

/** How the quantity box is read for the chosen type / reason. */
type QtyMode = "OPENING" | "REMOVE" | "ADD" | "COUNT" | "SIGNED";

function qtyModeOf(type: EntryType, reason: AdjustReasonKey | ""): QtyMode {
  if (type === "OPENING") return "OPENING";
  if (reason === "PHYSICAL_COUNT") return "COUNT";
  if (reason && REASON_DIRECTION[reason] === "OUT") return "REMOVE";
  if (reason && REASON_DIRECTION[reason] === "IN") return "ADD";
  return "SIGNED";
}

const QTY_LABEL: Record<QtyMode, string> = {
  OPENING: "Qty",
  REMOVE: "Qty to remove",
  ADD: "Qty to add",
  COUNT: "Counted qty",
  SIGNED: "Qty (+in / −out)",
};

/**
 * Create form for stock entries (opening balances and adjustments). The quantity box follows the
 * reason: "Qty to remove" for write-offs, "Qty to add" for found stock, "Counted qty" for a physical
 * count (the difference against the books is posted), a signed quantity otherwise. Each line shows
 * the warehouse's on-hand stock and the balance after the entry; the same rules as the API are
 * checked inline. Under Company.requireStockEntryApproval an adjustment can be submitted for
 * approval straight away.
 */
export function StockEntryForm({
  items, warehouses, balances, approvalOn, defaults,
}: {
  items: ItemOpt[];
  warehouses: WarehouseOpt[];
  /** On-hand quantity by `${warehouseId}:${itemId}` (missing = 0). */
  balances: Record<string, number>;
  approvalOn: boolean;
  defaults: { warehouseId: string; type: "" | EntryType; reasonCode: string; itemId: string };
}) {
  const router = useRouter();
  const [warehouseId, setWarehouseId] = useState(defaults.warehouseId);
  const [type, setType] = useState<EntryType>(defaults.type || "ADJUSTMENT");
  const [reason, setReason] = useState<AdjustReasonKey | "">(isAdjustReason(defaults.reasonCode) ? defaults.reasonCode : "");
  const [date, setDate] = useState(todayISO());
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<Line[]>([blankLine(defaults.itemId)]);
  const [submitNow, setSubmitNow] = useState(true);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const warehouse = warehouses.find((w) => String(w.id) === warehouseId) ?? null;
  const allowedReasons = reasonsForKind(warehouse?.kind);
  const reasonValid = reason === "" || allowedReasons.includes(reason);
  const mode = qtyModeOf(type, reason);
  const itemById = useMemo(() => new Map(items.map((i) => [String(i.id), i])), [items]);

  const itemOptions = useMemo<SearchSelectOption[]>(() => items.map((it) => {
    const onHand = warehouseId ? balances[`${warehouseId}:${it.id}`] ?? 0 : null;
    return {
      value: it.id,
      label: `${it.code} · ${it.name}`,
      sub: onHand === null ? undefined : `On hand ${fmtQty(onHand)}${it.uom ? ` ${it.uom}` : ""}`,
    };
  }), [items, balances, warehouseId]);
  const warehouseOptions = useMemo<SearchSelectOption[]>(
    () => warehouses.map((w) => ({ value: w.id, label: w.name, sub: `${w.code} · ${w.kindLabel}` })),
    [warehouses],
  );

  /* ── derived lines: on hand, the change this entry posts, the balance after, inline errors ── */
  const rows = useMemo(() => {
    const seen = new Map<string, number>();
    return lines.map((l, i) => {
      const onHand = warehouseId && l.itemId ? balances[`${warehouseId}:${l.itemId}`] ?? 0 : 0;
      const raw = l.qty.trim() === "" ? null : Number(l.qty);
      let change: number | null = null;
      let err = "";
      if (raw !== null && !Number.isFinite(raw)) err = "Enter a number";
      else if (raw !== null) {
        if (mode === "OPENING") change = raw;
        else if (mode === "REMOVE") change = -Math.abs(raw);
        else if (mode === "ADD") change = Math.abs(raw);
        else if (mode === "COUNT") change = raw < 0 ? null : r3(raw - onHand);
        else change = raw;
        if (mode === "OPENING" && raw < 0) err = "Opening quantities must be positive";
        if (mode === "COUNT" && raw < 0) err = "A counted quantity cannot be negative";
      }
      if (change !== null) change = r3(change);
      const after = change === null ? null : r3(onHand + change);
      if (!err && after !== null && after < 0) err = `Only ${fmtQty(onHand)} on hand`;
      // An item without a quantity always blocks saving; the message waits for the first save attempt.
      if (!err && l.itemId && raw === null) err = MISSING_QTY;
      if (!err && l.itemId && seen.has(l.itemId)) err = `Same item as line ${(seen.get(l.itemId) ?? 0) + 1}`;
      if (l.itemId && !seen.has(l.itemId)) seen.set(l.itemId, i);
      const rate = l.rate.trim() === "" ? null : Number(l.rate);
      if (!err && rate !== null && (!Number.isFinite(rate) || rate < 0)) err = "The rate cannot be negative";
      const rateEnabled = change === null ? mode !== "REMOVE" : change > 0;
      return { ...l, onHand, change, after, err, rateEnabled };
    });
  }, [lines, warehouseId, balances, mode]);

  const effective = rows.filter((r) => r.itemId && r.change !== null && r.change !== 0);
  const headerErrors: string[] = [];
  if (!warehouseId) headerErrors.push("Select a warehouse");
  if (type === "ADJUSTMENT" && !reason) headerErrors.push("Select the reason for the adjustment");
  if (type === "ADJUSTMENT" && reason && !reasonValid) {
    headerErrors.push(`${warehouse?.kindLabel ?? "This"} stock can only be adjusted for a physical count or scrap`);
  }
  if (type === "ADJUSTMENT" && reason === "OTHER" && !notes.trim()) headerErrors.push('Explain an "Other" adjustment in the notes');
  if (!date) headerErrors.push("Enter the date");
  // The form is noValidate, so the date box's max is only a picker hint: say it inline too.
  else if (type === "ADJUSTMENT" && date > todayISO()) headerErrors.push("An adjustment cannot be dated in the future");
  const lineErrors = rows.some((r) => r.err);
  const nothing = !effective.length
    ? mode === "COUNT" && rows.some((r) => r.itemId && r.change === 0)
      ? "The counted quantities match the books — nothing to adjust"
      : "Add at least one line that changes stock"
    : "";
  const blocking = headerErrors.length > 0 || lineErrors || Boolean(nothing);
  const willSubmit = approvalOn && type === "ADJUSTMENT" && submitNow;

  function setLine(i: number, patch: Partial<Line>) {
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    setError("");
    if (blocking) return;
    setBusy(true);
    try {
      const payload = {
        warehouseId: Number(warehouseId),
        type,
        date,
        notes: notes.trim(),
        ...(type === "ADJUSTMENT" ? { reasonCode: reason } : {}),
        lines: effective.map((r) => ({
          itemId: Number(r.itemId),
          qty: r.change,
          rate: r.change !== null && r.change > 0 && r.rate.trim() !== "" ? Number(r.rate) : undefined,
          notes: mode === "COUNT" ? `Counted ${fmtQty(Number(r.qty))} against ${fmtQty(r.onHand)} on the books` : undefined,
        })),
      };
      const res = await fetch("/api/stock-entries", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      const id = data.id as number;
      let notice = "";
      if (willSubmit) {
        const sub = await fetch(`/api/stock-entries/${id}/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        if (!sub.ok) {
          const subData = await sub.json().catch(() => ({}));
          notice = `?notice=${encodeURIComponent(`Saved as a draft; submitting failed: ${subData.error || "unknown error"}`)}`;
        }
      }
      router.push(`/stock-entries/${id}${notice}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  const subtitle = type === "OPENING"
    ? "Opening balance: stock on hand when you start using the system (Dr Stock / Cr Opening Balance Equity)"
    : "Adjustment: write-offs, found stock and physical count differences (Stock against Inventory Adjustment)";

  return (
    <form onSubmit={submit} noValidate>
      <PageHeader title="New Stock Entry" subtitle={subtitle} actions={
        <>
          <Button variant="secondary" onClick={() => router.push("/stock-entries")}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : willSubmit ? "Create and submit" : "Create entry"}</Button>
        </>
      } />
      {error && <p role="alert" className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {approvalOn && type === "ADJUSTMENT" && (
        <div className="mb-4 flex flex-wrap items-start gap-3 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-amber-200">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">Adjustments need approval</p>
            <p className="text-amber-800">An approver with the stock-entry approval right posts it; you cannot approve your own entry.</p>
          </div>
          <label className="flex items-center gap-2 text-amber-900">
            <input type="checkbox" checked={submitNow} onChange={(e) => setSubmitNow(e.target.checked)} className="h-4 w-4 rounded border-amber-300" />
            Submit for approval right away
          </label>
        </div>
      )}
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-6">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Warehouse" hint={warehouse ? `${warehouse.code} · ${warehouse.kindLabel}` : undefined}>
            <SearchSelect value={warehouseId} options={warehouseOptions} label="Warehouse" placeholder="Select…" required
              onChange={(v) => setWarehouseId(v)} />
          </Field>
          <Field label="Type">
            <Select value={type} onChange={(e) => setType(e.target.value === "OPENING" ? "OPENING" : "ADJUSTMENT")}>
              <option value="ADJUSTMENT">Adjustment</option>
              <option value="OPENING">Opening balance</option>
            </Select>
          </Field>
          {type === "ADJUSTMENT" && (
            <Field label="Reason" hint={reason ? REASON_HINTS[reason] : isRestrictedKind(warehouse?.kind) ? "Only a physical count or scrap in this store" : "Why the stock changes"}>
              <Select value={reason} required aria-invalid={tried && !reason ? true : undefined}
                onChange={(e) => setReason(isAdjustReason(e.target.value) ? e.target.value : "")}>
                <option value="">Select…</option>
                {allowedReasons.map((r) => <option key={r} value={r}>{ADJUST_REASON_LABELS[r]}</option>)}
                {reason && !reasonValid && <option value={reason}>{ADJUST_REASON_LABELS[reason]} (not allowed here)</option>}
              </Select>
            </Field>
          )}
          <Field label="Date">
            <Input type="date" value={date} required max={type === "OPENING" ? undefined : todayISO()} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Notes" className="sm:col-span-2" hint={type === "ADJUSTMENT" && reason === "OTHER" ? "Required for an \"Other\" adjustment" : undefined}>
            <Textarea value={notes} maxLength={2000} onChange={(e) => setNotes(e.target.value)}
              placeholder={type === "OPENING" ? "e.g. Opening balance from the physical count" : "What happened, who counted, reference…"} />
          </Field>
        </div>

        {tried && blocking && (
          <ul role="alert" className="mt-4 space-y-0.5 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">
            {headerErrors.map((m) => <li key={m}>{m}</li>)}
            {lineErrors && <li>Fix the lines marked below</li>}
            {nothing && !lineErrors && <li>{nothing}</li>}
          </ul>
        )}

        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2 text-left font-semibold">Item</th>
                <th className="px-2 py-2 text-left font-semibold">{QTY_LABEL[mode]}</th>
                <th className="px-2 py-2 text-left font-semibold">Rate</th>
                <th className="px-2 py-2 text-right font-semibold">On hand</th>
                <th className="px-2 py-2 text-right font-semibold">Change</th>
                <th className="px-2 py-2 text-right font-semibold">After</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r, i) => {
                const item = itemById.get(r.itemId);
                return (
                  <tr key={i} className="align-top">
                    <td className="px-2 py-1.5">
                      <SearchSelect value={r.itemId} onChange={(v) => setLine(i, { itemId: v })} className="!py-1 min-w-48"
                        options={itemOptions} placeholder="Select item…" clearable={false}
                        label="Item" aria-label={`Item, line ${i + 1}`} />
                      {r.err && (tried || r.err !== MISSING_QTY) && <p className="mt-1 text-[11px] text-rose-600" role="alert">{r.err}</p>}
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" step="any" min={mode === "SIGNED" ? undefined : 0} value={r.qty}
                        aria-label={`${QTY_LABEL[mode]}, line ${i + 1}`} aria-invalid={r.err ? true : undefined}
                        onChange={(e) => setLine(i, { qty: e.target.value })} className="!w-28 !py-1" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" step="any" min={0} value={r.rateEnabled ? r.rate : ""} disabled={!r.rateEnabled}
                        placeholder={r.rateEnabled ? (item && item.purchaseRate > 0 ? `avg (${item.purchaseRate})` : "avg cost") : "at avg cost"}
                        title={r.rateEnabled ? "Value per unit for stock added; blank = the item's valuation rate" : "Stock removed is valued at the item's valuation rate"}
                        aria-label={`Rate, line ${i + 1}`} onChange={(e) => setLine(i, { rate: e.target.value })} className="!w-28 !py-1" />
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-600">{r.itemId && warehouseId ? fmtQty(r.onHand) : "-"}</td>
                    <td className={`px-2 py-1.5 text-right tabular-nums font-medium ${r.change === null || r.change === 0 ? "text-slate-400" : r.change > 0 ? "text-emerald-700" : "text-rose-700"}`}>
                      {r.change === null ? "-" : `${r.change > 0 ? "+" : ""}${fmtQty(r.change)}`}
                    </td>
                    <td className={`px-2 py-1.5 text-right tabular-nums ${r.after !== null && r.after < 0 ? "font-semibold text-rose-700" : "text-slate-700"}`}>
                      {r.after === null || !warehouseId ? "-" : fmtQty(r.after)}{item?.uom && r.after !== null && warehouseId ? ` ${item.uom}` : ""}
                    </td>
                    <td className="px-2 py-1.5">
                      <button type="button" aria-label={`Remove line ${i + 1}`} onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, x) => x !== i) : [blankLine()]))}
                        className="mt-1 text-slate-400 hover:text-rose-500"><Trash2 className="h-4 w-4" /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-2">
          <Button variant="ghost" size="sm" onClick={() => setLines((ls) => [...ls, blankLine()])}>
            <Plus className="h-3.5 w-3.5" /> Add line
          </Button>
        </div>
        <p className="mt-3 flex items-start gap-1.5 text-[11px] text-slate-500">
          <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {mode === "COUNT"
            ? "Enter what you counted; the difference against the books is posted. A rate applies only where the count is higher than the books."
            : "Stock removed is valued at the item's valuation rate (GRN average, else purchase rate). Stock added uses the rate you enter, else that same rate."}
        </p>
      </div>
    </form>
  );
}
