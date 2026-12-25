import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { getControls } from "@/lib/controls";
import { paramId, pickPrefillParty } from "@/components/party/prefill";
import { billableGrnLines, canOverrideMatch, headerBillableGrns } from "@/server/api/apMatch";
import type { BillableGrnLine } from "@/lib/vendorBill";
import { VendorBillForm } from "./VendorBillForm";

export const dynamic = "force-dynamic";

/**
 * New vendor bill. `?partyId=` (Party 360) preselects an active supplier; `?grnId=` (GRN page, the
 * three-way-match report) opens GRN-line matching with that GRN's remaining unbilled quantities.
 */
export default async function NewVendorBillPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("vendor-bills", "write");
  const sp = await searchParams;
  const [suppliers, grns, projects, controls, canOverride] = await Promise.all([
    prisma.party.findMany({ where: { type: { in: ["SUPPLIER", "BOTH"] }, isActive: true }, orderBy: { name: "asc" } }),
    headerBillableGrns(prisma, { take: 60 }),
    prisma.project.findMany({ where: { status: { in: ["PLANNING", "ACTIVE"] } }, orderBy: { id: "desc" }, take: 200, select: { id: true, code: true, name: true } }),
    getControls(),
    canOverrideMatch(user),
  ]);

  let notice: string | null = null;
  let grnPrefill: { id: number; partyId: number } | null = null;
  let initialLines: BillableGrnLine[] | null = null;
  const grnParam = paramId(sp.grnId);
  if (grnParam) {
    const g = await prisma.gRN.findUnique({ where: { id: grnParam }, select: { id: true, number: true, status: true, partyId: true } });
    if (!g) notice = "The GRN to bill was not found.";
    else if (g.status !== "ACCEPTED") notice = `${g.number} is ${g.status.toLowerCase()} — only accepted GRNs can be billed.`;
    else if (!suppliers.some((s) => s.id === g.partyId)) notice = `The supplier of ${g.number} is inactive — reactivate it before booking its bill.`;
    else {
      initialLines = await billableGrnLines(prisma, { partyId: g.partyId });
      grnPrefill = { id: g.id, partyId: g.partyId };
      if (!initialLines.some((l) => l.grnId === g.id)) {
        notice = `${g.number} has nothing left to bill line by line (it is fully billed, or billed as a whole on one bill).`;
      }
    }
  }
  const party = grnPrefill ? suppliers.find((s) => s.id === grnPrefill.partyId) ?? null : pickPrefillParty(sp.partyId, suppliers, "supplier");
  // The newest open GRNs of every supplier, plus the preselected supplier's own (older ones included).
  const grnOptions = party
    ? [...new Map([...grns, ...(await headerBillableGrns(prisma, { partyId: party.id, take: 60 }))].map((g) => [g.id, g])).values()]
      .sort((a, b) => b.id - a.id)
    : grns;

  return (
    <VendorBillForm
      key={`${party?.id ?? "new"}-${grnPrefill?.id ?? ""}`}
      suppliers={suppliers.map((s) => ({ id: s.id, name: s.name, creditDays: s.creditDays ?? null }))}
      grns={grnOptions}
      projects={projects}
      controls={{ enforceThreeWayMatch: controls.enforceThreeWayMatch, matchRateTolerancePct: controls.matchRateTolerancePct }}
      canOverride={canOverride}
      initialPartyId={party?.id ?? null}
      initialGrnId={grnPrefill?.id ?? null}
      initialLines={initialLines}
      notice={notice}
      backHref={party && !grnPrefill && can(user.role, "parties", "read") ? `/parties/${party.id}` : "/vendor-bills"}
    />
  );
}
