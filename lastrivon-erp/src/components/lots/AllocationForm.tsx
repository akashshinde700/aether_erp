"use client";

import { useState } from "react";
import { CheckCircle2, ListChecks, Undo2 } from "lucide-react";
import { Button, Input, Textarea, cn } from "@/components/ui";
import { fmtDate, fmtQty, todayISO } from "@/lib/format";
import { ALLOC_META, listPreview, type AllocRefType } from "@/lib/lots";
import type { AllocationView } from "@/server/api/lots";
import { CandidatePicker, pickCheck, pickRows, suggestedPicks, type PickState } from "./CandidatePicker";
import { LotLink } from "./LotBits";
import { LotDialog } from "./LotDialog";
import { useLotApi } from "./useLotApi";

type Line = AllocationView["lines"][number];
type Allocation = Line["allocations"][number];

function ReturnDialog({ refType, refId, refNo, line, alloc, onClose }: {
  refType: AllocRefType; refId: number; refNo: string; line: Line; alloc: Allocation; onClose: () => void;
}) {
  const serialMode = alloc.serials.length > 0;
  const [qty, setQty] = useState(String(alloc.qty));
  const [serialIds, setSerialIds] = useState<number[]>([]);
  const [reason, setReason] = useState("");
  const [date, setDate] = useState("");
  const [tried, setTried] = useState(false);
  const { busy, error, send } = useLotApi();
  const minDay = line.date.slice(0, 10);
  const maxDay = todayISO();
  const q = serialMode ? serialIds.length : Number(qty);
  const problem = !reason.trim() ? "Give the reason for returning the quantity"
    : !Number.isFinite(q) || q <= 0 ? (serialMode ? "Select the serials coming back" : "Enter a quantity greater than zero")
      : q > alloc.qty + 0.0005 ? `Only ${fmtQty(alloc.qty)} ${line.uom} of this lot is allocated`
        : date && (date < minDay || date > maxDay) ? `The return date must be between ${fmtDate(minDay)} and today` : null;

  async function save() {
    setTried(true);
    if (problem) return;
    const done = await send("/api/lots/deallocate", {
      refType, refId, lotId: alloc.lotId, qty: q, warehouseId: line.warehouseId, serialIds: serialMode ? serialIds : [], reason: reason.trim(),
      date: date || null,
    });
    if (done) onClose();
  }

  return (
    <LotDialog open onClose={onClose} onSubmit={save} busy={busy} error={error || (tried && problem) || ""} submitLabel="Return to lot" submitVariant="danger"
      title={`Return to lot ${alloc.lotNo}`} subtitle={`${line.itemCode} on ${refNo} · ${fmtQty(alloc.qty)} ${line.uom} allocated from ${line.warehouseCode}`}>
      <p className="text-xs text-slate-600">
        Use this when the wrong lot was picked or the material came back. The quantity goes back into lot {alloc.lotNo} in {line.warehouseCode}; the stock ledger is not changed.
      </p>
      {serialMode ? (
        <fieldset>
          <legend className="mb-1 text-[11px] font-medium text-slate-600">Serials coming back *</legend>
          <div className="flex max-h-40 flex-wrap gap-1 overflow-y-auto">
            {alloc.serials.map((s) => {
              const on = serialIds.includes(s.id);
              return (
                <label key={s.id} className={cn("relative inline-flex cursor-pointer items-center rounded px-1.5 py-0.5 font-mono text-[11px] ring-1 focus-within:ring-2 focus-within:ring-indigo-300",
                  on ? "bg-rose-600 text-white ring-rose-600" : "bg-white text-slate-700 ring-slate-200")}>
                  <input type="checkbox" className="sr-only" checked={on} onChange={() => setSerialIds(on ? serialIds.filter((x) => x !== s.id) : [...serialIds, s.id])} />
                  {s.serialNo}
                </label>
              );
            })}
          </div>
        </fieldset>
      ) : (
        <label className="block">
          <span className="mb-1 block text-[11px] font-medium text-slate-600">Quantity ({line.uom}) *</span>
          <Input type="number" min="0" step="any" value={qty} onChange={(e) => setQty(e.target.value)} />
        </label>
      )}
      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-slate-600">Back in the lot on</span>
        <Input type="date" min={minDay} max={maxDay} value={date} onChange={(e) => setDate(e.target.value)} className="w-48" />
        <span className="mt-1 block text-[11px] text-slate-500">Blank: the day the stock came back (cancellation or return), else {fmtDate(minDay)}.</span>
      </label>
      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-slate-600">Reason *</span>
        <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Wrong heat picked; material returned unused" />
      </label>
    </LotDialog>
  );
}

