"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { CheckCheck, ChevronLeft, ChevronRight, RefreshCcw, RotateCcw, Save, ShieldCheck } from "lucide-react";
import { Button, Field, Input, Select, Textarea, cn } from "@/components/ui";
import { ResultChip } from "./bits";
import { CELL_CHECK_BASE, CELL_INPUT_BASE, CELL_VIEW_BASE, cellTone, checkTone } from "./gridTone";
import {
  evaluateReadings, judgeReading, parseReading, specText, type Evaluation, type ParamSpec, type ReadingRecord, type ReadingResult,
} from "@/lib/qualityTemplates";

export type GridReading = {
  parameterId: number; sampleNo: number; numericValue: number | null; passFail: boolean | null; textValue: string | null;
  /** OK / NG as judged when the reading was saved (used once the result is recorded). */
  result?: ReadingResult | null;
};

type Cell = { v: string; pf: boolean | null; t: string };
const EMPTY: Cell = { v: "", pf: null, t: "" };
const PAGE = 10;
const keyOf = (pid: number, s: number) => `${pid}:${s}`;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

function cellsFrom(initial: GridReading[]): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  for (const m of initial) {
    out[keyOf(m.parameterId, m.sampleNo)] = {
      v: m.numericValue === null || m.numericValue === undefined ? "" : String(m.numericValue), pf: m.passFail ?? null, t: m.textValue ?? "",
    };
  }
  return out;
}

function storedFrom(initial: GridReading[]): Record<string, ReadingResult> {
  const out: Record<string, ReadingResult> = {};
  for (const m of initial) if (m.result) out[keyOf(m.parameterId, m.sampleNo)] = m.result;
  return out;
}

function judge(p: ParamSpec, c: Cell | undefined): { result: ReadingResult | null; invalid: boolean } {
  if (!c) return { result: null, invalid: false };
  if (p.kind === "NUMERIC") {
    const v = parseReading(c.v);
    if (v === null) return { result: null, invalid: false };
    if (!Number.isFinite(v)) return { result: null, invalid: true };
    return { result: judgeReading(p, { value: v }), invalid: false };
  }
  if (p.kind === "TEXT") return { result: judgeReading(p, { text: c.t, passFail: c.pf === false ? false : null }), invalid: false };
  return { result: judgeReading(p, { passFail: c.pf }), invalid: false };
}

/**
 * Samples × parameters grid: numeric readings outside min / max turn red as they are typed, checks
 * toggle OK / NG, and the automatic result (critical NG → FAIL; non-critical NG above the acceptance
 * number → FAIL; else PASS once complete) is shown live with the same rules the server applies.
 * Once the result is recorded the grid shows the readings as they were judged then (stored OK / NG and
 * the recorded automatic result), not as the current template revision would judge them.
 */
