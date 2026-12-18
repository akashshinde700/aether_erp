import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { EntityForm } from "@/components/EntityForm";

export const dynamic = "force-dynamic";

export default async function NewMachinePage() {
  await requirePageAccess("machines", "write");
  const departments = await prisma.department.findMany({ orderBy: { name: "asc" } });
  return (
    <EntityForm title="New Machine" subtitle="Machines appear on the scheduling board and in production batches"
      endpoint="/api/machines" successHref="/machines" back="/machines"
      fields={[
        { key: "code", label: "Code", type: "text", placeholder: "MC-01", required: true },
        { key: "name", label: "Machine name", type: "text", placeholder: "CNC Vertical Mill VMC-850", required: true },
        { key: "departmentId", label: "Department", type: "select", col: 1,
          opts: [{ value: "", label: "— Unassigned —" }, ...departments.map((d) => ({ value: d.id, label: d.name }))] },
        { key: "notes", label: "Notes", type: "textarea", placeholder: "Specs, spindle, tonnage…" },
      ]} />
  );
}
