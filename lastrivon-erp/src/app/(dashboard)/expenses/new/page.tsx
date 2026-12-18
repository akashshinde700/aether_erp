import { todayISO } from "@/lib/format";
import { prisma } from "@/lib/db";
import { EntityForm } from "@/components/EntityForm";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function NewExpensePage() {
  await requirePageAccess("expenses", "write");
  const parties = await prisma.party.findMany({ orderBy: { name: "asc" } });
  const today = todayISO();
  return (
    <EntityForm
      title="New Expense"
      subtitle="Posts a balanced GL journal automatically: Dr category expense account (+ Input GST) / Cr cash or bank"
      endpoint="/api/expenses"
      successHref="/expenses"
      back="/expenses"
      fields={[
        { key: "date", label: "Date", type: "date", required: true, defaultValue: today },
        {
          key: "category", label: "Category", type: "select", defaultValue: "Material",
          opts: ["Material", "Travel", "Salary", "Utility", "Office", "Tax", "Other"].map((c) => ({ value: c, label: c })),
        },
        { key: "description", label: "Description", type: "text", required: true, placeholder: "Coolant drums 20L x 4", col: 2 },
        { key: "amount", label: "Amount (₹)", type: "number", required: true },
        { key: "taxAmount", label: "Tax amount (₹)", type: "number", defaultValue: 0 },
        {
          key: "partyId", label: "Party (optional)", type: "select", defaultValue: "",
          opts: [{ value: "", label: "— none —" }, ...parties.map((p) => ({ value: p.id, label: p.name }))],
        },
        {
          key: "mode", label: "Paid by", type: "select", defaultValue: "CASH",
          opts: [
            { value: "CASH", label: "Cash" },
            { value: "BANK", label: "Bank" },
            { value: "UPI", label: "UPI" },
            { value: "CHEQUE", label: "Cheque" },
          ],
        },
        { key: "reference", label: "Reference", type: "text", placeholder: "bill / UTR no" },
        { key: "notes", label: "Notes", type: "textarea", col: 2 },
      ]}
    />
  );
}
