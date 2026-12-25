"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Select } from "@/components/ui";
import { CONTROL_FLAGS, type ControlFlag } from "@/lib/controlsMeta";
import { FLAG_GROUPS, FLAG_INFO, MONTHS, VALUE_INFO, flagsOfGroup, type ControlValueKey, type FlagGroup } from "./meta";

export type WorkflowState = Record<ControlFlag, boolean> & {
  poApprovalLimit: number | null;
  matchRateTolerancePct: number;
  productionTolerancePct: number;
  overheadPct: number;
  fyStartMonth: number;
};

type Draft = Record<ControlFlag, boolean> & Record<ControlValueKey, string>;

function toDraft(s: WorkflowState): Draft {
  const flags = Object.fromEntries(CONTROL_FLAGS.map((f) => [f, s[f]])) as Record<ControlFlag, boolean>;
  return {
    ...flags,
    poApprovalLimit: s.poApprovalLimit === null ? "" : String(s.poApprovalLimit),
    matchRateTolerancePct: String(s.matchRateTolerancePct),
    productionTolerancePct: String(s.productionTolerancePct),
    overheadPct: String(s.overheadPct),
    fyStartMonth: String(s.fyStartMonth),
  };
}

const VALUE_KEYS = Object.keys(VALUE_INFO) as ControlValueKey[];

/** Inline validation, mirroring PUT /controls. */
function valueError(key: ControlValueKey, raw: string): string | null {
  const info = VALUE_INFO[key];
  const v = raw.trim();
  if (v === "") return key === "poApprovalLimit" ? null : "Required";
  const n = Number(v);
  if (!Number.isFinite(n)) return "Enter a number";
  if (key === "fyStartMonth" && !Number.isInteger(n)) return "Pick a month";
  if (n < info.min) return `At least ${info.min}`;
  if (info.max !== null && n > info.max) return `At most ${info.max}`;
  return null;
}

function valuesOfGroup(group: FlagGroup): ControlValueKey[] {
  return VALUE_KEYS.filter((k) => VALUE_INFO[k].group === group);
}