/** Allocation screen body: per tracked line, the current allocations and FEFO-ordered lots to pick from. */
export function AllocationForm({ view, canWrite }: { view: AllocationView; canWrite: boolean }) {
  const { doc, lines } = view;
  const meta = ALLOC_META[doc.refType];
  const editable = canWrite && doc.allocatable;
  const [picks, setPicks] = useState<Record<string, PickState>>(() => Object.fromEntries(lines.map((l) => [l.key, suggestedPicks(l.candidates, l.serialTracked)])));
  const hasSerialLines = lines.some((l) => l.serialTracked);
  const [warranty, setWarranty] = useState(meta.toCustomer && hasSerialLines ? "12" : "");
  const [remarks, setRemarks] = useState("");
  const [tried, setTried] = useState(false);
  const [returning, setReturning] = useState<{ line: Line; alloc: Allocation } | null>(null);
  const { busy, error, setError, send } = useLotApi();

  const openLines = lines.filter((l) => l.remaining > 0);
  const checks = Object.fromEntries(openLines.map((l) => [l.key, pickCheck(l.candidates, picks[l.key] ?? {}, l.remaining, l.uom, l.serialTracked)]));
  const rows = openLines.flatMap((l) => pickRows(l.candidates, picks[l.key] ?? {}, l.serialTracked).map((r) => ({ ...r, itemId: l.itemId, warehouseId: l.warehouseId })));
  const months = warranty.trim() === "" ? null : Number(warranty);
  const warrantyProblem = months !== null && (!Number.isInteger(months) || months < 0 || months > 120) ? "Warranty: whole months between 0 and 120" : null;
  const valid = rows.length > 0 && Object.values(checks).every((c) => c.ok) && !warrantyProblem;
  const total = rows.reduce((s, r) => s + r.qty, 0);

  async function save() {
    setTried(true);
    setError("");
    if (!valid) return;
    const done = await send("/api/lots/allocate", { refType: doc.refType, refId: doc.refId, lines: rows, warrantyMonths: months, remarks: remarks.trim() });
    if (done) {
      setTried(false);
      setRemarks("");
    }
  }

  return (
    <div className="space-y-4">
      {lines.map((l) => {
        const check = checks[l.key];
        return (
          <section key={l.key} aria-label={`${l.itemCode} in ${l.warehouseCode}`} className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <header className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 px-4 py-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">{l.itemCode} <span className="font-normal text-slate-500">· {l.itemName}</span></h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  From {l.warehouseCode} on {fmtDate(l.date)} · {l.serialTracked ? "serial-tracked" : "lot-tracked"}
                </p>
              </div>
              <dl className="flex gap-4 text-right text-xs">
                <div><dt className="text-slate-400">Line qty</dt><dd className="font-semibold tabular-nums text-slate-800">{fmtQty(l.required)} {l.uom}</dd></div>
                <div><dt className="text-slate-400">Allocated</dt><dd className="font-semibold tabular-nums text-slate-800">{fmtQty(l.allocated)} {l.uom}</dd></div>
                <div>
                  <dt className="text-slate-400">{l.over > 0 ? "Over" : "Open"}</dt>
                  <dd className={cn("font-semibold tabular-nums", l.over > 0 ? "text-rose-700" : l.remaining > 0 ? "text-amber-700" : "text-emerald-700")}>
                    {l.over > 0 ? `+${fmtQty(l.over)}` : fmtQty(l.remaining)} {l.uom}
                  </dd>
                </div>
              </dl>
            </header>
            <div className="space-y-3 px-4 py-3">
              {l.allocations.length > 0 && (
                <div>
                  <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Allocated</h4>
                  <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
                    {l.allocations.map((a) => (
                      <li key={a.lotId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <LotLink id={a.lotId} lotNo={a.lotNo} qty={a.qty} uom={l.uom} />
                          {a.serials.length > 0 && <span className="font-mono text-[11px] text-slate-500">{listPreview(a.serials.map((s) => s.serialNo), 6)}</span>}
                        </div>
                        {canWrite && (
                          <Button size="sm" variant="ghost" onClick={() => setReturning({ line: l, alloc: a })}>
                            <Undo2 className="h-3.5 w-3.5" aria-hidden /> Return
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {l.remaining > 0 && editable && (
                <CandidatePicker candidates={l.candidates} picks={picks[l.key] ?? {}} onChange={(p) => setPicks((cur) => ({ ...cur, [l.key]: p }))}
                  remaining={l.remaining} uom={l.uom} serialTracked={l.serialTracked} showErrors={tried || !!check?.over} day={l.date} />
              )}
              {l.remaining <= 0 && l.over <= 0 && (
                <p className="flex items-center gap-1.5 text-xs text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> Fully allocated</p>
              )}
            </div>
          </section>
        );
      })}

      {editable && openLines.length > 0 && (
        <div className="sticky bottom-0 z-10 rounded-xl bg-white/95 p-4 shadow-lg ring-1 ring-slate-200 backdrop-blur">
          <div className="flex flex-wrap items-end gap-3">
            {meta.toCustomer && hasSerialLines && (
              <label className="block w-36">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Warranty (months)</span>
                <Input type="number" min="0" max="120" step="1" value={warranty} onChange={(e) => setWarranty(e.target.value)} placeholder="None" />
              </label>
            )}
            <label className="block min-w-[12rem] flex-1">
              <span className="mb-1 block text-[11px] font-medium text-slate-600">Remarks</span>
              <Input value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder="Optional" />
            </label>
            <Button onClick={save} disabled={busy || (tried && !valid)}>
              <ListChecks className="h-4 w-4" aria-hidden /> {busy ? "Allocating…" : `Allocate ${fmtQty(total)} from ${rows.length} lot${rows.length === 1 ? "" : "s"}`}
            </Button>
          </div>
          {tried && !rows.length && <p className="mt-2 text-xs font-medium text-rose-700" role="alert">Pick a quantity from at least one lot.</p>}
          {warrantyProblem && <p className="mt-2 text-xs font-medium text-rose-700" role="alert">{warrantyProblem}</p>}
          {error && <p className="mt-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200" role="alert">{error}</p>}
        </div>
      )}

      {returning && (
        <ReturnDialog refType={doc.refType} refId={doc.refId} refNo={doc.refNo} line={returning.line} alloc={returning.alloc} onClose={() => setReturning(null)} />
      )}
    </div>
  );
}
