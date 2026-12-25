"use client";

import { useMemo, useState } from "react";
import { Activity, FileSignature, MessageSquare, ListChecks, History } from "lucide-react";
import { Badge } from "../ui";
import type { ActivityItem, ActivityType } from "@/server/api/ext/jobcards";

const FILTERS: { key: ActivityType | "all"; label: string }[] = [
  { key: "all", label: "Everything" },
  { key: "assignment", label: "Drawings" },
  { key: "task", label: "Operation tasks" },
  { key: "note", label: "Notes" },
  { key: "audit", label: "Changes" },
];

const ICONS: Record<ActivityType, typeof Activity> = {
  audit: History,
  note: MessageSquare,
  assignment: FileSignature,
  task: ListChecks,
};

const TONES: Record<ActivityType, string> = {
  audit: "bg-slate-100 text-slate-600",
  note: "bg-amber-100 text-amber-700",
  assignment: "bg-indigo-100 text-indigo-700",
  task: "bg-emerald-100 text-emerald-700",
};

function when(iso: string): { relative: string; absolute: string } {
  const date = new Date(iso);
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  const relative = minutes < 1 ? "just now"
    : minutes < 60 ? `${minutes} min ago`
    : minutes < 60 * 24 ? `${Math.round(minutes / 60)} h ago`
    : minutes < 60 * 24 * 30 ? `${Math.round(minutes / 1440)} d ago`
    : date.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
  return { relative, absolute: date.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) };
}

/** Newest-first activity of a jobcard: audit trail, notes, drawing assignment and operation task events. */
export function ActivityTimeline({ items, initialLimit = 25 }: { items: ActivityItem[]; initialLimit?: number }) {
  const [filter, setFilter] = useState<ActivityType | "all">("all");
  const [limit, setLimit] = useState(initialLimit);
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of items) map.set(item.type, (map.get(item.type) ?? 0) + 1);
    return map;
  }, [items]);
  const visible = items.filter((item) => filter === "all" || item.type === filter);

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">
        <Activity className="h-4 w-4 text-indigo-500" />
        <span className="text-sm font-semibold text-slate-800">Activity</span>
        <div className="ml-auto flex flex-wrap gap-1" role="tablist" aria-label="Filter activity">
          {FILTERS.map((option) => {
            const count = option.key === "all" ? items.length : counts.get(option.key) ?? 0;
            const active = filter === option.key;
            return (
              <button key={option.key} type="button" role="tab" aria-selected={active}
                onClick={() => { setFilter(option.key); setLimit(initialLimit); }}
                className={`rounded-full px-2.5 py-1 text-[11px] font-medium ${active ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>
                {option.label} <span className={active ? "text-indigo-100" : "text-slate-400"}>{count}</span>
              </button>
            );
          })}
        </div>
      </div>
      {visible.length === 0 ? (
        <p className="px-4 py-6 text-sm text-slate-400">Nothing recorded here yet.</p>
      ) : (
        <ol className="relative space-y-0 px-4 py-3">
          {visible.slice(0, limit).map((item, index) => {
            const Icon = ICONS[item.type];
            const time = when(item.at);
            return (
              <li key={item.id} className="relative flex gap-3 pb-3">
                {index < Math.min(limit, visible.length) - 1 && <span className="absolute left-[13px] top-7 h-[calc(100%-1.25rem)] w-px bg-slate-200" aria-hidden />}
                <span className={`z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${TONES[item.type]}`}><Icon className="h-3.5 w-3.5" /></span>
                <div className="min-w-0 flex-1 pt-0.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-sm font-medium text-slate-800">{item.title}</span>
                    {item.status && <Badge status={item.status} />}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    <span className="font-medium text-slate-600">{item.actor}</span> · <time dateTime={item.at} title={time.absolute} suppressHydrationWarning>{time.relative}</time>
                  </div>
                  {item.detail && <p className="mt-0.5 whitespace-pre-line text-xs text-slate-600">{item.detail}</p>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {visible.length > limit && (
        <div className="border-t border-slate-100 px-4 py-2 text-center">
          <button type="button" onClick={() => setLimit((n) => n + 50)} className="text-xs font-medium text-indigo-700 hover:underline">
            Show {Math.min(50, visible.length - limit)} older entries
          </button>
        </div>
      )}
    </div>
  );
}
