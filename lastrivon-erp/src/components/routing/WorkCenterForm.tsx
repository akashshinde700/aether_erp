"use client";

import { useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Save, RefreshCcw } from "lucide-react";
import { Button, Input, Select, Textarea, cn } from "@/components/ui";
import { WORK_CENTER_KINDS, WORK_CENTER_KIND_LABEL, dailyCapacityHours } from "@/lib/capacity";
import { Notice, fmtHours } from "./Stat";
import { FormField } from "./FormField";
import { sendJson, warningsOf } from "./http";

export type WorkCenterFormValues = {
  code: string;
  name: string;
  departmentId: string;
  kind: string;
  capacityHoursPerDay: string;
  efficiencyPct: string;
  costPerHour: string;
  parallelStations: string;
  remarks: string;
};

export type MachineOption = { id: number; code: string; name: string; workCenterCode: string | null; departmentName: string | null };

const CODE_PATTERN = /^[A-Z0-9][A-Z0-9._/-]{0,19}$/;

function validate(v: WorkCenterFormValues): Partial<Record<keyof WorkCenterFormValues, string>> {
  const e: Partial<Record<keyof WorkCenterFormValues, string>> = {};
  const code = v.code.trim().toUpperCase().replace(/\s+/g, "-");
  if (!code) e.code = "Enter a code, e.g. WC-VMC";
  else if (!CODE_PATTERN.test(code)) e.code = "Letters, digits, dot, slash, dash or underscore; max 20";
  if (!v.name.trim()) e.name = "Enter a name";
  const range = (key: keyof WorkCenterFormValues, min: number, max: number, int = false) => {
    const raw = v[key].trim();
    if (raw === "") { e[key] = "Required"; return; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) e[key] = int ? `Whole number ${min}–${max}` : `Between ${min} and ${max}`;
  };
  range("capacityHoursPerDay", 0, 24);
  range("efficiencyPct", 1, 200);
  range("costPerHour", 0, 1_000_000);
  range("parallelStations", 1, 100, true);
  if (v.remarks.length > 1000) e.remarks = "At most 1000 characters";
  return e;
}

