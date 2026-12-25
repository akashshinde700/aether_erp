"use client";

import { useState } from "react";
import { PackagePlus } from "lucide-react";
import { Button } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { LotDialog } from "./LotDialog";
import { LotEntryRows, lotEntryCheck, lotEntryPayload, newLotDraft, type LotEntryDraft } from "./LotEntryRows";
import { useLotApi } from "./useLotApi";

export type GrnReceiveLine = {
  grnLineId: number; itemCode: string; itemName: string; uom: string; serialTracked: boolean; shelfLifeDays: number | null;
  qcRequired: boolean; remaining: number; warehouseCode: string;
};

/** "Record lots" for one accepted GRN line: split the accepted quantity into lots (and serials). */
export function GrnLotReceive({ grnNo, receiptDay, nextLotNo, line }: { grnNo: string; receiptDay: string; nextLotNo: string; line: GrnReceiveLine }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<LotEntryDraft[]>([]);
  const [tried, setTried] = useState(false);
  const { busy, error, setError, send } = useLotApi();
  const item = { code: line.itemCode, name: line.itemName, uom: line.uom, serialTracked: line.serialTracked, shelfLifeDays: line.shelfLifeDays };
  const check = lotEntryCheck(rows, item, { cap: line.remaining, receiptDay });

  function start() {
    setRows([newLotDraft(String(line.remaining))]);
    setTried(false);
    setError("");
    setOpen(true);
  }

  async function save() {
    setTried(true);
    if (!check.ok) return;
    const done = await send("/api/lots/receive", { grnLineId: line.grnLineId, lots: lotEntryPayload(rows, item) });
    if (done) setOpen(false);
  }

  return (
    <>
      <Button size="sm" onClick={start}><PackagePlus className="h-3.5 w-3.5" aria-hidden /> Record lots</Button>
      <LotDialog open={open} onClose={() => !busy && setOpen(false)} onSubmit={save} busy={busy} error={error} wide
        title={`Record lots — ${line.itemCode}`}
        subtitle={`${grnNo} · received ${fmtDate(receiptDay)} into ${line.warehouseCode} · ${fmtQty(line.remaining)} ${line.uom} accepted and not yet in a lot`}
        submitLabel={`Save ${rows.length === 1 ? "lot" : `${rows.length} lots`}`}
        footerNote={line.qcRequired ? "Lots start in quarantine until a passed QC releases them." : "Lots are released for use straight away."}>
        <LotEntryRows rows={rows} onChange={setRows} item={item} cap={line.remaining} receiptDay={receiptDay}
          lotNoHint={`Auto: ${nextLotNo}`} showErrors={tried} mfgMaxLabel={`On or before ${fmtDate(receiptDay)}`} />
      </LotDialog>
    </>
  );
}
