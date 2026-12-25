import { assignmentWhereForUser, jobcardWhereForUser, productionBatchWhereForUser, requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PageHeader, Card, LinkButton } from "@/components/ui";
import { BarChart, StatTile } from "@/components/charts";
import { DataTable } from "@/components/DataTable";
import { fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function ProductionAnalyticsPage() {
  const user = await requirePageAccess("analytics-production");
  const [batchWhere, jobcardWhere] = await Promise.all([
    productionBatchWhereForUser(user), jobcardWhereForUser(user),
  ]);
  const assignmentWhere = await assignmentWhereForUser(user);
  const [batches, jobcards, ops, assignments] = await Promise.all([
    prisma.productionBatch.findMany({ where: batchWhere, include: { item: true, jobcard: true }, orderBy: { id: "desc" } }),
    prisma.jobcard.findMany({ where: jobcardWhere, include: { party: true, operations: true } }),
    prisma.jobcardOperation.findMany({ where: { jobcard: { is: jobcardWhere } }, select: { machineName: true } }),
    prisma.assignment.findMany({
      where: { AND: [assignmentWhere, { status: { notIn: ["COMPLETED", "CANCELLED"] } }] },
      include: { department: true },
    }),
  ]);

  // planned vs produced per month (last 8 months)
  const months: { label: string; value: number; value2: number }[] = [];
  const now = new Date();
  for (let i = 7; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const label = d.toLocaleString("en-IN", { month: "short" });
    const inMonth = (x: { date: Date | string }) => { const xd = new Date(x.date); return xd.getFullYear() === d.getFullYear() && xd.getMonth() === d.getMonth(); };
    const planned = batches.filter(inMonth).reduce((s, b) => s + Number(b.qtyPlanned), 0);
    const produced = batches.filter(inMonth).reduce((s, b) => s + Number(b.qtyProduced), 0);
    months.push({ label, value: planned, value2: produced });
  }

  const totalPlanned = batches.reduce((s, b) => s + Number(b.qtyPlanned), 0);
  const totalProduced = batches.reduce((s, b) => s + Number(b.qtyProduced), 0);
  const totalRejected = batches.reduce((s, b) => s + Number(b.qtyRejected), 0);
  const scrapRate = totalProduced + totalRejected > 0 ? (totalRejected / (totalProduced + totalRejected)) * 100 : 0;
  const wip = jobcards.filter((j) => ["IN_PROGRESS", "ON_HOLD"].includes(j.status) || j.workStatus === "IN_PROGRESS");
  const completed = jobcards.filter((j) => j.status === "COMPLETED");
  const completion = jobcards.length ? Math.round((completed.length / jobcards.length) * 100) : 0;

  // machine load: operations referencing a machine name
  const machineLoad = new Map<string, number>();
  for (const o of ops) {
    if (!o.machineName) continue;
    machineLoad.set(o.machineName, (machineLoad.get(o.machineName) ?? 0) + 1);
  }
  const machineData = [...machineLoad.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value).slice(0, 10);

  // department workload from open assignments
  const deptLoad = new Map<string, number>();
  for (const a of assignments) {
    const name = a.department?.name ?? "Unassigned";
    deptLoad.set(name, (deptLoad.get(name) ?? 0) + 1);
  }
  const deptData = [...deptLoad.entries()].map(([label, value]) => ({ label, value }));

  const batchRows = batches.slice(0, 15).map((b) => ({
    id: b.id, number: b.number, item: b.item?.name ?? "-", planned: Number(b.qtyPlanned),
    produced: Number(b.qtyProduced), rejected: Number(b.qtyRejected),
    yield: Number(b.qtyProduced) + Number(b.qtyRejected) > 0
      ? Math.round((Number(b.qtyProduced) / (Number(b.qtyProduced) + Number(b.qtyRejected))) * 100) : 100,
    status: b.status, machine: b.machineName ?? "-",
  }));

  return (
    <div>
      <PageHeader title="Production Analytics" subtitle="Output vs plan, scrap, machine and department load — straight from batches and jobcards"
        actions={<LinkButton href="/manufacturing" label="Manufacturing dashboard" variant="secondary" />} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <StatTile label="Planned qty" value={fmtQty(totalPlanned)} sub={`${batches.length} batches`} />
        <StatTile label="Produced qty" value={fmtQty(totalProduced)} tone="emerald" sub="finished goods booked" />
        <StatTile label="Scrap rate" value={`${scrapRate.toFixed(1)}%`} tone={scrapRate > 3 ? "rose" : "slate"} sub={`${fmtQty(totalRejected)} rejected`} />
        <StatTile label="Work in progress" value={String(wip.length)} tone="amber" sub="open jobcards" />
        <StatTile label="Jobcard completion" value={`${completion}%`} sub={`${completed.length}/${jobcards.length} done`} />
      </div>

      <Card title="Planned vs produced — last 8 months" className="mt-6">
        <BarChart data={months} />
      </Card>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card title="Machine load (open operations)">
          <BarChart data={machineData} color="#f59e0b" alt="#fcd34d" />
        </Card>
        <Card title="Department workload (open drawing assignments)">
          <BarChart data={deptData} color="#10b981" alt="#6ee7b7" />
        </Card>
      </div>

      <Card title="Recent batches — yield at a glance" className="mt-6">
        <DataTable rows={batchRows} searchKeys={["number", "item", "machine"]} exportName="production-batches"
          columns={[
            { key: "number", label: "Batch", type: "docnum" },
            { key: "item", label: "Item", type: "strong" },
            { key: "machine", label: "Machine" },
            { key: "planned", label: "Planned", type: "qty" },
            { key: "produced", label: "Produced", type: "qty" },
            { key: "rejected", label: "Rejected", type: "qty" },
            { key: "yield", label: "Yield %", type: "num" },
            { key: "status", label: "Status", type: "status" },
          ]} />
      </Card>
    </div>
  );
}
