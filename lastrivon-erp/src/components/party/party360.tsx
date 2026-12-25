/**
 * Presentational pieces of the Party 360 page (server components: no client state).
 */
import Link from "next/link";
import type { ReactNode } from "react";
import { Badge, cn } from "@/components/ui";
import { canOpen } from "@/lib/actionCenter";
import { fmtDate, fmtMoney } from "@/lib/format";
import { drCrOf, type AgingBuckets, type LedgerSide, type StatementLine } from "@/lib/partyLedger";

/** A row link is shown when there is one and, given a viewer role, only if that role may open the page. */
function linkable(href: string | undefined, role: string | undefined): href is string {
  return Boolean(href) && (role === undefined || canOpen(role, href));
}

export function KpiCard({ label, value, sub, tone = "slate", href, bar }: {
  label: string; value: ReactNode; sub?: ReactNode; tone?: "slate" | "rose" | "amber" | "emerald" | "violet" | "indigo";
  href?: string; bar?: { pct: number; tone: "emerald" | "amber" | "rose" };
}) {
  const valueTone = {
    slate: "text-slate-900", rose: "text-rose-600", amber: "text-amber-600", emerald: "text-emerald-700", violet: "text-violet-700", indigo: "text-indigo-700",
  }[tone];
  const body = (
    <>
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{label}</div>
      <div className={cn("mt-1 text-lg font-bold tabular-nums", valueTone)}>{value}</div>
      {bar && (
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
          <div className={cn("h-full rounded-full", { emerald: "bg-emerald-500", amber: "bg-amber-500", rose: "bg-rose-500" }[bar.tone])}
            style={{ width: `${Math.max(2, Math.min(100, Math.round(bar.pct * 100)))}%` }} />
        </div>
      )}
      {sub && <div className="mt-1 text-[11px] text-slate-500">{sub}</div>}
    </>
  );
  const cls = "block rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200";
  return href ? <Link href={href} className={cn(cls, "transition hover:ring-indigo-300")}>{body}</Link> : <div className={cls}>{body}</div>;
}

export function InfoCard({ title, icon, actions, children, className }: { title: string; icon?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-xl bg-white shadow-sm ring-1 ring-slate-200", className)}>
      <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-2.5">
        {icon && <span className="text-indigo-500">{icon}</span>}
        <h3 className="text-sm font-semibold text-slate-800">{title}</h3>
        {actions && <div className="ml-auto flex items-center gap-2 text-xs">{actions}</div>}
      </div>
      <div className="px-4 py-3">{children}</div>
    </div>
  );
}

