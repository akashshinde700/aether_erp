"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, Copy, Plus, Save, Send, Undo2, X } from "lucide-react";
import { Badge, Button, Select } from "@/components/ui";
import { fmtDate } from "@/lib/format";
import {
  DAY_HOURS_MAX, HOURS_MAX, HOURS_MIN, TIMESHEET_STATUS_LABEL, WEEKDAY_LABELS, addDaysIso, fmtHours, round2, weekLabel, weekStartIso,
  type TimesheetStatusKey,
} from "@/lib/pm";
import { ConfirmDialog, Note } from "./Modal";
import { errorText, sendJson } from "./api";

export type GridProject = {
  id: number; code: string; name: string; status: string;
  phases: { id: number; name: string; completed: boolean }[];
  tasks: { id: number; title: string; phaseId: number | null; done: boolean; mine: boolean }[];
};
export type GridEntry = {
  id: number; projectId: number; projectCode: string; projectName: string; projectStatus: string;
  phaseId: number | null; phaseName: string | null; taskId: number | null; taskTitle: string | null;
  date: string; hours: number; billable: boolean; notes: string | null; status: string; rejectReason: string | null; approvedBy: string | null;
};
export type GridWeek = {
  weekStart: string; days: string[]; today: string; user: { id: number; name: string };
  entries: GridEntry[]; byDay: number[]; total: number; billable: number; counts: Record<string, number>;
  previousRows: { projectId: number; phaseId: number | null; taskId: number | null; billable: boolean; notes: string | null }[];
};

type Row = { key: string; projectId: string; phaseId: string; taskId: string; billable: boolean; notes: string; hours: string[] };

const EDITABLE = ["DRAFT", "REJECTED"];

/*
 * The page re-keys the grid when the saved entries come back from the server (so it re-initialises
 * from them); that remount would drop the "Saved" / "Submitted" message, so it is carried across.
 */
let carried: { scope: string; text: string; at: number } | null = null;
const carryNotice = (scope: string, text: string) => { carried = { scope, text, at: Date.now() }; };
const carriedNotice = (scope: string): string | null =>
  carried && carried.scope === scope && Date.now() - carried.at < 15_000 ? carried.text : null;

let seq = 0;
const newKey = () => `r${Date.now().toString(36)}${(seq++).toString(36)}`;
const rowKey = (projectId: number | string, phaseId: number | string | null, taskId: number | string | null, billable: boolean) =>
  `${projectId}|${taskId ? `t${taskId}` : `p${phaseId || 0}`}|${billable ? 1 : 0}`;
const cellValue = (h: number) => (h ? String(round2(h)) : "");

function cellError(raw: string): string | null {
  const s = raw.replace(/,/g, "").trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return "Enter a number";
  if (n === 0) return null;
  if (n < HOURS_MIN) return `At least ${HOURS_MIN} h`;
  if (n > HOURS_MAX) return `At most ${HOURS_MAX} h`;
  return null;
}
const cellHours = (raw: string) => {
  const n = Number(raw.replace(/,/g, "").trim() || 0);
  return Number.isFinite(n) ? n : 0;
};

