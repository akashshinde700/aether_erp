import Link from "next/link";
import type { Prisma } from "@prisma/client";
import { isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser, jobcardWriteAccessError, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { HttpError, posInt } from "@/lib/api";
import { previewApplyRouting, type ApplyRoutingPlan } from "@/server/api/routing";
import { DataTable } from "@/components/DataTable";
import { Badge, Card, PageHeader } from "@/components/ui";
import { Notice } from "@/components/routing/Stat";
import { ApplyRoutingPanel } from "@/components/routing/ApplyRoutingPanel";
import { DEFAULT_APPLY_OPTIONS, type ApplyOptions } from "@/components/routing/ApplyPreview";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function optionsFrom(sp: Search): ApplyOptions {
  const bom = first(sp.bomId);
  const source = posInt(first(sp.sourceItemId));
  return {
    route: bom === undefined ? "auto" : bom === "default" || bom === "" || bom === "0" ? "default" : posInt(bom) ? String(posInt(bom)) : "auto",
    mode: first(sp.mode) === "append" ? "append" : DEFAULT_APPLY_OPTIONS.mode,
    schedule: !(first(sp.schedule) === "0" || first(sp.schedule) === "false"),
    sourceItemId: source ? String(source) : "",
  };
}

export default async function ApplyRoutingPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("routing");
  const sp = await searchParams;
  const canApplyRole = can(user.role, "routing", "write") && can(user.role, "jobcards", "write");
  const canReadJobcards = can(user.role, "jobcards", "read");
  const jobcardId = posInt(first(sp.jobcardId));

  if (!canReadJobcards) {
    return (
      <div>
        <PageHeader title="Apply routing to a jobcard" />
        <Notice tone="warn">Your role cannot open jobcards, so routings cannot be applied from here.</Notice>
      </div>
    );
  }

  if (!jobcardId || jobcardId > 2_147_483_647) {
    const scope: Prisma.JobcardWhereInput = isJobcardScopedRole(user.role) ? await jobcardWhereForUser(user) : {};
    const jobcards = await prisma.jobcard.findMany({
      where: { AND: [scope, { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }] },
      select: {
        id: true, number: true, status: true, priority: true, qtyOrdered: true, endDate: true, itemDescription: true, itemId: true,
        item: { select: { code: true, name: true } },
        operations: { select: { status: true, routingOperationId: true } },
      },
      orderBy: [{ status: "asc" }, { number: "desc" }],
      take: 500,
    });
    // Which items have a default route and which only BOM-specific ones (applied when the job is built from that BOM).
    const itemIds = [...new Set(jobcards.map((j) => j.itemId).filter((v): v is number => v !== null))];
    const routes = itemIds.length
      ? await prisma.routingOperation.groupBy({ by: ["itemId", "bomId"], where: { isActive: true, itemId: { in: itemIds } } })
      : [];
    const rows = jobcards.map((j) => {
      const started = j.operations.filter((o) => o.status !== "NOT_STARTED").length;
      const fromRouting = j.operations.filter((o) => o.routingOperationId !== null).length;
      const hasRoute = routes.some((r) => r.itemId === j.itemId && r.bomId === null);
      const bomRouteOnly = !hasRoute && routes.some((r) => r.itemId === j.itemId && r.bomId !== null);
      return {
        id: j.id,
        number: j.number,
        item: j.item ? `${j.item.code} · ${j.item.name}` : j.itemDescription,
        qty: Number(j.qtyOrdered),
        status: j.status,
        priority: j.priority,
        ops: j.operations.length,
        started,
        fromRouting: fromRouting ? `${fromRouting} from routing` : "-",
        readiness: started ? "STARTED" : !j.itemId ? "NO_ITEM" : hasRoute ? "READY" : bomRouteOnly ? "BOM_ONLY" : "NO_ROUTE",
        readinessChip: started
          ? <Badge status="IN_PROGRESS" label="Work started" />
          : !j.itemId
            ? <Badge status="PENDING" label="No item" />
            : hasRoute
              ? <Badge status="ACTIVE" label="Ready" />
              : bomRouteOnly
                ? <Badge status="PENDING" label="BOM route only" />
                : <Badge status="PENDING" label="Item has no routing" />,
        due: j.endDate,
        href: `/routings/apply?jobcardId=${j.id}`,
      };
    });
    return (
      <div>
        <PageHeader title="Apply routing to a jobcard" subtitle="Turn an item routing into jobcard operations — estimated hours for the ordered quantity, department and work center per step, planned dates" />
        <Card>
          <DataTable
            rows={rows}
            searchKeys={["number", "item"]}
            searchPlaceholder="Search jobcard or item…"
            rowHrefKey="href"
            exportName="jobcards-routing"
            pageSize={25}
            emptyText="No open jobcards in your scope."
            filters={[
              { key: "readiness", label: "Readiness", options: [{ value: "READY", label: "Ready" }, { value: "BOM_ONLY", label: "BOM route only" }, { value: "NO_ROUTE", label: "Item has no routing" }, { value: "STARTED", label: "Work started" }, { value: "NO_ITEM", label: "No item" }] },
              { key: "status", label: "Status", options: [{ value: "DRAFT", label: "Draft" }, { value: "IN_PROGRESS", label: "In progress" }, { value: "ON_HOLD", label: "On hold" }] },
            ]}
            columns={[
              { key: "number", label: "Jobcard", type: "docnum" },
              { key: "item", label: "Item", type: "strong" },
              { key: "qty", label: "Qty", type: "qty" },
              { key: "status", label: "Status", type: "status" },
              { key: "priority", label: "Priority", type: "status" },
              { key: "ops", label: "Operations", type: "num" },
              { key: "started", label: "Started", type: "num" },
              { key: "fromRouting", label: "Routing link" },
              { key: "readinessChip", label: "Readiness", exportKey: "readiness" },
              { key: "due", label: "Due", type: "date" },
            ]}
          />
        </Card>
        <p className="mt-3 text-xs text-slate-500">A routing can be applied while none of the jobcard&apos;s operations has started. Define routings under <Link href="/routings" className="font-medium text-indigo-600 hover:underline">Routings</Link>.</p>
      </div>
    );
  }

  const jc = await prisma.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, number: true, assignedOperatorId: true, projectEngineerId: true } });
  const denied = jc ? await jobcardAccessError(user, jc) : null;
  if (!jc || denied) {
    return (
      <div>
        <PageHeader title="Apply routing to a jobcard" />
        <Notice tone="warn">{jc ? "This jobcard is not in your scope." : "Jobcard not found."} <Link href="/routings/apply" className="font-medium underline">Choose another jobcard</Link></Notice>
      </div>
    );
  }

  const options = optionsFrom(sp);
  let plan: ApplyRoutingPlan | null = null;
  let planError = "";
  try {
    plan = await previewApplyRouting(jobcardId, {
      mode: options.mode,
      schedule: options.schedule,
      bomId: options.route === "auto" ? undefined : options.route === "default" ? null : Number(options.route),
      sourceItemId: options.sourceItemId ? Number(options.sourceItemId) : undefined,
    }, user);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    planError = e.message;
  }
  const canApply = canApplyRole && jobcardWriteAccessError(user, jc) === null;
  const sourceItems = await prisma.item.findMany({
    where: { routingOperations: { some: { isActive: true } } },
    select: { id: true, code: true, name: true },
    orderBy: { code: "asc" },
  });

  return (
    <div>
      <PageHeader
        title={`Apply routing · ${jc.number}`}
        subtitle="Preview the operations the routing creates, then apply. Operations are a snapshot: later routing edits never change this jobcard."
        actions={<Link href="/routings/apply" className="text-sm font-medium text-slate-600 hover:underline">Other jobcards</Link>}
      />
      <Card>
        {plan ? (
          <ApplyRoutingPanel jobcardId={jc.id} initialPlan={plan} initialOptions={options} canApply={canApply} sourceItems={sourceItems} canOpenJobcard={canReadJobcards} />
        ) : (
          <Notice tone="error">{planError || "Could not build the plan."} <Link href={`/routings/apply?jobcardId=${jc.id}`} className="font-medium underline">Reset options</Link></Notice>
        )}
      </Card>
    </div>
  );
}
