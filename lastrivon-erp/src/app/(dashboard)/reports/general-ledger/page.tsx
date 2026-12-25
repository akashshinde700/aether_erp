import Link from "next/link";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtMoney, fmtDate } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { generalLedgerData } from "@/server/api/reports";
import { ReportError, ReportFilter, loadReport, qs } from "../trial-balance/PeriodFilter";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 200;

/** Posted journal lines with the opening balance brought forward, running balance and server-side paging. */
export default async function GeneralLedgerPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const accounts = await prisma.account.findMany({ where: { isGroup: false }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true } });
  const accountId = sp.accountId && /^\d+$/.test(sp.accountId) ? Number(sp.accountId) : undefined;
  const from = sp.from?.trim() || undefined;
  const to = sp.to?.trim() || undefined;
  const page = sp.page && /^\d+$/.test(sp.page) && Number(sp.page) > 0 ? Number(sp.page) : 1;
  const { data: gl, error } = await loadReport(() => generalLedgerData(prisma, { accountId, from, to, page, pageSize: PAGE_SIZE }));
  const pageHref = (p: number) => `/reports/general-ledger${qs({ accountId, from, to, page: p > 1 ? p : undefined })}`;

  return (
    <div>
      <PageHeader title="General Ledger" subtitle="Posted journal lines with the opening balance brought forward and a running balance (Dr − Cr)" />
      <ReportFilter
        fields={[
          { name: "accountId", label: "Account", type: "select", value: accountId ? String(accountId) : "", options: [{ value: "", label: "All accounts" }, ...accounts.map((a) => ({ value: String(a.id), label: `${a.code} · ${a.name}` }))] },
          { name: "from", label: "From", type: "date", value: from },
          { name: "to", label: "To", type: "date", value: to },
        ]}
        csvHref={`/api/reports/general-ledger${qs({ accountId, from, to, format: "csv" })}`}
        print
        resetHref="/reports/general-ledger"
      />
      {error && <ReportError message={error} />}
      {gl && (
        <>
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full border-collapse">
              <thead>
                <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2 text-left">Date</th><th className="px-3 py-2 text-left">Journal</th>
                  <th className="px-3 py-2 text-left">Account</th><th className="px-3 py-2 text-left">Narration</th>
                  <th className="px-3 py-2 text-right">Debit</th><th className="px-3 py-2 text-right">Credit</th>
                  <th className="px-3 py-2 text-right">Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {gl.from && (
                  <tr className="bg-slate-50/60 text-sm font-medium text-slate-700">
                    <td className="px-3 py-2">{fmtDate(gl.from)}</td>
                    <td className="px-3 py-2" colSpan={5}>
                      Opening balance brought forward
                      {gl.openingSince && <span className="ml-1 font-normal text-slate-500">(income / expense account: entries since {fmtDate(gl.openingSince)}, the start of the financial year)</span>}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(gl.opening)}</td>
                  </tr>
                )}
                {gl.rows.length === 0 && <tr><td colSpan={7} className="px-3 py-8 text-center text-sm text-slate-400">No posted journal lines for this filter.</td></tr>}
                {gl.rows.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50/60">
                    <td className="px-3 py-2 text-sm">{fmtDate(r.day)}</td>
                    <td className="px-3 py-2 text-sm font-medium text-indigo-700">{r.number}</td>
                    <td className="px-3 py-2 text-sm">{r.account}</td>
                    <td className="px-3 py-2 text-sm text-slate-500">{r.narration ?? r.notes ?? "-"}</td>
                    <td className="px-3 py-2 text-right text-sm tabular-nums">{r.debit ? fmtMoney(r.debit) : ""}</td>
                    <td className="px-3 py-2 text-right text-sm tabular-nums">{r.credit ? fmtMoney(r.credit) : ""}</td>
                    <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums">{fmtMoney(r.balance)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-slate-50 font-semibold">
                <tr>
                  <td colSpan={4} className="px-3 py-2 text-sm">Totals ({gl.count} lines{gl.pages > 1 ? `, all pages` : ""})</td>
                  <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(gl.totalDebit)}</td>
                  <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(gl.totalCredit)}</td>
                  <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(gl.closing)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          {gl.pages > 1 && (
            <div className="mt-3 flex items-center justify-between text-sm text-slate-600 print:hidden">
              <span>Page {gl.page ?? 1} of {gl.pages}</span>
              <div className="flex gap-2">
                {(gl.page ?? 1) > 1 && <Link href={pageHref((gl.page ?? 1) - 1)} className="rounded-md px-3 py-1.5 ring-1 ring-slate-300 hover:bg-slate-50">Previous</Link>}
                {(gl.page ?? 1) < gl.pages && <Link href={pageHref((gl.page ?? 1) + 1)} className="rounded-md px-3 py-1.5 ring-1 ring-slate-300 hover:bg-slate-50">Next</Link>}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
