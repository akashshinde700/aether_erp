"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Select } from "@/components/ui";
import { addDays } from "@/lib/oee";
import type { RefOption } from "./DowntimeForm";

/** Period and scope filters for the OEE dashboard, kept in the URL so a view can be shared. */
export function OeeFilters({
  basePath, from, to, machineId, workCenterId, shiftId, machines, workCenters, shifts, today,
}: {
  basePath: string;
  from: string; to: string; machineId: string; workCenterId: string; shiftId: string;
  machines: RefOption[]; workCenters: RefOption[]; shifts: RefOption[];
  today: string;
}) {
  const router = useRouter();
  const [f, setF] = useState({ from, to, machineId, workCenterId, shiftId });

  function go(next: typeof f) {
    setF(next);
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(next)) if (v) qs.set(k, v);
    router.push(`${basePath}?${qs}`);
  }

  const monthStart = `${today.slice(0, 7)}-01`;
  const lastMonthEnd = addDays(monthStart, -1);
  const ranges: [string, string, string][] = [
    ["7 days", addDays(today, -6), today],
    ["30 days", addDays(today, -29), today],
    ["90 days", addDays(today, -89), today],
    ["This month", monthStart, today],
    ["Last month", `${lastMonthEnd.slice(0, 7)}-01`, lastMonthEnd],
  ];

  return (
    <form onSubmit={(e) => { e.preventDefault(); go(f); }}
      className="mb-5 flex flex-wrap items-end gap-2 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-slate-500">From</span>
        <Input type="date" value={f.from} max={f.to || today} onChange={(e) => setF({ ...f, from: e.target.value })} className="w-40" />
      </label>
      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-slate-500">To</span>
        <Input type="date" value={f.to} min={f.from} max={today} onChange={(e) => setF({ ...f, to: e.target.value })} className="w-40" />
      </label>
      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-slate-500">Machine</span>
        <Select value={f.machineId} onChange={(e) => go({ ...f, machineId: e.target.value })} className="w-52">
          <option value="">All machines</option>
          {machines.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </Select>
      </label>
      {workCenters.length > 0 && (
        <label className="block">
          <span className="mb-1 block text-[11px] font-medium text-slate-500">Work centre</span>
          <Select value={f.workCenterId} onChange={(e) => go({ ...f, workCenterId: e.target.value })} className="w-48">
            <option value="">All work centres</option>
            {workCenters.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
          </Select>
        </label>
      )}
      {shifts.length > 0 && (
        <label className="block">
          <span className="mb-1 block text-[11px] font-medium text-slate-500">Shift</span>
          <Select value={f.shiftId} onChange={(e) => go({ ...f, shiftId: e.target.value })} className="w-40">
            <option value="">All shifts</option>
            {shifts.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </Select>
        </label>
      )}
      <Button type="submit" variant="secondary">Apply</Button>
      <div className="flex flex-wrap gap-1 pb-1" role="group" aria-label="Quick periods">
        {ranges.map(([label, a, b]) => {
          const active = f.from === a && f.to === b;
          return (
            <button key={label} type="button" onClick={() => go({ ...f, from: a, to: b })} aria-pressed={active}
              className={`rounded-full px-2.5 py-1 text-xs ${active ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}>
              {label}
            </button>
          );
        })}
      </div>
    </form>
  );
}
