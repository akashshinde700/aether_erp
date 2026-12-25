import type { ReactNode } from "react";
import Link from "next/link";
import { CalendarDays, ChevronRight } from "lucide-react";
import { fmtDate } from "@/lib/format";
import { cn } from "./ui";
import { DashRefresh } from "./DashRefresh";

/* ───────── Module dashboard kit (server-safe) ─────────
 * Shared building blocks for the module dashboards (Home, CRM, Purchase,
 * Sales, Inventory, Manufacturing, Accounts): pastel KPI cards, an
 * "Needs attention" list, horizontal status bars, quick links and short
 * recent-record lists. Pure markup; only the Refresh button is a client island.
 * Period helpers live in lib/dashboards/period.ts (re-exported here).
 */
export { lastMonths, monthBounds } from "@/lib/dashboards/period";

export type DashTone = "blue" | "orange" | "green" | "pink" | "violet" | "teal" | "amber" | "slate" | "red";

const TONE: Record<DashTone, { card: string; icon: string; value: string; pill: string }> = {
  blue:   { card: "bg-indigo-50/80 ring-indigo-100",   icon: "bg-white text-indigo-600 ring-indigo-100",   value: "text-indigo-700",  pill: "bg-indigo-50 text-indigo-700 ring-indigo-200" },
  orange: { card: "bg-orange-50/80 ring-orange-100",   icon: "bg-white text-orange-600 ring-orange-100",   value: "text-orange-600",  pill: "bg-orange-50 text-orange-700 ring-orange-200" },
  green:  { card: "bg-emerald-50/80 ring-emerald-100", icon: "bg-white text-emerald-600 ring-emerald-100", value: "text-emerald-700", pill: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  pink:   { card: "bg-pink-50/80 ring-pink-100",       icon: "bg-white text-pink-600 ring-pink-100",       value: "text-pink-600",    pill: "bg-pink-50 text-pink-700 ring-pink-200" },
  violet: { card: "bg-violet-50/80 ring-violet-100",   icon: "bg-white text-violet-600 ring-violet-100",   value: "text-violet-700",  pill: "bg-violet-50 text-violet-700 ring-violet-200" },
  teal:   { card: "bg-teal-50/80 ring-teal-100",       icon: "bg-white text-teal-600 ring-teal-100",       value: "text-teal-700",    pill: "bg-teal-50 text-teal-700 ring-teal-200" },
  amber:  { card: "bg-amber-50/80 ring-amber-100",     icon: "bg-white text-amber-600 ring-amber-100",     value: "text-amber-700",   pill: "bg-amber-50 text-amber-700 ring-amber-200" },
  slate:  { card: "bg-slate-50 ring-slate-200",        icon: "bg-white text-slate-600 ring-slate-200",     value: "text-slate-800",   pill: "bg-slate-100 text-slate-700 ring-slate-200" },
  red:    { card: "bg-rose-50/80 ring-rose-100",       icon: "bg-white text-rose-600 ring-rose-100",       value: "text-rose-700",    pill: "bg-rose-50 text-rose-700 ring-rose-200" },
};

/** Bar colours cycled for status breakdowns (dot + bar share a colour). */
export const BAR_COLORS = [
  "bg-sky-500", "bg-cyan-600", "bg-emerald-600", "bg-amber-400", "bg-orange-500", "bg-violet-500",
  "bg-rose-500", "bg-slate-500", "bg-indigo-600", "bg-teal-500", "bg-pink-500", "bg-lime-600",
] as const;

/** Compact Indian currency: ₹950, ₹27K, ₹1.9L, ₹1.0Cr. */
export function fmtInrCompact(n: number | string | null | undefined): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return "₹0";
  const sign = v < 0 ? "-" : "";
  const a = Math.abs(v);
  if (a >= 1e7) return `${sign}₹${(a / 1e7).toFixed(1)}Cr`;
  if (a >= 1e5) return `${sign}₹${(a / 1e5).toFixed(1)}L`;
  if (a >= 1e3) return `${sign}₹${Math.round(a / 1e3)}K`;
  return `${sign}₹${Math.round(a).toLocaleString("en-IN")}`;
}

/** Whole-rupee amount with Indian grouping (₹65,255). */
export function fmtInr0(n: number | string | null | undefined): string {
  return `₹${Math.round(Number(n ?? 0)).toLocaleString("en-IN")}`;
}

