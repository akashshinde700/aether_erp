import Link from "next/link";
import { Check } from "lucide-react";
import { cn } from "@/components/ui";

/** Small presentational pieces shared by the quality pages (safe in server and client components). */

export function Tile({ label, value, sub, tone = "slate", href }: {
  label: string; value: string | number; sub?: string; tone?: "slate" | "red" | "amber" | "green" | "indigo"; href?: string;
}) {
  const valueTone = { slate: "text-slate-900", red: "text-rose-700", amber: "text-amber-700", green: "text-emerald-700", indigo: "text-indigo-700" }[tone];
  const body = (
    <>
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={cn("mt-0.5 text-lg font-bold tabular-nums", valueTone)}>{value}</div>
      {sub && <div className="text-[11px] text-slate-400">{sub}</div>}
    </>
  );
  const cls = "block rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200";
  return href
    ? <Link href={href} className={cn(cls, "hover:ring-indigo-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400")}>{body}</Link>
    : <div className={cls}>{body}</div>;
}

/** Horizontal status stepper: completed steps get a tick, the current one is highlighted. */
export function Stepper({ steps, current, finished }: { steps: { key: string; label: string }[]; current: string; finished?: boolean }) {
  const at = Math.max(0, steps.findIndex((s) => s.key === current));
  return (
    <ol className="flex flex-wrap items-center gap-2" aria-label="Status">
      {steps.map((s, i) => {
        const done = i < at || (finished && i === at);
        const active = i === at && !finished;
        return (
          <li key={s.key} className="flex items-center gap-2" aria-current={i === at ? "step" : undefined}>
            <span className={cn(
              "flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold ring-1",
              done ? "bg-emerald-600 text-white ring-emerald-600" : active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-400 ring-slate-300",
            )}>
              {done ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : i + 1}
            </span>
            <span className={cn("text-xs font-medium", active ? "text-indigo-700" : done ? "text-slate-700" : "text-slate-400")}>{s.label}</span>
            {i < steps.length - 1 && <span className="mx-1 h-px w-6 bg-slate-300 sm:w-10" aria-hidden="true" />}
          </li>
        );
      })}
    </ol>
  );
}

/** PASS / FAIL / INCOMPLETE / PENDING chip for automatic and final results. */
export function ResultChip({ result, size = "sm" }: { result: string; size?: "sm" | "lg" }) {
  const tone: Record<string, string> = {
    PASS: "bg-emerald-50 text-emerald-700 ring-emerald-200",
    FAIL: "bg-rose-50 text-rose-700 ring-rose-200",
    INCOMPLETE: "bg-amber-50 text-amber-700 ring-amber-200",
    PENDING: "bg-amber-50 text-amber-700 ring-amber-200",
  };
  const label: Record<string, string> = { PASS: "Pass", FAIL: "Fail", INCOMPLETE: "Incomplete", PENDING: "Pending" };
  return (
    <span className={cn(
      "inline-flex items-center rounded-full font-semibold ring-1 ring-inset",
      size === "lg" ? "px-3 py-1 text-sm" : "px-2 py-0.5 text-[11px]",
      tone[result] ?? "bg-slate-100 text-slate-700 ring-slate-200",
    )}>
      {label[result] ?? result}
    </span>
  );
}
