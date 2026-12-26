"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FolderKanban, Play } from "lucide-react";
import { Button, Card, Field, Input, Select, Textarea } from "@/components/ui";
import { addDaysIso, MRP_DEFAULT_HORIZON_DAYS, MRP_MAX_HORIZON_DAYS } from "@/lib/mrp";

type ProjectOption = { id: number; code: string; name: string; status: string; salesOrder: string | null };
type Warehouse = { id: number; code: string; name: string };

export type ProjectMrpDefaults = {
  fromNumber?: string;
  projectId?: number | null;
  horizonDays?: number;
  includeOpenPOs?: boolean;
  includeRequisitions?: boolean;
  includeWip?: boolean;
  warehouseIds?: number[] | null;
};

const SUPPLY = [
  { key: "includeOpenPOs", label: "The project's open purchase orders", hint: "POs booked to the project, or raised from its requisitions: ordered − received" },
  { key: "includeRequisitions", label: "The project's unordered requisitions", hint: "Pending-approval and approved requisitions of the project, less what is already on a PO" },
  { key: "includeWip", label: "The project's work in progress", hint: "Its open work orders and batches: ordered − produced, and the material they still need" },
] as const;
type SupplyKey = (typeof SUPPLY)[number]["key"];

/**
 * Round 3 — a project-scoped MRP run: the project's sales order, work orders and material
 * requirements are the demand; free stock (less what other demand has reserved) and the project's
 * own purchase orders, requisitions and work orders are the supply.
 */
