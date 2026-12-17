import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { LinkButton } from "@/components/ui";
import { fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function QualityDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const q = await prisma.qualityCheck.findUnique({ where: { id: Number(id) }, include: { lines: true } });
  if (!q) notFound();
  return (
    <div>
      <PageHeader title={`Quality Check ${q.number}`} subtitle={`${q.refType} ${q.refNo}`}
        actions={<>
          <LinkButton href={`/quality/${q.id}/print`} variant="secondary" label="Certificate (print)" />
          <DocActions backHref="/quality" actions={[
            { label: "Mark PASS", endpoint: `/api/quality/${q.id}/result`, variant: "success", hidden: q.result !== "PENDING", confirm: "Mark this check PASS (all lines)?" },
            { label: "Mark FAIL", endpoint: `/api/quality/${q.id}/result`, variant: "danger", hidden: q.result !== "PENDING", confirm: "Mark this check FAIL (all lines)?" },
          ]} />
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
            rows={q.lines.map((l) => ({ key: l.id, cells: [l.parameter, l.expected ?? "-", l.actual ?? "-", <Badge status={l.result} />] }))} />
        </div>
        {q.remarks && <p className="mt-3 text-sm text-slate-500">{q.remarks}</p>}
      </div>
    </div>
  );
}
