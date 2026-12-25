"use client";

import { useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ClipboardCheck, RefreshCcw } from "lucide-react";
import { Button, Field, Input, Select, Textarea, cn } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { todayISO } from "@/lib/format";
import {
  MATCHED_BY_LABELS, MAX_SAMPLES, QUALITY_STAGES, STAGE_LABELS, rankTemplates, samplingPlan, samplingRuleText, stageForSource,
} from "@/lib/qualityTemplates";
import type { SourceOption, TemplateChoice } from "@/server/api/qualityTemplates";

type RefType = "GRN" | "JOBCARD" | "PRODUCTION";
const REF_LABELS: Record<RefType, string> = { GRN: "GRN (incoming)", JOBCARD: "Jobcard", PRODUCTION: "Production batch" };

export type StartInitial = { refType?: string | null; sourceId?: number | null; templateId?: number | null; itemId?: number | null; stage?: string | null; grnLineId?: number | null };

/** Template-driven QC create: pick what is inspected; the template, lot size and sample size are filled in. */
export function StartInspectionForm({ sources, templates, initial, userName }: {
  sources: SourceOption[]; templates: TemplateChoice[]; initial: StartInitial; userName: string;
}) {
  const router = useRouter();
  const preset = initial.templateId ? templates.find((t) => t.id === initial.templateId) : undefined;
  const firstRef: RefType = (["GRN", "JOBCARD", "PRODUCTION"] as const).find((r) => r === initial.refType)
    ?? (preset ? (preset.stage === "INCOMING" ? "GRN" : "JOBCARD") : "GRN");
  const [refType, setRefType] = useState<RefType>(firstRef);
  const [sourceId, setSourceId] = useState(initial.sourceId ? String(initial.sourceId) : "");
  const [itemId, setItemId] = useState(initial.itemId ? String(initial.itemId) : "");
  const [lineId, setLineId] = useState(initial.grnLineId ? String(initial.grnLineId) : "");
  const [stage, setStage] = useState(initial.stage ?? preset?.stage ?? "");
  const [templateId, setTemplateId] = useState(preset ? String(preset.id) : "");
  const [processId, setProcessId] = useState(preset?.processId ? String(preset.processId) : "");
  const [lotQty, setLotQty] = useState("");
  const [lotTouched, setLotTouched] = useState(false);
  const [sampleSize, setSampleSize] = useState("");
  const [date, setDate] = useState(todayISO());
  const [inspector, setInspector] = useState(userName);
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tried, setTried] = useState(false);

  const ofType = useMemo(() => sources.filter((s) => s.refType === refType), [sources, refType]);
  const source = ofType.find((s) => String(s.id) === sourceId) ?? null;
  const items = source?.items ?? [];
  // A named GRN line fixes the item (round 3: QualityCheck.grnLineId).
  const lines = refType === "GRN" ? source?.lines ?? [] : [];
  const namedLine = lines.find((l) => String(l.id) === lineId) ?? null;
  const item = items.length === 1 ? items[0] : items.find((i) => String(i.id) === itemId) ?? (namedLine ? items.find((i) => i.id === namedLine.itemId) ?? null : null);
  const itemLines = item ? lines.filter((l) => l.itemId === item.id) : [];
  const line = lines.length === 1 ? lines[0] : itemLines.length === 1 ? itemLines[0] : namedLine && item && namedLine.itemId === item.id ? namedLine : null;
  const autoStage = stageForSource(refType, source?.jobcardStatus ?? null);
  const effectiveStage = stage || autoStage;
  const processChoices = useMemo(() => {
    const seen = new Map<number, string>();
    for (const t of templates) if (t.processId && t.stage === "IN_PROCESS" && !seen.has(t.processId)) seen.set(t.processId, t.scopeLabel.replace(/^.*Process /, ""));
    return [...seen].map(([id, label]) => ({ id, label }));
  }, [templates]);
  const processCtx = effectiveStage === "IN_PROCESS" && processId ? Number(processId) : null;
  const ranked = rankTemplates(templates, { stage: effectiveStage, itemId: item?.id ?? null, categoryId: item?.categoryId ?? null, processId: processCtx });
  const explicit = templateId ? templates.find((t) => String(t.id) === templateId) ?? null : null;
  const chosen = explicit ?? ranked[0]?.template ?? null;
  const explicitFits = !explicit || ranked.some((r) => r.template.id === explicit.id);
  const lot = lotTouched ? lotQty : line ? String(line.qty) : item ? String(item.qty) : "";
  const lineNeeded = itemLines.length > 1 && !(chosen?.itemId);
  const lotNum = Number(lot);
  const planRes = chosen ? samplingPlan(chosen, Number.isFinite(lotNum) && lotNum > 0 ? lotNum : null) : null;
  const plan = planRes?.ok ? planRes.plan : null;
  const n = sampleSize && plan?.adjustable ? Number(sampleSize) : plan?.sampleSize ?? null;

  const sourceOptions = ofType.map((s) => ({
    value: s.id,
    label: `${s.number}${s.partyName ? ` · ${s.partyName}` : ""}`,
    sub: s.items.length ? s.items.slice(0, 2).map((i) => `${i.code} ×${i.qty}`).join(", ") + (s.items.length > 2 ? ` +${s.items.length - 2}` : "") : s.status.replace(/_/g, " ").toLowerCase(),
    keywords: s.items.map((i) => `${i.code} ${i.name}`).join(" "),
  }));

  const problems: Record<string, string> = {};
  if (!source) problems.source = `Pick the ${REF_LABELS[refType].toLowerCase()}`;
  if (source && items.length > 1 && !item) problems.item = "This document has several items — pick the one to inspect";
  if (lineNeeded && !line) problems.line = `This GRN has ${itemLines.length} lines of ${item?.code ?? "the item"} — pick the line to inspect`;
  if (!chosen) problems.template = "No active template applies";
  if (chosen && !explicitFits) problems.template = `${chosen.code} does not apply to ${item ? item.code : "this item"} at the ${STAGE_LABELS[effectiveStage as keyof typeof STAGE_LABELS]?.toLowerCase() ?? effectiveStage} stage`;
  if (!(lotNum > 0)) problems.lot = "Enter the lot quantity presented";
  else if (refType === "GRN" && item && lotNum > (line?.qty ?? item.qty) + 0.0005) problems.lot = `More than the ${line?.qty ?? item.qty} received`;
  if (planRes && !planRes.ok) problems.lot = planRes.error;
  if (plan?.adjustable && sampleSize) {
    const v = Number(sampleSize);
    const cap = Math.min(MAX_SAMPLES, plan.lotSize ?? MAX_SAMPLES);
    if (!Number.isInteger(v) || v < 1 || v > cap) problems.sample = `Sample size must be 1–${cap}`;
  }
  const show = (k: string) => (tried ? problems[k] : undefined);
  const newTemplateHref = `/quality-templates/new?stage=${effectiveStage}${item ? `&itemId=${item.id}` : ""}`;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (Object.keys(problems).length || !source || !chosen) return;
    setBusy(true); setError("");
    const idKey = refType === "GRN" ? "grnId" : refType === "JOBCARD" ? "jobcardId" : "productionBatchId";
    try {
      const res = await fetch("/api/quality/inspections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          date, refType, [idKey]: source.id, itemId: item?.id ?? null, grnLineId: line?.id ?? null, stage: effectiveStage, processId: processCtx, templateId: chosen.id, inspectedQty: lotNum,
          sampleSize: plan?.adjustable && sampleSize ? Number(sampleSize) : null, inspector: inspector.trim() || null, remarks: remarks.trim() || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not start the inspection");
      router.push(`/quality/${data.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the inspection");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Inspect against">
        {(["GRN", "JOBCARD", "PRODUCTION"] as const).map((r) => (
          <button key={r} type="button" role="radio" aria-checked={refType === r}
            onClick={() => { setRefType(r); setSourceId(""); setItemId(""); setLotTouched(false); setSampleSize(""); if (!preset) setStage(""); }}
            className={cn("rounded-full px-3 py-1.5 text-xs font-medium ring-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
              refType === r ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-300 hover:bg-slate-50")}>
            {REF_LABELS[r]}
          </button>
        ))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label={`${REF_LABELS[refType]} *`} hint={show("source") ?? (ofType.length ? undefined : "Nothing you can inspect here yet")} className="lg:col-span-2">
          <SearchSelect value={sourceId} onChange={(v) => { setSourceId(v); setItemId(""); setLotTouched(false); setSampleSize(""); }} options={sourceOptions}
            label={REF_LABELS[refType]} placeholder={`Pick a ${REF_LABELS[refType].toLowerCase()}`} className={cn(show("source") && "ring-rose-400!")} />
        </Field>
        <Field label="Item inspected" hint={show("item") ?? (source && !items.length ? "This document has no item on it" : undefined)} className="lg:col-span-2">
          {items.length > 1 ? (
            <Select value={itemId} onChange={(e) => { setItemId(e.target.value); setLotTouched(false); setSampleSize(""); }} className={cn(show("item") && "ring-rose-400!")}>
              <option value="">Pick the item…</option>
              {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name} ({i.qty}{i.uom ? ` ${i.uom}` : ""})</option>)}
            </Select>
          ) : (
            <Input value={item ? `${item.code} · ${item.name}` : ""} readOnly placeholder="Filled from the document" />
          )}
        </Field>
        {itemLines.length > 1 && (
          <Field label={lineNeeded ? "GRN line *" : "GRN line"} hint={show("line") ?? (lineNeeded ? undefined : "Optional: the item template covers every line of the item")} className="lg:col-span-2">
            <Select value={line ? String(line.id) : lineId} onChange={(e) => { setLineId(e.target.value); setLotTouched(false); setSampleSize(""); }} className={cn(show("line") && "ring-rose-400!")}>
              <option value="">{lineNeeded ? "Pick the line…" : "All lines of the item"}</option>
              {itemLines.map((l, i) => <option key={l.id} value={l.id}>Line {i + 1} · {l.code} · {l.qty}{l.uom ? ` ${l.uom}` : ""}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Stage" hint={stage ? undefined : `From the document: ${STAGE_LABELS[autoStage]}`}>
          <Select value={stage} onChange={(e) => { setStage(e.target.value); setTemplateId(""); }}>
            <option value="">Automatic ({STAGE_LABELS[autoStage]})</option>
            {QUALITY_STAGES.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}
          </Select>
        </Field>
        {effectiveStage === "IN_PROCESS" && processChoices.length > 0 && (
          <Field label="Operation" hint="Templates tied to an operation">
            <Select value={processId} onChange={(e) => { setProcessId(e.target.value); setTemplateId(""); setSampleSize(""); }}>
              <option value="">Any operation</option>
              {processChoices.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Template *" hint={show("template")} className={effectiveStage === "IN_PROCESS" && processChoices.length > 0 ? "lg:col-span-2" : "lg:col-span-3"}>
          <Select value={templateId} onChange={(e) => { setTemplateId(e.target.value); setSampleSize(""); }} className={cn(show("template") && "ring-rose-400!")}>
            <option value="">{ranked[0] ? `Automatic — ${ranked[0].template.code} · ${ranked[0].template.name} (${MATCHED_BY_LABELS[ranked[0].matchedBy].toLowerCase()})` : "No template applies"}</option>
            {ranked.map((r) => <option key={r.template.id} value={r.template.id}>{r.template.code} · {r.template.name} — {r.template.scopeLabel} · r{r.template.revision}</option>)}
            {explicit && !explicitFits && <option value={explicit.id}>{explicit.code} · {explicit.name} (does not apply)</option>}
          </Select>
        </Field>
        <Field label="Lot quantity *" hint={show("lot") ?? (item ? `On the document: ${item.qty}${item.uom ? ` ${item.uom}` : ""}` : undefined)}>
          <Input type="number" min={0} step="any" value={lot} onChange={(e) => { setLotTouched(true); setLotQty(e.target.value); }} className={cn(show("lot") && "ring-rose-400!")} />
        </Field>
        <Field label="Sample size" hint={show("sample") ?? (plan ? (plan.adjustable ? `Plan: ${plan.sampleSize} — you may inspect fewer or more` : "Set by the sampling plan") : undefined)}>
          <Input type="number" min={1} step={1} value={plan?.adjustable ? sampleSize || String(plan.sampleSize) : plan ? String(plan.sampleSize) : ""} readOnly={!plan?.adjustable}
            onChange={(e) => setSampleSize(e.target.value)} className={cn(show("sample") && "ring-rose-400!", !plan?.adjustable && "bg-slate-50!")} />
        </Field>
        <Field label="Inspection date"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="Inspected by"><Input value={inspector} maxLength={100} onChange={(e) => setInspector(e.target.value)} /></Field>
        <Field label="Inspection notes" className="sm:col-span-2 lg:col-span-4">
          <Textarea value={remarks} rows={2} maxLength={2000} onChange={(e) => setRemarks(e.target.value)} placeholder="Heat / batch number, certificates received, sample positions" />
        </Field>
      </div>
      {chosen && (
        <div className="rounded-lg bg-slate-50 px-4 py-2.5 text-xs leading-5 text-slate-600 ring-1 ring-slate-200">
          <b className="text-slate-800">{chosen.code}</b> r{chosen.revision} · {chosen.parameterCount} parameter{chosen.parameterCount === 1 ? "" : "s"} · {samplingRuleText(chosen)} · {chosen.scopeLabel}
          {plan && <> · <b className="text-slate-800">{n} sample{n === 1 ? "" : "s"}</b>, accept on ≤ {plan.acceptanceNumber} NG — {plan.summary}</>}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-3">
        {error && <span className="mr-auto text-sm text-rose-600" role="alert">{error}</span>}
        {!chosen && <Link href={newTemplateHref} className="mr-auto text-sm font-medium text-indigo-700 hover:underline">Create a template for this</Link>}
        <Button type="submit" disabled={busy}>
          {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <ClipboardCheck className="h-3.5 w-3.5" />}Start inspection
        </Button>
      </div>
    </form>
  );
}
