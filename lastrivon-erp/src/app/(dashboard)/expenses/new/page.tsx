import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewExpensePage() {
  const parties = await prisma.party.findMany({ orderBy: { name: "asc" } });
  return (
    <DocForm title="New Expense" subtitle="Posts a balanced GL journal automatically: Dr category expense account / Cr cash or bank"
      endpoint="/api/expenses" successBase="/expenses" back="/expenses" taxMode="plain"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "category", label: "Category", type: "select", defaultValue: "Material",
          opts: ["Material", "Travel", "Salary", "Utility", "Office", "Tax", "Other"].map((c) => ({ value: c, label: c })) },
        { key: "description", label: "Description", type: "text", required: true, placeholder: "Coolant drums 20L x 4", wide: true },
        { key: "amount", label: "Amount (₹)", type: "number", required: true },
        { key: "taxAmount", label: "Tax amount (₹)", type: "number" },
        { key: "partyId", label: "Party (optional)", type: "select", opts: [{ value: "", label: "— none —" }, ...parties.map((p) => ({ value: p.id, label: p.name }))] },
        { key: "paymentMode", label: "Paid by", type: "select", defaultValue: "CASH",
          opts: [{ value: "CASH", label: "Cash" }, { value: "BANK", label: "Bank" }, { value: "UPI", label: "UPI" }, { value: "CHEQUE", label: "Cheque" }] },
        { key: "reference", label: "Reference", type: "text", placeholder: "bill / UTR no" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[{ key: "none", label: "(no lines — header only)", kind: "text" }]}
      lineInit={{ none: "" }}
    />
  );
}