export function MeasurementGrid({
  qcId, qcNumber, parameters, sampleSize, acceptanceNumber, lotQty, uom, initial, editable, finalResult, acceptedQty, rejectedQty,
  readingsVersion, recordedAuto, gate,
}: {
  qcId: number; qcNumber: string; parameters: ParamSpec[]; sampleSize: number; acceptanceNumber: number; lotQty: number | null; uom: string | null;
  initial: GridReading[]; editable: boolean; finalResult: string; acceptedQty: number | null; rejectedQty: number | null;
  /** Version of `initial` on the server; saves carry it so someone else's newer readings are not overwritten. */
  readingsVersion?: string;
  /** The automatic result recorded with the decision (from the audit trail), for decided inspections. */
  recordedAuto?: Evaluation["autoResult"] | null;
  /** Round 3: a QC-gate check also records the reject disposition (sign-off and the disposition run on the server). */
  gate?: { dispositions: { value: string; label: string }[]; defaultDisposition: string | null } | null;
}) {
  const router = useRouter();
  const params = useMemo(() => [...parameters].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id - b.id), [parameters]);
  const [cells, setCells] = useState<Record<string, Cell>>(() => cellsFrom(initial));
  const [version, setVersion] = useState(readingsVersion);
  const decided = finalResult !== "PENDING";
  const stored = useMemo(() => (decided ? storedFrom(initial) : null), [decided, initial]);
  const [page, setPage] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"" | "save" | "final">("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showMissing, setShowMissing] = useState(false);
  const [choice, setChoice] = useState<"AUTO" | "PASS" | "FAIL">("AUTO");
  const [reason, setReason] = useState("");
  const [accepted, setAccepted] = useState("");
  const [rejected, setRejected] = useState("");
  const [qtyTouched, setQtyTouched] = useState(false);
  const [disposition, setDisposition] = useState(gate?.defaultDisposition ?? "");
  const tableRef = useRef<HTMLTableElement>(null);
  const pages = Math.max(1, Math.ceil(sampleSize / PAGE));
  const from = page * PAGE + 1;
  const to = Math.min(sampleSize, from + PAGE - 1);
  const samples = Array.from({ length: to - from + 1 }, (_, i) => from + i);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const judged = useMemo(() => {
    const map: Record<string, { result: ReadingResult | null; invalid: boolean }> = {};
    const readings: ReadingRecord[] = [];
    let invalid = 0;
    for (const p of params) {
      for (let s = 1; s <= sampleSize; s++) {
        const k = keyOf(p.id, s);
        // A recorded inspection keeps the verdict each reading got when it was saved.
        const j = stored ? { result: stored[k] ?? null, invalid: false } : judge(p, cells[k]);
        map[k] = j;
        if (j.invalid) invalid += 1;
        if (j.result) readings.push({ parameterId: p.id, sampleNo: s, result: j.result });
      }
    }
    return { map, readings, invalid };
  }, [cells, params, sampleSize, stored]);
  const evaluation = useMemo(() => evaluateReadings(params, judged.readings, sampleSize, acceptanceNumber), [params, judged.readings, sampleSize, acceptanceNumber]);
  const auto = decided && recordedAuto ? recordedAuto : evaluation.autoResult;
  const final = choice === "AUTO" ? (auto === "INCOMPLETE" ? null : auto) : choice;
  const overridden = final !== null && final !== auto;
  const lot = lotQty ?? 0;

  // Default the quantities from the result until the inspector types their own split.
  const defaultAccepted = final === "PASS" ? lot : 0;
  const acceptedNum = qtyTouched ? Number(accepted) : defaultAccepted;
  const rejectedNum = qtyTouched ? Number(rejected) : final === "PASS" ? 0 : lot;
  const qtyError = !final ? "" : !Number.isFinite(acceptedNum) || !Number.isFinite(rejectedNum) || acceptedNum < 0 || rejectedNum < 0
    ? "Quantities must be zero or more"
    : lotQty !== null && Math.abs(acceptedNum + rejectedNum - lot) > 0.0005 ? `Accepted + rejected must equal the lot (${r3(lot)})`
      : final === "FAIL" && !(rejectedNum > 0) ? "A failed lot needs a rejected quantity"
        : final === "PASS" && lot > 0 && !(acceptedNum > 0) ? "A passed lot needs an accepted quantity" : "";
  const reasonError = overridden && reason.trim().length < 5 ? "Give the reason for overriding the automatic result (at least 5 characters)" : "";
  const passBlocked = final === "PASS" && !evaluation.complete;

  function setCell(pid: number, s: number, patch: Partial<Cell>) {
    if (!editable) return;
    setDirty(true);
    setNotice("");
    setCells((cs) => ({ ...cs, [keyOf(pid, s)]: { ...(cs[keyOf(pid, s)] ?? EMPTY), ...patch } }));
  }
  function allOk(p: ParamSpec) {
    if (!editable) return;
    setDirty(true);
    setCells((cs) => {
      const next = { ...cs };
      for (let s = 1; s <= sampleSize; s++) next[keyOf(p.id, s)] = { ...(next[keyOf(p.id, s)] ?? EMPTY), pf: true };
      return next;
    });
  }
  function focusCell(pi: number, s: number) {
    if (s < from || s > to) {
      const target = Math.floor((s - 1) / PAGE);
      if (target < 0 || target >= pages) return;
      setPage(target);
      requestAnimationFrame(() => tableRef.current?.querySelector<HTMLElement>(`[data-pi="${pi}"][data-s="${s}"]`)?.focus());
      return;
    }
    tableRef.current?.querySelector<HTMLElement>(`[data-pi="${pi}"][data-s="${s}"]`)?.focus();
  }
  function onKey(e: KeyboardEvent<HTMLTableElement>) {
    const el = e.target as HTMLElement;
    if (el.dataset.pi === undefined) return;
    const pi = Number(el.dataset.pi);
    const s = Number(el.dataset.s);
    const p = params[pi];
    const isButton = el.tagName === "BUTTON";
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = pi + (e.key === "ArrowDown" ? 1 : -1);
      if (next >= 0 && next < params.length) focusCell(next, s);
      return;
    }
    if (isButton && p) {
      const k = e.key.toLowerCase();
      if (k === "o" || k === "1" || k === "k") { e.preventDefault(); setCell(p.id, s, { pf: true }); return; }
      if (k === "n" || k === "0") { e.preventDefault(); setCell(p.id, s, { pf: false }); return; }
      if (k === "delete" || k === "backspace") { e.preventDefault(); setCell(p.id, s, { pf: null }); return; }
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); focusCell(pi, s + (e.key === "ArrowRight" ? 1 : -1)); return; }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const dir = e.shiftKey ? -1 : 1;
      const ns = s + dir;
      if (ns >= 1 && ns <= sampleSize) focusCell(pi, ns);
      else if (dir > 0 && pi + 1 < params.length) focusCell(pi + 1, 1);
    }
  }

  function payload() {
    const out: Record<string, unknown>[] = [];
    for (const p of params) {
      for (let s = 1; s <= sampleSize; s++) {
        const c = cells[keyOf(p.id, s)];
        if (!c) continue;
        if (p.kind === "NUMERIC") {
          if (c.v.trim()) out.push({ parameterId: p.id, sampleNo: s, value: c.v.trim() });
        } else if (p.kind === "TEXT") {
          if (c.t.trim() || c.pf === false) out.push({ parameterId: p.id, sampleNo: s, text: c.t.trim() || null, passFail: c.pf === false ? false : null });
        } else if (c.pf !== null) out.push({ parameterId: p.id, sampleNo: s, passFail: c.pf });
      }
    }
    return out;
  }

  async function send(path: string, body: Record<string, unknown>) {
    const res = await fetch(`/api/quality/${qcId}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  async function saveDraft() {
    if (judged.invalid) { setError(`${judged.invalid} reading${judged.invalid === 1 ? " is" : "s are"} not a number — fix the amber cells`); return; }
    setBusy("save"); setError(""); setNotice("");
    try {
      const data = await send("measurements", { measurements: payload(), baseVersion: version ?? null });
      setDirty(false);
      if (typeof data.readingsVersion === "string") setVersion(data.readingsVersion);
      setNotice(`Saved ${data.saved} reading${data.saved === 1 ? "" : "s"}.`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the readings");
    } finally {
      setBusy("");
    }
  }

  async function finalise() {
    setShowMissing(true);
    if (judged.invalid) { setError(`${judged.invalid} reading${judged.invalid === 1 ? " is" : "s are"} not a number — fix the amber cells`); return; }
    if (!final) { setError("The readings are incomplete: record the missing ones, or choose FAIL and give a reason."); return; }
    if (passBlocked) { setError("A lot can only pass with every required reading recorded."); return; }
    if (reasonError || qtyError) { setError(reasonError || qtyError); return; }
    const needsDisposition = !!gate && rejectedNum > 0;
    if (needsDisposition && !disposition) { setError("Choose what happens to the rejected quantity (reject disposition)."); return; }
    const msg = `Record ${qcNumber} as ${final}${overridden ? ` (overriding the automatic ${auto === "INCOMPLETE" ? "result" : auto})` : ""}?\n`
      + `Accepted ${r3(acceptedNum)} · rejected ${r3(rejectedNum)}${uom ? ` ${uom}` : ""}. Readings are locked afterwards.`;
    if (!window.confirm(msg)) return;
    setBusy("final"); setError("");
    try {
      const data = await send("evaluate", {
        measurements: payload(), result: final, overrideReason: overridden ? reason.trim() : undefined, acceptedQty: acceptedNum, rejectedQty: rejectedNum,
        baseVersion: version ?? null, ...(needsDisposition ? { rejectDisposition: disposition } : {}),
      });
      setDirty(false);
      if (data?.dispositionPending) setNotice(`Result recorded. Disposition pending: ${data.dispositionReason ?? data.dispositionError ?? "retry from the disposition panel"}`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not record the result");
    } finally {
      setBusy("");
    }
  }

  function reset() {
    if (dirty && !window.confirm("Discard the readings you have not saved?")) return;
    setCells(cellsFrom(initial));
    setVersion(readingsVersion);
    setDirty(false);
    setError("");
  }

  const criticalLabel = evaluation.criticalNg.slice(0, 3).map((c) => `${c.name} #${c.sampleNo}`).join(", ");

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg bg-slate-50 px-4 py-3 text-xs text-slate-600 ring-1 ring-slate-200" aria-live="polite">
        <div className="flex items-center gap-2">
          <span className="font-medium text-slate-500">Automatic result</span>
          <ResultChip result={auto} size="lg" />
        </div>
        <div><b className="tabular-nums text-slate-800">{evaluation.recordedReadings}</b> readings · {evaluation.missingCount ? <span className="text-amber-700">{evaluation.missingCount} required missing</span> : "all required recorded"}</div>
        <div className={cn(evaluation.criticalNg.length && "font-semibold text-rose-700")}>Critical NG: {evaluation.criticalNg.length}{criticalLabel ? ` (${criticalLabel}${evaluation.criticalNg.length > 3 ? " …" : ""})` : ""}</div>
        <div className={cn(evaluation.nonCriticalNg > acceptanceNumber && "font-semibold text-rose-700")}>Non-critical NG: {evaluation.nonCriticalNg} / accept ≤ {acceptanceNumber}</div>
        <div className="basis-full text-slate-500">{evaluation.reasons.join(" · ")}</div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-slate-500">
          {sampleSize} sample{sampleSize === 1 ? "" : "s"} × {params.length} parameter{params.length === 1 ? "" : "s"}
          {editable && <> · Enter moves to the next sample, ↑ ↓ between parameters; on OK / NG cells press O or N</>}
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-slate-600">
            <input type="checkbox" checked={showMissing} onChange={(e) => setShowMissing(e.target.checked)} className="h-3.5 w-3.5 rounded border-slate-300" />
            Highlight missing
          </label>
          {pages > 1 && (
            <div className="flex items-center gap-1" role="group" aria-label="Sample pages">
              <Button size="sm" variant="ghost" onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={page === 0}><ChevronLeft className="h-3.5 w-3.5" />Prev</Button>
              <span className="text-xs tabular-nums text-slate-600">Samples {from}–{to} of {sampleSize}</span>
              <Button size="sm" variant="ghost" onClick={() => setPage((p) => Math.min(pages - 1, p + 1))} disabled={page >= pages - 1}>Next<ChevronRight className="h-3.5 w-3.5" /></Button>
            </div>
          )}
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
        <table ref={tableRef} onKeyDown={onKey} className="w-full border-collapse text-xs">
          <thead>
            <tr className="bg-slate-50 text-left text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="sticky left-0 z-10 min-w-[190px] bg-slate-50 px-3 py-2">Parameter</th>
              <th className="min-w-[120px] px-2 py-2">Specification</th>
              {samples.map((s) => <th key={s} className="min-w-[74px] px-1 py-2 text-center">#{s}</th>)}
              <th className="min-w-[90px] px-2 py-2 text-right">Row</th>
            </tr>
          </thead>
          <tbody>
            {params.map((p, pi) => {
              const stat = evaluation.perParameter[p.id] ?? { ok: 0, ng: 0, recorded: 0 };
              const check = p.kind === "PASS_FAIL" || p.kind === "VISUAL";
              return (
                <tr key={p.id} className="border-t border-slate-100">
                  <th scope="row" className="sticky left-0 z-10 bg-white px-3 py-1.5 text-left align-middle font-normal">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium text-slate-800">{p.name}</span>
                      {p.isCritical && <span className="rounded bg-rose-100 px-1 text-[9px] font-bold uppercase text-rose-700" title="Critical: any NG fails the lot">Critical</span>}
                      {!p.isRequired && <span className="text-[10px] text-slate-400">optional</span>}
                    </div>
                    {(p.method || p.instrument) && <div className="text-[10px] text-slate-400">{[p.method, p.instrument].filter(Boolean).join(" · ")}</div>}
                  </th>
                  <td className="px-2 py-1.5 text-slate-600">{specText(p)}</td>
                  {samples.map((s) => {
                    const k = keyOf(p.id, s);
                    const c = cells[k] ?? EMPTY;
                    const j = judged.map[k] ?? { result: null, invalid: false };
                    const missing = showMissing && p.isRequired && !j.result;
                    const ng = j.result === "NG";
                    const tone = cellTone({ ng, invalid: j.invalid, missing, ok: j.result === "OK" });
                    if (check) {
                      const label = c.pf === null ? "–" : c.pf ? "OK" : "NG";
                      return (
                        <td key={s} className="px-1 py-1 text-center">
                          <button type="button" data-pi={pi} data-s={s} disabled={!editable}
                            onClick={() => setCell(p.id, s, { pf: c.pf === null ? true : c.pf ? false : null })}
                            aria-label={`${p.name} sample ${s}: ${c.pf === null ? "not recorded" : label}`}
                            className={cn(CELL_CHECK_BASE, checkTone(c.pf, missing))}>
                            {label}
                          </button>
                        </td>
                      );
                    }
                    if (!editable) {
                      const shown = p.kind === "NUMERIC" ? c.v : c.t;
                      return (
                        <td key={s} className="px-1 py-1 text-center">
                          <span className={cn(CELL_VIEW_BASE, tone)} title={ng ? (p.kind === "NUMERIC" ? "Outside specification" : "Not as specified") : undefined}>{shown || "–"}</span>
                        </td>
                      );
                    }
                    // A plain input: the shared Input's white background / slate text would win over the NG tone.
                    return (
                      <td key={s} className="px-1 py-1">
                        <input data-pi={pi} data-s={s} value={p.kind === "NUMERIC" ? c.v : c.t} inputMode={p.kind === "NUMERIC" ? "decimal" : "text"}
                          aria-label={`${p.name} sample ${s}`} aria-invalid={ng || j.invalid} title={ng ? "Outside specification" : j.invalid ? "Not a number" : undefined}
                          maxLength={p.kind === "NUMERIC" ? 24 : 200} autoComplete="off"
                          onChange={(e) => setCell(p.id, s, p.kind === "NUMERIC" ? { v: e.target.value } : { t: e.target.value })}
                          className={cn(CELL_INPUT_BASE, tone)} />
                      </td>
                    );
                  })}
                  <td className="whitespace-nowrap px-2 py-1.5 text-right">
                    <span className={cn("tabular-nums", stat.ng ? "font-semibold text-rose-700" : "text-slate-600")}>{stat.recorded}/{sampleSize}{stat.ng ? ` · ${stat.ng} NG` : ""}</span>
                    {editable && check && (
                      <button type="button" onClick={() => allOk(p)} className="ml-2 inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-50" title="Mark every sample OK">
                        <CheckCheck className="h-3 w-3" aria-hidden="true" />All OK
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {editable ? (
        <div className="rounded-lg bg-white p-4 ring-1 ring-slate-200">
          <div className="grid gap-4 md:grid-cols-4">
            <Field label="Result to record">
              <Select value={choice} onChange={(e) => setChoice(e.target.value as "AUTO" | "PASS" | "FAIL")}>
                <option value="AUTO">Automatic — {auto === "INCOMPLETE" ? "incomplete" : auto}</option>
                <option value="PASS">PASS{auto !== "PASS" ? " (override)" : ""}</option>
                <option value="FAIL">FAIL{auto !== "FAIL" ? " (override)" : ""}</option>
              </Select>
            </Field>
            <Field label={`Accepted qty${uom ? ` (${uom})` : ""}`} hint={lotQty !== null ? `Lot ${r3(lot)}` : undefined}>
              <Input type="number" min={0} step="any" value={qtyTouched ? accepted : String(defaultAccepted)}
                onChange={(e) => { setQtyTouched(true); setAccepted(e.target.value); const n = Number(e.target.value); if (lotQty !== null && Number.isFinite(n)) setRejected(String(r3(Math.max(0, lot - n)))); }} />
            </Field>
            <Field label={`Rejected qty${uom ? ` (${uom})` : ""}`}>
              <Input type="number" min={0} step="any" value={qtyTouched ? rejected : String(final === "PASS" ? 0 : lot)}
                onChange={(e) => { setQtyTouched(true); setRejected(e.target.value); const n = Number(e.target.value); if (lotQty !== null && Number.isFinite(n)) setAccepted(String(r3(Math.max(0, lot - n)))); }} />
            </Field>
            {gate && rejectedNum > 0 && (
              <Field label="Reject disposition *" hint="What happens to the rejected quantity">
                <Select value={disposition} onChange={(e) => setDisposition(e.target.value)}>
                  <option value="">Choose…</option>
                  {gate.dispositions.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
                </Select>
              </Field>
            )}
            <div className="flex items-end text-[11px] leading-4 text-slate-500">
              {qtyError ? <span className="text-rose-600">{qtyError}</span> : final ? <>Records <b className="mx-1">{final}</b> · {r3(acceptedNum)} accepted / {r3(rejectedNum)} rejected</> : "Record every required reading, or choose FAIL with a reason."}
            </div>
            {overridden && (
              <Field label="Override reason *" hint="Recorded in the audit log and on the report" className="md:col-span-4">
                <Textarea value={reason} rows={2} maxLength={500} onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. Customer concession CN-12 accepts straightness up to 1.5 mm/m" className={cn(reasonError && reason && "ring-rose-400!")} />
              </Field>
            )}
            {passBlocked && <div className="text-xs text-amber-700 md:col-span-4">A lot can only pass with every required reading recorded ({evaluation.missingCount} missing).</div>}
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            {error && <span className="mr-auto text-sm text-rose-600" role="alert">{error}</span>}
            {!error && notice && <span className="mr-auto text-sm text-emerald-700">{notice}</span>}
            {!error && !notice && dirty && <span className="mr-auto text-xs text-amber-600">Unsaved readings</span>}
            <Button variant="ghost" onClick={reset} disabled={!!busy || !dirty}><RotateCcw className="h-3.5 w-3.5" />Discard</Button>
            <Button variant="secondary" onClick={saveDraft} disabled={!!busy}>
              {busy === "save" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}Save readings
            </Button>
            <Button variant={final === "FAIL" ? "danger" : "success"} onClick={finalise} disabled={!!busy || !final}>
              {busy === "final" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
              {final ? `Finalise as ${final}` : "Finalise"}
            </Button>
          </div>
        </div>
      ) : finalResult !== "PENDING" && (
        <div className="flex flex-wrap items-center gap-4 rounded-lg bg-white px-4 py-3 text-sm ring-1 ring-slate-200">
          <span className="flex items-center gap-2"><span className="text-xs text-slate-500">Recorded result</span><ResultChip result={finalResult} size="lg" /></span>
          {auto !== finalResult && <span className="text-xs font-medium text-amber-700">Overrides the automatic {auto === "INCOMPLETE" ? "result (readings incomplete)" : auto}</span>}
          <span className="text-xs text-slate-600">Accepted <b className="tabular-nums">{acceptedQty ?? "–"}</b> · Rejected <b className="tabular-nums">{rejectedQty ?? "–"}</b>{uom ? ` ${uom}` : ""}</span>
        </div>
      )}
    </div>
  );
}
