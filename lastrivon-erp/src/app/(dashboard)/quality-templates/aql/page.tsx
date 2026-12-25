import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { SamplingCalculator } from "@/components/quality/SamplingCalculator";
import { ACCEPTANCE_TABLE, AQL_VALUES, CODE_LETTERS, LEVEL_II_CODE_LETTERS, SAMPLE_SIZE_BY_LETTER } from "@/lib/qualityTemplates";

export const dynamic = "force-dynamic";

const fmt = (n: number) => (Number.isFinite(n) ? n.toLocaleString("en-IN") : "and over");

/** Reference: ISO 2859-1 general inspection level II, single sampling, normal inspection, AQL 1.0 / 2.5 / 4.0. */
export default async function AqlTablesPage() {
  await requirePageAccess("quality-templates");
  const cell = "border border-slate-200 px-2 py-1.5 text-center tabular-nums";
  return (
    <div>
      <PageHeader title="AQL sampling tables" subtitle="General inspection level II · single sampling · normal inspection (ISO 2859-1 / IS 2500-1)"
        actions={<Link href="/quality-templates" className="rounded-md px-3.5 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">← Templates</Link>} />
      <div className="mb-4 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h3 className="mb-3 text-sm font-semibold text-slate-800">Sample size calculator</h3>
        <SamplingCalculator />
        <p className="mt-3 text-xs text-slate-500">
          Ac = accept the lot with up to this many nonconformities on non-critical parameters; Re = reject from this many. A single NG on a critical
          parameter rejects the lot whatever the plan. Fixed, percent and 100% plans accept on zero NG.
        </p>
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="overflow-x-auto rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h3 className="mb-3 text-sm font-semibold text-slate-800">Table I — code letter (level II)</h3>
          <table className="w-full border-collapse text-xs">
            <thead><tr className="bg-slate-50 text-slate-600"><th className={cell}>Lot size</th><th className={cell}>Code</th><th className={cell}>Sample</th></tr></thead>
            <tbody>
              {LEVEL_II_CODE_LETTERS.map((r) => (
                <tr key={r.letter}>
                  <td className={cell}>{fmt(r.from)} – {fmt(r.to)}</td>
                  <td className={`${cell} font-semibold`}>{r.letter}</td>
                  <td className={cell}>{SAMPLE_SIZE_BY_LETTER[r.letter]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="overflow-x-auto rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
          <h3 className="mb-3 text-sm font-semibold text-slate-800">Table II-A — acceptance numbers</h3>
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 text-slate-600">
                <th className={cell}>Code</th><th className={cell}>Sample size</th>
                {AQL_VALUES.map((a) => <th key={a} className={cell}>AQL {a} · Ac / Re</th>)}
              </tr>
            </thead>
            <tbody>
              {CODE_LETTERS.map((letter, i) => (
                <tr key={letter}>
                  <td className={`${cell} font-semibold`}>{letter}</td>
                  <td className={cell}>{SAMPLE_SIZE_BY_LETTER[letter]}</td>
                  {AQL_VALUES.map((a) => {
                    const v = ACCEPTANCE_TABLE[a][i];
                    return (
                      <td key={a} className={`${cell} ${typeof v === "number" ? "font-medium text-slate-900" : "text-slate-400"}`}
                        title={v === "down" ? "Use the first plan below" : v === "up" ? "Use the first plan above" : undefined}>
                        {v === "down" ? "↓" : v === "up" ? "↑" : `${v} / ${v + 1}`}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-[11px] text-slate-500">
            ↓ use the first sampling plan below the arrow, ↑ the first above it — the sample size changes with the plan. When the sample size equals or
            exceeds the lot size, inspect every unit.
          </p>
        </div>
      </div>
    </div>
  );
}
