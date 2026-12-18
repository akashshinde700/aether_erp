import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function JournalsPage() {
  const user = await requirePageAccess("journals");
  const rows = await prisma.journalEntry.findMany({ orderBy: { id: "desc" }, include: { lines: true } });
  const data = rows.map((j) => ({
    id: j.id, number: j.number, date: j.date, narration: j.narration ?? "",
    debit: Number(j.totalDebit), lines: j.lines.length, status: j.status,
  }));
  return (
    <div>
      <PageHeader title="Journal Entries" subtitle="Double-entry journals — posting requires debits to equal credits"
        actions={can(user.role, "journals", "write") ? <LinkButton href="/journals/new" label="New Journal" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "narration"]} rowHrefPattern="/journals/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "narration", label: "Narration" },
          { key: "lines", label: "Lines" },
          { key: "debit", label: "Amount (Dr)", type: "money" },          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
