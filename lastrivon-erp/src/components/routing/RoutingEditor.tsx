"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, Copy, CopyPlus, ListOrdered, Plus, RefreshCcw, Save, Trash2, Undo2 } from "lucide-react";
import { Button, Input, Select, Textarea, cn } from "@/components/ui";
import { fmtMoney } from "@/lib/format";
import { routingStandard, stepStandard } from "@/lib/capacity";
import { FormField } from "./FormField";
import { Notice, fmtHours, fmtMinutes } from "./Stat";
import { sendJson, warningsOf } from "./http";
import {
  blankRow, newKey, processProblem, rowSignature, toNum, toRow, validateRows, vendorProblem,
  type CopySource, type EditorOperation, type EditorProcess, type EditorVendor, type EditorWorkCenter, type Row,
} from "./routingRows";

export type { CopySource, EditorOperation, EditorProcess, EditorVendor, EditorWorkCenter } from "./routingRows";

/** Editable operation grid of an item routing (default or BOM-specific), with live standard time and cost. */
export function RoutingEditor({ itemId, itemCode, bomId, routeLabel, initialOps, workCenters, processes, vendors, defaultBatchQty, copySources }: {
  itemId: number;
  itemCode: string;
  bomId: number | null;
  routeLabel: string;
  initialOps: EditorOperation[];
  workCenters: EditorWorkCenter[];
  processes: EditorProcess[];
  vendors: EditorVendor[];
  defaultBatchQty: number;
  copySources: CopySource[];
}) {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>(() => initialOps.map(toRow));
  const [baseline, setBaseline] = useState(() => rowSignature(initialOps.map(toRow)));
  const [batchQty, setBatchQty] = useState(String(defaultBatchQty));
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState<"" | "save" | "copy" | "clear">("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState<{ tone: "ok" | "warn"; text: string; list: string[] } | null>(null);
  const focusKey = useRef<string | null>(null);

  const wcById = useMemo(() => new Map(workCenters.map((w) => [w.id, w])), [workCenters]);
  const processById = useMemo(() => new Map(processes.map((p) => [p.id, p])), [processes]);
  const vendorById = useMemo(() => new Map(vendors.map((v) => [v.id, v])), [vendors]);
  const errors = useMemo(() => validateRows(rows, { wcById, processById, vendorById }), [rows, wcById, processById, vendorById]);
  const errorCount = errors.reduce((n, e) => n + Object.keys(e).length, 0);
  const dirty = rowSignature(rows) !== baseline;
  const qty = Number(batchQty) > 0 ? Number(batchQty) : 1;

  const steps = rows.map((r) => ({
    setupMinutes: toNum(r.setupMinutes),
    runMinutesPerUnit: toNum(r.runMinutesPerUnit),
    queueMinutes: toNum(r.queueMinutes),
    moveMinutes: toNum(r.moveMinutes),
    costPerHour: r.workCenterId ? wcById.get(Number(r.workCenterId))?.costPerHour ?? 0 : 0,
    isOutsourced: r.isOutsourced,
    outsourceRate: r.isOutsourced && r.outsourceRate.trim() !== "" ? Number(r.outsourceRate) : null,
  }));
  const std = routingStandard(steps, qty);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  useEffect(() => {
    if (!focusKey.current) return;
    const el = document.getElementById(`op-name-${focusKey.current}`);
    focusKey.current = null;
    el?.focus();
  });

  const update = (key: string, patch: Partial<Row>) => {
    setMessage(null);
    setRows((cur) => cur.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };
  const nextSeq = () => (rows.reduce((m, r) => Math.max(m, Number(r.sequence) || 0), 0) + 10);
  const addRow = () => {
    const row = blankRow(Math.min(nextSeq(), 9999));
    focusKey.current = row.key;
    setRows((cur) => [...cur, row]);
  };
  const move = (index: number, dir: -1 | 1) => {
    setRows((cur) => {
      const j = index + dir;
      if (j < 0 || j >= cur.length) return cur;
      const next = [...cur];
      const a = { ...next[index] };
      const b = { ...next[j] };
      [a.sequence, b.sequence] = [b.sequence, a.sequence];
      next[index] = b;
      next[j] = a;
      return next;
    });
  };
  const duplicate = (index: number) => {
    const src = rows[index];
    if (!src) return;
    const copy: Row = { ...src, key: newKey(), id: null, usedOnJobcards: 0, sequence: String(Math.min(nextSeq(), 9999)) };
    focusKey.current = copy.key;
    setRows((cur) => [...cur, copy]);
  };
  const remove = (index: number) => {
    const r = rows[index];
    if (r.usedOnJobcards > 0 && !window.confirm(`${r.operationName || "This step"} was used on ${r.usedOnJobcards} jobcard operation(s). Removing it archives the step (jobcards keep their copy). Remove it?`)) return;
    setRows((cur) => cur.filter((_, i) => i !== index));
  };
  const renumber = () => setRows((cur) => [...cur]
    .sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0))
    .map((r, i) => ({ ...r, sequence: String((i + 1) * 10) })));
  const sortBySequence = () => setRows((cur) => {
    const sorted = [...cur].sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0));
    return sorted.every((r, i) => r.key === cur[i].key) ? cur : sorted;
  });
  const pickProcess = (key: string, value: string) => {
    const proc = value ? processById.get(Number(value)) : undefined;
    setRows((cur) => cur.map((r) => (r.key === key ? { ...r, processId: value, operationName: r.operationName.trim() ? r.operationName : proc?.name ?? "" } : r)));
  };

  async function reload(text: string, tone: "ok" | "warn", list: string[]) {
    const fresh = await sendJson<{ operations: EditorOperation[] }>(`/api/routings/${itemId}${bomId ? `?bomId=${bomId}` : ""}`, "GET");
    const next = fresh.operations.map(toRow);
    setRows(next);
    setBaseline(rowSignature(next));
    setShowErrors(false);
    setMessage({ tone, text, list });
    router.refresh();
  }

  function payload(list: Row[]) {
    return {
      bomId,
      operations: list.map((r) => ({
        id: r.id,
        sequence: Number(r.sequence),
        operationName: r.operationName.trim(),
        workCenterId: r.workCenterId ? Number(r.workCenterId) : null,
        processId: r.processId ? Number(r.processId) : null,
        setupMinutes: toNum(r.setupMinutes),
        runMinutesPerUnit: toNum(r.runMinutesPerUnit),
        queueMinutes: toNum(r.queueMinutes),
        moveMinutes: toNum(r.moveMinutes),
        isOutsourced: r.isOutsourced,
        vendorId: r.isOutsourced && r.vendorId ? Number(r.vendorId) : null,
        outsourceRate: r.isOutsourced && r.outsourceRate.trim() !== "" ? Number(r.outsourceRate) : null,
        inspectionRequired: r.inspectionRequired,
        instructions: r.instructions.trim(),
      })),
    };
  }

  async function save() {
    setShowErrors(true);
    if (errorCount) { setError(`Fix ${errorCount} highlighted field(s) before saving.`); return; }
    setBusy("save"); setError(""); setMessage(null);
    try {
      const res = await sendJson<{ created: number; updated: number; deleted: number; archived: number }>(`/api/routings/${itemId}`, "PUT", payload(rows));
      const parts = [
        res.created ? `${res.created} added` : "",
        res.updated ? `${res.updated} updated` : "",
        res.deleted ? `${res.deleted} removed` : "",
        res.archived ? `${res.archived} archived (used on jobcards)` : "",
      ].filter(Boolean);
      await reload(`Routing saved${parts.length ? `: ${parts.join(", ")}` : ""}.`, "ok", []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the routing");
    } finally {
      setBusy("");
    }
  }

  async function clearAll() {
    if (!window.confirm(`Remove every operation from the ${routeLabel.toLowerCase()} of ${itemCode}? Steps used on jobcards are archived; jobcards keep their operations.`)) return;
    setBusy("clear"); setError(""); setMessage(null);
    try {
      await sendJson(`/api/routings/${itemId}`, "PUT", { bomId, operations: [] });
      await reload("Routing cleared.", "ok", []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not clear the routing");
    } finally {
      setBusy("");
    }
  }

  // ── copy from another item ──
  const [copyQuery, setCopyQuery] = useState("");
  const [copyRoute, setCopyRoute] = useState("");
  const [copyMode, setCopyMode] = useState<"replace" | "append">(initialOps.length ? "append" : "replace");
  const copyItem = useMemo(() => {
    const code = copyQuery.split(" · ")[0]?.trim().toUpperCase();
    return copySources.find((s) => s.code.toUpperCase() === code) ?? null;
  }, [copyQuery, copySources]);
  const copyRoutes = copyItem ? copyItem.routes.filter((r) => !(copyItem.itemId === itemId && r.bomId === bomId)) : [];

  async function copyFrom() {
    if (!copyItem) { setError("Choose an item to copy from (type its code and pick it from the list)."); return; }
    const route = copyRoutes.find((r) => String(r.bomId ?? "") === copyRoute) ?? copyRoutes[0];
    if (!route) { setError(`${copyItem.code} has no other route to copy.`); return; }
    if (dirty && !window.confirm("You have unsaved changes in the grid. Copying reloads the routing and discards them. Continue?")) return;
    if (copyMode === "replace" && rows.length && !window.confirm(`Replace the ${rows.length} current step(s) with the ${route.ops} step(s) of ${copyItem.code} (${route.label})?`)) return;
    setBusy("copy"); setError(""); setMessage(null);
    try {
      const res = await sendJson(`/api/routings/${itemId}/copy-from/${copyItem.itemId}`, "POST", { mode: copyMode, sourceBomId: route.bomId, targetBomId: bomId });
      const w = warningsOf(res);
      await reload(`Copied ${route.ops} step(s) from ${copyItem.code} (${route.label}).`, w.length ? "warn" : "ok", w);
      setCopyQuery("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Copy failed");
    } finally {
      setBusy("");
    }
  }

  const fieldErr = (i: number, k: keyof Row) => (showErrors || k === "sequence" ? errors[i]?.[k] : undefined);
  const errCls = (msg: string | undefined) => cn(msg && "ring-rose-400 focus:ring-rose-500");
  const activeWcs = workCenters.filter((w) => w.isActive);
  const activeProcesses = processes.filter((p) => p.isActive !== false);
  const usableVendors = vendors.filter((v) => !v.blockedReason);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <SummaryTile label="Steps" value={String(rows.length)} sub={`${rows.filter((r) => r.isOutsourced).length} outsourced · ${rows.filter((r) => r.inspectionRequired).length} inspected`} />
        <SummaryTile label="Standard time / unit" value={fmtMinutes(std.minutesPerUnit)} sub={`${std.hoursPerUnit} h at batch ${qty}`} />
        <SummaryTile label="Standard cost / unit" value={fmtMoney(std.costPerUnit)} sub={std.unpricedSteps ? `${std.unpricedSteps} step(s) without a rate` : "all steps priced"} warn={std.unpricedSteps > 0} />
        <SummaryTile label="Batch hours" value={fmtHours(std.batchHours)} sub={`setup ${std.setupMinutes} min + run ${std.runMinutesPerUnit} min × ${qty}`} />
        <SummaryTile label="Lead time (batch)" value={fmtHours(std.leadTimeHours)} sub="incl. queue and move" />
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <FormField label="Standard batch quantity" hint="Setup is spread over this many units" className="w-48">
          <Input type="number" inputMode="decimal" min={0.001} step="any" value={batchQty} onChange={(e) => setBatchQty(e.target.value)} aria-label="Standard batch quantity" />
        </FormField>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={renumber} disabled={rows.length < 2} title="Renumber 10, 20, 30… in sequence order">
            <ListOrdered className="h-3.5 w-3.5" aria-hidden="true" /> Renumber
          </Button>
          <Button variant="secondary" size="sm" onClick={addRow} disabled={rows.length >= 100}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add operation
          </Button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 px-4 py-10 text-center">
          <p className="text-sm font-medium text-slate-700">No operations in this route yet.</p>
          <p className="mt-1 text-xs text-slate-500">Add the steps in the order they happen — cutting, machining, welding, inspection… — or copy a similar item&apos;s routing below.</p>
          <div className="mt-3 flex justify-center"><Button size="sm" onClick={addRow}><Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add first operation</Button></div>
        </div>
      ) : (
        <ol className="space-y-3">
          {rows.map((r, i) => {
            const st = stepStandard(steps[i], qty);
            const wc = r.workCenterId ? wcById.get(Number(r.workCenterId)) : undefined;
            const proc = r.processId ? processById.get(Number(r.processId)) : undefined;
            const vendor = r.vendorId ? vendorById.get(Number(r.vendorId)) : undefined;
            const noTime = toNum(r.setupMinutes) === 0 && toNum(r.runMinutesPerUnit) === 0;
            return (
              <li key={r.key} className={cn("rounded-xl bg-white p-3 shadow-sm ring-1", errors[i] && Object.keys(errors[i]).length && showErrors ? "ring-rose-300" : "ring-slate-200")}>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-6 lg:grid-cols-12">
                  <FormField label="Seq" error={fieldErr(i, "sequence")} className="col-span-1 lg:col-span-1">
                    <Input type="number" inputMode="numeric" min={1} max={9999} value={r.sequence} aria-label={`Sequence of step ${i + 1}`}
                      onChange={(e) => update(r.key, { sequence: e.target.value })} onBlur={sortBySequence} className={errCls(fieldErr(i, "sequence"))} />
                  </FormField>
                  <FormField label="Operation *" error={fieldErr(i, "operationName")} className="col-span-1 sm:col-span-2 lg:col-span-3">
                    <Input id={`op-name-${r.key}`} value={r.operationName} maxLength={120} placeholder="e.g. CNC turning"
                      onChange={(e) => update(r.key, { operationName: e.target.value })} className={errCls(fieldErr(i, "operationName"))} />
                  </FormField>
                  <FormField label="Process" error={processProblem(r, processById)} className="col-span-2 sm:col-span-3 lg:col-span-4">
                    <Select value={r.processId} onChange={(e) => pickProcess(r.key, e.target.value)} aria-label={`Process of step ${i + 1}`} className={errCls(processProblem(r, processById))}>
                      <option value="">— None —</option>
                      {activeProcesses.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}{p.departmentName ? ` (${p.departmentName})` : ""}</option>)}
                      {proc && proc.isActive === false && <option value={proc.id}>{proc.code} · {proc.name} (inactive)</option>}
                    </Select>
                  </FormField>
                  <FormField label="Work center" error={fieldErr(i, "workCenterId") ?? (wc && !wc.isActive ? `${wc.code} is inactive` : undefined)}
                    hint={wc ? `${fmtMoney(wc.costPerHour)}/h${wc.departmentName ? ` · ${wc.departmentName}` : ""}` : "Needed for capacity and cost"} className="col-span-2 sm:col-span-6 lg:col-span-4">
                    <Select value={r.workCenterId} onChange={(e) => update(r.key, { workCenterId: e.target.value })} aria-label={`Work center of step ${i + 1}`}>
                      <option value="">— None —</option>
                      {activeWcs.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}</option>)}
                      {wc && !wc.isActive && <option value={wc.id}>{wc.code} · {wc.name} (inactive)</option>}
                    </Select>
                  </FormField>
                  <FormField label="Setup min" error={fieldErr(i, "setupMinutes")} className="lg:col-span-2">
                    <Input type="number" inputMode="decimal" min={0} step="any" value={r.setupMinutes} onChange={(e) => update(r.key, { setupMinutes: e.target.value })} className={errCls(fieldErr(i, "setupMinutes"))} aria-label={`Setup minutes of step ${i + 1}`} />
                  </FormField>
                  <FormField label="Run min / unit" error={fieldErr(i, "runMinutesPerUnit")} className="lg:col-span-2">
                    <Input type="number" inputMode="decimal" min={0} step="any" value={r.runMinutesPerUnit} onChange={(e) => update(r.key, { runMinutesPerUnit: e.target.value })} className={errCls(fieldErr(i, "runMinutesPerUnit"))} aria-label={`Run minutes per unit of step ${i + 1}`} />
                  </FormField>
                  <div className="col-span-2 flex flex-wrap items-center gap-x-4 gap-y-1 pt-5 text-sm sm:col-span-4 lg:col-span-5">
                    <label className="inline-flex items-center gap-1.5">
                      <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-indigo-600" checked={r.inspectionRequired}
                        onChange={(e) => update(r.key, { inspectionRequired: e.target.checked })} />
                      Inspection required
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-indigo-600" checked={r.isOutsourced}
                        onChange={(e) => update(r.key, { isOutsourced: e.target.checked, showDetails: e.target.checked || r.showDetails })} />
                      Outsourced
                    </label>
                    <button type="button" className="text-xs font-medium text-indigo-600 hover:underline" onClick={() => update(r.key, { showDetails: !r.showDetails })} aria-expanded={r.showDetails}>
                      {r.showDetails ? "Hide details" : "Queue, move, instructions…"}
                    </button>
                  </div>
                  <div className="col-span-2 flex items-center justify-end gap-1 pt-5 sm:col-span-6 lg:col-span-3">
                    <IconBtn label={`Move step ${i + 1} up`} onClick={() => move(i, -1)} disabled={i === 0}><ArrowUp className="h-4 w-4" /></IconBtn>
                    <IconBtn label={`Move step ${i + 1} down`} onClick={() => move(i, 1)} disabled={i === rows.length - 1}><ArrowDown className="h-4 w-4" /></IconBtn>
                    <IconBtn label={`Duplicate step ${i + 1}`} onClick={() => duplicate(i)} disabled={rows.length >= 100}><Copy className="h-4 w-4" /></IconBtn>
                    <IconBtn label={`Remove step ${i + 1}`} onClick={() => remove(i)} danger><Trash2 className="h-4 w-4" /></IconBtn>
                  </div>
                </div>

                {r.showDetails && (
                  <div className="mt-2 grid grid-cols-2 gap-2 border-t border-slate-100 pt-2 sm:grid-cols-6 lg:grid-cols-12">
                    <FormField label="Queue min" hint="Wait before the step" error={fieldErr(i, "queueMinutes")} className="lg:col-span-2">
                      <Input type="number" inputMode="decimal" min={0} step="any" value={r.queueMinutes} onChange={(e) => update(r.key, { queueMinutes: e.target.value })} className={errCls(fieldErr(i, "queueMinutes"))} />
                    </FormField>
                    <FormField label="Move min" hint="Transfer to the next step" error={fieldErr(i, "moveMinutes")} className="lg:col-span-2">
                      <Input type="number" inputMode="decimal" min={0} step="any" value={r.moveMinutes} onChange={(e) => update(r.key, { moveMinutes: e.target.value })} className={errCls(fieldErr(i, "moveMinutes"))} />
                    </FormField>
                    {r.isOutsourced && (
                      <>
                        <FormField label="Vendor" hint="Supplier doing the job work" error={vendorProblem(r, vendorById)} className="col-span-2 lg:col-span-4">
                          <Select value={r.vendorId} onChange={(e) => update(r.key, { vendorId: e.target.value })} aria-label={`Vendor of step ${i + 1}`} className={errCls(vendorProblem(r, vendorById))}>
                            <option value="">— Not decided —</option>
                            {usableVendors.map((v) => <option key={v.id} value={v.id}>{v.code} · {v.name}</option>)}
                            {vendor?.blockedReason && <option value={vendor.id}>{vendor.code} · {vendor.name} ({vendor.blockedReason})</option>}
                          </Select>
                        </FormField>
                        <FormField label="Job-work rate / unit (₹)" hint="Replaces the time-based cost" error={fieldErr(i, "outsourceRate")} className="col-span-2 lg:col-span-4">
                          <Input type="number" inputMode="decimal" min={0} step="0.01" value={r.outsourceRate} onChange={(e) => update(r.key, { outsourceRate: e.target.value })} className={errCls(fieldErr(i, "outsourceRate"))} />
                        </FormField>
                      </>
                    )}
                    <FormField label="Instructions" error={fieldErr(i, "instructions")} hint="Copied to the jobcard operation" className="col-span-2 sm:col-span-6 lg:col-span-12">
                      <Textarea rows={2} maxLength={2000} value={r.instructions} onChange={(e) => update(r.key, { instructions: e.target.value })} />
                    </FormField>
                  </div>
                )}

                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
                  <span>{fmtMinutes(st.minutesPerUnit)} / unit</span>
                  <span>{fmtMoney(st.costPerUnit)} / unit{st.costBasis === "OUTSOURCE" ? " (job-work rate)" : ""}</span>
                  <span>batch {fmtMinutes(st.batchMinutes)}</span>
                  {st.unpriced && <span className="font-medium text-amber-700">no rate — set the work center cost per hour{r.isOutsourced ? " or a job-work rate" : ""}</span>}
                  {noTime && !r.isOutsourced && <span className="font-medium text-amber-700">no setup or run time</span>}
                  {r.usedOnJobcards > 0 && <span>used on {r.usedOnJobcards} jobcard operation(s)</span>}
                  {r.id === null && <span className="font-medium text-indigo-600">new</span>}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {error && <Notice tone="error">{error}</Notice>}
      {message && (
        <Notice tone={message.tone}>
          {message.text}
          {message.list.length > 0 && <ul className="mt-1 list-disc pl-5">{message.list.map((w) => <li key={w}>{w}</li>)}</ul>}
        </Notice>
      )}

      <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center gap-2 rounded-lg bg-white/95 px-1 py-2 backdrop-blur">
        <Button onClick={save} disabled={busy !== "" || !dirty}>
          {busy === "save" ? <RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />}
          Save routing
        </Button>
        {dirty && (
          <Button variant="ghost" onClick={() => { setRows(initialOps.map(toRow)); setBaseline(rowSignature(initialOps.map(toRow))); setShowErrors(false); setError(""); }} disabled={busy !== ""}>
            <Undo2 className="h-4 w-4" aria-hidden="true" /> Discard changes
          </Button>
        )}
        {dirty && <span className="text-xs font-medium text-amber-700">Unsaved changes</span>}
        {!dirty && rows.length > 0 && (
          <Button variant="ghost" onClick={clearAll} disabled={busy !== ""} className="ml-auto text-rose-600 hover:bg-rose-50">
            <Trash2 className="h-4 w-4" aria-hidden="true" /> Clear routing
          </Button>
        )}
      </div>

      <section aria-label="Copy from another item" className="rounded-xl bg-slate-50 p-3 ring-1 ring-inset ring-slate-200">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-800"><CopyPlus className="h-4 w-4 text-slate-500" aria-hidden="true" /> Copy from another item</h3>
        <p className="mt-0.5 text-xs text-slate-500">Start from a similar item&apos;s routing. Inactive work centers, processes and vendors in the source are left blank.</p>
        {copySources.length === 0 ? (
          <p className="mt-2 text-sm text-slate-500">No other item has a routing yet.</p>
        ) : (
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <FormField label="Source item" hint={copyItem ? copyItem.name : "Type a code or name"}>
              <Input list="routing-copy-sources" value={copyQuery} onChange={(e) => { setCopyQuery(e.target.value); setCopyRoute(""); }} placeholder="FG-…" aria-label="Source item" />
              <datalist id="routing-copy-sources">
                {copySources.map((s) => <option key={s.itemId} value={`${s.code} · ${s.name}`} />)}
              </datalist>
            </FormField>
            <FormField label="Route">
              <Select value={copyRoute} onChange={(e) => setCopyRoute(e.target.value)} disabled={!copyItem || copyRoutes.length === 0}>
                {copyRoutes.length === 0 && <option value="">—</option>}
                {copyRoutes.map((r) => <option key={String(r.bomId)} value={String(r.bomId ?? "")}>{r.label} ({r.ops} steps)</option>)}
              </Select>
            </FormField>
            <FormField label="Mode">
              <Select value={copyMode} onChange={(e) => setCopyMode(e.target.value === "append" ? "append" : "replace")}>
                <option value="replace">Replace the current steps</option>
                <option value="append">Add after the current steps</option>
              </Select>
            </FormField>
            <div className="flex items-end">
              <Button variant="secondary" onClick={copyFrom} disabled={busy !== "" || !copyItem || copyRoutes.length === 0}>
                {busy === "copy" ? <RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <CopyPlus className="h-4 w-4" aria-hidden="true" />}
                Copy routing
              </Button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function SummaryTile({ label, value, sub, warn }: { label: string; value: string; sub?: string; warn?: boolean }) {
  return (
    <div className="rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200" aria-live="polite">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-lg font-bold tabular-nums text-slate-900">{value}</div>
      {sub && <div className={cn("mt-0.5 text-xs", warn ? "font-medium text-amber-700" : "text-slate-500")}>{sub}</div>}
    </div>
  );
}

function IconBtn({ label, onClick, disabled, danger, children }: { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} aria-label={label} title={label}
      className={cn("grid h-8 w-8 place-items-center rounded-md ring-1 ring-slate-200 transition-colors disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
        danger ? "text-rose-600 hover:bg-rose-50" : "text-slate-600 hover:bg-slate-100")}>
      {children}
    </button>
  );
}
