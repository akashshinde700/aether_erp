import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function StockEntryDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("stock-entries");
  const canWrite = can(user.role, "stock-entries", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const s = await prisma.stockEntry.findUnique({ where: { id: recordId }, include: { warehouse: true, lines: { include: { item: true } } } });
  if (!s) notFound();
  return (
    <div>
      <PageHeader title={`Stock Entry ${s.number}`} subtitle={`${s.type} · ${s.warehouse.name}`}
        actions={<DocActions backHref="/stock-entries" actions={[
          { label: "Post to ledger", endpoint: `/api/stock-entries/${s.id}/post`, variant: "primary", hidden: !canWrite || s.status !== "DRAFT", confirm: `Post ${s.number}? Movements write to the stock ledger.` },
        ]} />} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={s.status} /> },
          { label: "Type", value: <Badge status={s.type} /> },
          { label: "Date", value: fmtDate(s.date) },
          { label: "Warehouse", value: s.warehouse.name },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Item" }, { label: "Qty" }, { label: "Rate" }]}
            rows={s.lines.map((l) => ({ key: l.id, cells: [`${l.item.code} · ${l.item.name}`, fmtQty(Number(l.qty)), l.rate ? String(l.rate) : "-"] }))} />
        </div>
        {s.notes && <p className="mt-3 text-sm text-slate-500">{s.notes}</p>}
      </div>
    </div>
  );
}
