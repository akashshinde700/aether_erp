import Link from "next/link";
import { prisma } from "@/lib/db";
import { PageHeader, LinkButton, Badge } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtMoney } from "@/lib/format";
import { drCrLabel } from "@/lib/banking";
import { MiniForm } from "@/components/MiniForm";
import { DocActions } from "@/components/DocActions";
import { BankLedgerEditor } from "@/components/banking/BankLedgerEditor";
import { bankLedgerRows, ledgerParentGroups, suggestLedgerCode } from "@/server/api/chartOfAccounts";

export const dynamic = "force-dynamic";

/**
 * Round 6 · bank and cash ledgers (module "accounts"): the accounts receipts, payments, advances and
 * expenses move money through. Balances come from posted journals; a ledger can take one opening
 * balance journal. The company bank details printed on invoices live under /settings/bank.
 */
export default async function BankAccountsPage() {
  const user = await requirePageAccess("accounts");
  const canWrite = can(user.role, "accounts", "write");
  const [rows, groups, nextBank, nextCash] = await Promise.all([
    bankLedgerRows(prisma), ledgerParentGroups(prisma), suggestLedgerCode(prisma, "BANK"), suggestLedgerCode(prisma, "CASH"),
  ]);
  const active = rows.filter((r) => r.isActive);
  const bankTotal = active.filter((r) => r.kind === "BANK").reduce((s, r) => s + r.balance, 0);
  const cashTotal = active.filter((r) => r.kind === "CASH").reduce((s, r) => s + r.balance, 0);
  const canReports = can(user.role, "reports");

  return (
    <div>
      <PageHeader
        title="Bank & Cash Accounts"
        subtitle="The bank and cash ledgers receipts and payments move money through — balances from posted journals"
        actions={<>
          {can(user.role, "settings") && <LinkButton href="/settings/bank" label="Bank details on invoices" variant="secondary" />}
          <LinkButton href="/accounts" label="Chart of accounts" variant="secondary" />
          {canWrite && <BankLedgerEditor label="New bank / cash ledger" groups={groups} suggestedCodes={{ BANK: nextBank, CASH: nextCash }} />}
        </>}
      />

      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Bank balance</div>
          <div className="text-lg font-semibold tabular-nums text-slate-900">{drCrLabel(bankTotal, fmtMoney)}</div>
          <div className="text-[11px] text-slate-400">{active.filter((r) => r.kind === "BANK").length} active bank ledgers</div>
        </div>
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Cash balance</div>
          <div className="text-lg font-semibold tabular-nums text-slate-900">{drCrLabel(cashTotal, fmtMoney)}</div>
          <div className="text-[11px] text-slate-400">{active.filter((r) => r.kind === "CASH").length} active cash ledgers</div>
        </div>
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Total cash & bank</div>
          <div className="text-lg font-semibold tabular-nums text-emerald-700">{drCrLabel(bankTotal + cashTotal, fmtMoney)}</div>
          {canReports && <Link href="/reports/cash-book" className="text-[11px] text-indigo-700 hover:underline">Cash & bank book</Link>}
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Ledger</th>
              <th className="px-3 py-2 text-left">Kind</th>
              <th className="px-3 py-2 text-left">Bank details</th>
              <th className="px-3 py-2 text-left">Opening</th>
              <th className="px-3 py-2 text-left">Last movement</th>
              <th className="px-3 py-2 text-right">Balance</th>
              {canWrite && <th className="relative px-3 py-2"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.length === 0 && (
              <tr><td colSpan={canWrite ? 7 : 6} className="px-3 py-8 text-center text-slate-400">No bank or cash ledger is flagged yet: receipts and payments use Cash in Hand (1005) and Bank (1200).</td></tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className={r.isActive ? "" : "text-slate-400"}>
                <td className="px-3 py-2">
                  <div className="font-medium text-slate-800">
                    {canReports ? <Link href={`/reports/cash-book?account=${encodeURIComponent(r.code)}`} className="hover:underline">{r.code} · {r.name}</Link> : `${r.code} · ${r.name}`}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {r.parent ?? "Top level"}{r.isDefault ? " · default ledger" : ""}{r.description ? ` · ${r.description}` : ""}
                  </div>
                </td>
                <td className="px-3 py-2">
                  {r.kind === "BANK" ? "Bank" : "Cash"}{!r.isActive && <> <Badge status="CANCELLED" label="INACTIVE" /></>}
                </td>
                <td className="px-3 py-2 text-xs text-slate-600">
                  {r.kind === "BANK"
                    ? [r.bankName, r.bankAccountNo ? `A/C ${r.bankAccountNo}` : null, r.bankIfsc ? `IFSC ${r.bankIfsc}` : null, r.bankBranch].filter(Boolean).join(" · ") || "—"
                    : "—"}
                </td>
                <td className="px-3 py-2 text-xs">
                  {r.openingJournal
                    ? (can(user.role, "journals") ? <Link href={`/journals/${r.openingJournal.id}`} className="text-indigo-700 hover:underline">{r.openingJournal.number}</Link> : r.openingJournal.number)
                    : "—"}
                </td>
                <td className="px-3 py-2 text-xs">{r.lastMovement ? fmtDate(r.lastMovement) : "—"}</td>
                <td className="px-3 py-2 text-right font-semibold tabular-nums">{drCrLabel(r.balance, fmtMoney)}</td>
                {canWrite && (
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap justify-end gap-1">
                      <BankLedgerEditor label="Edit" variant="ghost" size="sm" groups={groups} lockCode={r.isDefault || r.postings > 0}
                        ledger={{
                          id: r.id, kind: r.kind, code: r.code, name: r.name, parentId: r.parentId, bankName: r.bankName,
                          bankAccountNo: r.bankAccountNo, bankIfsc: r.bankIfsc, bankBranch: r.bankBranch, description: r.description,
                        }} />
                      {r.isActive && !r.openingJournal && (
                        <MiniForm label="Opening balance" variant="secondary" size="sm" endpoint={`/api/bank-accounts/${r.id}/opening`}
                          title={`Opening balance of ${r.code} · ${r.name}`} submitLabel="Post opening balance"
                          fields={[
                            { key: "amount", label: "Amount (₹)", type: "number", required: true },
                            { key: "side", label: "Side", type: "select", required: true, opts: [{ value: "DR", label: "Debit (money in the account)" }, { value: "CR", label: "Credit (overdraft)" }] },
                            { key: "date", label: "As of", type: "date", required: true, hint: "Posts Dr ledger / Cr Opening Balance Equity (3200)" },
                          ]} />
                      )}
                      {!r.isDefault && (
                        <DocActions actions={[
                          r.isActive
                            ? { label: "Deactivate", endpoint: `/api/bank-accounts/${r.id}`, method: "PUT", body: { isActive: false }, variant: "danger",
                              confirm: `Deactivate ${r.code} ${r.name}? It is no longer offered on receipts and payments (only possible at a zero balance).` }
                            : { label: "Activate", endpoint: `/api/bank-accounts/${r.id}`, method: "PUT", body: { isActive: true } },
                        ]} />
                      )}
                    </div>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-xs text-slate-500">
        Cash receipts and payments go through a cash ledger; NEFT, RTGS, IMPS, UPI, cheque and card through a bank ledger. Bank charges are booked to Bank Charges (5720).
      </p>
    </div>
  );
}
