"use client";

import Link from "next/link";
import { useState, type DragEvent } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock, GripVertical } from "lucide-react";
import { DEAL_STAGES, TASK_STATUSES, priorityLabel } from "@/lib/crm";
import { fmtDate, statusTone } from "@/lib/format";
import { cn } from "../ui";
import { crmRequest, errorText } from "./request";
import { usePrompt } from "./usePrompt";
import { dealStagePrompt } from "./rules";

function fmtInrCompact(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e7) return `₹${(n / 1e7).toFixed(1)}Cr`;
  if (a >= 1e5) return `₹${(n / 1e5).toFixed(1)}L`;
  if (a >= 1e3) return `₹${Math.round(n / 1e3)}K`;
  return `₹${Math.round(n).toLocaleString("en-IN")}`;
}

export type BoardDeal = {
  id: number; number: string; name: string; party: string | null; stage: string; value: number; probability: number;
  expectedCloseDate: string | null; owner: string | null; canEdit: boolean; overdue: boolean;
};

/**
 * Deal pipeline board: one column per stage with count, total and weighted value. Drag a
 * card to another column (or use its "Move to" menu) to change the stage; lost stages ask
 * for the reason / competitor first.
 */
export function DealBoard({ deals: initial }: { deals: BoardDeal[] }) {
  const router = useRouter();
  const [dialog, ask] = usePrompt();
  const [deals, setDeals] = useState(initial);
  const [dragId, setDragId] = useState<number | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial !== prevInitial) { setPrevInitial(initial); setDeals(initial); }

  async function move(deal: BoardDeal, stage: string) {
    if (deal.stage === stage) return;
    if (!deal.canEdit) { setError(`You can't move ${deal.number}: it belongs to ${deal.owner ?? "another user"}`); return; }
    const cfg = dealStagePrompt(stage, deal.name);
    const extra = cfg ? await ask(cfg) : {};
    if (!extra) return;
    const before = deals;
    setDeals((ds) => ds.map((d) => (d.id === deal.id ? { ...d, stage } : d)));
    setBusy(deal.id); setError("");
    try {
      await crmRequest(`/api/deals/${deal.id}/stage`, "POST", { stage, ...extra });
      router.refresh();
    } catch (e) {
      setDeals(before);
      setError(`${deal.number}: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  }

  function onDrop(e: DragEvent, stage: string) {
    e.preventDefault();
    setOver(null);
    const id = Number(e.dataTransfer.getData("text/plain") || dragId);
    const deal = deals.find((d) => d.id === id);
    setDragId(null);
    if (deal) void move(deal, stage);
  }

  return (
    <div>
      {dialog}
      {error && <p className="mb-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
      <div className="flex gap-3 overflow-x-auto pb-3">
        {DEAL_STAGES.map((s) => {
          const col = deals.filter((d) => d.stage === s.key);
          const total = col.reduce((sum, d) => sum + d.value, 0);
          const weighted = col.reduce((sum, d) => sum + (d.value * d.probability) / 100, 0);
          return (
            <section key={s.key} aria-label={s.label}
              onDragOver={(e) => { e.preventDefault(); setOver(s.key); }}
              onDragLeave={() => setOver((o) => (o === s.key ? null : o))}
              onDrop={(e) => onDrop(e, s.key)}
              className={cn("flex w-64 shrink-0 flex-col rounded-xl bg-slate-100/80 ring-1 ring-slate-200 transition", over === s.key && "bg-indigo-50 ring-2 ring-indigo-300")}>
              <header className="border-b border-slate-200 px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-1.5 truncate text-xs font-bold uppercase tracking-wide text-slate-600">
                    <span className={cn("h-2 w-2 shrink-0 rounded-full", s.color)} aria-hidden="true" /> {s.label}
                  </h3>
                  <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-bold tabular-nums text-slate-700 ring-1 ring-slate-200">{col.length}</span>
                </div>
                <p className="mt-0.5 text-[11px] tabular-nums text-slate-500">{fmtInrCompact(total)}{s.probability > 0 && s.probability < 100 ? ` · weighted ${fmtInrCompact(weighted)}` : ""}</p>
              </header>
              <ul className="flex min-h-24 flex-1 flex-col gap-2 p-2">
                {col.length === 0 && <li className="rounded-lg border border-dashed border-slate-300 px-2 py-4 text-center text-[11px] text-slate-400">Drop a deal here</li>}
                {col.map((d) => (
                  <li key={d.id} draggable={d.canEdit}
                    onDragStart={(e) => { setDragId(d.id); e.dataTransfer.setData("text/plain", String(d.id)); e.dataTransfer.effectAllowed = "move"; }}
                    onDragEnd={() => { setDragId(null); setOver(null); }}
                    className={cn("rounded-lg bg-white p-2.5 shadow-sm ring-1 ring-slate-200", d.canEdit && "cursor-grab active:cursor-grabbing", busy === d.id && "opacity-60", dragId === d.id && "opacity-40")}>
                    <div className="flex items-start gap-1">
                      {d.canEdit && <GripVertical className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-300" aria-hidden="true" />}
                      <div className="min-w-0 flex-1">
                        <Link href={`/crm/deals/${d.id}`} className="block truncate text-sm font-semibold text-slate-800 hover:text-indigo-700">{d.name}</Link>
                        <p className="truncate text-[11px] text-slate-500">{d.number}{d.party ? ` · ${d.party}` : ""}</p>
                      </div>
                    </div>
                    <div className="mt-2 flex items-center justify-between text-xs">
                      <span className="font-bold tabular-nums text-slate-800">{fmtInrCompact(d.value)}</span>
                      <span className="tabular-nums text-slate-500">{d.probability}%</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
                      <span className={cn("inline-flex items-center gap-1", d.overdue ? "font-semibold text-rose-600" : "text-slate-500")}>
                        <CalendarClock className="h-3 w-3" aria-hidden="true" /> {d.expectedCloseDate ? fmtDate(d.expectedCloseDate) : "No close date"}
                      </span>
                      <span className="max-w-[6rem] truncate text-slate-500">{d.owner ?? ""}</span>
                    </div>
                    {d.canEdit && (
                      <select aria-label={`Move ${d.number} to stage`} value={d.stage} disabled={busy === d.id}
                        onChange={(e) => void move(d, e.target.value)}
                        className="mt-2 w-full rounded border-0 bg-slate-50 py-1 pl-2 pr-6 text-[11px] text-slate-600 ring-1 ring-slate-200">
                        {DEAL_STAGES.map((o) => <option key={o.key} value={o.key}>{o.key === d.stage ? `Stage: ${o.label}` : `Move to ${o.label}`}</option>)}
                      </select>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

export type BoardTask = {
  id: number; subject: string; status: string; priority: string; dueDate: string | null; assignee: string | null;
  link: { href: string; label: string } | null; canEdit: boolean; overdue: boolean; dueToday: boolean;
};

/** CRM task board by status; drag a card (or use its menu) to change the status. */
export function TaskBoard({ tasks: initial }: { tasks: BoardTask[] }) {
  const router = useRouter();
  const [tasks, setTasks] = useState(initial);
  const [dragId, setDragId] = useState<number | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial !== prevInitial) { setPrevInitial(initial); setTasks(initial); }

  async function move(task: BoardTask, status: string) {
    if (task.status === status) return;
    if (!task.canEdit) { setError(`Only the assignee, the creator or a manager can update "${task.subject}"`); return; }
    const before = tasks;
    setTasks((ts) => ts.map((t) => (t.id === task.id ? { ...t, status } : t)));
    setBusy(task.id); setError("");
    try {
      await crmRequest(`/api/crm-tasks/${task.id}/status`, "POST", { status });
      router.refresh();
    } catch (e) {
      setTasks(before);
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      {error && <p className="mb-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
      <div className="flex gap-3 overflow-x-auto pb-3">
        {TASK_STATUSES.map((s) => {
          const col = tasks.filter((t) => t.status === s.key);
          return (
            <section key={s.key} aria-label={s.label}
              onDragOver={(e) => { e.preventDefault(); setOver(s.key); }}
              onDragLeave={() => setOver((o) => (o === s.key ? null : o))}
              onDrop={(e) => {
                e.preventDefault(); setOver(null);
                const id = Number(e.dataTransfer.getData("text/plain") || dragId);
                const t = tasks.find((x) => x.id === id);
                setDragId(null);
                if (t) void move(t, s.key);
              }}
              className={cn("flex w-72 shrink-0 flex-col rounded-xl bg-slate-100/80 ring-1 ring-slate-200", over === s.key && "bg-indigo-50 ring-2 ring-indigo-300")}>
              <header className="flex items-center justify-between border-b border-slate-200 px-3 py-2">
                <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-600">
                  <span className={cn("h-2 w-2 rounded-full", s.color)} aria-hidden="true" /> {s.label}
                </h3>
                <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-bold tabular-nums text-slate-700 ring-1 ring-slate-200">{col.length}</span>
              </header>
              <ul className="flex min-h-24 flex-1 flex-col gap-2 p-2">
                {col.length === 0 && <li className="rounded-lg border border-dashed border-slate-300 px-2 py-4 text-center text-[11px] text-slate-400">Drop a task here</li>}
                {col.map((t) => (
                  <li key={t.id} draggable={t.canEdit}
                    onDragStart={(e) => { setDragId(t.id); e.dataTransfer.setData("text/plain", String(t.id)); }}
                    onDragEnd={() => { setDragId(null); setOver(null); }}
                    className={cn("rounded-lg bg-white p-2.5 shadow-sm ring-1 ring-slate-200", t.canEdit && "cursor-grab", busy === t.id && "opacity-60", dragId === t.id && "opacity-40")}>
                    <Link href={`/crm/tasks/${t.id}`} className="block text-sm font-semibold text-slate-800 hover:text-indigo-700">{t.subject}</Link>
                    {t.link && <Link href={t.link.href} className="mt-0.5 block truncate text-[11px] text-indigo-600 hover:underline">{t.link.label}</Link>}
                    <div className="mt-2 flex items-center justify-between gap-2 text-[11px]">
                      <span className={cn(t.overdue ? "font-semibold text-rose-600" : t.dueToday ? "font-semibold text-amber-600" : "text-slate-500")}>
                        {t.dueDate ? (t.dueToday ? "Due today" : `Due ${fmtDate(t.dueDate)}`) : "No due date"}
                      </span>
                      <span className={cn("rounded-full px-1.5 py-0.5 font-semibold ring-1 ring-inset", statusTone[t.priority] ?? "bg-slate-100 text-slate-600 ring-slate-200")}>{priorityLabel(t.priority)}</span>
                    </div>
                    <p className="mt-1 truncate text-[11px] text-slate-500">{t.assignee ?? "Unassigned"}</p>
                    {t.canEdit && (
                      <select aria-label={`Move task ${t.subject}`} value={t.status} disabled={busy === t.id} onChange={(e) => void move(t, e.target.value)}
                        className="mt-2 w-full rounded border-0 bg-slate-50 py-1 pl-2 pr-6 text-[11px] text-slate-600 ring-1 ring-slate-200">
                        {TASK_STATUSES.map((o) => <option key={o.key} value={o.key}>{o.key === t.status ? `Status: ${o.label}` : `Move to ${o.label}`}</option>)}
                      </select>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}
