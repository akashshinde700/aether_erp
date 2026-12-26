"use client";
import { todayISO } from "@/lib/format";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Select, Textarea, Field, PageHeader } from "./ui";
import { fmtMoney } from "../lib/format";
import { Plus, Trash2 } from "lucide-react";
import { SearchSelect, toSearchOptions, type SearchSelectOption } from "./SearchSelect";

export type ItemOpt = {
  id: number; code: string; name: string;
  saleRate?: number | null; purchaseRate?: number | null;
  gstRate?: number | null; weightKg?: number | null;
};
export type PartyOpt = { id: number; name: string; stateCode?: number | null };
export type AccountOpt = { id: number; code: string; name: string };
export type Option = { value: string | number; label: string };

export type HeaderField = {
  key: string; label: string;
  type: "date" | "select" | "text" | "number" | "textarea";
  opts?: Option[];
  required?: boolean; defaultValue?: string | number; placeholder?: string; wide?: boolean; hint?: string;
  fromParty?: "stateCode"; // internal: track selected party
};
export type LineCol = {
  key: string; label: string;
  kind: "item" | "text" | "number" | "select" | "account";
  opts?: Option[];
  step?: string; placeholder?: string; width?: string; readOnly?: boolean;
  suggest?: string[]; // free text with autocomplete suggestions (datalist)
};

/**
 * Generic document create-form: header fields + line-items editor + GST-aware
 * totals preview. POSTs { ...headers, lines } to `endpoint` and redirects to the
 * created document detail page.
 */
