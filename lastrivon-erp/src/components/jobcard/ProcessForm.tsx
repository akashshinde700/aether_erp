"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input, PageHeader, Select, Textarea } from "../ui";
import { APPROVAL_STAGES, PROCESS_STAGES, stageLabel } from "@/lib/processStages";
import type { ProcessRow } from "@/server/api/processes";

/** Create / edit a Process master row: code, name, department, workflow stage, approval rule, sequence, hours, active. */
export function ProcessForm({ initial, departments }: { initial?: ProcessRow; departments: { id: number; name: string }[] }) {
  const router = useRouter();
  const editing = Boolean(initial);
  const [code, setCode] = useState(initial?.code ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [departmentId, setDepartmentId] = useState(initial?.departmentId ? String(initial.departmentId) : "");
  const [stage, setStage] = useState(initial?.stage ?? "");
  const [sequence, setSequence] = useState(initial ? String(initial.sequence) : "");
  const [hours, setHours] = useState(initial?.standardHours !== null && initial?.standardHours !== undefined ? String(initial.standardHours) : "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [requiresApproval, setRequiresApproval] = useState(initial?.requiresApproval ?? false);
  const [approvalTouched, setApprovalTouched] = useState(editing);
  const [isActive, setIsActive] = useState(initial?.isActive ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function chooseStage(next: string) {
    setStage(next);
    if (!approvalTouched) setRequiresApproval(APPROVAL_STAGES.includes(next));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await fetch(editing ? `/api/processes/${initial!.id}` : "/api/processes", {
        method: editing ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code,
          name,
          departmentId: departmentId ? Number(departmentId) : null,
          stage: stage || null,
          sequence: sequence === "" ? undefined : Number(sequence),
          standardHours: hours === "" ? null : Number(hours),
          description,
          requiresApproval,
          isActive,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || "Save failed");
      router.push("/processes");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <PageHeader title={editing ? `Edit process ${initial!.code}` : "New Process"}
        subtitle="Routing step for jobcard operations — department heads pick these when they add department tasks"
        actions={<Button variant="secondary" onClick={() => router.push("/processes")}>Cancel</Button>} />
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Code" hint={editing ? undefined : "Leave blank to generate it from the name"}>
            <Input value={code} maxLength={24} placeholder="CNC-TURN" onChange={(e) => setCode(e.target.value.toUpperCase())} />
          </Field>
          <Field label="Process name">
            <Input required value={name} maxLength={80} placeholder="CNC Turning" onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Department" hint="Department heads only see their own department's processes (plus shared ones)">
            <Select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
              <option value="">Shared — any department</option>
              {departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.name}</option>)}
            </Select>
          </Field>
          <Field label="Workflow stage">
            <Select value={stage} onChange={(e) => chooseStage(e.target.value)}>
              <option value="">No stage</option>
              {PROCESS_STAGES.map((s) => <option key={s.key} value={s.key}>{stageLabel(s.key)}</option>)}
            </Select>
          </Field>
          <Field label="Sequence" hint="Order inside the stage (lower first)">
            <Input type="number" min={0} max={9999} step={1} value={sequence} onChange={(e) => setSequence(e.target.value)} />
          </Field>
          <Field label="Standard hours" hint="Default estimate when the step is added to a jobcard">
            <Input type="number" min={0} max={1000} step="0.25" value={hours} onChange={(e) => setHours(e.target.value)} />
          </Field>
          <Field label="Description" className="sm:col-span-2 lg:col-span-3">
            <Textarea value={description} maxLength={500} placeholder="What this routing step covers" onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>
        <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-sm text-slate-700">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={requiresApproval} onChange={(e) => { setRequiresApproval(e.target.checked); setApprovalTouched(true); }} />
            Department head approves each operator submission
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
            Active (offered on new jobcards and department tasks)
          </label>
        </div>
        <p className="mt-2 text-[11px] text-slate-500">Without approval an operator&apos;s submission completes the task immediately; inspection, verification and testing steps default to needing approval.</p>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="secondary" onClick={() => router.push("/processes")}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : editing ? "Save changes" : "Create process"}</Button>
      </div>
    </form>
  );
}
