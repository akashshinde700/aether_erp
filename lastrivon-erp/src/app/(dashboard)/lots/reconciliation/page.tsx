import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtQty, todayISO } from "@/lib/format";
import { Badge, Card, PageHeader, cn } from "@/components/ui";
import { LotsTabs } from "@/components/lots/LotsTabs";
import { Kpi, Note, Qty } from "@/components/lots/LotBits";
import { OpeningLotDialog } from "@/components/lots/OpeningLotDialog";
import { lotReconciliation, type ReconRow } from "@/server/api/lots";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const STATE: Record<ReconRow["state"], { label: string; tone: string; hint: string }> = {
  MATCHED: { label: "Matched", tone: "PASS", hint: "Ledger stock equals the lot balances" },
  UNTRACKED: { label: "Not in lots", tone: "PENDING", hint: "Ledger stock that no lot accounts for" },
  OVER: { label: "Lots exceed stock", tone: "FAIL", hint: "Lot balances above the ledger: an issue or dispatch is not allocated, or a lot needs an adjustment" },
  SHOP_FLOOR: { label: "Shop floor", tone: "PLAIN", hint: "Issued to the bay; lots are relieved at issue, so the bay carries no lots" },
};
const STATES = Object.keys(STATE) as ReconRow["state"][];

export default async function ReconciliationPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("lots");
  const sp = await searchParams;
  const raw = (first(sp.state) ?? "").toUpperCase();
  const state = (STATES as string[]).includes(raw) ? (raw as ReconRow["state"]) : null;
  const canWrite = can(user.role, "lots", "write");
  const { rows, counts } = await lotReconciliation();
  const attention = counts.UNTRACKED + counts.OVER > 0;
  const list = state ? rows.filter((r) => r.state === state) : attention ? rows.filter((r) => r.state === "UNTRACKED" || r.state === "OVER") : rows;
  const today = todayISO();

  return (
    <div>
      <PageHeader title="Lot reconciliation" subtitle="Stock ledger on hand vs the sum of lot balances, per tracked item and warehouse" />
      <LotsTabs active="reconciliation" />
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Kpi label="Matched" value={counts.MATCHED} tone="emerald" href="/lots/reconciliation?state=MATCHED" />
          <Kpi label="Not in lots" value={counts.UNTRACKED} tone={counts.UNTRACKED ? "amber" : "slate"} href="/lots/reconciliation?state=UNTRACKED" hint="Add opening lots" />
          <Kpi label="Lots exceed stock" value={counts.OVER} tone={counts.OVER ? "rose" : "slate"} href="/lots/reconciliation?state=OVER" hint="Allocate or adjust" />
          <Kpi label="Shop floor" value={counts.SHOP_FLOOR} href="/lots/reconciliation?state=SHOP_FLOOR" hint="Issued to the bay" />
        </div>
        <Note>
          The stock ledger stays the source of truth. <strong>Not in lots</strong> is stock received before tracking started (or receipts still waiting for lots) —
          put it into opening lots. <strong>Lots exceed stock</strong> usually means an issue slip, dispatch or challan has not been allocated to lots yet; allocate it
          (see <Link href="/lots/allocate" className="underline">Allocate</Link>) or adjust the lot.
        </Note>
        <nav aria-label="Reconciliation state" className="flex flex-wrap gap-1.5">
          <Chip href="/lots/reconciliation" label={attention ? "Needs attention" : "All"} on={!state} count={attention ? counts.UNTRACKED + counts.OVER : rows.length} />
          {STATES.map((s) => <Chip key={s} href={`/lots/reconciliation?state=${s}`} label={STATE[s].label} on={state === s} count={counts[s]} />)}
        </nav>
        <Card>
          {rows.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-sm text-slate-600">No tracked item has stock yet.</p>
              <Link href="/lots/settings" className="mt-2 inline-block text-xs font-medium text-indigo-700 hover:underline">Choose items to track</Link>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <th className="px-3 py-2">Item</th>
                    <th className="px-3 py-2">Warehouse</th>
                    <th className="px-3 py-2 text-right">Ledger on hand</th>
                    <th className="px-3 py-2 text-right">In lots</th>
                    <th className="px-3 py-2 text-right">Difference</th>
                    <th className="px-3 py-2">State</th>
                    <th className="relative px-3 py-2"><span className="sr-only">Action</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {list.map((r) => (
                    <tr key={r.key} className="align-top hover:bg-slate-50/60">
                      <td className="px-3 py-2">
                        <Link href={`/lots?item=${r.itemId}&wh=${r.warehouseId}`} className="font-medium text-indigo-700 hover:underline">{r.itemCode}</Link>
                        <div className="text-xs text-slate-500">{r.itemName}</div>
                      </td>
                      <td className="px-3 py-2 text-xs font-medium text-slate-700">{r.warehouseCode}</td>
                      <td className="px-3 py-2 text-right"><Qty value={r.ledgerQty} uom={r.uom} /></td>
                      <td className="px-3 py-2 text-right">
                        <Qty value={r.lotQty} uom={r.uom} />
                        {r.serialTracked && <div className={cn("text-[11px]", r.serialGap ? "font-medium text-rose-700" : "text-slate-400")}>{r.serialsInStock} serial{r.serialsInStock === 1 ? "" : "s"} in stock</div>}
                      </td>
                      <td className={cn("px-3 py-2 text-right font-semibold tabular-nums", r.untracked > 0 ? "text-amber-700" : r.untracked < 0 ? "text-rose-700" : "text-slate-400")}>
                        {r.untracked > 0 ? "+" : ""}{fmtQty(r.untracked)}
                      </td>
                      <td className="px-3 py-2"><span title={STATE[r.state].hint}><Badge status={STATE[r.state].tone} label={STATE[r.state].label} /></span></td>
                      <td className="px-3 py-2 text-right">
                        {r.state === "UNTRACKED" && canWrite && (
                          <OpeningLotDialog today={today} target={{
                            itemId: r.itemId, itemCode: r.itemCode, itemName: r.itemName, uom: r.uom, serialTracked: r.serialTracked,
                            shelfLifeDays: r.shelfLifeDays, qcRequired: r.qcRequired, warehouseId: r.warehouseId, warehouseCode: r.warehouseCode,
                            untracked: r.untracked, firstDay: r.firstLedgerDay,
                          }} />
                        )}
                        {r.state === "OVER" && (
                          <Link href={`/lots?item=${r.itemId}&wh=${r.warehouseId}&stock=1`} className="text-xs font-medium text-indigo-700 hover:underline">Review lots</Link>
                        )}
                      </td>
                    </tr>
                  ))}
                  {!list.length && (
                    <tr><td colSpan={7} className="px-3 py-8 text-center text-sm text-slate-400">{state ? "Nothing in this state." : "Every tracked item matches its lots."}</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

function Chip({ href, label, count, on }: { href: string; label: string; count: number; on: boolean }) {
  return (
    <Link href={href} aria-current={on ? "true" : undefined}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
        on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-200 hover:bg-slate-50",
      )}>
      {label}<span className={cn("tabular-nums", on ? "text-indigo-100" : "text-slate-400")}>{count}</span>
    </Link>
  );
}
