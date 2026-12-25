import Link from "next/link";
import { Filter, X } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { computeBomCosts } from "@/lib/bom";
import { fmtMoney } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { BOM_KINDS, BOM_KIND_LABEL, BOM_STATUSES, BOM_STATUS_LABEL } from "@/components/bom/lifecycle";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
/** A record id from the URL; anything else (text, decimals, out-of-range) is ignored. */
const idParam = (v: string | string[] | undefined) => {
  const id = posInt(first(v));
  return id && id <= 2_147_483_647 ? id : null;
};

/** The current URL without `drop`, so removing one filter keeps the others (?status=, ?type=, ?q=). */
function hrefWithout(sp: Search, drop: string): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (k === drop || v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) qs.append(k, one);
  }
  const s = qs.toString();
  return s ? `/boms?${s}` : "/boms";
}

/** The current URL with `key` set to `value` (the other filters, ?itemId= included, are kept). */
function hrefWith(sp: Search, key: string, value: string): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (k === key || v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) qs.append(k, one);
  }
  qs.set(key, value);
  return `/boms?${qs.toString()}`;
}

export default async function BomsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("boms");
  const sp = await searchParams;
  const canWrite = can(user.role, "boms", "write");
  // ?itemId= (item master "View BOMs" links): only the BOMs of that finished item. An unknown id is ignored.
  const requestedItemId = idParam(sp.itemId);
  const item = requestedItemId
    ? await prisma.item.findUnique({ where: { id: requestedItemId }, select: { id: true, code: true, name: true } })
    : null;
  const [rows, costs] = await Promise.all([
    prisma.bom.findMany({
      where: item ? { finishedItemId: item.id } : undefined,
      orderBy: [{ isActive: "desc" }, { code: "asc" }],
      include: {
        finishedItem: { select: { code: true, name: true } },
        project: { select: { code: true } },
        _count: { select: { items: true, batches: true } },
      },
    }),
    computeBomCosts(),
  ]);
  const data = rows.map((b) => {
    const cost = costs.get(b.id);
    return {
      id: b.id,
      code: b.code,
      finished: `${b.finishedItem.code} · ${b.finishedItem.name}`,
      name: b.name,
      type: b.bomType,
      rev: `r${b.revision}`,
      components: b._count.items,
      cost: cost?.perUnit ?? 0,
      rates: cost && cost.missingRates ? `${cost.missingRates} without rate` : "",
      batches: b._count.batches,
      status: b.isActive ? "ACTIVE" : "INACTIVE",
      lifecycle: b.status,
      project: b.project?.code ?? "",
      kind: b.kind,
      updated: b.updatedAt,
    };
  });
  const active = rows.filter((b) => b.isActive).length;
  const kits = rows.filter((b) => b.bomType === "KIT").length;
  const awaiting = rows.filter((b) => b.status === "UNDER_REVIEW").length;
  const drafts = rows.filter((b) => b.status === "DRAFT").length;
  const rejected = rows.filter((b) => b.status === "REJECTED").length;
  const valued = data.filter((d) => d.status === "ACTIVE");
  const avgCost = valued.length ? valued.reduce((s, d) => s + d.cost, 0) / valued.length : 0;
  const newHref = item ? `/boms/new?itemId=${item.id}` : "/boms/new";

  return (
    <div>
      <PageHeader title="Bills of Material" subtitle="What goes into one unit of each finished item — cost roll-up, production planning and where-used"
        actions={canWrite ? <LinkButton href={newHref} label="New BOM" /> : undefined} />
      {item && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-slate-500">
          <Link href={hrefWithout(sp, "itemId")} title="Remove this filter" aria-label={`Remove filter Item: ${item.code}`}
            className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
            <Filter className="h-3 w-3" aria-hidden="true" />
            Item: {item.code}
            <X className="h-3 w-3" aria-hidden="true" />
          </Link>
          <span>{item.name}</span>
          {can(user.role, "items", "read") && (
            <Link href={`/items/${item.id}`} className="font-medium text-indigo-700 hover:underline">Open item</Link>
          )}
        </div>
      )}
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="BOMs" value={String(rows.length)} sub={awaiting || drafts || rejected ? (
          <>
            {awaiting ? <Link href={hrefWith(sp, "lifecycle", "UNDER_REVIEW")} className="font-medium text-indigo-700 hover:underline">{awaiting} awaiting approval</Link> : "0 awaiting approval"}
            {" · "}
            {drafts ? <Link href={hrefWith(sp, "lifecycle", "DRAFT")} className="hover:underline">{drafts} draft</Link> : "0 draft"}
            {rejected ? <>{" · "}<Link href={hrefWith(sp, "lifecycle", "REJECTED")} className="hover:underline">{rejected} rejected</Link></> : null}
          </>
        ) : undefined} />
        <Tile label="Active" value={String(active)} sub={`${rows.length - active} inactive / alternates`} />
        <Tile label="Kits" value={String(kits)} sub={`${rows.length - kits} manufacture`} />
        <Tile label="Avg material cost / unit" value={fmtMoney(avgCost)} sub="active BOMs" />
      </div>
      <DataTable rows={data} searchKeys={["code", "name", "finished"]} rowHrefPattern="/boms/" exportName="boms"
        emptyText={item ? `No BOMs for ${item.code} yet.` : "No BOMs yet — create one for each item you manufacture."}
        emptyAction={canWrite ? { href: newHref, label: item ? `New BOM for ${item.code}` : "New BOM" } : undefined}
        filters={[
          { key: "status", label: "Status", options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
          { key: "type", label: "Type", options: [{ value: "MANUFACTURE", label: "Manufacture" }, { value: "KIT", label: "Kit" }] },
          { key: "lifecycle", label: "Approval", options: BOM_STATUSES.map((s) => ({ value: s, label: BOM_STATUS_LABEL[s] })) },
          { key: "kind", label: "Kind", options: BOM_KINDS.map((k) => ({ value: k, label: BOM_KIND_LABEL[k] })) },
        ]}
        columns={[
          { key: "code", label: "Code", type: "docnum" },
          { key: "finished", label: "Finished item", type: "strong" },
          { key: "name", label: "Name" },
          { key: "type", label: "Type", type: "status" },
          { key: "rev", label: "Rev" },
          { key: "components", label: "Components", type: "num" },
          { key: "cost", label: "Cost / unit", type: "money" },
          { key: "rates", label: "Rates" },
          { key: "batches", label: "Batches", type: "num" },
          { key: "status", label: "Status", type: "status" },
          { key: "lifecycle", label: "Approval", type: "status" },
          { key: "project", label: "Project" },
          { key: "updated", label: "Updated", type: "date" },
        ]} />
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-0.5 text-lg font-bold tabular-nums text-slate-900">{value}</div>
      {sub && <div className="text-[11px] text-slate-400">{sub}</div>}
    </div>
  );
}
