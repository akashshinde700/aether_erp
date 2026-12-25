import { notFound, redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { fmtDateInput } from "@/lib/format";
import { RequisitionForm, type ReqFormValues } from "@/components/requisition/RequisitionForm";
import { REQ_EDITABLE_STATUSES } from "@/components/requisition/meta";
import { canManageRequisition, requisitionScope } from "@/server/api/requisitions";
import { loadRequisitionFormData } from "../../_data";

export const dynamic = "force-dynamic";

const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export default async function EditRequisitionPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("requisitions", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const req = await prisma.purchaseRequisition.findFirst({
    where: { AND: [{ id: recordId }, requisitionScope(user)] },
    include: { lines: { orderBy: { id: "asc" } } },
  });
  if (!req) notFound();
  if (!REQ_EDITABLE_STATUSES.includes(req.status) || !canManageRequisition(user, req)) redirect(`/requisitions/${req.id}`);

  const data = await loadRequisitionFormData({
    itemIds: req.lines.map((l) => l.itemId),
    vendorIds: req.lines.map((l) => l.vendorId).filter((x): x is number => Boolean(x)),
    departmentId: req.departmentId,
  });
  const values: ReqFormValues = {
    date: fmtDateInput(req.date),
    requiredBy: fmtDateInput(req.requiredBy),
    departmentId: s(req.departmentId),
    priority: req.priority,
    purpose: s(req.purpose),
    lines: req.lines.map((l) => ({
      itemId: String(l.itemId),
      qty: String(Number(l.qty)),
      estRate: l.estRate !== null ? String(Number(l.estRate)) : "",
      vendorId: s(l.vendorId),
      remarks: s(l.remarks),
    })),
  };

  return (
    <RequisitionForm
      mode="edit"
      requisitionId={req.id}
      requisitionNumber={req.number}
      initial={values}
      items={data.items}
      vendors={data.vendors}
      departments={data.departments}
      rejectNote={req.status === "REJECTED" ? req.rejectReason : null}
    />
  );
}
