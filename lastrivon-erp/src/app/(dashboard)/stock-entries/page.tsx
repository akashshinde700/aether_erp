import { ArrowDownRight, ArrowUpRight, ClipboardCheck, FileClock } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { getControls } from "@/lib/controls";
import { hasGrant } from "@/lib/grants";
import { businessDay, fmtMoney } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";
import { PageHeader, LinkButton } from "@/components/ui";
import { ADJUST_REASONS, ADJUST_REASON_LABELS, STOCK_ENTRY_STATUS_LABELS, STOCK_ENTRY_TYPE_LABELS } from "./_meta";

export const dynamic = "force-dynamic";

const r2 = (n: number) => Math.round(n * 100) / 100;

export default async function StockEntriesPage() {
  const user = await requirePageAccess("stock-entries");
  const canWrite = can(user.role, "stock-entries", "write");
  const [rows, controls, approver] = await Promise.all([
    prisma.stockEntry.findMany({
      orderBy: { id: "desc" },
      include: { warehouse: { select: { name: true } }, lines: { select: { qty: true, postedRate: true } } },
    }),
    getControls(),
    hasGrant(user, "APPROVE_STOCK_ENTRY"),
  ]);
  const creatorIds = [...new Set(rows.map((s) => s.createdById).filter((v): v is number => v !== null))];
  const creators = new Map(
    (creatorIds.length ? await prisma.user.findMany({ where: { id: { in: creatorIds } }, select: { id: true, name: true } }) : [])
      .map((u) => [u.id, u.name]),
  );

  const monthStart = businessDay().toISOString().slice(0, 8) + "01";
  // Value at the posted rates (POSTED entries). Unposted entries, and legacy entries posted before
  // postedRate was stored, show no value here (the detail page estimates it) rather than a false ₹0.
  const values = rows.map((s) => {
    const atPostedRates = s.lines.every((l) => Number(l.qty) === 0 || l.postedRate !== null);
    return s.status === "POSTED" && atPostedRates
      ? r2(s.lines.reduce((sum, l) => sum + Number(l.qty) * Number(l.postedRate ?? 0), 0))
      : null;
  });
  // KPI counters in a plain loop: reassigning them inside the row mapper (a closure) breaks the React compiler rules.
  let pending = 0;
  let awaitingMe = 0;
  let drafts = 0;
  let monthLoss = 0;
  let monthGain = 0;
  for (let i = 0; i < rows.length; i++) {
    const s = rows[i];
    const value = values[i];
    if (s.status === "PENDING_APPROVAL") {
      pending += 1;
      if (approver && (s.createdById !== user.id || user.role === "ADMIN")) awaitingMe += 1;
    }
    if (s.status === "DRAFT") drafts += 1;
    if (s.status === "POSTED" && s.type === "ADJUSTMENT" && value !== null && s.date.toISOString().slice(0, 10) >= monthStart) {
      if (value < 0) monthLoss = r2(monthLoss - value);
      else monthGain = r2(monthGain + value);
    }
  }
  const data = rows.map((s, i) => {
    const value = values[i];
    return {
      id: s.id,
      number: s.number,
      date: s.date,
      warehouse: s.warehouse.name,
      type: s.type,
      typeLabel: STOCK_ENTRY_TYPE_LABELS[s.type],
      reasonCode: s.reasonCode ?? "",
      reason: s.reasonCode ? ADJUST_REASON_LABELS[s.reasonCode] : "-",
      lines: s.lines.length,
      value: value ?? "",
      valueText: value === null ? "-" : fmtMoney(value),
      status: s.status,
      createdBy: s.createdById ? creators.get(s.createdById) ?? `User #${s.createdById}` : "-",
    };
  });

  return (
    <div>
      <PageHeader title="Stock Entries"
        subtitle={controls.requireStockEntryApproval
          ? "Opening balances post directly; adjustments need approval before they post (positive qty in, negative out)"
          : "Opening balances and manual adjustments (positive qty in, negative out)"}
        actions={canWrite ? <LinkButton href="/stock-entries/new" label="New Stock Entry" /> : undefined} />
      <KpiGrid cols={4} className="mb-5">
        <KpiCard label="Pending approval" value={pending} tone="amber" icon={<FileClock className="h-4 w-4" />}
          sub={approver ? `${awaitingMe} waiting for you` : controls.requireStockEntryApproval ? "Approval is on for adjustments" : "Approval is off"}
          href="/stock-entries?status=PENDING_APPROVAL" />
        <KpiCard label="Drafts" value={drafts} tone="blue" icon={<ClipboardCheck className="h-4 w-4" />}
          sub="Not posted yet" href="/stock-entries?status=DRAFT" />
        <KpiCard label="Written off this month" value={fmtMoney(monthLoss)} tone="red" icon={<ArrowDownRight className="h-4 w-4" />}
          sub="Posted adjustments that removed stock" />
        <KpiCard label="Gains this month" value={fmtMoney(monthGain)} tone="green" icon={<ArrowUpRight className="h-4 w-4" />}
          sub="Posted adjustments that added stock" />
      </KpiGrid>
      <DataTable rows={data} searchKeys={["number", "warehouse", "reason", "createdBy"]} rowHrefPattern="/stock-entries/"
        exportName="stock-entries" dateRangeKey="date"
        emptyText="No stock entries yet."
        emptyAction={canWrite ? { href: "/stock-entries/new", label: "New stock entry" } : undefined}
        filters={[
          { key: "type", label: "Type", options: (["OPENING", "ADJUSTMENT"] as const).map((t) => ({ value: t, label: STOCK_ENTRY_TYPE_LABELS[t] })) },
          { key: "reasonCode", label: "Reason", options: ADJUST_REASONS.map((r) => ({ value: r, label: ADJUST_REASON_LABELS[r] })) },
          { key: "status", label: "Status", options: (["DRAFT", "PENDING_APPROVAL", "POSTED", "REJECTED", "CANCELLED"] as const).map((s) => ({ value: s, label: STOCK_ENTRY_STATUS_LABELS[s] })) },
        ]}
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "warehouse", label: "Warehouse" },
          { key: "type", label: "Type", type: "status" },
          { key: "reason", label: "Reason" },
          { key: "lines", label: "Lines", type: "num" },
          { key: "valueText", label: "Value", exportKey: "value" },
          { key: "createdBy", label: "Created by" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
