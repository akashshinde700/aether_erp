import { prisma } from "@/lib/db";
import type { SearchSelectOption } from "@/components/SearchSelect";

/** Option lists shared by the service-call and contract pages. */

export async function customerOptions(includeIds: number[] = []): Promise<SearchSelectOption[]> {
  const rows = await prisma.party.findMany({
    where: { OR: [{ isActive: true, type: { in: ["CUSTOMER", "BOTH"] } }, ...(includeIds.length ? [{ id: { in: includeIds } }] : [])] },
    orderBy: { name: "asc" },
    select: { id: true, code: true, name: true, city: true, isActive: true },
  });
  return rows.map((r) => ({
    value: r.id, label: r.name, sub: [r.code, r.city, r.isActive ? null : "inactive"].filter(Boolean).join(" · "), keywords: r.code,
  }));
}

/** Products that can be serviced (anything except SERVICE items). */
export async function productOptions(includeIds: number[] = []): Promise<SearchSelectOption[]> {
  const rows = await prisma.item.findMany({
    where: { type: { not: "SERVICE" }, OR: [{ isActive: true }, ...(includeIds.length ? [{ id: { in: includeIds } }] : [])] },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true, type: true },
  });
  return rows.map((r) => ({ value: r.id, label: `${r.code} · ${r.name}`, sub: r.type.replace(/_/g, " ").toLowerCase() }));
}

export async function spareItemOptions() {
  const rows = await prisma.item.findMany({
    where: { isActive: true, type: { not: "SERVICE" } },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true, saleRate: true, lotTracked: true, serialTracked: true, uom: { select: { code: true } } },
  });
  return rows.map((r) => ({
    id: r.id, code: r.code, name: r.name, uom: r.uom?.code ?? "", saleRate: Number(r.saleRate ?? 0), tracked: r.lotTracked || r.serialTracked,
  }));
}

/** Stores spares can be issued from (not the shop-floor bay). */
export async function storeOptions() {
  return prisma.warehouse.findMany({
    where: { isActive: true, code: { not: "WH-BAY" } },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true },
  });
}

export const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
