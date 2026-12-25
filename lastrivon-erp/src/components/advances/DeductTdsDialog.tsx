"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle, Stamp } from "lucide-react";
import { Button, Field, Input, Select } from "../ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import * as T from "@/lib/tds";
import { Modal, Note } from "./Modal";
import { errorText, parseAmount, sendJson } from "./api";

export type TdsSectionOption = {
  id: number; code: string; name: string;
  rateIndividual: number; rateOthers: number; rateNoPan: number;
  thresholdSingle: number | null; thresholdAnnual: number | null;
};

export type TdsAdvance = {
  id: number; number: string; date: string; party: string;
  /** Cash paid (the advance amount less TDS already recorded). */
  cash: number;
  panNo: string | null; gstin: string | null; tdsApplicable: boolean; tdsSection: string | null;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/** "Deduct TDS" on a supplier advance: section, rate and base, posted through POST /api/tds/advances/:id/deduct. */
export function DeductTdsButton({ advance, sections, today }: { advance: TdsAdvance; sections: TdsSectionOption[]; today: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)} disabled={!sections.length}
        title={sections.length ? undefined : "No active TDS section in the section master"}>
        <Stamp className="h-3.5 w-3.5" aria-hidden="true" /> Deduct TDS
      </Button>
      {open && <DeductTdsDialog advance={advance} sections={sections} today={today} onClose={() => setOpen(false)} />}
    </>
  );
}