/** Label / value rows; empty values are skipped unless `keepEmpty`. */
export function InfoRows({ rows, keepEmpty }: { rows: [string, ReactNode][]; keepEmpty?: boolean }) {
  const shown = rows.filter(([, v]) => keepEmpty || (v !== null && v !== undefined && v !== "" && v !== false));
  if (!shown.length) return <p className="text-sm text-slate-400">Nothing recorded yet.</p>;
  return (
    <dl className="divide-y divide-slate-50 text-sm">
      {shown.map(([k, v]) => (
        <div key={k} className="flex gap-3 py-1.5">
          <dt className="w-40 shrink-0 text-xs text-slate-500">{k}</dt>
          <dd className="min-w-0 flex-1 break-words font-medium text-slate-800">{v === "" || v == null ? <span className="font-normal text-slate-300">—</span> : v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function TabNav({ tabs, active, base, label = "Party sections" }: { tabs: { key: string; label: string; count?: number }[]; active: string; base: string; label?: string }) {
  return (
    <nav className="mb-4 flex gap-1 overflow-x-auto border-b border-slate-200" aria-label={label}>
      {tabs.map((t) => (
        <Link key={t.key} href={t.key === "overview" ? base : `${base}?tab=${t.key}`} scroll={false}
          aria-current={active === t.key ? "page" : undefined}
          className={cn("-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium",
            active === t.key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-800")}>
          {t.label}
          {t.count !== undefined && t.count > 0 && (
            <span className={cn("rounded-full px-1.5 text-[10px] font-semibold", active === t.key ? "bg-indigo-100 text-indigo-700" : "bg-slate-100 text-slate-500")}>{t.count}</span>
          )}
        </Link>
      ))}
    </nav>
  );
}

export type MiniRow = { key: string | number; href?: string; cells: ReactNode[] };

/** Compact table for the transactions / CRM tabs. With `role`, a row links only to a page that role may open. */
export function MiniTable({ title, columns, rows, emptyText, actions, right = [], role }: {
  title: string; columns: string[]; rows: MiniRow[]; emptyText: string; actions?: ReactNode; right?: number[]; role?: string;
}) {
  return (
    <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-2.5">
        <h3 className="text-sm font-semibold text-slate-800">{title}</h3>
        <span className="rounded-full bg-slate-100 px-1.5 text-[10px] font-semibold text-slate-500">{rows.length}</span>
        {actions && <div className="ml-auto flex items-center gap-3 text-xs">{actions}</div>}
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-5 text-center text-sm text-slate-400">{emptyText}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
                {columns.map((c, i) => <th key={c} className={cn("px-3 py-1.5 font-semibold", right.includes(i) ? "text-right" : "text-left")}>{c}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {rows.map((r) => (
                <tr key={r.key} className="hover:bg-indigo-50/30">
                  {r.cells.map((c, i) => (
                    <td key={i} className={cn("px-3 py-1.5 text-slate-700", right.includes(i) && "text-right tabular-nums")}>
                      {i === 0 && linkable(r.href, role) ? <Link href={r.href} className="font-medium text-indigo-700 hover:underline">{c}</Link> : c}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function DrCr({ side, value, className }: { side: LedgerSide; value: number; className?: string }) {
  if (Math.abs(value) < 0.005) return <span className={cn("tabular-nums text-slate-500", className)}>{fmtMoney(0)}</span>;
  return (
    <span className={cn("tabular-nums", className)}>
      {fmtMoney(Math.abs(value))} <span className="text-[10px] font-semibold text-slate-400">{drCrOf(side, value)}</span>
    </span>
  );
}

const KIND_LABEL: Record<string, string> = {
  opening: "Opening", brought_forward: "B/F", invoice: "Invoice", receipt: "Receipt", refund: "Refund", sales_return: "Return",
  credit_note: "Credit note", debit_note: "Debit note", bill: "Bill", payment: "Payment", purchase_return: "Return",
};

/**
 * Party statement lines. With `role`, a line links only to a page that role may open: the ledger's
 * credit / debit note lines point to /credit-notes and its return lines to the returns pages, which
 * not every reader of invoices or vendor bills may open.
 */
export function StatementTable({ side, lines, emptyText = "No posted transactions yet.", role }: { side: LedgerSide; lines: StatementLine[]; emptyText?: string; role?: string }) {
  return (
    <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <table className="min-w-full text-sm">
        <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
          <tr>
            <th className="px-4 py-2">Date</th>
            <th className="px-4 py-2">Particulars</th>
            <th className="px-4 py-2">Type</th>
            <th className="px-4 py-2 text-right">Debit</th>
            <th className="px-4 py-2 text-right">Credit</th>
            <th className="px-4 py-2 text-right">Balance</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-50">
          {lines.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-400">{emptyText}</td></tr>}
          {lines.map((r, i) => (
            <tr key={i} className={cn("hover:bg-slate-50/60", (r.kind === "opening" || r.kind === "brought_forward") && "bg-slate-50/70")}>
              <td className="whitespace-nowrap px-4 py-2 text-slate-500">{r.kind === "opening" ? "—" : fmtDate(r.date)}</td>
              <td className="px-4 py-2">
                {linkable(r.href, role) ? <Link href={r.href} className="font-medium text-indigo-700 hover:underline">{r.ref}</Link> : <span className="font-medium text-slate-700">{r.ref}</span>}
              </td>
              <td className="px-4 py-2"><Badge status="PLAIN" label={KIND_LABEL[r.kind] ?? r.kind} /></td>
              <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums">{r.debit ? fmtMoney(r.debit) : ""}</td>
              <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums">{r.credit ? fmtMoney(r.credit) : ""}</td>
              <td className="whitespace-nowrap px-4 py-2 text-right font-semibold"><DrCr side={side} value={r.balance} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AgingStrip({ aging, label }: { aging: AgingBuckets; label: string }) {
  const cells: [string, number][] = [["Not due", aging.current], ["1–30 days", aging.d30], ["31–60", aging.d60], ["61–90", aging.d90], ["90+", aging.d90p]];
  return (
    <div>
      <div className="mb-2 text-xs font-medium text-slate-500">{label}</div>
      <div className="grid grid-cols-5 gap-2 text-center">
        {cells.map(([k, v], i) => (
          <div key={k} className={cn("rounded-lg px-2 py-2", v > 0 ? (i >= 3 ? "bg-rose-50 ring-1 ring-rose-200" : i >= 1 ? "bg-amber-50 ring-1 ring-amber-200" : "bg-emerald-50 ring-1 ring-emerald-200") : "bg-slate-50")}>
            <div className="text-[10px] text-slate-500">{k}</div>
            <div className="text-xs font-bold tabular-nums text-slate-800">{fmtMoney(v)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ScoreBar({ label, value, weight, hint }: { label: string; value: number | null; weight: number; hint: string }) {
  const pct = value === null ? null : Math.round(value * 100);
  const tone = pct === null ? "bg-slate-200" : pct >= 80 ? "bg-emerald-500" : pct >= 60 ? "bg-amber-500" : "bg-rose-500";
  return (
    <div>
      <div className="flex items-baseline justify-between text-sm">
        <span className="font-medium text-slate-700">{label} <span className="text-[11px] font-normal text-slate-400">· weight {Math.round(weight * 100)}%</span></span>
        <span className="font-semibold tabular-nums text-slate-800">{pct === null ? "No data" : `${pct}%`}</span>
      </div>
      <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-slate-100">
        <div className={cn("h-full rounded-full", tone)} style={{ width: `${pct ?? 0}%` }} />
      </div>
      <div className="mt-1 text-[11px] text-slate-400">{hint}</div>
    </div>
  );
}
