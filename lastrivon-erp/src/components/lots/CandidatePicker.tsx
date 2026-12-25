"use client";

import { useState, type KeyboardEvent } from "react";
import { Eraser, ScanLine, Sparkles } from "lucide-react";
import { Button, Input, cn } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { LOT_STATUS_LABEL, normalizeCode, round3, type LotStatusName } from "@/lib/lots";
import { ExpiryChip } from "./LotBits";

export type PickCandidate = {
  lotId: number; lotNo: string; supplierLotNo: string | null; status: string; expiryDate: string | null; mfgDate: string | null;
  receivedAt: string; available: number; pickable: boolean; blocked: string | null; suggested: number;
  serials: { id: number; serialNo: string }[];
};

export type PickState = Record<number, { qty: string; serialIds: number[] }>;

const EPS = 0.0005;
const isSerialLot = (c: PickCandidate, serialTracked: boolean) => serialTracked && c.serials.length > 0;

/** FEFO suggestion as the starting pick: suggested quantities, and the first serials of serial lots. */
export function suggestedPicks(candidates: PickCandidate[], serialTracked: boolean): PickState {
  const out: PickState = {};
  for (const c of candidates) {
    if (!c.pickable || c.suggested <= 0) continue;
    if (isSerialLot(c, serialTracked)) {
      const ids = c.serials.slice(0, Math.round(c.suggested)).map((s) => s.id);
      out[c.lotId] = { qty: String(ids.length), serialIds: ids };
    } else {
      out[c.lotId] = { qty: String(c.suggested), serialIds: [] };
    }
  }
  return out;
}

export function pickQty(c: PickCandidate, picks: PickState, serialTracked: boolean): number {
  const p = picks[c.lotId];
  if (!p) return 0;
  if (isSerialLot(c, serialTracked)) return p.serialIds.length;
  const n = Number(p.qty);
  return Number.isFinite(n) && n > 0 ? round3(n) : 0;
}

/** Problems per lot and for the whole line (over the open quantity). */
export function pickCheck(candidates: PickCandidate[], picks: PickState, remaining: number, uom: string, serialTracked: boolean) {
  const problems: Record<number, string> = {};
  let total = 0;
  for (const c of candidates) {
    const p = picks[c.lotId];
    if (!p) continue;
    const raw = p.qty.trim();
    const q = pickQty(c, picks, serialTracked);
    if (!isSerialLot(c, serialTracked) && raw && (!Number.isFinite(Number(raw)) || Number(raw) < 0)) problems[c.lotId] = "Enter a valid quantity";
    else if (q > 0 && !c.pickable) problems[c.lotId] = c.blocked ?? "This lot cannot be used";
    else if (q > c.available + EPS) problems[c.lotId] = `Only ${fmtQty(c.available)} ${uom} available`;
    else if (serialTracked && !isSerialLot(c, serialTracked) && q > 0 && Math.abs(q - Math.round(q)) > 1e-9) problems[c.lotId] = "Whole units only";
    total = round3(total + q);
  }
  const over = total > remaining + EPS ? `Picked ${fmtQty(total)} ${uom}, but only ${fmtQty(remaining)} ${uom} is open on this line` : null;
  return { problems, total, over, ok: !over && Object.keys(problems).length === 0 };
}

/** The picks as API rows: { lotId, qty, serialIds } for lots with a quantity. */
export function pickRows(candidates: PickCandidate[], picks: PickState, serialTracked: boolean) {
  return candidates
    .map((c) => ({ c, qty: pickQty(c, picks, serialTracked) }))
    .filter((x) => x.qty > 0)
    .map(({ c, qty }) => ({ lotId: c.lotId, qty, serialIds: isSerialLot(c, serialTracked) ? picks[c.lotId]?.serialIds ?? [] : [] }));
}

function SerialPicker({ c, ids, onChange }: { c: PickCandidate; ids: number[]; onChange: (ids: number[]) => void }) {
  const [scan, setScan] = useState("");
  const [msg, setMsg] = useState("");
  const chosen = new Set(ids);
  function onScan(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const code = normalizeCode(scan);
    if (!code) return;
    const hit = c.serials.find((s) => s.serialNo === code);
    if (!hit) setMsg(`${code} is not an in-stock serial of lot ${c.lotNo}`);
    else if (chosen.has(hit.id)) setMsg(`${code} is already selected`);
    else { onChange([...ids, hit.id]); setMsg(`Added ${code}`); }
    setScan("");
  }
  return (
    <div className="mt-2 rounded-md bg-slate-50 p-2 ring-1 ring-inset ring-slate-200">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[10rem] flex-1">
          <ScanLine className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" aria-hidden />
          <Input aria-label={`Scan a serial of lot ${c.lotNo}`} value={scan} onChange={(e) => setScan(e.target.value)} onKeyDown={onScan}
            placeholder="Scan or type a serial, Enter" className="pl-7 font-mono text-xs" />
        </div>
        <span className="text-[11px] tabular-nums text-slate-500">{ids.length} of {c.serials.length} selected</span>
        {ids.length > 0 && <button type="button" onClick={() => onChange([])} className="text-[11px] text-slate-500 underline hover:text-slate-700">Clear</button>}
      </div>
      {msg && <p className="mt-1 text-[11px] text-slate-500" aria-live="polite">{msg}</p>}
      <div className="mt-2 flex max-h-36 flex-wrap gap-1 overflow-y-auto">
        {c.serials.map((s) => {
          const on = chosen.has(s.id);
          return (
            <label key={s.id} className={cn(
              "relative inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] ring-1 focus-within:ring-2 focus-within:ring-indigo-300",
              on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-200 hover:bg-indigo-50",
            )}>
              <input type="checkbox" className="sr-only" checked={on}
                onChange={() => onChange(on ? ids.filter((x) => x !== s.id) : [...ids, s.id])} />
              {s.serialNo}
            </label>
          );
        })}
      </div>
    </div>
  );
}

