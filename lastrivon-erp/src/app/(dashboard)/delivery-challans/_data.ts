import { prisma } from "@/lib/db";
import { STATE_OPTIONS } from "@/lib/partyMaster";
import { partyShipTo } from "@/components/dc/meta";
import type { DcItemOpt, DcPartyOpt, DcRefOpt, DcWarehouseOpt } from "@/components/dc/DeliveryChallanForm";

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Everything the delivery-challan form needs to offer: masters, references and live stock by store. */
export async function loadChallanFormData(opts: { includeIds?: { partyId?: number | null; itemIds?: number[] } } = {}) {
  const keepParty = opts.includeIds?.partyId ?? null;
  const keepItems = opts.includeIds?.itemIds ?? [];
  const [parties, items, warehouses, salesOrders, jobcards, invoices, balances] = await Promise.all([
    prisma.party.findMany({
      where: keepParty ? { OR: [{ isActive: true }, { id: keepParty }] } : { isActive: true },
      orderBy: { name: "asc" },
    }),
    prisma.item.findMany({
      where: {
        type: { not: "SERVICE" },
        ...(keepItems.length ? { OR: [{ isActive: true }, { id: { in: keepItems } }] } : { isActive: true }),
      },
      orderBy: { code: "asc" },
      include: { uom: { select: { code: true } } },
    }),
    prisma.warehouse.findMany({ where: { isActive: true, code: { not: "WH-BAY" } }, orderBy: { code: "asc" } }),
    prisma.salesOrder.findMany({
      where: { status: { in: ["CONFIRMED", "PROCESSING", "DISPATCHED"] } },
      orderBy: { id: "desc" }, take: 300,
      include: { party: { select: { name: true } } },
    }),
    prisma.jobcard.findMany({
      where: { status: { not: "CANCELLED" } },
      orderBy: { id: "desc" }, take: 300,
      select: { id: true, number: true, itemDescription: true, partyId: true },
    }),
    prisma.salesInvoice.findMany({
      where: { status: { not: "CANCELLED" } },
      orderBy: { id: "desc" }, take: 300,
      include: { party: { select: { name: true } } },
    }),
    prisma.stockLedger.groupBy({ by: ["itemId", "warehouseId"], _sum: { qtyIn: true, qtyOut: true } }),
  ]);

  const partyOpts: DcPartyOpt[] = parties.map((p) => ({
    id: p.id, code: p.code, name: p.name, type: p.type, gstin: p.gstin, city: p.city,
    transporterName: p.transporterName ?? null,
    ship: partyShipTo(p),
  }));
  const itemOpts: DcItemOpt[] = items.map((i) => ({
    id: i.id, code: i.code, name: i.name, hsnCode: i.hsnCode, uom: i.uom?.code ?? null,
    gstRate: Number(i.gstRate),
    rate: Number(i.saleRate ?? 0) || Number(i.standardCost ?? 0) || Number(i.purchaseRate ?? 0) || 0,
  }));
  const warehouseOpts: DcWarehouseOpt[] = warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name }));
  const soOpts: DcRefOpt[] = salesOrders.map((s) => ({ id: s.id, label: `${s.number} · ${s.party.name}`, partyId: s.partyId }));
  const jcOpts: DcRefOpt[] = jobcards.map((j) => ({ id: j.id, label: `${j.number} · ${j.itemDescription}`, partyId: j.partyId }));
  const invOpts: DcRefOpt[] = invoices.map((i) => ({ id: i.id, label: `${i.number} · ${i.party.name}`, partyId: i.partyId }));

  const stock: Record<string, number> = {};
  for (const b of balances) {
    stock[`${b.itemId}:${b.warehouseId}`] = r3(Number(b._sum.qtyIn ?? 0) - Number(b._sum.qtyOut ?? 0));
  }

  return {
    parties: partyOpts,
    items: itemOpts,
    warehouses: warehouseOpts,
    salesOrders: soOpts,
    jobcards: jcOpts,
    invoices: invOpts,
    stock,
    states: STATE_OPTIONS,
    defaultWarehouseId: warehouses.find((w) => w.code === "WH-MAIN")?.id ?? warehouses[0]?.id ?? null,
  };
}
