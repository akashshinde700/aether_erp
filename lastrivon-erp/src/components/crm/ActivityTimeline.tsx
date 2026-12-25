import Link from "next/link";
import { Mail, MapPin, MessageCircle, Phone, StickyNote, Users } from "lucide-react";
import { activityTypeLabel } from "@/lib/crm";
import { fmtDateTime } from "@/lib/format";
import { cn } from "../ui";
import { DeleteButton } from "./DeleteButton";

export type TimelineItem = {
  id: number;
  type: string;
  subject: string;
  notes: string | null;
  outcome: string | null;
  at: Date | string;
  userName: string | null;
  canDelete?: boolean;
  /** where else this activity belongs (shown as small links) */
  links?: { href: string; label: string }[];
};

const ICON = {
  CALL: { Icon: Phone, cls: "bg-sky-50 text-sky-600 ring-sky-100" },
  MEETING: { Icon: Users, cls: "bg-violet-50 text-violet-600 ring-violet-100" },
  EMAIL: { Icon: Mail, cls: "bg-indigo-50 text-indigo-600 ring-indigo-100" },
  WHATSAPP: { Icon: MessageCircle, cls: "bg-emerald-50 text-emerald-600 ring-emerald-100" },
  VISIT: { Icon: MapPin, cls: "bg-amber-50 text-amber-600 ring-amber-100" },
  NOTE: { Icon: StickyNote, cls: "bg-slate-100 text-slate-500 ring-slate-200" },
} as const;

/** Chronological activity log (calls, meetings, emails, WhatsApp, visits, notes, status history). */
export function ActivityTimeline({ items, empty = "No activity yet — log the first call or meeting above." }: { items: TimelineItem[]; empty?: string }) {
  if (!items.length) return <p className="px-1 py-6 text-center text-sm text-slate-400">{empty}</p>;
  return (
    <ol className="relative space-y-4 border-l border-slate-200 pl-6">
      {items.map((a) => {
        const { Icon, cls } = ICON[a.type as keyof typeof ICON] ?? ICON.NOTE;
        const system = a.type === "NOTE" && /^(Status|Stage|Converted|Task completed|Quotation)\b/.test(a.subject);
        return (
          <li key={a.id} className="relative">
            <span className={cn("absolute -left-[2.15rem] top-0 grid h-7 w-7 place-items-center rounded-full ring-2", cls)} aria-hidden="true">
              <Icon className="h-3.5 w-3.5" />
            </span>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className={cn("text-sm", system ? "text-slate-600" : "font-semibold text-slate-800")}>
                  {!system && <span className="mr-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">{activityTypeLabel(a.type)}</span>}
                  {a.subject}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-400">{a.userName ?? "System"} · {fmtDateTime(a.at)}</p>
              </div>
              {a.canDelete && <DeleteButton endpoint={`/api/crm-activities/${a.id}`} confirm="Delete this activity from the history?" title="Delete activity" />}
            </div>
            {a.outcome && <p className="mt-1 inline-block rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-emerald-100">Outcome: {a.outcome}</p>}
            {a.notes && <p className="mt-1 whitespace-pre-line text-sm text-slate-600">{a.notes}</p>}
            {a.links && a.links.length > 0 && (
              <p className="mt-1 flex flex-wrap gap-1.5">
                {a.links.map((l) => (
                  <Link key={l.href} href={l.href} className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100">{l.label}</Link>
                ))}
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}