export function pct(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

/** Keep the truthy entries of a permission-gated list: only<Item>([can(...) && {...}, ...]). */
export function only<T>(items: (T | false | null | undefined | 0 | "")[]): T[] {
  return items.filter(Boolean) as T[];
}

/** Right-hand value column for MiniList rows: amount (or count) above an optional status / caption. */
export function MiniRight({ value, sub, tone = "normal" }: { value: ReactNode; sub?: ReactNode; tone?: "normal" | "red" | "green" }) {
  return (
    <span className="flex shrink-0 flex-col items-end gap-1 text-right">
      <span className={cn("text-xs font-semibold tabular-nums", tone === "red" ? "text-rose-600" : tone === "green" ? "text-emerald-600" : "text-slate-800")}>{value}</span>
      {sub && <span className="text-[11px] text-slate-500">{sub}</span>}
    </span>
  );
}

export function DashHeader({ title, subtitle, date = new Date(), actions }: {
  title: string; subtitle?: string; date?: Date; actions?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-bold text-slate-900">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {actions}
        <span className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-xs font-medium text-slate-600 ring-1 ring-slate-200">
          <CalendarDays aria-hidden="true" className="h-3.5 w-3.5" /> {fmtDate(date)}
        </span>
        <DashRefresh />
      </div>
    </div>
  );
}

const KPI_COLS = {
  2: "sm:grid-cols-2",
  3: "sm:grid-cols-2 xl:grid-cols-3",
  4: "sm:grid-cols-2 xl:grid-cols-4",
  5: "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5",
  6: "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6",
} as const;

export function KpiGrid({ children, cols = 4, className }: { children: ReactNode; cols?: keyof typeof KPI_COLS; className?: string }) {
  return <div className={cn("grid grid-cols-1 gap-4", KPI_COLS[cols], className)}>{children}</div>;
}

export function KpiCard({ label, value, sub, icon, tone = "blue", href }: {
  label: string; value: string | number; sub?: string; icon: ReactNode; tone?: DashTone; href?: string;
}) {
  const t = TONE[tone];
  const body = (
    <>
      <div className="flex items-start justify-between">
        <span className={cn("grid h-9 w-9 place-items-center rounded-lg ring-1", t.icon)} aria-hidden="true">{icon}</span>
        {href && <span className="grid h-6 w-6 place-items-center rounded-full bg-white/80 text-slate-400 ring-1 ring-slate-200" aria-hidden="true"><ChevronRight className="h-3.5 w-3.5" /></span>}
      </div>
      <div className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
      <div className={cn("mt-1 text-2xl font-bold tabular-nums", t.value)}>{value}</div>
      {sub && <div className="mt-1 text-xs text-slate-500">{sub}</div>}
    </>
  );
  const cls = cn("block rounded-xl p-4 shadow-sm ring-1 transition", t.card, href && "hover:shadow-md hover:ring-slate-300");
  return href ? <Link href={href} className={cls}>{body}</Link> : <div className={cls}>{body}</div>;
}

export function Panel({ title, icon, tone = "blue", viewAllHref, children, className, bodyClassName }: {
  title: string; icon?: ReactNode; tone?: DashTone; viewAllHref?: string; children: ReactNode; className?: string; bodyClassName?: string;
}) {
  const t = TONE[tone];
  return (
    <section className={cn("flex flex-col rounded-xl bg-white shadow-sm ring-1 ring-slate-200", className)} aria-label={title}>
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
          {icon && <span className={cn("grid h-6 w-6 place-items-center rounded-full ring-1", t.icon)} aria-hidden="true">{icon}</span>}
          {title}
        </h2>
        {viewAllHref && (
          <Link href={viewAllHref} className="inline-flex items-center gap-0.5 text-xs font-semibold text-indigo-600 hover:text-indigo-800">
            View All <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
          </Link>
        )}
      </div>
      <div className={cn("flex-1", bodyClassName ?? "p-2")}>{children}</div>
    </section>
  );
}

export type AttentionItem = { title: string; sub: string; count: number; icon: ReactNode; tone?: DashTone; href?: string };

export function AttentionList({ items }: { items: AttentionItem[] }) {
  return (
    <ul className="divide-y divide-slate-100">
      {items.map((it) => {
        const t = TONE[it.count > 0 ? (it.tone ?? "orange") : "green"];
        const inner = (
          <>
            <span className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-lg ring-1", TONE[it.tone ?? "orange"].icon)} aria-hidden="true">{it.icon}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-slate-800">{it.title}</span>
              <span className="block truncate text-xs text-slate-500">{it.sub}</span>
            </span>
            <span className={cn("min-w-8 rounded-md px-2 py-0.5 text-center text-xs font-bold tabular-nums ring-1", t.pill)}>{it.count}</span>
            {it.href && <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-300" />}
          </>
        );
        return (
          <li key={it.title}>
            {it.href
              ? <Link href={it.href} className="flex items-center gap-3 rounded-lg px-2 py-2.5 hover:bg-slate-50">{inner}</Link>
              : <div className="flex items-center gap-3 px-2 py-2.5">{inner}</div>}
          </li>
        );
      })}
    </ul>
  );
}

export type BarRow = { label: string; value: number; right?: string; count?: number | string; color?: string; href?: string };

/** Horizontal bar breakdown: dot · label · bar · amount · count. */
export function BarList({ rows, empty = "No data yet." }: { rows: BarRow[]; empty?: string }) {
  if (!rows.length) return <p className="px-2 py-6 text-center text-xs text-slate-400">{empty}</p>;
  const max = Math.max(...rows.map((r) => r.value), 0);
  return (
    <ul className="space-y-1 px-2 py-1">
      {rows.map((r, i) => {
        const color = r.color ?? BAR_COLORS[i % BAR_COLORS.length];
        const width = max > 0 ? Math.max(r.value > 0 ? 2 : 0, Math.round((r.value / max) * 100)) : 0;
        const inner = (
          <>
            <span className={cn("h-2 w-2 shrink-0 rounded-full", color)} aria-hidden="true" />
            <span className="w-36 shrink-0 truncate text-xs text-slate-600 sm:w-44" title={r.label}>{r.label}</span>
            <span className="relative h-2 flex-1 overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
              <span className={cn("absolute inset-y-0 left-0 rounded-full", color)} style={{ width: `${width}%` }} />
            </span>
            {r.right !== undefined && <span className="w-20 shrink-0 text-right text-[11px] tabular-nums text-slate-500">{r.right}</span>}
            {r.count !== undefined && <span className="w-8 shrink-0 text-right text-xs font-semibold tabular-nums text-slate-800">{r.count}</span>}
          </>
        );
        return (
          <li key={`${r.label}-${i}`}>
            {r.href
              ? <Link href={r.href} className="flex items-center gap-2 rounded px-1 py-1 hover:bg-slate-50">{inner}</Link>
              : <div className="flex items-center gap-2 px-1 py-1">{inner}</div>}
          </li>
        );
      })}
    </ul>
  );
}

export type QuickLink = { href: string; label: string; icon: ReactNode };

export function QuickLinks({ links, title = "Quick links" }: { links: QuickLink[]; title?: string }) {
  if (!links.length) return null;
  return (
    <section className="mt-5" aria-label={title}>
      <h2 className="mb-2 text-sm font-semibold text-slate-800">{title}</h2>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        {links.map((l) => (
          <Link key={l.href + l.label} href={l.href}
            className="flex items-center gap-2 rounded-xl bg-white px-3 py-3 text-sm font-medium text-slate-700 shadow-sm ring-1 ring-slate-200 transition hover:bg-indigo-50 hover:text-indigo-700">
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-indigo-50 text-indigo-600" aria-hidden="true">{l.icon}</span>
            <span className="min-w-0 flex-1 truncate">{l.label}</span>
            <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-300" />
          </Link>
        ))}
      </div>
    </section>
  );
}

export type MiniItem = { key: string | number; href?: string; title: string; sub?: string; right?: ReactNode; icon?: ReactNode; subTone?: "red" | "normal" };

export function MiniList({ items, empty }: { items: MiniItem[]; empty: string }) {
  if (!items.length) return <p className="px-3 py-6 text-sm text-slate-400">{empty}</p>;
  return (
    <ul className="divide-y divide-slate-100">
      {items.map((it) => {
        const inner = (
          <>
            {it.icon && <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-indigo-50 text-indigo-600" aria-hidden="true">{it.icon}</span>}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-slate-800">{it.title}</span>
              {it.sub && <span className={cn("block truncate text-xs", it.subTone === "red" ? "text-rose-600" : "text-slate-500")}>{it.sub}</span>}
            </span>
            {it.right}
          </>
        );
        return (
          <li key={it.key}>
            {it.href
              ? <Link href={it.href} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-slate-50">{inner}</Link>
              : <div className="flex items-center gap-3 px-2 py-2">{inner}</div>}
          </li>
        );
      })}
    </ul>
  );
}

/** Group rows by a key and count / sum them in a fixed label order (zero rows kept). */
export function breakdown<T>(rows: T[], keyOf: (r: T) => string, order: { key: string; label: string; color?: string }[], valueOf?: (r: T) => number): (BarRow & { key: string })[] {
  const counts = new Map<string, { n: number; v: number }>();
  for (const r of rows) {
    const k = keyOf(r);
    const cur = counts.get(k) ?? { n: 0, v: 0 };
    cur.n += 1;
    cur.v += valueOf ? valueOf(r) : 0;
    counts.set(k, cur);
  }
  return order.map((o, i) => {
    const c = counts.get(o.key) ?? { n: 0, v: 0 };
    return {
      key: o.key,
      label: o.label,
      value: valueOf ? c.v : c.n,
      count: c.n,
      right: valueOf ? fmtInr0(c.v) : undefined,
      color: o.color ?? BAR_COLORS[i % BAR_COLORS.length],
    };
  });
}
