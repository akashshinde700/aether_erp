import {
  AlertTriangle, ArrowDownLeft, ArrowUpRight, BarChart3, BookOpen, Calculator, FileText, HandCoins, Landmark,
  Percent, PieChart, PiggyBank, Receipt, Scale, Stamp, TrendingDown, TrendingUp, Wallet,
} from "lucide-react";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtDate } from "@/lib/format";
import { cn, LinkButton } from "@/components/ui";
import {
  AttentionList, BarList, DashHeader, KpiCard, KpiGrid, MiniList, MiniRight, Panel, QuickLinks, fmtInr0, fmtInrCompact, only,
  type AttentionItem, type QuickLink,
} from "@/components/dash";
import { SERIES, StackedBar, TrendChart } from "@/components/charts";
import { loadAccountingDashboard } from "@/lib/dashboards/accounting";
import type { LedgerAccount } from "@/lib/dashboards/common";

export const dynamic = "force-dynamic";

const ic = "h-4 w-4";
const pi = "h-3.5 w-3.5";
const GL = "/reports/general-ledger";

/** One account → its general ledger; several → the trial balance. */
function ledgerHref(accounts: LedgerAccount[]): string {
  return accounts.length === 1 ? `${GL}?accountId=${accounts[0].id}` : "/reports/trial-balance";
}

function change(cur: number, prev: number): string {
  if (!prev) return cur ? "No figure last month" : "Same as last month";
  const p = Math.round(((cur - prev) / Math.abs(prev)) * 100);
  return `${p >= 0 ? "+" : "−"}${Math.abs(p)}% vs last month`;
}

