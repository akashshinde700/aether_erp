import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { cashBankAccounts, cashBookData, resolvePeriod } from "@/server/api/reports";
import { ReportError, ReportFilter, Tile, loadReport, qs } from "../trial-balance/PeriodFilter";

export const dynamic = "force-dynamic";

/** Cash and bank book: receipts and payments of the cash / bank ledgers with the opening balance brought forward. */
export default async function CashBookPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string; account?: string }> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const input = { from: sp.from?.trim() || undefined, to: sp.to?.trim() || undefined };
  const account = sp.account?.trim() || undefined;
  const { data: book, error } = await loadReport(async () => cashBookData(prisma, await resolvePeriod(input, prisma, "month"), account));
  const accounts = book?.accounts ?? (await cashBankAccounts(prisma));
  const showAccount = !book?.account;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Cash & Bank Book"
        subtitle={book ? `${book.account ? `${book.account.code} · ${book.account.name}` : "All cash and bank accounts"} · ${fmtDate(book.period.from)} – ${fmtDate(book.period.to)}` : "Receipts and payments of the cash and bank ledgers"}
      />
      <ReportFilter
        fields={[
          { name: "account", label: "Account", type: "select", value: account ?? "", options: [{ value: "", label: "All cash and bank accounts" }, ...accounts.map((a) => ({ value: a.code, label: `${a.code} · ${a.name}` }))] },
          { name: "from", label: "From", type: "date", value: input.from ?? book?.period.from },
          { name: "to", label: "To", type: "date", value: input.to ?? book?.period.to },
        ]}
        csvHref={`/api/reports/cash-book${qs({ ...input, account, format: "csv" })}`}
        print
        resetHref="/reports/cash-book"
      />
      {error && <ReportError message={error} />}
      {book && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile label="Opening balance" value={fmtMoney(book.opening)} />
            <Tile label="Receipts" value={fmtMoney(book.receipts)} tone="emerald" />
            <Tile label="Payments" value={fmtMoney(book.payments)} tone="rose" />
            <Tile label="Closing balance" value={fmtMoney(book.closing)} tone="indigo" />
          </div>
          <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <table className="w-full border-collapse">
              <thead>
                <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2 text-left">Date</th>
                  <th className="px-3 py-2 text-left">Voucher</th>
                  {showAccount && <th className="px-3 py-2 text-left">Cash / bank</th>}
                  <th className="px-3 py-2 text-left">Particulars (contra)</th>
                  <th className="px-3 py-2 text-left">Narration</th>
                  <th className="px-3 py-2 text-right">Receipt</th>
                  <th className="px-3 py-2 text-right">Payment</th>
                  <th className="px-3 py-2 text-right">Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                <tr className="bg-slate-50/60 text-sm font-medium text-slate-700">
                  <td className="px-3 py-2">{fmtDate(book.period.from)}</td>
                  <td className="px-3 py-2" colSpan={showAccount ? 4 : 3}>Opening balance brought forward</td>
                  <td className="px-3 py-2" />
                  <td className="px-3 py-2" />
                  <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(book.opening)}</td>
                </tr>
                {book.rows.map((r) => (
                  <tr key={r.journalId} className="hover:bg-slate-50/60">
                    <td className="px-3 py-2 text-sm">{fmtDate(r.day)}</td>
                    <td className="px-3 py-2 text-sm font-medium text-indigo-700">{r.number}</td>
                    {showAccount && <td className="px-3 py-2 text-sm text-slate-600">{r.account}</td>}
                    <td className="px-3 py-2 text-sm">{r.contra}</td>
                    <td className="px-3 py-2 text-sm text-slate-500">{r.narration ?? "—"}</td>
                    <td className="px-3 py-2 text-right text-sm tabular-nums text-emerald-700">{r.receipt ? fmtMoney(r.receipt) : ""}</td>
                    <td className="px-3 py-2 text-right text-sm tabular-nums text-rose-700">{r.payment ? fmtMoney(r.payment) : ""}</td>
                    <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums">{fmtMoney(r.balance)}</td>
                  </tr>
                ))}
                {book.rows.length === 0 && (
                  <tr><td colSpan={showAccount ? 8 : 7} className="px-3 py-8 text-center text-sm text-slate-400">{accounts.length ? "No cash or bank vouchers in this period." : "No cash or bank accounts in the chart of accounts."}</td></tr>
                )}
              </tbody>
              <tfoot className="bg-slate-50 text-sm font-semibold">
                <tr>
                  <td className="px-3 py-2" colSpan={showAccount ? 5 : 4}>Totals ({book.rows.length} vouchers)</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(book.receipts)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(book.payments)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(book.closing)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
