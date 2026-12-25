"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { RefreshCcw } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";

export type RequirementFormData = {
  boms: {
    id: number; code: string; name: string; status: string; kind: string; projectId: number | null; finishedItemId: number;
    itemCode: string; itemName: string; uom: string | null;
  }[];
  jobcards: { id: number; number: string; itemId: number | null; description: string; remaining: number; projectId: number | null; bomId: number | null }[];
  projects: { id: number; code: string; name: string }[];
  warehouses: { id: number; code: string; name: string }[];
  canIndent: boolean;
  canSeeStock: boolean;
};

type PreviewLine = { itemId: number; itemCode: string; itemName: string; uom: string | null; requiredQty: number; freeQty: number | null; shortQty: number | null };

const fmt = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 3 });

/** Raise a MANUAL material requirement (POST /api/material-requirements) with a live BOM explosion preview. */
export function RequirementForm({ data, initial }: { data: RequirementFormData; initial: { bomId: string; qty: string; jobcardId: string; projectId: string } }) {
  const router = useRouter();
  const [bomId, setBomId] = useState(initial.bomId);
  const [qty, setQty] = useState(initial.qty);
  const [jobcardId, setJobcardId] = useState(initial.jobcardId);
  const [projectId, setProjectId] = useState(initial.projectId);
  const [warehouseId, setWarehouseId] = useState("");
  const [notes, setNotes] = useState("");
  const [reserveNow, setReserveNow] = useState(true);
  const [raiseIndent, setRaiseIndent] = useState(false);
  const [previewState, setPreview] = useState<PreviewLine[] | null>(null);
  const [previewErrorState, setPreviewError] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [touched, setTouched] = useState(false);

  const bom = data.boms.find((b) => String(b.id) === bomId) ?? null;
  const jobcard = data.jobcards.find((j) => String(j.id) === jobcardId) ?? null;
  const bomOptions: SearchSelectOption[] = useMemo(
    () => data.boms.map((b) => ({
      value: b.id,
      label: `${b.code} · ${b.itemCode}`,
      sub: `${b.itemName}${b.kind === "PROJECT" ? " · project BOM" : ""}${b.status !== "APPROVED" ? ` · ${b.status.toLowerCase().replace(/_/g, " ")}` : ""}`,
      keywords: `${b.code} ${b.name} ${b.itemCode} ${b.itemName}`,
    })),
    [data.boms],
  );
  const jobcardsForBom = useMemo(
    () => data.jobcards.filter((j) => !bom || !j.itemId || j.itemId === bom.finishedItemId),
    [data.jobcards, bom],
  );
  const qtyNum = Number(qty);
  const qtyOk = qty.trim() !== "" && Number.isFinite(qtyNum) && qtyNum > 0;
  // No BOM or quantity: no preview and no error (derived here, not cleared from the effect).
  const previewReady = Boolean(bomId) && qtyOk;
  const preview = previewReady ? previewState : null;
  const previewError = previewReady ? previewErrorState : "";

  useEffect(() => {
    if (!bomId || !qtyOk) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      setLoading(true);
      const q = new URLSearchParams({ bomId, qty: String(qtyNum) });
      if (warehouseId) q.set("warehouseId", warehouseId);
      fetch(`/api/material-requirements/preview?${q.toString()}`, { signal: ctl.signal })
        .then(async (r) => {
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || "Could not explode the BOM");
          setPreview(d.lines as PreviewLine[]);
          setPreviewError("");
        })
        .catch((e) => {
          if ((e as Error).name === "AbortError") return;
          setPreview(null);
          setPreviewError(e instanceof Error ? e.message : "Could not explode the BOM");
        })
        .finally(() => setLoading(false));
    }, 300);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [bomId, qtyNum, qtyOk, warehouseId]);

  function pickJobcard(v: string) {
    setJobcardId(v);
    const j = data.jobcards.find((x) => String(x.id) === v);
    if (!j) return;
    if (j.projectId) setProjectId(String(j.projectId));
    if (j.remaining > 0) setQty(String(j.remaining));
    if (!bomId && j.bomId && data.boms.some((b) => b.id === j.bomId)) setBomId(String(j.bomId));
  }

  const errors: Record<string, string> = {};
  if (!bomId) errors.bom = "Pick the BOM to explode";
  if (!qtyOk) errors.qty = "Enter a quantity greater than zero";
  if (jobcard && bom && jobcard.itemId && jobcard.itemId !== bom.finishedItemId) errors.jobcard = "This work order makes another item";
  if (bom?.kind === "PROJECT" && bom.projectId && projectId && Number(projectId) !== bom.projectId) errors.project = "This project BOM belongs to another project";
  const show = (k: string) => (touched ? errors[k] : "");
  const shortCount = preview?.filter((l) => (l.shortQty ?? 0) > 0.0005).length ?? 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (Object.keys(errors).length) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/material-requirements", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bomId: Number(bomId),
          qty: qtyNum,
          jobcardId: jobcardId ? Number(jobcardId) : null,
          projectId: projectId ? Number(projectId) : null,
          warehouseId: warehouseId ? Number(warehouseId) : null,
          notes: notes.trim(),
          reserve: reserveNow,
          raiseIndent: raiseIndent && data.canIndent,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Could not raise the requirement");
      router.push(`/material-requirements/${body.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not raise the requirement");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5" noValidate>
      <div className="grid gap-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200 sm:grid-cols-2">
        <Field label="BOM" className="sm:col-span-2">
          <SearchSelect value={bomId} onChange={(v) => setBomId(v)} options={bomOptions} placeholder="Search BOM code or product" required />
          {show("bom") && <p className="mt-1 text-xs text-rose-600">{show("bom")}</p>}
        </Field>
        <Field label={`Quantity to make${bom?.uom ? ` (${bom.uom})` : ""}`}>
          <Input type="number" inputMode="decimal" min="0" step="any" value={qty} onChange={(e) => setQty(e.target.value)} aria-invalid={Boolean(show("qty"))} />
          {show("qty") && <p className="mt-1 text-xs text-rose-600">{show("qty")}</p>}
        </Field>
        <Field label="Issue from store" hint="Any store: reserve from wherever stock is available">
          <Select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
            <option value="">Any store</option>
            {data.warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}</option>)}
          </Select>
        </Field>
        <Field label="Work order (optional)" hint="One open requirement per work order">
          <Select value={jobcardId} onChange={(e) => pickJobcard(e.target.value)} aria-invalid={Boolean(show("jobcard"))}>
            <option value="">None — stores requirement</option>
            {jobcardsForBom.map((j) => <option key={j.id} value={j.id}>{j.number} · {j.description}{j.remaining ? ` (to make ${fmt(j.remaining)})` : ""}</option>)}
          </Select>
          {show("jobcard") && <p className="mt-1 text-xs text-rose-600">{show("jobcard")}</p>}
        </Field>
        <Field label="Project (optional)">
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} disabled={Boolean(jobcard?.projectId)} aria-invalid={Boolean(show("project"))}>
            <option value="">None</option>
            {data.projects.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
          </Select>
          {show("project") && <p className="mt-1 text-xs text-rose-600">{show("project")}</p>}
        </Field>
        <Field label="Notes (optional)" className="sm:col-span-2">
          <Textarea rows={2} maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <label className="flex items-start gap-2 text-sm text-slate-700 sm:col-span-2">
          <input type="checkbox" className="mt-0.5" checked={reserveNow} onChange={(e) => setReserveNow(e.target.checked)} />
          <span>Reserve available stock now <span className="block text-xs text-slate-500">Other documents cannot use reserved stock.</span></span>
        </label>
        {data.canIndent && (
          <label className="flex items-start gap-2 text-sm text-slate-700 sm:col-span-2">
            <input type="checkbox" className="mt-0.5" checked={raiseIndent} onChange={(e) => setRaiseIndent(e.target.checked)} />
            <span>Raise a shortage indent for what is short <span className="block text-xs text-slate-500">A purchase requisition goes to the indent approvers.</span></span>
          </label>
        )}
      </div>

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-800">Materials needed</h2>
          {loading && <span className="inline-flex items-center gap-1 text-xs text-slate-500"><RefreshCcw className="h-3 w-3 animate-spin" /> Exploding BOM…</span>}
          {!loading && preview && data.canSeeStock && (
            <span className={`text-xs ${shortCount ? "text-rose-700" : "text-emerald-700"}`}>{shortCount ? `${shortCount} item${shortCount === 1 ? "" : "s"} short` : "Everything is available"}</span>
          )}
        </div>
        {previewError ? (
          <p className="text-sm text-rose-700">{previewError}</p>
        ) : !preview ? (
          <p className="text-sm text-slate-500">Pick a BOM and a quantity to see the materials.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2">Item</th>
                  <th className="px-3 py-2 text-right">Required</th>
                  {data.canSeeStock && <th className="px-3 py-2 text-right">Available</th>}
                  {data.canSeeStock && <th className="px-3 py-2 text-right">Short</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {preview.map((l) => (
                  <tr key={l.itemId}>
                    <td className="px-3 py-2"><span className="font-medium text-slate-800">{l.itemCode}</span> <span className="text-slate-500">{l.itemName}</span></td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt(l.requiredQty)} {l.uom ?? ""}</td>
                    {data.canSeeStock && <td className="px-3 py-2 text-right tabular-nums">{l.freeQty === null ? "-" : fmt(l.freeQty)}</td>}
                    {data.canSeeStock && (
                      <td className={`px-3 py-2 text-right tabular-nums ${(l.shortQty ?? 0) > 0.0005 ? "font-semibold text-rose-700" : "text-slate-400"}`}>
                        {l.shortQty === null ? "-" : fmt(l.shortQty)}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={() => router.push("/material-requirements")}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : null}Raise requirement</Button>
      </div>
    </form>
  );
}
