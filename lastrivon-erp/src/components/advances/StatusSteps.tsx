import type { AdvanceStatus } from "@prisma/client";
import { Check, CircleX } from "lucide-react";
import { advanceSteps } from "@/lib/advances";

/**
 * Lifecycle of an advance: Recorded → Partially adjusted → Fully adjusted (or Refunded); an advance
 * refunded without any adjustment shows Recorded → Refunded. Server-safe.
 */
export function StatusSteps({ status, adjusted = 0, cancelledLabel }: { status: AdvanceStatus; adjusted?: number; cancelledLabel?: string }) {
  if (status === "CANCELLED") {
    return (
      <div className="flex items-center gap-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-inset ring-rose-200" role="status">
        <CircleX className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{cancelledLabel ?? "Cancelled — the receipt journal was reversed"}</span>
      </div>
    );
  }
  const steps = advanceSteps(status, adjusted);
  const current = Math.max(0, steps.findIndex((s) => s.key === status));
  return (
    <ol className="flex flex-wrap items-center gap-x-2 gap-y-2" aria-label="Advance status">
      {steps.map((s, i) => {
        const done = i < current || (i === current && current === steps.length - 1);
        const active = i === current;
        return (
          <li key={s.key} className="flex items-center gap-2" aria-current={active ? "step" : undefined}>
            <span className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold ring-1 ring-inset ${
              done ? "bg-emerald-600 text-white ring-emerald-600" : active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-400 ring-slate-300"}`}>
              {done ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : i + 1}
            </span>
            <span className={`text-sm ${active ? "font-semibold text-slate-900" : done ? "text-slate-700" : "text-slate-400"}`}>{s.label}</span>
            {i < steps.length - 1 && <span className="mx-1 hidden h-px w-8 bg-slate-300 sm:block" aria-hidden="true" />}
          </li>
        );
      })}
    </ol>
  );
}
