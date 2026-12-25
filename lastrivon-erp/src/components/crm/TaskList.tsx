import Link from "next/link";
import { cn } from "../ui";
import { DueChip, OwnerChip, PriorityBadge } from "./Badges";
import { TaskStatusControl } from "./StatusControls";

export type TaskRow = {
  id: number;
  subject: string;
  status: string;
  priority: string;
  dueDate: Date | string | null;
  assignee: string | null;
  canEdit: boolean;
  /** linked record label, e.g. "Deal DEAL-26-00003" */
  linkLabel?: string;
  linkHref?: string;
};

/** Compact task list for lead / deal / contact pages and dashboards (status ticks inline). */
export function TaskList({ tasks, today, empty = "No tasks." }: { tasks: TaskRow[]; today: Date; empty?: string }) {
  if (!tasks.length) return <p className="px-1 py-4 text-sm text-slate-400">{empty}</p>;
  return (
    <ul className="divide-y divide-slate-100">
      {tasks.map((t) => {
        const done = t.status === "COMPLETED" || t.status === "DEFERRED";
        return (
          <li key={t.id} className="flex items-start gap-3 py-2.5">
            <TaskStatusControl id={t.id} status={t.status} canEdit={t.canEdit} compact />
            <div className="min-w-0 flex-1">
              <Link href={`/crm/tasks/${t.id}`} className={cn("block truncate text-sm font-medium hover:text-indigo-700", done ? "text-slate-400 line-through" : "text-slate-800")}>
                {t.subject}
              </Link>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                <DueChip date={t.dueDate} today={today} done={done} />
                <PriorityBadge priority={t.priority} />
                <OwnerChip name={t.assignee} />
                {t.linkLabel && (t.linkHref
                  ? <Link href={t.linkHref} className="text-[11px] font-medium text-indigo-600 hover:underline">{t.linkLabel}</Link>
                  : <span className="text-[11px] text-slate-500">{t.linkLabel}</span>)}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
