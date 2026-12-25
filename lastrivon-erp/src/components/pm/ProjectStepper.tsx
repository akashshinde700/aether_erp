import { Check, CircleMinus, CirclePause, CircleX, Lock, ThumbsDown } from "lucide-react";
import { PROJECT_STAGE_STEPS } from "@/lib/pm";
import type { ProjectStage } from "@/lib/projectStageMeta";

/** Index of the stepper step a stage sits on (rejected sits on "Pending approval", on hold on "Running"). */
const STEP_OF: Record<ProjectStage, number> = {
  DRAFT: 0, PENDING_APPROVAL: 1, REJECTED: 1, APPROVED: 2, RUNNING: 3, ON_HOLD: 3, COMPLETED: 4, CLOSED: 5, CANCELLED: -1,
};

/**
 * Lifecycle of a project by its derived stage: Draft → Pending approval → Approved → Running →
 * Completed → Closed. A project that was started without an approval shows the two approval steps
 * as skipped; a rejected project shows on the approval step; on hold shows on the Running step (or
 * on the planning step it was held in, `heldFrom`); a cancelled project shows a banner instead.
 * Server-safe.
 */
export function ProjectStepper({ stage, approved, heldFrom = null }: {
  stage: ProjectStage;
  /** The project was approved (approvedAt set): otherwise passed approval steps show as skipped. */
  approved: boolean;
  /** For a project put on hold before it started: the planning stage it was held in. */
  heldFrom?: ProjectStage | null;
}) {
  if (stage === "CANCELLED") {
    return (
      <div className="flex items-center gap-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-inset ring-rose-200" role="status">
        <CircleX className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>Cancelled — open tasks and work orders were cancelled and no more hours can be booked</span>
      </div>
    );
  }
  const current = stage === "ON_HOLD" && heldFrom ? STEP_OF[heldFrom] : STEP_OF[stage];
  return (
    <ol className="flex flex-wrap items-center gap-x-2 gap-y-2" aria-label="Project stage">
      {PROJECT_STAGE_STEPS.map((s, i) => {
        const last = i === PROJECT_STAGE_STEPS.length - 1;
        // Approval steps passed without a decision were skipped (approval was not required).
        const skipped = !approved && (i === 1 || i === 2) && i < current;
        const done = !skipped && (i < current || (i === current && last));
        const active = i === current;
        const onHold = active && stage === "ON_HOLD";
        const rejected = active && stage === "REJECTED";
        const label = onHold ? `${s.label} — on hold`
          : rejected ? "Rejected — changes needed"
            : skipped ? `${s.label} (skipped)` : s.label;
        return (
          <li key={s.stage} className="flex items-center gap-2" aria-current={active ? "step" : undefined}>
            <span className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold ring-1 ring-inset ${
              done ? "bg-emerald-600 text-white ring-emerald-600"
                : rejected ? "bg-rose-600 text-white ring-rose-600"
                  : onHold ? "bg-amber-500 text-white ring-amber-500"
                    : active ? "bg-indigo-600 text-white ring-indigo-600"
                      : skipped ? "bg-slate-50 text-slate-400 ring-slate-200" : "bg-white text-slate-400 ring-slate-300"}`}>
              {done ? (last ? <Lock className="h-3.5 w-3.5" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />)
                : rejected ? <ThumbsDown className="h-3.5 w-3.5" aria-hidden="true" />
                  : onHold ? <CirclePause className="h-3.5 w-3.5" aria-hidden="true" />
                    : skipped ? <CircleMinus className="h-3.5 w-3.5" aria-hidden="true" /> : i + 1}
            </span>
            <span className={`text-sm ${active ? "font-semibold text-slate-900" : done ? "text-slate-700" : "text-slate-400"}`}>{label}</span>
            {!last && <span className="mx-1 hidden h-px w-6 bg-slate-300 sm:block" aria-hidden="true" />}
          </li>
        );
      })}
    </ol>
  );
}
