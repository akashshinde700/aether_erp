import { requirePageAccess } from "@/lib/scoping";
import { openableHrefs } from "@/lib/openableLinks";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { GRN_LINE_QC_LABELS, type GrnLineQcState } from "@/lib/qcGate/meta";
import { pendingQcRows } from "@/server/api/grnFlow";

export const dynamic = "force-dynamic";

const STATE_OPTIONS = (["MISSING", "PENDING", "UNDER_INSPECTION", "PASS", "FAIL"] as GrnLineQcState[]).map((s) => ({ value: GRN_LINE_QC_LABELS[s], label: GRN_LINE_QC_LABELS[s] }));

/** Lines of pending GRNs held by inward QC (qcRequired items), oldest receipt first. */
export default async function PendingQcPage() {
  const user = await requirePageAccess("grn");
  const { gateOn, rows } = await pendingQcRows();
  // A waiting row opens its QC only when the viewer can (quality read and its row scope), else its GRN.
  const openQc = await openableHrefs(user, rows.map((r) => (r.qcId && !r.ready ? `/quality/${r.qcId}` : null)));
  const data = rows.map((r) => ({
    ...r,
    stateLabel: GRN_LINE_QC_LABELS[r.state as GrnLineQcState] ?? r.state,
    qcNo: r.qcNo ?? "Not raised",
    href: r.qcId && !r.ready && openQc.has(`/quality/${r.qcId}`) ? `/quality/${r.qcId}` : `/grn/${r.grnId}`,
    next: r.ready ? "Accept the GRN" : r.qcId ? "Record the QC result" : "Accept once to raise the QC",
  }));
  const waiting = rows.filter((r) => !r.ready).length;
  return (
    <div>
      <PageHeader title="Pending inward QC"
        subtitle={`${waiting} line${waiting === 1 ? "" : "s"} waiting for inspection · ${rows.length - waiting} decided and ready to accept${gateOn ? "" : " · the inward QC gate is off (Settings › Controls), so acceptance does not wait for QC"}`}
        actions={<div className="flex gap-2"><LinkButton href="/grn" label="All GRNs" variant="secondary" /><LinkButton href="/grn/rejections" label="Rejections" variant="secondary" /></div>} />
      <DataTable rows={data} searchKeys={["grnNo", "supplier", "itemCode", "itemName", "qcNo", "po"]} rowHrefKey="href" exportName="pending-inward-qc"
        emptyText="No receipts are waiting for inward QC." emptyAction={{ href: "/grn", label: "Open goods receipts" }}
        dateRangeKey="date"
        filters={[{ key: "stateLabel", label: "QC state", options: STATE_OPTIONS }]}
        columns={[
          { key: "grnNo", label: "GRN", type: "docnum" },
          { key: "date", label: "Received", type: "date" },
          { key: "supplier", label: "Supplier" },
          { key: "po", label: "Against PO" },
          { key: "itemCode", label: "Item", type: "strong" },
          { key: "itemName", label: "Description" },
          { key: "qty", label: "Qty", type: "qty" },
          { key: "stateLabel", label: "QC state", type: "badge" },
          { key: "qcNo", label: "QC" },
          { key: "ageDays", label: "Age (days)", type: "num" },
          { key: "next", label: "Next step" },
        ]} />
    </div>
  );
}
