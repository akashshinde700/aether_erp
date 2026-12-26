import Link from "next/link";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { hasGrant } from "@/lib/grants";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { Card, LinkButton, PageHeader } from "@/components/ui";
import { paramId } from "@/components/party/prefill";
import { pendingReceipts } from "@/server/api/purchaseFlow";
import { PoCloseActions } from "./PoCloseActions";

export const dynamic = "force-dynamic";

/**
 * Pending receipts (round 3 · B1): every approved / partly received PO line with what is ordered,
 * received, waiting on a pending GRN, short-closed and still to arrive; overdue against the PO's
 * expected date. Each PO links to "Receive (GRN)"; buyers can short-close or cancel from here.
 */
export default async function PendingReceiptsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("purchase-orders");
  const sp = await searchParams;
  const partyId = paramId(sp.partyId);
  const overdueOnly = sp.overdue === "1";
  const [data, poApprover] = await Promise.all([
    pendingReceipts(prisma, { partyId, overdueOnly }),
    hasGrant(user, "APPROVE_PO"),
  ]);
  const canWrite = can(user.role, "purchase-orders", "write");
  const canGrn = can(user.role, "grn", "write");
  const t = data.totals;

  const rows = data.rows.map((r) => ({
    id: r.poLineId,
    poNumber: r.poNumber,
    poHref: `/purchase-orders/${r.poId}`,
    partyName: r.partyName,
    item: `${r.itemCode} · ${r.itemName}`,
    expectedDate: r.expectedDate ? r.expectedDate.toISOString() : null,
    ordered: r.ordered,
    received: r.received,
    onPendingGrn: r.onPendingGrn,
    shortClosed: r.shortClosed,
    toArrive: r.toArrive,
    pendingValue: r.pendingValue,
    lateLabel: r.overdue ? "Overdue" : r.toArrive > 0 ? "On time" : "At the gate",
    late: r.overdue
      ? <span className="rounded-full bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700 ring-1 ring-rose-200">{r.daysLate} day{r.daysLate === 1 ? "" : "s"} late</span>
      : r.toArrive > 0
        ? <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-emerald-200">On time</span>
        : <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700 ring-1 ring-amber-200">At the gate</span>,
    project: r.projectCode ?? "",
    receive: canGrn
      ? <Link href={`/grn/new?poId=${r.poId}`} className="text-xs font-medium text-indigo-700 hover:underline">Receive (GRN)</Link>
      : null,
  }));

  // One action row per PO: receive, short-close (APPROVE_PO; something received, nothing pending), cancel (nothing received).
  const pos = new Map<number, { number: string; party: string; status: string; received: number; pending: number; open: number; value: number; overdue: boolean }>();
  for (const r of data.rows) {
    const cur = pos.get(r.poId) ?? { number: r.poNumber, party: r.partyName, status: r.poStatus, received: 0, pending: 0, open: 0, value: 0, overdue: false };
    cur.received += r.received;
    cur.pending += r.onPendingGrn;
    cur.open += r.open;
    cur.value += r.pendingValue;
    cur.overdue = cur.overdue || r.overdue;
    pos.set(r.poId, cur);
  }
  const suppliers = [...new Set(data.rows.map((r) => r.partyName))].sort((a, b) => a.localeCompare(b));

  return (
    <div className="space-y-5">
      <PageHeader title="Pending receipts" subtitle="Approved purchase orders still waiting for goods · a line is due on its own delivery date, else the PO's expected date"
        actions={<>
          {overdueOnly
            ? <LinkButton href="/purchase/pending-receipts" label="Show all" variant="secondary" />
            : <LinkButton href="/purchase/pending-receipts?overdue=1" label="Overdue only" variant="secondary" />}
          {canWrite && <LinkButton href="/purchase-orders/new" label="+ New PO" />}
        </>} />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label="Lines to receive" value={String(t.lines)} sub={`${t.pos} purchase order${t.pos === 1 ? "" : "s"}`} />
        <Kpi label="Value to arrive" value={fmtMoney(t.pendingValue)} sub="Before GST" />
        <Kpi label="Overdue" value={String(t.overdueLines)} sub={`${fmtMoney(t.overdueValue)} past the expected date`} tone={t.overdueLines ? "red" : "normal"} />
        <Kpi label="At the gate" value={fmtQty(t.onPendingGrn)} sub="Quantity on GRNs pending acceptance" />
      </div>

      <DataTable
        rows={rows}
        columns={[
          { key: "poNumber", label: "PO", type: "docnum" },
          { key: "partyName", label: "Supplier", type: "strong" },
          { key: "item", label: "Item" },
          { key: "expectedDate", label: "Due", type: "date" },
          { key: "ordered", label: "Ordered", type: "qty" },
          { key: "received", label: "Received", type: "qty" },
          { key: "onPendingGrn", label: "On pending GRN", type: "qty" },
          { key: "shortClosed", label: "Short-closed", type: "qty" },
          { key: "toArrive", label: "To arrive", type: "qty" },
          { key: "pendingValue", label: "Value", type: "money" },
          { key: "late", label: "Delivery", exportKey: "lateLabel" },
          { key: "project", label: "Project" },
          { key: "receive", label: "" },
        ]}
        searchKeys={["poNumber", "partyName", "item", "project"]}
        rowHrefKey="poHref"
        pageSize={25}
        exportName="pending-receipts"
        filters={[
          { key: "partyName", label: "Supplier", options: suppliers.map((s) => ({ value: s, label: s })) },
          { key: "lateLabel", label: "Delivery", options: ["Overdue", "On time", "At the gate"].map((s) => ({ value: s, label: s })) },
        ]}
        dateRangeKey="expectedDate"
        emptyText={overdueOnly ? "No purchase order is overdue." : "No purchase order lines are waiting for goods."}
        emptyAction={canWrite ? { href: "/purchase-orders/new", label: "New purchase order" } : undefined}
      />

      {pos.size > 0 && (canGrn || canWrite) && (
        <Card title="By purchase order">
          <ul className="divide-y divide-slate-100">
            {[...pos.entries()].map(([id, p]) => (
              <li key={id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                <Link href={`/purchase-orders/${id}`} className="font-medium text-indigo-700 hover:underline">{p.number}</Link>
                <span className="text-slate-600">{p.party}</span>
                <span className="text-xs text-slate-400">
                  open {fmtQty(p.open)} · {fmtMoney(p.value)}{p.pending > 0 ? ` · ${fmtQty(p.pending)} at the gate` : ""}{p.overdue ? " · overdue" : ""}
                </span>
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  {canGrn && <LinkButton href={`/grn/new?poId=${id}`} label="Receive (GRN)" variant="secondary" />}
                  {canWrite && (
                    <PoCloseActions poId={id} number={p.number} openQty={fmtQty(p.open)}
                      canShortClose={poApprover && p.received > 0 && p.pending <= 0}
                      canCancel={p.status === "APPROVED" && p.received <= 0 && p.pending <= 0} />
                  )}
                </div>
              </li>
            ))}
          </ul>
          <p className="pt-2 text-[11px] text-slate-400">
            Short-close needs the PO approval right and no GRN pending; a cancelled or short-closed quantity goes back to its requisition.
          </p>
        </Card>
      )}
      {data.rows.length > 0 && <p className="text-xs text-slate-400">As of {fmtDate(new Date())}</p>}
    </div>
  );
}

function Kpi({ label, value, sub, tone = "normal" }: { label: string; value: string; sub: string; tone?: "normal" | "red" }) {
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`mt-1 text-xl font-semibold tabular-nums ${tone === "red" ? "text-rose-700" : "text-slate-900"}`}>{value}</p>
      <p className="mt-0.5 text-xs text-slate-500">{sub}</p>
    </div>
  );
}
