import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtMoney } from "@/lib/format";

export const dynamic = "force-dynamic";

/** Profit & Loss over POSTED journal lines — the statement neither UTech nor
 *  Mapsoft surfaced in-app (UTech only exported XLSX). */
export default async function PnlPage() {
  const accounts = await prisma.account.findMany({
    where: { isGroup: false, isActive: true, type: { in: ["INCOME", "EXPENSE"] } },
    orderBy: { code: "asc" },
  });
  const lines = await prisma.journalLine.findMany({
    where: { journalEntry: { status: "POSTED" }, account: { type: { in: ["INCOME", "EXPENSE"] } } },
    select: { accountId: true, debit: true, credit: true, account: { select: { type: true } } },
  });
  const map = new Map<number, { debit: number; credit: number; type: string }>();
  for (const l of lines) {
    const t = map.get(l.accountId) ?? { debit: 0, credit: 0, type: l.account.type };
    t.debit += Number(l.debit);
    t.credit += Number(l.credit);
    map.set(l.accountId, t);
  }
  const incomeRows = accounts.filter((a) => a.type === "INCOME").map((a) => {
    const t = map.get(a.id);
    // revenue: credit − debit
    return { code: a.code, name: a.name, amount: (t?.credit ?? 0) - (t?.debit ?? 0) };
  }).filter((r) => r.amount !== 0);
  const expenseRows = accounts.filter((a) => a.type === "EXPENSE").map((a) => {
    const t = map.get(a.id);
    // expense: debit − credit
    return { code: a.code, name: a.name, amount: (t?.debit ?? 0) - (t?.credit ?? 0) };
  }).filter((r) => r.amount !== 0);
  const totalIncome = incomeRows.reduce((s, r) => s + r.amount, 0);
  const totalExpense = expenseRows.reduce((s, r) => s + r.amount, 0);
  const net = totalIncome - totalExpense;

  const Section = ({ title, rows, total, tone }: any) => (
    <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 bg-slate-50 px-4 py-3 text-sm font-semibold text-slate-800">{title}</div>
      <table className="min-w-full divide-y divide-slate-50 text-sm">
        <tbody className="divide-y divide-slate-50">
          {rows.length === 0 && <tr><td className="px-4 py-5 text-slate-400">No posted amounts.</td></tr>}
          {rows.map((r: any) => (
            <tr key={r.code} className="hover:bg-slate-50/60">
              <td className="px-4 py-2.5 font-mono text-xs text-slate-500">{r.code}</td>
              <td className="px-4 py-2.5 font-medium text-slate-800">{r.name}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.amount)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot className="bg-slate-50 font-bold">
          <tr>
            <td className="px-4 py-3" colSpan={2}>Total</td>
            <td className={`px-4 py-3 text-right tabular-nums ${tone}`}>{fmtMoney(total)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );

  return (
    <div className="space-y-5">
      <PageHeader title="Profit & Loss" subtitle="Across all posted journals — income vs expenses" />
      <Section title="Income" rows={incomeRows} total={totalIncome} tone="text-emerald-700" />
      <Section title="Expenses" rows={expenseRows} total={totalExpense} tone="text-rose-700" />
      <div className={`flex items-center justify-between rounded-xl px-6 py-5 shadow-sm ring-1 ${net >= 0 ? "bg-emerald-50 ring-emerald-200" : "bg-rose-50 ring-rose-200"}`}>
        <span className="text-sm font-semibold text-slate-800">Net profit {net >= 0 ? "(profit)" : "(loss)"}</span>
        <span className={`text-2xl font-bold tabular-nums ${net >= 0 ? "text-emerald-700" : "text-rose-700"}`}>{fmtMoney(net)}</span>
      </div>
    </div>
  );
}
