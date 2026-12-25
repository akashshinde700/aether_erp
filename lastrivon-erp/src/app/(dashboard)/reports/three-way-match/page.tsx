import Link from "next/link";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtMoney } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { Card, PageHeader } from "@/components/ui";
import { paramId } from "@/components/party/prefill";
import { BILLING_STATE_LABELS } from "@/lib/vendorBill";
import { threeWayMatchReport } from "@/server/api/apMatch";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const iso = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
const signedPct = (v: number | null) => (v === null ? "" : `${v > 0 ? "+" : ""}${v}%`);

/**
 * Three-way match register (round 3 · B3 apMatch): every accepted GRN line with its PO quantity and
 * rate, what was accepted, returned and billed, the bill-rate variance against the PO rate, and what
 * is accepted but not billed yet (GRN Clearing still open); header-only bills with their value
 * variance below. `open=1` keeps only unbilled lines and variances, over every period.
 */
export default async function ThreeWayMatchPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  const open = first(sp.open) === "1";
  let from = iso(first(sp.from));
  let to = iso(first(sp.to));
  if (from && to && from > to) [from, to] = [to, from];
  const partyId = paramId(sp.partyId);
  const [data, suppliers] = await Promise.all([
    threeWayMatchReport(prisma, { from, to, partyId, open }),
    prisma.party.findMany({ where: { type: { in: ["SUPPLIER", "BOTH"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const canBill = can(user.role, "vendor-bills", "write");
  const t = data.totals;

  const rows = data.rows.map((r) => ({
    id: r.grnLineId,
    grnNumber: r.grnNumber,
    grnHref: `/grn/${r.grnId}`,
    grnDate: r.grnDate,
    partyName: r.partyName,
    poNumber: r.poNumber ?? "",
    item: `${r.itemCode} · ${r.itemName}`,
    poQty: r.poQty,
    poRate: r.poRate,
    grnRate: r.grnRate,
    accepted: r.accepted,
    returned: r.returned,
    billed: r.billed,
    onDrafts: r.onDrafts,
    unbilled: r.unbilled,
    unbilledValue: r.unbilledValue,
    billRate: r.billRate,
    rateVariancePct: r.rateVariancePct,
    variance: r.rateOver
      ? <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-rose-700 ring-1 ring-amber-300">{signedPct(r.rateVariancePct)} over</span>
      : r.rateUnder
        ? <span className="text-xs text-emerald-700">{signedPct(r.rateVariancePct)}</span>
        : <span className="text-xs text-slate-500">{signedPct(r.rateVariancePct)}</span>,
    varianceLabel: r.rateOver ? "Over tolerance" : r.rateUnder ? "Below PO" : r.billRate !== null ? "Within tolerance" : "Not billed",
    stateLabel: BILLING_STATE_LABELS[r.state],
    by: r.billedBy === "LINES" ? "Line match" : r.billedBy === "HEADER" ? "Whole GRN" : "",
    bills: r.bills.map((b) => b.number).join(", "),
    bill: canBill && r.unbilled > 0 && r.billedBy !== "HEADER"
      ? <Link href={`/vendor-bills/new?grnId=${r.grnId}`} className="text-xs font-medium text-indigo-700 hover:underline">Bill</Link>
      : null,
  }));
  const headerRows = data.headerBills.map((h) => ({
    id: h.billId,
    billNumber: h.billNumber,
    billHref: `/vendor-bills/${h.billId}`,
    date: h.date,
    partyName: h.partyName,
    grnNumber: h.grnNumber,
    status: h.status,
    billValue: h.billValue,
    base: h.base,
    basis: h.basis === "GROSS" ? "Gross (before returns)" : "Accepted value",
    variance: h.variance,
    variancePct: signedPct(h.variancePct),
    check: h.over ? "Over tolerance" : h.under ? "Below GRN value" : "Matched",
    overrideReason: h.overrideReason ?? "",
  }));
  const partyNames = [...new Set(rows.map((r) => r.partyName))].sort((a, b) => a.localeCompare(b));
  const qs = (extra: Record<string, string | null>) => {
    const p = new URLSearchParams();
    const merged = { from, to, partyId: partyId ? String(partyId) : null, open: open ? "1" : null, ...extra };
    for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
    const s = p.toString();
    return s ? `?${s}` : "";
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Three-way match"
        subtitle={`PO ↔ GRN ↔ vendor bill · ${data.from ? data.from : "all periods"}${data.to ? ` to ${data.to}` : ""} · rate tolerance ${data.tolerancePct}% · ${data.enforced ? "enforced at posting" : "advisory (not enforced)"}`}
      />

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        <label className="block text-xs font-medium text-slate-600">
          <span className="mb-1 block">From</span>
          <input type="date" name="from" defaultValue={from ?? ""} className="rounded-md border border-slate-300 px-2 py-1.5 text-sm" />
        </label>
        <label className="block text-xs font-medium text-slate-600">
          <span className="mb-1 block">To</span>
          <input type="date" name="to" defaultValue={to ?? ""} className="rounded-md border border-slate-300 px-2 py-1.5 text-sm" />
        </label>
        <label className="block text-xs font-medium text-slate-600">
          <span className="mb-1 block">Supplier</span>
          <select name="partyId" defaultValue={partyId ? String(partyId) : ""} className="rounded-md border border-slate-300 px-2 py-1.5 text-sm">
            <option value="">All suppliers</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 pb-2 text-sm text-slate-700">
          <input type="checkbox" name="open" value="1" defaultChecked={open} className="h-4 w-4 rounded border-slate-300" />
          <span>Open items only (unbilled or over tolerance, every period)</span>
        </label>
        <button type="submit" className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">Apply</button>
        <Link href={`/reports/three-way-match${qs({ open: open ? null : "1" })}`} className="pb-2 text-xs font-medium text-indigo-700 hover:underline">
          {open ? "Show everything" : "Open items only"}
        </Link>
      </form>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Kpi label="Accepted value" value={fmtMoney(t.acceptedValue)} sub={`${t.lines} GRN line${t.lines === 1 ? "" : "s"}`} />
        <Kpi label="Billed value" value={fmtMoney(t.billedValue)} sub="Posted bills, before GST" />
        <Kpi label="Accepted, not billed" value={fmtMoney(t.unbilledValue)} sub={`${t.unbilledLines} line${t.unbilledLines === 1 ? "" : "s"} still in GRN Clearing`} tone={t.unbilledLines ? "amber" : "normal"} />
        <Kpi label="Rate variances" value={String(t.varianceLines)} sub={`Lines billed over the PO rate + ${data.tolerancePct}%`} tone={t.varianceLines ? "red" : "normal"} />
        <Kpi label="Whole-GRN variances" value={String(t.headerVariances)} sub={`${t.onDraftLines} line${t.onDraftLines === 1 ? "" : "s"} on draft bills`} tone={t.headerVariances ? "red" : "normal"} />
      </div>
      {data.truncated && <p className="text-xs text-amber-700">Showing the first 2,000 GRN lines — narrow the period or pick a supplier.</p>}

      <DataTable
        rows={rows}
        columns={[
          { key: "grnNumber", label: "GRN", type: "docnum" },
          { key: "grnDate", label: "Date", type: "date" },
          { key: "partyName", label: "Supplier", type: "strong" },
          { key: "poNumber", label: "PO" },
          { key: "item", label: "Item" },
          { key: "poQty", label: "PO qty", type: "qty" },
          { key: "poRate", label: "PO rate", type: "money" },
          { key: "grnRate", label: "GRN rate", type: "money" },
          { key: "accepted", label: "Accepted", type: "qty" },
          { key: "returned", label: "Returned", type: "qty" },
          { key: "billed", label: "Billed", type: "qty" },
          { key: "onDrafts", label: "On drafts", type: "qty" },
          { key: "unbilled", label: "Unbilled", type: "qty" },
          { key: "unbilledValue", label: "Unbilled value", type: "money" },
          { key: "billRate", label: "Bill rate", type: "money" },
          { key: "variance", label: "Rate variance", exportKey: "rateVariancePct" },
          { key: "stateLabel", label: "Billing" },
          { key: "by", label: "Billed as" },
          { key: "bills", label: "Bills" },
          { key: "bill", label: "" },
        ]}
        searchKeys={["grnNumber", "partyName", "poNumber", "item", "bills"]}
        rowHrefKey="grnHref"
        pageSize={25}
        exportName="three-way-match"
        filters={[
          { key: "stateLabel", label: "Billing", options: Object.values(BILLING_STATE_LABELS).map((s) => ({ value: s, label: s })) },
          { key: "varianceLabel", label: "Rate check", options: ["Over tolerance", "Below PO", "Within tolerance", "Not billed"].map((s) => ({ value: s, label: s })) },
          { key: "partyName", label: "Supplier", options: partyNames.map((s) => ({ value: s, label: s })) },
        ]}
        dateRangeKey="grnDate"
        emptyText={open ? "Nothing open: every accepted GRN line is billed within tolerance." : "No accepted GRN lines in this period."}
      />

      <Card title="Bills linked to a whole GRN">
        <p className="mb-3 text-xs text-slate-500">
          A whole-GRN bill is matched on value: the bill subtotal against the GRN accepted value (or the gross value before returns
          when the supplier billed it gross). Above the value by more than {data.tolerancePct}% needs an override{data.enforced ? " to post" : ""}.
        </p>
        <DataTable
          rows={headerRows}
          columns={[
            { key: "billNumber", label: "Bill", type: "docnum" },
            { key: "date", label: "Date", type: "date" },
            { key: "partyName", label: "Supplier", type: "strong" },
            { key: "grnNumber", label: "GRN" },
            { key: "status", label: "Status", type: "status" },
            { key: "billValue", label: "Bill value", type: "money" },
            { key: "base", label: "GRN value", type: "money" },
            { key: "basis", label: "Compared with" },
            { key: "variance", label: "Variance", type: "money" },
            { key: "variancePct", label: "Variance %" },
            { key: "check", label: "Check" },
            { key: "overrideReason", label: "Override reason" },
          ]}
          searchKeys={["billNumber", "partyName", "grnNumber"]}
          rowHrefKey="billHref"
          pageSize={10}
          exportName="three-way-match-whole-grn"
          filters={[{ key: "check", label: "Check", options: ["Over tolerance", "Below GRN value", "Matched"].map((s) => ({ value: s, label: s })) }]}
          emptyText={open ? "No whole-GRN bill is over tolerance." : "No bill is linked to a whole GRN in this period."}
          syncUrl={false}
        />
      </Card>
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
