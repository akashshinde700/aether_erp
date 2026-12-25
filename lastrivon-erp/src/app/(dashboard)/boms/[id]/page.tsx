import Link from "next/link";
import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { openableHrefs } from "@/lib/openableLinks";
import { Badge, LinkButton, PageHeader } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { fmtDate, fmtDateTime, fmtMoney, fmtQty } from "@/lib/format";
import { computeBomCosts, explodeBom, itemAvailability, planBom, type BomPlan, type BomRateSource } from "@/lib/bom";
import { bomPermissions, revisionChain, type BomRevisionRow } from "@/server/api/boms";
import { AuditHistory } from "@/components/AuditHistory";
import { BomExplosion } from "@/components/BomExplosion";
import { BomActions } from "@/components/bom/BomActions";
import { BomPlanner } from "@/components/bom/BomPlanner";
import { ITEM_TYPE_LABEL } from "@/components/bom/types";
import { BOM_KIND_LABEL, BOM_STEPS, bomStatusLabel, bomStepIndex, isBomPickable, isBomUnapproved, type BomKindKey } from "@/components/bom/lifecycle";

export const dynamic = "force-dynamic";

const RATE_LABEL: Record<BomRateSource, string> = {
  LINE: "BOM rate",
  SUB_BOM: "sub-BOM cost",
  STANDARD: "standard cost",
  PURCHASE: "purchase rate",
  NONE: "no rate",
};

