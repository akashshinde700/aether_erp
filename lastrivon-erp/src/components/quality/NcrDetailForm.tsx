"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LockOpen, Play, RefreshCcw, Save, ShieldCheck, Trash2 } from "lucide-react";
import { Button, Field, Input, Textarea, cn } from "@/components/ui";
import { ncrCloseBlockers } from "@/lib/qualityTemplates";
import { NcrFields, bodyOf, draftErrors, draftOf, type NcrOptions } from "./NcrDialog";

export type NcrRecord = {
  id: number; number: string; status: string; source: string | null; itemId: number | null; partyId: number | null; jobcardId: number | null;
  checkId: number | null; description: string; defectType: string | null; qty: number; disposition: string | null; rootCause: string | null;
  correctiveAction: string | null; preventiveAction: string | null; costImpact: number | null; ownerId: number | null;
};

/** NCR investigation form (CAPA) with the status actions the user may take. */
export function NcrDetailForm({ ncr, options, me, canWrite, canClose, canManage }: {
  ncr: NcrRecord; options: NcrOptions; me: number; canWrite: boolean; canClose: boolean; canManage: boolean;
}) {
  const router = useRouter();
  const closed = ncr.status === "CLOSED";
  const editable = canWrite && !closed;
  const [draft, setDraft] = useState(() => draftOf(ncr, me));
  const [dirty, setDirty] = useState(false);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const errors = draftErrors(draft, options);
  const shown = tried ? errors : {};
  const blockers = ncrCloseBlockers({ disposition: draft.disposition, rootCause: draft.rootCause, correctiveAction: draft.correctiveAction });
  const set = (patch: Partial<typeof draft>) => { setDraft((d) => ({ ...d, ...patch })); setDirty(true); setNotice(""); };

  async function call(path: string, method: "POST" | "PUT" | "DELETE", body?: Record<string, unknown>) {
    const res = await fetch(`/api/quality-ncrs/${ncr.id}${path}`, {
      method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed");
    return data;
  }
  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label); setError(""); setNotice("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy("");
    }
  }
  const valid = () => { setTried(true); return Object.keys(errors).length === 0; };

  const save = () => run("save", async () => {
    if (!valid()) throw new Error("Fix the highlighted fields first.");
    await call("", "PUT", bodyOf(draft, true));
    setDirty(false);
    setNotice("Saved.");
    router.refresh();
  });
  const start = () => run("start", async () => {
    if (dirty) {
      if (!valid()) throw new Error("Fix the highlighted fields first.");
      await call("", "PUT", bodyOf(draft, true));
    }
    await call("/start", "POST");
    setDirty(false);
    router.refresh();
  });
  const close = () => run("close", async () => {
    if (!valid()) throw new Error("Fix the highlighted fields first.");
    if (blockers.length) throw new Error(`Record ${blockers.join(", ")} before closing.`);
    if (!window.confirm(`Close ${ncr.number} with disposition "${draft.disposition.replace(/_/g, " ").toLowerCase()}"? Only a manager can reopen it.`)) return;
    if (dirty) await call("", "PUT", bodyOf(draft, true));
    await call("/close", "POST", bodyOf(draft, true));
    setDirty(false);
    router.refresh();
  });
  const reopen = () => run("reopen", async () => {
    const reason = window.prompt(`Why reopen ${ncr.number}? (at least 5 characters)`) ?? "";
    if (!reason.trim()) return;
    await call("/reopen", "POST", { reason: reason.trim() });
    router.refresh();
  });
  const remove = () => run("delete", async () => {
    if (!window.confirm(`Delete ${ncr.number}? Use this only for an NCR raised in error.`)) return;
    await call("", "DELETE");
    router.push("/quality-templates/ncr");
    router.refresh();
  });

  return (
    <div className="space-y-4">
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h3 className="mb-3 text-sm font-semibold text-slate-800">Non-conformance</h3>
        <NcrFields draft={draft} set={set} options={options} errors={shown} disabled={!editable} />
      </div>
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-800">Investigation and corrective action (CAPA)</h3>
          {!closed && blockers.length > 0 && <span className="text-[11px] text-amber-700">To close: record {blockers.join(", ")}</span>}
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Root cause *">
            <Textarea value={draft.rootCause} rows={3} maxLength={4000} disabled={!editable} onChange={(e) => set({ rootCause: e.target.value })}
              placeholder="Why it happened (5-why / fishbone summary)" className={cn(tried && !draft.rootCause.trim() && busy === "close" && "ring-rose-400!")} />
          </Field>
          <Field label="Corrective action *">
            <Textarea value={draft.correctiveAction} rows={3} maxLength={4000} disabled={!editable} onChange={(e) => set({ correctiveAction: e.target.value })}
              placeholder="What was done with this lot and to remove the cause" />
          </Field>
          <Field label="Preventive action">
            <Textarea value={draft.preventiveAction} rows={2} maxLength={4000} disabled={!editable} onChange={(e) => set({ preventiveAction: e.target.value })}
              placeholder="What stops it happening elsewhere (fixture, poka-yoke, training, supplier audit)" />
          </Field>
          <Field label="Cost impact (₹)" hint={shown.costImpact}>
            <Input type="number" min={0} step="any" value={draft.costImpact} disabled={!editable} onChange={(e) => set({ costImpact: e.target.value })}
              placeholder="Scrap, rework hours, freight" className={cn(shown.costImpact && "ring-rose-400!")} />
          </Field>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {error && <span className="mr-auto text-sm text-rose-600" role="alert">{error}</span>}
        {!error && notice && <span className="mr-auto text-sm text-emerald-700">{notice}</span>}
        {!error && !notice && dirty && <span className="mr-auto text-xs text-amber-600">Unsaved changes</span>}
        {canManage && ncr.status === "OPEN" && (
          <Button variant="ghost" onClick={remove} disabled={!!busy}><Trash2 className="h-3.5 w-3.5" />Delete</Button>
        )}
        {editable && (
          <Button variant="secondary" onClick={save} disabled={!!busy || !dirty}>{busy === "save" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}Save</Button>
        )}
        {editable && ncr.status === "OPEN" && (
          <Button variant="primary" onClick={start} disabled={!!busy}>{busy === "start" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}Start investigation</Button>
        )}
        {editable && canClose && (
          <Button variant="success" onClick={close} disabled={!!busy || blockers.length > 0} title={blockers.length ? `Record ${blockers.join(", ")} first` : undefined}>
            {busy === "close" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}Close NCR
          </Button>
        )}
        {closed && canManage && (
          <Button variant="secondary" onClick={reopen} disabled={!!busy}>{busy === "reopen" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <LockOpen className="h-3.5 w-3.5" />}Reopen</Button>
        )}
      </div>
    </div>
  );
}
