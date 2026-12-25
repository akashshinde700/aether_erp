"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle, Percent, TriangleAlert } from "lucide-react";
import type { TdsQuote } from "@/server/api/tds";
import { Button, Field, Input, Select } from "@/components/ui";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { DEDUCTEE_TYPES, DEDUCTEE_TYPE_LABELS, quarterLabel } from "@/lib/tds";

type Form = {
  sectionId: string;
  baseAmount: string;
  date: string;
  panInoperative: boolean;
  deducteeType: string;
  lowerDeductionCertNo: string;
  lowerRate: string;
  ignoreThreshold: boolean;
};

function queryOf(f: Form): URLSearchParams {
  const qs = new URLSearchParams();
  if (f.sectionId) qs.set("sectionId", f.sectionId);
  if (f.baseAmount.trim()) qs.set("baseAmount", f.baseAmount.trim());
  if (f.date) qs.set("date", f.date);
  if (f.panInoperative) qs.set("panInoperative", "true");
  if (f.deducteeType) qs.set("deducteeType", f.deducteeType);
  if (f.lowerDeductionCertNo.trim() || f.lowerRate.trim()) {
    qs.set("lowerDeductionCertNo", f.lowerDeductionCertNo.trim());
    qs.set("lowerRate", f.lowerRate.trim());
  }
  if (f.ignoreThreshold) qs.set("ignoreThreshold", "true");
  return qs;
}

const pct = (v: number) => `${v.toLocaleString("en-IN", { maximumFractionDigits: 3 })}%`;

/**
 * Live TDS calculation for one vendor bill and the "Deduct TDS" action. Every change re-asks the
 * server for the quote, so thresholds and year totals always come from the books.
 */
