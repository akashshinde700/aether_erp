"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle, Pencil, Plus } from "lucide-react";
import { Button, Field, Input, Textarea } from "@/components/ui";

export type SectionFormValues = {
  id?: number;
  code: string;
  name: string;
  natureOfPayment: string;
  rateIndividual: string;
  rateOthers: string;
  rateNoPan: string;
  thresholdSingle: string;
  thresholdAnnual: string;
  isActive: boolean;
  notes: string;
  /** Used sections keep their code. */
  codeLocked?: boolean;
};

const EMPTY: SectionFormValues = {
  code: "", name: "", natureOfPayment: "", rateIndividual: "", rateOthers: "", rateNoPan: "20",
  thresholdSingle: "", thresholdAnnual: "", isActive: true, notes: "",
};

/** New / edit TDS section dialog. */
export function SectionForm({ initial }: { initial?: SectionFormValues }) {
  const router = useRouter();
  const editing = !!initial?.id;
  const [open, setOpen] = useState(false);
  const [v, setV] = useState<SectionFormValues>(initial ?? EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = <K extends keyof SectionFormValues>(k: K, value: SectionFormValues[K]) => setV((s) => ({ ...s, [k]: value }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = {
        ...(editing && v.codeLocked ? {} : { code: v.code }),
        name: v.name,
        natureOfPayment: v.natureOfPayment,
        rateIndividual: v.rateIndividual,
        rateOthers: v.rateOthers,
        rateNoPan: v.rateNoPan,
        thresholdSingle: v.thresholdSingle === "" ? null : v.thresholdSingle,
        thresholdAnnual: v.thresholdAnnual === "" ? null : v.thresholdAnnual,
        isActive: v.isActive,
        notes: v.notes,
      };
      const res = await fetch(editing ? `/api/tds/sections/${initial?.id}` : "/api/tds/sections", {
        method: editing ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save the section");
      setOpen(false);
      if (!editing) setV(EMPTY);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the section");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {editing ? (
        <Button size="sm" variant="ghost" onClick={() => { setV(initial ?? EMPTY); setError(""); setOpen(true); }} title={`Edit ${initial?.code}`}>
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Edit
        </Button>
      ) : (
        <Button onClick={() => { setError(""); setOpen(true); }}>
          <Plus className="h-4 w-4" aria-hidden="true" /> New section
        </Button>
      )}
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={(e) => e.target === e.currentTarget && !busy && setOpen(false)}>
          <form onSubmit={submit} className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-2xl" aria-label={editing ? `Edit section ${initial?.code}` : "New TDS section"}>
            <h3 className="mb-4 text-base font-semibold text-slate-900">{editing ? `Edit section ${initial?.code}` : "New TDS section"}</h3>
            {error && <p className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Section code" hint={v.codeLocked ? "Used by deductions: the code cannot change" : "e.g. 194C, 194J(b)"}>
                <Input value={v.code} onChange={(e) => set("code", e.target.value)} required maxLength={20} disabled={v.codeLocked} />
              </Field>
              <Field label="Name">
                <Input value={v.name} onChange={(e) => set("name", e.target.value)} required maxLength={120} />
              </Field>
              <Field label="Nature of payment" className="sm:col-span-2" hint="Mention 'purchase of goods' to tax only the amount above the annual limit (as 194Q).">
                <Input value={v.natureOfPayment} onChange={(e) => set("natureOfPayment", e.target.value)} maxLength={300} />
              </Field>
              <Field label="Rate for individuals / HUF (%)">
                <Input type="number" step="any" min={0} max={100} value={v.rateIndividual} onChange={(e) => set("rateIndividual", e.target.value)} required />
              </Field>
              <Field label="Rate for companies, firms, others (%)">
                <Input type="number" step="any" min={0} max={100} value={v.rateOthers} onChange={(e) => set("rateOthers", e.target.value)} required />
              </Field>
              <Field label="Rate without a valid PAN (%)" hint="s.206AA: this rate or twice the normal rate, whichever is higher">
                <Input type="number" step="any" min={0} max={100} value={v.rateNoPan} onChange={(e) => set("rateNoPan", e.target.value)} required />
              </Field>
              <Field label="Single-bill threshold (₹)" hint="Empty = none. Per month for rent.">
                <Input type="number" step="any" min={0} value={v.thresholdSingle} onChange={(e) => set("thresholdSingle", e.target.value)} />
              </Field>
              <Field label="Annual threshold (₹)" hint="Per party per financial year. Empty = none.">
                <Input type="number" step="any" min={0} value={v.thresholdAnnual} onChange={(e) => set("thresholdAnnual", e.target.value)} />
              </Field>
              <label className="flex items-center gap-2 self-end pb-2 text-sm text-slate-700">
                <input type="checkbox" checked={v.isActive} onChange={(e) => set("isActive", e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
                Active (offered when deducting)
              </label>
              <Field label="Notes" className="sm:col-span-2">
                <Textarea value={v.notes} onChange={(e) => set("notes", e.target.value)} rows={2} maxLength={1000} />
              </Field>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
              <Button type="submit" disabled={busy}>
                {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                {editing ? "Save section" : "Add section"}
              </Button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
