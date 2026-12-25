"use client";

import { useCallback, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ClipboardList, RefreshCcw, TriangleAlert, Undo2 } from "lucide-react";
import { Button, Field, Input, Select } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";
import { fmtDate, fmtQty, todayISO } from "@/lib/format";

/** Shapes of GET /api/jobcard-operations/:id/entries (src/server/api/operationEntries.ts). */
type Summary = {
  id: number; ref: string; sequence: number; processName: string; status: string;
  qtyIn: number; cap: number; tolerancePct: number; qtyGood: number; qtyRejected: number; qtyRework: number; booked: number;
  actualHours: number | null; estimatedHours: number | null; machineId: number | null; taskCount: number;
};
type EntryRow = {
  id: number; date: string; qtyGood: number; qtyRejected: number; qtyRework: number; hours: number | null;
  machine: { id: number; code: string; name: string } | null; operator: { id: number; name: string } | null;
  remarks: string | null; overrideReason: string | null; createdBy: string | null; isDefault: boolean;
  reversesId: number | null; reversedById: number | null;
};
type Payload = {
  operation: Summary;
  entries: EntryRow[];
  machines: { id: number; code: string; name: string; down: boolean }[];
  operators: { id: number; name: string; role: string }[];
  canOverride: boolean;
  defaults: { date: string; machineId: number | null };
};
/** The quantity a reversing entry books (the entry's sign flipped; never "-0"). */
const negQty = (n: number) => fmtQty(n === 0 ? 0 : -n);

const blank = { date: "", qtyGood: "", qtyRejected: "", qtyRework: "", reworkCleared: "", hours: "", machineId: "", operatorId: "", remarks: "", overrideReason: "", complete: false };

/**
 * Production entries of one operation: a "Log output" toggle that loads the entries, the running
 * totals against the incoming quantity and its tolerance cap, and the booking form. The server
 * (POST /api/jobcard-operations/:id/entries) owns every rule; the form only mirrors the cap so a
 * manager sees when an override reason is needed.
 */
