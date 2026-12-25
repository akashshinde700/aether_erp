import { Badge, cn } from "../ui";
import { dealStageLabel, leadStatusLabel, priorityLabel, taskStatusLabel } from "@/lib/crm";
import { fmtDate } from "@/lib/format";

/** Server-safe CRM badges with friendly labels. */

export function LeadStatusBadge({ status }: { status: string }) {
  return <Badge status={status} label={leadStatusLabel(status)} />;
}
export function DealStageBadge({ stage }: { stage: string }) {
  return <Badge status={stage} label={dealStageLabel(stage)} />;
}
export function TaskStatusBadge({ status }: { status: string }) {
  return <Badge status={status} label={taskStatusLabel(status)} />;
}
export function PriorityBadge({ priority }: { priority: string }) {
  return <Badge status={priority} label={priorityLabel(priority)} />;
}

const RATING_TONE: Record<string, string> = {
  HOT: "bg-rose-50 text-rose-700 ring-rose-200",
  WARM: "bg-amber-50 text-amber-700 ring-amber-200",
  COLD: "bg-sky-50 text-sky-700 ring-sky-200",
};
export function RatingBadge({ rating }: { rating: string | null | undefined }) {
  if (!rating) return <span className="text-slate-300">-</span>;
  return (
    <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset", RATING_TONE[rating] ?? "bg-slate-100 text-slate-600 ring-slate-200")}>
      {rating === "HOT" ? "🔥 " : ""}{rating.charAt(0) + rating.slice(1).toLowerCase()}
    </span>
  );
}

/** Due-date chip: red when overdue, amber today, plain otherwise. `today` = UTC midnight of the IST day. */
export function DueChip({ date, today, done }: { date: Date | string | null | undefined; today: Date; done?: boolean }) {
  if (!date) return <span className="text-slate-300">-</span>;
  const d = typeof date === "string" ? new Date(date) : date;
  const tomorrow = new Date(today.getTime() + 86_400_000);
  const overdue = !done && d < today;
  const isToday = !done && d >= today && d < tomorrow;
  return (
    <span className={cn("whitespace-nowrap text-xs tabular-nums",
      overdue ? "font-semibold text-rose-600" : isToday ? "font-semibold text-amber-600" : "text-slate-600")}>
      {isToday ? "Today" : fmtDate(d)}{overdue ? " · overdue" : ""}
    </span>
  );
}

export function initials(name: string | null | undefined): string {
  if (!name) return "?";
  const parts = name.replace(/\(.*?\)/g, "").trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "?";
}

export function OwnerChip({ name }: { name: string | null | undefined }) {
  if (!name) return <span className="text-xs text-slate-400">Unassigned</span>;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-slate-700" title={name}>
      <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-indigo-100 text-[10px] font-bold text-indigo-700">{initials(name)}</span>
      <span className="max-w-[9rem] truncate">{name.replace(/\s*\(.*?\)\s*/g, "")}</span>
    </span>
  );
}
