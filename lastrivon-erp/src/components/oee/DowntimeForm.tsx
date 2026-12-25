"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { CircleStop, Play } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import {
  COMMON_REASONS, DOWNTIME_CATEGORIES, categoryDefaultPlanned, fmtDuration, istDateTimeInput, parseIstDateTime, type DowntimeCategoryKey,
} from "@/lib/oee";
import { errorText, send } from "./send";
import type { MachineStateKey } from "./bits";

export type MachineOption = {
  id: number; code: string; name: string; workCenterId: number | null; workCenterCode: string | null; state: MachineStateKey;
};
export type RefOption = { id: number; label: string };

export type DowntimeInitial = {
  machineId: number | null;
  workCenterId: number | null;
  category: DowntimeCategoryKey;
  isPlanned: boolean;
  /** IST "YYYY-MM-DDTHH:MM" */
  startAt: string;
  endAt: string | null;
  reason: string;
  actionTaken: string;
  jobcardId: number | null;
  reportedById: number | null;
};

const STATE_WORD: Record<MachineStateKey, string> = { RUNNING: "running", DOWN: "DOWN", PLANNED_STOP: "planned stop", RETIRED: "retired" };

/**
 * Quick, phone-friendly stoppage form: pick the machine, tap the reason category, and either leave
 * it open ("still stopped") or record when it ran again and what was done. Also used to correct a record.
 */
