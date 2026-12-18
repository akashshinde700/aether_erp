import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtMoney } from "@/lib/format";

export const dynamic = "force-dynamic";

/** Trial balance over POSTED journal lines — ERPNext Financial Statements /
 *  the report UTech only offered as raw XLSX export. */
export default async function TrialBalancePage() {
  await requirePageAccess("reports");
  const [accounts, lines] = await Promise.all([
    prisma.account.findMany({ where: { isGroup: false, isActive: true }, orderBy: { code: "asc" } }),
    prisma.journalLine.findMany({
      where: { journalEntry: { status: "POSTED" } },
      select: { accountId: true, debit: true, credit: true },
    }),
  ]);
  const totals = new Map<number, { debit: number; credit: number }>();
  for (const l of lines) {
    const t = totals.get(l.accountId) ?? { debit: 0, credit: 0 };
    t.debit += Number(l.debit);
    t.credit += Number(l.credit);
    totals.set(l.accountId, t);
  }
  const rows = accounts
    .map((a) => {
      const t = totals.get(a.id) ?? { debit: 0, credit: 0 };
      const net = t.debit - t.credit;
      return { code: a.code, name: a.name, type: a.type, debit: t.debit, credit: t.credit, closing: net };
    })
    .filter((r) => r.debit !== 0 || r.credit !== 0);
  const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
  const totalCredit = rows.reduce((s, r) => s + r.credit, 0);
  const balanced = Math.abs(totalDebit - totalCredit) < 0.01;

  return (
    <div>
      <PageHeader title="Trial Balance" subtitle="Movement of every account across posted journals — Dr must equal Cr"
        actions={<span className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 ${balanced ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : "bg-rose-50 text-rose-700 ring-rose-200"}`}>
          {balanced ? "Balanced" : "Out of balance!"}
        </span>} />
      <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="min-w-full divide-y divide-slate-100 text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Code</th>
              <th className="px-4 py-2.5">Account</th>
              <th className="px-4 py-2.5">Type</th>
              <th className="px-4 py-2.5 text-right">Debit</th>
              <th className="px-4 py-2.5 text-right">Credit</th>
              <th className="px-4 py-2.5 text-right">Closing (Dr − Cr)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
            {rows.map((r) => (
              <tr key={r.code} className="hover:bg-slate-50/60">
                <td className="px-4 py-2.5 font-mono text-xs text-slate-500">{r.code}</td>
                <td className="px-4 py-2.5 font-medium text-slate-800">{r.name}</td>
                <td className="px-4 py-2.5 text-xs text-slate-400">{r.type}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.debit ? fmtMoney(r.debit) : "-"}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.credit ? fmtMoney(r.credit) : "-"}</td>
                <td className={`px-4 py-2.5 text-right font-semibold tabular-nums ${r.closing < 0 ? "text-slate-600" : "text-slate-800"}`}>
                  {fmtMoney(r.closing)}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="bg-slate-50 text-sm font-bold">
            <tr>
              <td className="px-4 py-3" colSpan={3}>Total</td>
              <td className="px-4 py-3 text-right tabular-nums">{fmtMoney(totalDebit)}</td>
              <td className="px-4 py-3 text-right tabular-nums">{fmtMoney(totalCredit)}</td>
              <td className="px-4 py-3 text-right tabular-nums">{fmtMoney(totalDebit - totalCredit)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
