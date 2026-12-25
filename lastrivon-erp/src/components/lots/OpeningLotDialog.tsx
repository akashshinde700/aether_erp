"use client";

import { useState } from "react";
import { PackagePlus } from "lucide-react";
import { Button, Input } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { lotNoPrefix } from "@/lib/lots";
import { LotDialog } from "./LotDialog";
import { LotEntryRows, lotEntryCheck, lotEntryPayload, newLotDraft, type LotEntryDraft } from "./LotEntryRows";
import { useLotApi } from "./useLotApi";

export type OpeningTarget = {
  itemId: number; itemCode: string; itemName: string; uom: string; serialTracked: boolean; shelfLifeDays: number | null; qcRequired: boolean;
  warehouseId: number; warehouseCode: string; untracked: number; firstDay: string | null;
};

/** Put stock that is on hand but in no lot (e.g. before tracking started) into opening lots. */
export function OpeningLotDialog({ target, today }: { target: OpeningTarget; today: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<LotEntryDraft[]>([]);
  const [date, setDate] = useState(today);
  const [quarantine, setQuarantine] = useState(false);
  const [unitCost, setUnitCost] = useState("");
  const [tried, setTried] = useState(false);
  const { busy, error, setError, send } = useLotApi();
  const item = { code: target.itemCode, name: target.itemName, uom: target.uom, serialTracked: target.serialTracked, shelfLifeDays: target.shelfLifeDays };
  const day = date || today;
  // Dated today the cap is the stock outside lots now; dated back, the server checks that day's figure.
  const check = lotEntryCheck(rows, item, { cap: day === today ? target.untracked : null, receiptDay: day });
  const costN = unitCost.trim() === "" ? null : Number(unitCost);
  const problem = date > today ? "The opening date cannot be in the future" : costN !== null && (!Number.isFinite(costN) || costN < 0) ? "Unit cost cannot be negative" : null;

  function start() {
    setRows([newLotDraft(String(target.untracked))]);
    setDate(today);
    setQuarantine(false);
    setUnitCost("");
    setTried(false);
    setError("");
    setOpen(true);
  }

  async function save() {
    setTried(true);
    if (!check.ok || problem) return;
    const done = await send("/api/lots/opening", {
      itemId: target.itemId, warehouseId: target.warehouseId, date, quarantine, unitCost: costN, lots: lotEntryPayload(rows, item),
    });
    if (done) setOpen(false);
  }

  return (
    <>
      <Button size="sm" variant="secondary" onClick={start}><PackagePlus className="h-3.5 w-3.5" aria-hidden /> Opening lots</Button>
      <LotDialog open={open} onClose={() => !busy && setOpen(false)} onSubmit={save} busy={busy} error={error || (tried ? problem ?? "" : "")} wide
        title={`Opening lots — ${target.itemCode} in ${target.warehouseCode}`}
        subtitle={`${fmtQty(target.untracked)} ${target.uom} on hand is not in any lot. The stock ledger is not changed.`}
        submitLabel={`Save ${rows.length === 1 ? "lot" : `${rows.length} lots`}`}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">On hand since *</span>
            <Input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
            <span className="mt-1 block text-[10px] text-slate-400">
              Today for the stock on hand now. Date it back (first stock entry {target.firstDay ? fmtDate(target.firstDay) : "-"}) only to allocate earlier issues and dispatches to it.
            </span>
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Unit cost (₹)</span>
            <Input type="number" min="0" step="any" value={unitCost} onChange={(e) => setUnitCost(e.target.value)} placeholder="Standard cost" />
          </label>
          <label className="col-span-2 flex items-center gap-2 self-center text-xs text-slate-700">
            <input type="checkbox" checked={quarantine} onChange={(e) => setQuarantine(e.target.checked)} className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
            Start in quarantine (release after inspection){target.qcRequired ? " — item needs QC" : ""}
          </label>
        </div>
        <LotEntryRows rows={rows} onChange={setRows} item={item} cap={target.untracked} receiptDay={day} lotNoHint={`Auto: ${lotNoPrefix(new Date(`${day}T00:00:00.000Z`))}-NNN`}
          showErrors={tried} mfgMaxLabel={`On or before ${fmtDate(day)}`} />
      </LotDialog>
    </>
  );
}
