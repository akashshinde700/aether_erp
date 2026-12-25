import Link from "next/link";
import { ListChecks } from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { Card } from "@/components/ui";
import { ALLOC_META, dayStart, listPreview, type AllocRefType } from "@/lib/lots";
import { allocationDoc, type AllocDoc } from "@/server/api/lots";
import { LotLink, Note, Qty } from "./LotBits";

/**
 * "Lots & serials" panel for an issue slip, dispatch, delivery challan or service call: which lots
 * (and serials) each tracked line drew from, and a link to allocate what is still open. Renders
 * nothing when the document has no lot- / serial-tracked lines or the role cannot see lots.
 */
export async function DocLotsSection({ refType, refId, user }: { refType: AllocRefType; refId: number; user: SessionUser }) {
  if (!can(user.role, "lots", "read")) return null;
  let doc: AllocDoc;
  try {
    doc = await allocationDoc(refType, refId, user);
  } catch {
    return null;
  }
  if (!doc.lines.length) return null;
  const meta = ALLOC_META[refType];
  const canWrite = can(user.role, "lots", "write") && can(user.role, meta.module, "write");
  // Lines dated before the item's first lot in that store predate lot tracking: nothing to pick then.
  const early = (l: AllocDoc["lines"][number]) => !l.trackedSince || dayStart(l.date).getTime() < l.trackedSince.getTime();
  const open = doc.lines.filter((l) => l.remaining > 0 && !early(l));
  const before = doc.lines.filter((l) => l.remaining > 0 && early(l));
  const over = doc.lines.filter((l) => l.over > 0);
  const href = `/lots/allocate?refType=${refType}&refId=${refId}`;
  const action = canWrite && doc.allocatable && open.length
    ? <Link href={href} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700">
        <ListChecks className="h-3.5 w-3.5" aria-hidden /> Allocate lots
      </Link>
    : <Link href={href} className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:underline">
        <ListChecks className="h-3.5 w-3.5" aria-hidden /> {canWrite && doc.allocatable ? "Change allocation" : "View allocation"}
      </Link>;
  return (
    <section id="lots" aria-label="Lots and serials">
      <Card title="Lots & serials" actions={action}>
        <div className="space-y-3">
          {!doc.allocatable && doc.blockedReason && <Note>{doc.blockedReason}</Note>}
          {doc.allocatable && open.length > 0 && (
            <Note tone="warn">
              {open.length} tracked line{open.length === 1 ? " is" : "s are"} not fully allocated to lots. Pick the lots (FEFO is suggested) so the {meta.docLabel} can be traced.
            </Note>
          )}
          {over.length > 0 && (
            <Note tone="error">
              More is allocated than the {meta.docLabel} now carries for {listPreview(over.map((l) => l.itemCode))}. Return the extra quantity to its lot on the allocation screen.
            </Note>
          )}
          {before.length > 0 && (
            <Note>
              {listPreview(before.map((l) => l.itemCode))} {before.length === 1 ? "was" : "were"} moved before lot tracking started for {before.length === 1 ? "that item" : "those items"} in this store, so no lot is expected.
            </Note>
          )}
          {doc.allocatable && !open.length && !over.length && !before.length && <Note tone="ok">Every tracked line is allocated to lots.</Note>}
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full min-w-[680px] border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2">Item</th>
                  <th className="px-3 py-2">Store</th>
                  <th className="px-3 py-2 text-right">Qty</th>
                  <th className="px-3 py-2 text-right">Allocated</th>
                  <th className="px-3 py-2 text-right">Open</th>
                  <th className="px-3 py-2">Lots / serials</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {doc.lines.map((l) => (
                  <tr key={l.key} className="align-top">
                    <td className="px-3 py-2">
                      <div className="font-medium text-slate-800">{l.itemCode}</div>
                      <div className="text-xs text-slate-500">{l.itemName}</div>
                    </td>
                    <td className="px-3 py-2 text-xs text-slate-600">{l.warehouseCode}</td>
                    <td className="px-3 py-2 text-right"><Qty value={l.required} uom={l.uom} /></td>
                    <td className="px-3 py-2 text-right"><Qty value={l.allocated} uom={l.uom} /></td>
                    <td className={`px-3 py-2 text-right ${l.over > 0 ? "font-semibold text-rose-700" : l.remaining > 0 && !early(l) ? "font-semibold text-amber-700" : "text-slate-400"}`}>
                      {l.over > 0 ? <span>+{l.over} over</span> : l.remaining > 0 && early(l) ? <span className="text-xs">Before tracking</span> : <Qty value={l.remaining} uom={l.uom} />}
                    </td>
                    <td className="px-3 py-2">
                      {l.allocations.length ? (
                        <div className="space-y-1">
                          {l.allocations.map((a) => (
                            <div key={a.lotId} className="flex flex-wrap items-center gap-1.5">
                              <LotLink id={a.lotId} lotNo={a.lotNo} qty={a.qty} uom={l.uom} />
                              {a.serials.length > 0 && <span className="font-mono text-[11px] text-slate-500">{listPreview(a.serials.map((s) => s.serialNo), 4)}</span>}
                            </div>
                          ))}
                        </div>
                      ) : <span className="text-xs text-slate-400">Not allocated</span>}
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
