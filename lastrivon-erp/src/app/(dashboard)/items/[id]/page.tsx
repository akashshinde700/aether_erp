import { posInt } from "@/lib/api";
import Link from "next/link";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { MiniForm } from "@/components/MiniForm";
import { fmtMoney, fmtQty, fmtDate } from "@/lib/format";
import { isHsnApprover } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { itemStock } from "@/lib/stock";

export const dynamic = "force-dynamic";

export default async function ItemDetail({ params }: { params: Promise<{ id: string }> }) {
  const me = await requirePageAccess("items");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const item = await prisma.item.findUnique({
    where: { id: recordId },
    include: { uom: true, category: true },
  });
  if (!item) notFound();
  const [ledger, rateHistory, openHsn, users, balance] = await Promise.all([
    prisma.stockLedger.findMany({
      where: { itemId: item.id },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      take: 15,
      include: { warehouse: true },
    }),
    prisma.itemRateHistory.findMany({
      where: { itemId: item.id },
      orderBy: { id: "desc" },
      take: 20,
    }),
    prisma.hsnTask.findFirst({ where: { itemId: item.id, status: { in: ["PENDING", "SUBMITTED"] } } }),
    prisma.user.findMany({ select: { id: true, name: true } }),
    itemStock(item.id),
  ]);
  const approver = isHsnApprover({ role: me.role, canApproveHsn: me.canApproveHsn ?? false });
  const proposer = openHsn?.requestedById ? users.find((u) => u.id === openHsn.requestedById)?.name : null;

  return (
    <div>
      <PageHeader title={`${item.code} · ${item.name}`} subtitle={item.description ?? undefined}
        actions={<>
          {can(me.role, "items", "write") && (
            <MiniForm label="Edit item" endpoint={`/api/items/${item.id}`} title="Edit Item" method="PUT"
              fields={[
                { key: "name", label: "Name", type: "text", required: true, defaultValue: item.name },
                { key: "hsnCode", label: "HSN code", type: "text", defaultValue: item.hsnCode ?? "", hint: approver ? "you hold approval access — the code is written directly" : "changing the code sends it for approval: only the Admin or a granted user can write it onto the item" },
                { key: "metal", label: "Material", type: "text", defaultValue: item.metal ?? "" },
                { key: "size", label: "Size", type: "text", defaultValue: item.size ?? "" },
                { key: "shape", label: "Shape", type: "text", defaultValue: item.shape ?? "" },
                { key: "purchaseRate", label: "Purchase rate", type: "number", defaultValue: Number(item.purchaseRate ?? 0) },
                { key: "saleRate", label: "Sale rate", type: "number", defaultValue: Number(item.saleRate ?? 0) },
                { key: "minStock", label: "Min stock", type: "number", defaultValue: Number(item.minStock ?? 0) },
                { key: "weightKg", label: "Weight/pc (kg)", type: "number", defaultValue: Number(item.weightKg ?? 0) },
              ]} />
          )}
          <LinkButton href="/tools/metal-calculator" variant="secondary" label="Metal Calculator" />
          <LinkButton href={`/quotations/new?itemId=${item.id}`} label="Quote this item" />
        </>} />
      {openHsn?.status === "SUBMITTED" && openHsn.hsn && (
        <div className="mb-5 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
          HSN <b>{openHsn.hsn}</b> proposed{proposer ? <> by <b>{proposer}</b></> : null} — the item keeps <b>{item.hsnCode ?? "no code"}</b> until an approver accepts it on the <Link href="/hsn-approvals" className="font-semibold underline">HSN Approvals</Link> screen.
        </div>
      )}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Type", value: <Badge status={item.type === "FINISHED" ? "CONFIRMED" : "DRAFT"} label={item.type.replace("_", " ")} /> },
          { label: "Category", value: item.category?.name ?? "-" },
          { label: "UOM", value: item.uom?.code ?? "-" },
          { label: "HSN", value: <span>{item.hsnCode ?? "—"}{openHsn && <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700 ring-1 ring-amber-200">HSN approval open ({openHsn.urgency.toLowerCase()})</span>}</span> },
          { label: "GST %", value: String(item.gstRate) },
          { label: "Purchase rate", value: fmtMoney(Number(item.purchaseRate ?? 0)) },
          { label: "Sale rate", value: fmtMoney(Number(item.saleRate ?? 0)) },
          { label: "Min stock", value: fmtQty(Number(item.minStock)) },
          { label: "Weight/pc", value: item.weightKg ? `${fmtQty(Number(item.weightKg))} kg` : "-" },
          { label: "Metal", value: item.metal ?? "-" },
          { label: "Size", value: item.size ?? "-" },
          { label: "Current stock", value: <span className="font-bold text-indigo-700">{fmtQty(balance)}</span> },
          { label: "Shape", value: item.shape ?? "-" },
        ]} />
      </div>

      <div className="mt-5 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Rate history</div>
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Changed</th>
              <th className="px-3 py-2 text-left">Source</th>
              <th className="px-3 py-2 text-left">Ref</th>
              <th className="px-3 py-2 text-right">Purchase rate</th>
              <th className="px-3 py-2 text-right">Sale rate</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rateHistory.map((r) => (
              <tr key={r.id}>
                <td className="px-3 py-2 text-sm">{fmtDate(r.changedAt)}</td>
                <td className="px-3 py-2 text-sm">{r.source}</td>
                <td className="px-3 py-2 text-sm">{r.refNo ?? "-"}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{r.purchaseRate != null ? fmtMoney(Number(r.purchaseRate)) : "-"}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{r.saleRate != null ? fmtMoney(Number(r.saleRate)) : "-"}</td>
              </tr>
            ))}
            {rateHistory.length === 0 && <tr><td colSpan={5} className="px-3 py-6 text-center text-sm text-slate-400">No rate changes recorded yet.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="mt-5 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Recent stock movements</div>
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Date</th><th className="px-3 py-2 text-left">Ref</th>
              <th className="px-3 py-2 text-left">Type</th><th className="px-3 py-2 text-left">Warehouse</th>
              <th className="px-3 py-2 text-right">In</th><th className="px-3 py-2 text-right">Out</th>
              <th className="px-3 py-2 text-right">Balance</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {ledger.map((l) => (
              <tr key={l.id}>
                <td className="px-3 py-2 text-sm">{fmtDate(l.date)}</td>
                <td className="px-3 py-2 text-sm">{l.refNo ?? l.refType}</td>
                <td className="px-3 py-2 text-sm">{l.refType}</td>
                <td className="px-3 py-2 text-sm">{l.warehouse?.name}</td>
                <td className="px-3 py-2 text-right text-sm text-emerald-600">{Number(l.qtyIn) ? fmtQty(Number(l.qtyIn)) : ""}</td>
                <td className="px-3 py-2 text-right text-sm text-rose-600">{Number(l.qtyOut) ? fmtQty(Number(l.qtyOut)) : ""}</td>
                <td className="px-3 py-2 text-right text-sm font-medium">{fmtQty(Number(l.balance))}</td>
              </tr>
            ))}
            {ledger.length === 0 && <tr><td colSpan={7} className="px-3 py-6 text-center text-sm text-slate-400">No movements yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
