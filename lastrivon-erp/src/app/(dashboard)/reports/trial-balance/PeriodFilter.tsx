import Link from "next/link";
import { Download } from "lucide-react";
import type { DbClient } from "@/lib/db";
import { HttpError } from "@/lib/api";
import { fyOf, fyRange, getControls } from "@/lib/controls";
import { todayISO } from "@/lib/format";
import { PrintButton } from "../balance-sheet/PrintButton";

/** Shared, server-rendered filter bar for the finance reports: a plain GET form (no client state). */

export type FilterField =
  | { name: string; label: string; type: "date" | "text" | "number"; value?: string | null; placeholder?: string; min?: number; max?: number }
  | { name: string; label: string; type: "select"; value?: string | null; options: { value: string; label: string }[] };

const inputCls = "block rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500";

/**
 * Print layout for a report page: the dashboard shell (sidebar, top bar, bottom bar, command
 * palette) is hidden and the scrolling content area is laid out in full, so a long report prints
 * on every page instead of one clipped screen. Static CSS, mounted only with the report.
 */
export const REPORT_PRINT_CSS = `@media print {
  html, body { background: #fff !important; }
  div:has(> div > main.dashboard-main) { display: block !important; height: auto !important; min-height: 0 !important; overflow: visible !important; background: #fff !important; }
  div:has(> div > main.dashboard-main) > :not(:has(> main.dashboard-main)) { display: none !important; }
  div:has(> main.dashboard-main) { display: block !important; height: auto !important; padding: 0 !important; overflow: visible !important; }
  div:has(> main.dashboard-main) > :not(main) { display: none !important; }
  main.dashboard-main { display: block !important; height: auto !important; min-height: 0 !important; overflow: visible !important; padding: 0 !important; }
  main.dashboard-main > div { max-width: none !important; padding: 0 !important; }
  main.dashboard-main .overflow-x-auto { overflow: visible !important; }
}`;

export function ReportPrintStyles() {
  return <style>{REPORT_PRINT_CSS}</style>;
}

export function ReportFilter({ fields, csvHref, print, resetHref }: { fields: FilterField[]; csvHref?: string; print?: boolean; resetHref?: string }) {
  return (
    <>
    {print && <ReportPrintStyles />}
    <form method="get" className="mb-4 flex flex-wrap items-end gap-3 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200 print:hidden">
      {fields.map((f) => (
        <label key={f.name} className="text-xs font-medium text-slate-600">
          <span className="mb-1 block">{f.label}</span>
          {f.type === "select" ? (
            <select name={f.name} defaultValue={f.value ?? ""} className={inputCls}>
              {f.options.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          ) : (
            <input type={f.type} name={f.name} defaultValue={f.value ?? ""} placeholder={f.placeholder} min={f.min} max={f.max} className={inputCls} />
          )}
        </label>
      ))}
      <button type="submit" className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">Show</button>
      {resetHref && (
        <Link href={resetHref} className="rounded-md px-2.5 py-2 text-xs font-medium text-indigo-600 hover:bg-indigo-50">Reset</Link>
      )}
      <div className="ml-auto flex flex-wrap gap-2">
        {csvHref && (
          <a href={csvHref} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <Download className="h-4 w-4" />
            CSV
          </a>
        )}
        {print && <PrintButton />}
      </div>
    </form>
    </>
  );
}

/** "?a=1&b=2" from the non-blank values ("" when none). */
export function qs(params: Record<string, string | number | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && String(v).trim() !== "") sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/** Period inputs from the page query: a chosen financial year wins over from / to. */
export function periodInput(sp: { fy?: string; from?: string; to?: string }): { fy?: string; from?: string; to?: string } {
  return sp.fy?.trim() ? { fy: sp.fy.trim() } : { from: sp.from?.trim() || undefined, to: sp.to?.trim() || undefined };
}

/** The current and the three previous financial years, newest first, plus a "custom dates" choice. */
export async function fyOptions(db: DbClient): Promise<{ value: string; label: string }[]> {
  const { fyStartMonth } = await getControls(db);
  const current = fyRange(fyOf(todayISO(), fyStartMonth), fyStartMonth);
  const startYear = current.from.getUTCFullYear();
  const mm = String(fyStartMonth).padStart(2, "0");
  const labels = [0, 1, 2, 3].map((i) => fyOf(`${startYear - i}-${mm}-01`, fyStartMonth));
  return [{ value: "", label: "Custom dates" }, ...labels.map((l) => ({ value: l, label: `FY ${l}` }))];
}

/** Runs a report loader; an HttpError (bad filter) becomes a message for the page instead of a crash. */
export async function loadReport<T>(run: () => Promise<T>): Promise<{ data: T | null; error: string | null }> {
  try {
    return { data: await run(), error: null };
  } catch (e) {
    if (e instanceof HttpError) return { data: null, error: e.message };
    throw e;
  }
}

export function ReportError({ message }: { message: string }) {
  return <div className="mb-4 rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-700 ring-1 ring-rose-200">{message}</div>;
}

export function Tile({ label, value, tone = "slate", hint }: { label: string; value: string; tone?: "slate" | "emerald" | "rose" | "amber" | "indigo"; hint?: string }) {
  const tones: Record<string, string> = {
    slate: "text-slate-900",
    emerald: "text-emerald-700",
    rose: "text-rose-700",
    amber: "text-amber-700",
    indigo: "text-indigo-700",
  };
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-1 text-lg font-semibold tabular-nums ${tones[tone]}`}>{value}</div>
      {hint && <div className="mt-0.5 text-xs text-slate-400">{hint}</div>}
    </div>
  );
}
