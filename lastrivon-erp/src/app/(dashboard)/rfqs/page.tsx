import Link from "next/link";
import { FilePlus2, Hourglass, Inbox, MessagesSquare, Scale, Tags, Trophy } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { fmtMoney, todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";
import { PageHeader } from "@/components/ui";
import { RFQ_STATUS_LABELS, addDays } from "@/lib/rfq";
import { listRfqs } from "@/server/api/rfqs";
import { SupplierFilter } from "@/components/rfq/SupplierFilter";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function RfqsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("rfqs");
  const sp = await searchParams;
  const supplierId = posInt(first(sp.supplierId));
  const canWrite = can(user.role, "rfqs", "write");
  const today = todayISO();
  const soon = addDays(today, 3);

  const params = new URLSearchParams();
  if (supplierId) params.set("supplierId", String(supplierId));
  const [list, suppliers] = await Promise.all([
    listRfqs(params),
    prisma.party.findMany({
      where: { type: { in: ["SUPPLIER", "BOTH"] }, rfqInvitations: { some: {} } },
      orderBy: { name: "asc" },
      select: { id: true, code: true, name: true },
    }),
  ]);
  const supplierName = supplierId ? suppliers.find((s) => s.id === supplierId)?.name : null;

  const open = list.filter((r) => r.status === "SENT" || r.status === "QUOTED");
  const dueSoon = list.filter((r) => r.status === "SENT" && r.dueDate && r.dueDate <= soon);
  const toCompare = list.filter((r) => r.status === "QUOTED");
  const awarded = list.filter((r) => r.status === "AWARDED");
  const drafts = list.filter((r) => r.status === "DRAFT");

  const rows = list.map((r) => {
    const overdue = (r.status === "SENT" || r.status === "QUOTED") && r.dueDate !== null && r.dueDate < today;
    return {
      id: r.id,
      number: r.number,
      date: r.date,
      dueDate: r.dueDate,
      due: overdue
        ? <span className="text-xs font-semibold text-rose-700">due date passed</span>
        : r.status === "SENT" && r.dueDate && r.dueDate <= soon ? <span className="text-xs font-semibold text-amber-700">due soon</span> : "",
      requisition: r.requisition ?? "-",
      items: r.firstLine,
      responses: r.suppliers ? `${r.quoted} of ${r.suppliers} quoted${r.declined ? ` · ${r.declined} declined` : ""}` : "no suppliers",
      lowest: r.lowestLanded,
      lowestSupplier: r.lowestSupplier ?? "-",
      status: r.status,
      pos: r.purchaseOrders.length ? r.purchaseOrders.join(", ") : "-",
      search: [r.number, r.requisition, r.firstLine, ...r.supplierNames, ...r.purchaseOrders].filter(Boolean).join(" "),
    };
  });

  return (
    <div>
      <PageHeader
        title="RFQs & supplier quotes"
        subtitle="Request quotations from several suppliers, compare landed costs line by line, award and raise the purchase orders"
        actions={(
          <div className="flex flex-wrap gap-2">
            <Link href="/rfqs/quotes" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"><Inbox className="h-4 w-4" />Supplier quotes</Link>
            <Link href="/vendor-prices" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"><Tags className="h-4 w-4" />Vendor price list</Link>
            {canWrite && <Link href="/rfqs/new" className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700"><FilePlus2 className="h-4 w-4" />New RFQ</Link>}
          </div>
        )}
      />

      <KpiGrid cols={4} className="mb-4">
        <KpiCard label="Awaiting quotes" value={list.filter((r) => r.status === "SENT").length} sub={dueSoon.length ? `${dueSoon.length} due within 3 days` : `${open.length} open in total`} icon={<Hourglass className="h-4 w-4" />} tone="amber" href="/rfqs?status=SENT" />
        <KpiCard label="Ready to compare" value={toCompare.length} sub={toCompare.length ? `lowest offers ${fmtMoney(toCompare.reduce((s, r) => s + (r.lowestLanded ?? 0), 0))}` : "quotes received"} icon={<Scale className="h-4 w-4" />} tone="blue" href="/rfqs?status=QUOTED" />
        <KpiCard label="Awarded, not closed" value={awarded.length} sub="purchase orders raised" icon={<Trophy className="h-4 w-4" />} tone="green" href="/rfqs?status=AWARDED" />
        <KpiCard label="Drafts" value={drafts.length} sub="not sent yet" icon={<MessagesSquare className="h-4 w-4" />} tone="slate" href="/rfqs?status=DRAFT" />
      </KpiGrid>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SupplierFilter options={suppliers} value={supplierId} />
        {supplierName && <span className="text-xs text-slate-500">RFQs that invited <b>{supplierName}</b></span>}
      </div>

      {list.length === 0 && !supplierId ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <MessagesSquare className="mx-auto h-8 w-8 text-slate-300" />
          <p className="mt-2 text-sm font-medium text-slate-700">No RFQs yet</p>
          <p className="mt-1 text-sm text-slate-500">Raise an RFQ from an approved requisition or from scratch, invite suppliers and compare their quotes side by side.</p>
          {canWrite && <div className="mt-4 flex justify-center"><Link href="/rfqs/new" className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700"><FilePlus2 className="h-4 w-4" />New RFQ</Link></div>}
        </div>
      ) : (
        <DataTable
          rows={rows}
          rowHrefPattern="/rfqs/"
          searchKeys={["search"]}
          searchPlaceholder="Search RFQ, item, supplier, PO…"
          dateRangeKey="date"
          exportName="rfqs"
          pageSize={15}
          emptyText={supplierId ? "No RFQs invited this supplier." : "No RFQs in this view."}
          emptyAction={canWrite ? { href: "/rfqs/new", label: "New RFQ" } : undefined}
          filters={[{ key: "status", label: "Status", options: Object.entries(RFQ_STATUS_LABELS).map(([value, label]) => ({ value, label })) }]}
          columns={[
            { key: "number", label: "RFQ", type: "docnum" },
            { key: "date", label: "Date", type: "date" },
            { key: "dueDate", label: "Quotes due", type: "date" },
            { key: "due", label: "" },
            { key: "items", label: "Items" },
            { key: "requisition", label: "Requisition" },
            { key: "responses", label: "Responses" },
            { key: "lowest", label: "Lowest landed (all lines)", type: "money" },
            { key: "lowestSupplier", label: "Lowest by" },
            { key: "status", label: "Status", type: "status" },
            { key: "pos", label: "Purchase orders" },
          ]}
        />
      )}
    </div>
  );
}
