import Link from "next/link";
import { Badge } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { AGING_BUCKETS, AGING_KIND_LABELS, NOT_DUE_LABEL, type LedgerAging } from "@/lib/aging";
import { canOpen } from "@/lib/actionCenter";
import { ReportFilter, Tile, qs } from "../trial-balance/PeriodFilter";

function AmountCell({ v, strong = false }: { v: number; strong?: boolean }) {
  const zero = Math.abs(v) < 0.005;
  return (
    <td className={`px-3 py-2 text-right text-sm tabular-nums ${zero ? "text-slate-300" : v < 0 ? "text-emerald-700" : strong ? "font-semibold text-rose-600" : "text-slate-700"}`}>
      {zero ? "—" : fmtMoney(v)}
    </td>
  );
}

/**
 * Receivables / payables aging body: filter, bucket tiles, ledger cross-check, by-party and open-item tables.
 * A row's document links only to a page `role` may open (e.g. a credit note row is plain text for Staff).
 */
export function AgingView({ aging, apiPath, pagePath, role }: { aging: LedgerAging; apiPath: string; pagePath: string; role: string }) {
  const supplier = aging.side === "SUPPLIER";
  const partyLabel = supplier ? "Supplier" : "Customer";
  return (
    <div className="space-y-5">
      <ReportFilter
        fields={[{ name: "asOf", label: "Aged as of", type: "date", value: aging.asOf }]}
        csvHref={`${apiPath}${qs({ asOf: aging.asOf, format: "csv" })}`}
        print
        resetHref={pagePath}
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-7">
        <Tile label={NOT_DUE_LABEL} value={fmtMoney(aging.totals.notDue)} tone="emerald" hint="Included in 0-30" />
        {AGING_BUCKETS.map((b) => (
          <Tile key={b} label={`${b} days`} value={fmtMoney(aging.totals[b])} tone={b === "90+" ? "rose" : "slate"} />
        ))}
        <Tile label="Overdue" value={fmtMoney(aging.overdue)} tone="amber" />
        <Tile label={supplier ? "Total payable" : "Total receivable"} value={fmtMoney(aging.grand)} tone="indigo" />
      </div>

      {aging.warnings.length > 0 && (
        <div className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
          <div className="font-medium">Ledger cross-check</div>
          <ul className="mt-1 list-disc pl-5 text-xs">
            {aging.warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
        </div>
      )}

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">By {partyLabel.toLowerCase()}</div>
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">{partyLabel}</th>
              {AGING_BUCKETS.map((b) => <th key={b} className="px-3 py-2 text-right">{b}</th>)}
              <th className="px-3 py-2 text-right">Total</th>
              <th className="px-3 py-2 text-right">Of which not yet due</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {aging.byParty.map((p) => (
              <tr key={`${p.partyId}-${p.party}`} className="hover:bg-indigo-50/30">
                <td className="px-3 py-2 text-sm font-medium text-slate-800">{p.party}</td>
                {AGING_BUCKETS.map((b) => <AmountCell key={b} v={p[b]} strong={b === "90+"} />)}
                <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums">{fmtMoney(p.total)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-500">{Math.abs(p.notDue) < 0.005 ? "—" : fmtMoney(p.notDue)}</td>
              </tr>
            ))}
            {aging.byParty.length === 0 && (
              <tr><td colSpan={7} className="px-3 py-8 text-center text-sm text-slate-400">Nothing open — every {supplier ? "bill is paid" : "invoice is collected"} and there are no openings or unapplied advances.</td></tr>
            )}
          </tbody>
          {aging.byParty.length > 0 && (
            <tfoot>
              <tr className="border-t border-slate-200 bg-slate-50 text-sm font-bold">
                <td className="px-3 py-2">Total</td>
                {AGING_BUCKETS.map((b) => <td key={b} className="px-3 py-2 text-right tabular-nums">{fmtMoney(aging.totals[b])}</td>)}
                <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(aging.grand)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(aging.totals.notDue)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Open items ({aging.rows.length})</div>
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Document</th>
              <th className="px-3 py-2 text-left">Type</th>
              <th className="px-3 py-2 text-left">{partyLabel}</th>
              {supplier && <th className="px-3 py-2 text-left">Supplier invoice</th>}
              <th className="px-3 py-2 text-left">Date</th>
              <th className="px-3 py-2 text-left">Due date</th>
              <th className="px-3 py-2 text-right">Total</th>
              <th className="px-3 py-2 text-right">Paid</th>
              <th className="px-3 py-2 text-right">Returned</th>
              {supplier && <th className="px-3 py-2 text-right">Notes</th>}
              <th className="px-3 py-2 text-right">Outstanding</th>
              <th className="px-3 py-2 text-right">Age</th>
              <th className="px-3 py-2 text-left">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {aging.rows.map((r) => (
              <tr key={r.key} className="hover:bg-slate-50/60">
                <td className="px-3 py-2 text-sm">
                  {r.href && canOpen(role, r.href) ? <Link href={r.href} className="font-medium text-indigo-700 hover:underline">{r.number}</Link> : <span className="font-medium text-slate-800">{r.number}</span>}
                </td>
                <td className="px-3 py-2 text-xs text-slate-500">{AGING_KIND_LABELS[r.kind]}</td>
                <td className="px-3 py-2 text-sm">{r.party}</td>
                {supplier && <td className="px-3 py-2 text-sm text-slate-500">{r.ref ?? "—"}</td>}
                <td className="px-3 py-2 text-sm">{fmtDate(r.date)}</td>
                <td className="px-3 py-2 text-sm">{r.dueDate ? fmtDate(r.dueDate) : "—"}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{r.total ? fmtMoney(r.total) : "—"}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{r.paid ? fmtMoney(r.paid) : "—"}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{r.returned ? fmtMoney(r.returned) : "—"}</td>
                {supplier && <td className="px-3 py-2 text-right text-sm tabular-nums">{r.noted ? fmtMoney(r.noted) : "—"}</td>}
                <td className={`px-3 py-2 text-right text-sm font-semibold tabular-nums ${r.outstanding < 0 ? "text-emerald-700" : ""}`}>{fmtMoney(r.outstanding)}</td>
                <td className={`px-3 py-2 text-right text-sm tabular-nums ${r.bucket === "90+" && r.outstanding > 0 ? "font-bold text-rose-600" : ""}`}>
                  {r.notDue ? `due in ${-r.age}d` : `${r.age}d · ${r.bucket}`}
                </td>
                <td className="px-3 py-2 text-sm"><Badge status={r.status} label={r.status === r.kind ? AGING_KIND_LABELS[r.kind] : undefined} /></td>
              </tr>
            ))}
            {aging.rows.length === 0 && (
              <tr><td colSpan={supplier ? 13 : 11} className="px-3 py-8 text-center text-sm text-slate-400">No open items on {fmtDate(aging.asOf)}.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-400">
        Balances are as booked today; the date only sets the day ages are counted on. Credits (advances, on-account money, credit notes) show as negative amounts and reduce their bucket.
        {aging.ledger ? ` Party ledgers total ${fmtMoney(aging.ledger.total)}.` : ""}
      </p>
    </div>
  );
}
