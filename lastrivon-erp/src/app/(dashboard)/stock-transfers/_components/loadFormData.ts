import { prisma } from "@/lib/db";
import { hasGrant } from "@/lib/grants";
import { effectiveKind } from "@/lib/warehouseKind";
import type { SessionUser } from "@/lib/auth";
import type { TransferItemOpt, TransferPick, TransferWarehouseOpt } from "./TransferForm";

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

export type TransferFormData = {
  warehouses: TransferWarehouseOpt[];
  items: TransferItemOpt[];
  balances: Record<string, number>;
  pinned: Record<string, number>;
  projects: TransferPick[];
  jobcards: TransferPick[];
  canSignoff: boolean;
};

/**
 * Pick lists of the transfer form: active stores (with their effective kind and GSTIN — the store's
 * own, else the company's), stock items (active ones, plus inactive ones that still have stock or are
 * already on the transfer being edited), on-hand balances and store-pinned reservations per
 * store × item, open projects and work orders, and whether the user holds the QC sign-off right.
 * `keep` lists ids that must stay in the lists while editing (the draft's own stores / items).
 */
export async function loadTransferFormData(
  user: SessionUser,
  keep: { warehouseIds?: number[]; itemIds?: number[]; projectId?: number | null; jobcardId?: number | null } = {},
): Promise<TransferFormData> {
  const keepWh = keep.warehouseIds ?? [];
  const keepItems = keep.itemIds ?? [];
  const [company, warehouses, sums, reservations, canSignoff] = await Promise.all([
    prisma.company.findFirst({ orderBy: { id: "asc" }, select: { gstin: true } }),
    prisma.warehouse.findMany({
      where: { OR: [{ isActive: true }, ...(keepWh.length ? [{ id: { in: keepWh } }] : [])] },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, kind: true, gstin: true },
    }),
    prisma.stockLedger.groupBy({ by: ["warehouseId", "itemId"], _sum: { qtyIn: true, qtyOut: true } }),
    prisma.stockReservation.groupBy({
      by: ["warehouseId", "itemId"],
      where: { status: "ACTIVE", warehouseId: { not: null } },
      _sum: { qty: true, consumedQty: true },
    }),
    hasGrant(user, "QC_SIGNOFF"),
  ]);
  const companyGstin = company?.gstin?.trim() || null;

  const balances: Record<string, number> = {};
  const stocked = new Set<number>();
  for (const s of sums) {
    const qty = r3(num(s._sum.qtyIn) - num(s._sum.qtyOut));
    if (qty === 0) continue;
    balances[`${s.warehouseId}:${s.itemId}`] = qty;
    if (qty > 0) stocked.add(s.itemId);
  }
  const pinned: Record<string, number> = {};
  for (const r of reservations) {
    if (r.warehouseId === null) continue;
    const open = r3(Math.max(0, num(r._sum.qty) - num(r._sum.consumedQty)));
    if (open > 0) pinned[`${r.warehouseId}:${r.itemId}`] = open;
  }

  const extraItems = [...new Set([...stocked, ...keepItems])];
  const [items, projects, jobcards] = await Promise.all([
    prisma.item.findMany({
      where: {
        type: { not: "SERVICE" },
        OR: [{ isActive: true }, ...(extraItems.length ? [{ id: { in: extraItems } }] : [])],
      },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, isActive: true, lotTracked: true, serialTracked: true, uom: { select: { code: true } } },
    }),
    prisma.project.findMany({
      where: {
        OR: [
          { status: { in: ["PLANNING", "ACTIVE"] }, closedAt: null },
          ...(keep.projectId ? [{ id: keep.projectId }] : []),
        ],
      },
      orderBy: { id: "desc" },
      take: 300,
      select: { id: true, code: true, name: true },
    }),
    prisma.jobcard.findMany({
      where: {
        OR: [
          { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } },
          ...(keep.jobcardId ? [{ id: keep.jobcardId }] : []),
        ],
      },
      orderBy: { id: "desc" },
      take: 300,
      select: { id: true, number: true, projectId: true, item: { select: { code: true } } },
    }),
  ]);

  return {
    warehouses: warehouses.map((w) => ({
      id: w.id,
      code: w.code,
      name: w.name,
      kind: effectiveKind(w),
      gstin: w.gstin?.trim() || companyGstin,
    })),
    items: items.map((i) => ({
      id: i.id,
      code: i.code,
      name: i.name,
      uom: i.uom?.code ?? null,
      tracked: i.lotTracked ? "LOT" : i.serialTracked ? "SERIAL" : null,
      isActive: i.isActive,
    })),
    balances,
    pinned,
    projects: projects.map((p) => ({ id: p.id, label: `${p.code} · ${p.name}` })),
    jobcards: jobcards.map((j) => ({ id: j.id, label: `${j.number}${j.item ? ` · ${j.item.code}` : ""}`, projectId: j.projectId })),
    canSignoff,
  };
}