export function VendorBillTdsForm({ billId, initial, canWrite }: { billId: number; initial: TdsQuote; canWrite: boolean }) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(initial.party.tdsApplicable || !!initial.section);
  const [form, setForm] = useState<Form>({
    sectionId: initial.section ? String(initial.section.id) : "",
    baseAmount: "",
    date: initial.date,
    panInoperative: false,
    deducteeType: "",
    lowerDeductionCertNo: "",
    lowerRate: "",
    ignoreThreshold: false,
  });
  const [notes, setNotes] = useState("");
  const [quote, setQuote] = useState<TdsQuote>(initial);
  const [loading, setLoading] = useState(false);
  const [quoteError, setQuoteError] = useState("");
  const [showMore, setShowMore] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const first = useRef(true);

  const qs = useMemo(() => queryOf(form).toString(), [form]);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/tds/vendor-bills/${billId}/quote?${qs}`, { signal: ctrl.signal });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Could not calculate TDS");
        setQuote(data as TdsQuote);
        setQuoteError("");
      } catch (e) {
        if (ctrl.signal.aborted) return;
        setQuoteError(e instanceof Error ? e.message : "Could not calculate TDS");
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    }, 300);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [qs, billId]);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((s) => ({ ...s, [k]: v }));
  const canDeduct = canWrite && quote.canDeduct && !quoteError && !loading;
  const today = todayISO();

  async function deduct() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/tds/vendor-bills/${billId}/deduct`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: Object.fromEntries(queryOf(form).entries()), notes, expectedAmount: quote.amount }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not deduct TDS");
      setConfirm(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not deduct TDS");
    } finally {
      setBusy(false);
    }
  }

  if (!expanded) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600">
        <span>This supplier is not marked TDS applicable in the party master.</span>
        <Button size="sm" variant="secondary" onClick={() => setExpanded(true)}>
          <Percent className="h-3.5 w-3.5" aria-hidden="true" /> Deduct TDS…
        </Button>
      </div>
    );
  }

  const s = quote.section;
  const rows: [string, string][] = [
    ["Taxable value of this bill (excl. GST)", fmtMoney(quote.thisBase)],
    ["Earlier credits this year (same section)", fmtMoney(quote.priorCredits)],
    ...(quote.laterCredits > 0 ? [["Credits dated after this bill", fmtMoney(quote.laterCredits)] as [string, string]] : []),
    ["Year total including this bill", fmtMoney(quote.yearTotal)],
    ["Already taxed on earlier credits", fmtMoney(quote.alreadyTaxed)],
    ["Thresholds", s ? [
      quote.thresholdSingle != null ? `single bill ${fmtMoney(quote.thresholdSingle)}` : "",
      quote.thresholdAnnual != null ? `year ${fmtMoney(quote.thresholdAnnual)}` : "",
    ].filter(Boolean).join(" · ") || "none" : "-"],
    ["Base for TDS", `${fmtMoney(quote.base)}${quote.catchUp > 0 ? ` (incl. ${fmtMoney(quote.catchUp)} catch-up)` : ""}`],
    ["Rate", s ? `${pct(quote.rate)} · ${quote.rateBasisLabel}` : "-"],
    ["Deposit due by", `${fmtDate(quote.dueDate)} · ${quarterLabel(quote.quarter)} FY ${quote.financialYear}`],
  ];

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Section">
          <Select value={form.sectionId} onChange={(e) => set("sectionId", e.target.value)} aria-label="TDS section">
            <option value="">Choose a section…</option>
            {quote.sections.map((x) => (
              <option key={x.id} value={x.id}>{x.code} · {x.name}{x.isActive ? "" : " (inactive)"}</option>
            ))}
          </Select>
        </Field>
        <Field label="Date of deduction" hint={`Bill date ${fmtDate(quote.bill.date)}`}>
          <Input type="date" value={form.date} min={quote.bill.date} max={today} onChange={(e) => set("date", e.target.value)} />
        </Field>
        <Field label="Base amount (₹)" hint="Leave empty for the computed base; lower it to leave out e.g. material billed separately">
          <Input type="number" step="any" min={0} value={form.baseAmount} placeholder={String(quote.computedBase)} onChange={(e) => set("baseAmount", e.target.value)} />
        </Field>
        <Field label="Deductee" hint={quote.party.pan ? `PAN ${quote.party.pan}${quote.party.panSource === "GSTIN" ? " (from GSTIN)" : ""}` : "No valid PAN in the party master"}>
          {quote.party.pan ? (
            <Input value={quote.deducteeTypeLabel} readOnly aria-label="Deductee type from PAN" />
          ) : (
            <Select value={form.deducteeType} onChange={(e) => set("deducteeType", e.target.value)} aria-label="Deductee type">
              <option value="">Other (default)</option>
              {DEDUCTEE_TYPES.map((t) => <option key={t} value={t}>{DEDUCTEE_TYPE_LABELS[t]}</option>)}
            </Select>
          )}
        </Field>
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-slate-700">
        {quote.party.pan && (
          <label className="flex items-center gap-2">
            <input type="checkbox" className="h-4 w-4 rounded border-slate-300" checked={form.panInoperative} onChange={(e) => set("panInoperative", e.target.checked)} />
            PAN inoperative (not linked with Aadhaar)
          </label>
        )}
        <label className="flex items-center gap-2">
          <input type="checkbox" className="h-4 w-4 rounded border-slate-300" checked={form.ignoreThreshold} onChange={(e) => set("ignoreThreshold", e.target.checked)} />
          Deduct even below the threshold
        </label>
        <button type="button" className="text-xs font-medium text-indigo-600 hover:text-indigo-800" onClick={() => setShowMore((x) => !x)}>
          {showMore ? "Hide" : "Lower-deduction certificate (s.197)…"}
        </button>
      </div>
      {showMore && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Certificate number">
            <Input value={form.lowerDeductionCertNo} maxLength={40} onChange={(e) => set("lowerDeductionCertNo", e.target.value)} />
          </Field>
          <Field label="Certificate rate (%)" hint={quote.normalRate ? `Normal rate ${pct(quote.normalRate)}` : undefined}>
            <Input type="number" step="any" min={0} max={100} value={form.lowerRate} onChange={(e) => set("lowerRate", e.target.value)} />
          </Field>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_auto]">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-1 rounded-lg bg-slate-50 p-3 text-sm ring-1 ring-slate-200 sm:grid-cols-2">
          {rows.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3">
              <dt className="text-slate-500">{k}</dt>
              <dd className="text-right font-medium tabular-nums text-slate-800">{v}</dd>
            </div>
          ))}
        </dl>
        <div className="flex min-w-[14rem] flex-col items-stretch justify-center gap-2 rounded-lg bg-indigo-50 p-4 text-center ring-1 ring-indigo-200">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-indigo-700">TDS to deduct</div>
          <div className="text-2xl font-bold tabular-nums text-indigo-900">
            {loading ? <LoaderCircle className="mx-auto h-6 w-6 animate-spin" aria-label="Calculating" /> : fmtMoney(quote.amount)}
          </div>
          {s && <div className="text-xs text-indigo-700">u/s {s.code}</div>}
          {canWrite ? (
            <Button disabled={!canDeduct} onClick={() => { setError(""); setConfirm(true); }}>
              <Percent className="h-4 w-4" aria-hidden="true" /> Deduct TDS {quote.amount > 0 ? fmtMoney(quote.amount) : ""}
            </Button>
          ) : (
            <p className="text-xs text-slate-500">Only managers and admins can deduct TDS.</p>
          )}
        </div>
      </div>

      {quote.reason && <p className="text-sm text-slate-600">{quote.reason}</p>}
      {quoteError && <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{quoteError}</p>}
      {quote.blockers.length > 0 && (
        <ul className="space-y-1">
          {quote.blockers.map((b, i) => (
            <li key={i} className="flex items-start gap-2 rounded-md bg-rose-50 px-3 py-1.5 text-xs text-rose-700 ring-1 ring-rose-200">
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />{b.message}
            </li>
          ))}
        </ul>
      )}
      {quote.warnings.length > 0 && (
        <ul className="space-y-1">
          {quote.warnings.map((w, i) => (
            <li key={i} className="rounded-md bg-amber-50 px-3 py-1.5 text-xs text-amber-800 ring-1 ring-amber-200">{w}</li>
          ))}
        </ul>
      )}
      {quote.priorBills.length + quote.laterBills.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs font-medium text-slate-600">
            Other bills counted this year ({quote.priorBills.length} earlier{quote.laterBills.length ? `, ${quote.laterBills.length} dated after this one` : ""})
          </summary>
          <table className="mt-2 w-full text-xs">
            <thead>
              <tr className="text-left text-slate-500">
                <th className="py-1 pr-3 font-medium">Bill</th><th className="py-1 pr-3 font-medium">Date</th>
                <th className="py-1 pr-3 text-right font-medium">Taxable</th><th className="py-1 text-right font-medium">Taxed</th>
              </tr>
            </thead>
            <tbody>
              {[...quote.priorBills.map((b) => ({ ...b, later: false })), ...quote.laterBills.map((b) => ({ ...b, later: true }))].map((b) => (
                <tr key={b.id} className={`border-t border-slate-100${b.later ? " text-slate-500" : ""}`}>
                  <td className="py-1 pr-3">
                    <a className="text-indigo-700 hover:underline" href={`/vendor-bills/${b.id}`}>{b.number}</a>
                    {b.later && <span className="ml-1 text-[10px] uppercase tracking-wide">later</span>}
                  </td>
                  <td className="py-1 pr-3">{fmtDate(b.date)}</td>
                  <td className="py-1 pr-3 text-right tabular-nums">{fmtMoney(b.taxable)}</td>
                  <td className="py-1 text-right tabular-nums">{b.deducted || b.taxed > 0 ? fmtMoney(b.taxed) : "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      {canWrite && (
        <Field label="Notes (optional)">
          <Input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      )}

      {confirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={(e) => e.target === e.currentTarget && !busy && setConfirm(false)}>
          <div role="dialog" aria-modal="true" aria-label="Confirm TDS deduction" className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="mb-3 text-base font-semibold text-slate-900">Deduct TDS {fmtMoney(quote.amount)}?</h3>
            <ul className="space-y-1.5 text-sm text-slate-600">
              <li>Journal on {fmtDate(quote.date)}: Dr Sundry Creditors {fmtMoney(quote.amount)} / Cr TDS Payable {fmtMoney(quote.amount)}.</li>
              <li>Bill {quote.bill.number} outstanding goes from {fmtMoney(quote.bill.outstanding)} to {fmtMoney(Math.max(0, quote.bill.outstanding - quote.amount))}; pay the supplier the rest.</li>
              <li>{s?.code} · base {fmtMoney(quote.base)} at {pct(quote.rate)}. Deposit by {fmtDate(quote.dueDate)}.</li>
            </ul>
            {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setConfirm(false)} disabled={busy}>Cancel</Button>
              <Button onClick={deduct} disabled={busy}>
                {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Deduct TDS
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
