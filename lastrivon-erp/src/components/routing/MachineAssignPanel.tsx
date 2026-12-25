"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCcw, Save } from "lucide-react";
import { Button, Input } from "@/components/ui";
import { Notice } from "./Stat";
import { sendJson, warningsOf } from "./http";

export type AssignableMachine = {
  id: number;
  code: string;
  name: string;
  status: string;
  departmentName: string | null;
  /** Work center the machine sits in now (null = free). */
  workCenterId: number | null;
  workCenterCode: string | null;
};

/** Pick the machines of a work center; saving replaces the whole set (PUT /work-centers/:id/machines). */
export function MachineAssignPanel({ workCenterId, workCenterCode, machines }: {
  workCenterId: number;
  workCenterCode: string;
  machines: AssignableMachine[];
}) {
  const router = useRouter();
  const initial = useMemo(() => machines.filter((m) => m.workCenterId === workCenterId).map((m) => m.id).sort((a, b) => a - b), [machines, workCenterId]);
  const [picked, setPicked] = useState<number[]>(initial);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<string[] | null>(null);
  const dirty = JSON.stringify([...picked].sort((a, b) => a - b)) !== JSON.stringify(initial);
  const needle = q.trim().toLowerCase();
  const shown = machines.filter((m) => !needle || `${m.code} ${m.name} ${m.departmentName ?? ""} ${m.workCenterCode ?? ""}`.toLowerCase().includes(needle));
  const moving = picked.filter((id) => {
    const m = machines.find((x) => x.id === id);
    return m && m.workCenterId !== null && m.workCenterId !== workCenterId;
  });

  async function save() {
    if (moving.length && !window.confirm(`${moving.length} machine(s) will move from another work center into ${workCenterCode}. Continue?`)) return;
    setBusy(true); setError(""); setResult(null);
    try {
      const res = await sendJson(`/api/work-centers/${workCenterId}/machines`, "PUT", { machineIds: picked });
      setResult(warningsOf(res));
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the machines");
    } finally {
      setBusy(false);
    }
  }

  if (!machines.length) {
    return <p className="text-sm text-slate-500">No machines in the machine master yet. Add machines under Machines, then assign them here.</p>;
  }

  return (
    <div className="space-y-3">
      {machines.length > 8 && (
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter machines…" aria-label="Filter machines" />
      )}
      <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">
        {shown.map((m) => {
          const retired = m.status !== "ACTIVE";
          const mine = m.workCenterId === workCenterId;
          return (
            <li key={m.id}>
              <label className={`flex items-start gap-2 rounded px-2 py-1.5 text-sm ${retired && !mine ? "opacity-60" : "hover:bg-slate-50"}`}>
                <input type="checkbox" className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600"
                  disabled={retired && !mine}
                  checked={picked.includes(m.id)}
                  onChange={(e) => { setResult(null); setPicked((cur) => (e.target.checked ? [...cur, m.id] : cur.filter((x) => x !== m.id))); }} />
                <span>
                  <span className="font-medium text-slate-800">{m.code}</span> · {m.name}
                  <span className="block text-[11px] text-slate-400">
                    {[m.departmentName, retired ? "retired" : null, m.workCenterCode && !mine ? `in ${m.workCenterCode}` : null].filter(Boolean).join(" · ") || "unassigned"}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {error && <Notice tone="error">{error}</Notice>}
      {result && (
        <Notice tone={result.length ? "warn" : "ok"}>
          Machines saved.{result.length > 0 && <ul className="mt-1 list-disc pl-5">{result.map((w) => <li key={w}>{w}</li>)}</ul>}
        </Notice>
      )}
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={save} disabled={busy || !dirty}>
          {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Save className="h-3.5 w-3.5" aria-hidden="true" />}
          Save machines
        </Button>
        {dirty && <Button size="sm" variant="ghost" onClick={() => setPicked(initial)}>Reset</Button>}
        <span className="text-xs text-slate-500">{picked.length} selected</span>
      </div>
    </div>
  );
}
