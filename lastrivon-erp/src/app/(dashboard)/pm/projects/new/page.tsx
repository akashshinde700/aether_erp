import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { MANAGER_ROLES } from "@/lib/pm";
import { PageHeader } from "@/components/ui";
import { ProjectForm, type ProjectFormValues } from "@/components/pm/ProjectForm";
import { projectFormOptions } from "@/server/api/pm";

export const dynamic = "force-dynamic";

export default async function NewProjectPage({ searchParams }: { searchParams: Promise<{ salesOrderId?: string; partyId?: string }> }) {
  const user = await requirePageAccess("pm", "write");
  const sp = await searchParams;
  const options = await projectFormOptions();
  // Prefill from a sales order (/pm/projects/new?salesOrderId=…) or a customer. An order that already
  // carries a project, or (while project approval is required) is not confirmed yet, is not prefilled.
  const asked = options.salesOrders.find((o) => o.id === posInt(sp.salesOrderId)) ?? null;
  const taken = asked && asked.projectIds.length ? asked : null;
  const notReady = asked && !taken && options.soStatuses && !options.soStatuses.includes(asked.status) ? asked : null;
  const so = asked && !taken && !notReady ? asked : null;
  const partyId = (so ?? asked)?.partyId ?? (options.customers.some((c) => c.id === posInt(sp.partyId)) ? posInt(sp.partyId) : null);
  const initial: ProjectFormValues = {
    name: so ? `${so.partyName} — ${so.number}` : "",
    partyId,
    salesOrderId: so?.id ?? null,
    managerId: (MANAGER_ROLES as readonly string[]).includes(user.role) ? user.id : null,
    location: "",
    startDate: "",
    endDate: so?.deliveryDate ?? "",
    priority: "MEDIUM",
    contractValue: so ? so.subtotal : null,
    budgetMaterial: null,
    budgetLabour: null,
    budgetOther: null,
    description: "",
  };
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="New project" subtitle="The code (PRJ-YY-#####) is assigned when you save. Plan phases, tasks and the team on the next screen." />
      {taken && (
        <p className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-inset ring-amber-200" role="status">
          Sales order {taken.number} already has project{" "}
          <Link href={`/pm/projects/${taken.projectIds[0]}`} className="font-semibold underline">{taken.projects[0]}</Link>{" "}
          — one sales order carries one project.
        </p>
      )}
      {notReady && (
        <p className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-inset ring-amber-200" role="status">
          Sales order {notReady.number} is {notReady.status.toLowerCase()} — a project can only be raised on a confirmed, processing or dispatched order.
        </p>
      )}
      <ProjectForm initial={initial} options={options} />
    </div>
  );
}
