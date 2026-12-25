"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { FileWarning, RefreshCcw, X } from "lucide-react";
import { Button, Field, Input, Select, Textarea, cn } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { DEFECT_TYPES, NCR_DISPOSITIONS, NCR_DISPOSITION_LABELS, NCR_SOURCES, NCR_SOURCE_LABELS } from "@/lib/qualityTemplates";

export type NcrOptions = {
  items: { value: number; label: string; sub?: string }[];
  parties: { value: number; label: string; sub?: string; type: string }[];
  jobcards: { value: number; label: string; sub?: string }[];
  users: { value: number; label: string; sub?: string }[];
};

export type NcrDraft = {
  source: string; itemId: string; partyId: string; jobcardId: string; qty: string; defectType: string; description: string; ownerId: string;
  disposition: string; rootCause: string; correctiveAction: string; preventiveAction: string; costImpact: string;
};

export type NcrPrefill = {
  checkId?: number | null; checkNumber?: string | null; itemId?: number | null; partyId?: number | null; jobcardId?: number | null;
  source?: string | null; qty?: number | null; defectType?: string | null; description?: string | null;
};

const s = (v: number | string | null | undefined) => (v === null || v === undefined ? "" : String(v));

export function draftOf(p: NcrPrefill & { disposition?: string | null; rootCause?: string | null; correctiveAction?: string | null; preventiveAction?: string | null; costImpact?: number | null; ownerId?: number | null }, me: number): NcrDraft {
  return {
    source: s(p.source), itemId: s(p.itemId), partyId: s(p.partyId), jobcardId: s(p.jobcardId), qty: s(p.qty ?? 0), defectType: s(p.defectType),
    description: s(p.description), ownerId: s(p.ownerId ?? me), disposition: s(p.disposition), rootCause: s(p.rootCause),
    correctiveAction: s(p.correctiveAction), preventiveAction: s(p.preventiveAction), costImpact: s(p.costImpact),
  };
}

/** Problems with a draft before it is sent (the server re-checks everything). */
export function draftErrors(d: NcrDraft, options: NcrOptions): Record<string, string> {
  const e: Record<string, string> = {};
  if (!d.description.trim()) e.description = "Describe the non-conformance";
  const qty = Number(d.qty || 0);
  if (!Number.isFinite(qty) || qty < 0) e.qty = "Quantity must be zero or more";
  if (d.costImpact.trim()) {
    const c = Number(d.costImpact);
    if (!Number.isFinite(c) || c < 0) e.costImpact = "Cost must be zero or more";
  }
  if (d.disposition === "RETURN_TO_VENDOR") {
    const party = options.parties.find((p) => String(p.value) === d.partyId);
    if (!party) e.partyId = "Return to vendor needs the supplier";
    else if (party.type === "CUSTOMER") e.partyId = `${party.label} is a customer — pick the supplier`;
  }
  return e;
}

export function bodyOf(d: NcrDraft, capa: boolean): Record<string, unknown> {
  const id = (v: string) => (v ? Number(v) : null);
  return {
    source: d.source || null, itemId: id(d.itemId), partyId: id(d.partyId), jobcardId: id(d.jobcardId), qty: Number(d.qty || 0),
    defectType: d.defectType || null, description: d.description.trim(), ownerId: id(d.ownerId), disposition: d.disposition || null,
    ...(capa ? {
      rootCause: d.rootCause.trim() || null, correctiveAction: d.correctiveAction.trim() || null, preventiveAction: d.preventiveAction.trim() || null,
      costImpact: d.costImpact.trim() ? Number(d.costImpact) : null,
    } : {}),
  };
}

