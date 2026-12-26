"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Filter, X } from "lucide-react";
import { cn } from "../ui";

export type UrlFilter = {
  key: string; label: string; options: { value: string; label: string }[];
  /** text of the "no filter" choice (default "<label>: all") */
  allLabel?: string;
};

/**
 * Filters kept in the URL (?status=…&owner=…), so dashboard numbers can link straight
 * to the matching list and a filtered view can be bookmarked or shared.
 */
export function FilterBar({ basePath, filters, values, views, chips }: {
  basePath: string;
  filters: UrlFilter[];
  /** every current query value, so other params (e.g. view) survive a filter change */
  values: Record<string, string>;
  /** optional List / Board toggle: [{ value: "", label: "List" }, { value: "board", label: "Board" }] */
  views?: { value: string; label: string }[];
  /** extra active filters not shown as selects (e.g. "Due: overdue" from a dashboard link) */
  chips?: { key: string; label: string }[];
}) {
  const router = useRouter();

  function href(patch: Record<string, string | null>) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...values, ...patch })) if (v) qs.set(k, v);
    const s = qs.toString();
    return s ? `${basePath}?${s}` : basePath;
  }

  const filterKeys = [...filters.map((f) => f.key), ...(chips ?? []).map((c) => c.key)];
  const active = filterKeys.filter((k) => values[k]).length;
  const clearPatch = Object.fromEntries(filterKeys.map((k) => [k, null]));

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      {views && (
        <div className="inline-flex rounded-md bg-white p-0.5 ring-1 ring-slate-200" role="tablist" aria-label="View">
          {views.map((v) => {
            const on = (values.view ?? "") === v.value;
            return (
              <Link key={v.value || "list"} href={href({ view: v.value || null })} role="tab" aria-selected={on}
                className={cn("rounded px-3 py-1 text-xs font-semibold", on ? "bg-indigo-600 text-white" : "text-slate-600 hover:bg-slate-50")}>
                {v.label}
              </Link>
            );
          })}
        </div>
      )}
      {filters.map((f) => (
        <label key={f.key} className="relative flex items-center gap-1.5">
          <Filter className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
          <span className="sr-only">{f.label}</span>
          <select value={values[f.key] ?? ""} aria-label={f.label}
            onChange={(e) => router.push(href({ [f.key]: e.target.value || null }))}
            className={cn("rounded-md border-0 bg-white py-1.5 pl-2.5 pr-7 text-xs ring-1",
              values[f.key] ? "font-semibold text-indigo-700 ring-indigo-200" : "text-slate-700 ring-slate-200")}>
            <option value="">{f.allLabel ?? `${f.label}: all`}</option>
            {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
      ))}
      {(chips ?? []).filter((c) => values[c.key]).map((c) => (
        <Link key={c.key} href={href({ [c.key]: null })}
          className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-100">
          {c.label} <X className="h-3 w-3" aria-label="Remove filter" />
        </Link>
      ))}
      {active > 0 && (
        <Link href={href(clearPatch)} className="rounded-md bg-white px-2 py-1 text-[11px] font-medium text-indigo-600 ring-1 ring-indigo-100 hover:bg-indigo-50">
          Clear filters ({active})
        </Link>
      )}
    </div>
  );
}
