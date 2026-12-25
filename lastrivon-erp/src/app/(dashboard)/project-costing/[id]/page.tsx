import { notFound } from "next/navigation";
import { Lock } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { HttpError, posInt } from "@/lib/api";
import { LinkButton, PageHeader } from "@/components/ui";
import { assertCostingAccess, costSheet } from "@/server/api/projectCost";
import { openableProjectHrefs } from "@/lib/projectLinkScope";
import { CostSheetView, costSheetHrefs } from "./CostSheetView";

export const dynamic = "force-dynamic";

/**
 * /project-costing/:id — the printable cost sheet. Same rules as GET /api/project-costing/:id: the
 * module (Admin, Manager, Project Engineer), then the project scope (a Project Engineer's own
 * projects); individual labour cost for the project's managers only. Document links open only
 * inside the reader's module and row scope (openableProjectHrefs).
 */
export default async function CostSheetPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("project-costing");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();

  let manage = false;
  let denied: string | null = null;
  try {
    ({ manage } = await assertCostingAccess(id, user));
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.status === 404) notFound();
    denied = e.message;
  }
  if (denied !== null) {
    return (
      <div>
        <PageHeader title="Project cost sheet" actions={<LinkButton href="/project-costing" label="All projects" variant="secondary" />} />
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <Lock className="mx-auto h-7 w-7 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">You cannot see this cost sheet</p>
          <p className="mt-1 text-sm text-slate-500">{denied}</p>
        </div>
      </div>
    );
  }

  const sheet = await costSheet(id, undefined, { showRates: manage });
  const openHrefs = await openableProjectHrefs(user, costSheetHrefs(sheet));
  return <CostSheetView sheet={sheet} role={user.role} openHrefs={openHrefs} />;
}