export default async function BomDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("boms");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const b = await prisma.bom.findUnique({
    where: { id: recordId },
    include: {
      finishedItem: { include: { uom: { select: { code: true } } } },
      items: {
        include: {
          item: { select: { id: true, code: true, name: true, type: true, uom: { select: { code: true } } } },
          uom: { select: { code: true } },
          vendor: { select: { id: true, name: true } },
        },
        orderBy: [{ sequence: "asc" }, { id: "asc" }],
      },
      project: { select: { id: true, code: true, name: true, status: true } },
      supersedes: { select: { id: true, code: true, revision: true, status: true } },
      supersededBy: { select: { id: true, code: true, revision: true, status: true } },
      _count: { select: { batches: true, issueSlips: true } },
    },
  });
  if (!b) notFound();

  const canStock = can(user.role, "stock", "read");
  const canWrite = can(user.role, "boms", "write");
  const canRouting = can(user.role, "routing", "read");
  const canProjects = can(user.role, "pm", "read");
  const openRevision = b.supersededBy && isBomUnapproved(b.supersededBy.status) ? { id: b.supersededBy.id, code: b.supersededBy.code } : null;
  const componentIds = [...new Set(b.items.map((l) => l.itemId))];
  const peopleIds = [b.submittedById, b.approvedById].filter((v): v is number => typeof v === "number");
  const [perms, chain, people] = await Promise.all([
    bomPermissions({ status: b.status, isActive: b.isActive, submittedById: b.submittedById, hasOpenRevision: !!b.supersededBy }, user),
    b.supersedesId || b.supersededBy ? revisionChain(b.id) : Promise.resolve([] as BomRevisionRow[]),
    peopleIds.length ? prisma.user.findMany({ where: { id: { in: peopleIds } }, select: { id: true, name: true, email: true } }) : Promise.resolve([]),
  ]);
  const personName = (id: number | null) => {
    const u = id ? people.find((x) => x.id === id) : undefined;
    return u ? u.name || u.email : "-";
  };
  const step = bomStepIndex(b.status);
  const [costs, avail, parents, componentUse, subBoms, alternates, batches] = await Promise.all([
    computeBomCosts(),
    canStock ? itemAvailability([...componentIds, b.finishedItemId]) : Promise.resolve(null),
    prisma.bomItem.findMany({
      where: { itemId: b.finishedItemId },
      select: { qty: true, bom: { select: { id: true, code: true, name: true, isActive: true, finishedItem: { select: { code: true, name: true } } } } },
      orderBy: { bomId: "asc" },
    }),
    prisma.bomItem.findMany({
      where: { itemId: { in: componentIds }, bomId: { not: b.id } },
      select: { itemId: true, bom: { select: { id: true, code: true, isActive: true } } },
      orderBy: { bomId: "asc" },
    }),
    // Sub-BOMs resolve in this BOM's partition: its project's BOM first, then the standard one.
    prisma.bom.findMany({
      where: { finishedItemId: { in: componentIds }, isActive: true, OR: [{ projectId: null }, ...(b.projectId ? [{ projectId: b.projectId }] : [])] },
      select: { id: true, code: true, finishedItemId: true, projectId: true },
      orderBy: { id: "asc" },
    }),
    prisma.bom.findMany({
      where: { finishedItemId: b.finishedItemId, id: { not: b.id } },
      select: { id: true, code: true, revision: true, isActive: true, status: true, project: { select: { code: true } } },
      orderBy: { id: "asc" },
    }),
    prisma.productionBatch.findMany({
      where: { bomId: b.id },
      orderBy: { id: "desc" },
      take: 6,
      select: { id: true, number: true, date: true, status: true, qtyPlanned: true, qtyProduced: true },
    }),
  ]);
  // A batch links only when the viewer can open it: production read and the batch's work-order row scope.
  const openBatches = await openableHrefs(user, batches.map((pb) => `/production/${pb.id}`));
  const cost = costs.get(b.id);
  const lineCost = new Map((cost?.lines ?? []).map((l) => [l.bomItemId, l]));
  const subByItem = new Map<number, { id: number; code: string }>();
  for (const s of subBoms) if (b.projectId && s.projectId === b.projectId && !subByItem.has(s.finishedItemId)) subByItem.set(s.finishedItemId, s);
  for (const s of subBoms) if (s.projectId === null && !subByItem.has(s.finishedItemId)) subByItem.set(s.finishedItemId, s);
  const useByItem = new Map<number, { id: number; code: string; isActive: boolean }[]>();
  for (const u of componentUse) {
    const list = useByItem.get(u.itemId) ?? [];
    if (!list.some((x) => x.id === u.bom.id)) list.push(u.bom);
    useByItem.set(u.itemId, list);
  }

  let plan: BomPlan | null = null;
  let planError = "";
  try {
    plan = await planBom(b.id, 1, { includeStock: canStock });
  } catch (error) {
    planError = error instanceof Error ? error.message : "Planning failed";
  }
  let explosion: Awaited<ReturnType<typeof explodeBom>> | null = null;
  let explosionError = "";
  try {
    explosion = await explodeBom(b.id, 1);
  } catch (error) {
    explosionError = error instanceof Error ? error.message : "BOM explosion failed";
  }
  const fgStock = avail?.get(b.finishedItemId);
  // Production batches and work orders are planned from approved BOMs only (the BOM pickers drop the rest).
  const planBlocked = isBomPickable(b.status)
    ? null
    : b.status === "SUPERSEDED"
      ? `${b.code} is superseded${b.supersededBy ? ` by ${b.supersededBy.code}` : ""} — plan production and work orders with the current revision.`
      : b.status === "UNDER_REVIEW"
        ? `${b.code} is under review — production and work orders use approved BOMs; plan them once it is approved.`
        : `${b.code} is ${bomStatusLabel(b.status).toLowerCase()} — production and work orders use approved BOMs; submit it and get it approved first.`;

  return (
    <div className="space-y-5">
      <PageHeader
        title={`BOM ${b.code} · ${b.name}`}
        subtitle={`Produces ${b.finishedItem.code} · ${b.finishedItem.name}`}
        actions={
          <div className="flex flex-wrap items-start justify-end gap-2">
            {canRouting && <LinkButton href={`/routings/${b.finishedItemId}?bomId=${b.id}`} label="Routing" variant="secondary" />}
            <BomActions bomId={b.id} code={b.code} isActive={b.isActive} canWrite={canWrite} perms={perms} revision={b.revision} openRevision={openRevision} />
          </div>
        }
      />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Badge status={b.status} label={bomStatusLabel(b.status)} />
          <Badge status={b.bomType} label={b.bomType === "KIT" ? "Kit" : "Manufacture"} />
          <Badge status={b.isActive ? "ACTIVE" : "INACTIVE"} label={b.isActive ? "Active BOM" : "Inactive / alternate"} />
          {b.kind === "PROJECT" && (
            <span className="rounded-full bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-700 ring-1 ring-inset ring-violet-200">
              {BOM_KIND_LABEL[b.kind as BomKindKey]} BOM{b.project ? ` · ${b.project.code}` : ""}
            </span>
          )}
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 ring-1 ring-inset ring-slate-200">Revision r{b.revision}</span>
          <span className="text-xs text-slate-500">Last updated {fmtDateTime(b.updatedAt)}</span>
          {cost && cost.missingRates > 0 && (
            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700 ring-1 ring-inset ring-amber-200">
              {cost.missingRates} line{cost.missingRates > 1 ? "s" : ""} without a rate
            </span>
          )}
        </div>
        <div className="mb-4 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200" data-testid="bom-lifecycle">
          <ol className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium" aria-label="BOM approval steps">
            {BOM_STEPS.map((s, i) => {
              const current = i === step;
              const rejectedHere = current && b.status === "REJECTED";
              const tone = rejectedHere
                ? "bg-rose-100 text-rose-700 ring-rose-200"
                : current
                  ? "bg-indigo-600 text-white ring-indigo-600"
                  : i < step
                    ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
                    : "bg-white text-slate-400 ring-slate-200";
              return (
                <li key={s.key} className="flex items-center gap-1.5" aria-current={current ? "step" : undefined}>
                  {i > 0 && <span className="text-slate-300">→</span>}
                  <span className={`rounded-full px-2 py-0.5 ring-1 ring-inset ${tone}`}>{rejectedHere ? "Rejected" : s.label}</span>
                </li>
              );
            })}
          </ol>
          <dl className="mt-2 grid gap-x-6 gap-y-1 text-xs text-slate-600 sm:grid-cols-2 lg:grid-cols-4">
            <div><dt className="inline text-slate-400">Submitted: </dt><dd className="inline">{b.submittedAt ? `${fmtDateTime(b.submittedAt)} · ${personName(b.submittedById)}` : "-"}</dd></div>
            <div><dt className="inline text-slate-400">Approved: </dt><dd className="inline">{b.approvedAt ? `${fmtDateTime(b.approvedAt)} · ${personName(b.approvedById)}` : "-"}</dd></div>
            <div><dt className="inline text-slate-400">Effective: </dt><dd className="inline">{b.effectiveFrom ? `${fmtDate(b.effectiveFrom)} → ${b.effectiveTo ? fmtDate(b.effectiveTo) : "open"}` : "-"}</dd></div>
            <div><dt className="inline text-slate-400">Standard cost / unit: </dt><dd className="inline">{b.standardCostPerUnit !== null && Number(b.standardCostPerUnit) > 0 ? `${fmtMoney(Number(b.standardCostPerUnit))} (frozen at approval)` : "none frozen — costing uses the live roll-up"}</dd></div>
          </dl>
          {b.status === "REJECTED" && b.rejectReason && (
            <p className="mt-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">Sent back: {b.rejectReason}</p>
          )}
          {perms.readOnlyReason && (
            <p className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">{perms.readOnlyReason}</p>
          )}
          {b.supersededBy && (
            <p className="mt-2 text-xs text-slate-600">
              {b.status === "SUPERSEDED" ? "Replaced by " : "Revision in progress: "}
              <Link href={`/boms/${b.supersededBy.id}`} className="font-medium text-indigo-700 hover:underline">{b.supersededBy.code}</Link> (r{b.supersededBy.revision}, {bomStatusLabel(b.supersededBy.status).toLowerCase()})
            </p>
          )}
          {chain.length > 1 && (
            <div className="mt-2 text-xs">
              <span className="text-slate-400">Revision chain: </span>
              {chain.map((r, i) => (
                <span key={r.id}>
                  {i > 0 && <span className="text-slate-300"> → </span>}
                  {r.id === b.id ? (
                    <span className="font-semibold text-slate-800">{r.code} · r{r.revision} · {bomStatusLabel(r.status)}</span>
                  ) : (
                    <Link href={`/boms/${r.id}`} className="text-indigo-700 hover:underline">{r.code} · r{r.revision} · {bomStatusLabel(r.status)}</Link>
                  )}
                </span>
              ))}
            </div>
          )}
        </div>
        <DetailGrid items={[
          { label: "Finished item", value: <Link href={`/items/${b.finishedItem.id}`} className="text-indigo-700 hover:underline">{b.finishedItem.code} · {b.finishedItem.name}</Link> },
          { label: "Unit", value: b.finishedItem.uom?.code ?? "-" },
          {
            label: "Project",
            value: b.project
              ? canProjects
                ? <Link href={`/pm/projects/${b.project.id}`} className="text-indigo-700 hover:underline">{b.project.code} · {b.project.name}</Link>
                : `${b.project.code} · ${b.project.name}`
              : "Standard BOM (all projects)",
          },
          { label: "Material cost / unit", value: <span className="text-indigo-700">{fmtMoney(cost?.perUnit ?? 0)}</span> },
          { label: "Components", value: b.items.length },
          { label: "Production batches", value: b._count.batches },
          { label: "Issue slips", value: b._count.issueSlips },
          { label: "Created", value: fmtDate(b.createdAt) },
          ...(canStock ? [{ label: "Finished stock", value: fgStock ? `${fmtQty(fgStock.onHand)} ${b.finishedItem.uom?.code ?? ""}` : "-" }] : []),
          { label: "Notes", value: b.notes ?? "-" },
        ]} />

        <div className="mt-5 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full min-w-[1000px] border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Component</th>
                <th className="px-3 py-2">Size</th>
                <th className="px-3 py-2">UOM</th>
                <th className="px-3 py-2 text-right">Qty / unit</th>
                <th className="px-3 py-2 text-right">Scrap</th>
                <th className="px-3 py-2">Make</th>
                <th className="px-3 py-2">Vendor</th>
                <th className="px-3 py-2 text-right">Rate</th>
                <th className="px-3 py-2 text-right">Cost / unit</th>
                {canStock && <th className="px-3 py-2 text-right" title="Free stock (available to promise) = stock in usable stores − held lots − open reservations and open production (WIP, QC-hold and rejected stores excluded)">Q-Avail</th>}
                <th className="px-3 py-2">Also used in</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {b.items.length === 0 && <tr><td colSpan={12} className="px-3 py-6 text-center text-sm text-slate-400">No components.</td></tr>}
              {b.items.map((l, i) => {
                const c = lineCost.get(l.id);
                const sub = subByItem.get(l.itemId);
                const a = avail?.get(l.itemId);
                const others = useByItem.get(l.itemId) ?? [];
                return (
                  <tr key={l.id} className="align-top hover:bg-slate-50/60">
                    <td className="px-3 py-2 text-xs tabular-nums text-slate-400">{i + 1}</td>
                    <td className="px-3 py-2">
                      <div className="font-semibold text-slate-800">{l.item.code}</div>
                      <div className="text-xs text-slate-500">{l.item.name} · {ITEM_TYPE_LABEL[l.item.type] ?? l.item.type}</div>
                      {sub && <Link href={`/boms/${sub.id}`} className="mt-0.5 inline-block text-[11px] text-indigo-600 hover:underline">Sub-assembly · {sub.code}</Link>}
                      {l.remarks && <div className="mt-0.5 text-[11px] text-slate-400">{l.remarks}</div>}
                    </td>
                    <td className="px-3 py-2 text-slate-700">{l.size ?? "-"}</td>
                    <td className="px-3 py-2 text-slate-700">{l.uom?.code ?? l.item.uom?.code ?? "-"}</td>
                    <td className="px-3 py-2 text-right font-semibold tabular-nums text-slate-800">{fmtQty(Number(l.qty))}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-600">{Number(l.scrapPct) ? `${fmtQty(Number(l.scrapPct))}%` : "—"}</td>
                    <td className="px-3 py-2 text-slate-700">{l.make ?? "-"}</td>
                    <td className="px-3 py-2 text-slate-700">{l.vendor ? <Link href={`/parties/${l.vendor.id}`} className="hover:underline">{l.vendor.name}</Link> : "-"}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                      {c && c.rateSource !== "NONE" ? fmtMoney(c.unitRate) : "—"}
                      <div className="text-[10px] text-slate-400">{c ? RATE_LABEL[c.rateSource] : ""}</div>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-800">{fmtMoney(c?.cost ?? 0)}</td>
                    {canStock && (
                      <td className="px-3 py-2 text-right tabular-nums" title={a ? `On hand ${fmtQty(a.onHand)} − reserved ${fmtQty(a.reserved)} · on order ${fmtQty(a.onOrder)}` : undefined}>
                        <span className={a && a.free > 0 ? "text-emerald-700" : "text-rose-600"}>{fmtQty(a?.free ?? 0)}</span>
                        {a && a.onOrder > 0 && <div className="text-[10px] text-slate-400">+{fmtQty(a.onOrder)} on order</div>}
                      </td>
                    )}
                    <td className="px-3 py-2 text-xs">
                      {others.length === 0 ? <span className="text-slate-400">only here</span> : others.slice(0, 4).map((o, k) => (
                        <span key={o.id}>{k ? ", " : ""}<Link href={`/boms/${o.id}`} className={o.isActive ? "text-indigo-700 hover:underline" : "text-slate-400 hover:underline"}>{o.code}</Link></span>
                      ))}
                      {others.length > 4 && <span className="text-slate-400"> +{others.length - 4} more</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {b.items.length > 0 && (
              <tfoot>
                <tr className="bg-slate-50 text-sm">
                  <td colSpan={9} className="px-3 py-2 text-right font-semibold text-slate-600">Material cost per {b.finishedItem.uom?.code ?? "unit"}</td>
                  <td className="px-3 py-2 text-right font-bold tabular-nums text-indigo-700">{fmtMoney(cost?.perUnit ?? 0)}</td>
                  <td colSpan={canStock ? 2 : 1} />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      <BomPlanner
        bomId={b.id}
        finishedItemId={b.finishedItemId}
        initialPlan={plan}
        initialError={planError}
        canRequisition={can(user.role, "requisitions", "write")}
        canProduction={can(user.role, "production", "write")}
        canJobcard={can(user.role, "jobcards", "write") && user.role !== "DEPARTMENT_HEAD"}
        blockedReason={planBlocked}
      />

      {explosion ? <BomExplosion bomId={b.id} initialData={explosion} canPlan={!planBlocked && can(user.role, "production", "write")} /> : (
        <p className="rounded-xl bg-rose-50 p-4 text-sm text-rose-700 ring-1 ring-rose-200">{explosionError}</p>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h2 className="text-sm font-semibold text-slate-900">Where used</h2>
          <p className="mt-0.5 text-xs text-slate-500">BOMs that use {b.finishedItem.code} as a component.</p>
          {parents.length === 0 ? <p className="mt-3 text-sm text-slate-400">Not used in any other BOM.</p> : (
            <ul className="mt-3 divide-y divide-slate-100 text-sm">
              {parents.map((p) => (
                <li key={p.bom.id} className="flex items-center justify-between gap-3 py-2">
                  <Link href={`/boms/${p.bom.id}`} className="font-medium text-indigo-700 hover:underline">{p.bom.code}</Link>
                  <span className="min-w-0 flex-1 truncate text-slate-600">{p.bom.finishedItem.code} · {p.bom.finishedItem.name}</span>
                  <span className="tabular-nums text-slate-700">× {fmtQty(Number(p.qty))}</span>
                  <Badge status={p.bom.isActive ? "ACTIVE" : "INACTIVE"} />
                </li>
              ))}
            </ul>
          )}
          <h3 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-500">Other BOMs for this item</h3>
          {alternates.length === 0 ? <p className="mt-2 text-sm text-slate-400">None — this is the only BOM for {b.finishedItem.code}.</p> : (
            <ul className="mt-2 flex flex-wrap gap-2 text-sm">
              {alternates.map((a) => (
                <li key={a.id}>
                  <Link href={`/boms/${a.id}`} className={`rounded-md px-2 py-1 ring-1 ${a.isActive ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : "bg-slate-50 text-slate-600 ring-slate-200"}`}>
                    {a.code} · r{a.revision}{a.project ? ` · ${a.project.code}` : ""}{a.status !== "APPROVED" ? ` · ${bomStatusLabel(a.status).toLowerCase()}` : ""}{a.isActive ? " · active" : ""}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h2 className="text-sm font-semibold text-slate-900">Recent production</h2>
          {batches.length === 0 ? <p className="mt-3 text-sm text-slate-400">No production batches use this BOM yet.</p> : (
            <ul className="mt-3 divide-y divide-slate-100 text-sm">
              {batches.map((pb) => (
                <li key={pb.id} className="flex items-center justify-between gap-3 py-2">
                  {openBatches.has(`/production/${pb.id}`)
                    ? <Link href={`/production/${pb.id}`} className="font-medium text-indigo-700 hover:underline">{pb.number}</Link>
                    : <span className="font-medium text-slate-700">{pb.number}</span>}
                  <span className="text-slate-500">{fmtDate(pb.date)}</span>
                  <span className="tabular-nums text-slate-700">{fmtQty(Number(pb.qtyProduced))} / {fmtQty(Number(pb.qtyPlanned))}</span>
                  <Badge status={pb.status} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <AuditHistory entity="Bom" id={b.id} />
    </div>
  );
}
