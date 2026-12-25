import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/components/ui";

const TONES = {
  slate: "text-slate-900",
  indigo: "text-indigo-700",
  emerald: "text-emerald-700",
  amber: "text-amber-700",
  rose: "text-rose-700",
  violet: "text-violet-700",
} as const;

export type StatTone = keyof typeof TONES;

/** KPI tile used across the routing, work-center and capacity screens. */
export function Stat({ label, value, sub, tone = "slate", icon, href }: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: StatTone;
  icon?: ReactNode;
  href?: string;
}) {
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</span>
        {icon && <span className="text-slate-400" aria-hidden="true">{icon}</span>}
      </div>
      <div className={cn("mt-1 text-xl font-bold tabular-nums", TONES[tone])}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-slate-500">{sub}</div>}
    </>
  );
  const cls = "block rounded-xl bg-white p-3.5 shadow-sm ring-1 ring-slate-200";
  return href ? (
    <Link href={href} className={cn(cls, "hover:ring-indigo-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400")}>{body}</Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** Compact notice line (info / warning / error) for server and client components. */
export function Notice({ tone = "info", children, className }: { tone?: "info" | "warn" | "error" | "ok"; children: ReactNode; className?: string }) {
  const cls = {
    info: "bg-sky-50 text-sky-800 ring-sky-200",
    warn: "bg-amber-50 text-amber-800 ring-amber-200",
    error: "bg-rose-50 text-rose-800 ring-rose-200",
    ok: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  }[tone];
  return <div role={tone === "error" ? "alert" : undefined} className={cn("rounded-lg px-3 py-2 text-sm ring-1 ring-inset", cls, className)}>{children}</div>;
}

/** Hours with up to 2 decimals and an "h" suffix. */
export function fmtHours(h: number | null | undefined): string {
  const v = Number(h ?? 0);
  return `${v.toLocaleString("en-IN", { maximumFractionDigits: 2 })} h`;
}

/** Minutes with up to 2 decimals. */
export function fmtMinutes(m: number | null | undefined): string {
  const v = Number(m ?? 0);
  return `${v.toLocaleString("en-IN", { maximumFractionDigits: 2 })} min`;
}