/** Create or edit a work center; shows the effective daily capacity as you type. */
export function WorkCenterForm({ mode, workCenterId, initial, departments, machines }: {
  mode: "create" | "edit";
  workCenterId?: number;
  initial: WorkCenterFormValues;
  departments: { id: number; name: string }[];
  /** Create only: machines that can be assigned straight away. */
  machines?: MachineOption[];
}) {
  const router = useRouter();
  const [v, setV] = useState<WorkCenterFormValues>(initial);
  const [touched, setTouched] = useState<Partial<Record<keyof WorkCenterFormValues, boolean>>>({});
  const [picked, setPicked] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<string[] | null>(null);
  const errors = useMemo(() => validate(v), [v]);
  const daily = dailyCapacityHours({ capacityHoursPerDay: v.capacityHoursPerDay, efficiencyPct: v.efficiencyPct, parallelStations: v.parallelStations });
  const dirty = JSON.stringify(v) !== JSON.stringify(initial) || picked.length > 0;

  const set = (key: keyof WorkCenterFormValues) => (e: { target: { value: string } }) => {
    setV((cur) => ({ ...cur, [key]: e.target.value }));
    setSaved(null);
  };
  const blur = (key: keyof WorkCenterFormValues) => () => setTouched((t) => ({ ...t, [key]: true }));
  const err = (key: keyof WorkCenterFormValues) => (touched[key] ? errors[key] : undefined);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTouched({ code: true, name: true, capacityHoursPerDay: true, efficiencyPct: true, costPerHour: true, parallelStations: true, remarks: true });
    if (Object.keys(errors).length) { setError("Fix the highlighted fields."); return; }
    setBusy(true); setError(""); setSaved(null);
    const body: Record<string, unknown> = {
      code: v.code.trim().toUpperCase(),
      name: v.name.trim(),
      departmentId: v.departmentId ? Number(v.departmentId) : null,
      kind: v.kind,
      capacityHoursPerDay: Number(v.capacityHoursPerDay),
      efficiencyPct: Number(v.efficiencyPct),
      costPerHour: Number(v.costPerHour),
      parallelStations: Number(v.parallelStations),
      remarks: v.remarks.trim(),
    };
    if (mode === "create" && picked.length) body.machineIds = picked;
    try {
      if (mode === "create") {
        const res = await sendJson<{ id: number; warnings?: string[] }>("/api/work-centers", "POST", body);
        router.push(`/work-centers/${res.id}`);
        router.refresh();
        return;
      }
      const res = await sendJson(`/api/work-centers/${workCenterId}`, "PUT", body);
      setSaved(warningsOf(res));
      router.refresh();
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : "Could not save the work center");
    } finally {
      setBusy(false);
    }
  }

  const inputCls = (key: keyof WorkCenterFormValues) => cn(err(key) && "ring-rose-400 focus:ring-rose-500");

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <FormField label="Code *" hint="Unique, e.g. WC-VMC" error={err("code")}>
          <Input value={v.code} onChange={set("code")} onBlur={blur("code")} maxLength={20} required autoFocus={mode === "create"}
            aria-invalid={Boolean(err("code"))} className={cn("uppercase", inputCls("code"))} placeholder="WC-VMC" />
        </FormField>
        <FormField label="Name *" error={err("name")} className="lg:col-span-2">
          <Input value={v.name} onChange={set("name")} onBlur={blur("name")} maxLength={120} required aria-invalid={Boolean(err("name"))} className={inputCls("name")} placeholder="VMC machining cell" />
        </FormField>
        <FormField label="Kind">
          <Select value={v.kind} onChange={set("kind")}>
            {WORK_CENTER_KINDS.map((k) => <option key={k} value={k}>{WORK_CENTER_KIND_LABEL[k]}</option>)}
          </Select>
        </FormField>
        <FormField label="Department" hint="Operations made here belong to this department">
          <Select value={v.departmentId} onChange={set("departmentId")}>
            <option value="">— None —</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </Select>
        </FormField>
        <FormField label="Capacity hours / day *" hint="Per station, on a working day (0–24)" error={err("capacityHoursPerDay")}>
          <Input type="number" inputMode="decimal" min={0} max={24} step="0.25" value={v.capacityHoursPerDay} onChange={set("capacityHoursPerDay")} onBlur={blur("capacityHoursPerDay")}
            aria-invalid={Boolean(err("capacityHoursPerDay"))} className={inputCls("capacityHoursPerDay")} />
        </FormField>
        <FormField label="Efficiency % *" hint="Share of hours that is productive (1–200)" error={err("efficiencyPct")}>
          <Input type="number" inputMode="decimal" min={1} max={200} step="0.5" value={v.efficiencyPct} onChange={set("efficiencyPct")} onBlur={blur("efficiencyPct")}
            aria-invalid={Boolean(err("efficiencyPct"))} className={inputCls("efficiencyPct")} />
        </FormField>
        <FormField label="Parallel stations *" hint="Identical machines or benches working at once" error={err("parallelStations")}>
          <Input type="number" inputMode="numeric" min={1} max={100} step="1" value={v.parallelStations} onChange={set("parallelStations")} onBlur={blur("parallelStations")}
            aria-invalid={Boolean(err("parallelStations"))} className={inputCls("parallelStations")} />
        </FormField>
        <FormField label="Cost per hour (₹) *" hint="Machine + labour rate used for routing cost" error={err("costPerHour")}>
          <Input type="number" inputMode="decimal" min={0} step="0.01" value={v.costPerHour} onChange={set("costPerHour")} onBlur={blur("costPerHour")}
            aria-invalid={Boolean(err("costPerHour"))} className={inputCls("costPerHour")} />
        </FormField>
        <FormField label="Remarks" error={err("remarks")} className="sm:col-span-2 lg:col-span-4">
          <Textarea rows={2} value={v.remarks} onChange={set("remarks")} onBlur={blur("remarks")} maxLength={1000} />
        </FormField>
      </div>

      <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700 ring-1 ring-inset ring-slate-200" aria-live="polite">
        Effective capacity: <strong className="tabular-nums">{fmtHours(daily)}</strong> per working day
        <span className="text-slate-500"> = {v.capacityHoursPerDay || 0} h × {v.parallelStations || 0} station(s) × {v.efficiencyPct || 0}%</span>
      </div>

      {mode === "create" && machines && machines.length > 0 && (
        <fieldset className="rounded-lg ring-1 ring-slate-200">
          <legend className="ml-3 px-1 text-xs font-medium text-slate-600">Machines in this work center</legend>
          <div className="grid grid-cols-1 gap-1 p-3 sm:grid-cols-2 lg:grid-cols-3">
            {machines.map((m) => (
              <label key={m.id} className="flex items-start gap-2 rounded px-2 py-1 text-sm hover:bg-slate-50">
                <input type="checkbox" className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600"
                  checked={picked.includes(m.id)}
                  onChange={(e) => setPicked((cur) => (e.target.checked ? [...cur, m.id] : cur.filter((x) => x !== m.id)))} />
                <span>
                  <span className="font-medium text-slate-800">{m.code}</span> · {m.name}
                  {m.workCenterCode && <span className="block text-[11px] text-amber-700">now in {m.workCenterCode} — will move here</span>}
                  {!m.workCenterCode && m.departmentName && <span className="block text-[11px] text-slate-400">{m.departmentName}</span>}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {error && <Notice tone="error">{error}</Notice>}
      {saved && (
        <Notice tone={saved.length ? "warn" : "ok"}>
          Saved.{saved.length > 0 && <ul className="mt-1 list-disc pl-5">{saved.map((w) => <li key={w}>{w}</li>)}</ul>}
        </Notice>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={busy || (mode === "edit" && !dirty)}>
          {busy ? <RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />}
          {mode === "create" ? "Create work center" : "Save changes"}
        </Button>
        {mode === "create" ? (
          <Button variant="ghost" onClick={() => router.push("/work-centers")}>Cancel</Button>
        ) : (
          dirty && <Button variant="ghost" onClick={() => { setV(initial); setTouched({}); setError(""); }}>Discard changes</Button>
        )}
      </div>
    </form>
  );
}
