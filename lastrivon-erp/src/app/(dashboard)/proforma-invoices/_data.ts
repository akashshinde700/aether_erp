import { prisma } from "@/lib/db";
import { companyStateCode } from "@/lib/tax";
import type { ProformaItemOpt, ProformaPartyOpt } from "@/components/proforma/formTypes";

/** Masters the proforma form offers: customers (and BOTH parties) and items, plus the company's GST state. */
export async function loadProformaFormData(opts: { keepPartyId?: number | null; keepItemIds?: number[] } = {}) {
  const keepParty = opts.keepPartyId ?? null;
  const keepItems = (opts.keepItemIds ?? []).filter((x) => Number.isSafeInteger(x) && x > 0);
  const [parties, items, companyState] = await Promise.all([
    prisma.party.findMany({
      where: {
        type: { not: "SUPPLIER" },
        OR: [{ isActive: true }, ...(keepParty ? [{ id: keepParty }] : [])],
      },
      orderBy: { name: "asc" },
      select: { id: true, code: true, name: true, gstin: true, stateCode: true, city: true, isActive: true },
    }),
    prisma.item.findMany({
      where: { OR: [{ isActive: true }, ...(keepItems.length ? [{ id: { in: keepItems } }] : [])] },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, hsnCode: true, gstRate: true, saleRate: true, isActive: true, uom: { select: { code: true } } },
    }),
    companyStateCode(),
  ]);
  const partyOpts: ProformaPartyOpt[] = parties.map((p) => ({ ...p }));
  const itemOpts: ProformaItemOpt[] = items.map((i) => ({
    id: i.id, code: i.code, name: i.name, hsnCode: i.hsnCode, uom: i.uom?.code ?? null,
    gstRate: Number(i.gstRate), rate: Number(i.saleRate ?? 0), isActive: i.isActive,
  }));
  return { parties: partyOpts, items: itemOpts, companyState };
}
