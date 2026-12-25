"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowDown, ArrowUp, Copy, Plus, RefreshCcw, Save, Trash2 } from "lucide-react";
import { Button, Field, Input, Select, Textarea, cn } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import {
  AQL_VALUES, MAX_PARAMETERS, MAX_SAMPLES, PARAM_KINDS, PARAM_KIND_LABELS, QUALITY_STAGES, SAMPLING_LABELS, SAMPLING_METHODS, STAGE_HINTS,
  STAGE_LABELS, parseAql, samplingPlan, specText,
} from "@/lib/qualityTemplates";

export type Opt = { value: number; label: string; sub?: string };

export type TemplateFormParam = {
  id: number | null; name: string; kind: string; unit?: string | null; nominal?: number | null; minValue?: number | null; maxValue?: number | null;
  expectedText?: string | null; method?: string | null; instrument?: string | null; isCritical: boolean; isRequired: boolean;
};

export type TemplateFormInitial = {
  id?: number; revision?: number; code: string; name: string; stage: string;
  itemId: number | null; categoryId: number | null; processId: number | null;
  samplingMethod: string; sampleSize: number | null; samplePercent: number | null; aqlLevel: string | null;
  instructions: string | null; isActive: boolean; parameters: TemplateFormParam[];
};

type Row = {
  key: string; id: number | null; name: string; kind: string; unit: string; nominal: string; tol: string; minValue: string; maxValue: string;
  expectedText: string; method: string; instrument: string; isCritical: boolean; isRequired: boolean;
};
type Scope = "GENERAL" | "ITEM" | "CATEGORY";

let rowSeq = 0;
const newKey = () => `r${++rowSeq}`;
const str = (v: number | string | null | undefined) => (v === null || v === undefined ? "" : String(v));
const blankRow = (kind = "NUMERIC"): Row => ({
  key: newKey(), id: null, name: "", kind, unit: "", nominal: "", tol: "", minValue: "", maxValue: "", expectedText: "", method: "", instrument: "",
  isCritical: false, isRequired: true,
});
const rowOf = (p: TemplateFormParam): Row => ({
  key: newKey(), id: p.id, name: p.name, kind: p.kind, unit: str(p.unit), nominal: str(p.nominal), tol: "", minValue: str(p.minValue),
  maxValue: str(p.maxValue), expectedText: str(p.expectedText), method: str(p.method), instrument: str(p.instrument), isCritical: p.isCritical,
  isRequired: p.isRequired,
});
/** "" → null, "12.5" → 12.5, garbage → NaN. */
function numOf(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  return /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : Number.NaN;
}
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

function rowError(r: Row, dupes: Set<string>): string | null {
  if (!r.name.trim()) return "Name the parameter";
  if (dupes.has(r.name.trim().replace(/\s+/g, " ").toLowerCase())) return "This name is used twice";
  if (r.kind !== "NUMERIC") return null;
  const nominal = numOf(r.nominal);
  const min = numOf(r.minValue);
  const max = numOf(r.maxValue);
  if ([nominal, min, max].some((v) => v !== null && Number.isNaN(v))) return "Nominal, min and max must be numbers";
  if (min !== null && max !== null && min > max) return "The minimum is above the maximum";
  if (nominal !== null && ((min !== null && nominal < min) || (max !== null && nominal > max))) return "The nominal lies outside the limits";
  if (r.isCritical && min === null && max === null) return "A critical measured parameter needs a min or a max";
  return null;
}

