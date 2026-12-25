"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { PlusCircle, ShieldCheck, Zap } from "lucide-react";
import { Button } from "../ui";
import { PROCESS_STAGES, stageLabel } from "@/lib/processStages";
import type { ProcessRow } from "@/server/api/processes";

type Person = { id: number; name: string; role: string; departmentId: number | null };

const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-slate-200 focus:ring-2 focus:ring-indigo-400";

/**
 * Add a department task to a jobcard from the Process master (grouped by the 17
 * workflow stages) and hand it to one or more operators. Department Heads are
 * fixed to their own department; the server re-checks every rule.
 */
export function AddOperationForm({ jobcardId, processes, departments, people, fixedDepartmentId }: {
  jobcardId: number;
  processes: ProcessRow[];
  departments: { id: number; name: string }[];
  people: Person[];
  fixedDepartmentId?: number | null;
}) {
  const router = useRouter();
  const [processId, setProcessId] = useState("");
  const [customName, setCustomName] = useState("");
  const [customStage, setCustomStage] = useState("");
  const [departmentId, setDepartmentId] = useState(fixedDepartmentId ? String(fixedDepartmentId) : "");
  const [userIds, setUserIds] = useState<number[]>([]);
  const [hours, setHours] = useState("");
  const [machine, setMachine] = useState("");
  const [instructions, setInstructions] = useState("");
  const [approval, setApproval] = useState<boolean | null>(null);
  const [inspection, setInspection] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const custom = processId === "custom";
  const process = processes.find((p) => String(p.id) === processId) ?? null;
  const usable = processes.filter((p) => p.isActive && (!fixedDepartmentId || !p.departmentId || p.departmentId === fixedDepartmentId));
  const grouped = useMemo(() => {
    const map = new Map<string, ProcessRow[]>();
    for (const row of usable) map.set(row.stageLabel, [...(map.get(row.stageLabel) ?? []), row]);
    return [...map.entries()];
  }, [usable]);
  const effectiveDepartment = departmentId ? Number(departmentId) : null;
  const team = people.filter((p) => ["OPERATOR", "STAFF"].includes(p.role) && effectiveDepartment !== null && p.departmentId === effectiveDepartment);
  const needsApproval = approval ?? (process ? process.requiresApproval : true);

  function chooseProcess(value: string) {
    setProcessId(value);
    setApproval(null);
    setError("");
    const next = processes.find((p) => String(p.id) === value);
    if (next) {
      if (!fixedDepartmentId && next.departmentId) {
        setDepartmentId(String(next.departmentId));
        setUserIds([]);
      }
      setHours(next.standardHours !== null ? String(next.standardHours) : "");
    }
  }

  async function submit() {
    setBusy(true);
    setError("");
    setDone("");
    try {
      const res = await fetch(`/api/jobcards/${jobcardId}/operations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          processId: custom ? null : Number(processId),
          processName: custom ? customName : undefined,
          stage: custom ? customStage || null : undefined,
          departmentId: effectiveDepartment,
          userIds,
          estimatedHours: hours === "" ? null : Number(hours),
          machineName: machine,
          instructions,
          requiresApproval: approval === null ? undefined : approval,
          ...(inspection ? { inspectionRequired: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || "Could not add the task");
      setDone(`Added ${custom ? customName : process?.name ?? "task"}${userIds.length ? ` for ${userIds.length} operator(s)` : ""}.`);
      setProcessId("");
      setCustomName("");
      setCustomStage("");
      setUserIds([]);
      setHours("");
      setMachine("");
      setInstructions("");
      setApproval(null);
      setInspection(false);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-sm font-semibold text-indigo-700">
        <PlusCircle className="h-4 w-4" /> Add department task from the process master
      </summary>
      <div className="grid gap-3 border-t border-slate-100 p-4 sm:grid-cols-2">
        <label className="block sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-600">Process</span>
          <select className={inputCls} value={processId} onChange={(e) => chooseProcess(e.target.value)}>
            <option value="">Select a process…</option>
            {grouped.map(([label, rows]) => (
              <optgroup key={label} label={label}>
                {rows.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name} ({row.code}){row.department ? ` · ${row.department.name}` : ""}{row.requiresApproval ? " · needs approval" : ""}
                  </option>
                ))}
              </optgroup>
            ))}
            <option value="custom">Custom step (not in the master)…</option>
          </select>
          {!usable.length && <span className="mt-1 block text-[11px] text-amber-700">No active processes for your department yet — ask a manager to add them under Masters → Processes.</span>}
        </label>
        {custom && (
          <>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Step name</span>
              <input className={inputCls} value={customName} maxLength={120} onChange={(e) => setCustomName(e.target.value)} placeholder="e.g. Deburring" />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Workflow stage</span>
              <select className={inputCls} value={customStage} onChange={(e) => setCustomStage(e.target.value)}>
                <option value="">No stage</option>
                {PROCESS_STAGES.map((stage) => <option key={stage.key} value={stage.key}>{stageLabel(stage.key)}</option>)}
              </select>
            </label>
          </>
        )}
        {!fixedDepartmentId && (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">Department</span>
            <select className={inputCls} value={departmentId} onChange={(e) => { setDepartmentId(e.target.value); setUserIds([]); }}>
              <option value="">Select department…</option>
              {departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.name}</option>)}
            </select>
          </label>
        )}
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">Estimated hours</span>
          <input className={inputCls} type="number" min={0} max={10000} step="0.25" value={hours} onChange={(e) => setHours(e.target.value)} placeholder={process?.standardHours ? `standard ${process.standardHours} h` : "optional"} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">Machine (optional)</span>
          <input className={inputCls} value={machine} onChange={(e) => setMachine(e.target.value)} placeholder="e.g. VMC-850" />
        </label>
        <fieldset className="sm:col-span-2">
          <legend className="mb-1 text-xs font-medium text-slate-600">Operators {effectiveDepartment ? `(${team.length} in department)` : "— choose a department first"}</legend>
          {team.length ? (
            <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-md bg-slate-50 p-2 ring-1 ring-slate-100">
              {team.map((person) => (
                <label key={person.id} className="flex items-center gap-1.5 text-sm text-slate-700">
                  <input type="checkbox" checked={userIds.includes(person.id)}
                    onChange={(e) => setUserIds((current) => (e.target.checked ? [...current, person.id] : current.filter((id) => id !== person.id)))} />
                  {person.name}
                </label>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-slate-400">You can add the task now and assign operators later.</p>
          )}
        </fieldset>
        <label className="block sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-600">Instructions</span>
          <textarea className={inputCls} rows={2} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="Drawing pages, tolerances, fixtures, inspection points" />
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-700 sm:col-span-2">
          <input type="checkbox" checked={needsApproval} onChange={(e) => setApproval(e.target.checked)} />
          {needsApproval
            ? <span className="inline-flex items-center gap-1"><ShieldCheck className="h-3.5 w-3.5 text-indigo-600" />Department head approves each submission</span>
            : <span className="inline-flex items-center gap-1"><Zap className="h-3.5 w-3.5 text-amber-600" />Completes as soon as the operator submits</span>}
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-700 sm:col-span-2">
          <input type="checkbox" checked={inspection} onChange={(e) => setInspection(e.target.checked)} />
          Quality inspection required before this operation is signed off
        </label>
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
          <Button size="sm" onClick={submit} disabled={busy || !processId || (custom && !customName.trim()) || (userIds.length > 0 && !effectiveDepartment)}>
            {busy ? "Adding…" : "Add task"}
          </Button>
          {error && <span className="text-xs text-rose-700">{error}</span>}
          {done && <span className="text-xs text-emerald-700">{done}</span>}
        </div>
      </div>
    </details>
  );
}