/** settings/workflow: the Company gates grouped by area. Read-only unless `canEdit` (ADMIN). */
export function WorkflowControlsForm({ initial, canEdit }: { initial: WorkflowState; canEdit: boolean }) {
  const router = useRouter();
  const [saved, setSaved] = useState<Draft>(() => toDraft(initial));
  const [draft, setDraft] = useState<Draft>(() => toDraft(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const changedFlags = CONTROL_FLAGS.filter((f) => draft[f] !== saved[f]);
  const changedValues = VALUE_KEYS.filter((k) => draft[k].trim() !== saved[k].trim());
  const dirty = changedFlags.length + changedValues.length > 0;
  const errors = useMemo(() => Object.fromEntries(VALUE_KEYS.map((k) => [k, valueError(k, draft[k])])) as Record<ControlValueKey, string | null>, [draft]);
  const invalid = VALUE_KEYS.some((k) => errors[k]);
  const onCount = CONTROL_FLAGS.filter((f) => saved[f]).length;

  function toggle(flag: ControlFlag) {
    if (!canEdit) return;
    setNotice("");
    setDraft((d) => ({ ...d, [flag]: !d[flag] }));
  }

  async function save() {
    if (!dirty || invalid) return;
    const turnedOn = changedFlags.filter((f) => draft[f]).map((f) => `• ${FLAG_INFO[f].label}`);
    const turnedOff = changedFlags.filter((f) => !draft[f]).map((f) => `• ${FLAG_INFO[f].label}`);
    const lines = [
      turnedOn.length ? `Turn ON (new documents are checked at once):\n${turnedOn.join("\n")}` : "",
      turnedOff.length ? `Turn OFF:\n${turnedOff.join("\n")}` : "",
      changedValues.length ? `Change: ${changedValues.map((k) => VALUE_INFO[k].label).join(", ")}` : "",
    ].filter(Boolean);
    if (!window.confirm(`Save these workflow changes?\n\n${lines.join("\n\n")}`)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const body: Record<string, unknown> = {};
      for (const f of changedFlags) body[f] = draft[f];
      for (const k of changedValues) body[k] = draft[k].trim() === "" ? null : Number(draft[k]);
      const res = await fetch("/api/controls", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
      const next = toDraft(data as WorkflowState);
      setSaved(next);
      setDraft(next);
      setNotice(data.changed?.length ? `Saved ${data.changed.length} change${data.changed.length === 1 ? "" : "s"}.` : "Nothing changed.");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
        <p className="text-sm text-slate-600">
          <span className="font-semibold text-slate-800">{onCount}</span> of {CONTROL_FLAGS.length} gates are on. Every gate is off by default; with a gate off the
          documents behave exactly as before.
        </p>
        {canEdit ? (
          <div className="flex items-center gap-2">
            {dirty && <span className="text-xs text-amber-700">{changedFlags.length + changedValues.length} unsaved change{changedFlags.length + changedValues.length === 1 ? "" : "s"}</span>}
            <Button variant="secondary" size="sm" disabled={!dirty || busy} onClick={() => { setDraft(saved); setError(""); setNotice(""); }}>Discard</Button>
            <Button size="sm" disabled={!dirty || invalid || busy} onClick={save}>{busy ? "Saving…" : "Save controls"}</Button>
          </div>
        ) : (
          <span className="text-xs text-slate-500">Read-only: only an Admin can change the workflow controls.</span>
        )}
      </div>
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
      {notice && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700 ring-1 ring-emerald-200" role="status">{notice}</p>}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {FLAG_GROUPS.map((group) => {
          const flags = flagsOfGroup(group);
          const values = valuesOfGroup(group);
          if (!flags.length && !values.length) return null;
          return (
            <section key={group} className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-labelledby={`grp-${group}`}>
              <h2 id={`grp-${group}`} className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">{group}</h2>
              <ul className="divide-y divide-slate-100">
                {flags.map((flag) => {
                  const info = FLAG_INFO[flag];
                  const on = draft[flag];
                  const parentOff = info.dependsOn ? !draft[info.dependsOn] : false;
                  const changed = draft[flag] !== saved[flag];
                  return (
                    <li key={flag} className="flex items-start gap-3 px-4 py-3">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={on}
                        aria-label={info.label}
                        disabled={!canEdit || busy}
                        onClick={() => toggle(flag)}
                        data-testid={`flag-${flag}`}
                        className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:cursor-not-allowed ${on ? "bg-indigo-600" : "bg-slate-300"} ${!canEdit ? "opacity-70" : ""}`}
                      >
                        <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${on ? "translate-x-4" : "translate-x-0.5"}`} />
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-slate-800">{info.label}</span>
                          <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase ${on ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200" : "bg-slate-100 text-slate-500"}`}>{on ? "On" : "Off"}</span>
                          {changed && <span className="text-[10px] font-medium text-amber-700">unsaved</span>}
                        </div>
                        <p className="mt-0.5 text-xs leading-5 text-slate-500">{info.blocks}</p>
                        {info.dependsOn && (
                          <p className={`mt-0.5 text-[11px] ${parentOff && on ? "text-amber-700" : "text-slate-400"}`}>
                            Checked when a work order is released; releasing is mandatory only while “{FLAG_INFO[info.dependsOn].label}” is on
                            {parentOff && on ? " — it is off now, so only work orders released by choice are checked" : ""}.
                          </p>
                        )}
                      </div>
                    </li>
                  );
                })}
                {values.map((key) => {
                  const info = VALUE_INFO[key];
                  const err = errors[key];
                  const id = `val-${key}`;
                  return (
                    <li key={key} className="px-4 py-3">
                      <label htmlFor={id} className="block text-sm font-medium text-slate-800">{info.label}</label>
                      <div className="mt-1 max-w-xs">
                        {key === "fyStartMonth" ? (
                          <Select id={id} value={draft[key]} disabled={!canEdit || busy} onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}>
                            {MONTHS.map((m, i) => <option key={m} value={String(i + 1)}>{m}</option>)}
                          </Select>
                        ) : (
                          <Input id={id} type="number" inputMode="decimal" step="any" min={info.min} max={info.max ?? undefined}
                            placeholder={key === "poApprovalLimit" ? "No company limit" : undefined}
                            value={draft[key]} disabled={!canEdit || busy} aria-invalid={!!err}
                            onChange={(e) => { setNotice(""); setDraft((d) => ({ ...d, [key]: e.target.value })); }} />
                        )}
                      </div>
                      {err ? <p className="mt-1 text-[11px] text-rose-600">{err}</p> : <p className="mt-1 text-[11px] text-slate-400">{info.hint}</p>}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}
