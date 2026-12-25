import { Check, X } from "lucide-react";
import { MRP_STEPS } from "./meta";

/** Draft → Calculated → Firmed, or a cancelled banner step. */
export function MrpRunStepper({ status }: { status: string }) {
  const cancelled = status === "CANCELLED";
  const reached = cancelled ? -1 : MRP_STEPS.findIndex((s) => s.status === status);
  return (
    <ol className="flex flex-wrap items-center gap-2 text-xs" aria-label="Run status">
      {MRP_STEPS.map((step, i) => {
        const done = !cancelled && i <= reached;
        const current = !cancelled && i === reached;
        return (
          <li key={step.status} className="flex items-center gap-2" aria-current={current ? "step" : undefined}>
            <span
              className={`flex h-6 w-6 items-center justify-center rounded-full ring-1 ${
                done ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-400 ring-slate-300"
              }`}
            >
              {done ? <Check className="h-3.5 w-3.5" aria-hidden /> : i + 1}
            </span>
            <span className={current ? "font-semibold text-slate-900" : done ? "text-slate-700" : "text-slate-400"}>{step.label}</span>
            {i < MRP_STEPS.length - 1 && <span className="h-px w-6 bg-slate-300" aria-hidden />}
          </li>
        );
      })}
      {cancelled && (
        <li className="flex items-center gap-2" aria-current="step">
          <span className="h-px w-6 bg-slate-300" aria-hidden />
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-rose-600 text-white">
            <X className="h-3.5 w-3.5" aria-hidden />
          </span>
          <span className="font-semibold text-rose-700">Cancelled</span>
        </li>
      )}
    </ol>
  );
}
