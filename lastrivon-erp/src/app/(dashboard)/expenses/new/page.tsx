import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { OPEN_PROJECT_STATUSES } from "@/lib/pm";
import { EntityForm, type FormField } from "@/components/EntityForm";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

/** New expense. Prefill: ?projectId= (an open project, e.g. from the project's cost tab). */
export default async function NewExpensePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("expenses", "write");
  const sp = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  // Booking to a project needs project read (the API checks it too); only open projects take costs.
  const seeProjects = can(user.role, "pm", "read");
  const [parties, projects] = await Promise.all([
    prisma.party.findMany({ orderBy: { name: "asc" } }),
    seeProjects
      ? prisma.project.findMany({
          where: { status: { in: OPEN_PROJECT_STATUSES } },
          orderBy: [{ code: "desc" }],
          select: { id: true, code: true, name: true },
        })
      : Promise.resolve([]),
  ]);
  const requested = posInt(one(sp.projectId) ?? "");
  const preset = requested && projects.some((p) => p.id === requested) ? requested : "";
  const today = todayISO();
  const projectField: FormField[] = seeProjects && projects.length
    ? [{
        key: "projectId", label: "Project (optional)", type: "select", defaultValue: preset,
        hint: "Books the amount before GST as the project's other cost",
        opts: [{ value: "", label: "— none —" }, ...projects.map((p) => ({ value: p.id, label: `${p.code} · ${p.name}` }))],
      }]
    : [];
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
        ...projectField,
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
