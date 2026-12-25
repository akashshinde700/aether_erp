"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { todayISO } from "@/lib/format";

type B2bInvoice = { inum: string; val: number };
type Gstr1Res = {
  filing: {
    gstin: string; fp: string;
    b2b: { ctin: string; inv: B2bInvoice[] }[];
    b2cs: unknown[];
    cdnr: unknown[];
    hsn: { hsn: string; uqc: string; rt: number; qty: number; txval: number; camt: number; samt: number; iamt: number }[];
    doc_issue: unknown | null;
  };
  warnings: string[];
  invoiceCount: number;
  company: { gstin: string; name: string };
};

type TaxHeads = { iamt: number; camt: number; samt: number; csamt: number };
type ItcPart = TaxHeads & { count: number; txval: number };

type Gstr3bRes = {
  worksheet: {
    fp: string; gstin: string;
    sup_details: {
      osup_det: { txval: number; iamt: number; camt: number; samt: number };
      isup_rev?: TaxHeads & { txval: number };
    };
    inter_sup: { unreg_details: { pos: number; txval: number; camt: number; samt: number; iamt: number }[] };
    note: string;
  };
  creditNoteValue: number;
  itc?: {
    bills: ItcPart; expenses: ItcPart; supplierDebitNotes: ItcPart; supplierCreditNotes: ItcPart;
    purchaseReturns: ItcPart; reverseCharge: ItcPart; oth: TaxHeads; reversed: TaxHeads; net: TaxHeads;
    warnings: string[];
  };
};

