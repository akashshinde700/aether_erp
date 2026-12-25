"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Moon, Pencil, Plus, Power, Trash2 } from "lucide-react";
import { Badge, Button, Card, Field, Input, Select, td, th } from "@/components/ui";
import {
  WEEKDAY_LABELS, crossesMidnight, daysMaskLabel, fmtDuration, isValidDaysMask, normalizeHHMM, shiftNetMinutes, shiftSpanMinutes,
  workingDaysPerWeek,
} from "@/lib/oee";
import { errorText, send } from "./send";

export type ShiftRow = {
  id: number;
  code: string;
  name: string;
  startTime: string;
  endTime: string;
  breakMinutes: number;
  daysMask: string;
  workCenterId: number | null;
  workCenterLabel: string | null;
  isActive: boolean;
  logCount: number;
};

type Ref = { id: number; code: string; name: string };

type Draft = {
  code: string; name: string; startTime: string; endTime: string; breakMinutes: string; daysMask: string; workCenterId: string; isActive: boolean;
};

const EMPTY: Draft = { code: "", name: "", startTime: "06:00", endTime: "14:00", breakMinutes: "30", daysMask: "1111110", workCenterId: "", isActive: true };

function draftOf(s: ShiftRow): Draft {
  return {
    code: s.code, name: s.name, startTime: s.startTime, endTime: s.endTime, breakMinutes: String(s.breakMinutes),
    daysMask: s.daysMask, workCenterId: s.workCenterId ? String(s.workCenterId) : "", isActive: s.isActive,
  };
}

