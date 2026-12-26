import Link from "next/link";
import {
  Barcode, Boxes, Building2, ChevronRight, CircleDot, ClipboardCheck, ClipboardList, Factory, FileText, FlaskConical, Package,
  PackageCheck, SlidersHorizontal, Truck, User, Warehouse, Wrench,
} from "lucide-react";
import { Badge, cn } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { LOT_STATUS_LABEL, SERIAL_STATUS_LABEL, type LotStatusName, type SerialStatusName } from "@/lib/lots";
import type { TraceKind, TraceNode } from "@/server/api/lots";

const KIND: Record<TraceKind, { label: string; Icon: typeof Boxes; tone: string }> = {
  LOT: { label: "Lot", Icon: Boxes, tone: "bg-indigo-50 text-indigo-700 ring-indigo-200" },
  SERIAL: { label: "Serial", Icon: Barcode, tone: "bg-indigo-50 text-indigo-700 ring-indigo-200" },
  GRN: { label: "GRN", Icon: PackageCheck, tone: "bg-sky-50 text-sky-700 ring-sky-200" },
  SUPPLIER: { label: "Supplier", Icon: Building2, tone: "bg-slate-100 text-slate-700 ring-slate-200" },
  CUSTOMER: { label: "Customer", Icon: User, tone: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  PRODUCTION: { label: "Production", Icon: Factory, tone: "bg-violet-50 text-violet-700 ring-violet-200" },
  ISSUE_SLIP: { label: "Issue slip", Icon: ClipboardList, tone: "bg-amber-50 text-amber-800 ring-amber-200" },
  JOBCARD: { label: "Jobcard", Icon: ClipboardCheck, tone: "bg-slate-100 text-slate-700 ring-slate-200" },
  DISPATCH: { label: "Dispatch", Icon: Truck, tone: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  DLC: { label: "Delivery challan", Icon: Truck, tone: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  SERVICE: { label: "Service spare", Icon: Wrench, tone: "bg-violet-50 text-violet-700 ring-violet-200" },
  SERVICE_CALL: { label: "Service call", Icon: Wrench, tone: "bg-violet-50 text-violet-700 ring-violet-200" },
  CONTRACT: { label: "Contract", Icon: FileText, tone: "bg-slate-100 text-slate-700 ring-slate-200" },
  OPENING: { label: "Opening", Icon: Package, tone: "bg-slate-100 text-slate-700 ring-slate-200" },
  ADJUSTMENT: { label: "Adjustment", Icon: SlidersHorizontal, tone: "bg-slate-100 text-slate-700 ring-slate-200" },
  SOURCE: { label: "Source", Icon: CircleDot, tone: "bg-slate-100 text-slate-700 ring-slate-200" },
  QC: { label: "Quality check", Icon: FlaskConical, tone: "bg-sky-50 text-sky-700 ring-sky-200" },
  STOCK: { label: "Stock", Icon: Warehouse, tone: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  JOBWORK: { label: "Job work", Icon: Truck, tone: "bg-amber-50 text-amber-800 ring-amber-200" },
  VWO: { label: "Vendor work order", Icon: FileText, tone: "bg-slate-100 text-slate-700 ring-slate-200" },
};

function StatusOf({ node }: { node: TraceNode }) {
  if (!node.status) return null;
  if (node.kind === "LOT") return <Badge status={node.status} label={LOT_STATUS_LABEL[node.status as LotStatusName]} />;
  if (node.kind === "SERIAL") return <Badge status={node.status} label={SERIAL_STATUS_LABEL[node.status as SerialStatusName]} />;
  return <Badge status={node.status} />;
}

function Row({ node, expandable }: { node: TraceNode; expandable: boolean }) {
  const k = KIND[node.kind] ?? KIND.SOURCE;
  return (
    <div className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-1.5 py-1 group-hover/row:bg-slate-50">
      <span className={cn("mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md ring-1 ring-inset", k.tone)} title={k.label}>
        <k.Icon className="h-3.5 w-3.5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{k.label}</span>
          {node.href
            ? <Link href={node.href} className="font-medium text-indigo-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300">{node.label}</Link>
            : <span className="font-medium text-slate-800">{node.label}</span>}
          <StatusOf node={node} />
          {node.qty !== null && node.qty !== undefined && <span className="text-xs tabular-nums text-slate-600">{fmtQty(node.qty)}{node.uom ? ` ${node.uom}` : ""}</span>}
          {node.date && <span className="text-xs text-slate-400">{fmtDate(node.date)}</span>}
          {expandable && <span className="text-[10px] text-slate-400">({node.children.length})</span>}
        </div>
        {node.sub && <div className="mt-0.5 break-words text-xs text-slate-500">{node.sub}</div>}
        {node.note && <div className="mt-0.5 text-[11px] italic text-amber-700">{node.note}</div>}
      </div>
    </div>
  );
}

function Item({ node, depth }: { node: TraceNode; depth: number }) {
  if (!node.children.length) {
    return (
      <li className="group/row flex items-start">
        <span className="mt-1.5 w-5 shrink-0" aria-hidden />
        <Row node={node} expandable={false} />
      </li>
    );
  }
  return (
    <li>
      <details open={depth < 5} className="group">
        <summary className="group/row flex cursor-pointer list-none items-start rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 [&::-webkit-details-marker]:hidden">
          <ChevronRight className="mt-1.5 h-4 w-5 shrink-0 text-slate-400 transition-transform group-open:rotate-90" aria-hidden />
          <Row node={node} expandable />
        </summary>
        <ul className="ml-[0.6rem] space-y-0.5 border-l border-slate-200 pl-3">
          {node.children.map((c) => <Item key={c.key} node={c} depth={depth + 1} />)}
        </ul>
      </details>
    </li>
  );
}

/** Indented, collapsible trace tree with links to every document, lot and party on the path. */
export function TraceTree({ root }: { root: TraceNode }) {
  return (
    <ul className="space-y-0.5 text-sm">
      <Item node={root} depth={0} />
    </ul>
  );
}
