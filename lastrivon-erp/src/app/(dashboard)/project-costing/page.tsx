import { requirePageAccess } from "@/lib/scoping";
import { getControls } from "@/lib/controls";
import { projectCostRows } from "@/server/api/projectCost";
import { CostingListView } from "./CostingListView";

export const dynamic = "force-dynamic";

/**
 * /project-costing — profitability of every project the reader may cost (Admin / Manager: all; a
 * Project Engineer: the projects they manage, created or are a member of), with CSV export.
 */
export default async function ProjectCostingPage() {
  const user = await requirePageAccess("project-costing");
  const [projects, controls] = await Promise.all([projectCostRows(user), getControls()]);
  return <CostingListView projects={projects} overheadPct={controls.overheadPct} role={user.role} />;
}
