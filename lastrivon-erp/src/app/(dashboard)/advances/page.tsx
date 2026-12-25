import Link from "next/link";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtMoney, todayISO } from "@/lib/format";
import { ADVANCE_MODES, ADVANCE_STATUS_OPTIONS, DIRECTION_META, money2, modeLabel } from "@/lib/advances";
import { DataTable } from "@/components/DataTable";
import { LinkButton, PageHeader, td, th } from "@/components/ui";
import { Note } from "@/components/advances/Modal";
import { advanceSummary, listAdvances, type AdvanceListRow } from "@/server/api/advances";

export const dynamic = "force-dynamic";

type Tab = "customer" | "supplier" | "all";
const TABS: { key: Tab; label: string }[] = [
  { key: "customer", label: DIRECTION_META.RECEIVED.tab },
  { key: "supplier", label: DIRECTION_META.PAID.tab },
  { key: "all", label: "All" },
];
const AGED_DAYS = 90;

export default async function AdvancesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("advances");
  const canWrite = can(user.role, "advances", "write");
  const canParties = can(user.role, "parties");
  const sp = await searchParams;
  const one = (k: string) => {
    const v = sp[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const rawTab = one("tab");
  const q = (one("q") ?? "").trim();
  let tab: Tab = TABS.find((t) => t.key === rawTab)?.key ?? "customer";
  if (!rawTab && q) {
    // Search links (/advances?q=ADV-…) open the tab the advance lives in.
    const hit = await prisma.partyAdvance.findFirst({ where: { number: q.toUpperCase() }, select: { direction: true } });
    tab = hit ? (hit.direction === "RECEIVED" ? "customer" : "supplier") : "all";
  }
  const partyId = posInt(one("partyId"));
  const party = partyId ? await prisma.party.findUnique({ where: { id: partyId }, select: { id: true, name: true, code: true } }) : null;

  const [rows, summary] = await Promise.all([listAdvances({ partyId: party?.id ?? null }), advanceSummary(null)]);
  const customerRows = rows.filter((r) => r.direction === "RECEIVED");
  const supplierRows = rows.filter((r) => r.direction === "PAID");
  const shown = tab === "customer" ? customerRows : tab === "supplier" ? supplierRows : rows;
  const counts: Record<Tab, number> = { customer: customerRows.length, supplier: supplierRows.length, all: rows.length };
  const partySummary = summary
    .filter((s) => (tab === "customer" ? s.direction === "RECEIVED" : tab === "supplier" ? s.direction === "PAID" : true))
    .filter((s) => !party || s.partyId === party.id);

  const isOpen = (r: AdvanceListRow) => r.status === "OPEN" || r.status === "PARTIALLY_ADJUSTED";
  const total = (list: AdvanceListRow[], key: "balance" | "amount") => money2(list.reduce((s, r) => s + r[key], 0));
  const openCustomer = customerRows.filter(isOpen);
  const openSupplier = supplierRows.filter(isOpen);
  const agedCutoff = new Date(`${todayISO()}T00:00:00.000Z`).getTime() - AGED_DAYS * 86_400_000;
  const aged = rows.filter((r) => isOpen(r) && new Date(r.date).getTime() < agedCutoff);
  const adjustableNow = money2(summary.filter((s) => !party || s.partyId === party.id).reduce((s, r) => s + r.adjustableNow, 0));
  const tabHref = (t: Tab) => `/advances?tab=${t}${party ? `&partyId=${party.id}` : ""}`;

  const kpis = [
    {
      label: "Held from customers", value: fmtMoney(total(openCustomer, "balance")), tone: "text-indigo-700", href: tabHref("customer"),
      sub: `${openCustomer.length} open advance${openCustomer.length === 1 ? "" : "s"} · ledger 2150`,
    },
    {
      label: "Paid to suppliers", value: fmtMoney(total(openSupplier, "balance")), tone: "text-sky-700", href: tabHref("supplier"),
      sub: `${openSupplier.length} open advance${openSupplier.length === 1 ? "" : "s"} · ledger 1150`,
    },
    {
      label: "Can be adjusted now", value: fmtMoney(adjustableNow), tone: "text-emerald-700", href: "#party-summary",
      sub: "against open invoices / bills of the same party",
    },
    {
      label: `Unadjusted over ${AGED_DAYS} days`, value: String(aged.length), tone: aged.length ? "text-rose-700" : "text-slate-700", href: tabHref("all"),
      sub: aged.length ? `${fmtMoney(total(aged, "balance"))} — adjust or refund` : "nothing ageing",
    },
  ];

  const data = shown.map((r) => ({
    id: r.id,
    number: r.number,
    date: r.date,
    side: r.direction === "RECEIVED" ? "Customer" : "Supplier",
    party: r.party,
    partyCode: r.partyCode,
    against: r.against || "-",
    mode: r.mode,
    modeLabel: modeLabel(r.mode),
    reference: r.reference || "-",
    amount: r.amount,
    adjusted: r.adjustedAmount,
    refunded: r.refundedAmount,
    balance: r.balance,
    status: r.status,
    search: [r.number, r.party, r.partyCode, r.reference, r.against, r.paymentNumber].filter(Boolean).join(" "),
  }));
  const partyOptions = [...new Map(shown.map((r) => [r.partyCode, r.party])).entries()]
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([value, label]) => ({ value, label: `${label} (${value})` }));
  const shownLive = shown.filter((r) => r.status !== "CANCELLED");

  return (
    <div>
      <PageHeader
        title="Party Advances"
        subtitle="Money received from customers or paid to suppliers before the invoice or bill — adjust it against invoices and bills, or refund it"
        actions={canWrite ? (
          <>
            <LinkButton href={`/advances/new?direction=PAID${party ? `&partyId=${party.id}` : ""}`} label="Pay supplier advance" variant="secondary" />
            <LinkButton href={`/advances/new?direction=RECEIVED${party ? `&partyId=${party.id}` : ""}`} label="Receive customer advance" />
          </>
        ) : undefined}
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((k) => (
          <Link key={k.label} href={k.href} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 transition hover:ring-indigo-300">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
            <div className={`mt-1 text-xl font-bold tabular-nums ${k.tone}`}>{k.value}</div>
            <div className="mt-0.5 text-xs text-slate-500">{k.sub}</div>
          </Link>
        ))}
      </div>

      {party && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="rounded-full bg-indigo-50 px-3 py-1 text-indigo-800 ring-1 ring-inset ring-indigo-200">
            Showing {party.name} ({party.code})
          </span>
          <Link href={`/advances?tab=${tab}`} className="text-xs text-slate-500 underline hover:text-slate-700">Show all parties</Link>
        </div>
      )}

      <nav className="mb-3 flex flex-wrap gap-1 border-b border-slate-200" aria-label="Advance views">
        {TABS.map((t) => (
          <Link key={t.key} href={tabHref(t.key)} aria-current={tab === t.key ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {t.label} <span className="ml-1 rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{counts[t.key]}</span>
          </Link>
        ))}
      </nav>

      {rows.length === 0 && !party ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">No party advances yet</p>
          <p className="mt-1 text-sm text-slate-500">
            Record an advance when a customer pays before the invoice, or when you pay a supplier before the bill. It is adjusted against the invoice or bill later.
          </p>
          {canWrite && (
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <LinkButton href="/advances/new?direction=RECEIVED" label="Receive customer advance" />
              <LinkButton href="/advances/new?direction=PAID" label="Pay supplier advance" variant="secondary" />
            </div>
          )}
        </div>
      ) : (
        <>
          <DataTable
            rows={data}
            rowHrefPattern="/advances/"
            searchKeys={["search"]}
            searchPlaceholder="Search number, party, reference or order"
            dateRangeKey="date"
            exportName={`party-advances-${tab}`}
            pageSize={15}
            emptyText={tab === "customer" ? "No customer advances in this view." : tab === "supplier" ? "No supplier advances in this view." : "No advances in this view."}
            emptyAction={canWrite ? { href: `/advances/new?direction=${tab === "supplier" ? "PAID" : "RECEIVED"}`, label: tab === "supplier" ? "Pay supplier advance" : "Receive customer advance" } : undefined}
            filters={[
              { key: "status", label: "Status", options: ADVANCE_STATUS_OPTIONS },
              { key: "partyCode", label: "Party", options: partyOptions },
              { key: "mode", label: "Mode", options: ADVANCE_MODES.map((m) => ({ value: m.value, label: m.label })) },
            ]}
            columns={[
              { key: "number", label: "Advance", type: "docnum" },
              { key: "date", label: "Date", type: "date" },
              ...(tab === "all" ? [{ key: "side", label: "Side", type: "badge" as const }] : []),
              { key: "party", label: tab === "supplier" ? "Supplier" : tab === "customer" ? "Customer" : "Party", type: "strong" },
              { key: "against", label: "Against" },
              { key: "modeLabel", label: "Mode", exportKey: "mode" },
              { key: "reference", label: "Reference" },
              { key: "amount", label: "Amount", type: "money" },
              { key: "adjusted", label: "Adjusted", type: "money" },
              { key: "refunded", label: "Refunded", type: "money" },
              { key: "balance", label: "Balance", type: "money" },
              { key: "status", label: "Status", type: "status" },
            ]}
          />
          <p className="mt-2 text-right text-xs text-slate-500">
            {shownLive.length} live advance{shownLive.length === 1 ? "" : "s"} in this tab · amount {fmtMoney(total(shownLive, "amount"))} · unadjusted balance{" "}
            <span className="font-semibold text-slate-700">{fmtMoney(total(shownLive, "balance"))}</span>
          </p>
        </>
      )}

      <section id="party-summary" className="mt-6 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-800">Party-wise unadjusted balance</h2>
          <span className="text-xs text-slate-500">Open advances against what the same party owes or is owed on open documents</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={th}>Party</th>
                {tab === "all" && <th className={th}>Side</th>}
                <th className={`${th} text-right`}>Open advances</th>
                <th className={`${th} text-right`}>Unadjusted</th>
                <th className={`${th} text-right`}>Open invoices / bills</th>
                <th className={`${th} text-right`}>Adjustable now</th>
                <th className={`${th} relative`}><span className="sr-only">Links</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {partySummary.length === 0 && (
                <tr><td colSpan={tab === "all" ? 7 : 6} className="px-3 py-6 text-center text-sm text-slate-400">No open advances.</td></tr>
              )}
              {partySummary.map((s) => {
                const side = s.direction === "RECEIVED" ? "customer" : "supplier";
                return (
                  <tr key={`${s.direction}-${s.partyId}`} className="hover:bg-slate-50/60">
                    <td className={td}>
                      <Link href={`/advances?tab=${side}&partyId=${s.partyId}`} className="font-medium text-slate-800 hover:text-indigo-700">{s.party}</Link>
                      <span className="ml-1 text-xs text-slate-400">{s.partyCode}</span>
                    </td>
                    {tab === "all" && <td className={td}>{s.direction === "RECEIVED" ? "Customer" : "Supplier"}</td>}
                    <td className={`${td} text-right tabular-nums`}>{s.openCount}</td>
                    <td className={`${td} text-right font-semibold tabular-nums`}>{fmtMoney(s.balance)}</td>
                    <td className={`${td} text-right tabular-nums`}>
                      {fmtMoney(s.openDocsOutstanding)} <span className="text-xs text-slate-400">({s.openDocuments})</span>
                    </td>
                    <td className={`${td} text-right tabular-nums ${s.adjustableNow > 0 ? "font-semibold text-emerald-700" : "text-slate-400"}`}>{fmtMoney(s.adjustableNow)}</td>
                    <td className={`${td} whitespace-nowrap text-right text-xs`}>
                      {canParties && <Link href={`/parties/${s.partyId}`} className="text-indigo-700 hover:underline">Party 360</Link>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {partySummary.length > 0 && (
              <tfoot>
                <tr className="bg-slate-50 font-semibold">
                  <td className={td} colSpan={tab === "all" ? 3 : 2}>Total</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(money2(partySummary.reduce((s, r) => s + r.balance, 0)))}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(money2(partySummary.reduce((s, r) => s + r.openDocsOutstanding, 0)))}</td>
                  <td className={`${td} text-right tabular-nums text-emerald-700`}>{fmtMoney(money2(partySummary.reduce((s, r) => s + r.adjustableNow, 0)))}</td>
                  <td className={td} />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </section>

      <div className="mt-4 grid gap-2 md:grid-cols-2">
        <Note>
          No GST is charged on advances received for goods (Notification 66/2017-Central Tax), so an advance posts only cash and the advance ledger. For services, GST falls due when the advance is received.
        </Note>
        <Note>
          TDS deducted on a supplier advance is recorded in the TDS module; the advance then shows the TDS and its gross value. Each advance also creates an on-account receipt or payment (PAY-) so party statements show it.
        </Note>
      </div>
    </div>
  );
}
