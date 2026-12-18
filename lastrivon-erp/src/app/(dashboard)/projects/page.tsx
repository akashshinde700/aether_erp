import { prisma } from "@/lib/db";
import { PageHeader, Card } from "@/components/ui";
import { DataTable } from "@/components/DataTable";
import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

type ProjectGroup = {
  id: string;
  project: string;
  cards: number;
  qtyOrdered: number;
  qtyProduced: number;
  completed: number;
  inProgress: number;
  parties: Set<string>;
  firstDate: Date | null;
};

/** Groups scoped jobcards sharing a project number into a single register. */
export default async function ProjectsPage() {
  const user = await requirePageAccess("projects");
  const scope = await jobcardWhereForUser(user);
  const jobcards = await prisma.jobcard.findMany({
    where: { AND: [scope, { projectNumber: { not: null } }] },
    include: { party: true, operations: true },
  });
  const grouped = new Map<string, ProjectGroup>();
  for (const j of jobcards) {
    const key = j.projectNumber!;
    const g: ProjectGroup = grouped.get(key) ?? {
      id: key, project: key, cards: 0, qtyOrdered: 0, qtyProduced: 0,
      completed: 0, inProgress: 0, parties: new Set<string>(), firstDate: null,
    };
    g.cards += 1;
    g.qtyOrdered += Number(j.qtyOrdered);
    g.qtyProduced += Number(j.qtyProduced);
    if (j.status === "COMPLETED") g.completed += 1;
    else if (j.status === "IN_PROGRESS" || j.workStatus === "IN_PROGRESS") g.inProgress += 1;
    if (j.party) g.parties.add(j.party.name);
    if (!g.firstDate || new Date(j.date) < g.firstDate) g.firstDate = new Date(j.date);
    grouped.set(key, g);
  }
  const rows = [...grouped.values()].map((g) => ({
    id: g.id, project: g.project,
    customer: [...g.parties].join(", ") || "-",
    cards: g.cards,
    progress: g.qtyOrdered > 0 ? Math.round((g.qtyProduced / g.qtyOrdered) * 100) : 0,
    done: `${g.completed}/${g.cards}`,
    started: g.firstDate ? g.firstDate.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "-",
    qtyOrdered: g.qtyOrdered, qtyProduced: g.qtyProduced,
  }));

  const orphans = await prisma.jobcard.count({ where: { AND: [scope, { projectNumber: null }] } });

  return (
    <div>
      <PageHeader title="Projects"
        subtitle="Live register of every project number used on jobcards — progress, quantity and customer roll up automatically" />
      <Card title={`Project register — ${rows.length} projects`}>
        <DataTable rows={rows} searchKeys={["project", "customer"]} exportName="projects"
          columns={[
            { key: "project", label: "Project No.", type: "docnum" },
            { key: "customer", label: "Customer", type: "strong" },
            { key: "cards", label: "Jobcards", type: "num" },
            { key: "done", label: "Completed" },
            { key: "progress", label: "Qty progress", type: "num" },
            { key: "qtyOrdered", label: "Qty ordered", type: "qty" },
            { key: "qtyProduced", label: "Qty produced", type: "qty" },
            { key: "started", label: "First jobcard" },
          ]} />
        {rows.length === 0 && (
          <div className="px-4 pb-4 text-xs text-slate-400">
            No jobcards carry a project number yet — set one on a jobcard and the project appears here.
            {orphans > 0 && <> ({orphans} jobcards currently have no project number.)</>}
          </div>
        )}
      </Card>
    </div>
  );
}
