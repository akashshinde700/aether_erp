import { notFound, redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { transferView, type TransferView } from "@/server/api/stockTransfers";
import { TransferForm } from "../../_components/TransferForm";
import { loadTransferFormData } from "../../_components/loadFormData";

export const dynamic = "force-dynamic";

/** Edit a draft transfer (PUT /api/stock-transfers/:id). Posted / cancelled transfers open read-only. */
export default async function EditStockTransferPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("stock-transfers", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  let st: TransferView | null = null;
  try {
    st = await transferView(recordId, user);
  } catch (e) {
    if (e instanceof Response) notFound();
    throw e;
  }
  if (!st) notFound();
  if (st.status !== "DRAFT") {
    redirect(`/stock-transfers/${st.id}?notice=${encodeURIComponent(`${st.number} is ${st.status === "POSTED" ? "posted" : "cancelled"} — only a draft can be edited`)}`);
  }
  if (!st.flags.canEdit) {
    redirect(`/stock-transfers/${st.id}?notice=${encodeURIComponent(`${st.number} moves stock out of the ${st.from.kindLabel.toLowerCase()}: only a QC sign-off holder can edit it`)}`);
  }
  const data = await loadTransferFormData(user, {
    warehouseIds: [st.from.id, st.to.id],
    itemIds: st.lines.map((l) => l.itemId),
    projectId: st.project?.id ?? null,
    jobcardId: st.jobcard?.id ?? null,
  });

  return (
    <TransferForm
      mode="edit"
      transferId={st.id}
      number={st.number}
      initial={{
        fromWarehouseId: String(st.from.id),
        toWarehouseId: String(st.to.id),
        date: todayISO(st.date),
        reason: st.reason ?? "",
        projectId: st.project ? String(st.project.id) : "",
        jobcardId: st.jobcard ? String(st.jobcard.id) : "",
        lines: st.lines.map((l) => ({ itemId: String(l.itemId), qty: String(l.qty), notes: l.notes ?? "" })),
      }}
      {...data}
    />
  );
}
