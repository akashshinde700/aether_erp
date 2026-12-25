import Link from "next/link";
import { CircleAlert, CircleCheck, Truck } from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { EWB_DISPLAY } from "@/lib/ewayBill";
import { Badge, Card } from "@/components/ui";
import { ewbPanelData } from "@/server/api/ewayBills";

/**
 * E-way bill status of an invoice, dispatch or delivery challan, for its detail page: whether one is
 * needed, the bills that cover its goods (including a bill on the linked invoice or on the invoice's
 * dispatch lots), and a link to prepare one. Renders nothing without e-way bill access.
 */
export async function EwbPanel({ refType, refId, user }: { refType: "INVOICE" | "DISPATCH" | "DLC"; refId: number; user: SessionUser }) {
  if (!can(user.role, "eway-bills", "read")) return null;
  const data = await ewbPanelData(refType, refId);
  const canWrite = can(user.role, "eway-bills", "write");
  const action = data.createHref && canWrite ? (
    <Link href={data.createHref} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700">
      <Truck className="h-3.5 w-3.5" aria-hidden="true" /> Prepare e-way bill
    </Link>
  ) : undefined;
  return (
    <Card title="E-way bill" actions={action}>
      {data.requirement && (
        <p className={`flex gap-2 text-sm ${data.requirement.required ? "text-slate-800" : "text-slate-600"}`}>
          {data.requirement.required
            ? <CircleAlert className={`mt-0.5 h-4 w-4 shrink-0 ${data.active ? "text-emerald-600" : "text-amber-600"}`} aria-hidden="true" />
            : <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />}
          <span>{data.requirement.message}</span>
        </p>
      )}
      {data.blocked && <p className="mt-2 text-xs text-slate-500">{data.blocked}</p>}
      {data.manualNo && (
        <p className="mt-2 text-xs text-slate-600">
          E-way bill no. <span className="font-mono font-semibold">{data.manualNo}</span> is typed on this document; prepare it here to track its validity, vehicle changes and cancellation.
        </p>
      )}
      {data.bills.length ? (
        <ul className="mt-3 divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
          {data.bills.map((b) => (
            <li key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
              <Link href={`/eway-bills/${b.id}`} className="font-semibold text-indigo-700 hover:underline">{b.number}</Link>
              <Badge status={EWB_DISPLAY[b.display].tone} label={EWB_DISPLAY[b.display].label} />
              <span className="text-slate-600">{b.ewbNo ? `EWB ${b.ewbNo}` : b.docLabel}</span>
              {b.validUntil && <span className="ml-auto text-xs text-slate-500">valid until {b.validUntil}</span>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-slate-500">No e-way bill prepared for this document yet.</p>
      )}
      {data.lots.length > 0 && (
        <div className="mt-3">
          <p className="text-xs text-slate-600">The goods move in lots: each dispatch challan needs its own e-way bill (Rule 55(5)).</p>
          <ul className="mt-1.5 divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
            {data.lots.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                <Link href={l.href} className="font-medium text-slate-800 hover:underline">Dispatch {l.number}</Link>
                <Badge status={l.status} />
                {l.bill ? (
                  <Link href={`/eway-bills/${l.bill.id}`} className="ml-auto inline-flex items-center gap-2 text-xs font-medium text-indigo-700 hover:underline">
                    {l.bill.ewbNo ? `EWB ${l.bill.ewbNo}` : l.bill.number}
                    <Badge status={EWB_DISPLAY[l.bill.display].tone} label={EWB_DISPLAY[l.bill.display].label} />
                  </Link>
                ) : l.prepareHref && canWrite ? (
                  <Link href={l.prepareHref} className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:underline">
                    <Truck className="h-3.5 w-3.5" aria-hidden="true" /> Prepare e-way bill
                  </Link>
                ) : (
                  <span className="ml-auto text-xs text-slate-400">No e-way bill</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
