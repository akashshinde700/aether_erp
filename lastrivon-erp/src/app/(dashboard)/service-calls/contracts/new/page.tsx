import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { ContractForm, type ContractFormValues } from "@/components/service/ContractForm";
import { CONTRACT_TYPE_KEYS, defaultContractEnd } from "@/components/service/meta";
import { customerOptions, one, productOptions } from "../../_data";

export const dynamic = "force-dynamic";

/** New AMC / CAMC / warranty contract. Prefill: ?partyId= ?itemId= ?serialNo= ?serialId= ?contractType= */
export default async function NewContractPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("service-calls", "write");
  const sp = await searchParams;
  const serialId = posInt(one(sp.serialId) ?? "");
  const serial = serialId
    ? await prisma.serialNumber.findUnique({ where: { id: serialId }, select: { id: true, serialNo: true, itemId: true, partyId: true } })
    : null;
  const partyId = posInt(one(sp.partyId) ?? "") ?? serial?.partyId ?? null;
  const itemId = serial?.itemId ?? posInt(one(sp.itemId) ?? "") ?? null;
  const rawType = one(sp.contractType) ?? "";
  const start = todayISO();
  const initial: ContractFormValues = {
    partyId: partyId ? String(partyId) : "",
    contractType: (CONTRACT_TYPE_KEYS as readonly string[]).includes(rawType) ? rawType : "AMC",
    itemId: itemId ? String(itemId) : "",
    serialNo: serial?.serialNo ?? one(sp.serialNo) ?? "",
    serialId: serial ? String(serial.id) : "",
    siteAddress: "",
    startDate: start,
    endDate: defaultContractEnd(start),
    visitsIncluded: "4",
    value: "",
    notes: "",
  };
  const [parties, products] = await Promise.all([customerOptions(partyId ? [partyId] : []), productOptions(itemId ? [itemId] : [])]);
  return (
    <div>
      <PageHeader title="New service contract" subtitle="AMC covers visits and labour; comprehensive AMC and warranty also cover spares." />
      <ContractForm mode="create" parties={parties} products={products} initial={initial} />
    </div>
  );
}
