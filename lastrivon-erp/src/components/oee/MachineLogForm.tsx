"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Info, TriangleAlert } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { fmtDuration, fmtPct, istClockLabel, logFactors, oeeBand, r2 } from "@/lib/oee";
import { errorText, send } from "./send";
import type { MachineOption, RefOption } from "./DowntimeForm";

export type ShiftOption = { id: number; code: string; name: string; startTime: string; endTime: string; workCenterId: number | null; isActive: boolean };
export type JobcardOption = { id: number; label: string; operations: { id: number; label: string }[] };
export type MachineLogInitial = {
  date: string; shiftId: number | null; machineId: number | null; workCenterId: number | null; jobcardId: number | null; operationId: number | null;
  operatorId: number | null; plannedMinutes: number; runMinutes: number; idealCycleSeconds: number; totalQty: number; goodQty: number; rejectQty: number;
  remarks: string;
};

type Defaults = {
  plannedMinutes: number | null;
  runMinutes: number | null;
  idealCycleSeconds: number;
  idealSource: string | null;
  holiday: string | null;
  warnings: string[];
  shift: { code: string; startTime: string; endTime: string; breakMinutes: number; spanMinutes: number } | null;
  calc: {
    spanMinutes: number; breakMinutes: number; plannedDowntimeMinutes: number; unplannedDowntimeMinutes: number;
    loggedPlannedMinutes: number; plannedMinutes: number; runMinutes: number;
    /** Parallel stations counted (a whole-work-centre log): planned and run minutes are station-minutes. */
    stations?: number;
    stops: { id: number; categoryLabel: string; isPlanned: boolean; reason: string | null; startAt: string; endAt: string | null }[];
  } | null;
};

const n = (v: string) => (v.trim() === "" ? 0 : Number(v));
const DAY_MINUTES = 1440;
const MAX_STATIONS = 100;
const fmtNum = (v: number) => r2(v).toLocaleString("en-IN");

/**
 * Production log for one machine and shift. Planned minutes default to shift − break − planned stops,
 * run minutes to planned − unplanned stops (both from the recorded downtime), and the ideal cycle time
 * to the routing; OEE is previewed live with its formula.
 */
