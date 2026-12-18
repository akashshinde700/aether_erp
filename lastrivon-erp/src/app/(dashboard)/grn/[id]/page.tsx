import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtQty, fmtDate, fmtMoney } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { DocLink } from "@/components/DocLink";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export default async function GrnDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("grn");
  const canWrite = can(user.role, "grn", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const g = await prisma.gRN.findUnique({ where: { id: recordId }, include: { party: true, po: true, lines: { include: { item: true } } } });
  if (!g) notFound();
  return (
    <div>
      <PageHeader title={`Goods Receipt ${g.number}`} subtitle={`Supplier: ${g.party.name}`}
        actions={<DocActions backHref="/grn" actions={[
          { label: "Accept (stock IN + journal)", endpoint: `/api/grn/${g.id}/accept`, variant: "success", hidden: !canWrite || g.status !== "PENDING", confirm: `Accept ${g.number}? Stock comes IN, a GRN accrual journal posts.` },
          { label: "Reject", endpoint: `/api/grn/${g.id}/reject`, variant: "danger", hidden: !canWrite || g.status !== "PENDING", confirm: `Reject ${g.number}?` },
        ]} />} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={g.status} /> },
          { label: "Date", value: fmtDate(g.date) },
          { label: "Against PO", value: <DocLink base="/purchase-orders" doc={g.po} /> },
          { label: "Vehicle", value: g.vehicleNo ?? "-" },
          { label: "GSTIN", value: g.party.gstin ?? "-" },
          { label: "Notes", value: g.notes ?? "-" },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Item" }, { label: "Code" }, { label: "Qty" }, { label: "Accepted" }, { label: "Rejected" }, { label: "Rate" }]}
            rows={g.lines.map((l) => ({ key: l.id, cells: [l.item.name, l.item.code, fmtQty(Number(l.qty)), fmtQty(Number(l.qtyAccepted)), fmtQty(Number(l.qtyRejected)), l.rate ? fmtMoney(Number(l.rate)) : "-"] }))} />
        </div>
      </div>
    </div>
  );
}
