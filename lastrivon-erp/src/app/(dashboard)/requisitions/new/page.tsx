import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { fmtQty, todayISO } from "@/lib/format";
import { RequisitionForm, type ReqFormValues } from "@/components/requisition/RequisitionForm";
import { blankReqLine } from "@/components/requisition/lines";
import { parsePrefillLines } from "@/components/requisition/meta";
import { loadRequisitionFormData } from "../_data";

export const dynamic = "force-dynamic";

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export default async function NewRequisitionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("requisitions", "write");
  const sp = await searchParams;
  const data = await loadRequisitionFormData({ departmentId: user.departmentId ?? null });
  const today = todayISO();
  const itemById = new Map(data.items.map((i) => [i.id, i]));
  const vendorIds = new Set(data.vendors.map((v) => v.id));

  // ?lines=itemId:qty,itemId:qty — from BOM shortages, purchase suggestions, low-stock lists.
  // The BOM planner also passes ?bomId=&qty= (the build quantity) so the source is recorded.
  const prefill = parsePrefillLines(sp.lines);
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const bomId = posInt(one(sp.bomId));
  const buildQty = Number(one(sp.qty));
  const bom = bomId
    ? await prisma.bom.findUnique({ where: { id: bomId }, select: { code: true, name: true, finishedItem: { select: { code: true, name: true } } } })
    : null;
  const bomSource = bom ? `From BOM ${bom.code}${Number.isFinite(buildQty) && buildQty > 0 ? ` × ${fmtQty(buildQty)}` : ""}` : "";
  const merged = new Map<number, number>();
  for (const p of prefill) if (itemById.has(p.itemId)) merged.set(p.itemId, (merged.get(p.itemId) ?? 0) + p.qty);
  const skipped = prefill.length - prefill.filter((p) => itemById.has(p.itemId)).length;
  const lines = [...merged.entries()].map(([itemId, qty]) => {
    const it = itemById.get(itemId)!;
    return {
      ...blankReqLine(),
      itemId: String(itemId),
      qty: String(Math.round(qty * 1000) / 1000),
      estRate: it.rate > 0 ? String(it.rate) : "",
      // No vendor comes with the prefill: default to the item's preferred vendor when it is an active supplier.
      vendorId: it.preferredVendorId && vendorIds.has(it.preferredVendorId) ? String(it.preferredVendorId) : "",
      remarks: bomSource,
    };
  });
  const purposeParam = Array.isArray(sp.purpose) ? sp.purpose[0] : sp.purpose;

  const values: ReqFormValues = {
    date: today,
    requiredBy: addDays(today, 7),
    departmentId: user.departmentId && data.departments.some((d) => d.id === user.departmentId) ? String(user.departmentId) : "",
    priority: "MEDIUM",
    purpose: (purposeParam ?? (bom ? `${bomSource} — ${bom.finishedItem.code} · ${bom.finishedItem.name}: material shortages` : "")).slice(0, 1000),
    lines: lines.length ? lines : [blankReqLine()],
  };
  const notices: string[] = [];
  if (bom) {
    notices.push(lines.length
      ? `${bomSource} (${bom.name}): ${lines.length} shortage item${lines.length === 1 ? "" : "s"} prefilled — check quantities and vendors before submitting.`
      : `${bomSource} (${bom.name}): no shortage items were passed — add the items you need.`);
  } else if (lines.length) {
    notices.push(`${lines.length} item${lines.length === 1 ? "" : "s"} prefilled — check the quantities before submitting.`);
  }
  if (skipped > 0) notices.push(`${skipped} prefilled item${skipped === 1 ? " was" : "s were"} skipped (inactive or not found).`);

  return (
    <RequisitionForm
      mode="create"
      initial={values}
      items={data.items}
      vendors={data.vendors}
      departments={data.departments}
      notices={notices}
    />
  );
}
