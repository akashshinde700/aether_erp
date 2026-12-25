import { redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { grnQcStatuses, type GrnQcStatus } from "@/lib/qcGate";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** This list's URL with some params replaced (string) or removed (null); the rest are kept. */
function listHref(sp: Search, patch: Record<string, string | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (k in patch || v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) qs.append(k, one);
  }
  for (const [k, v] of Object.entries(patch)) if (v !== null) qs.set(k, v);
  const s = qs.toString();
  return s ? `/grn?${s}` : "/grn";
}

/** A received GRN waits for its acceptance inspection (QC) until it is accepted or rejected. */
const GRN_STATUSES = [
  { value: "PENDING", label: "Pending QC" },
  { value: "ACCEPTED", label: "Accepted" },
  { value: "REJECTED", label: "Rejected" },
  { value: "CANCELLED", label: "Cancelled" },
];

/** `?qc=` as dashboards word it ("GRNs pending QC") → the GRN status it means. */
const QC_STATUS: Record<string, string> = {
  PENDING: "PENDING", OPEN: "PENDING",
  ACCEPTED: "ACCEPTED", PASS: "ACCEPTED", PASSED: "ACCEPTED",
  REJECTED: "REJECTED", FAIL: "REJECTED", FAILED: "REJECTED",
};

/** Inward QC summary of a pending GRN (shown whether or not the gate is on). */
function qcLabel(status: string, qc: GrnQcStatus | undefined): string {
  if (status !== "PENDING") return "-";
  const lines = (qc?.lines ?? []).filter((l) => l.qcRequired);
  if (!lines.length) return "Not required";
  if (lines.some((l) => l.state === "UNDER_INSPECTION")) return "Under inspection";
  if (lines.some((l) => l.state === "PENDING" || l.state === "MISSING")) return "Awaiting QC";
  return lines.some((l) => l.state === "FAIL") ? "QC done · rejections" : "QC passed";
}

export default async function GrnPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("grn");
  const sp = await searchParams;
  // Links may say ?qc=PENDING or ?status=pending; the Status filter reads the canonical
  // ?status=PENDING. An explicit status wins over qc; unknown values are ignored. (?qc= is only this
  // alias: the Inward QC column is found through the search box, not a second ?qc= filter.)
  const rawStatus = (first(sp.status) ?? "").trim();
  const wanted = rawStatus ? rawStatus.toUpperCase() : QC_STATUS[(first(sp.qc) ?? "").trim().toUpperCase()];
  const canonical = GRN_STATUSES.find((s) => s.value === wanted)?.value;
  if (canonical && (canonical !== rawStatus || sp.qc !== undefined)) redirect(listHref(sp, { qc: null, status: canonical }));

  const rows = await prisma.gRN.findMany({ orderBy: { id: "desc" }, include: { party: true, po: true, lines: true } });
  const qc = await grnQcStatuses(rows.filter((g) => g.status === "PENDING").map((g) => g.id), prisma, { gateOn: true });
  const data = rows.map((g) => ({
    id: g.id, number: g.number, date: g.date, party: g.party.name, po: g.po?.number ?? "-", supplierDoc: g.supplierDocNo ?? "-", lines: g.lines.length,
    value: Math.round(g.lines.reduce((s, l) => s + Number(l.qty) * Number(l.rate ?? 0), 0) * 100) / 100,
    qc: qcLabel(g.status, qc.get(g.id)), status: g.status,
  }));
  return (
    <div>
      <PageHeader title="Goods Receipts (GRN)" subtitle="Only an accepted GRN brings stock IN — with a purchase journal"
        actions={<div className="flex flex-wrap gap-2">
          <LinkButton href="/grn/pending-qc" label="Pending QC" variant="secondary" />
          <LinkButton href="/grn/rejections" label="Rejections" variant="secondary" />
          {can(user.role, "grn", "write") && <LinkButton href="/grn/new" label="New GRN" />}
        </div>} />
      <DataTable rows={data} searchKeys={["number", "party", "supplierDoc", "po", "qc"]} rowHrefPattern="/grn/" exportName="grn" dateRangeKey="date"
        emptyText="No goods receipts yet." emptyAction={can(user.role, "grn", "write") ? { href: "/grn/new", label: "New GRN" } : undefined}
        filters={[{ key: "status", label: "Status", options: GRN_STATUSES }]}
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "party", label: "Supplier" },
          { key: "po", label: "Against PO" },
          { key: "supplierDoc", label: "Supplier doc" },
          { key: "lines", label: "Lines" },
          { key: "value", label: "Value", type: "money" },
          { key: "qc", label: "Inward QC" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
