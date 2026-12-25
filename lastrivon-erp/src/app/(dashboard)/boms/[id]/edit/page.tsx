import Link from "next/link";
import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { bomFormOptions, bomPermissions } from "@/server/api/boms";
import { BomForm } from "@/components/bom/BomForm";
import { PageHeader } from "@/components/ui";
import { bomStatusLabel } from "@/components/bom/lifecycle";

export const dynamic = "force-dynamic";

export default async function EditBomPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("boms", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const bom = await prisma.bom.findUnique({
    where: { id: recordId },
    include: {
      items: { orderBy: [{ sequence: "asc" }, { id: "asc" }] },
      supersedes: { select: { code: true } },
      supersededBy: { select: { id: true, code: true, status: true } },
    },
  });
  if (!bom) notFound();
  const perms = await bomPermissions({ status: bom.status, isActive: bom.isActive, submittedById: bom.submittedById, hasOpenRevision: !!bom.supersededBy }, user);
  if (!perms.canEdit) {
    // Under review, or approved while Company.requireBomApproval is on: the server refuses the save too.
    return (
      <div className="space-y-4">
        <PageHeader title={`Edit BOM ${bom.code}`} subtitle={`${bomStatusLabel(bom.status)} · revision r${bom.revision}`} />
        <div className="rounded-xl bg-amber-50 p-5 text-sm text-amber-900 ring-1 ring-amber-200">
          <p className="font-medium">This BOM can&apos;t be edited right now.</p>
          <p className="mt-1">{perms.readOnlyReason ?? "You can't change this BOM."}</p>
          <div className="mt-3 flex flex-wrap gap-3">
            <Link href={`/boms/${bom.id}`} className="font-medium text-indigo-700 hover:underline">Back to {bom.code}</Link>
            {bom.supersededBy && (
              <Link href={`/boms/${bom.supersededBy.id}`} className="font-medium text-indigo-700 hover:underline">
                Open revision {bom.supersededBy.code} ({bomStatusLabel(bom.supersededBy.status).toLowerCase()})
              </Link>
            )}
          </div>
        </div>
      </div>
    );
  }
  const options = await bomFormOptions(user, {
    itemIds: [bom.finishedItemId, ...bom.items.map((l) => l.itemId)],
    vendorIds: bom.items.map((l) => l.vendorId).filter((v): v is number => v !== null),
    projectId: bom.projectId,
  });
  return (
    <BomForm
      mode="edit"
      bomId={bom.id}
      options={options}
      backHref={`/boms/${bom.id}`}
      initial={{
        code: bom.code,
        name: bom.name,
        finishedItemId: bom.finishedItemId,
        bomType: bom.bomType,
        isActive: bom.isActive,
        notes: bom.notes ?? "",
        revision: bom.revision,
        projectId: bom.projectId,
        status: bom.status,
        supersedesCode: bom.supersedes?.code ?? null,
        lines: bom.items.map((l) => ({
          id: l.id,
          itemId: l.itemId,
          size: l.size ?? "",
          uomId: l.uomId,
          qty: Number(l.qty),
          scrapPct: Number(l.scrapPct),
          make: l.make ?? "",
          vendorId: l.vendorId,
          rate: l.rate === null ? null : Number(l.rate),
          remarks: l.remarks ?? "",
        })),
      }}
    />
  );
}
