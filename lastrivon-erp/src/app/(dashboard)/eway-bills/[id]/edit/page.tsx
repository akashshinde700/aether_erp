import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { HttpError, posInt } from "@/lib/api";
import { Card, PageHeader } from "@/components/ui";
import { EwbForm } from "@/components/eway/EwbForm";
import { NO_LOCKS, type EwbFormData, type EwbLocks } from "@/lib/ewayBill";
import { applyInput, buildPrefill, loadEwayBill, rowToForm, storedEdits, thresholdsFromEnv } from "@/server/api/ewayBills";

export const dynamic = "force-dynamic";

export default async function EditEwayBillPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("eway-bills", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const row = await loadEwayBill(recordId);
  if (!row) notFound();
  if (row.status !== "DRAFT") redirect(`/eway-bills/${row.id}`);

  let data: EwbFormData = rowToForm(row);
  let locks: EwbLocks = { ...NO_LOCKS };
  let notices: string[] = [];
  let refLabel = "Other movement";
  let refHref: string | null = null;
  if (row.refType !== "OTHER") {
    try {
      // Fresh values from the source document, with the edits saved on the draft laid over them.
      const prefill = await buildPrefill(row.refType, row.refId, user);
      data = applyInput(prefill.data, storedEdits(row), prefill.locks);
      locks = prefill.locks;
      notices = prefill.notices;
      refLabel = prefill.ref.label;
      refHref = prefill.ref.href;
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return (
        <div>
          <PageHeader title={`Edit ${row.number}`} />
          <Card>
            <p role="alert" className="text-sm text-rose-700">{err.message}</p>
            <p className="mt-1 text-sm text-slate-600">The draft cannot be refreshed from its source document. Delete the draft if the movement no longer happens.</p>
            <Link href={`/eway-bills/${row.id}`} className="mt-3 inline-block text-sm font-medium text-indigo-700 hover:underline">Back to {row.number}</Link>
          </Card>
        </div>
      );
    }
  }
  const company = await prisma.company.findFirst({ select: { gstin: true } });
  return (
    <div>
      <PageHeader title={`Edit ${row.number}`} subtitle="Saving refreshes document values from the source and keeps your transport and address edits" />
      <EwbForm
        mode="edit" ewbId={row.id} initial={data} locks={locks} notices={notices} thresholds={thresholdsFromEnv()}
        ownGstin={company?.gstin ?? null} refLabel={refLabel} refHref={refHref} cancelHref={`/eway-bills/${row.id}`} nowIso={new Date().toISOString()}
      />
    </div>
  );
}
