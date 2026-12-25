import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, GitBranch, Waypoints } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { openableHrefs } from "@/lib/openableLinks";
import { businessDay, fmtDate, fmtDateTime, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import {
  LOT_STATUS_LABEL, SOURCE_LABEL, isExpiredOn, movementLabel, refHref, statusChange, visibleHref,
  type LotSourceName, type LotStatusName,
} from "@/lib/lots";
import { Badge, Card, PageHeader } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { ExpiryChip, LotLink, LotStatusBadge, LotStepper, Note, Qty, SerialStatusBadge } from "@/components/lots/LotBits";
import { LotActions } from "@/components/lots/LotActions";
import { lotDetail } from "@/server/api/lots";

export const dynamic = "force-dynamic";

const RECEIPT_REFS = new Set(["GRN", "OPENING", "PRODUCTION_OUTPUT", "STATUS"]);
const LINK = "text-indigo-700 hover:underline";

/** A link when the viewer may open the page, else plain text. */
function MaybeLink({ href, className = LINK, children }: { href: string | null; className?: string; children: React.ReactNode }) {
  return href ? <Link href={href} className={className}>{children}</Link> : <span>{children}</span>;
}

export default async function LotDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("lots");
  const { id } = await params;
  const lotId = posInt(id);
  if (!lotId) notFound();
  const d = await lotDetail(lotId);
  if (!d) notFound();
  const { lot, movements, serials, serialTotal, balances, qcOptions, receivedAt, serialCounts } = d;
  const canWrite = can(user.role, "lots", "write");
  // Every related record this page may link, checked once: the module (visibleHref) and, for quality
  // checks, NCRs, production batches and issue slips, the viewer's row scope on the target record.
  const linkable = await openableHrefs(user, [
    lot.grnLine ? `/grn/${lot.grnLine.grn.id}` : null,
    lot.productionBatch ? `/production/${lot.productionBatch.id}` : null,
    `/items/${lot.item.id}`,
    lot.party ? `/parties/${lot.party.id}` : null,
    lot.qualityCheck ? `/quality/${lot.qualityCheck.id}` : null,
    ...qcOptions.map((q) => `/quality/${q.id}`),
    ...lot.ncrs.map((n) => `/quality-templates/ncr/${n.id}`),
    ...[...lot.producedFrom, ...lot.consumedInto].map((e) => (e.productionBatch ? `/production/${e.productionBatch.id}` : null)),
    ...movements.map((m) => refHref(m.refType, m.refId)),
    ...serials.map((s) => (s.party ? `/parties/${s.party.id}` : null)),
  ].map((href) => visibleHref(user.role, href)));
  const open = (href: string | null) => {
    const shown = visibleHref(user.role, href);
    return shown && linkable.has(shown) ? shown : null;
  };
  const today = businessDay();
  const uom = lot.item.uom?.code ?? "";
  const statusRows = movements.filter((m) => m.refType === "STATUS");
  const lastChange = [...statusRows].reverse().map((m) => statusChange(m.refNo)).find((c) => c && c.to === lot.status) ?? null;
  const lastReason = [...statusRows].reverse().find((m) => statusChange(m.refNo)?.to === lot.status)?.remarks ?? null;
  const lotLevelRows = movements.filter((m) => !m.serial && m.refType !== "STATUS").length;
  const serialMode = serialTotal > 0 || (lot.item.serialTracked && lotLevelRows === 0);
  const voidable = movements.every((m) => RECEIPT_REFS.has(m.refType)) && !lot.consumedInto.length && !lot.producedFrom.length
    && !lot.ncrs.length && serials.every((s) => s.status === "IN_STOCK");
  const [warehouses, inStock] = canWrite ? await Promise.all([
    prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true }, orderBy: { code: "asc" } }),
    prisma.serialNumber.findMany({ where: { lotId: lot.id, status: "IN_STOCK" }, select: { id: true, serialNo: true, warehouseId: true }, orderBy: { serialNo: "asc" } }),
  ]) : [[], []];
  const source = lot.grnLine
    ? <MaybeLink href={open(`/grn/${lot.grnLine.grn.id}`)}>{lot.grnLine.grn.number}</MaybeLink>
    : lot.productionBatch
      ? <MaybeLink href={open(`/production/${lot.productionBatch.id}`)}>{lot.productionBatch.number}</MaybeLink>
      : lot.sourceNo && lot.sourceNo !== "OPENING" ? lot.sourceNo : null;

  return (
    <div className="space-y-5">
      <Link href="/lots" className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-700"><ArrowLeft className="h-3.5 w-3.5" aria-hidden /> Lots</Link>
      <PageHeader title={`Lot ${lot.lotNo}`} subtitle={`${lot.item.code} · ${lot.item.name}`}
        actions={
          <Link href={`/lots/trace?lotId=${lot.id}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <Waypoints className="h-4 w-4" aria-hidden /> Trace
          </Link>
        } />

      {lot.status === "ON_HOLD" && <Note tone="warn"><strong>On hold:</strong> {lot.holdReason ?? lastReason ?? "no reason recorded"}. Issues, consumption and dispatches are blocked.</Note>}
      {lot.status === "REJECTED" && <Note tone="error"><strong>Rejected:</strong> {lastReason ?? "no reason recorded"}. Return it to the supplier or scrap it with an adjustment.</Note>}
      {lot.status === "EXPIRED" && <Note tone="error"><strong>Expired</strong> on {fmtDate(lot.expiryDate)}. Correct the expiry date if the lot was re-validated.</Note>}
      {lot.status !== "EXPIRED" && isExpiredOn(lot.expiryDate, today) && Number(lot.qtyAvailable) > 0 && (
        <Note tone="error">Past its expiry date ({fmtDate(lot.expiryDate)}): FEFO skips it and it cannot be issued.</Note>
      )}
      {lot.status === "QUARANTINE" && (
        <Note tone="warn">
          In quarantine: {lot.item.qcRequired
            ? (qcOptions.some((q) => q.result === "PASS") ? "a passed quality check is on record — release the lot to use it." : `waiting for a passed quality check against ${lot.sourceNo ?? "its source"}.`)
            : "release it once inspected."}
        </Note>
      )}

      <Card>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <LotStepper status={lot.status} qcRequired={lot.item.qcRequired} previous={lastChange?.from ?? null} />
          {canWrite && (
            <LotActions today={todayISO()}
              lot={{
                id: lot.id, lotNo: lot.lotNo, status: lot.status, itemCode: lot.item.code, uom, qcRequired: lot.item.qcRequired, serialMode,
                mfgDate: lot.mfgDate?.toISOString() ?? null, expiryDate: lot.expiryDate?.toISOString() ?? null, supplierLotNo: lot.supplierLotNo,
                remarks: lot.remarks, shelfLifeDays: lot.item.shelfLifeDays, receivedDay: todayISO(receivedAt), qtyAvailable: Number(lot.qtyAvailable),
                expired: isExpiredOn(lot.expiryDate, today), voidable, sourceNo: lot.sourceNo, children: lot.consumedInto.length,
                homeWarehouseId: lot.warehouseId,
              }}
              qcOptions={qcOptions.map((q) => ({ id: q.id, number: q.number, result: q.result, date: q.date.toISOString() }))}
              balances={balances.map((b) => ({ warehouseId: b.warehouseId, code: b.code, qty: b.qty }))}
              warehouses={warehouses} serials={inStock} />
          )}
        </div>
      </Card>

      <Card title="Details">
        <DetailGrid items={[
          { label: "Item", value: <MaybeLink href={open(`/items/${lot.item.id}`)}>{lot.item.code}</MaybeLink> },
          { label: "Status", value: <LotStatusBadge status={lot.status} /> },
          { label: "Available", value: <Qty value={Number(lot.qtyAvailable)} uom={uom} strong /> },
          { label: "Received", value: <Qty value={Number(lot.qtyReceived)} uom={uom} /> },
          { label: "Supplier lot / heat no", value: lot.supplierLotNo ?? "-" },
          { label: "Source", value: <span>{SOURCE_LABEL[lot.sourceType as LotSourceName] ?? lot.sourceType}{source ? <> · {source}</> : null}</span> },
          { label: lot.sourceType === "GRN" ? "Supplier" : "Party", value: lot.party ? <MaybeLink href={open(`/parties/${lot.party.id}`)}>{lot.party.name}</MaybeLink> : "-" },
          { label: "Received on", value: fmtDate(receivedAt) },
          { label: "Mfg date", value: fmtDate(lot.mfgDate) },
          { label: "Expiry", value: <ExpiryChip expiry={lot.expiryDate} today={today} /> },
          { label: "Shelf life", value: lot.item.shelfLifeDays ? `${lot.item.shelfLifeDays} days` : "-" },
          { label: "Unit cost", value: lot.unitCost !== null ? fmtMoney(Number(lot.unitCost)) : "-" },
          { label: "Home store", value: lot.warehouse?.code ?? "-" },
          { label: "Quality check", value: lot.qualityCheck ? <MaybeLink href={open(`/quality/${lot.qualityCheck.id}`)}>{lot.qualityCheck.number} · {lot.qualityCheck.result}</MaybeLink> : lot.item.qcRequired ? "Required" : "Not required" },
          { label: "Recorded", value: `${fmtDateTime(lot.createdAt)}${d.userName(lot.createdById) ? ` · ${d.userName(lot.createdById)}` : ""}` },
          { label: "Remarks", value: lot.remarks ?? "-" },
        ]} />
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Stock by warehouse">
          {balances.filter((b) => Math.abs(b.qty) > 0).length ? (
            <ul className="divide-y divide-slate-100">
              {balances.filter((b) => Math.abs(b.qty) > 0).map((b) => (
                <li key={b.warehouseId} className="flex items-center justify-between py-1.5 text-sm">
                  <span className="font-medium text-slate-700">{b.code}</span><Qty value={b.qty} uom={uom} strong />
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-slate-400">Nothing left in this lot.</p>}
          {serialTotal > 0 && (
            <p className="mt-3 text-xs text-slate-500">
              Serials: {Object.entries(serialCounts).map(([k, v]) => `${v} ${k.replace(/_/g, " ").toLowerCase()}`).join(" · ")}
            </p>
          )}
        </Card>

        <Card title="Quality">
          {qcOptions.length ? (
            <ul className="divide-y divide-slate-100">
              {qcOptions.map((q) => (
                <li key={q.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm">
                  <MaybeLink href={open(`/quality/${q.id}`)} className={`font-medium ${LINK}`}>{q.number}</MaybeLink>
                  <span className="text-xs text-slate-500">{fmtDate(q.date)}{q.refNo ? ` · ${q.refNo}` : ""}</span>
                  <Badge status={q.result} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-slate-400">{lot.item.qcRequired ? `No quality check recorded for ${lot.sourceNo ?? "this lot's source"} yet.` : "This item does not need a QC release."}</p>
          )}
          {lot.ncrs.length > 0 && (
            <div className="mt-3 border-t border-slate-100 pt-3">
              <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Non-conformances</h4>
              <ul className="space-y-1">
                {lot.ncrs.map((n) => (
                  <li key={n.id} className="flex flex-wrap items-center gap-2 text-sm">
                    <MaybeLink href={open(`/quality-templates/ncr/${n.id}`)} className={`font-medium ${LINK}`}>{n.number}</MaybeLink>
                    <Badge status={n.status} /><span className="text-xs text-slate-500">{fmtDate(n.date)} · {n.description.slice(0, 80)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      </div>

      {(lot.producedFrom.length > 0 || lot.consumedInto.length > 0) && (
        <Card title="Genealogy" actions={<span className="inline-flex items-center gap-1 text-xs text-slate-500"><GitBranch className="h-3.5 w-3.5" aria-hidden /> parent → child</span>}>
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">Made from</h4>
              {lot.producedFrom.length ? (
                <ul className="space-y-1.5">
                  {lot.producedFrom.map((e) => (
                    <li key={e.id} className="flex flex-wrap items-center gap-2 text-sm">
                      <LotLink id={e.parentLot.id} lotNo={e.parentLot.lotNo} status={e.parentLot.status} />
                      <span className="text-xs text-slate-500">{e.parentLot.item.code} · {fmtQty(Number(e.qty))}{e.productionBatch ? <> · <MaybeLink href={open(`/production/${e.productionBatch.id}`)}>{e.productionBatch.number}</MaybeLink></> : null}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-xs text-slate-400">Not made from other lots.</p>}
            </div>
            <div>
              <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">Used in</h4>
              {lot.consumedInto.length ? (
                <ul className="space-y-1.5">
                  {lot.consumedInto.map((e) => (
                    <li key={e.id} className="flex flex-wrap items-center gap-2 text-sm">
                      <LotLink id={e.childLot.id} lotNo={e.childLot.lotNo} status={e.childLot.status} />
                      <span className="text-xs text-slate-500">{e.childLot.item.code} · {fmtQty(Number(e.qty))} {uom}{e.productionBatch ? <> · <MaybeLink href={open(`/production/${e.productionBatch.id}`)}>{e.productionBatch.number}</MaybeLink></> : null}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-xs text-slate-400">Not used in another lot yet.</p>}
            </div>
          </div>
        </Card>
      )}

      <Card title={`Movements (${movements.length})`}>
        <LineTable
          columns={[{ label: "Date" }, { label: "Movement" }, { label: "Document" }, { label: "Store" }, { label: "Serial" }, { label: "In" }, { label: "Out" }, { label: "Balance" }, { label: "Remarks" }, { label: "By" }]}
          rows={movements.map((m) => {
            const change = m.refType === "STATUS" ? statusChange(m.refNo) : null;
            const href = open(refHref(m.refType, m.refId));
            return {
              key: m.id,
              cells: [
                fmtDate(m.date),
                change
                  ? <span className="inline-flex flex-wrap items-center gap-1 text-xs">
                      <LotStatusBadge status={change.from} /><span aria-hidden>→</span><span className="sr-only">to</span><LotStatusBadge status={change.to} />
                    </span>
                  : <span className="text-xs font-medium text-slate-700">{movementLabel(m.refType)}</span>,
                change ? "-" : href ? <Link href={href} className="text-indigo-700 hover:underline">{m.refNo ?? `#${m.refId}`}</Link> : (m.refNo ?? "-"),
                m.warehouse?.code ?? "-",
                m.serial ? <Link href={`/lots/trace?serialId=${m.serial.id}`} className="font-mono text-xs text-indigo-700 hover:underline">{m.serial.serialNo}</Link> : "-",
                m.qtyIn ? <span className="tabular-nums text-emerald-700">+{fmtQty(m.qtyIn)}</span> : "",
                m.qtyOut ? <span className="tabular-nums text-rose-700">−{fmtQty(m.qtyOut)}</span> : "",
                change ? "" : <span className="tabular-nums font-medium">{fmtQty(m.balance)}</span>,
                m.remarks ? <span className="text-xs text-slate-600">{m.remarks}</span> : "",
                <span key="by" className="text-xs text-slate-500">{d.userName(m.createdById) ?? "-"}</span>,
              ],
            };
          })} />
      </Card>

      {serialTotal > 0 && (
        <Card title={`Serial numbers (${serialTotal})`} actions={<Link href={`/lots/serials?lot=${lot.id}`} className="text-xs font-medium text-indigo-700 hover:underline">Open list</Link>}>
          <LineTable
            columns={[{ label: "Serial no" }, { label: "Status" }, { label: "Store / customer" }, { label: "Dispatched" }, { label: "Warranty until" }]}
            rows={serials.map((s) => ({
              key: s.id,
              cells: [
                <Link key="sn" href={`/lots/trace?serialId=${s.id}`} className="font-mono text-xs font-medium text-indigo-700 hover:underline">{s.serialNo}</Link>,
                <SerialStatusBadge key="st" status={s.status} />,
                s.warehouse?.code ?? (s.party ? <MaybeLink href={open(`/parties/${s.party.id}`)}>{s.party.name}</MaybeLink> : "-"),
                fmtDate(s.dispatchedAt),
                s.warrantyUntil ? <ExpiryChip expiry={s.warrantyUntil} today={today} compact /> : "-",
              ],
            }))} />
          {serialTotal > serials.length && <p className="mt-2 text-xs text-slate-500">Showing the first {serials.length} of {serialTotal}; open the list for all of them.</p>}
        </Card>
      )}
      <AuditHistory entity="InventoryLot" id={lot.id} />
      <p className="text-[11px] text-slate-400">Status: {LOT_STATUS_LABEL[lot.status as LotStatusName]} · last updated {fmtDateTime(lot.updatedAt)}</p>
    </div>
  );
}
