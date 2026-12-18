import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader } from "@/components/ui";
import { BackOrderActions } from "./BackOrderActions";
import { isManager } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import type { ReactNode } from "react";

export const dynamic = "force-dynamic";

type BackOrderRow = {
  id: number;
  so: string;
  party: string;
  item: string;
  qtyOrdered: number;
  qtyShipped: number;
  qtyShort: number;
  status: string;
  createdAt: Date;
  actions: ReactNode;
};

export default async function BackOrdersPage() {
  const user = await requirePageAccess("back-orders");
  const rows = await prisma.backOrder.findMany({ orderBy: { id: "desc" }, include: { salesOrder: { include: { party: true } }, item: true } });
  const canEdit = isManager(user);
  const canWrite = can(user.role, "back-orders", "write");
  const data: BackOrderRow[] = rows.map((b) => ({
    id: b.id, so: b.salesOrder.number, party: b.salesOrder.party.name,
    item: b.item?.name ?? b.description, qtyOrdered: Number(b.qtyOrdered),
    qtyShipped: Number(b.qtyShipped), qtyShort: Number(b.qtyShort),
    status: b.status, createdAt: b.createdAt,
    actions: <BackOrderActions id={b.id} status={b.status} canEdit={canEdit} canWrite={canWrite}
      qtyOrdered={Number(b.qtyOrdered)} qtyShipped={Number(b.qtyShipped)} />,
  }));
  return (
    <div>
      <PageHeader title="Back Orders"
        subtitle="Shortfalls from under-shipped sales orders — created automatically on dispatch, fulfilled when you deliver the rest; admins can edit the figures for partial receipts" />
      <BackOrderActionsMap rows={data} />
    </div>
  );
}

function BackOrderActionsMap({ rows }: { rows: BackOrderRow[] }) {
  const view = rows.map((r) => ({
    ...r,
    createdAt: new Date(r.createdAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }),
    actions: r.actions,
  }));
  return (
    <>
      <DataTable rows={view} searchKeys={["so", "party", "item"]} exportName="back-orders"
        columns={[
          { key: "so", label: "Sales Order", type: "docnum" },
          { key: "party", label: "Customer", type: "strong" },
          { key: "item", label: "Item" },
          { key: "qtyOrdered", label: "Ordered", type: "qty" },
          { key: "qtyShipped", label: "Shipped", type: "qty" },
          { key: "qtyShort", label: "Short", type: "qty" },
          { key: "status", label: "Status", type: "status" },
          { key: "createdAt", label: "Created" },
          { key: "actions", label: "" },
        ]} />
      {rows.length === 0 && (
        <div className="mt-4 rounded-lg bg-white p-8 text-center text-sm text-slate-400 ring-1 ring-slate-200">
          No back orders — every sales order line has shipped complete.
        </div>
      )}
    </>
  );
}
