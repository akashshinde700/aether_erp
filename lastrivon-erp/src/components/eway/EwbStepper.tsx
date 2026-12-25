import { Check, X } from "lucide-react";
import type { EwbDisplayStatus } from "@/lib/ewayBill";

/** Lifecycle of an e-way bill: draft → generated (Part-B) → valid until; cancelled / expired end it. */
export function EwbStepper({ display, partB, extensions }: { display: EwbDisplayStatus; partB: boolean; extensions: number }) {
  const steps = [
    { key: "DRAFT", label: "Draft" },
    { key: "GENERATED", label: "Generated" },
    { key: "PART_B", label: "Part-B entered" },
    { key: "VALID", label: extensions ? `In validity (extended ${extensions}x)` : "In validity" },
  ];
  const reached = display === "DRAFT" ? 0 : display === "PART_B_PENDING" ? 1 : display === "CANCELLED" ? (partB ? 2 : 1) : 3;
  const terminal = display === "CANCELLED" ? "Cancelled" : display === "EXPIRED" ? "Expired" : null;
  return (
    <ol className="flex flex-wrap items-center gap-y-2 text-xs" aria-label="E-way bill status">
      {steps.map((s, i) => {
        const done = i < reached || (i === reached && Boolean(terminal) && display === "EXPIRED");
        const active = !terminal && i === reached;
        return (
          <li key={s.key} className="flex items-center">
            <span
              className={[
                "flex h-6 items-center gap-1.5 rounded-full px-2.5 font-medium ring-1 ring-inset",
                active ? "bg-indigo-600 text-white ring-indigo-600"
                  : done ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
                    : "bg-white text-slate-400 ring-slate-200",
              ].join(" ")}
              aria-current={active ? "step" : undefined}
            >
              {done && <Check className="h-3 w-3" aria-hidden="true" />}
              {s.label}
            </span>
            {(i < steps.length - 1 || terminal) && <span className="mx-1.5 h-px w-5 bg-slate-200" aria-hidden="true" />}
          </li>
        );
      })}
      {terminal && (
        <li className="flex items-center">
          <span className="flex h-6 items-center gap-1.5 rounded-full bg-rose-600 px-2.5 font-medium text-white" aria-current="step">
            <X className="h-3 w-3" aria-hidden="true" /> {terminal}
          </span>
        </li>
      )}
    </ol>
  );
}
