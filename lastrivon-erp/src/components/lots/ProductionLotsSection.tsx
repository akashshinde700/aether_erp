import Link from "next/link";
import { Waypoints } from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { Card } from "@/components/ui";
import { productionLotView } from "@/server/api/lots";
import { LotLink, Note, Qty } from "./LotBits";
import { ProductionLotsForm } from "./ProductionLotsForm";

/**
 * "Lots & genealogy" panel of a production batch: the output lot(s) made and the component lots
 * consumed, with a form to record what is still missing once the batch is completed. Renders
 * nothing when neither the output nor any material is lot- / serial-tracked.
 */
export async function ProductionLotsSection({ batchId, user }: { batchId: number; user: SessionUser }) {
  const view = await productionLotView(batchId, user);
  if (!view || (!view.output && !view.materials.length)) return null;
  const canWrite = can(user.role, "lots", "write") && can(user.role, "production", "write");
  const completed = view.status === "COMPLETED";
  const out = view.output;
  const missingOut = out && out.remaining > 0;
  const missingMat = new Set(view.materials.filter((m) => m.remaining > 0).map((m) => m.itemId));
  const firstLot = out?.lots[0];
  return (
    <section id="lots" aria-label="Lots and genealogy">
      <Card title="Lots & genealogy"
        actions={
          <div className="flex items-center gap-3">
            {firstLot && (
              <Link href={`/lots/trace?lotId=${firstLot.id}`} className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:underline">
                <Waypoints className="h-3.5 w-3.5" aria-hidden /> Trace
              </Link>
            )}
            {canWrite && completed && (
              <ProductionLotsForm batchId={view.batchId} batchNo={view.batchNo} day={view.day}
                output={out ? {
                  itemCode: out.itemCode, itemName: out.itemName, uom: out.uom, serialTracked: out.serialTracked, shelfLifeDays: out.shelfLifeDays,
                  qcRequired: out.qcRequired, produced: out.produced, lotted: out.lotted, remaining: out.remaining, warehouseCode: out.warehouseCode,
                  nextLotNo: out.nextLotNo, lots: out.lots.map((l) => ({ id: l.id, lotNo: l.lotNo })),
                } : null}
                materials={view.materials} />
            )}
          </div>
        }>
        <div className="space-y-3">
          {!completed && <Note>Output and consumed lots are recorded once the batch is completed.</Note>}
          {completed && (missingOut || missingMat.size > 0) && (
            <Note tone="warn">
              {[
                missingOut ? `${out!.remaining} ${out!.uom} of output is not in a lot yet` : null,
                missingMat.size ? `${missingMat.size} tracked material${missingMat.size === 1 ? " has" : "s have"} consumption without lots` : null,
              ].filter(Boolean).join("; ")}. Record them so the genealogy is complete.
            </Note>
          )}
          {out && (
            <div>
              <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">Output · {out.itemCode}</h4>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {out.lots.length
                  ? out.lots.map((l) => <LotLink key={l.id} id={l.id} lotNo={l.lotNo} status={l.status} qty={l.qty} uom={out.uom} />)
                  : <span className="text-xs text-slate-400">No output lot yet</span>}
                <span className="text-xs text-slate-500">· {out.lotted} of {out.produced} {out.uom} in lots</span>
              </div>
            </div>
          )}
          {view.materials.length > 0 && (
            <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
              <table className="w-full min-w-[640px] border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <th className="px-3 py-2">Material</th>
                    <th className="px-3 py-2 text-right">Consumed</th>
                    <th className="px-3 py-2 text-right">From lots</th>
                    <th className="px-3 py-2">Consumed lots</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {view.materials.map((m) => (
                    <tr key={m.key} className="align-top">
                      <td className="px-3 py-2">
                        <div className="font-medium text-slate-800">{m.itemCode}</div>
                        <div className="text-xs text-slate-500">{m.itemName} · {m.warehouseCode}</div>
                      </td>
                      <td className="px-3 py-2 text-right"><Qty value={m.consumed} uom={m.uom} /></td>
                      <td className={`px-3 py-2 text-right ${m.remaining > 0 ? "font-semibold text-amber-700" : ""}`}><Qty value={m.recorded} uom={m.uom} /></td>
                      <td className="px-3 py-2">
                        {m.lots.length
                          ? <div className="flex flex-wrap gap-1">{m.lots.map((l) => <LotLink key={l.lotId} id={l.lotId} lotNo={l.lotNo} qty={l.qty} uom={m.uom} />)}</div>
                          : <span className="text-xs text-slate-400">None recorded</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>
    </section>
  );
}
