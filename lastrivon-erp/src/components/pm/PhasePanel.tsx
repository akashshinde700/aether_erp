"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Milestone, Pencil, Plus, Trash2 } from "lucide-react";
import { Badge, Button, Field, Input, Textarea } from "@/components/ui";
import { fmtDate } from "@/lib/format";
import { PHASE_ACTIONS, PHASE_STATUS_LABEL, phaseActionsFor, progressBasisLabel, type PhaseAction, type PhaseStatusKey, type ProgressBasis } from "@/lib/pm";
import { ConfirmDialog, Modal, Note } from "./Modal";
import { ProgressBar } from "./BudgetBars";
import { errorText, parseNumber, sendJson } from "./api";

export type PhaseRow = {
  id: number; name: string; description: string | null; sequence: number; status: string;
  startDate: string | null; endDate: string | null; progressPct: number | null; progress: number; basis: ProgressBasis;
  taskCount: number; doneCount: number; plannedHours: number; late: boolean;
};

type Draft = { id?: number; name: string; description: string; startDate: string; endDate: string; progressPct: string; sequence: string };
const empty: Draft = { name: "", description: "", startDate: "", endDate: "", progressPct: "", sequence: "" };

/** Phases of a project: progress (derived from tasks, or set manually), dates, start / complete / reopen. */
export function PhasePanel({ projectId, phases, canManage, projectOpen }: {
  projectId: number; phases: PhaseRow[]; canManage: boolean; projectOpen: boolean;
}) {
  const router = useRouter();
  const editable = canManage && projectOpen;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirm, setConfirm] = useState<{ phase: PhaseRow; action: PhaseAction | "delete" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const draftErrors = draft ? {
    name: draft.name.trim().length < 2 ? "Give the phase a name" : null,
    endDate: draft.startDate && draft.endDate && draft.endDate < draft.startDate ? "The phase can't end before it starts" : null,
    progressPct: (() => {
      const v = parseNumber(draft.progressPct);
      return v !== null && (Number.isNaN(v) || v < 0 || v > 100) ? "0 to 100" : null;
    })(),
  } : null;

  async function save() {
    if (!draft || !draftErrors || Object.values(draftErrors).some(Boolean)) return;
    setBusy(true);
    setError(null);
    const body = {
      projectId, name: draft.name.trim(), description: draft.description.trim(),
      startDate: draft.startDate || null, endDate: draft.endDate || null,
      progressPct: draft.progressPct.trim() === "" ? null : parseNumber(draft.progressPct),
      ...(draft.sequence.trim() ? { sequence: parseNumber(draft.sequence) } : {}),
    };
    try {
      if (draft.id) await sendJson(`/api/pm-phases/${draft.id}`, body, "PUT");
      else await sendJson("/api/pm-phases", body);
      setDraft(null);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not save the phase"));
    } finally {
      setBusy(false);
    }
  }

  async function runConfirm() {
    if (!confirm) return;
    setBusy(true);
    setError(null);
    try {
      if (confirm.action === "delete") await sendJson(`/api/pm-phases/${confirm.phase.id}`, {}, "DELETE");
      else await sendJson(`/api/pm-phases/${confirm.phase.id}/${confirm.action}`, {});
      setConfirm(null);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "The action failed"));
    } finally {
      setBusy(false);
    }
  }

  const edit = (p: PhaseRow) => {
    setError(null);
    setDraft({
      id: p.id, name: p.name, description: p.description ?? "", startDate: p.startDate ?? "", endDate: p.endDate ?? "",
      progressPct: p.progressPct === null ? "" : String(p.progressPct), sequence: String(p.sequence),
    });
  };

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-500">Progress comes from the planned hours of done tasks (or the share of done tasks) unless you set it manually.</p>
        {editable && (
          <Button size="sm" onClick={() => { setError(null); setDraft({ ...empty }); }}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add phase
          </Button>
        )}
      </div>
      {phases.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 p-6 text-center">
          <Milestone className="mx-auto h-6 w-6 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No phases yet</p>
          <p className="mt-0.5 text-xs text-slate-500">Split the work into phases such as design, procurement, machining, assembly and dispatch.</p>
          {editable && <div className="mt-3"><Button size="sm" onClick={() => setDraft({ ...empty })}><Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add the first phase</Button></div>}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2">Phase</th>
                <th className="px-2 py-2">Planned</th>
                <th className="px-2 py-2">Status</th>
                <th className="w-48 px-2 py-2">Progress</th>
                <th className="px-2 py-2 text-right">Tasks</th>
                {editable && <th className="px-2 py-2 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {phases.map((p, i) => (
                <tr key={p.id} className="border-b border-slate-100 align-top">
                  <td className="px-2 py-2">
                    <div className="font-medium text-slate-800">{i + 1}. {p.name}</div>
                    {p.description && <div className="mt-0.5 max-w-md text-xs text-slate-500">{p.description}</div>}
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 text-xs text-slate-600">
                    {p.startDate || p.endDate ? `${fmtDate(p.startDate)} – ${fmtDate(p.endDate)}` : "—"}
                    {p.late && <div className="mt-0.5 font-medium text-rose-600">Past its end date</div>}
                  </td>
                  <td className="px-2 py-2"><Badge status={p.status} label={PHASE_STATUS_LABEL[p.status as PhaseStatusKey]} /></td>
                  <td className="px-2 py-2">
                    <ProgressBar pct={p.progress} tone={p.status === "COMPLETED" ? "emerald" : p.late ? "rose" : "indigo"} />
                    <div className="mt-0.5 text-[11px] text-slate-500">{progressBasisLabel(p.basis)}</div>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 text-right text-xs tabular-nums text-slate-600">
                    {p.doneCount}/{p.taskCount} done
                    {p.plannedHours > 0 && <div className="text-slate-400">{p.plannedHours} h planned</div>}
                  </td>
                  {editable && (
                    <td className="px-2 py-2">
                      <div className="flex flex-wrap justify-end gap-1">
                        {phaseActionsFor(p.status).map((a) => (
                          <Button key={a} size="sm" variant={a === "complete" ? "success" : "secondary"} onClick={() => { setError(null); setConfirm({ phase: p, action: a }); }}>
                            {PHASE_ACTIONS[a].label.replace(" phase", "")}
                          </Button>
                        ))}
                        <Button size="sm" variant="ghost" onClick={() => edit(p)} title="Edit phase" className="relative"><Pencil className="h-3.5 w-3.5" aria-hidden="true" /><span className="sr-only">Edit {p.name}</span></Button>
                        <Button size="sm" variant="ghost" onClick={() => { setError(null); setConfirm({ phase: p, action: "delete" }); }} title="Delete phase" className="relative">
                          <Trash2 className="h-3.5 w-3.5 text-rose-600" aria-hidden="true" /><span className="sr-only">Delete {p.name}</span>
                        </Button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {draft && draftErrors && (
        <Modal open title={draft.id ? `Edit phase — ${draft.name || "phase"}` : "Add phase"} onClose={() => !busy && setDraft(null)} busy={busy}
          footer={
            <>
              <Button variant="secondary" onClick={() => setDraft(null)} disabled={busy}>Cancel</Button>
              <Button onClick={save} disabled={busy || Object.values(draftErrors).some(Boolean)}>{busy ? "Saving…" : "Save phase"}</Button>
            </>
          }>
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <Field label="Phase name *">
              <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} maxLength={120} placeholder="e.g. Machining" />
            </Field>
            {draftErrors.name && draft.name.length > 0 && <p className="text-xs text-rose-600">{draftErrors.name}</p>}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Planned start"><Input type="date" value={draft.startDate} onChange={(e) => setDraft({ ...draft, startDate: e.target.value })} /></Field>
              <Field label="Planned end"><Input type="date" value={draft.endDate} min={draft.startDate || undefined} onChange={(e) => setDraft({ ...draft, endDate: e.target.value })} /></Field>
            </div>
            {draftErrors.endDate && <p className="text-xs text-rose-600">{draftErrors.endDate}</p>}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Manual progress %" hint="Leave empty to derive it from the tasks">
                <Input inputMode="numeric" value={draft.progressPct} onChange={(e) => setDraft({ ...draft, progressPct: e.target.value })} placeholder="auto" />
              </Field>
              <Field label="Order" hint="Lower comes first">
                <Input inputMode="numeric" value={draft.sequence} onChange={(e) => setDraft({ ...draft, sequence: e.target.value })} placeholder="auto" />
              </Field>
            </div>
            {draftErrors.progressPct && <p className="text-xs text-rose-600">Progress must be {draftErrors.progressPct}</p>}
            <Field label="Description"><Textarea rows={2} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} maxLength={2000} /></Field>
            {error && <Note tone="error">{error}</Note>}
            <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
          </form>
        </Modal>
      )}

      {confirm && (
        <ConfirmDialog open
          title={confirm.action === "delete" ? `Delete phase "${confirm.phase.name}"?` : `${PHASE_ACTIONS[confirm.action].label} "${confirm.phase.name}"?`}
          message={confirm.action === "delete"
            ? "Only a phase without tasks and booked hours can be deleted."
            : confirm.action === "complete" ? "All tasks of the phase must be done or cancelled." : "The phase status changes; tasks stay as they are."}
          confirmLabel={confirm.action === "delete" ? "Delete phase" : PHASE_ACTIONS[confirm.action].label}
          tone={confirm.action === "delete" ? "danger" : confirm.action === "complete" ? "success" : "primary"}
          busy={busy} error={error} onConfirm={runConfirm} onClose={() => !busy && setConfirm(null)} />
      )}
    </div>
  );
}
