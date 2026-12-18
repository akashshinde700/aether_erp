import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtMoney, fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function JournalDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("journals");
  const canWrite = can(user.role, "journals", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const j = await prisma.journalEntry.findUnique({ where: { id: recordId }, include: { lines: { include: { account: true } } } });
  if (!j) notFound();
  const dr = j.lines.reduce((s, l) => s + Number(l.debit), 0);
  const cr = j.lines.reduce((s, l) => s + Number(l.credit), 0);
  return (
    <div>
      <PageHeader title={`Journal ${j.number}`} subtitle={j.narration ?? undefined}
        actions={<DocActions backHref="/journals" actions={[
          { label: "Post journal", endpoint: `/api/journals/${j.id}/post`, variant: "success", hidden: !canWrite || j.status !== "DRAFT", confirm: `Post ${j.number}? Debits must equal credits.` },
        ]} />} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={j.status} /> },
          { label: "Date", value: fmtDate(j.date) },
          { label: "Balance check", value: Math.abs(dr - cr) <= 0.01 ? <Badge status="PASS" label="BALANCED" /> : <Badge status="FAIL" label={`OFF BY ${fmtMoney(Math.abs(dr - cr))}`} /> },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Account" }, { label: "Debit" }, { label: "Credit" }, { label: "Notes" }]}
            rows={j.lines.map((l) => ({ key: l.id, cells: [`${l.account.code} · ${l.account.name}`, Number(l.debit) ? fmtMoney(Number(l.debit)) : "-", Number(l.credit) ? fmtMoney(Number(l.credit)) : "-", l.notes ?? "-"] }))} />
          <TotalsBox subtotal={dr} total={dr} extra={[{ label: "Total credits", value: fmtMoney(cr) }]} />
        </div>
      </div>
    </div>
  );
}
