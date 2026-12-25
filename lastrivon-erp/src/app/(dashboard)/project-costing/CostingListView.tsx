import { FolderKanban, HandCoins, IndianRupee, TrendingDown, TrendingUp, Wallet } from "lucide-react";
import { can } from "@/lib/permissions";
import { fmtMoney } from "@/lib/format";
import { PROJECT_STATUS_LABEL, PROJECT_STATUSES, type ProjectStatusKey } from "@/lib/pm";
import { PROJECT_STAGE_LABELS, PROJECT_STAGES } from "@/lib/projectStageMeta";
import { MARGIN_BAND_LABELS, marginPct, round2, type MarginBand, type ProjectCostRow } from "@/lib/projectCost";
import { LinkButton, PageHeader } from "@/components/ui";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";

const BANDS = Object.keys(MARGIN_BAND_LABELS) as MarginBand[];
const pctText = (v: number | null) => (v === null ? "-" : `${v.toLocaleString("en-IN")}%`);

/** The profitability list (server component, no data access): KPI totals and the CSV-exportable table. */
export function CostingListView({ projects, overheadPct, role }: { projects: ProjectCostRow[]; overheadPct: number; role: string }) {
  const canPm = can(role, "pm", "read");
  const canCreate = can(role, "pm", "write");

  const revenue = round2(projects.reduce((s, p) => s + p.revenue, 0));
  const cost = round2(projects.reduce((s, p) => s + p.totalCost, 0));
  const profit = round2(revenue - cost);
  const margin = marginPct(profit, revenue);
  const committed = round2(projects.reduce((s, p) => s + p.committed, 0));
  const losses = projects.filter((p) => p.marginBand === "loss");
  const overBudget = projects.filter((p) => p.usedPct !== null && p.usedPct > 100);
  const managers = [...new Set(projects.map((p) => p.manager).filter((m) => m && m !== "-"))].sort();
  const customers = [...new Set(projects.map((p) => p.customer))].sort();

  const rows = projects.map((p) => ({
    id: p.id,
    code: p.code,
    name: p.name,
    customer: p.customer,
    manager: p.manager,
    status: p.status,
    stage: p.stage,
    contractValue: p.contractValue,
    revenue: p.revenue,
    material: p.material,
    labour: p.labour,
    machine: p.machine,
    subcontract: p.subcontract,
    other: p.other,
    overhead: p.overhead,
    totalCost: p.totalCost,
    budget: p.budget,
    usedPct: p.usedPct,
    usedText: pctText(p.usedPct),
    profit: p.profit,
    marginPct: p.marginPct,
    marginText: pctText(p.marginPct),
    committed: p.committed,
    progress: p.progress,
    marginBand: p.marginBand,
    band: MARGIN_BAND_LABELS[p.marginBand],
    overBudget: p.usedPct !== null && p.usedPct > 100 ? "yes" : "no",
    search: [p.code, p.name, p.customer, p.manager, p.stageLabel].join(" "),
  }));

  return (
    <div>
      <PageHeader
        title="Project costing"
        subtitle={`Cost to date by head, revenue net of returns and credit notes, margin and open commitments for every project${
          overheadPct > 0 ? ` · overhead ${overheadPct}% of labour + machine` : " · no overhead rate set"
        }`}
        actions={canPm ? <LinkButton href="/pm/projects" label="Projects" variant="secondary" /> : undefined}
      />

      <KpiGrid cols={5} className="mb-4">
        <KpiCard label="Revenue (net)" value={fmtMoney(revenue)} sub="issued invoices less returns and credit notes" icon={<IndianRupee className="h-5 w-5" />} tone="blue" />
        <KpiCard label="Cost to date" value={fmtMoney(cost)} sub="material, labour, machine, subcontract, other and overhead" icon={<Wallet className="h-5 w-5" />} tone="violet" />
        <KpiCard
          label="Profit to date"
          value={fmtMoney(profit)}
          sub={margin === null ? "nothing billed yet" : `${margin}% margin on revenue`}
          icon={profit < 0 ? <TrendingDown className="h-5 w-5" /> : <TrendingUp className="h-5 w-5" />}
          tone={profit < 0 ? "red" : "green"}
        />
        <KpiCard label="Open commitments" value={fmtMoney(committed)} sub="approved POs and work orders not received yet (not cost)" icon={<HandCoins className="h-5 w-5" />} tone="amber" />
        <KpiCard
          label="Projects at a loss"
          value={losses.length}
          sub={`${overBudget.length} over budget · ${projects.length} project${projects.length === 1 ? "" : "s"} in all`}
          icon={<FolderKanban className="h-5 w-5" />}
          tone={losses.length ? "red" : "teal"}
        />
      </KpiGrid>

      {projects.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <FolderKanban className="mx-auto h-7 w-7 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No projects to cost yet</p>
          <p className="mt-1 text-sm text-slate-500">
            {role === "PROJECT_ENGINEER"
              ? "Projects you manage, created or are a team member of appear here with their cost sheet."
              : "Create a project, link its sales order and jobcards, and its cost, revenue and margin appear here."}
          </p>
          {canPm && (
            <div className="mt-4 flex justify-center">
              <LinkButton href={canCreate ? "/pm/projects/new" : "/pm/projects"} label={canCreate ? "New project" : "Open projects"} />
            </div>
          )}
        </div>
      ) : (
        <DataTable
          rows={rows}
          rowHrefPattern="/project-costing/"
          searchKeys={["search"]}
          searchPlaceholder="Search project, customer or manager"
          exportName="project-costing"
          pageSize={20}
          emptyText="No projects match these filters."
          filters={[
            { key: "status", label: "Status", options: PROJECT_STATUSES.map((s) => ({ value: s, label: PROJECT_STATUS_LABEL[s as ProjectStatusKey] })) },
            { key: "stage", label: "Stage", options: PROJECT_STAGES.map((s) => ({ value: s, label: PROJECT_STAGE_LABELS[s] })) },
            { key: "marginBand", label: "Margin", options: BANDS.map((b) => ({ value: b, label: MARGIN_BAND_LABELS[b] })) },
            { key: "overBudget", label: "Budget", options: [{ value: "yes", label: "Over budget" }, { value: "no", label: "Within budget" }] },
            { key: "manager", label: "Manager", options: managers.map((m) => ({ value: m, label: m })) },
            { key: "customer", label: "Customer", options: customers.map((c) => ({ value: c, label: c })) },
          ]}
          columns={[
            { key: "code", label: "Project", type: "docnum" },
            { key: "name", label: "Name", type: "strong" },
            { key: "customer", label: "Customer" },
            { key: "manager", label: "Manager" },
            { key: "stage", label: "Stage", type: "status" },
            { key: "contractValue", label: "Contract value", type: "money" },
            { key: "revenue", label: "Revenue (net)", type: "money" },
            { key: "material", label: "Material", type: "money" },
            { key: "labour", label: "Labour", type: "money" },
            { key: "machine", label: "Machine", type: "money" },
            { key: "subcontract", label: "Subcontract", type: "money" },
            { key: "other", label: "Other", type: "money" },
            { key: "overhead", label: "Overhead", type: "money" },
            { key: "totalCost", label: "Total cost", type: "money" },
            { key: "budget", label: "Budget", type: "money" },
            { key: "usedText", label: "Budget used", exportKey: "usedPct" },
            { key: "profit", label: "Profit", type: "money" },
            { key: "marginText", label: "Margin", exportKey: "marginPct" },
            { key: "committed", label: "Committed", type: "money" },
            { key: "progress", label: "Progress", type: "pct" },
            { key: "band", label: "Health", type: "badge" },
          ]}
        />
      )}
    </div>
  );
}
