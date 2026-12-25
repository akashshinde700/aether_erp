import type { SeedCtx } from "./types";

type LineMeta = { size?: string; make?: string; vendor?: string; scrap?: number };

/** Per-component defaults (fictional makes; vendors are the seeded supplier parties). */
const COMPONENT_META: Record<string, LineMeta> = {
  "RB-20-SS304": { size: "Ø20 mm", make: "Mahavir", vendor: "S-0001", scrap: 2.5 },
  "RB-40-SS316": { size: "Ø40 mm", make: "Sorath Alloys", vendor: "S-0003", scrap: 4 },
  "RB-25-EN8": { size: "Ø25 mm", make: "Venkateswara", vendor: "S-0004", scrap: 3 },
  "RB-30-EN19": { size: "Ø30 mm", make: "Venkateswara", vendor: "S-0004", scrap: 3 },
  "PP-50-SS304": { size: "DN50 Sch10", make: "Mahavir", vendor: "S-0002", scrap: 2 },
  "HW-BOLT-M16": { size: "M16 × 60", make: "Sunrise", vendor: "S-0006", scrap: 0 },
  "HW-NUT-M16": { size: "M16", make: "Sunrise", vendor: "S-0006", scrap: 0 },
  "FL-BLK-DN50": { size: "DN50", make: "In-house", scrap: 0 },
};

/** Per-BOM overrides where the process loss differs from the component default. */
const BOM_SCRAP: Record<string, Record<string, number>> = {
  "BOM-SB-KIT": { "RB-20-SS304": 5 }, // thread rolling + parting-off loss on studs
  "BOM-FL-BLK-DN50": { "RB-20-SS304": 3 },
};

/**
 * BOM upgrade demo values: types, line order, UOM, make, vendor, rate and scrap on the core
 * seeded BOMs, plus one KIT BOM and one inactive alternate BOM (shown under "Where used / alternates").
 */
export async function seedBoms(ctx: SeedCtx): Promise<void> {
  const { prisma, partyIds } = ctx;
  const boms = await prisma.bom.findMany({
    include: { items: { include: { item: { select: { code: true, uomId: true, purchaseRate: true } } }, orderBy: { id: "asc" } } },
    orderBy: { id: "asc" },
  });

  for (const bom of boms) {
    let index = 0;
    for (const line of bom.items) {
      const meta = COMPONENT_META[line.item.code] ?? {};
      const scrap = BOM_SCRAP[bom.code]?.[line.item.code] ?? meta.scrap ?? 0;
      const rate = line.item.purchaseRate !== null && Number(line.item.purchaseRate) > 0 ? line.item.purchaseRate : null;
      await prisma.bomItem.update({
        where: { id: line.id },
        data: {
          sequence: ++index,
          uomId: line.item.uomId,
          size: meta.size ?? null,
          make: meta.make ?? null,
          vendorId: meta.vendor ? partyIds[meta.vendor] ?? null : null,
          rate,
          scrapPct: scrap,
        },
      });
    }
    await prisma.bom.update({ where: { id: bom.id }, data: { bomType: "MANUFACTURE", isActive: true, revision: 1 } });
  }

  const pcs = await prisma.uom.findUnique({ where: { code: "PCS" }, select: { id: true } });
  const bolt = await prisma.item.findUnique({ where: { code: "HW-BOLT-M16" }, select: { id: true, uomId: true, purchaseRate: true } });
  const nut = await prisma.item.findUnique({ where: { code: "HW-NUT-M16" }, select: { id: true, uomId: true, purchaseRate: true } });
  const plate = await prisma.item.findUnique({ where: { code: "PL-12-SS304" }, select: { id: true, uomId: true, purchaseRate: true } });
  const flange = await prisma.item.findUnique({ where: { code: "FG-FLANGE-DN50-SS304" }, select: { id: true } });

  // KIT: hardware supplied with every DN50 flange (no conversion step — picked and packed together).
  if (bolt && nut) {
    const kitItem = await prisma.item.upsert({
      where: { code: "KIT-FL-DN50-HW" },
      update: {},
      create: {
        code: "KIT-FL-DN50-HW",
        name: "DN50 flange hardware kit (4 bolts + 4 nuts)",
        type: "FINISHED",
        uomId: pcs?.id ?? null,
        hsnCode: "7318",
        gstRate: 18,
        saleRate: 140,
        standardCost: 100,
        remarks: "Packed with each DN50 flange dispatch",
      },
    });
    const existing = await prisma.bom.findUnique({ where: { code: "BOM-KIT-FL-DN50" }, select: { id: true } });
    if (!existing) {
      await prisma.bom.create({
        data: {
          code: "BOM-KIT-FL-DN50",
          name: "DN50 flange hardware kit",
          finishedItemId: kitItem.id,
          bomType: "KIT",
          isActive: true,
          revision: 1,
          notes: "Kit BOM: components are picked and packed together; no production batch needed.",
          items: {
            create: [
              { itemId: bolt.id, qty: 4, sequence: 1, size: "M16 × 60", uomId: bolt.uomId, make: "Sunrise", vendorId: partyIds["S-0006"] ?? null, rate: bolt.purchaseRate, scrapPct: 0 },
              { itemId: nut.id, qty: 4, sequence: 2, size: "M16", uomId: nut.uomId, make: "Sunrise", vendorId: partyIds["S-0006"] ?? null, rate: nut.purchaseRate, scrapPct: 0 },
            ],
          },
        },
      });
    }
  }

  // Inactive alternate for the DN50 flange: plate-cut route kept on record for when Ø20 bar is short.
  if (plate && bolt && nut && flange) {
    const existing = await prisma.bom.findUnique({ where: { code: "BOM-FL-DN50-ALT" }, select: { id: true } });
    if (!existing) {
      await prisma.bom.create({
        data: {
          code: "BOM-FL-DN50-ALT",
          name: "Flange DN50 SS304 — plate-cut route (alternate)",
          finishedItemId: flange.id,
          bomType: "MANUFACTURE",
          isActive: false,
          revision: 1,
          notes: "Alternate route: blank profile-cut from 12 mm plate (one sheet ≈ 25 blanks). Activate only when Ø20 bar is unavailable.",
          items: {
            create: [
              { itemId: plate.id, qty: 0.04, sequence: 1, size: "12 mm plate", uomId: plate.uomId, make: "Sorath Alloys", vendorId: partyIds["S-0003"] ?? null, rate: plate.purchaseRate, scrapPct: 6, remarks: "Profile-cut blank" },
              { itemId: bolt.id, qty: 4, sequence: 2, size: "M16 × 60", uomId: bolt.uomId, make: "Sunrise", vendorId: partyIds["S-0006"] ?? null, rate: bolt.purchaseRate, scrapPct: 0 },
              { itemId: nut.id, qty: 4, sequence: 3, size: "M16", uomId: nut.uomId, make: "Sunrise", vendorId: partyIds["S-0006"] ?? null, rate: nut.purchaseRate, scrapPct: 0 },
            ],
          },
        },
      });
    }
  }
}
