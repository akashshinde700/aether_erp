import { EntityForm } from "@/components/EntityForm";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function NewProcessPage() {
  await requirePageAccess("processes", "write");
  return (
    <EntityForm title="New Process" subtitle="e.g. Turning, Milling, Grinding, Welding, Assembly, Inspection"
      endpoint="/api/processes" successHref="/processes" back="/processes"
      fields={[
        { key: "code", label: "Code", type: "text", placeholder: "TURN", required: true },
        { key: "name", label: "Process name", type: "text", placeholder: "Turning", required: true },
        { key: "description", label: "Description", type: "textarea", placeholder: "What this routing step covers" },
      ]} />
  );
}