function DeductTdsDialog({ advance, sections, today, onClose }: { advance: TdsAdvance; sections: TdsSectionOption[]; today: string; onClose: () => void }) {
  const router = useRouter();
  const pan = useMemo(() => T.resolvePan(advance.panNo, advance.gstin), [advance.panNo, advance.gstin]);
  const hasPan = !!pan.pan;
  const deducteeType = (pan.pan ? T.deducteeTypeFromPan(pan.pan) : null) ?? "OTHER";
  const masterMatch = advance.tdsApplicable && advance.tdsSection ? T.matchSections(advance.tdsSection, sections)[0] : undefined;

  // The party-master section, else a deliberate choice: the first section of the master (194A,
  // interest) is no default for an advance.
  const [sectionId, setSectionId] = useState<number>(masterMatch?.id ?? 0);
  const [rate, setRate] = useState("");
  const [rateTouched, setRateTouched] = useState(false);
  const [base, setBase] = useState("");
  const [baseTouched, setBaseTouched] = useState(false);
  const [date, setDate] = useState(today);
  const [certNo, setCertNo] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState("");
  /** Set once the deduction is posted and the server had warnings to show. */
  const [done, setDone] = useState<{ number: string; amount: number; dueDate: string | null; warnings: string[] } | null>(null);

  const section = sections.find((s) => s.id === sectionId) ?? null;
  const rates: T.TdsSectionRates | null = section
    ? { code: section.code, rateIndividual: section.rateIndividual, rateOthers: section.rateOthers, rateNoPan: section.rateNoPan, thresholdSingle: section.thresholdSingle, thresholdAnnual: section.thresholdAnnual }
    : null;
  const standard = rates ? T.rateFor(rates, deducteeType, hasPan) : { rate: 0, basis: "OTHERS" as T.RateBasis };
  const normal = rates ? T.normalRate(rates, deducteeType) : 0;
  const rateValue = rateTouched ? Number(String(rate).replace(/,/g, "").trim() || Number.NaN) : standard.rate;
  const grossUp = rateValue > 0 && rateValue < 100 ? r2(advance.cash / (1 - rateValue / 100)) : advance.cash;
  const baseValue = baseTouched ? parseAmount(base) : grossUp;
  const amount = Number.isFinite(baseValue) && rateValue > 0 ? r2((baseValue * rateValue) / 100) : 0;
  const lowerRate = hasPan && rateValue + 0.0001 < normal;
  const minDate = advance.date.slice(0, 10);

  const errors: Record<string, string> = {};
  if (!section) errors.section = "Choose the TDS section";
  else if (!Number.isFinite(rateValue) || !(rateValue > 0) || rateValue >= 100) errors.rate = "Enter a rate more than 0% and less than 100%";
  else if (!hasPan && rateValue + 0.0001 < standard.rate) errors.rate = `No valid PAN: at least ${standard.rate}% (s.206AA)`;
  if (!section) { /* the base follows the section's rate */ }
  else if (!Number.isFinite(baseValue) || !(baseValue > 0)) errors.base = "Enter the base amount";
  else if (baseValue > grossUp + 0.01) errors.base = `At most ${fmtMoney(grossUp)} (the cash paid grossed up for TDS)`;
  else if (!(amount > 0)) errors.base = "The TDS amount rounds to zero";
  if (!date) errors.date = "Enter the date of deduction";
  else if (date > today) errors.date = "The date cannot be in the future";
  else if (date < minDate) errors.date = `Not before the advance date (${fmtDate(minDate)})`;
  if (lowerRate && !certNo.trim()) errors.certNo = `A rate below the normal ${normal}% needs the s.197 certificate number`;
  const show = (k: string) => (touched ? errors[k] : undefined);
  const dueDate = date && !errors.date ? T.istDay(T.depositDueDate(date)) : null;
  const withinSingleLimit = section?.thresholdSingle != null && section.thresholdSingle > 0 && Number.isFinite(baseValue) && baseValue > 0
    && baseValue <= section.thresholdSingle;

  async function submit() {
    setTouched(true);
    setError("");
    if (Object.keys(errors).length) return;
    setBusy(true);
    try {
      const res = await sendJson<{ number?: string; amount?: number; dueDate?: string | null; warnings?: string[] }>(`/api/tds/advances/${advance.id}/deduct`, {
        sectionId, rate: rateValue, baseAmount: baseValue, date,
        lowerDeductionCertNo: lowerRate ? certNo.trim() : null, notes: notes.trim() || null,
      });
      const warnings = Array.isArray(res.warnings) ? res.warnings.filter((w) => typeof w === "string" && w) : [];
      if (!warnings.length) {
        onClose();
        router.refresh();
        return;
      }
      // Show what the server flagged first: refreshing now would drop this dialog with its button
      // (the page offers "Deduct TDS" only while no deduction is live).
      setDone({ number: res.number ?? "", amount: Number(res.amount ?? amount), dueDate: res.dueDate ?? dueDate, warnings });
      setBusy(false);
    } catch (e) {
      setError(errorText(e, "Could not deduct the TDS"));
      setBusy(false);
    }
  }

  if (done) {
    const finish = () => { onClose(); router.refresh(); };
    return (
      <Modal
        key="done"
        open
        onClose={finish}
        title={`TDS ${done.number} recorded`}
        subtitle={`${fmtMoney(done.amount)} on advance ${advance.number}${done.dueDate ? ` · deposit by ${fmtDate(done.dueDate)}` : ""}`}
        footer={(
          <button type="button" onClick={finish} data-autofocus
            className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300">
            Done
          </button>
        )}
      >
        <div className="space-y-2">
          <Note>The advance now carries the TDS; reverse it from the TDS table on this page until it is deposited.</Note>
          {done.warnings.map((w) => <Note key={w} tone="warn">{w}</Note>)}
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      key="form"
      open
      busy={busy}
      onClose={onClose}
      title={`Deduct TDS on advance ${advance.number}`}
      subtitle={`${advance.party} · ${fmtMoney(advance.cash)} paid · PAN ${pan.pan ?? "not available"} (${T.DEDUCTEE_TYPE_LABELS[deducteeType]})`}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Close</Button>
          <Button onClick={submit} disabled={busy || (touched && Object.keys(errors).length > 0)}>
            {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            Deduct {amount > 0 ? fmtMoney(amount) : "TDS"}
          </Button>
        </>
      )}
    >
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate>
        <Field label="Section *" className="sm:col-span-2">
          <Select value={String(sectionId)} onChange={(e) => { setSectionId(Number(e.target.value)); setRateTouched(false); setBaseTouched(false); }}
            aria-invalid={Boolean(show("section")) || undefined} data-autofocus>
            {!section && <option value="0">Choose the section…</option>}
            {sections.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
          </Select>
          {show("section") && <span className="mt-1 block text-xs text-rose-600">{show("section")}</span>}
          {masterMatch && masterMatch.id === sectionId && <span className="mt-1 block text-xs text-slate-500">Section from the party master</span>}
        </Field>
        <Field label="Rate (%) *">
          <Input inputMode="decimal" value={rateTouched ? rate : section ? String(standard.rate) : ""} className="tabular-nums" disabled={!section}
            onChange={(e) => { setRate(e.target.value); setRateTouched(true); }} aria-invalid={Boolean(show("rate")) || undefined} />
          {show("rate")
            ? <span className="mt-1 block text-xs text-rose-600">{show("rate")}</span>
            : section && <span className="mt-1 block text-xs text-slate-500">{T.RATE_BASIS_LABELS[standard.basis]}: {standard.rate}%</span>}
        </Field>
        <Field label="Base — gross amount (₹) *">
          <Input inputMode="decimal" value={baseTouched ? base : section ? String(grossUp) : ""} className="tabular-nums" disabled={!section}
            onChange={(e) => { setBase(e.target.value); setBaseTouched(true); }} aria-invalid={Boolean(show("base")) || undefined} />
          {show("base")
            ? <span className="mt-1 block text-xs text-rose-600">{show("base")}</span>
            : section && <span className="mt-1 block text-xs text-slate-500">Cash {fmtMoney(advance.cash)} grossed up: {fmtMoney(grossUp)}</span>}
        </Field>
        <Field label="Date of deduction *">
          <Input type="date" value={date} min={minDate} max={today} onChange={(e) => setDate(e.target.value)} aria-invalid={Boolean(show("date")) || undefined} />
          {show("date") && <span className="mt-1 block text-xs text-rose-600">{show("date")}</span>}
        </Field>
        {lowerRate && (
          <Field label="Lower-deduction certificate no. *">
            <Input value={certNo} maxLength={40} onChange={(e) => setCertNo(e.target.value)} aria-invalid={Boolean(show("certNo")) || undefined} />
            {show("certNo") && <span className="mt-1 block text-xs text-rose-600">{show("certNo")}</span>}
          </Field>
        )}
        <Field label="Notes" className="sm:col-span-2">
          <Input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. 194C on the fabrication contract advance" />
        </Field>
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
      </form>
      <div className="mt-3 space-y-2">
        <div className="grid grid-cols-3 gap-2 rounded-lg bg-slate-50 p-3 text-center text-xs ring-1 ring-slate-200">
          <div><div className="text-slate-500">TDS</div><div className="mt-0.5 font-semibold tabular-nums text-amber-700">{fmtMoney(amount)}</div></div>
          <div><div className="text-slate-500">Cash paid</div><div className="mt-0.5 font-semibold tabular-nums text-slate-800">{fmtMoney(advance.cash)}</div></div>
          <div><div className="text-slate-500">Advance becomes</div><div className="mt-0.5 font-semibold tabular-nums text-indigo-700">{fmtMoney(r2(advance.cash + amount))}</div></div>
        </div>
        <Note>
          Posts Dr Advances to Suppliers (1150) · Cr TDS Payable (2240) and a TDS settlement document; no cash moves.
          {dueDate ? ` Deposit the tax by ${fmtDate(dueDate)} (challan ITNS 281).` : ""}
        </Note>
        {date > minDate && !errors.date && (
          <Note tone="warn">TDS is due when the advance is paid ({fmtDate(minDate)}): deducting later can attract interest at 1% per month (s.201(1A)(i)).</Note>
        )}
        {!hasPan && <Note tone="warn">The supplier has no valid PAN in the party master: TDS at the higher rate (s.206AA).</Note>}
        {withinSingleLimit && section?.thresholdSingle != null && (
          <Note tone="warn">
            The base is within the single-payment limit of {fmtMoney(section.thresholdSingle)} under {section.code}: TDS is due only once the
            year&apos;s payments to the party cross {section.thresholdAnnual ? `the annual limit of ${fmtMoney(section.thresholdAnnual)}` : "the annual limit"}.
          </Note>
        )}
        {error && <Note tone="error">{error}</Note>}
      </div>
    </Modal>
  );
}
