import { ArrowRightLeft, Ban, FileClock, ShieldCheck } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { hasGrant } from "@/lib/grants";
import { WAREHOUSE_KIND_LABELS } from "@/lib/warehouseKind";
import { fmtQty, todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";
import { LinkButton, PageHeader } from "@/components/ui";
import { transferRows } from "@/server/api/stockTransfers";
import { TRANSFER_STATUSES, TRANSFER_STATUS_LABELS } from "./_meta";

export const dynamic = "force-dynamic";

/**
 * Stock transfers register: every inter-warehouse transfer the user may see (project engineers:
 * those without a work order, or of their own work orders), newest first, with search, status /
 * store filters, CSV export and this month's figures.
 */
export default async function StockTransfersPage() {
  const user = await requirePageAccess("stock-transfers");
  const canWrite = can(user.role, "stock-transfers", "write");
  const [{ rows }, signer] = await Promise.all([
    transferRows({ status: "ALL", take: 2000 }, user),
    canWrite ? hasGrant(user, "QC_SIGNOFF") : Promise.resolve(false),
  ]);
  const creatorIds = [...new Set(rows.map((r) => r.createdById).filter((v): v is number => v !== null))];
  const creators = new Map(
    (creatorIds.length ? await prisma.user.findMany({ where: { id: { in: creatorIds } }, select: { id: true, name: true } }) : [])
      .map((u) => [u.id, u.name]),
  );

  const monthStart = `${todayISO().slice(0, 8)}01`;
  const inMonth = (d: Date | null) => !!d && todayISO(d) >= monthStart;
  const drafts = rows.filter((r) => r.status === "DRAFT").length;
  const awaitingSignoff = rows.filter((r) => r.needsSignoff).length;
  const postedThisMonth = rows.filter((r) => r.status === "POSTED" && inMonth(r.postedAt ?? r.date));
  const postedMonth = postedThisMonth.length;
  const postedQtyMonth = postedThisMonth.reduce((s, r) => s + r.totalQty, 0);
  const cancelledMonth = rows.filter((r) => r.status === "CANCELLED" && inMonth(r.cancelledAt)).length;
  const stores = new Map<string, string>(rows.flatMap((r) => [[r.from.code, r.from.name], [r.to.code, r.to.name]] as [string, string][]));
  const data = rows.map((r) => {
    const ref = [r.projectCode, r.jobcardNumber].filter(Boolean).join(" · ");
    return {
      id: r.id,
      number: r.number,
      date: r.date,
      fromCode: r.from.code,
      toCode: r.to.code,
      fromText: `${r.from.code} · ${r.from.name}`,
      toText: `${r.to.code} · ${r.to.name}${r.to.kind === "QC_HOLD" || r.to.kind === "REJECTED" ? ` (${WAREHOUSE_KIND_LABELS[r.to.kind]})` : ""}`,
      items: r.itemsText,
      lines: r.lineCount,
      totalQty: r.totalQty,
      reason: r.reason ?? "",
      ref: ref || "-",
      needs: r.needsSignoff ? "QC sign-off" : "-",
      createdBy: r.createdById ? creators.get(r.createdById) ?? `User #${r.createdById}` : "-",
      status: r.status,
    };
  });
  const storeOptions = [...stores.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([code, name]) => ({ value: code, label: `${code} · ${name}` }));

  return (
    <div>
      <PageHeader title="Stock Transfers"
        subtitle="Move stock between stores: draft, then post (stock out of the source and into the destination on the transfer date). Shop-floor moves use issue slips."
        actions={canWrite ? <LinkButton href="/stock-transfers/new" label="New Transfer" /> : undefined} />
      <KpiGrid cols={4} className="mb-5">
        <KpiCard label="Drafts" value={drafts} tone="blue" icon={<FileClock className="h-4 w-4" />}
          sub="Not posted yet: no stock has moved" href="/stock-transfers?status=DRAFT" />
        <KpiCard label="QC releases to post" value={awaitingSignoff} tone="amber" icon={<ShieldCheck className="h-4 w-4" />}
          sub={signer ? "Drafts out of QC hold / rejection: you can post these" : "Drafts out of QC hold / rejection: a QC sign-off holder posts them"}
          href="/stock-transfers?status=DRAFT" />
        <KpiCard label="Posted this month" value={postedMonth} tone="green" icon={<ArrowRightLeft className="h-4 w-4" />}
          sub={`${fmtQty(Math.round(postedQtyMonth * 1000) / 1000)} units moved`} href="/stock-transfers?status=POSTED" />
        <KpiCard label="Cancelled this month" value={cancelledMonth} tone="red" icon={<Ban className="h-4 w-4" />}
          sub="Reversed by mirror movements" href="/stock-transfers?status=CANCELLED" />
      </KpiGrid>
      <DataTable rows={data} searchKeys={["number", "fromText", "toText", "items", "reason", "ref", "createdBy"]}
        rowHrefPattern="/stock-transfers/" exportName="stock-transfers" dateRangeKey="date"
        searchPlaceholder="Search number, store, item, reason…"
        emptyText="No stock transfers yet."
        emptyAction={canWrite ? { href: "/stock-transfers/new", label: "New stock transfer" } : undefined}
        filters={[
          { key: "status", label: "Status", options: TRANSFER_STATUSES.map((s) => ({ value: s, label: TRANSFER_STATUS_LABELS[s] })) },
          { key: "fromCode", label: "From", options: storeOptions },
          { key: "toCode", label: "To", options: storeOptions },
        ]}
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "fromText", label: "From" },
          { key: "toText", label: "To" },
          { key: "items", label: "Items" },
          { key: "lines", label: "Lines", type: "num" },
          { key: "totalQty", label: "Total qty", type: "qty" },
          { key: "reason", label: "Reason" },
          { key: "ref", label: "Project / WO" },
          { key: "needs", label: "Needs" },
          { key: "createdBy", label: "Created by" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
