"use client";
import { fmtMoney, fmtQty, todayISO } from "@/lib/format";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PageHeader, Button, Input, Select, Textarea, Field } from "@/components/ui";
import { MATCH_OVERRIDE_MIN, evaluateMatch, type BillableGrnLine, type MatchLineInput } from "@/lib/vendorBill";

type Line = { description: string; qty: string; rate: string; gstRate: string };
type Pick = { on: boolean; qty: string; rate: string; gstRate: string };
type Mode = "LUMP" | "MATCH";

/** GST slabs offered per line; the API stores each line's rate and sums per-line GST. */
const GST_RATES = ["0", "5", "12", "18", "28"];
const empty: Line = { description: "", qty: "", rate: "", gstRate: "18" };

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const lineAmount = (l: { qty: string; rate: string }) => r2((Number(l.qty) || 0) * (Number(l.rate) || 0));
/** The slabs, plus a GRN line's own GST rate when it is not one of them (40 %, 3 %, …): a matched line keeps its tax. */
const rateOptions = (own?: string) =>
  own && !GST_RATES.includes(own) ? [...GST_RATES, own].sort((a, b) => Number(a) - Number(b)) : GST_RATES;

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function pickOf(l: BillableGrnLine, on: boolean): Pick {
  return { on, qty: String(l.billable), rate: String(l.grnRate), gstRate: String(l.gstRate) };
}

export type HeaderGrnOption = { id: number; number: string; date: string; partyId: number; partyName: string; gross: number; net: number };

