import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function JobworkPage() {
  await requirePageAccess("jobwork");
  const rows = await prisma.jobworkChallan.findMany({ orderBy: { id: "desc" }, include: { party: true, lines: true } });
  const data = rows.map((j) => {
    const pending = j.lines.reduce((s, l) =>
      s + Math.max(0, Number(l.qtySent) - Number(l.qtyUsed) - Number(l.qtyReceived) - Number(l.qtyReturned)), 0);
    const sent = j.lines.reduce((s, l) => s + Number(l.qtySent), 0);
    const used = j.lines.reduce((s, l) => s + Number(l.qtyUsed), 0);
    return { id: j.id, number: j.number, date: j.date, party: j.party.name, lines: j.lines.length,
      sent, used, pending: Math.round(pending * 1000) / 1000, status: j.status, expected: j.expectedReturnDate };
  });
  return (
    <div>
      <PageHeader title="Jobwork Challans" subtitle="Admin-only vendor tracking — sent vs used vs returned, with pending-return reminders 3 days after the expected date"
        actions={<LinkButton href="/jobwork/new" label="New Jobwork" />} />
      <DataTable rows={data} searchKeys={["number", "party"]} rowHrefPattern="/jobwork/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Issued", type: "date" },
          { key: "party", label: "Vendor" },
          { key: "sent", label: "Sent", type: "qty" },
          { key: "used", label: "Used at vendor", type: "qty" },
          { key: "pending", label: "Pending return", type: "qty" },
          { key: "expected", label: "Expected back", type: "date" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
