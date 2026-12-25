import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { PageHeader } from "@/components/ui";
import { ContractForm, type ContractFormValues } from "@/components/service/ContractForm";
import { isoDay } from "@/components/service/meta";
import { loadContract } from "@/server/api/serviceCalls";
import { customerOptions, productOptions } from "../../../_data";

export const dynamic = "force-dynamic";

export default async function EditContractPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("service-calls", "write");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const c = await loadContract(id);
  if (!c) notFound();
  if (c.status === "CANCELLED") {
    return (
      <div>
        <PageHeader title={`Edit ${c.number}`} />
        <div className="rounded-xl bg-white p-8 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">A cancelled contract cannot be changed.</p>
          <Link href={`/service-calls/contracts/${id}`} className="mt-4 inline-block text-sm font-medium text-indigo-700 hover:underline">Back to {c.number}</Link>
        </div>
      </div>
    );
  }
  const billed = Boolean(c.invoice && c.invoice.status !== "CANCELLED");
  const initial: ContractFormValues = {
    partyId: String(c.partyId),
    contractType: c.contractType,
    itemId: c.itemId ? String(c.itemId) : "",
    serialNo: c.serialNo ?? "",
    serialId: c.serialId ? String(c.serialId) : "",
    siteAddress: c.siteAddress ?? "",
    startDate: isoDay(c.startDate),
    endDate: isoDay(c.endDate),
    visitsIncluded: c.visitsIncluded === null ? "" : String(c.visitsIncluded),
    value: c.value === null ? "" : String(Number(c.value)),
    notes: c.notes ?? "",
  };
  const [parties, products] = await Promise.all([customerOptions([c.partyId]), productOptions(c.itemId ? [c.itemId] : [])]);
  return (
    <div>
      <PageHeader title={`Edit ${c.number}`} subtitle={c.party.name} />
      <ContractForm
        mode="edit" contractId={c.id} contractNumber={c.number} parties={parties} products={products} initial={initial}
        partyLocked={c.calls.length > 0} typeLocked={c.calls.some((x) => x.status !== "CANCELLED")}
        valueLocked={billed ? `Billed on ${c.invoice?.number} — cancel that invoice to change the value` : null}
      />
    </div>
  );
}
