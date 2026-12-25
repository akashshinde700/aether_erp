import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { PageHeader } from "@/components/ui";
import { ServiceCallForm, type CallFormValues } from "@/components/service/ServiceCallForm";
import { CALL_TYPE_KEYS, isPriority, isoDay, istLocalInput } from "@/components/service/meta";
import { todayISO } from "@/lib/format";
import { serviceEngineers } from "@/server/api/serviceCalls";
import { customerOptions, one, productOptions } from "../_data";

export const dynamic = "force-dynamic";

/** Log a service call. Prefill: ?partyId= ?itemId= ?serialNo= ?serialId= ?contractId= ?callType= ?priority= */
export default async function NewServiceCallPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("service-calls", "write");
  const sp = await searchParams;
  const contractId = posInt(one(sp.contractId) ?? "");
  const serialId = posInt(one(sp.serialId) ?? "");
  const [contract, serial] = await Promise.all([
    contractId
      ? prisma.serviceContract.findUnique({ where: { id: contractId }, select: { id: true, partyId: true, itemId: true, serialNo: true, serialId: true, contractType: true, siteAddress: true, status: true, startDate: true, endDate: true } })
      : Promise.resolve(null),
    serialId
      ? prisma.serialNumber.findUnique({ where: { id: serialId }, select: { id: true, serialNo: true, itemId: true, partyId: true } })
      : Promise.resolve(null),
  ]);
  const partyId = contract?.partyId ?? posInt(one(sp.partyId) ?? "") ?? serial?.partyId ?? null;
  const itemId = contract?.itemId ?? serial?.itemId ?? posInt(one(sp.itemId) ?? "") ?? null;
  const rawType = one(sp.callType) ?? "";
  const callType = (CALL_TYPE_KEYS as readonly string[]).includes(rawType)
    ? rawType
    : contract ? (contract.contractType === "WARRANTY" ? "WARRANTY" : "AMC_VISIT") : "BREAKDOWN";
  const rawPriority = one(sp.priority) ?? "";
  const nowLocal = istLocalInput(new Date());
  // Preselect the contract only while it runs (an upcoming renewal would be refused on save).
  const today = todayISO();
  const running = Boolean(contract && contract.status === "ACTIVE" && isoDay(contract.startDate) <= today && today <= isoDay(contract.endDate));

  const initial: CallFormValues = {
    partyId: partyId ? String(partyId) : "",
    contactName: "",
    contactPhone: "",
    siteAddress: contract?.siteAddress ?? "",
    source: "PHONE",
    itemId: itemId ? String(itemId) : "",
    serialNo: contract?.serialNo ?? serial?.serialNo ?? one(sp.serialNo) ?? "",
    serialId: contract?.serialId ? String(contract.serialId) : serial ? String(serial.id) : "",
    contractId: contract && running ? String(contract.id) : "",
    callType,
    priority: isPriority(rawPriority) ? rawPriority : "MEDIUM",
    issue: "",
    openedAt: nowLocal,
    assignedToId: "",
    isChargeable: null,
    serviceCharge: "",
  };

  const [parties, products, engineers] = await Promise.all([
    customerOptions(partyId ? [partyId] : []),
    productOptions(itemId ? [itemId] : []),
    serviceEngineers(),
  ]);

  return (
    <div>
      <PageHeader title="New service call" subtitle="Log the customer's problem; cover, SLA and the engineer's notification follow automatically." />
      <ServiceCallForm
        mode="create" parties={parties} products={products} engineers={engineers} initial={initial}
        canSetCharges={can(user.role, "service-calls", "write")} nowLocal={nowLocal}
      />
    </div>
  );
}
