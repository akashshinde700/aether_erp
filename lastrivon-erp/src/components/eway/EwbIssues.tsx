import { CircleAlert, CircleCheck, TriangleAlert } from "lucide-react";
import type { EwbIssue } from "@/lib/ewayBill";

/** Errors (block generation / JSON) and warnings of an e-way bill (server-safe). */
export function EwbIssues({ errors, warnings, okText = "All portal checks pass." }: { errors: EwbIssue[]; warnings: EwbIssue[]; okText?: string }) {
  if (!errors.length && !warnings.length) {
    return (
      <p className="flex items-center gap-2 text-sm text-emerald-700">
        <CircleCheck className="h-4 w-4 shrink-0" aria-hidden="true" /> {okText}
      </p>
    );
  }
  return (
    <div className="space-y-3">
      {errors.length > 0 && (
        <div>
          <p className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-rose-700">
            <CircleAlert className="h-3.5 w-3.5" aria-hidden="true" /> {errors.length} to fix
          </p>
          <ul className="list-disc space-y-0.5 pl-5 text-sm text-rose-700">
            {errors.map((e, i) => <li key={`${e.field}-${i}`}>{e.message}</li>)}
          </ul>
        </div>
      )}
      {warnings.length > 0 && (
        <div>
          <p className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-700">
            <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" /> {warnings.length} to check
          </p>
          <ul className="list-disc space-y-0.5 pl-5 text-sm text-amber-800">
            {warnings.map((w, i) => <li key={`${w.field}-${i}`}>{w.message}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}