function ItcRow({ label, h, count, sign = "" }: { label: string; h: TaxHeads; count?: number; sign?: string }) {
  // The "less" sign only on amounts that reduce the credit ("0.00", not "− 0.00").
  const cell = (n: number) => `${Math.abs(Number(n ?? 0)) >= 0.005 ? sign : ""}${money(n)}`;
  return (
    <tr className="border-t border-slate-100">
      <td className="px-2 py-1.5 text-slate-600">{label}{count !== undefined && <span className="ml-1 text-xs text-slate-400">({count})</span>}</td>
      <td className="px-2 py-1.5 text-right tabular-nums">{cell(h.iamt)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums">{cell(h.camt)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums">{cell(h.samt)}</td>
    </tr>
  );
}

function ItcTable({ g3 }: { g3: Gstr3bRes }) {
  const itc = g3.itc;
  if (!itc) return null;
  const rcm = g3.worksheet.sup_details.isup_rev;
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
      <div className="text-sm font-semibold text-slate-800">GSTR-3B Table 4 · input tax credit · {g3.worksheet.fp}</div>
      <p className="mt-1 text-xs text-slate-500">From posted vendor bills, expenses with GST, supplier debit / credit notes and processed purchase returns against bills in the period. Intra-state bills split into CGST + SGST, inter-state into IGST.</p>
      <div className="mt-3 overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-wide text-slate-500">
            <tr><th className="px-2 py-1.5">Source</th><th className="px-2 py-1.5 text-right">IGST</th><th className="px-2 py-1.5 text-right">CGST</th><th className="px-2 py-1.5 text-right">SGST</th></tr>
          </thead>
          <tbody>
            <ItcRow label="Vendor bills" h={itc.bills} count={itc.bills.count} />
            <ItcRow label="Expenses" h={itc.expenses} count={itc.expenses.count} />
            <ItcRow label="Supplier debit notes" h={itc.supplierDebitNotes} count={itc.supplierDebitNotes.count} />
            <ItcRow label="Less: supplier credit notes" h={itc.supplierCreditNotes} count={itc.supplierCreditNotes.count} sign="− " />
            <ItcRow label="Less: purchase returns on bills" h={itc.purchaseReturns} count={itc.purchaseReturns.count} sign="− " />
            <tr className="border-t border-slate-200 font-medium"><td colSpan={4} className="px-2 pt-2 text-xs uppercase tracking-wide text-slate-500">Worksheet</td></tr>
            <ItcRow label="4(A)(3) Inward supplies liable to reverse charge" h={itc.reverseCharge} count={itc.reverseCharge.count} />
            <ItcRow label="4(A)(5) All other ITC" h={itc.oth} />
            <ItcRow label="4(B)(2) ITC reversed — others" h={itc.reversed} />
            <tr className="border-t-2 border-slate-200 font-semibold text-slate-800">
              <td className="px-2 py-1.5">4(C) Net ITC available</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{money(itc.net.iamt)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{money(itc.net.camt)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{money(itc.net.samt)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {rcm && (
        <p className="mt-3 text-sm text-slate-600">
          3.1(d) Inward supplies liable to reverse charge: taxable ₹ {money(rcm.txval)} · IGST ₹ {money(rcm.iamt)} · CGST ₹ {money(rcm.camt)} · SGST ₹ {money(rcm.samt)}
        </p>
      )}
      {itc.warnings.length > 0 && (
        <ul className="mt-2 list-disc pl-5 text-xs text-amber-700">{itc.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
      )}
    </div>
  );
}

const money = (n: number | null | undefined) =>
  (Number(n ?? 0)).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Current month in the business timezone (server render and browser agree; avoids hydration drift). */
function monthNow() {
  return todayISO().slice(0, 7);
}

function saveJson(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function downloadXml(endpoint: string, fallbackName: string, onError: (msg: string) => void) {
  onError("");
  try {
    const res = await fetch(endpoint);
    if (!res.ok) {
      const data = await res.json().catch(() => ({})) as { error?: string };
      throw new Error(data.error || "Download failed");
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = fallbackName; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  } catch (e) {
    onError(e instanceof Error ? e.message : "Download failed");
  }
}

export function GstReturnsClient({ canPush }: { canPush: boolean }) {
  const [month, setMonth] = useState(monthNow());
  const [g1, setG1] = useState<Gstr1Res | null>(null);
  const [g3, setG3] = useState<Gstr3bRes | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tallySyncBusy, setTallySyncBusy] = useState(false);
  const [tallySyncMessage, setTallySyncMessage] = useState("");
  const [tallySyncError, setTallySyncError] = useState("");
  const [from, setFrom] = useState(() => todayISO(new Date(Date.now() - 30 * 86400000)));
  const [to, setTo] = useState(() => todayISO());

  // Send YYYY-MM directly (API accepts YYYY-MM or MMYYYY; compacting to YYYYMM was inverted).
  const fetchPeriod = useCallback(async (targetMonth: string, signal?: { cancelled: boolean }) => {
    setBusy(true); setError("");
    try {
      const qs = encodeURIComponent(targetMonth);
      const [r1, r3] = await Promise.all([
        fetch(`/api/reports/gstr-1?period=${qs}`),
        fetch(`/api/reports/gstr-3b?period=${qs}`),
      ]);
      const d1 = (await r1.json().catch(() => ({}))) as Gstr1Res & { error?: string };
      const d3 = (await r3.json().catch(() => ({}))) as Gstr3bRes & { error?: string };
      if (!r1.ok) throw new Error(d1.error || "GSTR-1 failed");
      if (!r3.ok) throw new Error(d3.error || "GSTR-3B failed");
      if (!signal?.cancelled) {
        setG1(d1);
        setG3(d3);
      }
    } catch (e) {
      if (!signal?.cancelled) setError(e instanceof Error ? e.message : "Failed to load GST returns");
    } finally {
      if (!signal?.cancelled) setBusy(false);
    }
  }, []);

  useEffect(() => {
    const signal = { cancelled: false };
    const timer = setTimeout(() => { void fetchPeriod(month, signal); }, 0);
    return () => {
      signal.cancelled = true;
      clearTimeout(timer);
    };
  }, [month, fetchPeriod]);

  const load = () => { void fetchPeriod(month); };

  async function syncToTally(type: "parties" | "items" | "vouchers") {
    setTallySyncBusy(true); setTallySyncError(""); setTallySyncMessage("");
    try {
      const res = await fetch("/api/reports/tally-sync", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ type, from, to }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; message?: string };
      if (!res.ok || data.ok === false) throw new Error(data.error || data.message || "Tally import failed");
      setTallySyncMessage(data.message || "Tally sync completed.");
    } catch (e) {
      setTallySyncError(e instanceof Error ? e.message : "Tally sync failed");
    } finally {
      setTallySyncBusy(false);
    }
  }

  const f = g1?.filing;
  const taxTotals = f
    ? {
      camt: f.hsn.reduce((s, r) => s + r.camt, 0),
      samt: f.hsn.reduce((s, r) => s + r.samt, 0),
      iamt: f.hsn.reduce((s, r) => s + r.iamt, 0),
      txval: f.hsn.reduce((s, r) => s + r.txval, 0),
    }
    : null;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <label className="text-xs font-medium text-slate-500">
          Return period
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)}
            className="mt-1 block rounded-md border-0 px-3 py-1.5 text-sm ring-1 ring-slate-200" />
        </label>
        <button onClick={load} disabled={busy}
          className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-40">
          {busy ? "Building…" : "Rebuild"}
        </button>
        {g1 && (
          <div className="ml-auto flex flex-wrap gap-2">
            <button onClick={() => saveJson(`gstr1-${month}.json`, f)}
              className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700">Download GSTR-1 JSON</button>
            {g3 && (
              <button onClick={() => saveJson(`gstr3b-${month}.json`, g3.worksheet)}
                className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700">Download GSTR-3B JSON</button>
            )}
          </div>
        )}
      </div>

      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}

      {g1 && g3 && f && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label="Invoices in period" value={String(g1.invoiceCount)} />
            <Stat label="Taxable value" value={`₹ ${money(taxTotals?.txval)}`} />
            <Stat label="CGST + SGST" value={`₹ ${money((taxTotals?.camt ?? 0) + (taxTotals?.samt ?? 0))}`} />
            <Stat label="IGST" value={`₹ ${money(taxTotals?.iamt)}`} />
            <Stat label="Credit notes netted (3B)" value={`₹ ${money(g3.creditNoteValue)}`} />
          </div>

          {g1.warnings.length > 0 && (
            <div className="rounded-xl bg-amber-50 p-4 ring-1 ring-amber-200">
              <div className="text-sm font-semibold text-amber-900">GST warnings — items without an HSN code</div>
              <ul className="mt-1 list-inside list-disc text-xs text-amber-800">
                {g1.warnings.slice(0, 8).map((w, i) => <li key={i}>{w}</li>)}
                {g1.warnings.length > 8 && <li>…and {g1.warnings.length - 8} more</li>}
              </ul>
              <Link href="/hsn-approvals" className="mt-2 inline-block text-xs font-semibold text-amber-900 underline">Open HSN Approvals →</Link>
            </div>
          )}

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
              <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">B2B — registered buyers ({f.b2b.length})</div>
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                    <th className="px-3 py-2 text-left">Buyer GSTIN</th>
                    <th className="px-3 py-2 text-left">Invoices</th>
                    <th className="px-3 py-2 text-right">Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {f.b2b.map((b) => (
                    <tr key={b.ctin}>
                      <td className="px-3 py-2 font-mono text-xs">{b.ctin}</td>
                      <td className="px-3 py-2 text-xs text-slate-600">{b.inv.map((i) => i.inum).join(", ")}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(b.inv.reduce((s, i) => s + i.val, 0))}</td>
                    </tr>
                  ))}
                  {f.b2b.length === 0 && <tr><td colSpan={3} className="px-3 py-5 text-center text-slate-400">No B2B invoices in the period.</td></tr>}
                </tbody>
              </table>
            </div>

            <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
              <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">HSN summary</div>
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                    <th className="px-3 py-2 text-left">HSN</th>
                    <th className="px-3 py-2 text-left">UQC</th>
                    <th className="px-3 py-2 text-right">Qty</th>
                    <th className="px-3 py-2 text-right">Taxable</th>
                    <th className="px-3 py-2 text-right">CGST</th>
                    <th className="px-3 py-2 text-right">SGST</th>
                    <th className="px-3 py-2 text-right">IGST</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {f.hsn.map((h) => (
                    <tr key={`${h.hsn}-${h.rt}`}>
                      <td className="px-3 py-2 font-mono text-xs">{h.hsn}</td>
                      <td className="px-3 py-2 text-xs">{h.uqc}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{h.qty.toLocaleString("en-IN")}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(h.txval)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(h.camt)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(h.samt)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(h.iamt)}</td>
                    </tr>
                  ))}
                  {f.hsn.length === 0 && <tr><td colSpan={7} className="px-3 py-5 text-center text-slate-400">No HSN-coded lines in the period.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
              <div className="text-sm font-semibold text-slate-800">GSTR-3B worksheet · {g3.worksheet.fp}</div>
              <dl className="mt-2 space-y-1 text-sm">
                <Row k="Outward taxable value (net of credit notes)" v={`₹ ${money(g3.worksheet.sup_details.osup_det.txval)}`} />
                <Row k="CGST" v={`₹ ${money(g3.worksheet.sup_details.osup_det.camt)}`} />
                <Row k="SGST" v={`₹ ${money(g3.worksheet.sup_details.osup_det.samt)}`} />
                <Row k="IGST" v={`₹ ${money(g3.worksheet.sup_details.osup_det.iamt)}`} />
                {g3.worksheet.inter_sup.unreg_details.map((u) => (
                  <Row key={u.pos} k={`Inter-state B2C · POS ${u.pos}`} v={`₹ ${money(u.txval)} (IGST ₹ ${money(u.iamt)})`} />
                ))}
              </dl>
              <p className="mt-3 text-xs text-slate-400">{g3.worksheet.note}</p>
            </div>

            <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
              <div className="text-sm font-semibold text-slate-800">Tally XML exports</div>
              <p className="mt-1 text-xs text-slate-500">Download XML for manual import, or push directly to Tally over your private LAN. Required ledgers (Sales Account, Output CGST/SGST/IGST, Round Off) must already exist in the Tally company.</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => void downloadXml("/api/reports/tally-masters?type=parties", "tally-parties.xml", setTallySyncError)} className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700">Download parties XML</button>
                {canPush && <button type="button" onClick={() => syncToTally("parties")} disabled={tallySyncBusy} className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40">{tallySyncBusy ? "Sending…" : "Push parties to Tally"}</button>}
                <button type="button" onClick={() => void downloadXml("/api/reports/tally-masters?type=items", "tally-items.xml", setTallySyncError)} className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700">Download items XML</button>
                {canPush && <button type="button" onClick={() => syncToTally("items")} disabled={tallySyncBusy} className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40">{tallySyncBusy ? "Sending…" : "Push items to Tally"}</button>}
              </div>
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <label className="text-xs font-medium text-slate-500">From
                  <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="mt-1 block rounded-md border-0 px-2 py-1 text-xs ring-1 ring-slate-200" />
                </label>
                <label className="text-xs font-medium text-slate-500">To
                  <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="mt-1 block rounded-md border-0 px-2 py-1 text-xs ring-1 ring-slate-200" />
                </label>
                <button type="button" onClick={() => void downloadXml(`/api/reports/tally-vouchers?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, `tally-vouchers-${from}-${to}.xml`, setTallySyncError)} className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700">Download vouchers XML</button>
                {canPush && <button type="button" onClick={() => syncToTally("vouchers")} disabled={tallySyncBusy} className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40">{tallySyncBusy ? "Sending…" : "Push vouchers to Tally"}</button>}
              </div>
              {tallySyncMessage && <p className="mt-3 rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-800 ring-1 ring-emerald-200">{tallySyncMessage}</p>}
              {tallySyncError && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{tallySyncError}</p>}
              <p className="mt-3 text-[11px] text-slate-400">Direct push requires Tally’s HTTP server enabled on port 9000 and TALLY_ENDPOINT set on the ERP server to a private LAN address. Only Admin/Manager can push. Always confirm imports in Tally before retrying; XML is also available for manual import.</p>
            </div>

            <ItcTable g3={g3} />
          </div>
        </>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{label}</div>
      <div className="mt-1 text-lg font-bold text-slate-900">{value}</div>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-slate-50 pb-1">
      <dt className="text-slate-600">{k}</dt>
      <dd className="font-medium tabular-nums text-slate-900">{v}</dd>
    </div>
  );
}
