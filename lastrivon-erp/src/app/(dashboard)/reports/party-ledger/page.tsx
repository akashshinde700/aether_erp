import Link from "next/link";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { buildPartyStatement, ledgerSidesOf, type LedgerSide } from "@/lib/partyLedger";
import { partyTypeLabel, stateLabel } from "@/lib/partyMaster";
import { AgingStrip, DrCr, KpiCard, StatementTable } from "@/components/party/party360";
import { LedgerControls } from "./LedgerControls";

export const dynamic = "force-dynamic";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
function dateParam(v: string | undefined, endOfDay = false): Date | null {
  if (!v || !ISO.test(v)) return null;
  const d = new Date(`${v}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Party statement: customer side (receivable: invoices, receipts, returns, notes) or supplier
 * side (payable: vendor bills, payments, returns, notes), opening balance by its Dr/Cr type,
 * running balance, optional period with balance brought forward, and aging of open items.
 */
export default async function PartyLedgerPage({ searchParams }: { searchParams: Promise<{ partyId?: string; side?: string; from?: string; to?: string }> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  const canCustomer = can(user.role, "invoices", "read");
  const canSupplier = can(user.role, "vendor-bills", "read");
  const types = [...(canCustomer ? ["CUSTOMER" as const] : []), ...(canSupplier ? ["SUPPLIER" as const] : []), ...(canCustomer || canSupplier ? ["BOTH" as const] : [])];

  const parties = await prisma.party.findMany({
    where: { type: { in: types } },
    orderBy: { name: "asc" },
    select: {
      id: true, code: true, name: true, nickName: true, type: true, gstin: true, city: true, stateCode: true, addressLine: true, pincode: true,
      creditLimit: true, creditDays: true, openingBalance: true, openingBalanceType: true, isActive: true,
    },
  });
  const requestedId = Number(sp.partyId);
  const party = parties.find((p) => p.id === requestedId) ?? parties.find((p) => p.isActive) ?? parties[0];

  if (!party) {
    return (
      <div className="space-y-5">
        <PageHeader title="Party Ledger" subtitle="Customer and supplier statements with aging" />
        <p className="rounded-xl bg-white p-6 text-sm text-slate-400 shadow-sm ring-1 ring-slate-200">No parties yet.</p>
      </div>
    );
  }

  const allowed = ledgerSidesOf(party.type).filter((s) => (s === "CUSTOMER" ? canCustomer : canSupplier));
  const requested: LedgerSide = sp.side === "supplier" ? "SUPPLIER" : "CUSTOMER";
  const side: LedgerSide = allowed.includes(requested) ? requested : allowed[0] ?? "CUSTOMER";
  const from = dateParam(sp.from);
  const to = dateParam(sp.to, true);
  const st = await buildPartyStatement(prisma, party, side, { from, to });
  const customer = side === "CUSTOMER";
  const limit = Number(party.creditLimit ?? 0);
  const overLimit = customer && limit > 0 && st.closing > limit + 0.005;
  const opening = st.lines[0] && (st.lines[0].kind === "opening" || st.lines[0].kind === "brought_forward") ? st.lines[0] : null;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Party Ledger"
        subtitle={`${party.name} · ${partyTypeLabel(party.type)}${party.gstin ? ` · ${party.gstin}` : ""}`}
      />
      <LedgerControls
        parties={parties.map((p) => ({
          value: p.id, label: p.name, sub: `${p.code}${p.city ? ` · ${p.city}` : ""}`,
          keywords: [p.nickName, p.gstin, partyTypeLabel(p.type)].filter(Boolean).join(" "),
        }))}
        partyId={party.id}
        side={customer ? "customer" : "supplier"}
        showSide={allowed.length > 1}
        from={sp.from && ISO.test(sp.from) ? sp.from : ""}
        to={sp.to && ISO.test(sp.to) ? sp.to : ""}
      />

      {/* print header */}
      <div className="hidden print:block">
        <div className="text-lg font-bold">{party.name}</div>
        <div className="text-xs text-slate-600">
          {[party.addressLine, party.city, stateLabel(party.stateCode), party.pincode].filter(Boolean).join(", ")}{party.gstin ? ` · GSTIN ${party.gstin}` : ""}
        </div>
        <div className="mt-1 text-xs text-slate-600">
          {customer ? "Customer statement (receivable)" : "Supplier statement (payable)"} · {from ? fmtDate(from) : "From the beginning"} to {to ? fmtDate(to) : fmtDate(new Date())}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <KpiCard label={from ? "Brought forward" : "Opening balance"} value={opening ? <DrCr side={side} value={opening.balance} /> : fmtMoney(0)}
          sub={opening?.kind === "opening" ? `as per the party master` : from ? `before ${fmtDate(from)}` : "none recorded"} />
        <KpiCard label="Debit" value={fmtMoney(st.totalDebit - (opening?.debit ?? 0))} sub={customer ? "invoices, debit notes, refunds" : "payments, returns, credit notes"} />
        <KpiCard label="Credit" value={fmtMoney(st.totalCredit - (opening?.credit ?? 0))} sub={customer ? "receipts, returns, credit notes" : "vendor bills, debit notes"} />
        <KpiCard label="Closing balance" value={<DrCr side={side} value={st.closing} />} tone={overLimit ? "rose" : st.closing > 0.5 ? (customer ? "amber" : "violet") : "slate"}
          sub={
            <>
              {st.closing < -0.5 ? (customer ? "credit with us — advance / excess receipt" : "advance paid to supplier") : customer ? "receivable" : "payable"}
              {customer && limit > 0 ? ` · limit ${fmtMoney(limit)}` : ""}
              {overLimit ? <span className="ml-1 rounded bg-rose-100 px-1 font-semibold text-rose-700">over limit</span> : null}
            </>
          } />
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
          <AgingStrip aging={st.aging} label={`${customer ? "Open invoices" : "Open vendor bills"} by days past the due date (${st.openDocs}) — as of today`} />
        </div>
        <div className="rounded-xl bg-white p-4 text-xs text-slate-600 shadow-sm ring-1 ring-slate-200">
          <div className="font-medium text-slate-500">{customer ? "On-account receipts" : "On-account payments"}</div>
          <div className="mt-1 text-lg font-bold tabular-nums text-slate-900">{fmtMoney(st.unapplied)}</div>
          <div className="mt-1 text-[11px] text-slate-400">Not linked to {customer ? "an invoice" : "a bill"} — already reduce the balance.</div>
          {party.creditDays ? <div className="mt-2 text-[11px] text-slate-500">Credit period: {party.creditDays} days</div> : null}
          <Link href={`/parties/${party.id}`} className="mt-2 inline-block text-[11px] font-medium text-indigo-700 hover:underline print:hidden">Open party →</Link>
        </div>
      </div>

      <StatementTable side={side} lines={st.lines} emptyText={from || to ? "No transactions in this period." : "No posted transactions yet."} role={user.role} />
    </div>
  );
}
