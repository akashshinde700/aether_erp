"use client";

import { useState } from "react";
import { Calculator } from "lucide-react";
import { Field, Input, Select } from "@/components/ui";
import { AQL_VALUES, SAMPLING_LABELS, SAMPLING_METHODS, samplingPlan, type SamplingInput } from "@/lib/qualityTemplates";

/**
 * Sample size and acceptance number for a lot. With `fixed` the template's rule is used; otherwise the
 * user picks the rule (AQL by default) — the AQL reference page uses that mode.
 */
export function SamplingCalculator({ fixed, defaultLot = 100 }: { fixed?: SamplingInput; defaultLot?: number }) {
  const [lot, setLot] = useState(String(defaultLot));
  const [method, setMethod] = useState(fixed?.samplingMethod ?? "AQL");
  const [aql, setAql] = useState("2.5");
  const [n, setN] = useState("5");
  const [pct, setPct] = useState("10");
  const input: SamplingInput = fixed ?? { samplingMethod: method, sampleSize: Number(n) || null, samplePercent: Number(pct) || null, aqlLevel: aql };
  const res = samplingPlan(input, Number(lot) || null);

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Lot quantity">
          <Input type="number" min={1} step="any" value={lot} onChange={(e) => setLot(e.target.value)} aria-label="Lot quantity" />
        </Field>
        {!fixed && (
          <Field label="Sampling rule">
            <Select value={method} onChange={(e) => setMethod(e.target.value)}>
              {SAMPLING_METHODS.map((m) => <option key={m} value={m}>{SAMPLING_LABELS[m]}</option>)}
            </Select>
          </Field>
        )}
        {!fixed && method === "AQL" && (
          <Field label="AQL">
            <Select value={aql} onChange={(e) => setAql(e.target.value)}>
              {AQL_VALUES.map((a) => <option key={a} value={a}>AQL {a}</option>)}
            </Select>
          </Field>
        )}
        {!fixed && method === "FIXED" && (
          <Field label="Samples"><Input type="number" min={1} step={1} value={n} onChange={(e) => setN(e.target.value)} /></Field>
        )}
        {!fixed && method === "PERCENT" && (
          <Field label="Percent"><Input type="number" min={0.01} max={100} step="any" value={pct} onChange={(e) => setPct(e.target.value)} /></Field>
        )}
      </div>
      <div className="flex items-start gap-3 rounded-lg bg-slate-50 px-4 py-3 ring-1 ring-slate-200" aria-live="polite">
        <Calculator className="mt-0.5 h-4 w-4 text-slate-400" aria-hidden="true" />
        {res.ok ? (
          <div className="text-sm">
            <div className="font-semibold text-slate-900">
              Inspect {res.plan.sampleSize.toLocaleString("en-IN")} · accept on ≤ {res.plan.acceptanceNumber} NG · reject on ≥ {res.plan.rejectionNumber}
            </div>
            <div className="text-xs text-slate-600">{res.plan.summary}</div>
            {res.plan.fullInspection && <div className="text-xs text-amber-700">The sample covers the whole lot — every unit is inspected.</div>}
            {res.plan.codeLetter && res.plan.planLetter !== res.plan.codeLetter && (
              <div className="text-xs text-slate-500">Code letter {res.plan.codeLetter} has an arrow in Table II-A at this AQL, so the plan of letter {res.plan.planLetter} is used.</div>
            )}
          </div>
        ) : <div className="text-sm text-amber-700">{res.error}</div>}
      </div>
    </div>
  );
}
