import { fmtDate } from "@/lib/format";
import { addDaysIso, daysBetween } from "@/lib/pm";

export type GanttPhase = {
  id: number; name: string; startDate: string | null; endDate: string | null; status: string; progress: number; late: boolean;
};
export type GanttTask = {
  id: number; title: string; phaseId: number | null; startDate: string | null; dueDate: string | null; status: string; overdue: boolean;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Phase timeline as simple CSS bars (with the dated tasks of each phase underneath): planned start to
 * planned end, filled to the phase progress, a line for today. Server-safe.
 */
export function GanttBars({
  phases, tasks = [], projectStart, projectEnd, today,
}: {
  phases: GanttPhase[]; tasks?: GanttTask[]; projectStart: string | null; projectEnd: string | null; today: string;
}) {
  const taskSpan = (t: GanttTask) => {
    const s = t.startDate ?? t.dueDate;
    const e = t.dueDate ?? t.startDate;
    return s && e ? { s: s <= e ? s : e, e: s <= e ? e : s } : null;
  };
  const dates: string[] = [];
  for (const p of phases) { if (p.startDate) dates.push(p.startDate); if (p.endDate) dates.push(p.endDate); }
  for (const t of tasks) { const sp = taskSpan(t); if (sp) dates.push(sp.s, sp.e); }
  if (projectStart) dates.push(projectStart);
  if (projectEnd) dates.push(projectEnd);
  const datedPhases = phases.filter((p) => p.startDate || p.endDate);
  if (dates.length < 2 || (!datedPhases.length && !tasks.some((t) => taskSpan(t)))) {
    return (
      <p className="rounded-lg bg-slate-50 px-3 py-4 text-center text-sm text-slate-500">
        Give the phases planned start and end dates to see them on the timeline.
      </p>
    );
  }
  const min = addDaysIso(dates.reduce((a, b) => (a < b ? a : b)), -1);
  const max = addDaysIso(dates.reduce((a, b) => (a > b ? a : b)), 1);
  const span = Math.max(1, daysBetween(min, max) + 1);
  const left = (iso: string) => (daysBetween(min, iso) / span) * 100;
  const width = (s: string, e: string) => Math.max(1.2, ((daysBetween(s, e) + 1) / span) * 100);

  // Month ticks.
  const ticks: { iso: string; label: string }[] = [];
  let cursor = `${min.slice(0, 7)}-01`;
  if (cursor < min) cursor = addMonth(cursor);
  for (let i = 0; cursor <= max && i < 36; i++) {
    const [y, m] = cursor.split("-").map(Number);
    ticks.push({ iso: cursor, label: m === 1 || i === 0 ? `${MONTHS[m - 1]} ${String(y).slice(2)}` : MONTHS[m - 1] });
    cursor = addMonth(cursor);
  }
  const todayIn = today >= min && today <= max;

  const phaseTone = (p: GanttPhase) =>
    p.status === "COMPLETED" ? { track: "bg-emerald-100", fill: "bg-emerald-500" }
      : p.status === "IN_PROGRESS" ? { track: "bg-indigo-100", fill: "bg-indigo-600" }
        : { track: "bg-slate-200", fill: "bg-slate-400" };
  const taskTone = (t: GanttTask) =>
    t.status === "DONE" ? "bg-emerald-400" : t.status === "CANCELLED" ? "bg-slate-200" : t.overdue ? "bg-rose-400"
      : t.status === "BLOCKED" ? "bg-amber-400" : t.status === "IN_PROGRESS" ? "bg-indigo-400" : "bg-slate-300";

  const rows: { key: string; kind: "phase" | "task"; label: string; sub: string; bar: React.ReactNode }[] = [];
  const phaseIds = new Set(phases.map((p) => p.id));
  const addTasks = (list: GanttTask[]) => {
    for (const t of list) {
      const sp = taskSpan(t);
      if (!sp) continue;
      rows.push({
        key: `t${t.id}`, kind: "task", label: t.title,
        sub: sp.s === sp.e ? fmtDate(sp.e) : `${fmtDate(sp.s)} – ${fmtDate(sp.e)}`,
        bar: (
          <div className={`absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full ${taskTone(t)}`}
            style={{ left: `${left(sp.s)}%`, width: `${width(sp.s, sp.e)}%` }} title={`${t.title}: ${sp.s} → ${sp.e}`} />
        ),
      });
    }
  };
  for (const p of phases) {
    const s = p.startDate ?? p.endDate;
    const e = p.endDate ?? p.startDate;
    const tone = phaseTone(p);
    rows.push({
      key: `p${p.id}`, kind: "phase", label: p.name,
      sub: s && e ? `${fmtDate(s)} – ${fmtDate(e)} · ${p.progress}%` : "No dates yet",
      bar: s && e ? (
        <div className={`absolute top-1/2 h-4 -translate-y-1/2 overflow-hidden rounded ${tone.track} ${p.late ? "ring-2 ring-rose-400" : ""}`}
          style={{ left: `${left(s)}%`, width: `${width(s, e)}%` }} title={`${p.name}: ${p.progress}% done${p.late ? " · late" : ""}`}>
          <div className={`h-full ${tone.fill}`} style={{ width: `${p.progress}%` }} />
        </div>
      ) : null,
    });
    addTasks(tasks.filter((t) => t.phaseId === p.id).slice(0, 15));
  }
  const loose = tasks.filter((t) => !t.phaseId || !phaseIds.has(t.phaseId));
  if (loose.some((t) => taskSpan(t))) {
    rows.push({ key: "loose", kind: "phase", label: "Tasks without a phase", sub: "", bar: null });
    addTasks(loose.slice(0, 15));
  }

  return (
    <div className="overflow-x-auto">
      <div className="min-w-[640px]">
        <div className="grid grid-cols-[220px_1fr] items-end gap-3 border-b border-slate-200 pb-1">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Phase / task</span>
          <div className="relative h-5">
            {ticks.map((t) => (
              <span key={t.iso} className="absolute top-0 -translate-x-0 whitespace-nowrap border-l border-slate-200 pl-1 text-[10px] text-slate-500"
                style={{ left: `${left(t.iso)}%` }}>{t.label}</span>
            ))}
          </div>
        </div>
        <ul>
          {rows.map((r) => (
            <li key={r.key} className={`grid grid-cols-[220px_1fr] items-center gap-3 ${r.kind === "phase" ? "border-t border-slate-100 py-1.5" : "py-0.5"}`}>
              <div className={`min-w-0 ${r.kind === "task" ? "pl-4" : ""}`}>
                <div className={`truncate ${r.kind === "phase" ? "text-sm font-medium text-slate-800" : "text-xs text-slate-600"}`} title={r.label}>{r.label}</div>
                {r.sub && r.kind === "phase" && <div className="truncate text-[11px] text-slate-500">{r.sub}</div>}
              </div>
              <div className={`relative ${r.kind === "phase" ? "h-7" : "h-4"}`}>
                {ticks.map((t) => <span key={t.iso} className="absolute inset-y-0 border-l border-dashed border-slate-100" style={{ left: `${left(t.iso)}%` }} aria-hidden="true" />)}
                {todayIn && <span className="absolute inset-y-0 border-l-2 border-rose-400/70" style={{ left: `${left(today)}%` }} aria-hidden="true" />}
                {r.bar}
              </div>
            </li>
          ))}
        </ul>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1"><span className="h-2.5 w-4 rounded bg-indigo-600" /> In progress (filled to progress)</span>
          <span className="inline-flex items-center gap-1"><span className="h-2.5 w-4 rounded bg-emerald-500" /> Completed</span>
          <span className="inline-flex items-center gap-1"><span className="h-2.5 w-4 rounded bg-slate-400" /> Not started</span>
          <span className="inline-flex items-center gap-1"><span className="h-2.5 w-4 rounded ring-2 ring-rose-400" /> Past its end date</span>
          {todayIn && <span className="inline-flex items-center gap-1"><span className="h-3 border-l-2 border-rose-400" /> Today</span>}
        </div>
      </div>
    </div>
  );
}

function addMonth(iso: string): string {
  const [y, m] = iso.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}