export function DowntimeForm({
  mode, recordId, initial, machines, workCenters, jobcards, reporters, currentUserId, nowInput, defaultMachineId, defaultCategory,
}: {
  mode: "create" | "edit";
  recordId?: number;
  initial?: DowntimeInitial;
  machines: MachineOption[];
  workCenters: RefOption[];
  jobcards: RefOption[];
  /** People a stoppage may be reported for; null when the user always reports in their own name. */
  reporters: RefOption[] | null;
  currentUserId: number;
  nowInput: string;
  defaultMachineId?: number | null;
  defaultCategory?: DowntimeCategoryKey;
}) {
  const router = useRouter();
  const start0 = initial ?? {
    machineId: defaultMachineId ?? null, workCenterId: null, category: defaultCategory ?? "BREAKDOWN",
    isPlanned: categoryDefaultPlanned(defaultCategory ?? "BREAKDOWN"), startAt: nowInput, endAt: null, reason: "", actionTaken: "",
    jobcardId: null, reportedById: currentUserId,
  };
  const [target, setTarget] = useState<"machine" | "centre">(start0.machineId || !start0.workCenterId ? "machine" : "centre");
  const [machineId, setMachineId] = useState(start0.machineId ? String(start0.machineId) : "");
  const [workCenterId, setWorkCenterId] = useState(start0.workCenterId && !start0.machineId ? String(start0.workCenterId) : "");
  const [category, setCategory] = useState<DowntimeCategoryKey>(start0.category);
  const [isPlanned, setIsPlanned] = useState(start0.isPlanned);
  const [startAt, setStartAt] = useState(start0.startAt);
  const [running, setRunning] = useState(Boolean(start0.endAt));
  const [endAt, setEndAt] = useState(start0.endAt ?? nowInput);
  const [minutes, setMinutes] = useState("");
  const [reason, setReason] = useState(start0.reason);
  const [actionTaken, setActionTaken] = useState(start0.actionTaken);
  const [jobcardId, setJobcardId] = useState(start0.jobcardId ? String(start0.jobcardId) : "");
  const [reportedById, setReportedById] = useState(start0.reportedById ? String(start0.reportedById) : String(currentUserId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const machine = machines.find((m) => String(m.id) === machineId) ?? null;
  const meta = DOWNTIME_CATEGORIES.find((c) => c.key === category)!;
  const suggestions = COMMON_REASONS[category] ?? [];
  const needsAction = running && category === "BREAKDOWN";

  const duration = useMemo(() => {
    const s = parseIstDateTime(startAt);
    if (!s || !running) return null;
    if (minutes.trim()) return Number(minutes) > 0 ? Number(minutes) : null;
    const e = parseIstDateTime(endAt);
    return e ? Math.round((e.getTime() - s.getTime()) / 60_000) : null;
  }, [startAt, endAt, minutes, running]);

  function pickCategory(key: DowntimeCategoryKey) {
    setCategory(key);
    setIsPlanned(categoryDefaultPlanned(key));
  }

  const shift = (mins: number) => setStartAt(istDateTimeInput(Date.now() - mins * 60_000));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (target === "machine" && !machineId) return setError("Pick the machine.");
    if (target === "centre" && !workCenterId) return setError("Pick the work centre.");
    if (needsAction && !actionTaken.trim()) return setError("Describe the action taken to fix the breakdown.");
    const body: Record<string, unknown> = {
      category,
      isPlanned: category === "BREAKDOWN" ? false : isPlanned,
      startAt,
      reason: reason.trim(),
      actionTaken: actionTaken.trim(),
      jobcardId: jobcardId ? Number(jobcardId) : null,
    };
    const newMachine = target === "machine" ? Number(machineId) : null;
    const newCentre = target === "centre" ? Number(workCenterId) : null;
    if (mode === "create" || newMachine !== (initial?.machineId ?? null) || (target === "centre" && newCentre !== (initial?.workCenterId ?? null))) {
      body.machineId = newMachine;
      body.workCenterId = newCentre;
    }
    if (reporters && (mode === "create" || Number(reportedById) !== (initial?.reportedById ?? null))) body.reportedById = Number(reportedById) || currentUserId;
    if (running) {
      if (minutes.trim()) body.minutes = Number(minutes);
      else body.endAt = endAt;
    } else if (mode === "edit") {
      body.endAt = null;
    }
    setBusy(true);
    try {
      if (mode === "create") {
        const res = await send<{ id: number }>("/api/downtime", "POST", body);
        router.push(`/downtime/${res.id}`);
      } else {
        await send(`/api/downtime/${recordId}`, "PUT", body);
        router.push(`/downtime/${recordId}`);
      }
      router.refresh();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  const chip = (active: boolean) =>
    `rounded-lg px-3 py-3 text-left text-sm ring-1 ring-inset transition-colors ${active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50"}`;

  return (
    <form onSubmit={submit} className="space-y-5">
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-800">1. Which machine?</h2>
          <div className="flex rounded-md text-xs ring-1 ring-slate-300" role="group" aria-label="Stoppage applies to">
            <button type="button" aria-pressed={target === "machine"} onClick={() => setTarget("machine")}
              className={`rounded-l-md px-2.5 py-1.5 ${target === "machine" ? "bg-slate-800 text-white" : "bg-white text-slate-600"}`}>One machine</button>
            <button type="button" aria-pressed={target === "centre"} onClick={() => setTarget("centre")} disabled={workCenters.length === 0}
              className={`rounded-r-md px-2.5 py-1.5 disabled:opacity-40 ${target === "centre" ? "bg-slate-800 text-white" : "bg-white text-slate-600"}`}>Whole work centre</button>
          </div>
        </div>
        {target === "machine" ? (
          <Select value={machineId} onChange={(e) => setMachineId(e.target.value)} className="py-3 text-base" aria-label="Machine" required>
            <option value="">Select machine…</option>
            {machines.map((m) => (
              <option key={m.id} value={m.id}>
                {m.code} · {m.name}{m.workCenterCode ? ` (${m.workCenterCode})` : ""}{m.state !== "RUNNING" ? ` — ${STATE_WORD[m.state]}` : ""}
              </option>
            ))}
          </Select>
        ) : (
          <Select value={workCenterId} onChange={(e) => setWorkCenterId(e.target.value)} className="py-3 text-base" aria-label="Work centre" required>
            <option value="">Select work centre…</option>
            {workCenters.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
          </Select>
        )}
        {machine?.state === "DOWN" && mode === "create" && (
          <p className="text-xs text-rose-600">This machine already has an open stoppage. Close that one first, or record this one with an end time before it started.</p>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-slate-800">2. What stopped it?</h2>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {DOWNTIME_CATEGORIES.map((c) => (
            <button key={c.key} type="button" aria-pressed={category === c.key} onClick={() => pickCategory(c.key)} className={chip(category === c.key)}>
              <span className="block font-medium">{c.label}</span>
            </button>
          ))}
        </div>
        <p className="text-xs text-slate-500">{meta.hint}</p>
        <label className={`flex items-center gap-2 text-sm ${category === "BREAKDOWN" ? "text-slate-400" : "text-slate-700"}`}>
          <input type="checkbox" checked={category === "BREAKDOWN" ? false : isPlanned} disabled={category === "BREAKDOWN"}
            onChange={(e) => setIsPlanned(e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
          Planned stop (scheduled in advance: reduces planned time instead of availability)
        </label>
      </section>

      <section className="grid gap-3 md:grid-cols-2">
        <div>
          <Field label="3. Stopped at">
            <Input type="datetime-local" value={startAt} onChange={(e) => setStartAt(e.target.value)} required className="py-3 text-base" />
          </Field>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {[["Now", 0], ["15 min ago", 15], ["30 min ago", 30], ["1 h ago", 60]].map(([label, mins]) => (
              <button key={label} type="button" onClick={() => shift(Number(mins))} className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-200">{label}</button>
            ))}
          </div>
        </div>
        <div>
          <span className="mb-1 block text-xs font-medium text-slate-600">4. Status</span>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" aria-pressed={!running} onClick={() => setRunning(false)} className={chip(!running)}>
              <CircleStop className="mb-0.5 h-4 w-4" aria-hidden /> Still stopped
            </button>
            <button type="button" aria-pressed={running}
              onClick={() => {
                setRunning(true);
                // An untouched end time is when the form was opened, possibly before the stop time picked since.
                if (!endAt || (!start0.endAt && endAt === nowInput)) setEndAt(istDateTimeInput(Date.now()));
              }}
              className={chip(running)}>
              <Play className="mb-0.5 h-4 w-4" aria-hidden /> Running again
            </button>
          </div>
        </div>
      </section>

      {running && (
        <section className="grid gap-3 rounded-lg bg-slate-50 p-3 md:grid-cols-3">
          <Field label="Running again at">
            <Input type="datetime-local" value={endAt} onChange={(e) => { setEndAt(e.target.value); setMinutes(""); }} disabled={Boolean(minutes.trim())} />
          </Field>
          <Field label="or duration (minutes)">
            <Input type="number" min={1} step={1} value={minutes} onChange={(e) => setMinutes(e.target.value)} placeholder="e.g. 45" />
          </Field>
          <div className="self-end pb-2 text-sm text-slate-600">
            {duration !== null ? (duration > 0 ? <>Stopped for <b>{fmtDuration(duration)}</b></> : <span className="text-rose-600">The end must be after the start</span>) : null}
          </div>
        </section>
      )}

      <section className="grid gap-3 md:grid-cols-2">
        <div>
          <Field label="Reason">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} list="downtime-reasons" placeholder="What happened?" className="py-3 text-base" />
          </Field>
          <datalist id="downtime-reasons">{suggestions.map((s) => <option key={s} value={s} />)}</datalist>
          {suggestions.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {suggestions.slice(0, 5).map((s) => (
                <button key={s} type="button" onClick={() => setReason(s)} className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-200">{s}</button>
              ))}
            </div>
          )}
        </div>
        <Field label={needsAction ? "Action taken (required to close a breakdown)" : "Action taken"}>
          <Textarea value={actionTaken} onChange={(e) => setActionTaken(e.target.value)} maxLength={1000} rows={3}
            placeholder={running ? "What was done to get it running?" : "Optional now; required when you close a breakdown"} />
        </Field>
      </section>

      <section className="grid gap-3 md:grid-cols-2">
        <Field label="Jobcard (optional)" hint="The job that was on the machine">
          <Select value={jobcardId} onChange={(e) => setJobcardId(e.target.value)}>
            <option value="">No jobcard</option>
            {jobcards.map((j) => <option key={j.id} value={j.id}>{j.label}</option>)}
          </Select>
        </Field>
        {reporters && (
          <Field label="Reported by">
            <Select value={reportedById} onChange={(e) => setReportedById(e.target.value)}>
              {reporters.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
            </Select>
          </Field>
        )}
      </section>

      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-inset ring-rose-200">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy} variant={running ? "primary" : "danger"} className="px-5 py-3 text-base">
          {busy ? "Saving…" : mode === "edit" ? "Save changes" : running ? "Record stoppage" : "Report — machine is down"}
        </Button>
        <Button variant="secondary" onClick={() => router.back()} className="py-3">Cancel</Button>
      </div>
    </form>
  );
}
