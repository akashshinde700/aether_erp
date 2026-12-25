import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { todayISO } from "@/lib/format";
import { PageHeader, LinkButton } from "@/components/ui";
import { MrpRunForm } from "@/components/mrp/MrpRunForm";
import { mrpFormOptions, mrpProjectOptions, mrpRunDefaults } from "@/server/api/mrp";
import { ProjectMrpForm } from "./ProjectMrpForm";

export const dynamic = "force-dynamic";

const tabCls = (on: boolean) =>
  `rounded-full px-3 py-1.5 text-sm font-medium ring-1 ${on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-300 hover:bg-slate-50"}`;

export default async function NewMrpRunPage({ searchParams }: { searchParams: Promise<{ from?: string; scope?: string; project?: string }> }) {
  const user = await requirePageAccess("mrp", "write");
  const sp = await searchParams;
  const [options, defaults] = await Promise.all([mrpFormOptions(), mrpRunDefaults(posInt(sp.from))]);
  // Round 3: a project-scoped run (re-running a project plan keeps its project).
  const canProject = can(user.role, "pm", "read");
  const projectId = posInt(sp.project) ?? defaults.projectId ?? null;
  const projectMode = canProject && (sp.scope === "project" || Boolean(projectId));
  const projects = projectMode ? await mrpProjectOptions() : [];
  const fromQuery = sp.from ? `&from=${encodeURIComponent(sp.from)}` : "";
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title={projectMode ? "New project MRP run" : "New MRP run"}
        subtitle={
          projectMode
            ? "Plan one project: its sales order, work orders and material requirements against free stock and the project's own supply"
            : "Choose what to plan for; the run calculates a purchase and production plan you can review before ordering anything"
        }
        actions={<LinkButton href="/mrp/forecasts" label="Edit forecasts" variant="secondary" />}
      />
      {canProject && (
        <nav className="mb-4 flex flex-wrap gap-2" aria-label="Run scope">
          <Link href={`/mrp/new${sp.from && !projectId ? `?from=${encodeURIComponent(sp.from)}` : ""}`} className={tabCls(!projectMode)} aria-current={!projectMode ? "page" : undefined}>
            Company-wide
          </Link>
          <Link href={`/mrp/new?scope=project${projectId ? `&project=${projectId}` : ""}${fromQuery}`} className={tabCls(projectMode)} aria-current={projectMode ? "page" : undefined}>
            One project
          </Link>
        </nav>
      )}
      {projectMode ? (
        projects.length === 0 ? (
          <div className="rounded-xl bg-white p-8 text-center text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">
            <p>No open project to plan — projects that are cancelled, completed or closed are not planned.</p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {can(user.role, "pm", "write") && <LinkButton href="/pm/projects/new" label="Create a project" />}
              <LinkButton href="/mrp/new" label="Run a company-wide plan" variant="secondary" />
            </div>
          </div>
        ) : (
          <ProjectMrpForm
            projects={projects}
            warehouses={options.warehouses}
            defaults={{
              fromNumber: defaults.fromNumber,
              projectId,
              horizonDays: defaults.horizonDays,
              includeOpenPOs: defaults.includeOpenPOs,
              includeRequisitions: defaults.includeRequisitions,
              includeWip: defaults.includeWip,
              warehouseIds: defaults.warehouseIds,
            }}
            today={todayISO()}
          />
        )
      ) : (
        <MrpRunForm items={options.items} warehouses={options.warehouses} defaults={defaults} today={todayISO()} />
      )}
    </div>
  );
}