/** Mapsoft-style accounts dashboard: liquidity, receivables vs payables, GST, P&L and recent entries. */
export default async function AccountingDashboardPage() {
  const user = await requirePageAccess("reports");
  const role = user.role;
  const r = (m: string) => can(role, m, "read");
  const w = (m: string) => can(role, m, "write");
  const d = await loadAccountingDashboard(new Date(), { tds: r("tds"), advances: r("advances") });
  const { money: m, pnl, gst } = d;
  const liquid = [...m.cashAccounts, ...m.bankAccounts];
  const negative = liquid.filter((a) => a.balance < -0.005);

  const attention = only<AttentionItem>([
    r("invoices") && { title: "Overdue invoices", sub: m.overdueReceivable ? `${fmtInr0(m.overdueReceivable)} past due` : "Nothing past due", count: d.overdueInvoices, icon: <Receipt className={ic} />, tone: "red", href: "/reports/receivables-aging" },
    r("vendor-bills") && { title: "Vendor bills overdue", sub: m.overduePayable ? `${fmtInr0(m.overduePayable)} past due` : "Nothing past due", count: d.overdueBills, icon: <FileText className={ic} />, tone: "orange", href: "/vendor-bills" },
    r("vendor-bills") && { title: "Vendor bills due in 7 days", sub: m.dueSoonPayable ? `${fmtInr0(m.dueSoonPayable)} to arrange` : "Nothing due this week", count: d.dueSoonBills, icon: <HandCoins className={ic} />, tone: "amber", href: "/vendor-bills" },
    r("journals") && { title: "Draft journals", sub: "Not yet posted to the ledger", count: d.draftJournals, icon: <BookOpen className={ic} />, tone: "violet", href: "/journals" },
    d.tdsPending && {
      title: "TDS deposits overdue", count: d.tdsPending.overdueCount, icon: <Stamp className={ic} />, tone: "red", href: "/tds/challans",
      sub: d.tdsPending.overdueCount ? `${fmtInr0(d.tdsPending.overdue)} past the 7th-of-next-month due date` : "Every deduction is within its due date",
    },
    { title: "Cash / bank accounts in overdraft", sub: negative.length ? negative.map((a) => a.name).join(", ") : "All balances positive", count: negative.length, icon: <Landmark className={ic} />, tone: "red", href: negative.length === 1 ? `${GL}?accountId=${negative[0].id}` : "/reports/trial-balance" },
  ]);

  const quick = only<QuickLink>([
    w("journals") && { href: "/journals/new", label: "New journal", icon: <BookOpen className={ic} /> },
    w("payments") && { href: "/payments/new", label: "New payment / receipt", icon: <Wallet className={ic} /> },
    w("expenses") && { href: "/expenses/new", label: "New expense", icon: <Receipt className={ic} /> },
    { href: "/reports/trial-balance", label: "Trial balance", icon: <Scale className={ic} /> },
    { href: "/reports/pnl", label: "Profit & loss", icon: <TrendingUp className={ic} /> },
    { href: GL, label: "General ledger", icon: <BookOpen className={ic} /> },
    { href: "/reports/party-ledger", label: "Party ledger", icon: <FileText className={ic} /> },
    { href: "/reports/receivables-aging", label: "Receivables aging", icon: <Calculator className={ic} /> },
    { href: "/gst-returns", label: "GST returns", icon: <Percent className={ic} /> },
    r("accounts") && { href: "/accounts", label: "Chart of accounts", icon: <Landmark className={ic} /> },
    r("expenses") && { href: "/expenses", label: "Expenses", icon: <PieChart className={ic} /> },
  ]);

  const pl = [
    { label: "Income", cur: pnl.cur.income, prev: pnl.prev.income, tone: "text-emerald-700" },
    { label: "Expenses", cur: pnl.cur.expense, prev: pnl.prev.expense, tone: "text-rose-700" },
    { label: "Net profit", cur: pnl.cur.net, prev: pnl.prev.net, tone: pnl.cur.net >= 0 ? "text-emerald-700" : "text-rose-700" },
  ];

  return (
    <div>
      <DashHeader title="Accounts dashboard" subtitle="Cash, receivables vs payables, GST and profit from posted journals"
        actions={w("journals") ? <LinkButton href="/journals/new" label="+ New journal" /> : undefined} />

      <KpiGrid cols={6}>
        <KpiCard label="Cash in hand" value={fmtInrCompact(m.cash)} tone="green" icon={<Wallet className={ic} />}
          sub={m.cashAccounts.length ? `${m.cashAccounts.length} cash account${m.cashAccounts.length === 1 ? "" : "s"}` : "No cash account"} href={ledgerHref(m.cashAccounts)} />
        <KpiCard label="Bank balance" value={fmtInrCompact(m.bank)} tone="blue" icon={<Landmark className={ic} />}
          sub={m.bankAccounts.length ? `${m.bankAccounts.length} bank account${m.bankAccounts.length === 1 ? "" : "s"}` : "No bank account"} href={ledgerHref(m.bankAccounts)} />
        <KpiCard label="To receive" value={fmtInrCompact(m.receivable)} tone="teal" icon={<ArrowDownLeft className={ic} />}
          sub={`${m.receivableCount} open invoice${m.receivableCount === 1 ? "" : "s"}`} href="/reports/receivables-aging" />
        <KpiCard label="To pay" value={fmtInrCompact(m.payable)} tone="orange" icon={<ArrowUpRight className={ic} />}
          sub={`${m.payableCount} open vendor bill${m.payableCount === 1 ? "" : "s"}`} href={r("vendor-bills") ? "/vendor-bills" : undefined} />
        <KpiCard label="GST payable (month)" value={fmtInrCompact(gst.cur.net)} tone={gst.cur.net > 0 ? "amber" : "green"} icon={<Percent className={ic} />}
          sub={`Output ${fmtInrCompact(gst.cur.outputTotal)} − input ${fmtInrCompact(gst.cur.input)}`} href="/gst-returns" />
        <KpiCard label="Net profit (month)" value={fmtInrCompact(pnl.cur.net)} tone={pnl.cur.net >= 0 ? "green" : "red"} icon={pnl.cur.net >= 0 ? <TrendingUp className={ic} /> : <TrendingDown className={ic} />}
          sub={change(pnl.cur.net, pnl.prev.net)} href="/reports/pnl" />
      </KpiGrid>

      {(d.tdsPending || d.openAdvances) && (
        <KpiGrid cols={d.tdsPending && d.openAdvances ? 3 : 2} className="mt-4">
          {d.tdsPending && (
            <KpiCard label="TDS pending deposit" value={fmtInrCompact(d.tdsPending.amount)} icon={<Stamp className={ic} />}
              tone={d.tdsPending.overdueCount ? "red" : d.tdsPending.count ? "amber" : "green"} href="/tds/challans"
              sub={d.tdsPending.count
                ? `${d.tdsPending.count} deduction${d.tdsPending.count === 1 ? "" : "s"} without a challan${d.tdsPending.overdueCount
                  ? ` · ${fmtInr0(d.tdsPending.overdue)} overdue (${d.tdsPending.overdueCount})`
                  : d.tdsPending.nextDue ? ` · next due ${fmtDate(d.tdsPending.nextDue)}` : ""}`
                : "Nothing waiting for a challan"} />
          )}
          {d.openAdvances && (
            <KpiCard label="Customer advances (open)" value={fmtInrCompact(d.openAdvances.customer)} icon={<PiggyBank className={ic} />} tone="violet"
              href="/advances?tab=customer"
              sub={d.openAdvances.customerCount ? `${d.openAdvances.customerCount} advance${d.openAdvances.customerCount === 1 ? "" : "s"} still to adjust against invoices` : "No unadjusted customer advance"} />
          )}
          {d.openAdvances && (
            <KpiCard label="Supplier advances (open)" value={fmtInrCompact(d.openAdvances.supplier)} icon={<HandCoins className={ic} />} tone="slate"
              href="/advances?tab=supplier"
              sub={d.openAdvances.supplierCount ? `${d.openAdvances.supplierCount} advance${d.openAdvances.supplierCount === 1 ? "" : "s"} still to adjust against vendor bills` : "No unadjusted supplier advance"} />
          )}
        </KpiGrid>
      )}

      <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Needs attention" icon={<AlertTriangle className={pi} />} tone="orange">
          <AttentionList items={attention} />
        </Panel>
        <Panel title="Income vs expenses — last 12 months" icon={<BarChart3 className={pi} />} className="xl:col-span-2" bodyClassName="p-4" viewAllHref="/reports/pnl">
          <TrendChart data={d.trend} valueFmt={fmtInrCompact} title="Income and expenses per month from posted journals"
            series={[{ label: "Income", color: SERIES.positive }, { label: "Expenses", color: SERIES.negative }]} />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Profit & loss — this month vs last" icon={<TrendingUp className={pi} />} tone="green" viewAllHref="/reports/pnl" bodyClassName="p-0">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="text-[11px] uppercase tracking-wide text-slate-500">
                <th scope="col" className="relative px-4 py-2 text-left font-semibold"><span className="sr-only">Line</span></th>
                <th scope="col" className="px-4 py-2 text-right font-semibold">This month</th>
                <th scope="col" className="px-4 py-2 text-right font-semibold">Last month</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {pl.map((row) => (
                <tr key={row.label} className={row.label === "Net profit" ? "bg-slate-50 font-semibold" : undefined}>
                  <th scope="row" className="px-4 py-2.5 text-left font-medium text-slate-700">{row.label}</th>
                  <td className={cn("px-4 py-2.5 text-right tabular-nums", row.tone)}>{fmtInr0(row.cur)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{fmtInr0(row.prev)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="px-4 pb-3 pt-2 text-[11px] text-slate-400">
            Cash and bank this month: received {fmtInr0(d.receipts.amount)} ({d.receipts.count}) · paid out {fmtInr0(d.paymentsOut.amount)} ({d.paymentsOut.count}) · TDS entries left out
          </p>
        </Panel>

        <Panel title="GST — this month" icon={<Percent className={pi} />} tone="amber" viewAllHref="/gst-returns" bodyClassName="p-0">
          <table className="min-w-full text-sm">
            <tbody className="divide-y divide-slate-100">
              {gst.cur.output.map((o) => (
                <tr key={o.code}>
                  <th scope="row" className="px-4 py-2 text-left font-medium text-slate-700">{o.label}</th>
                  <td className="px-4 py-2 text-right tabular-nums text-slate-800">{fmtInr0(o.value)}</td>
                </tr>
              ))}
              <tr>
                <th scope="row" className="px-4 py-2 text-left font-medium text-slate-700">Less: input GST credit</th>
                <td className="px-4 py-2 text-right tabular-nums text-emerald-700">−{fmtInr0(gst.cur.input)}</td>
              </tr>
              <tr className="bg-slate-50 font-semibold">
                <th scope="row" className="px-4 py-2.5 text-left text-slate-800">{gst.cur.net >= 0 ? "Net GST payable" : "Net input credit carried"}</th>
                <td className={cn("px-4 py-2.5 text-right tabular-nums", gst.cur.net > 0 ? "text-amber-700" : "text-emerald-700")}>{fmtInr0(Math.abs(gst.cur.net))}</td>
              </tr>
            </tbody>
          </table>
          <p className="px-4 pb-3 pt-2 text-[11px] text-slate-400">
            Last month net {fmtInr0(gst.prev.net)} · ledger balance to date {fmtInr0(gst.balance.net)}. From posted journals; file from GST returns.
          </p>
        </Panel>

        <Panel title="Cash & bank accounts" icon={<Landmark className={pi} />} tone="blue" viewAllHref="/reports/trial-balance">
          <MiniList empty="No cash or bank accounts in the chart of accounts." items={liquid.map((a) => ({
            key: a.id, href: `${GL}?accountId=${a.id}`, icon: m.cashAccounts.includes(a) ? <Wallet className={ic} /> : <Landmark className={ic} />,
            title: a.name, sub: `${a.code} · ${m.cashAccounts.includes(a) ? "Cash" : "Bank"}`,
            right: <MiniRight value={fmtInr0(a.balance)} tone={a.balance < 0 ? "red" : "normal"} />,
          }))} />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Receivables aging" icon={<ArrowDownLeft className={pi} />} tone="teal" viewAllHref="/reports/receivables-aging" bodyClassName="p-4">
          <StackedBar segments={d.receivableAging} valueFmt={fmtInrCompact} title="Receivables by days past due" empty="Nothing to collect." />
          {d.topDebtors.length > 0 && (
            <div className="mt-4 border-t border-slate-100 pt-3">
              <BarList rows={d.topDebtors.map((p) => ({ label: p.party, value: p.total, right: fmtInrCompact(p.total) }))} />
            </div>
          )}
        </Panel>
        <Panel title="Payables aging" icon={<ArrowUpRight className={pi} />} tone="orange" viewAllHref={r("vendor-bills") ? "/vendor-bills" : undefined} bodyClassName="p-4">
          <StackedBar segments={d.payableAging} valueFmt={fmtInrCompact} title="Payables by days past due" empty="Nothing to pay." />
          <div className="mt-4 grid grid-cols-2 gap-3 border-t border-slate-100 pt-3 text-sm">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">To receive</div>
              <div className="mt-0.5 font-bold tabular-nums text-teal-700">{fmtInr0(m.receivable)}</div>
            </div>
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">To pay</div>
              <div className="mt-0.5 font-bold tabular-nums text-orange-600">{fmtInr0(m.payable)}</div>
            </div>
            <p className="col-span-2 text-[11px] text-slate-400">
              Net working position {fmtInr0(m.receivable - m.payable)} · ages count from the due date (bill date when none).
            </p>
          </div>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-4">
        <Panel title="Expenses by category" icon={<PieChart className={pi} />} tone="pink" viewAllHref={r("expenses") ? "/expenses" : undefined}>
          <p className="px-3 pt-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">This month · {fmtInr0(d.expenseMonthTotal)}</p>
          <BarList empty="No expenses booked this month." rows={d.expenseCats.map((c) => ({ label: c.label, value: c.value, right: fmtInrCompact(c.value), count: c.count }))} />
          <p className="px-3 pt-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Last 3 months</p>
          <BarList empty="No expenses in the last 3 months." rows={d.expenseCatsQuarter.map((c) => ({ label: c.label, value: c.value, right: fmtInrCompact(c.value), count: c.count }))} />
        </Panel>
        <Panel title="Top expense accounts — this month" icon={<TrendingDown className={pi} />} tone="red">
          <BarList empty="No expense postings this month."
            rows={d.expenseAccounts.map((a) => ({ label: `${a.code} · ${a.name}`, value: a.balance, right: fmtInrCompact(a.balance), href: `${GL}?accountId=${a.id}` }))} />
        </Panel>
        <Panel title="Recent journals" icon={<BookOpen className={pi} />} tone="violet" viewAllHref={r("journals") ? "/journals" : undefined}>
          <MiniList empty="No journals yet." items={d.journals.map((j) => ({
            key: j.id, href: r("journals") ? `/journals/${j.id}` : undefined, icon: <BookOpen className={ic} />,
            title: j.number, sub: `${fmtDate(j.date)} · ${j.narration ?? "No narration"}`,
            right: <MiniRight value={fmtInr0(Number(j.totalDebit))} sub={j.status.toLowerCase()} tone={j.status === "CANCELLED" ? "red" : "normal"} />,
          }))} />
        </Panel>
        <Panel title="Recent payments" icon={<Wallet className={pi} />} tone="green" viewAllHref={r("payments") ? "/payments" : undefined}>
          <MiniList empty="No payments yet." items={d.payments.map((p) => ({
            key: p.id, href: r("payments") ? "/payments" : undefined,
            icon: p.direction === "RECEIPT" ? <ArrowDownLeft className={ic} /> : <ArrowUpRight className={ic} />,
            title: `${p.number} · ${p.party?.name ?? "No party"}`, sub: `${fmtDate(p.date)} · ${p.mode}`,
            right: <MiniRight value={`${p.direction === "RECEIPT" ? "+" : "−"}${fmtInr0(Number(p.amount))}`} sub={p.direction === "RECEIPT" ? "received" : "paid"} tone={p.direction === "RECEIPT" ? "green" : "red"} />,
          }))} />
        </Panel>
      </div>

      <QuickLinks title="Quick actions" links={quick} />
    </div>
  );
}
