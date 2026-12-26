import Link from "next/link";
import { ScanBarcode } from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { Card } from "@/components/ui";
import { grnLotView } from "@/server/api/lots";
import { LotLink, Note, Qty } from "./LotBits";
import { GrnLotReceive } from "./GrnLotReceive";

/**
 * "Lots & serials" panel of a GRN: for every lot- / serial-tracked line, the lots recorded against
 * the accepted quantity and a "Record lots" action for what is still untracked. Renders nothing for
 * GRNs without tracked items or for roles without lot access.
 */
export async function GrnLotsSection({ grnId, user }: { grnId: number; user: SessionUser }) {
  if (!can(user.role, "lots", "read")) return null;
  const view = await grnLotView(grnId);
  if (!view || !view.lines.length) return null;
  const canWrite = can(user.role, "lots", "write") && can(user.role, "grn", "write");
  const pending = view.lines.filter((l) => l.remaining > 0);
  return (
    <section id="lots" aria-label="Lots and serials">
      <Card title="Lots & serials"
        actions={<Link href={`/lots?q=${encodeURIComponent(view.grnNo)}`} className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:underline">
          <ScanBarcode className="h-3.5 w-3.5" aria-hidden /> Open in Lots
        </Link>}>
        <div className="space-y-3">
          {view.status !== "ACCEPTED" && (
            <Note>Lots and serial numbers are recorded for the accepted quantity, once this GRN has passed acceptance.</Note>
          )}
          {view.status === "ACCEPTED" && pending.length > 0 && (
            <Note tone="warn">
              {pending.length} tracked line{pending.length === 1 ? " is" : "s are"} not fully in lots yet. Stock without a lot cannot be allocated by lot or traced.
            </Note>
          )}
          {view.status === "ACCEPTED" && !pending.length && (
            <Note tone="ok">Every accepted quantity on this GRN is in a lot.</Note>
          )}
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full min-w-[720px] border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2">Item</th>
                  <th className="px-3 py-2 text-right">Accepted</th>
                  <th className="px-3 py-2 text-right">In lots</th>
                  <th className="px-3 py-2 text-right">Not in a lot</th>
                  <th className="px-3 py-2">Lots</th>
                  <th className="relative px-3 py-2"><span className="sr-only">Action</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {view.lines.map((l) => (
                  <tr key={l.grnLineId} className="align-top">
                    <td className="px-3 py-2">
                      <div className="font-medium text-slate-800">{l.itemCode}</div>
                      <div className="text-xs text-slate-500">{l.itemName}</div>
                      <div className="mt-0.5 flex flex-wrap gap-1 text-[10px] text-slate-400">
                        <span>{l.serialTracked ? "Serial-tracked" : "Lot-tracked"}</span>
                        {l.qcRequired && <span>· QC release</span>}
                        {l.shelfLifeDays ? <span>· {l.shelfLifeDays}-day shelf life</span> : null}
                        <span>· {l.warehouseCode}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2 text-right"><Qty value={l.accepted} uom={l.uom} /></td>
                    <td className="px-3 py-2 text-right"><Qty value={l.lotted} uom={l.uom} /></td>
                    <td className={`px-3 py-2 text-right ${l.remaining > 0 ? "font-semibold text-amber-700" : "text-slate-400"}`}><Qty value={l.remaining} uom={l.uom} /></td>
                    <td className="px-3 py-2">
                      {l.lots.length ? (
                        <div className="flex flex-wrap gap-1">
                          {l.lots.map((x) => x.jobworkReturn ? (
                            <span key={`jw-${x.id}`} className="inline-flex items-center gap-1" title="Back from job work into the lot it was sent from">
                              <LotLink id={x.id} lotNo={x.lotNo} status={x.status} qty={x.qty} uom={l.uom} />
                              <span className="text-[11px] text-slate-500">back from job work</span>
                            </span>
                          ) : <LotLink key={x.id} id={x.id} lotNo={x.lotNo} status={x.status} qty={x.qty} uom={l.uom} />)}
                        </div>
                      ) : <span className="text-xs text-slate-400">None yet</span>}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {canWrite && view.status === "ACCEPTED" && l.remaining > 0 && (
                        <GrnLotReceive grnNo={view.grnNo} receiptDay={view.day} nextLotNo={view.nextLotNo}
                          line={{
                            grnLineId: l.grnLineId, itemCode: l.itemCode, itemName: l.itemName, uom: l.uom, serialTracked: l.serialTracked,
                            shelfLifeDays: l.shelfLifeDays, qcRequired: l.qcRequired, remaining: l.remaining, warehouseCode: l.warehouseCode,
                          }} />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </Card>
    </section>
  );
}