export function DocForm({
  title, subtitle, endpoint, headers, lineCols, lineInit, items,
  parties, companyState = 27, taxMode = "gst", usePurchaseRate = false,
  successBase, submitLabel = "Create", back, defaultLines, defaults,
}: {
  title: string; subtitle?: string; endpoint: string;
  headers: HeaderField[]; lineCols: LineCol[]; lineInit: Record<string, string | number>;
  items?: ItemOpt[]; parties?: PartyOpt[]; accounts?: AccountOpt[];
  companyState?: number; taxMode?: "gst" | "plain"; usePurchaseRate?: boolean;
  successBase: string; submitLabel?: string; back?: string;
  /** Prefilled line rows (e.g. "create invoice from sales order" automation). */
  defaultLines?: Record<string, string | number>[];
  /** Prefilled header values (override header defaultValue). */
  defaults?: Record<string, string | number>;
}) {
  const router = useRouter();
  const [hv, setHv] = useState<Record<string, string | number>>(() => {
    const v: Record<string, string | number> = {};
    for (const f of headers) {
      if (f.type === "date" && !f.defaultValue) v[f.key] = todayISO();
      // Do not silently pre-select the first option; callers set defaultValue explicitly when desired.
      else if (f.type === "select") v[f.key] = f.defaultValue ?? "";
      else v[f.key] = f.defaultValue ?? "";
    }
    return { ...v, ...defaults };
  });
  const [lines, setLines] = useState<Record<string, string | number>[]>(() => {
    const blank = () => {
      const l: Record<string, string | number> = { ...lineInit };
      for (const c of lineCols) {
        if (l[c.key] === undefined) l[c.key] = "";
      }
      return l;
    };
    const pre = (defaultLines ?? []).map((row) => {
      const l = blank();
      for (const c of lineCols) {
        if (row[c.key] !== undefined && row[c.key] !== null) l[c.key] = row[c.key];
      }
      return l;
    });
    return pre.length ? pre : [blank()];
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function initLine(): Record<string, string | number> {
    const l: Record<string, string | number> = { ...lineInit };
    for (const c of lineCols) {
      if (l[c.key] === undefined) l[c.key] = "";
    }
    return l;
  }

  const itemMap = useMemo(() => {
    const m = new Map<number, ItemOpt>();
    (items ?? []).forEach((i) => m.set(i.id, i));
    return m;
  }, [items]);

  // Type-ahead options (the submitted values are unchanged: the option value as a string).
  const headerOptions = useMemo(
    () => Object.fromEntries(headers.map((f) => [f.key, toSearchOptions(f.opts)])) as Record<string, SearchSelectOption[]>,
    [headers],
  );
  const colOptions = useMemo(
    () => Object.fromEntries(lineCols.map((c) => [c.key, toSearchOptions(c.opts)])) as Record<string, SearchSelectOption[]>,
    [lineCols],
  );
  const itemOptions = useMemo<SearchSelectOption[]>(() => (items ?? []).map((it) => {
    const rate = usePurchaseRate ? it.purchaseRate : it.saleRate;
    const sub = [rate != null && rate !== 0 ? fmtMoney(rate) : null, it.gstRate != null ? `GST ${it.gstRate}%` : null].filter(Boolean).join(" · ");
    return { value: it.id, label: `${it.code} · ${it.name}`, sub: sub || undefined };
  }), [items, usePurchaseRate]);

  const qtyKey = lineCols.find((c) => /qty/i.test(c.key))?.key ?? "qty";
  const rateKey = lineCols.find((c) => /rate/i.test(c.key) && c.kind === "number")?.key;
  // Journals have Debit/Credit columns instead of qty × rate: show Dr/Cr totals and the difference.
  const isJournal = lineCols.some((c) => c.key === "debit") && lineCols.some((c) => c.key === "credit");
  const journalTotals = useMemo(() => {
    if (!isJournal) return null;
    const dr = lines.reduce((sum, l) => sum + (Number(l.debit ?? 0) || 0), 0);
    const cr = lines.reduce((sum, l) => sum + (Number(l.credit ?? 0) || 0), 0);
    const round = (n: number) => Math.round(n * 100) / 100;
    return { dr: round(dr), cr: round(cr), diff: round(dr - cr) };
  }, [isJournal, lines]);

  const totals = useMemo(() => {
    const subtotal = lines.reduce((s, l) => {
      const qty = Number(l[qtyKey] ?? 0) || 0;
      const rate = rateKey ? Number(l[rateKey] ?? 0) || 0 : 0;
      return s + qty * rate;
    }, 0);
    const discount = Math.min(Math.max(Number(hv.discount ?? 0) || 0, 0), Math.max(subtotal, 0));
    const taxableTotal = Math.max(0, subtotal - discount);
    if (taxMode !== "gst" || !parties) return { subtotal, discount, cgst: 0, sgst: 0, igst: 0, total: taxableTotal };
    const party = parties.find((p) => String(p.id) === String(hv.partyId));
    const intra = (party?.stateCode ?? companyState) === companyState;
    const factor = subtotal > 0 ? taxableTotal / subtotal : 0;
    let cgst = 0, sgst = 0, igst = 0;
    for (const l of lines) {
      const qty = Number(l[qtyKey] ?? 0) || 0;
      const rate = rateKey ? Number(l[rateKey] ?? 0) || 0 : 0;
      const item = itemMap.get(Number(l.itemId));
      const gstRate = Number(item?.gstRate ?? l.gstRate ?? 0) || 0;
      const tax = qty * rate * factor * (gstRate / 100);
      if (intra) { cgst += tax / 2; sgst += tax / 2; } else igst += tax;
    }
    const c = Math.round(cgst * 100) / 100;
    const s = Math.round(sgst * 100) / 100;
    const ig = Math.round(igst * 100) / 100;
    const total = taxableTotal + c + s + ig;
    return { subtotal, discount, cgst: c, sgst: s, igst: ig, total };
  }, [lines, hv.partyId, hv.discount, parties, companyState, taxMode, itemMap, qtyKey, rateKey]);

  function setLine(i: number, key: string, value: string | number) {
    setLines((ls) => ls.map((l, idx) => {
      if (idx !== i) return l;
      const next = { ...l, [key]: value };
      if (key === "itemId" && items) {
        const it = itemMap.get(Number(value));
        if (it) {
          if (rateKey && next[rateKey] !== undefined) {
            next[rateKey] = usePurchaseRate ? (it.purchaseRate ?? 0) : (it.saleRate ?? 0);
          }
          if (next.description !== undefined && !next.description) next.description = it.name;
        }
      }
      return next;
    }));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      const payload = { ...hv, lines: lines.filter((l) => hasContent(l)) };
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      const createdId = data.id ?? data.doc?.id;
      router.push(createdId ? `${successBase}/${createdId}` : successBase);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  function hasContent(l: Record<string, string | number>) {
    return lineCols.some((c) => String(l[c.key] ?? "").trim() !== "");
  }

  const partyState = parties?.find((p) => String(p.id) === String(hv.partyId))?.stateCode;

  return (
    <form onSubmit={submit}>
      <PageHeader title={title} subtitle={subtitle} actions={
        <>
          {back && <Button variant="secondary" onClick={() => router.push(back)}>Cancel</Button>}
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : submitLabel}</Button>
        </>
      } />
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          {headers.map((f) => (
            <Field key={f.key} label={f.label} className={f.wide ? "sm:col-span-2" : ""}
              hint={f.hint ?? (f.key === "partyId" && partyState != null ? `GST state ${String(partyState).padStart(2, "0")} ${partyState === companyState ? "(intra-state: CGST+SGST)" : "(inter-state: IGST)"}` : undefined)}>
              {f.type === "select" && wantsSearch(f.key, f.opts) ? (
                <SearchSelect value={hv[f.key]} required={f.required} label={f.label} placeholder="Select…"
                  options={headerOptions[f.key]} onChange={(v) => setHv((s) => ({ ...s, [f.key]: v }))} />
              ) : f.type === "select" ? (
                <Select value={hv[f.key]} required={f.required} onChange={(e) => setHv((s) => ({ ...s, [f.key]: e.target.value }))}>
                  {!hasBlankOption(f.opts) && <option value="">Select…</option>}
                  {f.opts?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              ) : f.type === "textarea" ? (
                <Textarea value={hv[f.key]} placeholder={f.placeholder} onChange={(e) => setHv((s) => ({ ...s, [f.key]: e.target.value }))} />
              ) : (
                <Input type={f.type} step={f.type === "number" ? "any" : undefined} value={hv[f.key]} required={f.required}
                  placeholder={f.placeholder} onChange={(e) => setHv((s) => ({ ...s, [f.key]: e.target.value }))} />
              )}
            </Field>
          ))}
        </div>

        {/* Line items */}
        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                {lineCols.map((c) => <th key={c.key} className="px-2 py-2 text-left font-semibold">{c.label}</th>)}
                <th className="w-10" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {lines.map((l, i) => (
                <tr key={i}>
                  {lineCols.map((c) => (
                    <td key={c.key} className="px-2 py-1.5">
                      {c.kind === "item" ? (
                        <SearchSelect value={l[c.key]} onChange={(v) => setLine(i, c.key, v)} className="!py-1 min-w-44"
                          options={itemOptions} placeholder="Select item…" clearable={false}
                          label={c.label} aria-label={`${c.label}, line ${i + 1}`} />
                      ) : (c.kind === "account" || (c.kind === "select" && wantsSearch(c.key, c.opts))) ? (
                        <SearchSelect value={l[c.key]} onChange={(v) => setLine(i, c.key, v)} className="!py-1 min-w-36"
                          options={colOptions[c.key]} placeholder="Select…" clearable={false}
                          label={c.label} aria-label={`${c.label}, line ${i + 1}`} />
                      ) : c.kind === "select" ? (
                        <Select value={l[c.key]} onChange={(e) => setLine(i, c.key, e.target.value)} className="!py-1 min-w-36"
                          aria-label={`${c.label}, line ${i + 1}`}>
                          {!hasBlankOption(c.opts) && <option value="">Select…</option>}
                          {c.opts?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </Select>
                      ) : (
                        <>
                          <Input type={c.kind === "number" ? "number" : "text"} step={c.step ?? "any"} placeholder={c.placeholder}
                            value={l[c.key]} readOnly={c.readOnly} list={c.suggest ? `dl-${c.key}` : undefined}
                            aria-label={`${c.label}, line ${i + 1}`}
                            onChange={(e) => setLine(i, c.key, e.target.value)}
                            className={c.suggest ? "!py-1 min-w-36" : "!py-1 !w-24"} />
                          {c.suggest && (
                            <datalist id={`dl-${c.key}`}>
                              {c.suggest.map((s) => <option key={s} value={s} />)}
                            </datalist>
                          )}
                        </>
                      )}
                    </td>
                  ))}
                  <td className="px-2">
                    <button type="button" onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, x) => x !== i) : ls))}
                      className="text-slate-400 hover:text-rose-500" aria-label={`Remove line ${i + 1}`}><Trash2 className="h-4 w-4" aria-hidden="true" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setLines((ls) => [...ls, initLine()])}>
          <Plus className="h-3.5 w-3.5" /> Add line
        </Button>

        {/* Totals preview: Dr/Cr for journals, money only when lines carry a rate. */}
        {journalTotals && (
          <div className="mt-4 ml-auto w-full max-w-xs space-y-1 text-sm">
            <Row label="Debit total" value={fmtMoney(journalTotals.dr)} />
            <Row label="Credit total" value={fmtMoney(journalTotals.cr)} />
            <div className={`flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold ${journalTotals.diff === 0 ? "text-emerald-700" : "text-rose-700"}`}>
              <span>Difference</span><span className="tabular-nums">{fmtMoney(Math.abs(journalTotals.diff))}{journalTotals.diff === 0 ? " · balanced" : journalTotals.diff > 0 ? " Dr" : " Cr"}</span>
            </div>
          </div>
        )}
        {!journalTotals && rateKey && (
        <div className="mt-4 ml-auto w-full max-w-xs space-y-1 text-sm">
          <Row label="Subtotal" value={fmtMoney(totals.subtotal)} />
          {taxMode === "gst" && parties && (
            <>
              {totals.cgst > 0 && <Row label="CGST" value={fmtMoney(Math.round(totals.cgst * 100) / 100)} />}
              {totals.sgst > 0 && <Row label="SGST" value={fmtMoney(Math.round(totals.sgst * 100) / 100)} />}
              {totals.igst > 0 && <Row label="IGST" value={fmtMoney(Math.round(totals.igst * 100) / 100)} />}
            </>
          )}
          <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
            <span>Total</span><span>{fmtMoney(Math.round(totals.total * 100) / 100)}</span>
          </div>
        </div>
        )}
      </div>
    </form>
  );
}

/** Entity pickers (party, item, account…) and long lists get the type-ahead select. */
const SEARCHABLE_KEY = /(party|customer|supplier|vendor|item|account)/i;
function wantsSearch(key: string, opts?: Option[]): boolean {
  return (SEARCHABLE_KEY.test(key) && /Id$/.test(key)) || (opts?.length ?? 0) > 8;
}

/** Callers often include their own "— none —" option with value ""; don't add a second blank. */
function hasBlankOption(opts?: Option[]): boolean {
  return Boolean(opts?.some((o) => String(o.value) === ""));
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between text-slate-600">
      <span>{label}</span><span className="tabular-nums">{value}</span>
    </div>
  );
}