export function MachineLogForm({
  mode, logId, initial, machines, workCenters, shifts, jobcards, operators, today, minDate, defaultShiftId, defaultMachineId, defaultDate,
}: {
  mode: "create" | "edit";
  logId?: number;
  initial?: MachineLogInitial;
  machines: MachineOption[];
  workCenters: RefOption[];
  shifts: ShiftOption[];
  jobcards: JobcardOption[];
  /** null: the user is an operator and logs in their own name. */
  operators: RefOption[] | null;
  today: string;
  minDate?: string;
  defaultShiftId?: number | null;
  defaultMachineId?: number | null;
  defaultDate?: string;
}) {
  const router = useRouter();
  const editing = mode === "edit" && initial;
  const [date, setDate] = useState(initial?.date ?? defaultDate ?? today);
  const [shiftId, setShiftId] = useState(String(initial?.shiftId ?? defaultShiftId ?? ""));
  const [target, setTarget] = useState<"machine" | "centre">(initial && !initial.machineId && initial.workCenterId ? "centre" : "machine");
  const [machineId, setMachineId] = useState(String(initial?.machineId ?? defaultMachineId ?? ""));
  const [workCenterId, setWorkCenterId] = useState(initial && !initial.machineId && initial.workCenterId ? String(initial.workCenterId) : "");
  const [jobcardId, setJobcardId] = useState(String(initial?.jobcardId ?? ""));
  const [operationId, setOperationId] = useState(String(initial?.operationId ?? ""));
  const [operatorId, setOperatorId] = useState(String(initial?.operatorId ?? ""));
  const [planned, setPlanned] = useState(initial ? String(initial.plannedMinutes) : "");
  const [run, setRun] = useState(initial ? String(initial.runMinutes) : "");
  const [ideal, setIdeal] = useState(initial ? String(initial.idealCycleSeconds) : "");
  const [total, setTotal] = useState(initial ? String(initial.totalQty) : "");
  const [reject, setReject] = useState(initial ? String(initial.rejectQty) : "0");
  const [remarks, setRemarks] = useState(initial?.remarks ?? "");
  const [touched, setTouched] = useState({ planned: Boolean(editing), run: Boolean(editing), ideal: Boolean(editing) });
  // The fetch callback reads the latest "typed by hand" flags without re-running the effect.
  const touchedRef = useRef(touched);
  useEffect(() => { touchedRef.current = touched; }, [touched]);
  const [defaults, setDefaults] = useState<Defaults | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const job = jobcards.find((j) => String(j.id) === jobcardId) ?? null;
  const machine = machines.find((m) => String(m.id) === machineId) ?? null;
  const centreForShift = target === "machine" ? machine?.workCenterId ?? null : workCenterId ? Number(workCenterId) : null;
  const shiftChoices = shifts.filter((s) => (s.isActive || String(s.id) === shiftId) && (s.workCenterId === null || s.workCenterId === centreForShift || String(s.id) === shiftId));

  useEffect(() => {
    const hasTarget = target === "machine" ? Boolean(machineId) : Boolean(workCenterId);
    if (!date || !hasTarget) return;
    const ctl = new AbortController();
    const qs = new URLSearchParams({ date });
    if (shiftId) qs.set("shiftId", shiftId);
    if (target === "machine") qs.set("machineId", machineId);
    else qs.set("workCenterId", workCenterId);
    if (operationId) qs.set("operationId", operationId);
    else if (jobcardId) qs.set("jobcardId", jobcardId);
    if (logId) qs.set("excludeId", String(logId));
    const timer = setTimeout(() => {
      fetch(`/api/machine-logs/defaults?${qs}`, { signal: ctl.signal })
        .then((r) => r.json().then((d) => (r.ok ? (d as Defaults) : null)))
        .then((d) => {
          if (!d) return;
          setDefaults(d);
          const t = touchedRef.current;
          if (!t.planned && d.plannedMinutes !== null) setPlanned(String(d.plannedMinutes));
          if (!t.run && d.runMinutes !== null) setRun(String(d.runMinutes));
          if (!t.ideal && d.idealCycleSeconds > 0) setIdeal(String(d.idealCycleSeconds));
        })
        .catch(() => undefined);
    }, 200);
    return () => { clearTimeout(timer); ctl.abort(); };
  }, [date, shiftId, target, machineId, workCenterId, operationId, jobcardId, logId]);

  const good = Math.max(0, n(total) - n(reject));
  const factors = useMemo(() => logFactors({ plannedMinutes: n(planned), runMinutes: n(run), idealCycleSeconds: n(ideal), totalQty: n(total), goodQty: good }),
    [planned, run, ideal, total, good]);
  const band = oeeBand(factors.oee);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (target === "machine" && !machineId) return setError("Pick the machine.");
    if (target === "centre" && !workCenterId) return setError("Pick the work centre.");
    if (n(reject) > n(total)) return setError("Rejected cannot be more than the total produced.");
    const body: Record<string, unknown> = {
      date,
      shiftId: shiftId ? Number(shiftId) : null,
      jobcardId: jobcardId ? Number(jobcardId) : null,
      operationId: operationId ? Number(operationId) : null,
      plannedMinutes: planned === "" ? undefined : Number(planned),
      runMinutes: run === "" ? undefined : Number(run),
      // Left empty on a new log, the server fills in the routing's ideal cycle time; on an edit, empty clears it.
      idealCycleSeconds: ideal === "" ? (editing ? 0 : undefined) : Number(ideal),
      totalQty: n(total),
      rejectQty: n(reject), // good = total − rejected (worked out by the server as well)
      remarks: remarks.trim(),
    };
    const newMachine = target === "machine" ? Number(machineId) : null;
    const newCentre = target === "centre" ? Number(workCenterId) : null;
    if (!editing || newMachine !== initial.machineId || (target === "centre" && newCentre !== initial.workCenterId)) {
      body.machineId = newMachine;
      body.workCenterId = newCentre;
    }
    if (operators) body.operatorId = operatorId ? Number(operatorId) : null;
    setBusy(true);
    try {
      if (editing) {
        await send(`/api/machine-logs/${logId}`, "PUT", body);
        router.push(`/downtime/logs/${logId}`);
      } else {
        const res = await send<{ id: number }>("/api/machine-logs", "POST", body);
        router.push(`/downtime/logs/${res.id}`);
      }
      router.refresh();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  const calc = defaults?.calc;
  // A whole-work-centre log counts every parallel station, so its minutes can exceed one day.
  const stations = target === "centre" ? Math.max(1, calc?.stations ?? MAX_STATIONS) : 1;
  const shownStations = target === "centre" ? calc?.stations ?? 1 : 1;
  return (
    <form onSubmit={submit} className="grid gap-5 lg:grid-cols-3">
      <div className="space-y-5 lg:col-span-2">
        <section className="grid gap-3 sm:grid-cols-2 md:grid-cols-3">
          <Field label="Date">
            <Input type="date" value={date} max={today} min={minDate} onChange={(e) => setDate(e.target.value)} required />
          </Field>
          <Field label="Shift">
            <Select value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
              <option value="">No shift</option>
              {shiftChoices.map((s) => (
                <option key={s.id} value={s.id}>{s.code} · {s.name} ({s.startTime}–{s.endTime}){s.isActive ? "" : " — inactive"}</option>
              ))}
            </Select>
          </Field>
          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-600">{target === "machine" ? "Machine" : "Work centre"}</span>
              {workCenters.length > 0 && (
                <button type="button" onClick={() => setTarget(target === "machine" ? "centre" : "machine")} className="text-[11px] text-indigo-600 hover:underline">
                  {target === "machine" ? "Log a whole work centre" : "Log one machine"}
                </button>
              )}
            </div>
            {target === "machine" ? (
              <Select value={machineId} onChange={(e) => setMachineId(e.target.value)} required aria-label="Machine">
                <option value="">Select machine…</option>
                {machines.map((m) => <option key={m.id} value={m.id}>{m.code} · {m.name}{m.workCenterCode ? ` (${m.workCenterCode})` : ""}</option>)}
              </Select>
            ) : (
              <Select value={workCenterId} onChange={(e) => setWorkCenterId(e.target.value)} required aria-label="Work centre">
                <option value="">Select work centre…</option>
                {workCenters.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
              </Select>
            )}
          </div>
          <Field label="Jobcard (optional)">
            <Select value={jobcardId} onChange={(e) => { setJobcardId(e.target.value); setOperationId(""); }}>
              <option value="">No jobcard</option>
              {jobcards.map((j) => <option key={j.id} value={j.id}>{j.label}</option>)}
            </Select>
          </Field>
          <Field label="Operation" hint={job && job.operations.length === 0 ? "This jobcard has no operations" : undefined}>
            <Select value={operationId} onChange={(e) => setOperationId(e.target.value)} disabled={!job || job.operations.length === 0}>
              <option value="">{job ? "Whole jobcard" : "Pick a jobcard first"}</option>
              {job?.operations.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </Select>
          </Field>
          {operators && (
            <Field label="Operator">
              <Select value={operatorId} onChange={(e) => setOperatorId(e.target.value)}>
                <option value="">Not recorded</option>
                {operators.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
              </Select>
            </Field>
          )}
        </section>

        <section className="space-y-3 rounded-lg bg-slate-50 p-3 ring-1 ring-inset ring-slate-200">
          <h2 className="text-sm font-semibold text-slate-800">Time</h2>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Planned production (min)" hint={shownStations > 1 ? `(Shift − break − planned stops) × ${shownStations} stations` : "Shift − break − planned stops"}>
              <Input type="number" min={1} max={DAY_MINUTES * stations} step={1} value={planned} required
                onChange={(e) => { setPlanned(e.target.value); setTouched((t) => ({ ...t, planned: true })); }} />
            </Field>
            <Field label="Run time (min)" hint="Planned − breakdowns and other stops">
              <Input type="number" min={0} max={DAY_MINUTES * stations} step={1} value={run} required
                onChange={(e) => { setRun(e.target.value); setTouched((t) => ({ ...t, run: true })); }} />
            </Field>
            <Field label="Ideal cycle time (sec / piece)" hint={defaults?.idealSource ?? "Fastest possible time for one piece"}>
              <Input type="number" min={0} step="0.01" value={ideal}
                onChange={(e) => { setIdeal(e.target.value); setTouched((t) => ({ ...t, ideal: true })); }} />
            </Field>
          </div>
          {calc && defaults?.shift && (
            <p className="text-xs leading-relaxed text-slate-600">
              Shift {defaults.shift.code} {defaults.shift.startTime}–{defaults.shift.endTime}: {calc.spanMinutes} min − break {calc.breakMinutes}
              {calc.plannedDowntimeMinutes > 0 && <> − planned stops {fmtNum(calc.plannedDowntimeMinutes)}</>}
              {shownStations > 1 && <>, × {shownStations} stations</>}
              {calc.loggedPlannedMinutes > 0 && <> − already logged {calc.loggedPlannedMinutes}</>}
              {" "}= <b>planned {calc.plannedMinutes}</b>; − unplanned stops {shownStations > 1 ? `${shownStations} × ` : ""}{fmtNum(calc.unplannedDowntimeMinutes)} = <b>expected run {calc.runMinutes}</b>.
              {(touched.planned || touched.run) && (
                <button type="button" className="ml-1 text-indigo-600 hover:underline"
                  onClick={() => { setPlanned(String(calc.plannedMinutes)); setRun(String(calc.runMinutes)); setTouched((t) => ({ ...t, planned: false, run: false })); }}>
                  Use these
                </button>
              )}
            </p>
          )}
          {calc && calc.stops.length > 0 && (
            <ul className="space-y-1 text-xs text-slate-600">
              {calc.stops.map((s) => (
                <li key={s.id}>
                  <a href={`/downtime/${s.id}`} className="text-indigo-600 hover:underline">{s.categoryLabel}</a>
                  {s.isPlanned ? " (planned)" : ""} {istClockLabel(s.startAt)} – {s.endAt ? istClockLabel(s.endAt) : "still open"}{s.reason ? ` · ${s.reason}` : ""}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="grid gap-3 sm:grid-cols-3">
          <Field label="Total produced">
            <Input type="number" min={0} step="any" value={total} onChange={(e) => setTotal(e.target.value)} required placeholder="0" />
          </Field>
          <Field label="Rejected">
            <Input type="number" min={0} step="any" value={reject} onChange={(e) => setReject(e.target.value)} />
          </Field>
          <Field label="Good">
            <div className="rounded-md bg-slate-100 px-3 py-2 text-sm tabular-nums text-slate-800" aria-live="polite">{fmtNum(good)}</div>
          </Field>
        </section>
        <Field label="Remarks">
          <Textarea value={remarks} onChange={(e) => setRemarks(e.target.value)} rows={2} maxLength={500} placeholder="Optional: tool change, first-off approval, rework …" />
        </Field>

        {defaults && defaults.warnings.length > 0 && (
          <ul className="space-y-1">
            {defaults.warnings.map((w) => (
              <li key={w} className="flex gap-2 text-xs text-amber-800"><TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden /> {w}</li>
            ))}
          </ul>
        )}
        {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-inset ring-rose-200">{error}</p>}
        <div className="flex gap-2">
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : editing ? "Save changes" : "Save production log"}</Button>
          <Button variant="secondary" onClick={() => router.back()}>Cancel</Button>
        </div>
      </div>

      <aside className="space-y-3 lg:sticky lg:top-4 lg:self-start">
        <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-semibold text-slate-800">OEE preview</h2>
            <span className="text-[11px] text-slate-500">{band.label}</span>
          </div>
          <div className="mt-1 text-3xl font-bold tabular-nums text-slate-900">{fmtPct(factors.oee)}</div>
          <dl className="mt-3 space-y-2.5 text-xs text-slate-600">
            <div>
              <dt className="flex justify-between font-medium text-slate-800"><span>Availability</span><span className="tabular-nums">{fmtPct(factors.availability)}</span></dt>
              <dd>run ÷ planned = {fmtNum(Math.min(n(run), n(planned)))} ÷ {fmtNum(n(planned))} min</dd>
            </div>
            <div>
              <dt className="flex justify-between font-medium text-slate-800"><span>Performance</span><span className="tabular-nums">{fmtPct(factors.performance)}</span></dt>
              <dd>ideal cycle × total ÷ run = {fmtNum(n(ideal))} s × {fmtNum(n(total))} ÷ {fmtNum(n(run) * 60)} s{n(ideal) > 0 && n(run) > 0 && (n(ideal) * n(total)) / 60 > n(run) ? " (capped at 100 %)" : ""}</dd>
            </div>
            <div>
              <dt className="flex justify-between font-medium text-slate-800"><span>Quality</span><span className="tabular-nums">{fmtPct(factors.quality)}</span></dt>
              <dd>good ÷ total = {fmtNum(good)} ÷ {fmtNum(n(total))}</dd>
            </div>
            <div className="border-t border-slate-100 pt-2">
              <dt className="font-medium text-slate-800">OEE = availability × performance × quality</dt>
              {n(ideal) <= 0 && n(total) > 0 && <dd className="text-amber-700">Enter the ideal cycle time to measure performance.</dd>}
            </div>
          </dl>
        </div>
        <p className="flex gap-2 text-xs text-slate-500">
          <Info className="h-3.5 w-3.5 shrink-0" aria-hidden />
          Stoppages recorded under Downtime are taken off automatically: planned maintenance from planned time, breakdowns and other stops from run time. Lost time {n(planned) - n(run) > 0 ? `on this log: ${fmtDuration(n(planned) - n(run))}` : "is zero"}.
        </p>
        {calc?.stops.some((s) => !s.endAt) && (
          <p className="text-xs text-rose-600">A stoppage in this shift is still open; its time is counted up to now.</p>
        )}
        {defaults?.calc && defaults.calc.stops.length === 0 && n(planned) - n(run) > 30 && (
          <p className="text-xs text-amber-700">No stoppage is recorded in this shift; log the reason under Downtime so it shows in the loss Pareto (breakdown, setup, no material …).</p>
        )}
      </aside>
    </form>
  );
}
