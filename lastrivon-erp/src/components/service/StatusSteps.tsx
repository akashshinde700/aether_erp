import { Ban, Check, Pause, RotateCcw } from "lucide-react";
import { CALL_STEPS, callStatusLabel, stepIndexOf } from "./meta";

/**
 * Status stepper of a service call: Logged → Assigned → In progress → Resolved → Closed, with the
 * side states (on hold, reopened, cancelled) called out on the step they belong to. Server-safe.
 */
export function StatusSteps({ status, reason }: { status: string; reason?: string | null }) {
  const at = stepIndexOf(status);
  const cancelled = status === "CANCELLED";
  return (
    <div>
      <ol className="flex flex-wrap items-center gap-y-2" aria-label={`Status: ${callStatusLabel(status)}`}>
        {CALL_STEPS.map((s, i) => {
          const done = !cancelled && (i < at || (i === at && status === "CLOSED"));
          const current = !cancelled && i === at && status !== "CLOSED";
          const side = current && (status === "ON_HOLD" || status === "REOPENED");
          return (
            <li key={s.key} className="flex items-center">
              <span
                className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${
                  done ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
                    : side ? "bg-amber-50 text-amber-800 ring-amber-200"
                      : current ? "bg-indigo-600 text-white ring-indigo-600"
                        : "bg-white text-slate-400 ring-slate-200"
                }`}
                aria-current={current ? "step" : undefined}
              >
                {done ? <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  : side && status === "ON_HOLD" ? <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                    : side ? <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      : <span className="grid h-3.5 w-3.5 place-items-center text-[10px]">{i + 1}</span>}
                {side ? callStatusLabel(status) : s.label}
              </span>
              {i < CALL_STEPS.length - 1 && <span className={`mx-1.5 h-px w-5 ${done ? "bg-emerald-300" : "bg-slate-200"}`} aria-hidden="true" />}
            </li>
          );
        })}
        {cancelled && (
          <li className="ml-2 flex items-center gap-1.5 rounded-full bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700 ring-1 ring-inset ring-rose-200">
            <Ban className="h-3.5 w-3.5" aria-hidden="true" /> Cancelled
          </li>
        )}
      </ol>
      {reason && (status === "ON_HOLD" || cancelled) && (
        <p className="mt-2 text-xs text-slate-600"><span className="font-medium">{cancelled ? "Cancelled" : "On hold"}:</span> {reason}</p>
      )}
    </div>
  );
}
