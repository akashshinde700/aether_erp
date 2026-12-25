import { AlarmClock, CircleCheck, Clock, Hourglass, TriangleAlert } from "lucide-react";
import type { SlaStateKey } from "./meta";

const TONE: Record<SlaStateKey, string> = {
  BREACHED: "bg-rose-50 text-rose-700 ring-rose-200",
  AT_RISK: "bg-amber-50 text-amber-800 ring-amber-200",
  ON_TRACK: "bg-sky-50 text-sky-700 ring-sky-200",
  MET: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  MISSED: "bg-orange-50 text-orange-700 ring-orange-200",
  NONE: "bg-slate-100 text-slate-500 ring-slate-200",
};

/** SLA position of a call as a small pill ("Overdue by 3 h", "Due in 40 m", "Within SLA"). Server-safe. */
export function SlaChip({ state, label }: { state: SlaStateKey; label: string }) {
  const Icon = state === "BREACHED" ? TriangleAlert : state === "AT_RISK" ? AlarmClock : state === "MET" ? CircleCheck : state === "MISSED" ? Hourglass : Clock;
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${TONE[state]}`} title={label}>
      <Icon className="h-3 w-3" aria-hidden="true" />
      {label}
    </span>
  );
}
