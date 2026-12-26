import Link from "next/link";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { VOUCHER_TYPES, VOUCHER_TYPE_LABELS, parseVoucherType } from "@/lib/banking";
import { resolvePeriod } from "@/server/api/reports";
import { dayBookData } from "@/server/api/dayBook";
import { ReportError, ReportFilter, Tile, loadReport, qs } from "../trial-balance/PeriodFilter";

export const dynamic = "force-dynamic";

/**
 * Round 6 · day book: every posted journal of the period in date order with its Dr / Cr lines, the
 * voucher type (receipt, payment, contra, sales, purchase, journal …) and the document that posted it.
 */
export default async function DayBookPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string; type?: string }> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  const input = { from: sp.from?.trim() || undefined, to: sp.to?.trim() || undefined };
  const type = parseVoucherType(sp.type);
  const { data: book, error } = await loadReport(async () => dayBookData(prisma, await resolvePeriod(input, prisma, "month"), type, user.role));
  const canJournals = can(user.role, "journals");

  return (
    <div className="space-y-5">
      <PageHeader
        title="Day Book"
        subtitle={book ? `${type ? `${VOUCHER_TYPE_LABELS[type]} vouchers` : "All vouchers"} · ${fmtDate(book.period.from)} – ${fmtDate(book.period.to)}` : "Every posted voucher in date order"}
      />
      <ReportFilter
        fields={[
          { name: "from", label: "From", type: "date", value: input.from ?? book?.period.from },
          { name: "to", label: "To", type: "date", value: input.to ?? book?.period.to },
          {
            name: "type", label: "Voucher type", type: "select", value: type ?? "",
            options: [{ value: "", label: "All voucher types" }, ...VOUCHER_TYPES.map((t) => ({ value: t, label: `${VOUCHER_TYPE_LABELS[t]}${book?.byType[t] ? ` (${book.byType[t]})` : ""}` }))],
          },
        ]}
        csvHref={`/api/reports/day-book${qs({ ...input, type: type ?? undefined, format: "csv" })}`}
        print
        resetHref="/reports/day-book"
      />
      {error && <ReportError message={error} />}
      {book && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile label="Vouchers" value={String(book.totals.count)} />
            <Tile label="Total debits" value={fmtMoney(book.totals.debit)} tone="indigo" />
            <Tile label="Total credits" value={fmtMoney(book.totals.credit)} tone="indigo" />
            <Tile label="Difference" value={fmtMoney(Math.abs(book.totals.debit - book.totals.credit))} tone={Math.abs(book.totals.debit - book.totals.credit) > 0.01 ? "rose" : "emerald"} />
          </div>
          <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <table className="w-full border-collapse">
              <thead>
                <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2 text-left">Date</th>
                  <th className="px-3 py-2 text-left">Voucher</th>
                  <th className="px-3 py-2 text-left">Type</th>
                  <th className="px-3 py-2 text-left">Particulars</th>
                  <th className="px-3 py-2 text-right">Debit</th>
                  <th className="px-3 py-2 text-right">Credit</th>
                </tr>
              </thead>
              {book.rows.map((r) => (
                <tbody key={r.id} className="border-t border-slate-200">
                  {r.lines.map((l, i) => (
                    <tr key={`${r.id}-${i}`} className="text-sm">
                      {i === 0 ? (
                        <>
                          <td className="px-3 pt-2 align-top" rowSpan={r.lines.length + 1}>{fmtDate(r.day)}</td>
                          <td className="px-3 pt-2 align-top font-medium" rowSpan={r.lines.length + 1}>
                            {canJournals ? <Link href={`/journals/${r.id}`} className="text-indigo-700 hover:underline">{r.number}</Link> : r.number}
                          </td>
                          <td className="px-3 pt-2 align-top text-slate-600" rowSpan={r.lines.length + 1}>{r.typeLabel}</td>
                        </>
                      ) : null}
                      <td className={`px-3 ${i === 0 ? "pt-2" : ""} ${l.credit > 0 && l.debit === 0 ? "pl-8" : ""}`}>
                        {l.credit > 0 && l.debit === 0 ? "To " : ""}{l.code} · {l.name}
                        {l.notes && <span className="text-xs text-slate-400"> — {l.notes}</span>}
                      </td>
                      <td className={`px-3 ${i === 0 ? "pt-2" : ""} text-right tabular-nums`}>{l.debit ? fmtMoney(l.debit) : ""}</td>
                      <td className={`px-3 ${i === 0 ? "pt-2" : ""} text-right tabular-nums`}>{l.credit ? fmtMoney(l.credit) : ""}</td>
                    </tr>
                  ))}
                  <tr className="text-xs text-slate-500">
                    <td className="px-3 pb-2 pt-0.5" colSpan={3}>
                      {r.narration ?? "—"}
                      {r.source && (
                        <> · {r.source.href ? <Link href={r.source.href} className="font-medium text-indigo-700 hover:underline">{r.source.label}</Link> : r.source.label}</>
                      )}
                    </td>
                  </tr>
                </tbody>
              ))}
              {book.rows.length === 0 && (
                <tbody><tr><td colSpan={6} className="px-3 py-8 text-center text-sm text-slate-400">No posted vouchers in this period{type ? " of this type" : ""}.</td></tr></tbody>
              )}
              <tfoot className="bg-slate-50 text-sm font-semibold">
                <tr>
                  <td className="px-3 py-2" colSpan={4}>Totals ({book.totals.count} vouchers)</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(book.totals.debit)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(book.totals.credit)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
