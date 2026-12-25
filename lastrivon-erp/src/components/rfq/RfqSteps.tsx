import { Check, X } from "lucide-react";
import { RFQ_STEPS, rfqStepper } from "@/lib/rfq";

/** RFQ lifecycle stepper (server-safe): Draft → Sent → Quoted → Awarded → Closed, or a red Cancelled marker. */
export function RfqSteps({ status, cancelReason }: { status: string; cancelReason?: string | null }) {
  const { current, terminal } = rfqStepper(status, cancelReason);
  const idx = RFQ_STEPS.findIndex((s) => s.key === current);
  return (
    <ol className="flex flex-wrap items-center gap-y-2 text-xs" aria-label="RFQ status">
      {RFQ_STEPS.map((s, i) => {
        const done = !terminal && idx >= 0 && (i < idx || (current === "CLOSED" && i === idx));
        const active = !terminal && i === idx && current !== "CLOSED";
        return (
          <li key={s.key} className="flex items-center">
            <span className={[
              "flex h-6 items-center gap-1.5 rounded-full px-2.5 font-medium ring-1 ring-inset",
              active ? "bg-indigo-600 text-white ring-indigo-600"
                : done ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
                  : "bg-white text-slate-400 ring-slate-200",
            ].join(" ")} aria-current={active ? "step" : undefined}>
              {done && <Check className="h-3 w-3" />}
              {s.label}
            </span>
            {(i < RFQ_STEPS.length - 1 || terminal) && <span className="mx-1.5 h-px w-5 bg-slate-200" aria-hidden />}
          </li>
        );
      })}
      {terminal && (
        <li className="flex items-center">
          <span className="flex h-6 items-center gap-1.5 rounded-full bg-rose-600 px-2.5 font-medium text-white" aria-current="step">
            <X className="h-3 w-3" /> {terminal.label}
          </span>
          {terminal.note && <span className="ml-2 text-slate-500">{terminal.note}</span>}
        </li>
      )}
    </ol>
  );
}
