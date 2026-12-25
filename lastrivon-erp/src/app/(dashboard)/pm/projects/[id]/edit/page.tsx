import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { isProjectOpen } from "@/lib/pm";
import { PageHeader } from "@/components/ui";
import { ProjectForm } from "@/components/pm/ProjectForm";
import { canManageProject, projectForEdit, projectFormOptions } from "@/server/api/pm";

export const dynamic = "force-dynamic";

export default async function EditProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("pm", "write");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const project = await projectForEdit(id);
  if (!project) notFound();

  const blocked = !canManageProject(user, project)
    ? "Only the project manager, the person who created the project, or an Admin / Manager can edit it."
    : project.closedAt
      ? "This project is closed and can no longer be changed."
      : !isProjectOpen(project.status)
        ? project.status === "COMPLETED" ? "This project is completed — an Admin or Manager must reopen it before it can be edited." : "This project is cancelled and can no longer be edited."
        : null;
  if (blocked) {
    return (
      <div className="mx-auto max-w-3xl">
        <PageHeader title={`Edit ${project.code}`} />
        <div className="rounded-xl bg-white p-8 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm text-slate-600">{blocked}</p>
          <Link href={`/pm/projects/${id}`} className="mt-4 inline-block text-sm font-medium text-indigo-700 hover:underline">Back to the project</Link>
        </div>
      </div>
    );
  }
  const options = await projectFormOptions();
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title={`Edit ${project.code}`}
        subtitle={project.baselineLockedAt ? `${project.name} · approved baseline — dates move through the revised end date` : project.name} />
      <ProjectForm initial={{ ...project, partyId: project.partyId, salesOrderId: project.salesOrderId }} options={options} />
    </div>
  );
}
