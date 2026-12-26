import Link from "next/link";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtMoney } from "@/lib/format";
import { ACCOUNT_TYPE_LABELS, ACCOUNT_TYPE_VALUES, drCrLabel } from "@/lib/banking";
import { accountTree } from "@/server/api/chartOfAccounts";
import { AccountEditor, type AccountGroupOption } from "@/components/banking/AccountEditor";

export const dynamic = "force-dynamic";

const tone: Record<string, string> = {
  ASSET: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  LIABILITY: "bg-amber-50 text-amber-700 ring-amber-200",
  EQUITY: "bg-violet-50 text-violet-700 ring-violet-200",
  INCOME: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  EXPENSE: "bg-rose-50 text-rose-700 ring-rose-200",
};

/**
 * Chart of accounts: the tree with each ledger's balance (posted journals, Dr − Cr) and every group's
 * roll-up of the accounts below it. Admin / Manager add and edit accounts (round 6); system accounts
 * and accounts with postings keep their code and type.
 */
export default async function AccountsPage() {
  const user = await requirePageAccess("accounts");
  const canWrite = can(user.role, "accounts", "write");
  const rows = await accountTree();
  const groups: AccountGroupOption[] = rows.filter((r) => r.isGroup && r.isActive).map((r) => ({ id: r.id, code: r.code, name: r.name, type: r.type, depth: r.depth }));
  // Depth-first order: the accounts below a row are the rows right after it with a greater depth.
  const below = (i: number) => {
    const ids: number[] = [];
    for (let j = i + 1; j < rows.length && rows[j].depth > rows[i].depth; j++) ids.push(rows[j].id);
    return ids;
  };
  const byType = ACCOUNT_TYPE_VALUES.map((t) => {
    const net = rows.filter((r) => r.type === t).reduce((s, r) => s + r.net, 0);
    return { type: t, natural: Math.round((t === "ASSET" || t === "EXPENSE" ? net : -net) * 100) / 100 };
  });
  const totalDr = rows.reduce((s, r) => s + Math.max(0, r.net), 0);
  const totalCr = rows.reduce((s, r) => s + Math.max(0, -r.net), 0);

  return (
    <div>
      <PageHeader title="Chart of Accounts" subtitle="Double-entry ledger accounts — the posting targets for every journal; balances from posted journals"
        actions={<>
          <LinkButton href="/settings/bank-accounts" label="Bank & cash accounts" variant="secondary" />
          {canWrite && <AccountEditor label="New account" groups={groups} />}
        </>} />

      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {byType.map((t) => (
          <div key={t.type} className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
            <div className="text-xs text-slate-500">{ACCOUNT_TYPE_LABELS[t.type]}</div>
            <div className="text-base font-semibold tabular-nums text-slate-900">{fmtMoney(t.natural)}</div>
          </div>
        ))}
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Trial balance</div>
          <div className={`text-base font-semibold tabular-nums ${Math.abs(totalDr - totalCr) > 0.01 ? "text-rose-700" : "text-emerald-700"}`}>
            {Math.abs(totalDr - totalCr) > 0.01 ? `Off by ${fmtMoney(Math.abs(totalDr - totalCr))}` : "Balanced"}
          </div>
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Code</th>
              <th className="px-3 py-2 text-left">Account</th>
              <th className="px-3 py-2 text-left">Type</th>
              <th className="px-3 py-2 text-right">Balance</th>
              {canWrite && <th className="relative px-3 py-2"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.length === 0 && (
              <tr><td colSpan={canWrite ? 5 : 4} className="px-3 py-8 text-center text-slate-400">No accounts yet.</td></tr>
            )}
            {rows.map((a, i) => {
              const balance = a.isGroup ? a.rollup : a.net;
              const locked = a.system || a.postings > 0;
              return (
                <tr key={a.id} className={a.depth === 0 ? "bg-slate-50/70 font-semibold" : a.isGroup ? "font-medium" : ""}>
                  <td className="px-3 py-1.5 text-xs tabular-nums text-slate-500">{a.code}</td>
                  <td className="px-3 py-1.5">
                    <div className="flex flex-wrap items-center gap-2" style={{ paddingLeft: a.depth * 20 }}>
                      <span className={a.isActive ? "text-slate-800" : "text-slate-400 line-through"}>{a.name}</span>
                      {a.isGroup && <span className="text-[10px] uppercase tracking-wide text-slate-400">group</span>}
                      {a.isBank && <Link href="/settings/bank-accounts" className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 ring-1 ring-sky-200 hover:underline">bank</Link>}
                      {a.isCash && <Link href="/settings/bank-accounts" className="rounded bg-teal-50 px-1.5 py-0.5 text-[10px] font-medium text-teal-700 ring-1 ring-teal-200 hover:underline">cash</Link>}
                      {a.system && <span className="text-[10px] uppercase tracking-wide text-slate-400" title="Posted to by the system: code and type are fixed">system</span>}
                      {!a.isActive && <Badge status="CANCELLED" label="INACTIVE" />}
                    </div>
                  </td>
                  <td className="px-3 py-1.5">
                    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${tone[a.type] ?? ""}`}>{ACCOUNT_TYPE_LABELS[a.type]}</span>
                  </td>
                  <td className={`px-3 py-1.5 text-right tabular-nums ${a.isGroup ? "text-slate-700" : "text-slate-900"}`}>
                    {balance === 0 && !a.postings && !a.isGroup ? <span className="text-slate-300">—</span> : drCrLabel(balance, fmtMoney)}
                  </td>
                  {canWrite && (
                    <td className="px-3 py-1.5 text-right">
                      <AccountEditor label="Edit" variant="ghost" size="sm" groups={groups} excludeParentIds={[a.id, ...below(i)]}
                        lockCode={locked} lockReason={a.system ? "System account: the code and type are fixed" : "Has journal postings: the code and type are fixed"}
                        account={{
                          id: a.id, code: a.code, name: a.name, type: a.type, parentId: a.parentId, isGroup: a.isGroup, isActive: a.isActive,
                          isBank: a.isBank, isCash: a.isCash, description: a.description,
                        }} />
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
          <tfoot className="bg-slate-50 text-sm font-semibold">
            <tr>
              <td className="px-3 py-2" colSpan={3}>Total debits · total credits (ledgers)</td>
              <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(totalDr)} · {fmtMoney(totalCr)}</td>
              {canWrite && <td />}
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
