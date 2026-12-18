import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtMoney, fmtDate } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function GeneralLedgerPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const accounts = await prisma.account.findMany({ where: { isGroup: false }, orderBy: { code: "asc" } });
  const accountId = sp.accountId ? Number(sp.accountId) : null;
  const from = sp.from ?? "";
  const to = sp.to ?? "";

  const rows = await prisma.journalLine.findMany({
    where: accountId ? { accountId } : {},
    orderBy: [{ journalEntry: { date: "asc" } }, { id: "asc" }],
    include: { account: true, journalEntry: true },
  });
  const filtered = rows.filter((r) => {
    if (r.journalEntry.status !== "POSTED") return false;
    const d = new Date(r.journalEntry.date);
    if (from && d < new Date(from)) return false;
    if (to && d > new Date(to + "T23:59:59")) return false;
    return true;
  });
  const { ledger, balance } = filtered.reduce<{ ledger: ((typeof filtered)[number] & { balance: number })[]; balance: number }>(
    (acc, r) => {
      const next = Math.round((acc.balance + Number(r.debit) - Number(r.credit)) * 100) / 100;
      acc.ledger.push({ ...r, balance: next });
      acc.balance = next;
      return acc;
    },
    { ledger: [], balance: 0 },
  );
  const totalDr = ledger.reduce((s, r) => s + Number(r.debit), 0);
  const totalCr = ledger.reduce((s, r) => s + Number(r.credit), 0);

  return (
    <div>
      <PageHeader title="General Ledger" subtitle="Posted journal lines with running balance — filter by account and date range" />
      <form method="get" className="mb-4 flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div>
          <label htmlFor="f-accountId" className="mb-1 block text-xs font-medium text-slate-600">Account</label>
          <select id="f-accountId" name="accountId" defaultValue={sp.accountId ?? ""} className="rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300">
            <option value="">All accounts</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="f-from" className="mb-1 block text-xs font-medium text-slate-600">From</label>
          <input type="date" id="f-from" name="from" defaultValue={from} className="rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300" />
        </div>
        <div>
          <label htmlFor="f-to" className="mb-1 block text-xs font-medium text-slate-600">To</label>
          <input type="date" id="f-to" name="to" defaultValue={to} className="rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300" />
        </div>
        <button className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">Run</button>
      </form>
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
            {ledger.length === 0 && <tr><td colSpan={7} className="px-3 py-8 text-center text-sm text-slate-400">No posted journal lines for this filter.</td></tr>}
            {ledger.map((r) => (
              <tr key={r.id} className="hover:bg-slate-50/60">
                <td className="px-3 py-2 text-sm">{fmtDate(r.journalEntry.date)}</td>
                <td className="px-3 py-2 text-sm font-medium text-indigo-700">{r.journalEntry.number}</td>
                <td className="px-3 py-2 text-sm">{r.account.code} · {r.account.name}</td>
                <td className="px-3 py-2 text-sm text-slate-500">{r.journalEntry.narration ?? "-"}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{Number(r.debit) ? fmtMoney(Number(r.debit)) : ""}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{Number(r.credit) ? fmtMoney(Number(r.credit)) : ""}</td>
                <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums">{fmtMoney(r.balance)}</td>
              </tr>
            ))}
          </tbody>
          {ledger.length > 0 && (
            <tfoot className="bg-slate-50 font-semibold">
              <tr>
                <td colSpan={4} className="px-3 py-2 text-sm">Totals ({ledger.length} lines)</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(totalDr)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(totalCr)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(balance)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