/** Create / edit a quality template with its parameter grid; every save of an existing template is a new revision. */
export function TemplateForm({ initial, items, categories, processes, cancelHref }: {
  initial: TemplateFormInitial; items: Opt[]; categories: Opt[]; processes: Opt[]; cancelHref: string;
}) {
  const router = useRouter();
  const editing = initial.id !== undefined;
  const [code, setCode] = useState(initial.code);
  const [name, setName] = useState(initial.name);
  const [stage, setStage] = useState(initial.stage || "INCOMING");
  const [scope, setScope] = useState<Scope>(initial.itemId ? "ITEM" : initial.categoryId ? "CATEGORY" : "GENERAL");
  const [itemId, setItemId] = useState(str(initial.itemId));
  const [categoryId, setCategoryId] = useState(str(initial.categoryId));
  const [processId, setProcessId] = useState(str(initial.processId));
  const [method, setMethod] = useState(initial.samplingMethod || "FIXED");
  const [sampleSize, setSampleSize] = useState(str(initial.sampleSize ?? (initial.samplingMethod === "FIXED" || !initial.samplingMethod ? 5 : null)));
  const [samplePercent, setSamplePercent] = useState(str(initial.samplePercent ?? 10));
  const [aql, setAql] = useState<string>(parseAql(initial.aqlLevel) ?? "2.5");
  const [instructions, setInstructions] = useState(initial.instructions ?? "");
  const [isActive, setIsActive] = useState(initial.isActive);
  const [rows, setRows] = useState<Row[]>(() => (initial.parameters.length ? initial.parameters.map(rowOf) : [blankRow()]));
  const [lotQty, setLotQty] = useState("100");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tried, setTried] = useState(false);
  const [dirty, setDirty] = useState(false);
  const focusNext = useRef<{ r: number; c: string } | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);

  useEffect(() => {
    if (!dirty || busy) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, busy]);

  useEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    tableRef.current?.querySelector<HTMLElement>(`[data-r="${target.r}"][data-c="${target.c}"]`)?.focus();
  }, [rows]);

  const touch = () => { if (!dirty) setDirty(true); };
  const update = (key: string, patch: Partial<Row>) => {
    touch();
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };
  const move = (i: number, d: -1 | 1) => {
    touch();
    setRows((rs) => {
      const j = i + d;
      if (j < 0 || j >= rs.length) return rs;
      const next = [...rs];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  };
  const addRow = (kind = "NUMERIC", focus = true) => {
    if (rows.length >= MAX_PARAMETERS) return;
    touch();
    if (focus) focusNext.current = { r: rows.length, c: "name" };
    setRows((rs) => [...rs, blankRow(kind)]);
  };
  const duplicateRow = (i: number) => {
    if (rows.length >= MAX_PARAMETERS) return;
    touch();
    setRows((rs) => [...rs.slice(0, i + 1), { ...rs[i], key: newKey(), id: null, name: `${rs[i].name} (2)` }, ...rs.slice(i + 1)]);
  };
  const applyTol = (r: Row) => {
    const nominal = numOf(r.nominal);
    const tol = numOf(r.tol);
    if (nominal === null || tol === null || Number.isNaN(nominal) || Number.isNaN(tol) || tol < 0) return;
    update(r.key, { minValue: String(r6(nominal - tol)), maxValue: String(r6(nominal + tol)), tol: "" });
  };

  const dupes = useMemo(() => {
    const seen = new Map<string, number>();
    for (const r of rows) {
      const k = r.name.trim().replace(/\s+/g, " ").toLowerCase();
      if (k) seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
  }, [rows]);
  const rowErrors = rows.map((r) => rowError(r, dupes));

  const headerErrors: string[] = [];
  const codeUp = code.trim().toUpperCase();
  if (codeUp.length < 2 || codeUp.length > 30 || !/^[A-Z0-9][A-Z0-9._/-]*$/.test(codeUp)) headerErrors.push("Code: 2–30 letters, digits or - _ . /");
  if (!name.trim()) headerErrors.push("Give the template a name");
  if (scope === "ITEM" && !itemId) headerErrors.push("Pick the item this template is for");
  if (scope === "CATEGORY" && !categoryId) headerErrors.push("Pick the item category");
  if (method === "FIXED") {
    const n = Number(sampleSize);
    if (!Number.isInteger(n) || n < 1 || n > MAX_SAMPLES) headerErrors.push(`Fixed sample size must be 1–${MAX_SAMPLES}`);
  }
  if (method === "PERCENT") {
    const p = Number(samplePercent);
    if (!Number.isFinite(p) || p <= 0 || p > 100) headerErrors.push("Sample percentage must be above 0 and up to 100");
  }
  if (!rows.length) headerErrors.push("Add at least one parameter");
  const invalid = headerErrors.length > 0 || rowErrors.some(Boolean);

  const preview = samplingPlan(
    { samplingMethod: method, sampleSize: Number(sampleSize) || null, samplePercent: Number(samplePercent) || null, aqlLevel: method === "AQL" ? aql : null },
    Number(lotQty) || null,
  );

  function onGridKey(e: KeyboardEvent<HTMLTableElement>) {
    const el = e.target as HTMLElement;
    if (e.key !== "Enter" || el.tagName !== "INPUT" || (el as HTMLInputElement).type === "checkbox") return;
    e.preventDefault();
    const r = Number(el.dataset.r);
    const c = el.dataset.c ?? "name";
    if (c === "tol") {
      const row = rows[r];
      if (row) applyTol(row);
    }
    if (r + 1 < rows.length) {
      tableRef.current?.querySelector<HTMLElement>(`[data-r="${r + 1}"][data-c="${c}"]`)?.focus();
    } else if (rows[r]?.name.trim()) {
      focusNext.current = { r: rows.length, c: "name" };
      addRow(rows[r].kind, false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (invalid) {
      setError("Fix the highlighted fields first.");
      return;
    }
    const body = {
      code: codeUp, name: name.trim(), stage,
      itemId: scope === "ITEM" ? Number(itemId) : null,
      categoryId: scope === "CATEGORY" ? Number(categoryId) : null,
      processId: stage === "IN_PROCESS" && processId ? Number(processId) : null,
      samplingMethod: method,
      sampleSize: method === "FIXED" ? Number(sampleSize) : null,
      samplePercent: method === "PERCENT" ? Number(samplePercent) : null,
      aqlLevel: method === "AQL" ? `II/${aql}` : null,
      instructions: instructions.trim() || null,
      isActive,
      revision: initial.revision,
      parameters: rows.map((r, i) => ({
        id: r.id, sequence: (i + 1) * 10, name: r.name.trim(), kind: r.kind, unit: r.kind === "NUMERIC" ? r.unit.trim() || null : null,
        nominal: r.kind === "NUMERIC" ? numOf(r.nominal) : null, minValue: r.kind === "NUMERIC" ? numOf(r.minValue) : null,
        maxValue: r.kind === "NUMERIC" ? numOf(r.maxValue) : null, expectedText: r.kind === "NUMERIC" ? null : r.expectedText.trim() || null,
        method: r.method.trim() || null, instrument: r.instrument.trim() || null, isCritical: r.isCritical, isRequired: r.isRequired,
      })),
    };
    setBusy(true);
    setError("");
    try {
      const res = await fetch(editing ? `/api/quality-templates/${initial.id}` : "/api/quality-templates", {
        method: editing ? "PUT" : "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save the template");
      setDirty(false);
      router.push(`/quality-templates/${data.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the template");
      setBusy(false);
    }
  }

  const showErr = (cond: boolean) => tried && cond;
  const cellCls = "px-1.5 py-1 align-top";
  const inputCls = "px-2! py-1.5! text-xs";

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {editing && (
        <div className="rounded-lg bg-indigo-50 px-4 py-2.5 text-xs text-indigo-800 ring-1 ring-indigo-100">
          Saving creates revision <b>r{(initial.revision ?? 1) + 1}</b>. Inspections already recorded keep the limits their readings were judged against.
        </div>
      )}

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Code *" hint="Unique, e.g. QT-IN-RB40">
            <Input value={code} maxLength={30} autoFocus={!editing} aria-invalid={showErr(codeUp.length < 2)}
              onChange={(e) => { touch(); setCode(e.target.value.toUpperCase()); }} placeholder="QT-IN-RB40"
              className={cn(showErr(headerErrors.some((h) => h.startsWith("Code"))) && "ring-rose-400!")} />
          </Field>
          <Field label="Name *" className="lg:col-span-2">
            <Input value={name} maxLength={150} onChange={(e) => { touch(); setName(e.target.value); }} placeholder="Round bar SS316 — incoming inspection"
              className={cn(showErr(!name.trim()) && "ring-rose-400!")} />
          </Field>
          <Field label="Status">
            <label className="flex items-center gap-2 rounded-md px-1 py-2 text-sm text-slate-700">
              <input type="checkbox" checked={isActive} onChange={(e) => { touch(); setIsActive(e.target.checked); }} className="h-4 w-4 rounded border-slate-300" />
              Active (offered for new inspections)
            </label>
          </Field>
          <Field label="Inspection stage *" hint={STAGE_HINTS[stage as keyof typeof STAGE_HINTS]}>
            <Select value={stage} onChange={(e) => { touch(); setStage(e.target.value); }}>
              {QUALITY_STAGES.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}
            </Select>
          </Field>
          <Field label="Applies to">
            <Select value={scope} onChange={(e) => { touch(); setScope(e.target.value as Scope); }}>
              <option value="GENERAL">All items (stage default)</option>
              <option value="CATEGORY">An item category</option>
              <option value="ITEM">One item</option>
            </Select>
          </Field>
          {scope === "ITEM" && (
            <Field label="Item *" className="lg:col-span-2">
              <SearchSelect value={itemId} onChange={(v) => { touch(); setItemId(v); }} options={items} label="Item" placeholder="Pick the item"
                className={cn(showErr(!itemId) && "ring-rose-400!")} />
            </Field>
          )}
          {scope === "CATEGORY" && (
            <Field label="Item category *" className="lg:col-span-2">
              <SearchSelect value={categoryId} onChange={(v) => { touch(); setCategoryId(v); }} options={categories} label="Category" placeholder="Pick the category"
                className={cn(showErr(!categoryId) && "ring-rose-400!")} />
            </Field>
          )}
          {scope === "GENERAL" && <div className="hidden lg:col-span-2 lg:block" />}
          {stage === "IN_PROCESS" && (
            <Field label="Process (optional)" hint="First-off / patrol checks for this operation" className="lg:col-span-2">
              <SearchSelect value={processId} onChange={(v) => { touch(); setProcessId(v); }} options={processes} label="Process" placeholder="Any operation" />
            </Field>
          )}
        </div>
      </div>

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h3 className="mb-3 text-sm font-semibold text-slate-800">Sampling</h3>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Sampling rule">
            <Select value={method} onChange={(e) => { touch(); setMethod(e.target.value); }}>
              {SAMPLING_METHODS.map((m) => <option key={m} value={m}>{SAMPLING_LABELS[m]}</option>)}
            </Select>
          </Field>
          {method === "FIXED" && (
            <Field label="Samples per lot *" hint="Capped at the lot size">
              <Input type="number" min={1} max={MAX_SAMPLES} step={1} value={sampleSize} onChange={(e) => { touch(); setSampleSize(e.target.value); }}
                className={cn(showErr(headerErrors.some((h) => h.startsWith("Fixed"))) && "ring-rose-400!")} />
            </Field>
          )}
          {method === "PERCENT" && (
            <Field label="Percent of lot *" hint="Rounded up, at least 1">
              <Input type="number" min={0.01} max={100} step="any" value={samplePercent} onChange={(e) => { touch(); setSamplePercent(e.target.value); }}
                className={cn(showErr(headerErrors.some((h) => h.startsWith("Sample percentage"))) && "ring-rose-400!")} />
            </Field>
          )}
          {method === "AQL" && (
            <Field label="AQL (general level II)" hint="Single sampling, normal inspection">
              <Select value={aql} onChange={(e) => { touch(); setAql(e.target.value); }}>
                {AQL_VALUES.map((a) => <option key={a} value={a}>AQL {a}</option>)}
              </Select>
            </Field>
          )}
          {method === "FULL" && <div className="text-xs leading-5 text-slate-500 sm:pt-6">Every unit of the lot is inspected (up to {MAX_SAMPLES}).</div>}
          <Field label="Try a lot quantity" hint="Preview only">
            <Input type="number" min={1} step="any" value={lotQty} onChange={(e) => setLotQty(e.target.value)} />
          </Field>
          <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600 ring-1 ring-slate-200">
            {preview.ok ? (
              <>
                <div className="font-semibold text-slate-800">Inspect {preview.plan.sampleSize} · accept on ≤ {preview.plan.acceptanceNumber} NG</div>
                <div>{preview.plan.summary}</div>
              </>
            ) : <span className="text-amber-700">{preview.error}</span>}
            <div className="mt-1 text-slate-400">Any NG on a critical parameter fails the lot. <Link href="/quality-templates/aql" className="text-indigo-600 hover:underline">AQL tables</Link></div>
          </div>
        </div>
        <Field label="Instructions for the inspector" className="mt-4">
          <Textarea value={instructions} maxLength={4000} rows={2} onChange={(e) => { touch(); setInstructions(e.target.value); }}
            placeholder="Gauge calibration due dates, sample positions, test certificates to verify…" />
        </Field>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Parameters <span className="font-normal text-slate-400">({rows.length}/{MAX_PARAMETERS})</span></h3>
            <p className="text-[11px] text-slate-500">Enter moves down a column; on the last row it adds a parameter. Type a tolerance in ± and press Enter to fill min / max.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => addRow("NUMERIC")} disabled={rows.length >= MAX_PARAMETERS}><Plus className="h-3.5 w-3.5" />Measured value</Button>
            <Button size="sm" variant="secondary" onClick={() => addRow("VISUAL")} disabled={rows.length >= MAX_PARAMETERS}><Plus className="h-3.5 w-3.5" />Visual check</Button>
            <Button size="sm" variant="secondary" onClick={() => addRow("PASS_FAIL")} disabled={rows.length >= MAX_PARAMETERS}><Plus className="h-3.5 w-3.5" />Gauge OK / NG</Button>
            <Button size="sm" variant="secondary" onClick={() => addRow("TEXT")} disabled={rows.length >= MAX_PARAMETERS}><Plus className="h-3.5 w-3.5" />Text record</Button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table ref={tableRef} onKeyDown={onGridKey} className="min-w-[1180px] w-full border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 text-left text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2 w-8">#</th>
                <th className="px-1.5 py-2 min-w-[170px]">Parameter *</th>
                <th className="px-1.5 py-2 w-[130px]">Kind</th>
                <th className="px-1.5 py-2 w-[64px]">Unit</th>
                <th className="px-1.5 py-2 w-[76px]">Nominal</th>
                <th className="px-1.5 py-2 w-[60px]" title="Tolerance: fills min and max from the nominal">±</th>
                <th className="px-1.5 py-2 w-[76px]">Min</th>
                <th className="px-1.5 py-2 w-[76px]">Max</th>
                <th className="px-1.5 py-2 min-w-[150px]">Expected / criterion</th>
                <th className="px-1.5 py-2 min-w-[110px]">Method</th>
                <th className="px-1.5 py-2 min-w-[110px]">Instrument</th>
                <th className="px-1.5 py-2 text-center" title="Any NG reading fails the lot">Critical</th>
                <th className="px-1.5 py-2 text-center" title="Every sample needs a reading">Req.</th>
                <th className="px-1.5 py-2 min-w-[120px]">Specification</th>
                <th className="px-1.5 py-2 w-[108px]" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const err = rowErrors[i];
                const numeric = r.kind === "NUMERIC";
                const spec = specText({
                  kind: r.kind, unit: r.unit || null, nominal: numOf(r.nominal), minValue: numOf(r.minValue), maxValue: numOf(r.maxValue), expectedText: r.expectedText || null,
                });
                return (
                  <tr key={r.key} className={cn("border-t border-slate-100", tried && err && "bg-rose-50/60")}>
                    <td className="px-2 py-1 align-top pt-2.5 text-slate-400">{i + 1}</td>
                    <td className={cellCls}>
                      <Input data-r={i} data-c="name" value={r.name} maxLength={120} aria-label={`Parameter ${i + 1} name`} placeholder={numeric ? "Outside diameter" : "Surface finish"}
                        onChange={(e) => update(r.key, { name: e.target.value })} className={cn(inputCls, tried && err && /name|twice/i.test(err) && "ring-rose-400!")} />
                      {tried && err && <div className="mt-1 text-[11px] text-rose-600">{err}</div>}
                      {r.id === null && editing && <div className="mt-0.5 text-[10px] text-emerald-600">new</div>}
                    </td>
                    <td className={cellCls}>
                      <Select data-r={i} data-c="kind" value={r.kind} aria-label={`Parameter ${i + 1} kind`} className={inputCls}
                        onChange={(e) => update(r.key, { kind: e.target.value })}>
                        {PARAM_KINDS.map((k) => <option key={k} value={k}>{PARAM_KIND_LABELS[k]}</option>)}
                      </Select>
                    </td>
                    <td className={cellCls}><Input data-r={i} data-c="unit" value={r.unit} maxLength={20} disabled={!numeric} aria-label={`Parameter ${i + 1} unit`} placeholder={numeric ? "mm" : ""} onChange={(e) => update(r.key, { unit: e.target.value })} className={inputCls} /></td>
                    <td className={cellCls}><Input data-r={i} data-c="nominal" value={r.nominal} inputMode="decimal" disabled={!numeric} aria-label={`Parameter ${i + 1} nominal`} onChange={(e) => update(r.key, { nominal: e.target.value })} className={inputCls} /></td>
                    <td className={cellCls}><Input data-r={i} data-c="tol" value={r.tol} inputMode="decimal" disabled={!numeric} aria-label={`Parameter ${i + 1} tolerance`} placeholder="±" onBlur={() => applyTol(r)} onChange={(e) => update(r.key, { tol: e.target.value })} className={inputCls} /></td>
                    <td className={cellCls}><Input data-r={i} data-c="min" value={r.minValue} inputMode="decimal" disabled={!numeric} aria-label={`Parameter ${i + 1} minimum`} onChange={(e) => update(r.key, { minValue: e.target.value })} className={cn(inputCls, tried && err && /min|limit|number/i.test(err) && "ring-rose-400!")} /></td>
                    <td className={cellCls}><Input data-r={i} data-c="max" value={r.maxValue} inputMode="decimal" disabled={!numeric} aria-label={`Parameter ${i + 1} maximum`} onChange={(e) => update(r.key, { maxValue: e.target.value })} className={cn(inputCls, tried && err && /max|limit|number/i.test(err) && "ring-rose-400!")} /></td>
                    <td className={cellCls}><Input data-r={i} data-c="expected" value={r.expectedText} maxLength={200} disabled={numeric} aria-label={`Parameter ${i + 1} expected`} placeholder={numeric ? "" : r.kind === "TEXT" ? "Exact text, or blank to record" : "No burrs, dents or rust"} onChange={(e) => update(r.key, { expectedText: e.target.value })} className={inputCls} /></td>
                    <td className={cellCls}><Input data-r={i} data-c="method" value={r.method} maxLength={120} aria-label={`Parameter ${i + 1} method`} placeholder="Measure at 3 points" onChange={(e) => update(r.key, { method: e.target.value })} className={inputCls} /></td>
                    <td className={cellCls}><Input data-r={i} data-c="instrument" value={r.instrument} maxLength={120} aria-label={`Parameter ${i + 1} instrument`} placeholder="Vernier 0–150" onChange={(e) => update(r.key, { instrument: e.target.value })} className={inputCls} /></td>
                    <td className={cn(cellCls, "pt-2.5 text-center")}><input type="checkbox" checked={r.isCritical} aria-label={`Parameter ${i + 1} critical`} onChange={(e) => update(r.key, { isCritical: e.target.checked })} className="h-4 w-4 rounded border-slate-300 accent-rose-600" /></td>
                    <td className={cn(cellCls, "pt-2.5 text-center")}><input type="checkbox" checked={r.isRequired} aria-label={`Parameter ${i + 1} required`} onChange={(e) => update(r.key, { isRequired: e.target.checked })} className="h-4 w-4 rounded border-slate-300" /></td>
                    <td className={cn(cellCls, "pt-2.5 text-slate-600")}>{spec}</td>
                    <td className={cn(cellCls, "whitespace-nowrap pt-1.5")}>
                      <button type="button" onClick={() => move(i, -1)} disabled={i === 0} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30" aria-label={`Move parameter ${i + 1} up`}><ArrowUp className="h-3.5 w-3.5" /></button>
                      <button type="button" onClick={() => move(i, 1)} disabled={i === rows.length - 1} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30" aria-label={`Move parameter ${i + 1} down`}><ArrowDown className="h-3.5 w-3.5" /></button>
                      <button type="button" onClick={() => duplicateRow(i)} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={`Duplicate parameter ${i + 1}`}><Copy className="h-3.5 w-3.5" /></button>
                      <button type="button" onClick={() => { touch(); setRows((rs) => rs.filter((x) => x.key !== r.key)); }} disabled={rows.length === 1} className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30" aria-label={`Remove parameter ${i + 1}`}><Trash2 className="h-3.5 w-3.5" /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {tried && headerErrors.length > 0 && (
        <ul className="list-inside list-disc rounded-lg bg-rose-50 px-4 py-2 text-xs text-rose-700 ring-1 ring-rose-100">
          {headerErrors.map((h) => <li key={h}>{h}</li>)}
        </ul>
      )}
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-3 border-t border-slate-200 bg-white/95 px-1 py-3 backdrop-blur">
        {error && <span className="mr-auto text-sm text-rose-600" role="alert">{error}</span>}
        {dirty && !error && <span className="mr-auto text-xs text-amber-600">Unsaved changes</span>}
        <Link href={cancelHref} className="rounded-md px-3.5 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">Cancel</Link>
        <Button type="submit" disabled={busy}>
          {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          {editing ? `Save as r${(initial.revision ?? 1) + 1}` : "Create template"}
        </Button>
      </div>
    </form>
  );
}
