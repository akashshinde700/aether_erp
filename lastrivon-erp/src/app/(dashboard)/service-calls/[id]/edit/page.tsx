import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { PageHeader } from "@/components/ui";
import { ServiceCallForm, type CallFormValues } from "@/components/service/ServiceCallForm";
import { callActionBlocker, callStatusLabel, istLocalInput } from "@/components/service/meta";
import { callStateOf, loadServiceCall, serviceEngineers } from "@/server/api/serviceCalls";
import { customerOptions, productOptions } from "../../_data";

export const dynamic = "force-dynamic";

export default async function EditServiceCallPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("service-calls", "write");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const call = await loadServiceCall(id);
  if (!call) notFound();
  const state = callStateOf(call);
  const blocked = callActionBlocker("edit", state);
  if (blocked) {
    return (
      <div>
        <PageHeader title={`Edit ${call.number}`} />
        <div className="rounded-xl bg-white p-8 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">{blocked}</p>
          <p className="mt-1 text-sm text-slate-500">The call is {callStatusLabel(call.status).toLowerCase()}; reopen it to make changes.</p>
          <Link href={`/service-calls/${id}`} className="mt-4 inline-block text-sm font-medium text-indigo-700 hover:underline">Back to {call.number}</Link>
        </div>
      </div>
    );
  }
  const partyLocked = !["OPEN", "ASSIGNED"].includes(call.status) || state.issuedSpares > 0 || state.billed;
  const initial: CallFormValues = {
    partyId: String(call.partyId),
    contactName: call.contactName ?? "",
    contactPhone: call.contactPhone ?? "",
    siteAddress: call.siteAddress ?? "",
    source: call.source ?? "",
    itemId: call.itemId ? String(call.itemId) : "",
    serialNo: call.serialNo ?? "",
    serialId: call.serialId ? String(call.serialId) : "",
    contractId: call.contractId ? String(call.contractId) : "",
    callType: call.callType,
    priority: call.priority,
    issue: call.issue,
    openedAt: istLocalInput(call.openedAt),
    assignedToId: call.assignedToId ? String(call.assignedToId) : "",
    isChargeable: call.isChargeable,
    serviceCharge: Number(call.serviceCharge) ? String(Number(call.serviceCharge)) : "",
  };
  const [parties, products, engineers] = await Promise.all([
    customerOptions([call.partyId]),
    productOptions(call.itemId ? [call.itemId] : []),
    serviceEngineers(),
  ]);
  return (
    <div>
      <PageHeader title={`Edit ${call.number}`} subtitle={`${call.party.name} · logged ${call.openedAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })}`} />
      <ServiceCallForm
        mode="edit" callId={call.id} callNumber={call.number} parties={parties} products={products} engineers={engineers} initial={initial}
        canSetCharges partyLocked={partyLocked}
        chargesLocked={state.billed ? `Billed on ${call.invoice?.number} — cancel that invoice to change the charges.` : null}
        nowLocal={istLocalInput(new Date())}
      />
    </div>
  );
}