/** Lots of one item / warehouse in FEFO order with the quantity (or serials) to take from each. */
export function CandidatePicker({
  candidates, picks, onChange, remaining, uom, serialTracked, showErrors, day,
}: {
  candidates: PickCandidate[]; picks: PickState; onChange: (p: PickState) => void; remaining: number; uom: string;
  serialTracked: boolean; showErrors: boolean; day: string;
}) {
  const check = pickCheck(candidates, picks, remaining, uom, serialTracked);
  const set = (lotId: number, patch: Partial<{ qty: string; serialIds: number[] }>) => {
    const cur = picks[lotId] ?? { qty: "", serialIds: [] };
    onChange({ ...picks, [lotId]: { ...cur, ...patch } });
  };
  if (!candidates.length) {
    return <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-inset ring-amber-200">No lot of this item holds stock in this warehouse on {fmtDate(day)}. Record the receipt or opening lots first.</p>;
  }
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={cn("text-xs tabular-nums", check.over ? "font-semibold text-rose-700" : "text-slate-600")} aria-live="polite">
          Picked {fmtQty(check.total)} of {fmtQty(remaining)} {uom}
        </span>
        <div className="flex gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => onChange(suggestedPicks(candidates, serialTracked))} title="Earliest expiry first, then the oldest receipt">
            <Sparkles className="h-3.5 w-3.5" aria-hidden /> FEFO fill
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onChange({})}><Eraser className="h-3.5 w-3.5" aria-hidden /> Clear</Button>
        </div>
      </div>
      <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
        <table className="w-full min-w-[640px] border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-2 py-1.5">#</th>
              <th className="px-2 py-1.5">Lot</th>
              <th className="px-2 py-1.5">Expiry</th>
              <th className="px-2 py-1.5">Received</th>
              <th className="px-2 py-1.5 text-right">Available</th>
              <th className="px-2 py-1.5">Take</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 bg-white">
            {candidates.map((c, i) => {
              const serialLot = isSerialLot(c, serialTracked);
              const p = picks[c.lotId];
              const problem = check.problems[c.lotId];
              return (
                <tr key={c.lotId} className={cn("align-top", !c.pickable && "bg-slate-50/70 text-slate-400")}>
                  <td className="px-2 py-1.5 text-xs tabular-nums text-slate-400">{i + 1}</td>
                  <td className="px-2 py-1.5">
                    <div className="font-mono text-xs font-semibold text-slate-800">{c.lotNo}</div>
                    {c.supplierLotNo && <div className="text-[11px] text-slate-500">Supplier lot {c.supplierLotNo}</div>}
                    {!c.pickable && <div className="text-[11px] font-medium text-rose-600">{c.blocked ?? LOT_STATUS_LABEL[c.status as LotStatusName] ?? c.status}</div>}
                    {c.pickable && c.suggested > 0 && <div className="text-[11px] text-emerald-700">FEFO suggests {fmtQty(c.suggested)} {uom}</div>}
                  </td>
                  <td className="px-2 py-1.5"><ExpiryChip expiry={c.expiryDate} today={day} compact /></td>
                  <td className="px-2 py-1.5 text-xs">{fmtDate(c.receivedAt)}</td>
                  <td className="px-2 py-1.5 text-right text-xs tabular-nums">{fmtQty(c.available)} {uom}</td>
                  <td className="px-2 py-1.5">
                    {serialLot ? (
                      c.pickable ? <SerialPicker c={c} ids={p?.serialIds ?? []} onChange={(ids) => set(c.lotId, { serialIds: ids, qty: String(ids.length) })} /> : <span className="text-xs">—</span>
                    ) : (
                      <Input type="number" min="0" step={serialTracked ? "1" : "any"} inputMode="decimal" disabled={!c.pickable}
                        aria-label={`Quantity from lot ${c.lotNo}`} value={p?.qty ?? ""} placeholder="0"
                        onChange={(e) => set(c.lotId, { qty: e.target.value })} className="w-28" />
                    )}
                    {showErrors && problem && <p className="mt-1 text-[11px] font-medium text-rose-700">{problem}</p>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {check.over && <p className="text-[11px] font-medium text-rose-700" role="alert">{check.over}</p>}
    </div>
  );
}
