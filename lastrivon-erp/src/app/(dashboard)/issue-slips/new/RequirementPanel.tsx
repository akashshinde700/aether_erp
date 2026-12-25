import { Card, EmptyRow, tableCls, td, th } from "@/components/ui";
import { fmtQty } from "@/lib/format";

export type RequirementRow = {
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  requiredQty: number;
  issuedQty: number;
  reservedQty: number;
  remainingQty: number;
  /** Available to promise across the nettable stores (stock reserved for other documents left out). */
  atp: number;
};

/**
 * Round 3 · B8a: the work order picker and its material requirement on the New Issue Slip page.
 * A plain GET form (no client state): picking a work order reloads the page with ?jobcardId=, which
 * prefills the slip with what is still to be issued.
 */
export function RequirementPanel({
  jobcards,
  selectedId,
  source,
  rows,
  tolerancePct,
  releaseRequired,
}: {
  jobcards: { id: number; label: string }[];
  selectedId: number | null;
  /** "MR-26-00004" or "BOM BOM-PUMP × 50"; null when nothing is selected or there is no requirement. */
  source: string | null;
  rows: RequirementRow[];
  tolerancePct: number;
  releaseRequired: boolean;
}) {
  return (
    <Card className="mt-6" title="Work order requirement">
      <div className="space-y-4 p-4">
        <form method="get" className="flex flex-wrap items-end gap-3">
          <label className="flex min-w-[18rem] flex-col gap-1 text-xs font-medium text-slate-600">
            Load the requirement of
            <select name="jobcardId" defaultValue={selectedId ?? ""} className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-800">
              <option value="">— pick a work order —</option>
              {jobcards.map((j) => (
                <option key={j.id} value={j.id}>{j.label}</option>
              ))}
            </select>
          </label>
          <button type="submit" className="rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            Load requirement
          </button>
        </form>
        <p className="text-xs text-slate-500">
          Loading a work order fills the slip with what is still to be issued. Issuing more than the requirement
          {tolerancePct > 0 ? ` plus ${fmtQty(tolerancePct)}% tolerance` : ""} needs an over-issue reason on the line.
          {releaseRequired ? " Only released work orders (or ones already in progress) are listed." : ""}
        </p>
        {selectedId !== null && (
          <>
            <p className="text-sm text-slate-700">{source ? `Requirement from ${source}` : "This work order has no material requirement and no BOM."}</p>
            <table className={tableCls}>
              <thead>
                <tr>
                  <th className={th}>Item</th>
                  <th className={`${th} text-right`}>Required</th>
                  <th className={`${th} text-right`}>Issued</th>
                  <th className={`${th} text-right`}>Reserved</th>
                  <th className={`${th} text-right`}>To issue</th>
                  <th className={`${th} text-right`}>Available to promise</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && <EmptyRow colSpan={6} text="No material lines." />}
                {rows.map((r) => (
                  <tr key={r.itemId} className="border-t border-slate-100">
                    <td className={td}>
                      <span className="font-medium">{r.itemCode}</span> · {r.itemName}
                    </td>
                    <td className={`${td} text-right tabular-nums`}>{fmtQty(r.requiredQty)} {r.uom ?? ""}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtQty(r.issuedQty)}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtQty(r.reservedQty)}</td>
                    <td className={`${td} text-right tabular-nums font-medium`}>{fmtQty(r.remainingQty)}</td>
                    <td className={`${td} text-right tabular-nums ${r.atp + 0.0005 < r.remainingQty - r.reservedQty ? "text-rose-600" : ""}`}>{fmtQty(r.atp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </Card>
  );
}