export function ProjectMrpForm({ projects, warehouses, defaults, today }: { projects: ProjectOption[]; warehouses: Warehouse[]; defaults: ProjectMrpDefaults; today: string }) {
  const router = useRouter();
  const known = new Set(projects.map((p) => p.id));
  const [projectId, setProjectId] = useState(defaults.projectId && known.has(defaults.projectId) ? String(defaults.projectId) : "");
  const [horizon, setHorizon] = useState(String(defaults.horizonDays ?? MRP_DEFAULT_HORIZON_DAYS));
  const [flags, setFlags] = useState<Record<SupplyKey, boolean>>({
    includeOpenPOs: defaults.includeOpenPOs ?? true,
    includeRequisitions: defaults.includeRequisitions ?? true,
    includeWip: defaults.includeWip ?? true,
  });
  const activeIds = new Set(warehouses.map((w) => w.id));
  const initialWh = (defaults.warehouseIds ?? []).filter((id) => activeIds.has(id));
  const [allStores, setAllStores] = useState(initialWh.length === 0);
  const [stores, setStores] = useState<number[]>(initialWh);
  const [notes, setNotes] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const horizonDays = Number(horizon);
  const horizonOk = Number.isInteger(horizonDays) && horizonDays >= 1 && horizonDays <= MRP_MAX_HORIZON_DAYS;
  const horizonEnd = horizonOk ? addDaysIso(today, horizonDays) : null;
  const project = projects.find((p) => String(p.id) === projectId) ?? null;
  const noProject = !project;
  const noStores = !allStores && stores.length === 0;
  const invalid = noProject || !horizonOk || noStores;
  const showErr = (cond: boolean) => submitted && cond;

  async function submit() {
    setSubmitted(true);
    setError(null);
    if (invalid || !project) return;
    setBusy(true);
    try {
      const res = await fetch("/api/mrp-runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          horizonDays,
          includeSalesOrders: true,
          includeMinStock: false,
          includeForecast: false,
          ...flags,
          warehouseIds: allStores ? null : stores,
          notes: notes.trim() || null,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: number; error?: string };
      if (!res.ok || !json.id) {
        setError(json.error ?? "The run could not be calculated");
        setBusy(false);
        return;
      }
      router.push(`/mrp/${json.id}`);
      router.refresh();
    } catch {
      setError("Network error — the run was not calculated");
      setBusy(false);
    }
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      noValidate
    >
      {defaults.fromNumber && (
        <p className="rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-800 ring-1 ring-indigo-100">
          Parameters copied from {defaults.fromNumber}. The new run recalculates everything from today&apos;s stock and orders.
        </p>
      )}

      <Card title="Project and horizon">
        <div className="grid gap-4 p-4 sm:grid-cols-3">
          <Field label="Project" className="sm:col-span-2" hint={project ? (project.salesOrder ? `Sales order ${project.salesOrder}` : "No sales order — its work orders and material requirements are planned") : undefined}>
            <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-invalid={showErr(noProject) || undefined}>
              <option value="">Select a project…</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.code} — {p.name}{p.status === "ON_HOLD" ? " (on hold)" : ""}</option>
              ))}
            </Select>
            {showErr(noProject) && <p className="mt-1 text-xs text-rose-600">Select the project to plan.</p>}
          </Field>
          <Field label="Horizon (days)" hint={horizonEnd ? `Demand due up to ${horizonEnd}` : undefined}>
            <Input
              type="number"
              min={1}
              max={MRP_MAX_HORIZON_DAYS}
              step={1}
              inputMode="numeric"
              value={horizon}
              onChange={(e) => setHorizon(e.target.value)}
              aria-invalid={showErr(!horizonOk) || undefined}
            />
            {showErr(!horizonOk) && <p className="mt-1 text-xs text-rose-600">Enter 1 to {MRP_MAX_HORIZON_DAYS} days.</p>}
          </Field>
          <p className="flex items-start gap-2 text-sm text-slate-500 sm:col-span-3">
            <FolderKanban className="mt-0.5 h-4 w-4 shrink-0 text-violet-600" aria-hidden />
            <span>
              Demand: the project&apos;s open sales order (due on its delivery date), its open work orders and its material-requirement shortages.
              Stock the project holds covers it; stock reserved for other demand is not counted. Min stock and forecasts are company-wide and stay out.
            </span>
          </p>
        </div>
      </Card>

      <Card title="Supply">
        <fieldset className="relative space-y-3 p-4">
          <legend className="sr-only">Supply sources</legend>
          <p className="text-xs text-slate-500">Free stock in the counted stores is always netted.</p>
          {SUPPLY.map((s) => (
            <label key={s.key} className="flex cursor-pointer items-start gap-3">
              <input type="checkbox" className="mt-1 h-4 w-4 accent-indigo-600" checked={flags[s.key]} onChange={() => setFlags((f) => ({ ...f, [s.key]: !f[s.key] }))} />
              <span>
                <span className="block text-sm font-medium text-slate-800">{s.label}</span>
                <span className="block text-xs text-slate-500">{s.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
      </Card>

      <Card title="Stores to count">
        <div className="space-y-3 p-4">
          <label className="flex cursor-pointer items-center gap-3 text-sm">
            <input type="checkbox" className="h-4 w-4 accent-indigo-600" checked={allStores} onChange={() => setAllStores((v) => !v)} />
            <span className="font-medium text-slate-800">All available stores</span>
          </label>
          {!allStores && (
            <div className="flex flex-wrap gap-2" role="group" aria-label="Stores">
              {warehouses.map((w) => {
                const on = stores.includes(w.id);
                return (
                  <button
                    key={w.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setStores((s) => (on ? s.filter((x) => x !== w.id) : [...s, w.id]))}
                    className={`rounded-full px-3 py-1 text-xs font-medium ring-1 ${on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-300 hover:bg-slate-50"}`}
                  >
                    {w.code} · {w.name}
                  </button>
                );
              })}
            </div>
          )}
          {showErr(noStores) && <p className="text-xs text-rose-600">Select at least one store, or count all stores.</p>}
        </div>
      </Card>

      <Card title="Notes">
        <div className="p-4">
          <Textarea rows={2} maxLength={1000} placeholder="Why this run (e.g. material check before the project kick-off)" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
      </Card>

      {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" onClick={() => router.push("/mrp")} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy || projects.length === 0}>
          <Play className="h-4 w-4" aria-hidden /> {busy ? "Calculating…" : "Plan the project"}
        </Button>
      </div>
    </form>
  );
}