export function OperationEntryPanel({ operationId, entryCount = 0, canBook = true, compact = false }: {
  operationId: number;
  entryCount?: number;
  /** Show the booking form (the operation is open and the viewer may book on it). */
  canBook?: boolean;
  compact?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [needsOverride, setNeedsOverride] = useState(false);
  const [notice, setNotice] = useState<string[]>([]);
  const [reversing, setReversing] = useState<EntryRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/jobcard-operations/${operationId}/entries`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Could not load the entries");
      setData(body as Payload);
      setForm((current) => ({
        ...current,
        date: current.date || (body as Payload).defaults.date,
        machineId: current.machineId || ((body as Payload).defaults.machineId ? String((body as Payload).defaults.machineId) : ""),
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load the entries");
    } finally {
      setLoading(false);
    }
  }, [operationId]);

  const set = (key: keyof typeof blank, value: string | boolean) => setForm((current) => ({ ...current, [key]: value }));
  const n = (v: string) => (v.trim() === "" ? 0 : Number(v));
  const op = data?.operation;
  const adding = n(form.qtyGood) + n(form.qtyRejected) + n(form.qtyRework) - n(form.reworkCleared);
  const overCap = Boolean(op && op.booked + adding > op.cap + 0.0005 && adding > 0);
  const bookable = canBook && op && op.status !== "COMPLETED" && op.status !== "SKIPPED";
  // Admin / Manager may reverse a booking while the operation is open (reopen a completed one first).
  const canReverse = Boolean(data?.canOverride && op && op.status !== "COMPLETED" && op.status !== "SKIPPED");

  async function reverse(entry: EntryRow, reason: string) {
    const res = await fetch(`/api/jobcard-operations/${operationId}/entries/${entry.id}/reverse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "Could not reverse the entry");
    setNotice([`Entry of ${fmtDate(entry.date)} reversed`]);
    await load();
    router.refresh();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!op) return;
    if (form.complete && !window.confirm(`Book this entry and mark ${op.ref} complete?`)) return;
    setBusy(true); setError(""); setNotice([]);
    try {
      const res = await fetch(`/api/jobcard-operations/${operationId}/entries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          date: form.date || null,
          qtyGood: form.qtyGood, qtyRejected: form.qtyRejected, qtyRework: form.qtyRework, reworkCleared: form.reworkCleared,
          hours: form.hours, machineId: form.machineId || null, operatorId: form.operatorId || null,
          remarks: form.remarks, overrideReason: form.overrideReason, complete: form.complete,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (body.code === "QTY_OVER_TOLERANCE") setNeedsOverride(true);
        throw new Error(body.error || "Could not save the entry");
      }
      setNotice([
        ...(body.started ? ["Operation started"] : []),
        ...(body.completed ? ["Operation completed"] : []),
        ...(body.qualityCheck ? [`In-process inspection ${body.qualityCheck.number} raised`] : []),
        ...((body.warnings as string[] | undefined) ?? []),
      ]);
      setForm({ ...blank, date: form.date, machineId: form.machineId, operatorId: form.operatorId });
      setNeedsOverride(false);
      await load();
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the entry");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={compact ? "" : "rounded-lg bg-slate-50 ring-1 ring-slate-100"}>
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && !data && !loading) void load();
        }}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-semibold text-indigo-700 hover:text-indigo-900"
      >
        <ClipboardList className="h-3.5 w-3.5" aria-hidden />
        {open ? "Hide output log" : "Log output"}
        {entryCount > 0 && <span className="rounded-full bg-indigo-50 px-1.5 text-[10px] font-medium text-indigo-700">{entryCount} entr{entryCount === 1 ? "y" : "ies"}</span>}
      </button>
      {open && (
        <div className="space-y-3 px-3 pb-3">
          {loading && !data && <p className="text-xs text-slate-400">Loading entries…</p>}
          {op && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
              <span>In <strong className="text-slate-800">{fmtQty(op.qtyIn)}</strong></span>
              <span>Good <strong className="text-emerald-700">{fmtQty(op.qtyGood)}</strong></span>
              <span>Rejected <strong className="text-rose-700">{fmtQty(op.qtyRejected)}</strong></span>
              <span>Rework <strong className="text-amber-700">{fmtQty(op.qtyRework)}</strong></span>
              <span>Limit {fmtQty(op.cap)} <span className="text-slate-400">(+{op.tolerancePct}%)</span></span>
              <span>Hours {fmtQty(op.actualHours ?? 0)}{op.estimatedHours ? ` of ${fmtQty(op.estimatedHours)} est` : ""}</span>
              <button type="button" onClick={() => void load()} className="ml-auto inline-flex items-center gap-1 text-slate-400 hover:text-slate-600" title="Refresh entries">
                <RefreshCcw className="h-3 w-3" aria-hidden /> Refresh
              </button>
            </div>
          )}
          {bookable && data && (
            <form onSubmit={submit} className="grid gap-2 sm:grid-cols-4">
              <Field label="Date"><Input type="date" value={form.date} max={todayISO()} onChange={(e) => set("date", e.target.value)} required /></Field>
              <Field label="Good qty"><Input inputMode="decimal" value={form.qtyGood} onChange={(e) => set("qtyGood", e.target.value)} placeholder="0" /></Field>
              <Field label="Rejected qty"><Input inputMode="decimal" value={form.qtyRejected} onChange={(e) => set("qtyRejected", e.target.value)} placeholder="0" /></Field>
              <Field label="Rework qty"><Input inputMode="decimal" value={form.qtyRework} onChange={(e) => set("qtyRework", e.target.value)} placeholder="0" /></Field>
              {(op?.qtyRework ?? 0) > 0 && (
                <Field label="Reworked back" hint={`${fmtQty(op?.qtyRework)} waiting for rework; book where they went too`}>
                  <Input inputMode="decimal" value={form.reworkCleared} onChange={(e) => set("reworkCleared", e.target.value)} placeholder="0" />
                </Field>
              )}
              <Field label="Hours"><Input inputMode="decimal" value={form.hours} onChange={(e) => set("hours", e.target.value)} placeholder="0" /></Field>
              <Field label="Machine">
                <Select value={form.machineId} onChange={(e) => set("machineId", e.target.value)}>
                  <option value="">No machine</option>
                  {data.machines.map((m) => <option key={m.id} value={m.id}>{m.code} — {m.name}{m.down ? " (down)" : ""}</option>)}
                </Select>
              </Field>
              {data.operators.length > 0 && (
                <Field label="Operator">
                  <Select value={form.operatorId} onChange={(e) => set("operatorId", e.target.value)}>
                    <option value="">Not recorded</option>
                    {data.operators.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </Select>
                </Field>
              )}
              <Field label="Remarks" className="sm:col-span-2"><Input value={form.remarks} maxLength={500} onChange={(e) => set("remarks", e.target.value)} placeholder="Optional" /></Field>
              {(overCap || needsOverride) && (
                <div className="sm:col-span-4">
                  <p className="mb-1 flex items-center gap-1 text-[11px] text-amber-700">
                    <TriangleAlert className="h-3 w-3" aria-hidden />
                    This booking goes past the limit of {fmtQty(op?.cap)}.{data.canOverride ? " Give a reason to override." : " Only an Admin or Manager can override."}
                  </p>
                  {data.canOverride && <Input aria-label="Override reason" value={form.overrideReason} maxLength={500} onChange={(e) => set("overrideReason", e.target.value)} placeholder="Why more than the incoming quantity plus tolerance?" />}
                </div>
              )}
              <label className="flex items-center gap-2 text-xs text-slate-600 sm:col-span-2">
                <input type="checkbox" checked={form.complete} onChange={(e) => set("complete", e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
                Complete the operation after this entry
              </label>
              <div className="flex items-center justify-end gap-2 sm:col-span-2">
                <Button type="submit" size="sm" disabled={busy}>{busy ? "Saving…" : "Save entry"}</Button>
              </div>
            </form>
          )}
          {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}
          {notice.length > 0 && <ul className="space-y-0.5 text-xs text-emerald-700">{notice.map((line) => <li key={line}>{line}</li>)}</ul>}
          {data && (
            data.entries.length === 0
              ? <p className="text-xs text-slate-400">No output booked yet.</p>
              : (
                <div className="overflow-x-auto">
                  <table className="min-w-full text-xs">
                    <thead className="text-left text-[10px] uppercase tracking-wide text-slate-400">
                      <tr><th className="py-1 pr-3">Date</th><th className="pr-3 text-right">Good</th><th className="pr-3 text-right">Rej.</th><th className="pr-3 text-right">Rework</th><th className="pr-3 text-right">Hours</th><th className="pr-3">Machine</th><th className="pr-3">Operator</th><th>Remarks</th>{canReverse && <th className="sr-only">Actions</th>}</tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-slate-600">
                      {data.entries.map((e) => (
                        <tr key={e.id} className={e.reversedById ? "text-slate-400 line-through decoration-slate-300" : undefined}>
                          <td className="py-1 pr-3 whitespace-nowrap">{fmtDate(e.date)}</td>
                          <td className="pr-3 text-right">{fmtQty(e.qtyGood)}</td>
                          <td className="pr-3 text-right">{fmtQty(e.qtyRejected)}</td>
                          <td className="pr-3 text-right">{fmtQty(e.qtyRework)}</td>
                          <td className="pr-3 text-right">{e.hours === null ? "-" : fmtQty(e.hours)}</td>
                          <td className="pr-3">{e.machine?.code ?? "-"}</td>
                          <td className="pr-3">{e.operator?.name ?? "-"}</td>
                          <td>
                            {e.isDefault && <span className="mr-1 rounded bg-slate-100 px-1 text-[10px] text-slate-500">at completion</span>}
                            {e.reversesId !== null && <span className="mr-1 rounded bg-rose-50 px-1 text-[10px] text-rose-700">reversal</span>}
                            {e.reversedById !== null && <span className="mr-1 rounded bg-slate-100 px-1 text-[10px] text-slate-500 no-underline">reversed</span>}
                            {e.overrideReason && <span className="mr-1 rounded bg-amber-50 px-1 text-[10px] text-amber-700" title={e.overrideReason}>over limit</span>}
                            {e.isDefault ? "" : e.remarks}
                            {e.createdBy && <span className="text-slate-400"> · {e.createdBy}</span>}
                          </td>
                          {canReverse && (
                            <td className="pl-2 text-right">
                              {e.reversesId === null && e.reversedById === null && (
                                <button type="button" onClick={() => setReversing(e)} title="Cancel this booking with a reversing entry"
                                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-rose-600 hover:text-rose-800">
                                  <Undo2 className="h-3 w-3" aria-hidden /> Reverse
                                </button>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
          )}
          <ReasonDialog
            open={reversing !== null}
            title={reversing ? `Reverse the entry of ${fmtDate(reversing.date)}` : "Reverse entry"}
            message={reversing ? `Books ${negQty(reversing.qtyGood)} good, ${negQty(reversing.qtyRejected)} rejected, ${negQty(reversing.qtyRework)} rework${reversing.hours ? ` and ${negQty(reversing.hours)} h` : ""}. The original entry stays in the log.` : undefined}
            label="Reason for the reversal"
            confirmLabel="Reverse entry"
            onConfirm={(reason) => (reversing ? reverse(reversing, reason) : undefined)}
            onClose={() => setReversing(null)}
          />
        </div>
      )}
    </div>
  );
}