/** The NCR header fields (what, where, how many, who owns it). */
export function NcrFields({ draft, set, options, errors, disabled }: {
  draft: NcrDraft; set: (patch: Partial<NcrDraft>) => void; options: NcrOptions; errors: Record<string, string>; disabled?: boolean;
}) {
  const ring = (k: string) => (errors[k] ? "ring-rose-400!" : undefined);
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <Field label="Source">
        <Select value={draft.source} disabled={disabled} onChange={(e) => set({ source: e.target.value })}>
          <option value="">Not specified</option>
          {NCR_SOURCES.map((x) => <option key={x} value={x}>{NCR_SOURCE_LABELS[x]}</option>)}
        </Select>
      </Field>
      <Field label="Item">
        <SearchSelect value={draft.itemId} disabled={disabled} onChange={(v) => set({ itemId: v })} options={options.items} label="Item" placeholder="No item" />
      </Field>
      <Field label="Supplier / customer" hint={errors.partyId}>
        <SearchSelect value={draft.partyId} disabled={disabled} onChange={(v) => set({ partyId: v })} options={options.parties} label="Party" placeholder="No party" className={ring("partyId")} />
      </Field>
      <Field label="Jobcard">
        <SearchSelect value={draft.jobcardId} disabled={disabled} onChange={(v) => set({ jobcardId: v })} options={options.jobcards} label="Jobcard" placeholder="No jobcard" />
      </Field>
      <Field label="Non-conforming qty" hint={errors.qty}>
        <Input type="number" min={0} step="any" value={draft.qty} disabled={disabled} onChange={(e) => set({ qty: e.target.value })} className={ring("qty")} />
      </Field>
      <Field label="Defect type">
        <Select value={draft.defectType} disabled={disabled} onChange={(e) => set({ defectType: e.target.value })}>
          <option value="">Not classified</option>
          {DEFECT_TYPES.map((x) => <option key={x} value={x}>{x}</option>)}
          {draft.defectType && !(DEFECT_TYPES as readonly string[]).includes(draft.defectType) && <option value={draft.defectType}>{draft.defectType}</option>}
        </Select>
      </Field>
      <Field label="Owner" hint="Leads the investigation and closes the NCR">
        <SearchSelect value={draft.ownerId} disabled={disabled} onChange={(v) => set({ ownerId: v })} options={options.users} label="Owner" allowEmpty={false} />
      </Field>
      <Field label="Disposition" className="sm:col-span-2">
        <Select value={draft.disposition} disabled={disabled} onChange={(e) => set({ disposition: e.target.value })}>
          <option value="">Not decided yet</option>
          {NCR_DISPOSITIONS.map((x) => <option key={x} value={x}>{NCR_DISPOSITION_LABELS[x]}</option>)}
        </Select>
      </Field>
      <Field label="What is wrong *" hint={errors.description} className="sm:col-span-2 lg:col-span-3">
        <Textarea value={draft.description} rows={3} maxLength={2000} disabled={disabled} onChange={(e) => set({ description: e.target.value })}
          placeholder="Observed defect, where it was found, how many pieces, evidence" className={ring("description")} />
      </Field>
    </div>
  );
}

/** "Raise NCR" button with a dialog, prefilled from an inspection or a jobcard. */
export function NcrDialog({ prefill, options, me, label = "Raise NCR", openInitially = false, variant = "primary" }: {
  prefill: NcrPrefill; options: NcrOptions; me: number; label?: string; openInitially?: boolean; variant?: "primary" | "danger" | "secondary";
}) {
  const router = useRouter();
  const [open, setOpen] = useState(openInitially);
  const [draft, setDraft] = useState<NcrDraft>(() => draftOf(prefill, me));
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);
  const errors = draftErrors(draft, options);
  const shown = tried ? errors : {};

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) setOpen(false); };
    window.addEventListener("keydown", onKey);
    dialogRef.current?.querySelector<HTMLElement>("textarea, select, input")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (Object.keys(errors).length) return;
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/quality-ncrs", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...bodyOf(draft, false), checkId: prefill.checkId ?? null }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not raise the NCR");
      router.push(`/quality-templates/ncr/${data.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not raise the NCR");
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant={variant} onClick={() => setOpen(true)}><FileWarning className="h-3.5 w-3.5" />{label}</Button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/40 p-4 sm:items-center" role="presentation"
          onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) setOpen(false); }}>
          <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="ncr-dialog-title" className="w-full max-w-3xl rounded-xl bg-white shadow-xl ring-1 ring-slate-200">
            <form onSubmit={submit} noValidate>
              <div className="flex items-start justify-between border-b border-slate-100 px-5 py-4">
                <div>
                  <h2 id="ncr-dialog-title" className="text-base font-semibold text-slate-900">Raise a non-conformance report</h2>
                  <p className="text-xs text-slate-500">{prefill.checkNumber ? `From inspection ${prefill.checkNumber} — details are prefilled; adjust as needed.` : "Record what is wrong; root cause and corrective action follow during the investigation."}</p>
                </div>
                <button type="button" onClick={() => setOpen(false)} disabled={busy} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label="Close"><X className="h-4 w-4" /></button>
              </div>
              <div className="px-5 py-4">
                <NcrFields draft={draft} set={(patch) => setDraft((d) => ({ ...d, ...patch }))} options={options} errors={shown} />
              </div>
              <div className={cn("flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 px-5 py-3")}>
                {error && <span className="mr-auto text-sm text-rose-600" role="alert">{error}</span>}
                <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
                <Button type="submit" disabled={busy}>{busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <FileWarning className="h-3.5 w-3.5" />}Raise NCR</Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
