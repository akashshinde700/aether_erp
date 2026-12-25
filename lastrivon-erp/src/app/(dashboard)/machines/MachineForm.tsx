"use client";

import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input, PageHeader, Select, Textarea } from "@/components/ui";
import { todayISO } from "@/lib/format";
import { machineFormPayload, validateMachineForm, type MachineFormLimits, type MachineFormValues } from "./machineFormLogic";

/*
 * Round 3 · C7 machinesMaster: create / edit form of the machine master.
 * POST /api/machines (create) or PUT /api/machines/:id (edit, only the changed fields), then opens the machine.
 * Labels "Code", "Machine name", "Department" and "Notes" are kept as before (e2e/flow.mjs fills them).
 */

export type { MachineFormLimits, MachineFormValues } from "./machineFormLogic";

export type MachineFormOption = { id: number; label: string; isActive: boolean };

function Problem({ text: message }: { text?: string }) {
  if (!message) return null;
  return <span role="alert" className="mt-1 block text-[11px] font-medium text-rose-600">{message}</span>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h2>
      <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">{children}</div>
    </section>
  );
}

export function MachineForm({
  mode, machineId, title, subtitle, initial, departments, workCenters, machineTypes, limits, backHref,
}: {
  mode: "create" | "edit";
  machineId?: number;
  title: string;
  subtitle?: string;
  initial: MachineFormValues;
  departments: MachineFormOption[];
  workCenters: MachineFormOption[];
  machineTypes: readonly string[];
  limits: MachineFormLimits;
  backHref: string;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [v, setV] = useState<MachineFormValues>(initial);
  const [shown, setShown] = useState<Partial<Record<keyof MachineFormValues, boolean>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const today = todayISO();
  const problems = useMemo(() => validateMachineForm(v, mode, today, limits, initial), [v, mode, today, limits, initial]);
  const show = (k: keyof MachineFormValues) => (shown[k] ? problems[k] : undefined);

  function set<K extends keyof MachineFormValues>(key: K, value: string) {
    setV((s) => ({ ...s, [key]: value }));
  }
  const blur = (key: keyof MachineFormValues) => () => setShown((s) => ({ ...s, [key]: true }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    const keys = Object.keys(problems) as (keyof MachineFormValues)[];
    if (keys.length) {
      setShown((s) => ({ ...s, ...Object.fromEntries(keys.map((k) => [k, true])) }));
      formRef.current?.querySelector<HTMLElement>(`[name="${keys[0]}"]`)?.focus();
      return;
    }
    const body = machineFormPayload(mode, v, initial);
    if (mode === "edit" && Object.keys(body).length === 0) {
      // Nothing changed: no request, no empty audit row.
      router.push(backHref);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await fetch(mode === "create" ? "/api/machines" : `/api/machines/${machineId}`, {
        method: mode === "create" ? "POST" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { id?: number; error?: string };
      if (!res.ok) throw new Error(data.error || "Save failed");
      router.push(`/machines/${mode === "create" ? data.id : machineId}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
      setBusy(false);
    }
  }

  const currentWc = initial.workCenterId;
  const currentDept = initial.departmentId;
  const actions = (
    <>
      <Button variant="secondary" onClick={() => router.push(backHref)} disabled={busy}>Cancel</Button>
      <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
    </>
  );

  return (
    <form ref={formRef} onSubmit={submit} noValidate>
      <PageHeader title={title} subtitle={subtitle} actions={actions} />
      {error && <p role="alert" className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="space-y-6 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-6">
        <Section title="Machine">
          <Field label="Code" hint={mode === "create" ? "Machine number, e.g. MC-07. Leave blank for the next MC number." : "Machine number shown on job cards and the planner."}>
            <Input name="code" value={v.code} maxLength={limits.code} placeholder="MC-07" autoComplete="off"
              required={mode === "edit"} aria-invalid={show("code") ? true : undefined}
              onChange={(e) => set("code", e.target.value)} onBlur={blur("code")} />
            <Problem text={show("code")} />
          </Field>
          <Field label="Machine name" className="sm:col-span-2">
            <Input name="name" value={v.name} maxLength={limits.name} placeholder="CNC Vertical Mill VMC-850" required
              aria-invalid={show("name") ? true : undefined}
              onChange={(e) => set("name", e.target.value)} onBlur={blur("name")} />
            <Problem text={show("name")} />
          </Field>
          <Field label="Machine type" hint="Pick a suggestion or type your own.">
            <Input name="machineType" list="machine-type-options" value={v.machineType} maxLength={limits.machineType}
              placeholder="CNC machine" autoComplete="off" onChange={(e) => set("machineType", e.target.value)} />
          </Field>
          <Field label="Make">
            <Input name="make" value={v.make} maxLength={limits.make} placeholder="Manufacturer" onChange={(e) => set("make", e.target.value)} />
          </Field>
          <Field label="Model">
            <Input name="model" value={v.model} maxLength={limits.model} placeholder="VX-850" onChange={(e) => set("model", e.target.value)} />
          </Field>
          <Field label="Serial no.">
            <Input name="serialNo" value={v.serialNo} maxLength={limits.serialNo} autoComplete="off" onChange={(e) => set("serialNo", e.target.value)} />
          </Field>
        </Section>

        <Section title="Capacity and costing">
          <Field label="Capacity" hint="Size, rating or tonnage, e.g. 850 × 500 × 500 mm, 300 A, 100 T." className="sm:col-span-2 lg:col-span-1">
            <Input name="capacity" value={v.capacity} maxLength={limits.capacity} onChange={(e) => set("capacity", e.target.value)} />
          </Field>
          <Field label="Machine-hour rate (₹ per hour)" hint="Machine cost in job costing. Leave blank to use the work centre's cost per hour.">
            <Input name="hourRate" type="number" inputMode="decimal" min={0} step="0.01" max={limits.maxHourRate} value={v.hourRate}
              placeholder="0.00" aria-invalid={show("hourRate") ? true : undefined}
              onChange={(e) => { set("hourRate", e.target.value); setShown((s) => ({ ...s, hourRate: true })); }} />
            <Problem text={show("hourRate")} />
          </Field>
          <Field label="Installed on">
            <Input name="installedOn" type="date" value={v.installedOn} max={today} min={limits.earliestInstallDay}
              aria-invalid={show("installedOn") ? true : undefined}
              onChange={(e) => { set("installedOn", e.target.value); setShown((s) => ({ ...s, installedOn: true })); }} />
            <Problem text={show("installedOn")} />
          </Field>
        </Section>

        <Section title="Shop floor">
          <Field label="Department">
            <Select name="departmentId" value={v.departmentId} onChange={(e) => set("departmentId", e.target.value)}>
              <option value="">— Unassigned —</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id} disabled={!d.isActive && String(d.id) !== currentDept}>{d.label}{d.isActive ? "" : " (inactive)"}</option>
              ))}
            </Select>
          </Field>
          <Field label="Work centre" hint="Routing, capacity, OEE and the planner group machines by work centre.">
            <Select name="workCenterId" value={v.workCenterId} onChange={(e) => set("workCenterId", e.target.value)}>
              <option value="">None</option>
              {workCenters.map((w) => (
                <option key={w.id} value={w.id} disabled={!w.isActive && String(w.id) !== currentWc}>{w.label}{w.isActive ? "" : " (inactive)"}</option>
              ))}
            </Select>
          </Field>
        </Section>

        <Field label="Notes">
          <Textarea name="notes" value={v.notes} maxLength={limits.notes} placeholder="Specs, spindle, tonnage, maintenance contract…"
            onChange={(e) => set("notes", e.target.value)} />
        </Field>
      </div>
      <datalist id="machine-type-options">
        {machineTypes.map((t) => <option key={t} value={t} />)}
      </datalist>
      <div className="mt-4 flex justify-end gap-2">{actions}</div>
    </form>
  );
}
