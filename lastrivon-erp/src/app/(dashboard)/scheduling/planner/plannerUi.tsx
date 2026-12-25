import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/components/ui";

/* Small presentational helpers and the JSON fetch used by the planner screens (client-safe, no database). */

const STAT_TONES = {
  slate: "text-slate-900",
  indigo: "text-indigo-700",
  emerald: "text-emerald-700",
  amber: "text-amber-700",
  rose: "text-rose-700",
} as const;

export function Stat({ label, value, sub, tone = "slate", icon, href }: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: keyof typeof STAT_TONES;
  icon?: ReactNode;
  href?: string;
}) {
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</span>
        {icon && <span className="text-slate-400" aria-hidden="true">{icon}</span>}
      </div>
      <div className={cn("mt-1 text-xl font-bold tabular-nums", STAT_TONES[tone])}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-slate-500">{sub}</div>}
    </>
  );
  const cls = "block rounded-xl bg-white p-3.5 shadow-sm ring-1 ring-slate-200";
  return href
    ? <Link href={href} className={cn(cls, "hover:ring-indigo-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400")}>{body}</Link>
    : <div className={cls}>{body}</div>;
}

export function Notice({ tone = "info", children, className }: { tone?: "info" | "warn" | "error" | "ok"; children: ReactNode; className?: string }) {
  const cls = {
    info: "bg-sky-50 text-sky-800 ring-sky-200",
    warn: "bg-amber-50 text-amber-800 ring-amber-200",
    error: "bg-rose-50 text-rose-800 ring-rose-200",
    ok: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  }[tone];
  return (
    <div role={tone === "error" ? "alert" : "status"} className={cn("rounded-lg px-3 py-2 text-sm ring-1 ring-inset", cls, className)}>
      {children}
    </div>
  );
}

/** Hours with up to 2 decimals and an "h" suffix. */
export function fmtHours(h: number | null | undefined): string {
  return `${Number(h ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })} h`;
}

/** JSON request to the API: the parsed body, or an Error carrying the API's message. */
export async function sendJson<T = Record<string, unknown>>(url: string, method: "GET" | "POST" | "PUT", body?: Record<string, unknown>): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof data.error === "string" && data.error ? data.error : `Request failed (${res.status})`);
  return data as T;
}

export function warningsOf(data: unknown): string[] {
  const w = data && typeof data === "object" ? (data as { warnings?: unknown }).warnings : undefined;
  return Array.isArray(w) ? w.filter((x): x is string => typeof x === "string") : [];
}
