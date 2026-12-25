import Link from "next/link";
import type { DealStage, Prisma } from "@prisma/client";
import { Handshake } from "lucide-react";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate } from "@/lib/format";
import { fmtInrCompact, monthBounds } from "@/components/dash";
import { DataTable } from "@/components/DataTable";
import { LinkButton, PageHeader } from "@/components/ui";
import { DealBoard, type BoardDeal } from "@/components/crm/Boards";
import { DueChip } from "@/components/crm/Badges";
import { FilterBar, type UrlFilter } from "@/components/crm/FilterBar";
import { DealStageSelect } from "@/components/crm/StatusControls";
import {
  CLOSED_DEAL_STAGES, DEAL_STAGES, DEAL_STAGE_KEYS, DEAL_TYPES, LOST_DEAL_STAGES, OPEN_DEAL_STAGES, crmCanEdit, dealStageLabel, dealTypeLabel,
  isDealFinal, isOpenDealStage,
} from "@/lib/crm";
import { crmUserOptions, dayBounds, instantDaysAgo, posIntOrNull, spRecord } from "../_lib/data";

export const dynamic = "force-dynamic";


/** Deals: list or Kanban board (?view=board) with URL filters that the dashboard links to. */
export default async function DealsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm");
  const sp = spRecord(await searchParams);
  const canWrite = can(user.role, "crm", "write");
  const board = sp.view === "board";
  const { today, in7 } = dayBounds();
  const month = monthBounds();

  const and: Prisma.DealWhereInput[] = [];
  if (sp.owner === "me") and.push({ ownerId: user.id });
  else if (sp.owner === "none") and.push({ ownerId: null });
  else if (posIntOrNull(sp.owner)) and.push({ ownerId: posIntOrNull(sp.owner)! });
  const partyId = posIntOrNull(sp.party);
  if (partyId) and.push({ partyId });
  if (sp.type) and.push({ dealType: sp.type });
  if (sp.closing === "7") and.push({ stage: { in: OPEN_DEAL_STAGES }, expectedCloseDate: { gte: today, lt: in7 } });
  else if (sp.closing === "overdue") and.push({ stage: { in: OPEN_DEAL_STAGES }, expectedCloseDate: { lt: today } });
  else if (sp.closing === "month") and.push({ stage: { in: OPEN_DEAL_STAGES }, expectedCloseDate: { gte: month.start, lt: month.end } });
  // closedAt is an instant: the IST month starts 5h30m before its UTC-midnight bound.
  if (sp.closed === "month") and.push({ closedAt: { gte: new Date(month.start.getTime() - 5.5 * 3_600_000), lt: new Date(month.end.getTime() - 5.5 * 3_600_000) } });

  const stage = sp.stage ?? "";
  let stageWhere: Prisma.DealWhereInput;
  if (board) {
    // Board: every open deal plus what closed in the last 90 days, so recent wins / losses stay visible.
    stageWhere = { OR: [{ stage: { in: OPEN_DEAL_STAGES } }, { closedAt: { gte: instantDaysAgo(90) } }] };
  } else if (!stage || stage === "OPEN") stageWhere = { stage: { in: OPEN_DEAL_STAGES } };
  else if (stage === "ALL") stageWhere = {};
  else if (stage === "CLOSED") stageWhere = { stage: { in: CLOSED_DEAL_STAGES } };
  else if (stage === "LOST_ANY") stageWhere = { stage: { in: LOST_DEAL_STAGES } };
  else if ((DEAL_STAGE_KEYS as string[]).includes(stage)) stageWhere = { stage: stage as DealStage };
  else stageWhere = { stage: { in: OPEN_DEAL_STAGES } };

  const [deals, users, party] = await Promise.all([
    prisma.deal.findMany({
      where: { AND: [...and, stageWhere] },
      include: {
        party: { select: { id: true, name: true } }, owner: { select: { name: true } }, lead: { select: { name: true, company: true } },
        contact: { select: { name: true } }, quotation: { select: { number: true, salesOrder: { select: { status: true } } } },
      },
      orderBy: { createdAt: "desc" },
      take: 2000,
    }),
    crmUserOptions(),
    partyId ? prisma.party.findUnique({ where: { id: partyId }, select: { name: true } }) : Promise.resolve(null),
  ]);

  // Open deals by expected close date (undated last), then closed deals, most recent first.
  deals.sort((a, b) => {
    const ao = isOpenDealStage(a.stage), bo = isOpenDealStage(b.stage);
    if (ao !== bo) return ao ? -1 : 1;
    if (ao) return (a.expectedCloseDate?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.expectedCloseDate?.getTime() ?? Number.MAX_SAFE_INTEGER);
    return (b.closedAt?.getTime() ?? 0) - (a.closedAt?.getTime() ?? 0);
  });
  const v = (d: { value: unknown }) => Number(d.value ?? 0);
  const total = deals.reduce((s, d) => s + v(d), 0);
  const weighted = deals.filter((d) => isOpenDealStage(d.stage)).reduce((s, d) => s + (v(d) * d.probability) / 100, 0);

  const filters: UrlFilter[] = [
    ...(board ? [] : [{
      key: "stage", label: "Stage", allLabel: "Open deals",
      options: [
        { value: "ALL", label: "All stages" }, { value: "CLOSED", label: "Closed (won + lost)" }, { value: "LOST_ANY", label: "Lost (any)" },
        ...DEAL_STAGES.map((s) => ({ value: s.key, label: s.label })),
      ],
    }]),
    { key: "owner", label: "Owner", options: [{ value: "me", label: "Me" }, ...users.map((u) => ({ value: u.value, label: u.label })), { value: "none", label: "Unassigned" }] },
    { key: "closing", label: "Closing", options: [{ value: "7", label: "In the next 7 days" }, { value: "month", label: "This month" }, { value: "overdue", label: "Past close date" }] },
    { key: "type", label: "Type", options: DEAL_TYPES.map((t) => ({ value: t.value, label: t.label })) },
  ];
  const chips = [
    ...(partyId ? [{ key: "party", label: `Customer: ${party?.name ?? `#${partyId}`}` }] : []),
    ...(sp.closed === "month" ? [{ key: "closed", label: "Closed this month" }] : []),
  ];

  const header = (
    <PageHeader title={board ? "Deal pipeline" : "Deals"}
      subtitle={`${deals.length} deal${deals.length === 1 ? "" : "s"} · ${fmtInrCompact(total)} total · ${fmtInrCompact(weighted)} weighted (open)`}
      actions={canWrite ? <LinkButton href={partyId ? `/crm/deals/new?partyId=${partyId}` : "/crm/deals/new"} label="+ New deal" /> : undefined} />
  );
  const views = [{ value: "", label: "List" }, { value: "board", label: "Board" }];

  if (board) {
    const cards: BoardDeal[] = deals.map((d) => ({
      id: d.id, number: d.number, name: d.name, party: d.party?.name ?? d.lead?.company ?? d.lead?.name ?? null, stage: d.stage,
      value: v(d), probability: d.probability, expectedCloseDate: d.expectedCloseDate ? d.expectedCloseDate.toISOString() : null,
      // A won deal with a sales order is final: no moving it on the board.
      owner: d.owner?.name ?? null, canEdit: canWrite && crmCanEdit(user, d) && !isDealFinal(d),
      overdue: isOpenDealStage(d.stage) && !!d.expectedCloseDate && d.expectedCloseDate < today,
    }));
    return (
      <div>
        {header}
        <FilterBar basePath="/crm/deals" filters={filters} values={sp} views={views} chips={chips} />
        <p className="mb-2 text-[11px] text-slate-400">Drag a card to another stage (or use its menu). Won and lost columns show the last 90 days.</p>
        <DealBoard deals={cards} />
      </div>
    );
  }

  const rows = deals.map((d) => ({
    id: d.id,
    number: d.number,
    name: d.name,
    customer: d.party?.name ?? (d.lead ? `${d.lead.company ?? d.lead.name} (lead)` : "-"),
    contact: d.contact?.name ?? "",
    stageText: dealStageLabel(d.stage),
    stage: <DealStageSelect id={d.id} stage={d.stage} name={d.name} canEdit={canWrite && crmCanEdit(user, d) && !isDealFinal(d)} />,
    value: v(d),
    probability: d.probability,
    weighted: isOpenDealStage(d.stage) ? Math.round((v(d) * d.probability) / 100) : 0,
    close: isOpenDealStage(d.stage) ? <DueChip date={d.expectedCloseDate} today={today} /> : <span className="text-xs text-slate-500">{d.closedAt ? `Closed ${fmtDate(d.closedAt)}` : "-"}</span>,
    owner: d.owner?.name ?? "Unassigned",
    type: dealTypeLabel(d.dealType),
    quotation: d.quotation?.number ?? "",
    competitor: d.competitor ?? "",
  }));

  return (
    <div>
      {header}
      <FilterBar basePath="/crm/deals" filters={filters} values={sp} views={views} chips={chips} />
      {deals.length === 0 && !and.length && !sp.stage ? (
        <div className="rounded-xl bg-white px-6 py-12 text-center shadow-sm ring-1 ring-slate-200">
          <Handshake className="mx-auto h-10 w-10 text-indigo-300" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-slate-800">No open deals</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">Convert a qualified lead or add a deal for an existing customer to start the pipeline.</p>
          <div className="mt-4 flex justify-center gap-2">
            {canWrite && <LinkButton href="/crm/deals/new" label="+ New deal" />}
            <LinkButton href="/crm/leads?status=QUALIFIED" label="Qualified leads" variant="secondary" />
          </div>
        </div>
      ) : (
        <DataTable rows={rows} pageSize={25} rowHrefPattern="/crm/deals/" exportName="deals"
          searchKeys={["number", "name", "customer", "contact", "owner", "stageText", "type", "quotation", "competitor"]}
          emptyText="No deals match these filters."
          columns={[
            { key: "number", label: "Deal", type: "docnum" },
            { key: "name", label: "Name", type: "strong" },
            { key: "customer", label: "Customer" },
            { key: "stage", label: "Stage" },
            { key: "value", label: "Value", type: "money" },
            { key: "probability", label: "Prob.", type: "pct" },
            { key: "weighted", label: "Weighted", type: "money" },
            { key: "close", label: "Expected close" },
            { key: "owner", label: "Owner" },
            { key: "type", label: "Type" },
          ]} />
      )}
      {!board && (
        <p className="mt-3 text-[11px] text-slate-400">
          Tip: <Link href="/crm/deals?view=board" className="text-indigo-600 hover:underline">open the board</Link> to move deals between stages by drag and drop.
        </p>
      )}
    </div>
  );
}
