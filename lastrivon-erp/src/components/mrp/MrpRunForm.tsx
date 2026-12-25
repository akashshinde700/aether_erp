"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Play, Plus, Trash2 } from "lucide-react";
import { Button, Card, Field, Input, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { addDaysIso, MRP_DEFAULT_HORIZON_DAYS, MRP_MAX_HORIZON_DAYS } from "@/lib/mrp";
import { MRP_DEMAND_SOURCES, MRP_SUPPLY_SOURCES } from "./meta";

type ItemOption = { id: number; code: string; name: string; type: string; uom: string | null };
type Warehouse = { id: number; code: string; name: string };
type FlagKey = (typeof MRP_DEMAND_SOURCES)[number]["key"] | (typeof MRP_SUPPLY_SOURCES)[number]["key"];
type ManualLine = { key: number; itemId: string; qty: string; date: string; notes: string };

export type MrpRunDefaults = {
  fromNumber?: string;
  horizonDays?: number;
  includeSalesOrders?: boolean;
  includeMinStock?: boolean;
  includeForecast?: boolean;
  includeOpenPOs?: boolean;
  includeRequisitions?: boolean;
  includeWip?: boolean;
  warehouseIds?: number[] | null;
  manualLines?: { itemId: number; qty: number; date: string; notes: string | null }[];
};

let lineKey = 0;

/** Parameters of a new MRP run: horizon, demand and supply sources, stores and manual demand lines. */
export function MrpRunForm({ items, warehouses, defaults, today }: { items: ItemOption[]; warehouses: Warehouse[]; defaults: MrpRunDefaults; today: string }) {
  const router = useRouter();
  const [horizon, setHorizon] = useState(String(defaults.horizonDays ?? MRP_DEFAULT_HORIZON_DAYS));
  const [flags, setFlags] = useState<Record<FlagKey, boolean>>({
    includeSalesOrders: defaults.includeSalesOrders ?? true,
    includeMinStock: defaults.includeMinStock ?? true,
    includeForecast: defaults.includeForecast ?? false,
    includeOpenPOs: defaults.includeOpenPOs ?? true,
    includeRequisitions: defaults.includeRequisitions ?? true,
    includeWip: defaults.includeWip ?? true,
  });
  const activeIds = new Set(warehouses.map((w) => w.id));
  const initialWh = (defaults.warehouseIds ?? []).filter((id) => activeIds.has(id));
  const [allStores, setAllStores] = useState(initialWh.length === 0);
  const [stores, setStores] = useState<number[]>(initialWh);
  const [lines, setLines] = useState<ManualLine[]>(() =>
    (defaults.manualLines ?? []).map((l) => ({ key: ++lineKey, itemId: String(l.itemId), qty: String(l.qty), date: l.date, notes: l.notes ?? "" })),
  );
  const [notes, setNotes] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options: SearchSelectOption[] = useMemo(
    () => items.map((i) => ({ value: i.id, label: `${i.code} — ${i.name}`, sub: i.uom ?? undefined, keywords: i.type })),
    [items],
  );

  const horizonDays = Number(horizon);
  const horizonOk = Number.isInteger(horizonDays) && horizonDays >= 1 && horizonDays <= MRP_MAX_HORIZON_DAYS;
  const horizonEnd = horizonOk ? addDaysIso(today, horizonDays) : null;
  const lineErrors = lines.map((l) => {
    const errs: string[] = [];
    if (!l.itemId) errs.push("pick an item");
    const q = Number(l.qty);
    if (!(q > 0)) errs.push("quantity must be more than zero");
    if (!l.date) errs.push("enter the required date");
    else if (l.date < today || (horizonEnd && l.date > horizonEnd)) errs.push(`date must be between ${today} and ${horizonEnd ?? "the horizon end"}`);
    return errs;
  });
  const noDemand = !flags.includeSalesOrders && !flags.includeMinStock && !flags.includeForecast && lines.length === 0;
  const noStores = !allStores && stores.length === 0;
  const invalid = !horizonOk || noDemand || noStores || lineErrors.some((e) => e.length > 0) || notes.length > 1000;

  const setLine = (key: number, patch: Partial<ManualLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  async function submit() {
    setSubmitted(true);
    setError(null);
    if (invalid) return;
    setBusy(true);
    try {
      const res = await fetch("/api/mrp-runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          horizonDays,
          ...flags,
          warehouseIds: allStores ? null : stores,
          manualLines: lines.map((l) => ({ itemId: Number(l.itemId), qty: Number(l.qty), date: l.date, notes: l.notes.trim() || null })),
          notes: notes.trim() || null,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: number; error?: string };
      if (!res.ok || !json.id) {
        setError(json.error ?? "The run could not be calculated");
        setBusy(false);
        return;
      }
      router.push(`/mrp/${json.id}`);
      router.refresh();
    } catch {
      setError("Network error — the run was not calculated");
      setBusy(false);
    }
  }

  const toggle = (key: FlagKey) => setFlags((f) => ({ ...f, [key]: !f[key] }));
  const showErr = (cond: boolean) => submitted && cond;

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      noValidate
    >
      {defaults.fromNumber && (
        <p className="rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-800 ring-1 ring-indigo-100">
          Parameters copied from {defaults.fromNumber}. The new run recalculates everything from today&apos;s stock and orders.
        </p>
      )}

      <Card title="Horizon">
        <div className="grid gap-4 p-4 sm:grid-cols-3">
          <Field label="Horizon (days)" hint={horizonEnd ? `Demand due up to ${horizonEnd}` : undefined}>
            <Input
              type="number"
              min={1}
              max={MRP_MAX_HORIZON_DAYS}
              step={1}
              inputMode="numeric"
              value={horizon}
              onChange={(e) => setHorizon(e.target.value)}
              aria-invalid={showErr(!horizonOk) || undefined}
            />
            {showErr(!horizonOk) && <p className="mt-1 text-xs text-rose-600">Enter 1 to {MRP_MAX_HORIZON_DAYS} days.</p>}
          </Field>
          <div className="text-sm text-slate-500 sm:col-span-2 sm:pt-6">
            Orders dated before today are planned for today. Lead times move the order date back from the required date; a line is
            <span className="font-medium text-rose-700"> late</span> when that order date has already passed.
          </div>
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Demand">
          <fieldset className="relative space-y-3 p-4">
            <legend className="sr-only">Demand sources</legend>
            {MRP_DEMAND_SOURCES.map((s) => (
              <label key={s.key} className="flex cursor-pointer items-start gap-3">
                <input type="checkbox" className="mt-1 h-4 w-4 accent-indigo-600" checked={flags[s.key]} onChange={() => toggle(s.key)} />
                <span>
                  <span className="block text-sm font-medium text-slate-800">{s.label}</span>
                  <span className="block text-xs text-slate-500">{s.hint}</span>
                </span>
              </label>
            ))}
            {showErr(noDemand) && <p className="text-xs text-rose-600">Choose at least one demand source or add a manual line.</p>}
          </fieldset>
        </Card>
        <Card title="Supply">
          <fieldset className="relative space-y-3 p-4">
            <legend className="sr-only">Supply sources</legend>
            <p className="text-xs text-slate-500">Stock on hand in the counted stores is always netted.</p>
            {MRP_SUPPLY_SOURCES.map((s) => (
              <label key={s.key} className="flex cursor-pointer items-start gap-3">
                <input type="checkbox" className="mt-1 h-4 w-4 accent-indigo-600" checked={flags[s.key]} onChange={() => toggle(s.key)} />
                <span>
                  <span className="block text-sm font-medium text-slate-800">{s.label}</span>
                  <span className="block text-xs text-slate-500">{s.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
        </Card>
      </div>

      <Card title="Stores to count">
        <div className="space-y-3 p-4">
          <label className="flex cursor-pointer items-center gap-3 text-sm">
            <input type="checkbox" className="h-4 w-4 accent-indigo-600" checked={allStores} onChange={() => setAllStores((v) => !v)} />
            <span className="font-medium text-slate-800">All active stores</span>
          </label>
          {!allStores && (
            <div className="flex flex-wrap gap-2" role="group" aria-label="Stores">
              {warehouses.map((w) => {
                const on = stores.includes(w.id);
                return (
                  <button
                    key={w.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setStores((s) => (on ? s.filter((x) => x !== w.id) : [...s, w.id]))}
                    className={`rounded-full px-3 py-1 text-xs font-medium ring-1 ${on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-300 hover:bg-slate-50"}`}
                  >
                    {w.code} · {w.name}
                  </button>
                );
              })}
            </div>
          )}
          {showErr(noStores) && <p className="text-xs text-rose-600">Select at least one store, or count all stores.</p>}
        </div>
      </Card>

      <Card
        title="Manual demand lines"
        actions={
          <Button size="sm" variant="secondary" onClick={() => setLines((ls) => [...ls, { key: ++lineKey, itemId: "", qty: "", date: horizonEnd ?? today, notes: "" }])}>
            <Plus className="h-4 w-4" aria-hidden /> Add line
          </Button>
        }
      >
        <div className="p-4">
          {lines.length === 0 ? (
            <p className="text-sm text-slate-500">Optional: add one-off demand (a tender, a sample lot, an expected order) that is not in sales orders or forecasts.</p>
          ) : (
            <div className="space-y-3">
              {lines.map((l, i) => {
                const errs = submitted ? lineErrors[i] : [];
                return (
                  <div key={l.key} className="grid gap-2 rounded-lg p-2 ring-1 ring-slate-200 sm:grid-cols-12 sm:items-start">
                    <div className="sm:col-span-5">
                      <SearchSelect
                        value={l.itemId}
                        onChange={(v) => setLine(l.key, { itemId: v })}
                        options={options}
                        placeholder="Item…"
                        label={`Item, line ${i + 1}`}
                      />
                    </div>
                    <Input
                      className="sm:col-span-2"
                      type="number"
                      min={0}
                      step="any"
                      inputMode="decimal"
                      placeholder="Qty"
                      aria-label={`Quantity, line ${i + 1}`}
                      value={l.qty}
                      onChange={(e) => setLine(l.key, { qty: e.target.value })}
                    />
                    <Input
                      className="sm:col-span-2"
                      type="date"
                      min={today}
                      max={horizonEnd ?? undefined}
                      aria-label={`Required date, line ${i + 1}`}
                      value={l.date}
                      onChange={(e) => setLine(l.key, { date: e.target.value })}
                    />
                    <Input
                      className="sm:col-span-2"
                      placeholder="Note"
                      maxLength={200}
                      aria-label={`Note, line ${i + 1}`}
                      value={l.notes}
                      onChange={(e) => setLine(l.key, { notes: e.target.value })}
                    />
                    <div className="sm:col-span-1 sm:text-right">
                      <Button size="sm" variant="ghost" className="relative" title="Remove line" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                        <Trash2 className="h-4 w-4" aria-hidden /> <span className="sr-only">Remove line {i + 1}</span>
                      </Button>
                    </div>
                    {errs.length > 0 && <p className="text-xs text-rose-600 sm:col-span-12">Line {i + 1}: {errs.join("; ")}</p>}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      <Card title="Notes">
        <div className="p-4">
          <Textarea rows={2} maxLength={1000} placeholder="Why this run (e.g. weekly plan, new order from a key customer)" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
      </Card>

      {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" onClick={() => router.push("/mrp")} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy}>
          <Play className="h-4 w-4" aria-hidden /> {busy ? "Calculating…" : "Run MRP"}
        </Button>
      </div>
    </form>
  );
}
