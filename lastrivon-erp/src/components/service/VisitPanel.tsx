"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarPlus, LoaderCircle, Trash2 } from "lucide-react";
import { Button, Field, Input, Textarea } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { fmtDate } from "@/lib/format";
import { istClock } from "./meta";
import { callApi, errorText } from "./api";
import type { EngineerOption } from "./ServiceCallForm";

export type VisitRow = {
  id: number; visitDate: string; engineer: string; external: boolean; startTime: string | null; endTime: string | null;
  hours: number | null; workDone: string | null; nextAction: string | null; canDelete: boolean;
};

type Props = {
  callId: number;
  visits: VisitRow[];
  /** The user may log visits on this call now (null = allowed). */
  canLog: boolean;
  blockedReason: string | null;
  isDesk: boolean;
  engineers: EngineerOption[];
  defaultEngineerId: number | null;
  today: string;
  openedDay: string;
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Site visits of a call: list, log a visit (times or hours on site), remove a wrong entry. */
export function VisitPanel({ callId, visits, canLog, blockedReason, isDesk, engineers, defaultEngineerId, today, openedDay }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [visitDate, setVisitDate] = useState(today);
  const [engineerId, setEngineerId] = useState(defaultEngineerId ? String(defaultEngineerId) : "");
  const [outside, setOutside] = useState(false);
  const [engineerName, setEngineerName] = useState("");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [hours, setHours] = useState("");
  const [workDone, setWorkDone] = useState("");
  const [nextAction, setNextAction] = useState("");

  const computed = useMemo(() => {
    if (!HHMM.test(startTime) || !HHMM.test(endTime)) return null;
    const [sh, sm] = startTime.split(":").map(Number);
    const [eh, em] = endTime.split(":").map(Number);
    const mins = eh * 60 + em - (sh * 60 + sm);
    return mins > 0 ? Math.round((mins / 60) * 100) / 100 : 0;
  }, [startTime, endTime]);
  const totalHours = Math.round(visits.reduce((s, v) => s + (v.hours ?? 0), 0) * 100) / 100;

  function reset() {
    setVisitDate(today); setStartTime(""); setEndTime(""); setHours(""); setWorkDone(""); setNextAction(""); setEngineerName(""); setOutside(false);
  }

  async function save() {
    setError("");
    if (workDone.trim().length < 3) { setError("Describe the work done on the visit"); return; }
    if (Boolean(startTime) !== Boolean(endTime)) { setError("Enter both the start and the end time, or neither"); return; }
    if (computed !== null && computed <= 0) { setError("The end time must be after the start time"); return; }
    if (outside && engineerName.trim().length < 2) { setError("Enter the outside technician's name"); return; }
    const body: Record<string, unknown> = { visitDate, startTime, endTime, workDone: workDone.trim(), nextAction: nextAction.trim() };
    if (!startTime && hours) body.hours = hours;
    if (isDesk) {
      if (outside) body.engineerName = engineerName.trim();
      else if (engineerId) body.engineerId = engineerId;
    }
    setBusy("save");
    try {
      await callApi(`/api/service-calls/${callId}/visits`, "POST", body);
      reset();
      setOpen(false);
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }

  async function remove(v: VisitRow) {
    if (!window.confirm(`Remove the visit of ${fmtDate(v.visitDate)} by ${v.engineer}?`)) return;
    setBusy(`del${v.id}`);
    setError("");
    try {
      await callApi(`/api/service-calls/${callId}/visits/${v.id}`, "DELETE");
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }

  return (
    <div>
      {visits.length === 0 ? (
        <p className="rounded-lg bg-slate-50 px-3 py-4 text-center text-sm text-slate-500 ring-1 ring-slate-200">
          No visits logged yet.{canLog ? " Log each trip to site with the work done — hours feed the service charge." : blockedReason ? ` ${blockedReason}.` : ""}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-slate-500">
                <th className="py-2 pr-3">Date</th><th className="py-2 pr-3">Engineer</th><th className="py-2 pr-3">Time</th>
                <th className="py-2 pr-3 text-right">Hours</th><th className="py-2 pr-3">Work done</th><th className="py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visits.map((v) => (
                <tr key={v.id} className="align-top">
                  <td className="whitespace-nowrap py-2 pr-3">{fmtDate(v.visitDate)}</td>
                  <td className="py-2 pr-3">{v.engineer}{v.external && <span className="ml-1 text-[11px] text-slate-400">(outside)</span>}</td>
                  <td className="whitespace-nowrap py-2 pr-3 tabular-nums">{v.startTime && v.endTime ? `${istClock(v.startTime)}–${istClock(v.endTime)}` : "-"}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{v.hours ?? "-"}</td>
                  <td className="py-2 pr-3">
                    <p className="whitespace-pre-line text-slate-700">{v.workDone}</p>
                    {v.nextAction && <p className="mt-0.5 text-xs text-slate-500">Next: {v.nextAction}</p>}
                  </td>
                  <td className="py-2 text-right">
                    {v.canDelete && (
                      <button type="button" onClick={() => void remove(v)} disabled={busy !== ""} className="relative rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600" title="Remove visit">
                        {busy === `del${v.id}` ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Trash2 className="h-4 w-4" aria-hidden="true" />}
                        <span className="sr-only">Remove visit</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="text-xs font-medium text-slate-600"><td className="pt-2" colSpan={3}>{visits.length} visit{visits.length === 1 ? "" : "s"}</td><td className="pt-2 pr-3 text-right tabular-nums">{totalHours} h</td><td colSpan={2} /></tr>
            </tfoot>
          </table>
        </div>
      )}

      {error && !open && <p role="alert" className="mt-2 text-xs font-medium text-rose-600">{error}</p>}

      {canLog && !open && (
        <div className="mt-3">
          <Button variant="secondary" size="sm" onClick={() => { setError(""); setOpen(true); }}><CalendarPlus className="h-4 w-4" aria-hidden="true" /> Log a visit</Button>
        </div>
      )}

      {open && (
        <div className="mt-3 space-y-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200"
          onKeyDown={(e) => { if (e.key === "Escape" && !busy) setOpen(false); }}>
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Visit date"><Input type="date" value={visitDate} min={openedDay} max={today} onChange={(e) => setVisitDate(e.target.value)} /></Field>
            <Field label="From"><Input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} /></Field>
            <Field label="To"><Input type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} /></Field>
            <Field label="Hours on site" hint={computed !== null ? `= ${computed} h from the times` : "Or enter the hours"}>
              <Input type="number" min={0} max={24} step="0.25" value={computed !== null ? String(computed) : hours} disabled={computed !== null} onChange={(e) => setHours(e.target.value)} />
            </Field>
          </div>
          {isDesk && (
            <div className="grid gap-3 sm:grid-cols-2">
              {outside ? (
                <Field label="Outside technician"><Input value={engineerName} maxLength={120} onChange={(e) => setEngineerName(e.target.value)} placeholder="Name and firm" /></Field>
              ) : (
                <Field label="Engineer">
                  <SearchSelect label="Engineer" value={engineerId} options={engineers.map((e) => ({ value: e.id, label: e.name, sub: e.department ?? undefined }))} onChange={(v) => setEngineerId(v)} placeholder="Assigned engineer" />
                </Field>
              )}
              <label className="flex items-center gap-2 self-end pb-2 text-sm text-slate-700">
                <input type="checkbox" className="h-4 w-4 rounded border-slate-300" checked={outside} onChange={(e) => setOutside(e.target.checked)} />
                Visit by an outside technician
              </label>
            </div>
          )}
          <Field label="Work done *"><Textarea rows={3} maxLength={2000} value={workDone} onChange={(e) => setWorkDone(e.target.value)} placeholder="Inspection, readings, parts replaced, tests done" /></Field>
          <Field label="Next action"><Input value={nextAction} maxLength={1000} onChange={(e) => setNextAction(e.target.value)} placeholder="e.g. Return with seal kit on Monday" /></Field>
          {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 ring-1 ring-rose-200">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={busy !== ""}>Back</Button>
            <Button size="sm" onClick={() => void save()} disabled={busy !== ""}>
              {busy === "save" && <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />} Save visit
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
