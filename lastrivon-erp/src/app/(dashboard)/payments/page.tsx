import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function PaymentsPage() {
  await requirePageAccess("payments");
  const rows = await prisma.payment.findMany({ orderBy: { id: "desc" }, include: { party: true, invoice: true } });
  const data = rows.map((p) => ({
    id: p.id, number: p.number, date: p.date, direction: p.direction,
    party: p.party?.name ?? "-", invoice: p.invoice?.number ?? "-",
    amount: Number(p.amount), mode: p.mode, reference: p.reference ?? "-",
  }));
  return (
    <div>
      <PageHeader title="Payments" subtitle="Receipts from customers and payments to suppliers — each posts a cash journal"
        actions={<LinkButton href="/payments/new" label="New Payment" />} />
      <DataTable rows={data} searchKeys={["number", "party", "reference"]} columns={[
        { key: "number", label: "Number", type: "docnum" },
        { key: "date", label: "Date", type: "date" },        { key: "direction", label: "Direction", type: "badge" },
        { key: "party", label: "Party" },
        { key: "invoice", label: "Against invoice" },
        { key: "amount", label: "Amount", type: "money" },        { key: "mode", label: "Mode" },
      ]} />
    </div>
  );
}