/** Shift master: list, create, edit, deactivate and delete (delete only while no production log uses it). */
export function ShiftsManager({ shifts, workCenters, canWrite }: { shifts: ShiftRow[]; workCenters: Ref[]; canWrite: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState<number | "new" | null>(shifts.length === 0 && canWrite ? "new" : null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [rowError, setRowError] = useState<{ id: number; text: string } | null>(null);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const toggleDay = (i: number) => set("daysMask", draft.daysMask.split("").map((c, j) => (j === i ? (c === "1" ? "0" : "1") : c)).join(""));

  const clock = { startTime: normalizeHHMM(draft.startTime) ?? "", endTime: normalizeHHMM(draft.endTime) ?? "", breakMinutes: Number(draft.breakMinutes) || 0 };
  const span = shiftSpanMinutes(clock);
  const net = shiftNetMinutes(clock);
  const weekly = net * workingDaysPerWeek(draft.daysMask);
  const editedRow = typeof editing === "number" ? shifts.find((x) => x.id === editing) ?? null : null;
  const currentCentre = editedRow?.workCenterId && !workCenters.some((w) => w.id === editedRow.workCenterId)
    ? { id: editedRow.workCenterId, label: editedRow.workCenterLabel ?? `Work centre #${editedRow.workCenterId}` }
    : null;

  function startNew() {
    setDraft(EMPTY);
    setEditing("new");
    setError("");
  }

  function startEdit(s: ShiftRow) {
    setDraft(draftOf(s));
    setEditing(s.id);
    setError("");
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const body = {
      code: draft.code.trim().toUpperCase(),
      name: draft.name.trim(),
      startTime: draft.startTime,
      endTime: draft.endTime,
      breakMinutes: draft.breakMinutes === "" ? 0 : Number(draft.breakMinutes),
      daysMask: draft.daysMask,
      workCenterId: draft.workCenterId ? Number(draft.workCenterId) : null,
      isActive: draft.isActive,
    };
    try {
      if (editing === "new") await send("/api/shifts", "POST", body);
      else if (editing) await send(`/api/shifts/${editing}`, "PUT", body);
      setEditing(null);
      router.refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function rowAction(s: ShiftRow, action: "toggle" | "delete") {
    setRowError(null);
    if (action === "delete" && !window.confirm(`Delete shift ${s.code}?`)) return;
    try {
      if (action === "toggle") await send(`/api/shifts/${s.id}`, "PUT", { isActive: !s.isActive });
      else await send(`/api/shifts/${s.id}`, "DELETE");
      router.refresh();
    } catch (err) {
      setRowError({ id: s.id, text: errorText(err) });
    }
  }

  return (
    <div className="space-y-4">
      <Card title="Shifts" actions={canWrite && editing === null ? <Button size="sm" onClick={startNew}><Plus className="h-3.5 w-3.5" /> New shift</Button> : undefined}>
        <div className="-m-4 overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={th}>Code</th>
                <th className={th}>Name</th>
                <th className={th}>Time</th>
                <th className={`${th} text-right`}>Break</th>
                <th className={`${th} text-right`}>Working time</th>
                <th className={th}>Days</th>
                <th className={th}>Work centre</th>
                <th className={th}>Status</th>
                {canWrite && <th className={`${th} relative`}><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shifts.length === 0 && (
                <tr><td colSpan={canWrite ? 9 : 8} className="px-3 py-8 text-center text-sm text-slate-500">No shifts yet. A plant usually starts with A (06:00–14:00), B (14:00–22:00) and C (22:00–06:00).</td></tr>
              )}
              {shifts.map((s) => (
                <tr key={s.id} className={s.isActive ? undefined : "bg-slate-50/60 text-slate-400"}>
                  <td className={`${td} font-semibold text-slate-900`}>{s.code}</td>
                  <td className={td}>{s.name}</td>
                  <td className={`${td} whitespace-nowrap tabular-nums`}>
                    {s.startTime}–{s.endTime}
                    {crossesMidnight(s) && (
                      <span className="ml-1.5 inline-flex items-center gap-0.5 rounded bg-indigo-50 px-1 py-px text-[10px] font-medium text-indigo-700" title="Ends on the next calendar day">
                        <Moon className="h-3 w-3" aria-hidden /> next day
                      </span>
                    )}
                  </td>
                  <td className={`${td} text-right tabular-nums`}>{s.breakMinutes} min</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtDuration(shiftNetMinutes(s))}</td>
                  <td className={td}>{daysMaskLabel(s.daysMask)}</td>
                  <td className={td}>{s.workCenterLabel ?? <span className="text-slate-400">All (plant-wide)</span>}</td>
                  <td className={td}><Badge status={s.isActive ? "ACTIVE" : "INACTIVE"} /></td>
                  {canWrite && (
                    <td className={`${td} whitespace-nowrap text-right`}>
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="ghost" onClick={() => startEdit(s)} title="Edit"><Pencil className="h-3.5 w-3.5" /> Edit</Button>
                        <Button size="sm" variant="ghost" onClick={() => rowAction(s, "toggle")} title={s.isActive ? "Deactivate" : "Activate"}>
                          <Power className="h-3.5 w-3.5" /> {s.isActive ? "Deactivate" : "Activate"}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => rowAction(s, "delete")} disabled={s.logCount > 0}
                          title={s.logCount > 0 ? `Used by ${s.logCount} production log(s); deactivate instead` : "Delete"}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                      {rowError?.id === s.id && <p className="mt-1 max-w-xs whitespace-normal text-left text-xs text-rose-600">{rowError.text}</p>}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {canWrite && editing !== null && (
        <Card title={editing === "new" ? "New shift" : `Edit shift ${draft.code}`}>
          <form onSubmit={save} className="space-y-4">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
              <Field label="Code">
                <Input value={draft.code} onChange={(e) => set("code", e.target.value.toUpperCase())} maxLength={20} required placeholder="A" />
              </Field>
              <Field label="Name" className="col-span-1 md:col-span-2">
                <Input value={draft.name} onChange={(e) => set("name", e.target.value)} maxLength={80} required placeholder="General / First shift" />
              </Field>
              <Field label="Starts">
                <Input type="time" value={draft.startTime} onChange={(e) => set("startTime", e.target.value)} required />
              </Field>
              <Field label="Ends" hint="Before the start = next day">
                <Input type="time" value={draft.endTime} onChange={(e) => set("endTime", e.target.value)} required />
              </Field>
              <Field label="Break (min)">
                <Input type="number" min={0} max={720} step={5} value={draft.breakMinutes} onChange={(e) => set("breakMinutes", e.target.value)} />
              </Field>
            </div>
            <div className="grid gap-3 md:grid-cols-6">
              <div className="md:col-span-3">
                <span className="mb-1 block text-xs font-medium text-slate-600">Working days</span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Working days">
                  {WEEKDAY_LABELS.map((d, i) => {
                    const on = draft.daysMask[i] === "1";
                    return (
                      <button key={d} type="button" aria-pressed={on} onClick={() => toggleDay(i)}
                        className={`min-w-11 rounded-md px-2.5 py-2 text-sm font-medium ring-1 ring-inset ${on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-300 hover:bg-slate-50"}`}>
                        {d}
                      </button>
                    );
                  })}
                </div>
              </div>
              <Field label="Work centre" className="md:col-span-2" hint="Blank = every work centre">
                <Select value={draft.workCenterId} onChange={(e) => set("workCenterId", e.target.value)}>
                  <option value="">All work centres (plant-wide)</option>
                  {workCenters.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}</option>)}
                  {/* The shift's own centre may have been deactivated since; show it instead of a wrong "plant-wide". */}
                  {currentCentre && <option value={currentCentre.id}>{currentCentre.label} (inactive)</option>}
                </Select>
              </Field>
              <label className="flex items-center gap-2 self-end pb-2 text-sm text-slate-700">
                <input type="checkbox" checked={draft.isActive} onChange={(e) => set("isActive", e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
                Active
              </label>
            </div>
            <p className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-600">
              {span > 0 ? (
                <>
                  Span <b className="tabular-nums">{fmtDuration(span)}</b>
                  {crossesMidnight(clock) && <> (ends the next day)</>} − break {clock.breakMinutes} min = <b className="tabular-nums">{fmtDuration(net)}</b> working time per shift
                  {isValidDaysMask(draft.daysMask) ? <> · {daysMaskLabel(draft.daysMask)} · <b className="tabular-nums">{fmtDuration(weekly)}</b> a week</> : <> · pick at least one day</>}
                </>
              ) : "Enter the start and end times."}
            </p>
            {error && <p className="text-sm text-rose-600">{error}</p>}
            <div className="flex gap-2">
              <Button type="submit" disabled={busy}>{busy ? "Saving…" : editing === "new" ? "Create shift" : "Save changes"}</Button>
              <Button variant="secondary" onClick={() => { setEditing(null); setError(""); }}>Cancel</Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
