"use client";

import { useState } from "react";
import { Factory } from "lucide-react";
import { Button, Select } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { CandidatePicker, pickCheck, pickRows, suggestedPicks, type PickCandidate, type PickState } from "./CandidatePicker";
import { LotDialog } from "./LotDialog";
import { LotEntryRows, lotEntryCheck, lotEntryPayload, newLotDraft, type LotEntryDraft } from "./LotEntryRows";
import { useLotApi } from "./useLotApi";

export type ProductionFormOutput = {
  itemCode: string; itemName: string; uom: string; serialTracked: boolean; shelfLifeDays: number | null; qcRequired: boolean;
  produced: number; lotted: number; remaining: number; warehouseCode: string; nextLotNo: string;
  lots: { id: number; lotNo: string }[];
};
export type ProductionFormMaterial = {
  /** itemId:warehouseId — the same material consumed from two stores comes as two rows. */
  key: string;
  itemId: number; itemCode: string; itemName: string; uom: string; serialTracked: boolean; consumed: number; recorded: number;
  remaining: number; warehouseId: number | null; warehouseCode: string; candidates: PickCandidate[];
};

/** Record the output lot of a completed batch and the component lots it consumed (genealogy). */
export function ProductionLotsForm({ batchId, batchNo, day, output, materials }: {
  batchId: number; batchNo: string; day: string; output: ProductionFormOutput | null; materials: ProductionFormMaterial[];
}) {
  const open = materials.filter((m) => m.remaining > 0 && m.warehouseId);
  const canOutput = !!output && output.remaining > 0;
  const [show, setShow] = useState(false);
  const [withOutput, setWithOutput] = useState(canOutput);
  const [rows, setRows] = useState<LotEntryDraft[]>([]);
  const [intoLot, setIntoLot] = useState<string>("");
  const [picks, setPicks] = useState<Record<string, PickState>>({});
  const [tried, setTried] = useState(false);
  const { busy, error, setError, send } = useLotApi();

  const outItem = output
    ? { code: output.itemCode, name: output.itemName, uom: output.uom, serialTracked: output.serialTracked, shelfLifeDays: output.shelfLifeDays }
    : null;
  const outCheck = outItem && withOutput ? lotEntryCheck(rows, outItem, { cap: output!.remaining, receiptDay: day }) : null;
  const matChecks = open.map((m) => pickCheck(m.candidates, picks[m.key] ?? {}, m.remaining, m.uom, m.serialTracked));
  const consumed = open.flatMap((m) => pickRows(m.candidates, picks[m.key] ?? {}, m.serialTracked).map((r) => ({ ...r, warehouseId: m.warehouseId })));
  const needsInto = !withOutput && consumed.length > 0 && (output?.lots.length ?? 0) > 1;
  const nothing = !(withOutput && rows.length) && !consumed.length;
  const valid = (!outCheck || outCheck.ok) && matChecks.every((c) => c.ok) && !nothing && (!needsInto || !!intoLot);

  function start() {
    setWithOutput(canOutput);
    setRows(canOutput ? [newLotDraft(String(output!.remaining), day)] : []);
    setPicks(Object.fromEntries(open.map((m) => [m.key, suggestedPicks(m.candidates, m.serialTracked)])));
    setIntoLot(output?.lots.length === 1 ? String(output.lots[0].id) : "");
    setTried(false);
    setError("");
    setShow(true);
  }

  async function save() {
    setTried(true);
    if (!valid) return;
    const body: Record<string, unknown> = { batchId, consumed };
    if (withOutput && outItem && rows.length) body.output = lotEntryPayload(rows, outItem)[0];
    else if (intoLot) body.output = { lotId: Number(intoLot) };
    const done = await send("/api/lots/produce", body);
    if (done) setShow(false);
  }

  if (!canOutput && !open.length) return null;
  return (
    <>
      <Button size="sm" onClick={start}><Factory className="h-3.5 w-3.5" aria-hidden /> Record production lots</Button>
      <LotDialog open={show} onClose={() => !busy && setShow(false)} onSubmit={save} busy={busy} error={error} wide
        title={`Production lots — ${batchNo}`} subtitle={`Completed ${fmtDate(day)} · links every consumed lot to the output lot (genealogy)`}
        submitLabel="Save production lots" submitDisabled={tried && !valid}
        footerNote={tried && nothing ? <span className="text-rose-700">Enter the output lot or pick at least one consumed lot.</span> : undefined}>
        {output && (
          <section aria-label="Output lot" className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-800">Output: {output.itemCode} <span className="font-normal text-slate-500">· {output.itemName}</span></h3>
              <span className="text-xs text-slate-500">Produced {fmtQty(output.produced)} {output.uom} · in lots {fmtQty(output.lotted)} {output.uom} · into {output.warehouseCode}</span>
            </div>
            {canOutput ? (
              <label className="flex items-center gap-2 text-xs text-slate-700">
                <input type="checkbox" checked={withOutput} onChange={(e) => { setWithOutput(e.target.checked); if (e.target.checked && !rows.length) setRows([newLotDraft(String(output.remaining), day)]); }}
                  className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                Record an output lot for {fmtQty(output.remaining)} {output.uom} not yet in a lot
                {output.qcRequired && <span className="text-amber-700">(starts in quarantine until QC passes)</span>}
              </label>
            ) : <p className="text-xs text-emerald-700">The whole output is already in lots.</p>}
            {withOutput && outItem && (
              <LotEntryRows rows={rows} onChange={setRows} item={outItem} cap={output.remaining} receiptDay={day} allowAdd={false}
                lotNoHint={`Auto: ${output.nextLotNo}`} supplierLabel={null} showErrors={tried} mfgMaxLabel="Defaults to the completion date" />
            )}
            {!withOutput && output.lots.length > 1 && consumed.length > 0 && (
              <label className="block max-w-sm">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Output lot these materials went into *</span>
                <Select value={intoLot} onChange={(e) => setIntoLot(e.target.value)} required>
                  <option value="">Select…</option>
                  {output.lots.map((l) => <option key={l.id} value={l.id}>{l.lotNo}</option>)}
                </Select>
                {tried && !intoLot && <span className="mt-1 block text-[11px] font-medium text-rose-700">Pick the output lot</span>}
              </label>
            )}
          </section>
        )}
        {open.map((m, i) => (
          <section key={m.key} aria-label={`Consumed ${m.itemCode} from ${m.warehouseCode}`} className="space-y-2 border-t border-slate-100 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-800">Consumed: {m.itemCode} <span className="font-normal text-slate-500">· {m.itemName}</span></h3>
              <span className="text-xs text-slate-500">Used {fmtQty(m.consumed)} {m.uom} · recorded {fmtQty(m.recorded)} {m.uom} · from {m.warehouseCode}</span>
            </div>
            <CandidatePicker candidates={m.candidates} picks={picks[m.key] ?? {}} onChange={(p) => setPicks((cur) => ({ ...cur, [m.key]: p }))}
              remaining={m.remaining} uom={m.uom} serialTracked={m.serialTracked} showErrors={tried || !!matChecks[i]?.over} day={day} />
          </section>
        ))}
      </LotDialog>
    </>
  );
}
