import { Star } from "lucide-react";

/** Read-only 1–5 rating. Server-safe. */
export function Stars({ value, label }: { value: number | null; label?: string }) {
  if (!value) return <span className="text-xs text-slate-400">{label ?? "Not rated"}</span>;
  return (
    <span className="inline-flex items-center gap-0.5" role="img" aria-label={`${value} out of 5`} title={`${value} out of 5`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star key={n} className={`h-3.5 w-3.5 ${n <= value ? "fill-amber-400 text-amber-400" : "text-slate-300"}`} aria-hidden="true" />
      ))}
    </span>
  );
}
