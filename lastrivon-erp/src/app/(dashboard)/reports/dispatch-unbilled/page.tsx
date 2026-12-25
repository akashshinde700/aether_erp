import Link from "next/link";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtMoney } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { LinkButton, PageHeader } from "@/components/ui";
import { paramId } from "@/components/party/prefill";
import { dispatchUnbilledReport } from "@/server/api/dispatchBilling";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const iso = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
const ageBand = (days: number) => (days <= 7 ? "0–7 days" : days <= 30 ? "8–30 days" : days <= 60 ? "31–60 days" : "Over 60 days");

/**
 * Dispatched, not billed (round 3 · B9b): every line of a dispatched / delivered challan that no
 * issued invoice bills yet — shipped, invoiced from the challan, on draft invoices, covered by the
 * sales order's own invoices, and what is left to bill at the order rate (else the item rate).
 * Challans shipped against an invoice are billed there and never listed. Oldest first.
 */
export default async function DispatchUnbilledPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  let from = iso(first(sp.from));
  let to = iso(first(sp.to));
  if (from && to && from > to) [from, to] = [to, from];
  const partyId = paramId(sp.partyId);
  const [data, customers] = await Promise.all([
    dispatchUnbilledReport(prisma, { from, to, partyId }),
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const canBill = can(user.role, "invoices", "write");
  const t = data.totals;

  const rows = data.rows.map((r) => ({
    id: r.dispatchLineId,
    dispatchNumber: r.dispatchNumber,
    dispatchHref: `/dispatch/${r.dispatchId}`,
    date: r.date,
    partyName: r.partyName,
    salesOrder: r.salesOrderNumber ?? "",
    item: `${r.itemCode} · ${r.itemName}`,
    status: r.status,
    shipped: r.shipped,
    invoiced: r.invoiced,
    onDrafts: r.onDrafts,
    billedOnOrder: r.billedOnOrder,
    unbilled: r.unbilled,
    rate: r.rate,
    unbilledValue: r.unbilledValue,
    ageDays: r.ageDays,
    age: ageBand(r.ageDays),
    stage: r.unbilled > 0 ? (r.onDrafts > 0 ? "Partly on a draft" : "Not billed") : "On a draft invoice",
    drafts: r.draftNumbers,
    bill: canBill && r.unbilled > 0
      ? <Link href={`/invoices/new?dispatchId=${r.dispatchId}`} className="text-xs font-medium text-indigo-700 hover:underline">Bill</Link>
      : null,
  }));
  const partyNames = [...new Set(rows.map((r) => r.partyName))].sort((a, b) => a.localeCompare(b));

  return (
    <div className="space-y-5">
      <PageHeader
        title="Dispatched, not billed"
        subtitle={`Goods out on dispatch challans that no issued invoice bills yet · ${from ? from : "all dates"}${to ? ` to ${to}` : ""} · as of ${data.asOf}`}
        actions={canBill ? <LinkButton href="/dispatch" label="Dispatch challans" variant="secondary" /> : undefined}
      />

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        <label className="block text-xs font-medium text-slate-600">
          <span className="mb-1 block">Dispatched from</span>
          <input type="date" name="from" defaultValue={from ?? ""} className="rounded-md border border-slate-300 px-2 py-1.5 text-sm" />
        </label>
        <label className="block text-xs font-medium text-slate-600">
          <span className="mb-1 block">To</span>
          <input type="date" name="to" defaultValue={to ?? ""} className="rounded-md border border-slate-300 px-2 py-1.5 text-sm" />
        </label>
        <label className="block text-xs font-medium text-slate-600">
          <span className="mb-1 block">Customer</span>
          <select name="partyId" defaultValue={partyId ? String(partyId) : ""} className="rounded-md border border-slate-300 px-2 py-1.5 text-sm">
            <option value="">All customers</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <button type="submit" className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">Apply</button>
        {(from || to || partyId) && <Link href="/reports/dispatch-unbilled" className="pb-2 text-xs font-medium text-indigo-700 hover:underline">Clear</Link>}
      </form>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label="Not billed (taxable)" value={fmtMoney(t.unbilledValue)} sub={`${t.unbilledQty} unit${t.unbilledQty === 1 ? "" : "s"} at the order / item rate`} tone={t.unbilledValue > 0 ? "amber" : "normal"} />
        <Kpi label="Challans" value={String(t.challans)} sub={`${t.lines} line${t.lines === 1 ? "" : "s"} still to bill`} />
        <Kpi label="On draft invoices" value={String(t.onDraftQty)} sub="units waiting for the draft to be issued" />
        <Kpi label="Oldest unbilled" value={t.oldestDays ? `${t.oldestDays} day${t.oldestDays === 1 ? "" : "s"}` : "—"} sub="since dispatch" tone={t.oldestDays > 30 ? "red" : "normal"} />
      </div>
      {data.truncated && <p className="text-xs text-amber-700">Showing the oldest 1,000 dispatch challans — narrow the period or pick a customer.</p>}

      <DataTable
        rows={rows}
        columns={[
          { key: "dispatchNumber", label: "Challan", type: "docnum" },
          { key: "date", label: "Dispatched", type: "date" },
          { key: "partyName", label: "Customer", type: "strong" },
          { key: "salesOrder", label: "Sales order" },
          { key: "item", label: "Item" },
          { key: "status", label: "Status", type: "status" },
          { key: "shipped", label: "Shipped", type: "qty" },
          { key: "invoiced", label: "Invoiced", type: "qty" },
          { key: "onDrafts", label: "On drafts", type: "qty" },
          { key: "billedOnOrder", label: "Billed on order", type: "qty" },
          { key: "unbilled", label: "To bill", type: "qty" },
          { key: "rate", label: "Rate", type: "money" },
          { key: "unbilledValue", label: "Value to bill", type: "money" },
          { key: "ageDays", label: "Age (days)", type: "num" },
          { key: "drafts", label: "Draft invoices" },
          { key: "bill", label: "" },
        ]}
        searchKeys={["dispatchNumber", "partyName", "salesOrder", "item", "drafts"]}
        rowHrefKey="dispatchHref"
        pageSize={25}
        exportName="dispatch-unbilled"
        filters={[
          { key: "stage", label: "Billing", options: ["Not billed", "Partly on a draft", "On a draft invoice"].map((s) => ({ value: s, label: s })) },
          { key: "age", label: "Age", options: ["0–7 days", "8–30 days", "31–60 days", "Over 60 days"].map((s) => ({ value: s, label: s })) },
          { key: "partyName", label: "Customer", options: partyNames.map((s) => ({ value: s, label: s })) },
        ]}
        dateRangeKey="date"
        emptyText="Nothing waiting: every dispatched challan is billed."
        emptyAction={canBill ? { href: "/dispatch", label: "Open dispatch challans" } : undefined}
      />
    </div>
  );
}

function Kpi({ label, value, sub, tone = "normal" }: { label: string; value: string; sub: string; tone?: "normal" | "amber" | "red" }) {
  const color = tone === "red" ? "text-rose-700" : tone === "amber" ? "text-amber-700" : "text-slate-900";
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`mt-1 text-xl font-semibold tabular-nums ${color}`}>{value}</p>
      <p className="mt-0.5 text-xs text-slate-500">{sub}</p>
    </div>
  );
}
