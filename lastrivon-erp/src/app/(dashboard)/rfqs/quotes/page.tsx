import Link from "next/link";
import { ArrowLeft, CalendarClock, Inbox, Trophy } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";
import { PageHeader } from "@/components/ui";
import { QUOTE_STATUS_LABELS, addDays, dayKey, isManuallyRejected, r2 } from "@/lib/rfq";
import { listSupplierQuotes } from "@/server/api/rfqs";

export const dynamic = "force-dynamic";

/** Every supplier quote across RFQs: validity, landed value and award status. */
export default async function SupplierQuotesPage() {
  await requirePageAccess("rfqs");
  const quotes = await listSupplierQuotes(new URLSearchParams());
  const today = todayISO();
  const week = addDays(today, 7);
  const isOpen = (s: string) => s === "SENT" || s === "QUOTED";

  const rows = quotes.map((q) => {
    const valid = dayKey(q.validUntil);
    const open = isOpen(q.rfq.status);
    const expired = Boolean(valid && valid < today);
    return {
      id: q.id,
      href: `/rfqs/${q.rfq.id}/quotes/${q.id}`,
      number: q.number,
      date: dayKey(q.quoteDate),
      rfq: q.rfq.number,
      supplier: q.party.name,
      ref: q.quoteRef ?? "-",
      validUntil: valid,
      validity: !valid ? "" : expired
        ? <span className="text-xs font-semibold text-rose-700">{open ? "expired" : "lapsed"}</span>
        : open && valid <= week ? <span className="text-xs font-semibold text-amber-700">expires soon</span> : "",
      delivery: q.deliveryDays !== null ? `${q.deliveryDays} d` : "-",
      landed: Number(q.landedTotal),
      gst: Number(q.taxAmount),
      total: r2(Number(q.landedTotal) + Number(q.taxAmount)),
      status: q.status,
      note: q.status === "REJECTED" ? (isManuallyRejected(q) ? q.rejectionReason ?? "" : "not selected") : "",
      search: [q.number, q.rfq.number, q.party.name, q.party.code, q.quoteRef].filter(Boolean).join(" "),
      expired,
      open,
    };
  });
  const live = rows.filter((r) => r.open && r.status === "RECEIVED");
  const expiring = live.filter((r) => r.validUntil && r.validUntil >= today && r.validUntil <= week);
  const won = rows.filter((r) => r.status === "AWARDED" || r.status === "PARTIALLY_AWARDED");

  return (
    <div>
      <Link href="/rfqs" className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-700"><ArrowLeft className="h-3.5 w-3.5" />RFQs</Link>
      <PageHeader title="Supplier quotes" subtitle="Quotes recorded against RFQs — validity, landed value (excl. GST) and award status" />

      <KpiGrid cols={3} className="mb-4">
        <KpiCard label="Awaiting decision" value={live.length} sub={`${live.filter((r) => r.expired).length} expired`} icon={<Inbox className="h-4 w-4" />} tone="blue" />
        <KpiCard label="Expiring within 7 days" value={expiring.length} sub="ask for revalidation in time" icon={<CalendarClock className="h-4 w-4" />} tone="amber" />
        <KpiCard label="Awarded" value={won.length} sub={`of ${rows.length} quotes`} icon={<Trophy className="h-4 w-4" />} tone="green" />
      </KpiGrid>

      <DataTable
        rows={rows}
        rowHrefKey="href"
        searchKeys={["search"]}
        searchPlaceholder="Search quote, RFQ, supplier, reference…"
        dateRangeKey="date"
        exportName="supplier-quotes"
        pageSize={20}
        emptyText="No supplier quotes recorded yet — open an RFQ that was sent and record the quotes as they arrive."
        emptyAction={{ href: "/rfqs", label: "Go to RFQs" }}
        filters={[{ key: "status", label: "Status", options: Object.entries(QUOTE_STATUS_LABELS).map(([value, label]) => ({ value, label })) }]}
        columns={[
          { key: "number", label: "Quote", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "rfq", label: "RFQ" },
          { key: "supplier", label: "Supplier", type: "strong" },
          { key: "ref", label: "Supplier ref" },
          { key: "validUntil", label: "Valid until", type: "date" },
          { key: "validity", label: "" },
          { key: "delivery", label: "Delivery" },
          { key: "landed", label: "Landed (excl. GST)", type: "money" },
          { key: "gst", label: "GST", type: "money" },
          { key: "total", label: "Total incl. GST", type: "money" },
          { key: "status", label: "Status", type: "status" },
          { key: "note", label: "Note" },
        ]}
      />
    </div>
  );
}
