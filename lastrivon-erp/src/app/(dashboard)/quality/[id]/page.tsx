import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtDate } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { qualityAccessError } from "@/server/api/qualitySource";
import { QualityResultForm } from "@/components/QualityResultForm";

export const dynamic = "force-dynamic";

export default async function QualityDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("quality");
  const canWrite = can(user.role, "quality", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const q = await prisma.qualityCheck.findUnique({ where: { id: recordId }, include: { lines: true } });
  if (!q) notFound();
  if (await qualityAccessError(user, q)) notFound();
  return (
    <div>
      <PageHeader title={`Quality Check ${q.number}`} subtitle={`${q.refType} ${q.refNo}`}
        actions={<>
          <LinkButton href={`/quality/${q.id}/print`} variant="secondary" label="Certificate (print)" />
          <DocActions backHref="/quality" actions={q.lines.length === 0 ? [
            { label: "Mark PASS", endpoint: `/api/quality/${q.id}/result`, body: { result: "PASS" }, variant: "success", hidden: !canWrite || q.result !== "PENDING", confirm: "Mark this check PASS?" },
            { label: "Mark FAIL", endpoint: `/api/quality/${q.id}/result`, body: { result: "FAIL" }, variant: "danger", hidden: !canWrite || q.result !== "PENDING", confirm: "Mark this check FAIL?" },
          ] : []} />
        </>} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Result", value: <Badge status={q.result} /> },
          { label: "Date", value: fmtDate(q.date) },
          { label: "Against", value: `${q.refType} ${q.refNo}` },
          { label: "Inspector", value: q.inspector ?? "-" },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Parameter" }, { label: "Expected" }, { label: "Actual" }, { label: "Result" }]}
            rows={q.lines.map((l) => ({ key: l.id, cells: [l.parameter, l.expected ?? "-", l.actual ?? "-", <Badge key={l.id} status={l.result} />] }))} />
        </div>
        {canWrite && q.result === "PENDING" && q.lines.length > 0 && (
          <QualityResultForm qcId={q.id} lines={q.lines.map((line) => ({ id: line.id, parameter: line.parameter, expected: line.expected, actual: line.actual, result: line.result }))} />
        )}
        {q.remarks && <p className="mt-3 text-sm text-slate-500">{q.remarks}</p>}
      </div>
    </div>
  );
}
