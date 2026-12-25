import { Check, X } from "lucide-react";

/**
 * Horizontal lifecycle stepper (server-safe). Steps before `current` are done, `current` is
 * highlighted. A terminal state outside the normal flow (cancelled / rejected) is shown as a
 * red end marker instead.
 */
export function StatusStepper({
  steps, current, terminal,
}: {
  steps: { key: string; label: string }[];
  current: string;
  terminal?: { label: string; note?: string } | null;
}) {
  const idx = steps.findIndex((s) => s.key === current);
  return (
    <ol className="flex flex-wrap items-center gap-y-2 text-xs" aria-label="Document status">
      {steps.map((s, i) => {
        const done = !terminal && idx >= 0 && i < idx;
        const active = !terminal && i === idx;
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
            {(i < steps.length - 1 || terminal) && <span className="mx-1.5 h-px w-5 bg-slate-200" aria-hidden />}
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
