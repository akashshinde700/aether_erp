import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { fmtMoney } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function ExpensesPage() {
  await requirePageAccess("expenses");
  const rows = await prisma.expense.findMany({ orderBy: { id: "desc" }, include: { party: { select: { name: true } } } });
  const total = rows.reduce((s, e) => s + Number(e.amount) + Number(e.taxAmount), 0);
  const data = rows.map((e) => ({
    id: e.id, number: e.number, date: e.date, category: e.category, description: e.description,
    party: e.party?.name ?? "-", amount: Number(e.amount) + Number(e.taxAmount),
    mode: e.paymentMode, reference: e.reference ?? "-",
  }));
  return (
    <div>
      <PageHeader title="Expenses" subtitle={`UTech-style expense register with a balanced GL posting behind every entry · total ${fmtMoney(total)}`}
        actions={<LinkButton href="/expenses/new" label="New Expense" />} />
      <DataTable rows={data} searchKeys={["number", "description", "category", "party"]}
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "category", label: "Category", type: "strong" },
          { key: "description", label: "Description" },
          { key: "party", label: "Party" },
          { key: "amount", label: "Amount (incl. tax)", type: "money" },
          { key: "mode", label: "Mode" },
          { key: "reference", label: "Reference" },
        ]} />
    </div>
  );
}
