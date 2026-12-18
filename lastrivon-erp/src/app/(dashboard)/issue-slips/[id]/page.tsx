import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { can } from "@/lib/permissions";
import { issueSlipWhereForUser, requirePageAccess } from "@/lib/scoping";
import { DocLink } from "@/components/DocLink";
import { fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function IssueSlipDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("issue-slips");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const scope = await issueSlipWhereForUser(user);
  const s = await prisma.issueSlip.findFirst({
    where: { AND: [{ id: recordId }, scope] },
    include: { warehouse: true, jobcard: true, bom: true, lines: { include: { item: true } } },
  });
  if (!s) notFound();
  const canManage = can(user.role, "issue-slips", "write");

  return (
    <div>
      <PageHeader title={`Issue Slip ${s.number}`} subtitle={`Store → ${s.bay}${s.equipment ? ` · ${s.equipment}` : ""}`}
        actions={
          <DocActions backHref="/issue-slips" actions={[
            { label: "Mark consumed at bay", endpoint: `/api/issue-slips/${s.id}/consume`, variant: "success", hidden: !canManage || s.status !== "ISSUED",
              confirm: `Mark ${s.number} consumed at ${s.bay}? The bay stock is written off (BAY_CONSUME ledger entries).` },
          ]} />
        } />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={s.status} /> },
          { label: "Date", value: fmtDate(s.date) },
          { label: "Issued from", value: s.warehouse.name },
          { label: "Bay", value: s.bay },
          { label: "Equipment", value: s.equipment ?? "-" },
          { label: "Jobcard", value: <DocLink base="/jobcards" doc={s.jobcard} /> },
          { label: "Project", value: s.jobcard?.projectNumber ?? "-" },
          { label: "BOM", value: <DocLink base="/boms" doc={s.bom} /> },
          { label: "Issued to", value: s.issuedTo ?? "-" },
        ]} />
        {s.notes && <p className="mt-3 text-sm text-slate-500">{s.notes}</p>}
      </div>

      <div className="mt-5 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 text-sm font-semibold text-slate-800">Issued material</div>
        <LineTable
          columns={[{ label: "Item" }, { label: "Qty" }, { label: "Remarks" }]}
          rows={s.lines.map((l) => ({
            key: l.id,
            cells: [`${l.item.code} · ${l.item.name}`, fmtQty(Number(l.qty)), l.remarks ?? "-"],
          }))} />
        <p className="mt-3 text-[11px] text-slate-500">
          Stock was transferred to the Bay location on issue (ISSUE_SLIP_OUT from {s.warehouse.name} → ISSUE_SLIP_IN to Bay);
          consuming writes it off from the bay. {canManage ? "Admins can also edit back orders from the Back Orders screen." : ""}
        </p>
      </div>
    </div>
  );
}