/** Weekly timesheet (Mon–Sun): rows of project / phase / task with hours per day; save as draft, submit for approval. */
export function TimesheetGrid({ week, projects, users, meId }: {
  week: GridWeek; projects: GridProject[]; users: { id: number; name: string }[] | null; meId: number;
}) {
  const router = useRouter();
  const editableEntries = week.entries.filter((e) => EDITABLE.includes(e.status));
  const lockedEntries = week.entries.filter((e) => !EDITABLE.includes(e.status));
  const initialRows = useMemo<Row[]>(() => {
    const map = new Map<string, Row>();
    for (const e of editableEntries) {
      const k = rowKey(e.projectId, e.phaseId, e.taskId, e.billable);
      const row = map.get(k) ?? {
        key: newKey(), projectId: String(e.projectId), phaseId: e.phaseId ? String(e.phaseId) : "", taskId: e.taskId ? String(e.taskId) : "",
        billable: e.billable, notes: "", hours: ["", "", "", "", "", "", ""],
      };
      const i = week.days.indexOf(e.date);
      if (i >= 0) row.hours[i] = cellValue(cellHours(row.hours[i]) + e.hours);
      if (!row.notes && e.notes) row.notes = e.notes;
      map.set(k, row);
    }
    return [...map.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [rows, setRows] = useState<Row[]>(initialRows.length ? initialRows : projects.length ? [blankRow(projects)] : []);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"save" | "submit" | "recall" | null>(null);
  const [confirm, setConfirm] = useState<"submit" | "recall" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scope = `${week.weekStart}|${week.user.id}`;
  const [notice, setNotice] = useState<string | null>(() => carriedNotice(scope));
  useEffect(() => { carried = null; }, []);
  const announce = (text: string) => { setNotice(text); carryNotice(scope, text); };

  const futureDay = week.days.map((d) => d > week.today);
  const projectById = useMemo(() => new Map(projects.map((p) => [String(p.id), p])), [projects]);

  // Locked (submitted / approved) rows, read only.
  const lockedRows = useMemo(() => {
    const map = new Map<string, { label: string; status: string; hours: number[]; billable: boolean; approvedBy: string | null }>();
    for (const e of lockedEntries) {
      const k = `${rowKey(e.projectId, e.phaseId, e.taskId, e.billable)}|${e.status}`;
      const row = map.get(k) ?? {
        label: [e.projectCode, e.phaseName, e.taskTitle].filter(Boolean).join(" · "), status: e.status, hours: [0, 0, 0, 0, 0, 0, 0], billable: e.billable, approvedBy: e.approvedBy,
      };
      const i = week.days.indexOf(e.date);
      if (i >= 0) row.hours[i] = round2(row.hours[i] + e.hours);
      map.set(k, row);
    }
    return [...map.values()];
  }, [lockedEntries, week.days]);
  const rejected = editableEntries.filter((e) => e.status === "REJECTED" && e.rejectReason);

  const dayTotals = week.days.map((_, i) => round2(
    rows.reduce((s, r) => s + cellHours(r.hours[i]), 0) + lockedRows.reduce((s, r) => s + r.hours[i], 0),
  ));
  const weekTotal = round2(dayTotals.reduce((s, h) => s + h, 0));
  const draftTotal = round2(rows.reduce((s, r) => s + r.hours.reduce((t, h) => t + cellHours(h), 0), 0));
  const cellProblems = rows.some((r) => r.hours.some((h) => cellError(h)));
  const dayProblems = dayTotals.some((h) => h > DAY_HOURS_MAX + 0.001);
  const missingProject = rows.some((r) => !r.projectId && r.hours.some((h) => cellHours(h) !== 0));
  const invalid = cellProblems || dayProblems || missingProject;
  const editableCount = rows.filter((r) => r.hours.some((h) => cellHours(h) > 0)).length;
  const submittable = (week.counts.DRAFT ?? 0) + (week.counts.REJECTED ?? 0) > 0 || (dirty && draftTotal > 0);

  const update = (key: string, patch: Partial<Row>) => {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
    setDirty(true);
    setNotice(null);
  };
  const setCell = (key: string, i: number, v: string) => {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, hours: r.hours.map((h, j) => (j === i ? v : h)) } : r)));
    setDirty(true);
    setNotice(null);
  };

  const payload = () => ({
    weekStart: week.weekStart,
    userId: week.user.id,
    rows: rows.map((r) => ({
      projectId: r.projectId ? Number(r.projectId) : null, phaseId: r.phaseId ? Number(r.phaseId) : null, taskId: r.taskId ? Number(r.taskId) : null,
      billable: r.billable, notes: r.notes.trim(), hours: r.hours.map((h, i) => (futureDay[i] ? 0 : cellHours(h))),
    })),
  });

  const save = useCallback(async (quiet = false) => {
    if (invalid) { setError("Fix the highlighted hours first."); return false; }
    setBusy("save");
    setError(null);
    try {
      const res = await sendJson<{ created: number; updated: number; deleted: number; draftHours: number }>("/api/timesheets/week", payload());
      setDirty(false);
      if (!quiet) announce(`Saved — ${fmtHours(res.draftHours)} in draft${res.created + res.updated + res.deleted ? "" : " (no changes)"}`);
      router.refresh();
      return true;
    } catch (e) {
      setError(errorText(e, "Could not save the timesheet"));
      return false;
    } finally {
      setBusy(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invalid, rows, week.weekStart, week.user.id]);

  async function submit() {
    if (dirty && !(await save(true))) { setConfirm(null); return; }
    setBusy("submit");
    setError(null);
    try {
      const res = await sendJson<{ submitted: number; hours: number }>("/api/timesheets/submit", { weekStart: week.weekStart, userId: week.user.id });
      setConfirm(null);
      announce(`Submitted ${fmtHours(res.hours)} for approval`);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not submit the week"));
    } finally {
      setBusy(null);
    }
  }
  async function recall() {
    setBusy("recall");
    setError(null);
    try {
      await sendJson("/api/timesheets/recall", { weekStart: week.weekStart, userId: week.user.id });
      setConfirm(null);
      announce("Recalled — the hours are back in draft");
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not recall the week"));
    } finally {
      setBusy(null);
    }
  }

  // Ctrl / Cmd + S saves the draft.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!busy) void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, save]);

  // Warn before leaving with unsaved hours.
  useEffect(() => {
    if (!dirty) return;
    const onLeave = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [dirty]);

  const go = (weekStart: string, userId = week.user.id) => {
    if (dirty && !window.confirm("You have unsaved hours on this week. Leave without saving?")) return;
    const sp = new URLSearchParams({ week: weekStart });
    if (userId !== meId) sp.set("userId", String(userId));
    router.push(`/pm/timesheets?${sp.toString()}`);
  };

  function copyLastWeek() {
    const have = new Set(rows.map((r) => rowKey(r.projectId, r.phaseId || null, r.taskId || null, r.billable)));
    const add = week.previousRows
      .filter((p) => projectById.has(String(p.projectId)) && !have.has(rowKey(p.projectId, p.phaseId, p.taskId, p.billable)))
      .map((p) => ({
        key: newKey(), projectId: String(p.projectId), phaseId: p.phaseId ? String(p.phaseId) : "", taskId: p.taskId ? String(p.taskId) : "",
        billable: p.billable, notes: p.notes ?? "", hours: ["", "", "", "", "", "", ""],
      }));
    if (!add.length) { setNotice("Last week's rows are already here (or their projects are closed)."); return; }
    setRows((rs) => [...rs.filter((r) => r.projectId || r.hours.some((h) => h.trim())), ...add]);
    setDirty(true);
    setNotice(`Added ${add.length} row${add.length === 1 ? "" : "s"} from last week — fill in the hours`);
  }

  const thisWeek = weekStartIso(week.today);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => go(addDaysIso(week.weekStart, -7))} title="Previous week">
            <ChevronLeft className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Previous week</span>
          </Button>
          <div className="min-w-[200px] text-center">
            <div className="text-sm font-semibold text-slate-900">{weekLabel(week.weekStart)}</div>
            <div className="text-[11px] text-slate-500">{week.user.id === meId ? "Your hours" : `Hours of ${week.user.name}`}</div>
          </div>
          <Button variant="secondary" size="sm" onClick={() => go(addDaysIso(week.weekStart, 7))} disabled={addDaysIso(week.weekStart, 7) > week.today} title="Next week">
            <ChevronRight className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Next week</span>
          </Button>
          {week.weekStart !== thisWeek && <Button variant="ghost" size="sm" onClick={() => go(thisWeek)}>This week</Button>}
          <input type="date" aria-label="Jump to week" max={week.today} className="rounded-md px-2 py-1 text-xs ring-1 ring-inset ring-slate-300"
            onChange={(e) => { if (e.target.value) go(e.target.value); }} />
        </div>
        {users && (
          <label className="flex items-center gap-2 text-xs text-slate-600">
            Timesheet of
            <Select value={String(week.user.id)} onChange={(e) => go(week.weekStart, Number(e.target.value))} className="!w-auto !py-1 text-xs">
              {users.map((u) => <option key={u.id} value={u.id}>{u.name}{u.id === meId ? " (me)" : ""}</option>)}
            </Select>
          </label>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        {(["DRAFT", "SUBMITTED", "APPROVED", "REJECTED"] as TimesheetStatusKey[]).filter((s) => week.counts[s]).map((s) => (
          <Badge key={s} status={s} label={`${TIMESHEET_STATUS_LABEL[s]} · ${week.counts[s]}`} />
        ))}
        <span className="text-slate-500">Week total <b className="tabular-nums text-slate-800">{fmtHours(weekTotal)}</b> · billable {fmtHours(week.billable)}</span>
      </div>

      {rejected.length > 0 && (
        <Note tone="warn">
          <b>Sent back for changes:</b>{" "}
          {[...new Set(rejected.map((e) => e.rejectReason))].join(" · ")} — correct the hours, save and submit the week again.
        </Note>
      )}
      {projects.length === 0 && rows.length === 0 && (
        <Note>You aren&apos;t on the team of any open project. A project manager must add you as a member before you can book hours.</Note>
      )}

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="w-full min-w-[980px] text-sm">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-2 py-2 text-left">Project / phase / task</th>
              {week.days.map((d, i) => (
                <th key={d} className={`w-16 px-1 py-2 text-center ${d === week.today ? "text-indigo-700" : ""}`}>
                  {WEEKDAY_LABELS[i]}<div className="font-normal normal-case text-slate-400">{fmtDate(d).replace(/\s\d{4}$/, "")}</div>
                </th>
              ))}
              <th className="w-16 px-2 py-2 text-right">Total</th>
              <th className="w-8 px-1 py-2" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => {
              const p = projectById.get(r.projectId);
              const tasks = p ? p.tasks.filter((t) => !r.phaseId || t.phaseId === Number(r.phaseId) || String(t.id) === r.taskId) : [];
              const rowTotal = round2(r.hours.reduce((s, h) => s + cellHours(h), 0));
              const orphan = r.projectId && !p; // project closed or member removed
              return (
                <tr key={r.key} className="border-b border-slate-100 align-top">
                  <td className="px-2 py-2">
                    <div className="grid grid-cols-1 gap-1.5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.3fr)]">
                      <Select aria-label={`Row ${ri + 1} project`} value={r.projectId} className="!py-1 text-xs"
                        onChange={(e) => update(r.key, { projectId: e.target.value, phaseId: "", taskId: "" })}>
                        <option value="">Choose project…</option>
                        {orphan && <option value={r.projectId}>Project #{r.projectId} (closed)</option>}
                        {projects.map((pp) => <option key={pp.id} value={pp.id}>{pp.code} · {pp.name}</option>)}
                      </Select>
                      <Select aria-label={`Row ${ri + 1} phase`} value={r.phaseId} disabled={!p} className="!py-1 text-xs"
                        onChange={(e) => update(r.key, { phaseId: e.target.value, taskId: "" })}>
                        <option value="">Any phase</option>
                        {p?.phases.map((ph) => <option key={ph.id} value={ph.id}>{ph.name}{ph.completed ? " (done)" : ""}</option>)}
                      </Select>
                      <Select aria-label={`Row ${ri + 1} task`} value={r.taskId} disabled={!p} className="!py-1 text-xs"
                        onChange={(e) => {
                          const t = p?.tasks.find((x) => String(x.id) === e.target.value);
                          update(r.key, { taskId: e.target.value, phaseId: t?.phaseId ? String(t.phaseId) : r.phaseId });
                        }}>
                        <option value="">No specific task</option>
                        {tasks.map((t) => <option key={t.id} value={t.id}>{t.mine ? "★ " : ""}{t.title}{t.done ? " (done)" : ""}</option>)}
                      </Select>
                    </div>
                    <div className="mt-1.5 flex items-center gap-3">
                      <label className="flex items-center gap-1 text-[11px] text-slate-600">
                        <input type="checkbox" checked={r.billable} onChange={(e) => update(r.key, { billable: e.target.checked })} /> Billable
                      </label>
                      <input aria-label={`Row ${ri + 1} notes`} value={r.notes} maxLength={500} placeholder="Notes (what was done)"
                        onChange={(e) => update(r.key, { notes: e.target.value })}
                        className="min-w-0 flex-1 rounded border-0 px-2 py-0.5 text-[11px] text-slate-700 ring-1 ring-inset ring-slate-200 placeholder:text-slate-400 focus:ring-indigo-400" />
                    </div>
                    {!r.projectId && r.hours.some((h) => cellHours(h) !== 0) && <p className="mt-1 text-[11px] text-rose-600">Choose the project for these hours</p>}
                  </td>
                  {r.hours.map((h, i) => {
                    const err = cellError(h);
                    return (
                      <td key={i} className="px-1 py-2 text-center">
                        <input aria-label={`Row ${ri + 1} ${WEEKDAY_LABELS[i]} hours`} inputMode="decimal" value={h} disabled={futureDay[i]}
                          title={futureDay[i] ? "Future days can't be booked yet" : err ?? undefined}
                          onChange={(e) => setCell(r.key, i, e.target.value)}
                          className={`w-14 rounded-md border-0 px-1 py-1.5 text-center text-sm tabular-nums ring-1 ring-inset focus:ring-2 focus:ring-indigo-500 disabled:bg-slate-50 disabled:text-slate-300 ${err ? "bg-rose-50 ring-rose-400" : "ring-slate-300"}`} />
                        {err && <div className="mt-0.5 text-[10px] leading-tight text-rose-600">{err}</div>}
                      </td>
                    );
                  })}
                  <td className="px-2 py-2 text-right font-medium tabular-nums text-slate-800">{rowTotal ? fmtHours(rowTotal) : "—"}</td>
                  <td className="px-1 py-2">
                    <button type="button" onClick={() => { setRows((rs) => rs.filter((x) => x.key !== r.key)); setDirty(true); }}
                      className="relative rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-rose-600" title="Remove row">
                      <X className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Remove row {ri + 1}</span>
                    </button>
                  </td>
                </tr>
              );
            })}
            {lockedRows.map((r, i) => (
              <tr key={`locked-${i}`} className="border-b border-slate-100 bg-slate-50/70 text-slate-600">
                <td className="px-2 py-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium text-slate-700">{r.label}</span>
                    <Badge status={r.status} label={TIMESHEET_STATUS_LABEL[r.status as TimesheetStatusKey]} />
                    {r.billable && <span className="text-[11px] text-slate-500">billable</span>}
                    {r.approvedBy && r.status === "APPROVED" && <span className="text-[11px] text-slate-500">by {r.approvedBy}</span>}
                  </div>
                </td>
                {r.hours.map((h, j) => <td key={j} className="px-1 py-2 text-center text-sm tabular-nums">{h ? round2(h) : ""}</td>)}
                <td className="px-2 py-2 text-right tabular-nums">{fmtHours(round2(r.hours.reduce((s, h) => s + h, 0)))}</td>
                <td />
              </tr>
            ))}
            {rows.length === 0 && lockedRows.length === 0 && (
              <tr><td colSpan={10} className="px-3 py-6 text-center text-sm text-slate-500">No hours this week yet — add a row to start.</td></tr>
            )}
          </tbody>
          <tfoot>
            <tr className="border-t border-slate-200 text-xs font-semibold text-slate-700">
              <td className="px-2 py-2">Day total <span className="font-normal text-slate-400">(max {DAY_HOURS_MAX} h)</span></td>
              {dayTotals.map((h, i) => (
                <td key={i} className={`px-1 py-2 text-center tabular-nums ${h > DAY_HOURS_MAX + 0.001 ? "text-rose-600" : h > 12 ? "text-amber-700" : ""}`}>{h ? round2(h) : "—"}</td>
              ))}
              <td className="px-2 py-2 text-right tabular-nums">{fmtHours(weekTotal)}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>

      {dayProblems && <Note tone="error">A day has more than {DAY_HOURS_MAX} hours in total — one person can book at most {DAY_HOURS_MAX} hours per day.</Note>}
      {error && <Note tone="error">{error}</Note>}
      {notice && !error && <Note>{notice}</Note>}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" disabled={!projects.length}
            onClick={() => { setRows((rs) => [...rs, blankRow(projects)]); setDirty(true); }}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add row
          </Button>
          {week.previousRows.length > 0 && (
            <Button variant="ghost" size="sm" onClick={copyLastWeek}><Copy className="h-3.5 w-3.5" aria-hidden="true" /> Copy rows from last week</Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {dirty && <span className="text-xs text-amber-700">Unsaved changes</span>}
          {(week.counts.SUBMITTED ?? 0) > 0 && (
            <Button variant="ghost" onClick={() => { setError(null); setConfirm("recall"); }} disabled={Boolean(busy)}>
              <Undo2 className="h-4 w-4" aria-hidden="true" /> Recall submitted
            </Button>
          )}
          <Button variant="secondary" onClick={() => void save()} disabled={Boolean(busy) || invalid} title="Ctrl + S">
            <Save className="h-4 w-4" aria-hidden="true" /> {busy === "save" ? "Saving…" : "Save draft"}
          </Button>
          <Button onClick={() => { setError(null); setConfirm("submit"); }} disabled={Boolean(busy) || invalid || !submittable}>
            <Send className="h-4 w-4" aria-hidden="true" /> Submit week
          </Button>
        </div>
      </div>

      {confirm === "submit" && (
        <ConfirmDialog open title={`Submit ${weekLabel(week.weekStart)}?`}
          message={<>
            {editableCount ? `${fmtHours(draftTotal)} on ${editableCount} row${editableCount === 1 ? "" : "s"}` : "The draft hours"} go to the project manager for approval.
            Submitted hours are locked until they are approved, rejected or recalled.
          </>}
          confirmLabel="Submit for approval" busy={busy === "submit" || busy === "save"} error={error}
          onConfirm={submit} onClose={() => !busy && setConfirm(null)} />
      )}
      {confirm === "recall" && (
        <ConfirmDialog open title="Recall the submitted hours?" message="Hours not yet approved or rejected come back to draft so you can change them; submit again when done."
          confirmLabel="Recall" busy={busy === "recall"} error={error} onConfirm={recall} onClose={() => !busy && setConfirm(null)} />
      )}
    </div>
  );
}

function blankRow(projects: GridProject[]): Row {
  return { key: newKey(), projectId: projects.length === 1 ? String(projects[0].id) : "", phaseId: "", taskId: "", billable: false, notes: "", hours: ["", "", "", "", "", "", ""] };
}
