"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ListChecks, RefreshCcw } from "lucide-react";
import { Button, Field, Input, Select, cn } from "@/components/ui";
import { MATCHED_BY_LABELS, MAX_SAMPLES, samplingPlan, type MatchedBy } from "@/lib/qualityTemplates";
import type { TemplateChoice } from "@/server/api/qualityTemplates";

type Candidate = TemplateChoice & { matchedBy?: MatchedBy };
type SourceItem = { id: number; code: string; name: string; qty: number; uom: string | null };

/**
 * Inspect a pending QC with a template (a free-form check without parameters, or re-planning a
 * template check after the lot or the template changed). Readings that would no longer fit are
 * only discarded after confirmation.
 */
export function ApplyTemplateForm({ qcId, candidates, others, items, defaultLot, currentTemplateId, compact }: {
  qcId: number; candidates: Candidate[]; others: Candidate[]; items: SourceItem[]; defaultLot: number | null; currentTemplateId?: number | null; compact?: boolean;
}) {
  const router = useRouter();
  const [templateId, setTemplateId] = useState(String(currentTemplateId ?? candidates[0]?.id ?? ""));
  const [itemId, setItemId] = useState(items.length === 1 ? String(items[0].id) : "");
  const [lot, setLot] = useState(defaultLot !== null ? String(defaultLot) : items.length === 1 ? String(items[0].qty) : "");
  const [sampleSize, setSampleSize] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const all = [...candidates, ...others];
  const chosen = all.find((t) => String(t.id) === templateId) ?? null;
  const lotNum = Number(lot);
  const planRes = chosen ? samplingPlan(chosen, lotNum > 0 ? lotNum : null) : null;
  const plan = planRes?.ok ? planRes.plan : null;

  async function send(reset: boolean): Promise<void> {
    const res = await fetch(`/api/quality/${qcId}/template`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        templateId: Number(templateId), itemId: itemId ? Number(itemId) : null, inspectedQty: lotNum,
        sampleSize: plan?.adjustable && sampleSize ? Number(sampleSize) : null, reset,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && !reset && /discarded/.test(String(data.error))) {
      if (window.confirm(`${data.error}.\n\nReset them and continue?`)) return send(true);
      throw new Error("Nothing changed.");
    }
    if (!res.ok) throw new Error(data.error || "Could not apply the template");
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!chosen) { setError("Pick a template"); return; }
    if (items.length > 1 && !itemId) { setError("Pick the item inspected"); return; }
    if (!(lotNum > 0)) { setError("Enter the lot quantity presented"); return; }
    if (planRes && !planRes.ok) { setError(planRes.error); return; }
    if (plan?.adjustable && sampleSize) {
      const v = Number(sampleSize);
      const cap = Math.min(MAX_SAMPLES, plan.lotSize ?? MAX_SAMPLES);
      if (!Number.isInteger(v) || v < 1 || v > cap) { setError(`Sample size must be 1–${cap}`); return; }
    }
    setBusy(true); setError("");
    try {
      await send(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not apply the template");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-3">
      <div className={cn("grid gap-3", compact ? "sm:grid-cols-4" : "sm:grid-cols-2 lg:grid-cols-4")}>
        <Field label="Template" className="sm:col-span-2">
          <Select value={templateId} onChange={(e) => { setTemplateId(e.target.value); setSampleSize(""); }}>
            {!all.length && <option value="">No active template</option>}
            {candidates.length > 0 && (
              <optgroup label="Applies to this check">
                {candidates.map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}{t.matchedBy ? ` — ${MATCHED_BY_LABELS[t.matchedBy].toLowerCase()}` : ""}</option>)}
              </optgroup>
            )}
            {others.length > 0 && (
              <optgroup label="Other active templates">
                {others.map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name} ({t.scopeLabel})</option>)}
              </optgroup>
            )}
          </Select>
        </Field>
        {items.length > 1 && (
          <Field label="Item inspected">
            <Select value={itemId} onChange={(e) => { setItemId(e.target.value); const it = items.find((i) => String(i.id) === e.target.value); if (it) setLot(String(it.qty)); }}>
              <option value="">Pick…</option>
              {items.map((i) => <option key={i.id} value={i.id}>{i.code} ({i.qty}{i.uom ? ` ${i.uom}` : ""})</option>)}
            </Select>
          </Field>
        )}
        <Field label="Lot quantity">
          <Input type="number" min={0} step="any" value={lot} onChange={(e) => setLot(e.target.value)} />
        </Field>
        <Field label="Sample size" hint={plan ? (plan.adjustable ? `Plan: ${plan.sampleSize}` : "Set by the plan") : undefined}>
          <Input type="number" min={1} step={1} readOnly={!plan?.adjustable} className={cn(!plan?.adjustable && "bg-slate-50")}
            value={plan?.adjustable ? sampleSize || String(plan.sampleSize) : plan ? String(plan.sampleSize) : ""} onChange={(e) => setSampleSize(e.target.value)} />
        </Field>
      </div>
      {plan && <p className="text-xs text-slate-500">{plan.summary}</p>}
      {planRes && !planRes.ok && <p className="text-xs text-amber-700">{planRes.error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {error && <span className="mr-auto text-sm text-rose-600" role="alert">{error}</span>}
        <Button type="submit" disabled={busy || !all.length}>
          {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <ListChecks className="h-3.5 w-3.5" />}
          {currentTemplateId ? "Re-plan inspection" : "Inspect with this template"}
        </Button>
      </div>
    </form>
  );
}
