import { AlertTriangle, Check, X } from "lucide-react";
import type { StepperModel } from "./steps";

/**
 * Horizontal lifecycle stepper for the sales documents (server-safe). Done steps are green with a
 * tick, the current one is indigo, later ones grey; a terminal marker (rejected, superseded,
 * expired, cancelled …) follows the step the document had reached.
 * Deliberately built from <div>s (not ringed <span> chips) so it never reads as the page's status
 * badge: the badge stays in the "Status" field of the detail grid.
 */
export function DocStepper({ model, label = "Document progress" }: { model: StepperModel; label?: string }) {
  const { steps, reached, terminal, note } = model;
  const terminalTone = terminal?.tone === "danger"
    ? "bg-rose-600 text-white"
    : terminal?.tone === "warning"
      ? "bg-amber-500 text-white"
      : "bg-slate-500 text-white";
  return (
    <ol className="flex flex-wrap items-center gap-y-2 text-xs" aria-label={label} data-testid="doc-stepper">
      {steps.map((s, i) => {
        const done = i < reached || (i === reached && i === steps.length - 1 && !terminal);
        const current = i === reached && !done && !terminal;
        const pastTerminal = Boolean(terminal) && i > reached;
        return (
          <li key={s.key} className="flex items-center" aria-current={current ? "step" : undefined}>
            <div className={[
              "flex h-6 items-center gap-1 rounded-full px-2.5 font-medium",
              done ? "bg-emerald-50 text-emerald-700 outline outline-1 outline-emerald-200"
                : current ? "bg-indigo-600 text-white"
                  : i === reached && terminal ? "bg-slate-100 text-slate-700 outline outline-1 outline-slate-300"
                    : pastTerminal ? "bg-white text-slate-300 outline outline-1 outline-slate-200"
                      : "bg-white text-slate-400 outline outline-1 outline-slate-200",
            ].join(" ")}>
              {done && <Check className="h-3 w-3" aria-hidden="true" />}
              {s.label}
            </div>
            {(i < steps.length - 1 || terminal) && <div className="mx-1.5 h-px w-4 bg-slate-200 sm:w-6" aria-hidden="true" />}
          </li>
        );
      })}
      {terminal && (
        <li className="flex items-center" aria-current="step">
          <div className={`flex h-6 items-center gap-1 rounded-full px-2.5 font-medium ${terminalTone}`}>
            {terminal.tone === "warning" ? <AlertTriangle className="h-3 w-3" aria-hidden="true" /> : <X className="h-3 w-3" aria-hidden="true" />}
            {terminal.label}
          </div>
          {terminal.note && <div className="ml-2 max-w-xs truncate text-slate-500" title={terminal.note}>{terminal.note}</div>}
        </li>
      )}
      {note && <li className="ml-2 text-slate-500">· {note}</li>}
    </ol>
  );
}