export function VendorBillForm({
  suppliers, grns, projects, controls, canOverride, initialPartyId = null, initialGrnId = null, initialLines = null,
  notice = null, backHref = "/vendor-bills",
}: {
  suppliers: { id: number; name: string; creditDays: number | null }[];
  /** Accepted GRNs with no live bill of either kind (header-only link), newest first. */
  grns: HeaderGrnOption[];
  projects: { id: number; code: string; name: string }[];
  controls: { enforceThreeWayMatch: boolean; matchRateTolerancePct: number };
  /** Manager or Approve-PO holder: may record a three-way-match override reason. */
  canOverride: boolean;
  /** Supplier preselected from `?partyId=` / `?grnId=` (validated by the page). */
  initialPartyId?: number | null;
  /** `?grnId=`: open in GRN-line matching with this GRN's remaining unbilled quantity selected. */
  initialGrnId?: number | null;
  /** Billable GRN lines of the initial supplier (server-loaded with `?grnId=`). */
  initialLines?: BillableGrnLine[] | null;
  /** Why a `?grnId=` prefill could not be applied. */
  notice?: string | null;
  /** Where "← Back" goes (the supplier's Party 360 page when opened from it). */
  backHref?: string;
}) {
  const router = useRouter();
  const startsMatched = Boolean(initialGrnId && initialLines?.some((l) => l.grnId === initialGrnId));
  const [mode, setMode] = useState<Mode>(startsMatched ? "MATCH" : "LUMP");
  const [partyId, setPartyId] = useState(initialPartyId ? String(initialPartyId) : "");
  const [grnId, setGrnId] = useState("");
  const [date, setDate] = useState(todayISO());
  const [dueDate, setDueDate] = useState(() => {
    const s = suppliers.find((x) => x.id === initialPartyId);
    return s?.creditDays ? addDays(todayISO(), s.creditDays) : "";
  });
  const [dueTouched, setDueTouched] = useState(false);
  const [notes, setNotes] = useState("");
  const [invoiceNo, setInvoiceNo] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [reverseCharge, setReverseCharge] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [lines, setLines] = useState<Line[]>([{ ...empty }]);
  const [available, setAvailable] = useState<BillableGrnLine[]>(initialLines ?? []);
  const [loadedFor, setLoadedFor] = useState(initialLines && initialPartyId ? String(initialPartyId) : "");
  const [picks, setPicks] = useState<Record<number, Pick>>(() => {
    const out: Record<number, Pick> = {};
    for (const l of initialLines ?? []) out[l.grnLineId] = pickOf(l, l.grnId === initialGrnId);
    return out;
  });
  const [grnFilter, setGrnFilter] = useState(startsMatched && initialGrnId ? String(initialGrnId) : "");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const supplierGrns = partyId ? grns.filter((g) => g.partyId === Number(partyId)) : grns;
  const headerGrn = grns.find((g) => g.id === Number(grnId)) ?? null;

  async function loadLines(forParty: string) {
    if (!forParty || forParty === loadedFor) return;
    setLoading(true);
    setLoadError("");
    try {
      const res = await fetch(`/api/vendor-bills/billable-lines?partyId=${forParty}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not load the supplier's GRN lines");
      const got: BillableGrnLine[] = data.lines ?? [];
      setAvailable(got);
      setPicks(Object.fromEntries(got.map((l) => [l.grnLineId, pickOf(l, false)])));
      setLoadedFor(forParty);
      setGrnFilter("");
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }

  function changeSupplier(value: string) {
    setPartyId(value);
    const s = suppliers.find((x) => x.id === Number(value));
    if (!dueTouched) setDueDate(s?.creditDays ? addDays(date, s.creditDays) : "");
    if (grnId && grns.find((g) => g.id === Number(grnId))?.partyId !== Number(value)) setGrnId("");
    if (value !== loadedFor) {
      setAvailable([]);
      setPicks({});
      setLoadedFor("");
    }
    if (mode === "MATCH") void loadLines(value);
  }

  function changeMode(next: Mode) {
    setMode(next);
    setError("");
    if (next === "MATCH") {
      setGrnId("");
      void loadLines(partyId);
    } else if (!grnId && initialGrnId) {
      // Opened from a GRN (?grnId=): offer it for whole-GRN billing too, while it is still free.
      const g = grns.find((x) => x.id === initialGrnId && x.partyId === Number(partyId));
      if (g) setGrnId(String(g.id));
    }
  }

  function setLine(i: number, k: keyof Line, v: string) {
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, [k]: v } : l)));
  }
  function setPick(id: number, patch: Partial<Pick>) {
    setPicks((p) => ({ ...p, [id]: { ...(p[id] ?? { on: false, qty: "", rate: "", gstRate: "18" }), ...patch } }));
  }

  const shown = grnFilter ? available.filter((l) => l.grnId === Number(grnFilter)) : available;
  const grnChoices = [...new Map(available.map((l) => [l.grnId, l.grnNumber])).entries()];
  const chosen = mode === "MATCH" ? available.filter((l) => picks[l.grnLineId]?.on && Number(picks[l.grnLineId]?.qty) > 0) : [];
  const valid = lines.filter((l) => l.description.trim() && Number(l.qty) > 0 && Number(l.rate) >= 0);

  // Mirrors server/api/apMatch.ts: subtotal = Σ r2(qty×rate); GST = r2(Σ r2(qty×rate) × line rate / 100); none under RCM.
  const priced = [
    ...chosen.map((l) => ({ amount: lineAmount(picks[l.grnLineId]), gstRate: Number(picks[l.grnLineId].gstRate) })),
    ...valid.map((l) => ({ amount: lineAmount(l), gstRate: Number(l.gstRate) })),
  ];
  const subtotal = r2(priced.reduce((s, l) => s + l.amount, 0));
  const lineGst = r2(priced.reduce((s, l) => s + (l.amount * l.gstRate) / 100, 0));
  const gst = reverseCharge ? 0 : lineGst;
  const total = r2(subtotal + gst);
  const rateSet = [...new Set(priced.map((l) => l.gstRate))];
  const gstLabel = reverseCharge ? "GST (reverse charge)" : rateSet.length === 1 ? `GST ${rateSet[0]}%` : "GST (per line)";

  // The same evaluation the server runs at post (src/server/api/apMatch.ts).
  const matchLines: MatchLineInput[] = chosen.map((l, index) => ({
    index,
    grnLineId: l.grnLineId,
    grnNumber: l.grnNumber,
    itemCode: l.itemCode,
    qty: Number(picks[l.grnLineId].qty),
    billRate: r2(Number(picks[l.grnLineId].rate) || 0),
    // The server's reference (PO rate, else the GRN rate; none for a rate-less receipt), as posting judges it.
    refRate: l.refRate,
    refSource: l.refSource,
    gstRate: Number(picks[l.grnLineId].gstRate),
    grnGstRate: l.gstRate,
  }));
  const match = evaluateMatch({
    lines: matchLines,
    header: mode === "LUMP" && headerGrn
      ? { grnId: headerGrn.id, grnNumber: headerGrn.number, billValue: subtotal, grnGross: headerGrn.gross, grnNet: headerGrn.net }
      : null,
    tolerancePct: controls.matchRateTolerancePct,
    enforced: controls.enforceThreeWayMatch,
  });
  const overByLine = new Map(match.lines.map((l) => [l.grnLineId, l]));
  const blocking = controls.enforceThreeWayMatch && match.over;
  const needsInvoiceNo = controls.enforceThreeWayMatch && mode === "MATCH" && chosen.length > 0 && !invoiceNo.trim();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!partyId) { setError("Select the supplier"); return; }
    if (mode === "MATCH" && !chosen.length && !valid.length) { setError("Tick at least one GRN line (or add a charge line)"); return; }
    if (mode === "LUMP" && !valid.length) { setError("Add at least one line with description, qty and rate"); return; }
    for (const l of chosen) {
      if (Number(picks[l.grnLineId].qty) > l.billable + 0.0005) {
        setError(`${l.itemCode} on ${l.grnNumber}: only ${fmtQty(l.billable)} left to bill`);
        return;
      }
    }
    if (needsInvoiceNo) { setError("Enter the supplier invoice number — required for bills matched to GRN lines"); return; }
    const reason = overrideReason.trim();
    if (blocking && canOverride && reason && reason.length < MATCH_OVERRIDE_MIN) {
      setError(`Give an override reason of at least ${MATCH_OVERRIDE_MIN} characters, or leave it empty and override when posting`);
      return;
    }
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/vendor-bills", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          partyId: Number(partyId),
          grnId: mode === "LUMP" && grnId ? Number(grnId) : null,
          date,
          dueDate: dueDate || null,
          notes,
          supplierInvoiceNo: invoiceNo.trim() || null,
          supplierInvoiceDate: invoiceDate || null,
          isReverseCharge: reverseCharge,
          projectId: projectId ? Number(projectId) : null,
          matchOverrideReason: blocking && canOverride && overrideReason.trim() ? overrideReason.trim() : null,
          lines: [
            ...chosen.map((l) => ({
              grnLineId: l.grnLineId,
              qty: r3(Number(picks[l.grnLineId].qty)),
              rate: r2(Number(picks[l.grnLineId].rate) || 0),
              gstRate: Number(picks[l.grnLineId].gstRate),
            })),
            ...valid.map((l) => ({ description: l.description, qty: Number(l.qty), rate: Number(l.rate), gstRate: Number(l.gstRate) })),
          ],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save the bill");
      router.push(`/vendor-bills/${data.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  const tab = (m: Mode, label: string) => (
    <button type="button" onClick={() => changeMode(m)} aria-pressed={mode === m}
      className={`rounded-md px-3 py-1.5 text-xs font-medium ${mode === m ? "bg-indigo-600 text-white" : "bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"}`}>
      {label}
    </button>
  );

  return (
    <form onSubmit={submit}>
      <PageHeader title="New Vendor Bill" subtitle="Suppliers invoice you for goods or services — bill a whole GRN, match GRN lines, or book a service bill"
        actions={<Button type="button" variant="secondary" onClick={() => router.push(backHref)}>← Back</Button>} />
      {notice && <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">{notice}</p>}
      <div className="rounded-lg bg-white p-5 ring-1 ring-slate-200">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          {tab("LUMP", "Whole GRN / services")}
          {tab("MATCH", "Match GRN lines")}
          <span className="text-xs text-slate-500">
            {mode === "MATCH"
              ? "Bill received lines (one bill may cover several GRNs); each line is checked against its PO rate."
              : "Link one GRN to bill it as a whole, or leave it empty for services and other charges."}
          </span>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Supplier" >
            <Select value={partyId} onChange={(e) => changeSupplier(e.target.value)}>
              <option value="">— Select supplier —</option>
              {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="Bill date">
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
          </Field>
          <Field label="Due date" hint={!dueTouched && dueDate ? "From the supplier's credit days" : undefined}>
            <Input type="date" value={dueDate} onChange={(e) => { setDueDate(e.target.value); setDueTouched(true); }} />
          </Field>
          {mode === "LUMP" ? (
            <Field label="Link GRN (optional)">
              <Select value={grnId} onChange={(e) => setGrnId(e.target.value)}>
                <option value="">— None —</option>
                {supplierGrns.map((g) => <option key={g.id} value={g.id}>{g.number} · {g.partyName}</option>)}
              </Select>
            </Field>
          ) : (
            <Field label="Show GRN">
              <Select value={grnFilter} onChange={(e) => setGrnFilter(e.target.value)} disabled={!grnChoices.length}>
                <option value="">All open GRNs</option>
                {grnChoices.map(([id, number]) => <option key={id} value={id}>{number}</option>)}
              </Select>
            </Field>
          )}
          <Field label="Supplier invoice no." hint={controls.enforceThreeWayMatch && mode === "MATCH" ? "Required for matched bills" : "Unique per supplier"}>
            <Input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} maxLength={60} placeholder="e.g. TS/26-27/0142" />
          </Field>
          <Field label="Supplier invoice date">
            <Input type="date" value={invoiceDate} max={date || undefined} onChange={(e) => setInvoiceDate(e.target.value)} />
          </Field>
          <Field label="Project (optional)">
            <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">— None —</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
            </Select>
          </Field>
          <div className="flex items-end pb-2">
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" checked={reverseCharge} onChange={(e) => setReverseCharge(e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
              <span>Reverse charge (RCM) — supplier charges no GST</span>
            </label>
          </div>
        </div>
        {mode === "LUMP" && headerGrn && (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-slate-600">
            <span>
              {headerGrn.number} accepted value <strong className="tabular-nums">{fmtMoney(headerGrn.gross)}</strong>
              {headerGrn.net !== headerGrn.gross && <> · after returns <strong className="tabular-nums">{fmtMoney(headerGrn.net)}</strong></>}
            </span>
            <button type="button" className="font-medium text-indigo-600 hover:text-indigo-800"
              onClick={() => setLines([{ description: `Goods as per ${headerGrn.number}`, qty: "1", rate: String(headerGrn.net), gstRate: "18" }])}>
              Use as one line
            </button>
          </div>
        )}
      </div>

      {mode === "MATCH" && (
        <div className="mt-4 overflow-x-auto rounded-lg bg-white ring-1 ring-slate-200">
          <table className="w-full border-collapse">
            <thead>
              <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="w-8 px-3 py-2">
                  <input type="checkbox" aria-label="Select every shown line" checked={shown.length > 0 && shown.every((l) => picks[l.grnLineId]?.on)}
                    onChange={(e) => setPicks((p) => {
                      const next = { ...p };
                      for (const l of shown) next[l.grnLineId] = { ...(next[l.grnLineId] ?? pickOf(l, false)), on: e.target.checked };
                      return next;
                    })} />
                </th>
                <th className="px-3 py-2 text-left">GRN · item</th>
                <th className="px-3 py-2 text-right">PO rate</th>
                <th className="px-3 py-2 text-right">Left to bill</th>
                <th className="w-28 px-3 py-2 text-left">Qty</th>
                <th className="w-32 px-3 py-2 text-left">Rate</th>
                <th className="w-24 px-3 py-2 text-left">GST %</th>
                <th className="w-32 px-3 py-2 text-right">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {!partyId && <tr><td colSpan={8} className="px-3 py-6 text-center text-sm text-slate-500">Select the supplier to see its accepted GRN lines.</td></tr>}
              {partyId && loading && <tr><td colSpan={8} className="px-3 py-6 text-center text-sm text-slate-500">Loading GRN lines…</td></tr>}
              {partyId && !loading && loadError && <tr><td colSpan={8} className="px-3 py-6 text-center text-sm text-amber-700">{loadError}</td></tr>}
              {partyId && !loading && !loadError && !shown.length && (
                <tr><td colSpan={8} className="px-3 py-6 text-center text-sm text-slate-500">Nothing left to bill line by line for this supplier.</td></tr>
              )}
              {!loading && shown.map((l) => {
                const p = picks[l.grnLineId] ?? pickOf(l, false);
                const m = overByLine.get(l.grnLineId);
                return (
                  <tr key={l.grnLineId} className={p.on ? "" : "opacity-70"}>
                    <td className="px-3 py-2">
                      <input type="checkbox" aria-label={`Bill ${l.itemCode} of ${l.grnNumber}`} checked={p.on} onChange={(e) => setPick(l.grnLineId, { on: e.target.checked })} />
                    </td>
                    <td className="px-3 py-2 text-sm text-slate-700">
                      <span className="font-medium text-slate-900">{l.itemCode}</span> · {l.itemName}
                      <span className="block text-[11px] text-slate-500">{l.grnNumber} · {l.grnDate}{l.poNumber ? ` · ${l.poNumber}` : ""}</span>
                    </td>
                    <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-600">
                      {l.poRate !== null ? fmtMoney(l.poRate, "") : "—"}
                      <span className="block text-[11px] text-slate-400">GRN {fmtMoney(l.grnRate, "")}</span>
                    </td>
                    <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-700" title={`Accepted ${l.accepted}, returned ${l.returned}, billed ${l.billed}, on draft bills ${l.onDrafts}`}>
                      {fmtQty(l.billable)} {l.uom ?? ""}
                      {(l.returned > 0 || l.onDrafts > 0) && (
                        <span className="block text-[11px] text-slate-400">{l.returned > 0 ? `returned ${fmtQty(l.returned)}` : ""}{l.returned > 0 && l.onDrafts > 0 ? " · " : ""}{l.onDrafts > 0 ? `on drafts ${fmtQty(l.onDrafts)}` : ""}</span>
                      )}
                    </td>
                    <td className="px-3 py-2"><Input type="number" min="0" step="any" value={p.qty} disabled={!p.on} onChange={(e) => setPick(l.grnLineId, { qty: e.target.value })} /></td>
                    <td className="px-3 py-2"><Input type="number" min="0" step="any" value={p.rate} disabled={!p.on} onChange={(e) => setPick(l.grnLineId, { rate: e.target.value })} /></td>
                    <td className="px-3 py-2">
                      <Select aria-label={`GST % for ${l.itemCode}`} value={p.gstRate} disabled={!p.on} onChange={(e) => setPick(l.grnLineId, { gstRate: e.target.value })}>
                        {rateOptions(String(l.gstRate)).map((rate) => <option key={rate} value={rate}>{rate}%</option>)}
                      </Select>
                    </td>
                    <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-700">
                      {p.on ? fmtMoney(lineAmount(p), "") : "—"}
                      {p.on && m?.over && <span className="block text-[11px] font-medium text-rose-700">{m.variancePct !== null ? `${m.variancePct}% over ${m.refSource === "GRN" ? "GRN" : "PO"}` : `${m.refSource === "GRN" ? "GRN" : "PO"} rate is 0`}</span>}
                      {p.on && !m?.over && m?.under && <span className="block text-[11px] text-emerald-700">{Math.abs(m.variancePct ?? 0)}% under {m.refSource === "GRN" ? "GRN" : "PO"}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-4 overflow-x-auto rounded-lg bg-white ring-1 ring-slate-200">
        {mode === "MATCH" && <p className="border-b border-slate-100 px-3 py-2 text-xs font-medium text-slate-600">Other charges on the same invoice (freight, packing…) — optional</p>}
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Description / service</th>
              <th className="w-28 px-3 py-2 text-left">Qty</th>
              <th className="w-32 px-3 py-2 text-left">Rate</th>
              <th className="w-24 px-3 py-2 text-left">GST %</th>
              <th className="w-28 px-3 py-2 text-right">Amount</th>
              <th className="w-10" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {lines.map((l, i) => (
              <tr key={i}>
                <td className="px-3 py-2"><Input value={l.description} onChange={(e) => setLine(i, "description", e.target.value)} placeholder={mode === "MATCH" ? "Freight to works" : "CNC machining — batch 7"} /></td>
                <td className="px-3 py-2"><Input type="number" min="0" step="any" value={l.qty} onChange={(e) => setLine(i, "qty", e.target.value)} /></td>
                <td className="px-3 py-2"><Input type="number" min="0" step="any" value={l.rate} onChange={(e) => setLine(i, "rate", e.target.value)} /></td>
                <td className="px-3 py-2">
                  <Select aria-label={`GST % for line ${i + 1}`} value={l.gstRate} onChange={(e) => setLine(i, "gstRate", e.target.value)}>
                    {GST_RATES.map((rate) => <option key={rate} value={rate}>{rate}%</option>)}
                  </Select>
                </td>
                <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-700">
                  {fmtMoney(lineAmount(l), "")}
                  {!reverseCharge && <span className="block text-[11px] text-slate-400">+ GST {fmtMoney(r2((lineAmount(l) * Number(l.gstRate)) / 100), "")}</span>}
                </td>
                <td className="px-2">
                  <button type="button" onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, idx) => idx !== i) : ls))}
                    className="text-xs text-rose-500 hover:text-rose-700">✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="border-t border-slate-100 px-3 py-2">
          <button type="button" onClick={() => setLines((ls) => [...ls, { ...empty }])}
            className="text-xs font-medium text-indigo-600 hover:text-indigo-800">+ Add line</button>
        </div>
      </div>

      {(match.messages.length > 0 || match.warnings.length > 0) && (
        <div className="mt-4 space-y-2 rounded-lg bg-amber-50 p-4 text-sm text-amber-900 ring-1 ring-amber-200">
          <p className="font-semibold">
            Three-way match (tolerance {controls.matchRateTolerancePct}%)
            {match.over && (controls.enforceThreeWayMatch
              ? " — posting is blocked until a manager or an Approve-PO holder overrides it"
              : " — the difference books to purchases (the check is advisory: three-way match is off)")}
          </p>
          <ul className="list-disc space-y-0.5 pl-5 text-xs">
            {match.messages.map((m) => <li key={m} className="text-rose-800">{m}</li>)}
            {match.warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
          {blocking && canOverride && (
            <Field label="Override reason (optional now, or give it when posting)">
              <Input value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} maxLength={500} placeholder="e.g. Price revision agreed by purchase head" />
            </Field>
          )}
        </div>
      )}

      <div className="mt-4 flex items-start justify-between gap-4">
        <div className="w-64">
          <Field label="Notes"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} /></Field>
        </div>
        <div className="ml-auto w-full max-w-xs space-y-1 rounded-lg bg-white p-4 text-sm ring-1 ring-slate-200">
          <div className="flex justify-between text-slate-600"><span>Subtotal</span><span className="tabular-nums">{fmtMoney(subtotal)}</span></div>
          <div className="flex justify-between text-slate-600"><span>{gstLabel}</span><span className="tabular-nums">{fmtMoney(gst)}</span></div>
          <div className="mt-1 flex justify-between border-t border-slate-100 pt-1 font-semibold text-slate-800"><span>Total</span><span className="tabular-nums">{fmtMoney(total)}</span></div>
          {reverseCharge && lineGst > 0 && (
            <p className="pt-1 text-[11px] text-slate-500">GST you pay under reverse charge: {fmtMoney(lineGst)} (not owed to the supplier)</p>
          )}
        </div>
      </div>

      <div className="mt-5 flex items-center gap-3">
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save Vendor Bill"}</Button>
        {error && <span className="rounded-md bg-rose-50 px-3 py-1.5 text-xs text-rose-700 ring-1 ring-rose-200">{error}</span>}
      </div>
    </form>
  );
}
