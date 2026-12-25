import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { fmtMoney } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { PageHeader } from "@/components/ui";
import { Tile } from "@/components/quality/bits";
import { NcrDialog, type NcrPrefill } from "@/components/quality/NcrDialog";
import {
  NCR_DISPOSITIONS, NCR_DISPOSITION_LABELS, NCR_SOURCES, NCR_SOURCE_LABELS, NCR_STATUS_LABELS, ageDays,
  type NcrDispositionKey, type NcrSourceKey, type NcrStatusKey,
} from "@/lib/qualityTemplates";
import { inspectionView, ncrFormOptions, ncrPrefillFromView, ncrWhereForUser } from "@/server/api/qualityTemplates";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function NcrListPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("quality");
  const canWrite = can(user.role, "quality", "write");
  const sp = await searchParams;
  const where = await ncrWhereForUser(user);
  const rows = await prisma.qualityNcr.findMany({
    where, orderBy: { id: "desc" }, take: 1000,
    include: {
      item: { select: { code: true } }, party: { select: { name: true } }, owner: { select: { id: true, name: true } },
      qualityCheck: { select: { number: true } }, jobcard: { select: { number: true } },
    },
  });

  // ?create=1 (with ?checkId= / ?jobcardId= / ?itemId=) opens the dialog prefilled, e.g. from a failed QC or a jobcard.
  let prefill: NcrPrefill = {};
  const wantsCreate = canWrite && first(sp.create) === "1";
  if (wantsCreate) {
    const checkId = posInt(first(sp.checkId));
    if (checkId) {
      try {
        const view = await inspectionView(checkId, user);
        prefill = { ...ncrPrefillFromView(view), checkNumber: view.qc.number };
      } catch {
        prefill = {};
      }
    }
    const jobcardId = posInt(first(sp.jobcardId));
    const itemId = posInt(first(sp.itemId));
    if (jobcardId && !prefill.jobcardId) prefill.jobcardId = jobcardId;
    if (itemId && !prefill.itemId) prefill.itemId = itemId;
  }
  const options = canWrite ? await ncrFormOptions(user) : null;
  if (options && prefill.jobcardId && !options.jobcards.some((j) => j.value === prefill.jobcardId)) prefill.jobcardId = null;

  const now = new Date();
  const data = rows.map((n) => ({
    id: n.id,
    number: n.number,
    date: n.date,
    source: n.source ? NCR_SOURCE_LABELS[n.source as NcrSourceKey] ?? n.source : "—",
    sourceKey: n.source ?? "",
    item: n.item?.code ?? "—",
    party: n.party?.name ?? "—",
    ref: n.qualityCheck?.number ?? n.jobcard?.number ?? "—",
    qty: Number(n.qty),
    defect: n.defectType ?? "—",
    disposition: n.disposition ?? "UNDECIDED",
    dispositionLabel: n.disposition ? NCR_DISPOSITION_LABELS[n.disposition as NcrDispositionKey] : "Not decided",
    owner: n.owner?.name ?? "—",
    mine: n.ownerId === user.id ? "MINE" : "",
    age: n.status === "CLOSED" ? ageDays(n.date, n.closedAt ?? now) : ageDays(n.date, now),
    cost: n.costImpact === null ? 0 : Number(n.costImpact),
    status: n.status,
    statusLabel: NCR_STATUS_LABELS[n.status as NcrStatusKey],
    search: `${n.number} ${n.description} ${n.item?.code ?? ""} ${n.party?.name ?? ""} ${n.defectType ?? ""}`,
  }));
  const open = rows.filter((n) => n.status === "OPEN").length;
  const investigating = rows.filter((n) => n.status === "IN_PROGRESS").length;
  const openAges = data.filter((d) => d.status !== "CLOSED").map((d) => d.age);
  const avgAge = openAges.length ? Math.round(openAges.reduce((s, a) => s + a, 0) / openAges.length) : 0;
  const overdue = openAges.filter((a) => a > 30).length;
  const cost = data.reduce((s, d) => s + d.cost, 0);

  return (
    <div>
      <PageHeader title="Non-conformance reports" subtitle="Rejected lots, customer complaints and audit findings — disposition, root cause and corrective action"
        actions={options ? <NcrDialog prefill={prefill} options={options} me={user.id} openInitially={wantsCreate} /> : undefined} />
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="Open" value={open} sub="awaiting investigation" tone={open ? "red" : "slate"} />
        <Tile label="Investigation / CAPA" value={investigating} sub={overdue ? `${overdue} open for more than 30 days` : "none older than 30 days"} tone={overdue ? "amber" : "slate"} />
        <Tile label="Average age (open)" value={`${avgAge} d`} sub={`${openAges.length} not closed`} />
        <Tile label="Cost impact" value={fmtMoney(cost)} sub="all NCRs listed" />
      </div>
      <DataTable rows={data} searchKeys={["search"]} rowHrefPattern="/quality-templates/ncr/" exportName="ncrs"
        emptyText="No NCRs — raise one from a failed inspection or for a customer complaint."
        filters={[
          { key: "status", label: "Status", options: [{ value: "OPEN", label: "Open" }, { value: "IN_PROGRESS", label: "Investigation / CAPA" }, { value: "CLOSED", label: "Closed" }] },
          { key: "sourceKey", label: "Source", options: NCR_SOURCES.map((s) => ({ value: s, label: NCR_SOURCE_LABELS[s] })) },
          { key: "disposition", label: "Disposition", options: [...NCR_DISPOSITIONS.map((d) => ({ value: d, label: NCR_DISPOSITION_LABELS[d] })), { value: "UNDECIDED", label: "Not decided" }] },
          { key: "mine", label: "Owner", options: [{ value: "MINE", label: "Owned by me" }] },
        ]}
        dateRangeKey="date"
        columns={[
          { key: "number", label: "NCR", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "source", label: "Source" },
          { key: "item", label: "Item", type: "strong" },
          { key: "party", label: "Party" },
          { key: "ref", label: "QC / jobcard" },
          { key: "qty", label: "Qty", type: "qty" },
          { key: "defect", label: "Defect" },
          { key: "disposition", label: "Disposition", type: "status", exportKey: "dispositionLabel" },
          { key: "owner", label: "Owner" },
          { key: "age", label: "Age (d)", type: "num" },
          { key: "status", label: "Status", type: "status", exportKey: "statusLabel" },
        ]} />
    </div>
  );
}
