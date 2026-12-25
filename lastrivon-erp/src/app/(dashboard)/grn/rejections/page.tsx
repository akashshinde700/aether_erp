import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { fmtMoney, fmtQty } from "@/lib/format";
import { rejectionRows } from "@/server/api/grnFlow";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const dayOf = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00.000Z`) : null);

const DISPOSITION_LABELS: Record<string, string> = {
  RETURN_TO_VENDOR: "Return to vendor", REWORK: "Rework", SCRAP: "Scrap", USE_AS_IS: "Use as is",
};

/** Rejected GRN quantities with reason, inward QC and disposition (supplier quality register). */
export default async function GrnRejectionsPage({ searchParams }: { searchParams: Promise<Search> }) {
  await requirePageAccess("grn");
  const sp = await searchParams;
  const partyId = Number(first(sp.partyId) ?? "");
  const rows = await rejectionRows({
    from: dayOf(first(sp.from)),
    to: dayOf(first(sp.to)),
    partyId: Number.isInteger(partyId) && partyId > 0 ? partyId : null,
  });
  const suppliers = await prisma.party.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.partyId))] } }, select: { name: true }, orderBy: { name: "asc" } });
  const data = rows.map((r) => ({
    ...r,
    href: `/grn/${r.grnId}`,
    dispositionLabel: DISPOSITION_LABELS[r.disposition] ?? (r.disposition === "-" ? "-" : r.disposition.replace(/_/g, " ").toLowerCase()),
    qcNo: r.qcNo ?? "-",
  }));
  const qty = rows.reduce((s, r) => s + r.rejected, 0);
  const value = rows.reduce((s, r) => s + r.value, 0);
  const dispositions = [...new Set(data.map((r) => r.dispositionLabel))].map((d) => ({ value: d, label: d }));
  return (
    <div>
      <PageHeader title="GRN rejections"
        subtitle={`${rows.length} rejected line${rows.length === 1 ? "" : "s"} · ${fmtQty(qty)} rejected · ${fmtMoney(value)} at receipt rate`}
        actions={<div className="flex gap-2"><LinkButton href="/grn/pending-qc" label="Pending QC" variant="secondary" /><LinkButton href="/grn" label="All GRNs" variant="secondary" /></div>} />
      <DataTable rows={data} searchKeys={["grnNo", "supplier", "itemCode", "itemName", "reason", "qcNo", "po"]} rowHrefKey="href" exportName="grn-rejections"
        emptyText="No goods have been rejected at receipt." emptyAction={{ href: "/grn", label: "Open goods receipts" }}
        dateRangeKey="date"
        filters={[
          { key: "supplier", label: "Supplier", options: suppliers.map((s) => ({ value: s.name, label: s.name })) },
          { key: "dispositionLabel", label: "Disposition", options: dispositions },
        ]}
        columns={[
          { key: "grnNo", label: "GRN", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "supplier", label: "Supplier" },
          { key: "itemCode", label: "Item", type: "strong" },
          { key: "received", label: "Received", type: "qty" },
          { key: "accepted", label: "Accepted", type: "qty" },
          { key: "rejected", label: "Rejected", type: "qty" },
          { key: "value", label: "Value", type: "money" },
          { key: "reason", label: "Reason" },
          { key: "qcNo", label: "QC" },
          { key: "dispositionLabel", label: "Disposition", type: "badge" },
          { key: "grnStatus", label: "GRN status", type: "status" },
        ]} />
    </div>
  );
}
