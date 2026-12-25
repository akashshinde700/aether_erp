import { prisma } from "@/lib/db";
import type { SearchSelectOption } from "@/components/SearchSelect";

/** Active suppliers (and the currently chosen vendor, even if inactive) for the preferred-vendor picker. */
export async function vendorOptions(includeId?: number | null): Promise<SearchSelectOption[]> {
  const rows = await prisma.party.findMany({
    where: { OR: [{ type: { in: ["SUPPLIER", "BOTH"] }, isActive: true }, ...(includeId ? [{ id: includeId }] : [])] },
    orderBy: { name: "asc" },
    select: { id: true, code: true, name: true, nickName: true, city: true, gstin: true, isActive: true },
  });
  return rows.map((p) => ({
    value: p.id,
    label: p.name,
    sub: [p.code, p.city, p.isActive ? "" : "inactive"].filter(Boolean).join(" · "),
    keywords: [p.nickName, p.gstin].filter(Boolean).join(" "),
  }));
}
