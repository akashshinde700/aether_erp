import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { OPEN_PROJECT_STATUSES } from "@/lib/pm";
import { bomFormOptions } from "@/server/api/boms";
import { BomForm } from "@/components/bom/BomForm";

export const dynamic = "force-dynamic";

/**
 * New BOM. `?itemId=` pre-selects the finished item (e.g. from an item page or a planner link);
 * `?projectId=` starts a PROJECT BOM for that open project (the editor resolves sub-BOM hints there).
 * A closed, completed or cancelled project (or one the viewer may not see) is ignored: the BOM starts
 * as a standard BOM.
 */
export default async function NewBomPage({ searchParams }: { searchParams: Promise<{ itemId?: string; projectId?: string }> }) {
  const user = await requirePageAccess("boms", "write");
  const params = await searchParams;
  const wantedProject = posInt(params.projectId);
  const openProject = wantedProject && can(user.role, "pm", "read")
    ? await prisma.project.findFirst({
        where: { id: wantedProject, status: { in: [...OPEN_PROJECT_STATUSES] }, closedAt: null },
        select: { id: true },
      })
    : null;
  const options = await bomFormOptions(user, openProject ? { projectId: openProject.id } : {});
  const project = openProject ? options.projects.find((p) => p.id === openProject.id) : undefined;
  const itemId = posInt(params.itemId);
  const preset = itemId ? options.items.find((i) => i.id === itemId) : undefined;
  const projectId = project?.id ?? null;
  const initial = preset
    ? {
        code: "", name: preset.name, finishedItemId: preset.id, bomType: "MANUFACTURE" as const,
        // The active-BOM hint is resolved in the project's partition when a project is preset.
        isActive: !(preset.activeBom && (preset.activeBom.projectId ?? null) === projectId),
        notes: "", lines: [], projectId,
      }
    : projectId
      ? { code: "", name: "", finishedItemId: null, bomType: "MANUFACTURE" as const, isActive: true, notes: "", lines: [], projectId }
      : undefined;
  return (
    <BomForm
      mode="create"
      options={options}
      backHref="/boms"
      initial={initial}
    />
  );
}
