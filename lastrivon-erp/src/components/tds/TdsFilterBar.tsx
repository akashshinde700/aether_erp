"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Select } from "@/components/ui";
import { quarterLabel } from "@/lib/tds";

type Opt = { value: string; label: string };

/**
 * Financial year / quarter / section / party / status filters kept in the URL
 * (?fy=&quarter=&section=&party=&status=). The table search (?q=) is left as it is.
 */
export function TdsFilterBar({
  years, fy, quarter, sections, sectionId, parties, partyId, statuses, status, allQuarters = true,
}: {
  years: string[];
  fy: string;
  quarter: number | null;
  sections?: Opt[];
  sectionId?: number | null;
  parties?: Opt[];
  partyId?: number | null;
  statuses?: Opt[];
  status?: string | null;
  /** Offer "All quarters" (false on the return page, which is one quarter). */
  allQuarters?: boolean;
}) {
  const router = useRouter();
  const params = useSearchParams();

  function set(key: string, value: string) {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    const qs = next.toString();
    router.push(qs ? `?${qs}` : "?");
  }

  const box = "w-auto min-w-[9rem]";
  return (
    <div className="mb-4 flex flex-wrap items-end gap-2" role="group" aria-label="Filters">
      <label className="text-xs text-slate-500">
        <span className="mb-1 block font-medium">Financial year</span>
        <Select className={box} value={fy} onChange={(e) => set("fy", e.target.value)}>
          {years.map((y) => <option key={y} value={y}>FY {y}</option>)}
        </Select>
      </label>
      <label className="text-xs text-slate-500">
        <span className="mb-1 block font-medium">Quarter</span>
        <Select className={box} value={quarter ? String(quarter) : ""} onChange={(e) => set("quarter", e.target.value)}>
          {allQuarters && <option value="">All quarters</option>}
          {[1, 2, 3, 4].map((q) => <option key={q} value={q}>{quarterLabel(q)}</option>)}
        </Select>
      </label>
      {sections && (
        <label className="text-xs text-slate-500">
          <span className="mb-1 block font-medium">Section</span>
          <Select className={box} value={sectionId ? String(sectionId) : ""} onChange={(e) => set("section", e.target.value)}>
            <option value="">All sections</option>
            {sections.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </Select>
        </label>
      )}
      {parties && (
        <label className="text-xs text-slate-500">
          <span className="mb-1 block font-medium">Party</span>
          <Select className="w-auto min-w-[14rem]" value={partyId ? String(partyId) : ""} onChange={(e) => set("party", e.target.value)}>
            <option value="">All parties</option>
            {parties.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
          </Select>
        </label>
      )}
      {statuses && (
        <label className="text-xs text-slate-500">
          <span className="mb-1 block font-medium">Status</span>
          <Select className={box} value={status ?? ""} onChange={(e) => set("status", e.target.value)}>
            {statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </Select>
        </label>
      )}
    </div>
  );
}
