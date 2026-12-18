import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { EntityForm } from "@/components/EntityForm";

export const dynamic = "force-dynamic";

export default async function NewLeavePage() {
  await requirePageAccess("leaves", "write");
  const emps = await prisma.employee.findMany({ orderBy: { name: "asc" } });
  return (
    <EntityForm title="New Leave Request" endpoint="/api/leaves" successHref="/leaves" back="/leaves"
      fields={[
        { key: "employeeId", label: "Employee", type: "select", required: true, opts: emps.map((e) => ({ value: e.id, label: `${e.name} (${e.department ?? "—"})` })) },
        { key: "fromDate", label: "From", type: "date", required: true },
        { key: "toDate", label: "To", type: "date", required: true },
        { key: "reason", label: "Reason", type: "text", required: true, col: 2 },
      ]} />
  );
}
