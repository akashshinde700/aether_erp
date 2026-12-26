import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";
import { DISPATCHABLE_INVOICE_STATUSES } from "@/lib/invoice";
import { effectiveKind } from "@/lib/warehouseKindMeta";
import { dispatchableInvoiceQty } from "@/lib/fulfilment";
import { addressOneLine } from "@/server/api/partyAddresses";

export const dynamic = "force-dynamic";

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const idParam = (v: string | string[] | undefined) => {
  const n = Number(one(v));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

export default async function NewDispatchPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("dispatch", "write");
  const sp = await searchParams;
  const [parties, items, sosAll, invoicesAll, transactions, jobcards, warehousesAll, shipTos] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { type: { notIn: ["RAW_MATERIAL", "SERVICE"] } }, orderBy: { code: "asc" } }),
    prisma.salesOrder.findMany({
      where: { status: { in: ["CONFIRMED", "PROCESSING"] }, closedAt: null },
      include: { party: true, lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true, qtyDispatched: true, item: { select: { code: true, type: true } } } } },
    }),
    prisma.salesInvoice.findMany({ where: { status: { in: DISPATCHABLE_INVOICE_STATUSES } }, include: { party: true } }),
    prisma.jobworkTransaction.findMany({ where: { cancelledAt: null }, orderBy: { id: "desc" }, take: 100, include: { inwardParty: true, outwardParty: true, billToParty: true } }),
    prisma.jobcard.findMany({ where: { transactionId: { not: null }, status: { not: "CANCELLED" } }, orderBy: { id: "desc" }, take: 100, include: { transaction: { select: { id: true, number: true } }, inwardMovement: { select: { id: true, itemDescription: true, lotBatchNo: true } } } }),
    prisma.warehouse.findMany({ where: { isActive: true, code: { not: "WH-BAY" } }, orderBy: { code: "asc" } }),
    // Round 6: active ship-to addresses of customers (the server checks the one picked is the dispatch party's).
    prisma.partyAddress.findMany({
      where: { isActive: true, party: { isActive: true, type: { in: ["CUSTOMER", "BOTH"] } } },
      orderBy: [{ party: { name: "asc" } }, { isDefault: "desc" }, { label: "asc" }],
      select: { id: true, partyId: true, label: true, addressLine: true, city: true, pincode: true, isDefault: true, party: { select: { name: true } } },
    }),
  ]);
  // Round 3 · B9a: never offer stores goods cannot ship from, orders with nothing left, or invoices
  // already delivered in full (dispatch challans, billed delivery challans, issued service spares)
  // or whose sales order has nothing left to ship.
  const warehouses = warehousesAll.filter((w) => !["WIP", "QC_HOLD", "REJECTED"].includes(effectiveKind(w)));
  // Service lines never ship: orders count only their goods lines here (invoices likewise).
  const leftOf = (l: { qty: unknown; qtyDispatched: unknown }) => r3(Math.max(0, Number(l.qty) - Number(l.qtyDispatched)));
  const goodsLines = (s: (typeof sosAll)[number]) => s.lines.filter((l) => l.item.type !== "SERVICE");
  const sos = sosAll.filter((s) => goodsLines(s).some((l) => leftOf(l) > 0.001));
  // Goods still to deliver on the invoice, capped by what its sales order has left to ship.
  const undelivered = await dispatchableInvoiceQty(invoicesAll.map((i) => i.id), prisma);
  const invoices = invoicesAll.filter((i) => [...(undelivered.get(i.id)?.values() ?? [])].some((q) => q > 0.001));

  // An order with several lines for one item needs the order line named on each dispatch row
  // (the server refuses to guess, 422), so those orders get an "Order line" column.
  const hasRepeatedItem = (s: (typeof sos)[number]) => {
    const goods = goodsLines(s);
    return new Set(goods.map((l) => l.itemId)).size < goods.length;
  };
  const lineChoiceSos = sos.filter(hasRepeatedItem);
  const orderLineOpts = [
    { value: "", label: "— Only line of the item —" },
    ...lineChoiceSos.flatMap((s) =>
      s.lines.flatMap((l, i) => (l.item.type === "SERVICE" ? [] : [{ value: l.id, label: `${s.number} · line ${i + 1} · ${l.item.code} · ${leftOf(l)} left` }])),
    ),
  ];
  /** Rows for `qtyByItem` of an order: one per order line of the item (capped at what the line has left, any rest on its last line). */
  const rowsForOrder = (s: (typeof sos)[number], qtyByItem: Map<number, number>) => {
    if (!hasRepeatedItem(s)) return [...qtyByItem].filter(([, q]) => q > 0.001).map(([itemId, qty]) => ({ itemId, qty: r3(qty) }));
    const rows: Record<string, string | number>[] = [];
    for (const [itemId, total] of qtyByItem) {
      const mine = goodsLines(s).filter((l) => l.itemId === itemId);
      if (!mine.length) {
        if (total > 0.001) rows.push({ itemId, qty: r3(total) });
        continue;
      }
      let rest = r3(total);
      mine.forEach((l, i) => {
        const take = i === mine.length - 1 ? rest : Math.min(rest, leftOf(l));
        if (take > 0.001) rows.push({ itemId, qty: r3(take), salesOrderLineId: l.id });
        rest = r3(rest - take);
      });
    }
    return rows;
  };

  // Prefill from ?salesOrderId= / ?invoiceId= (e.g. the "Dispatch" button on an order or invoice).
  const defaults: Record<string, string | number> = {};
  let defaultLines: Record<string, string | number>[] | undefined;
  const soId = idParam(sp.salesOrderId);
  const invId = idParam(sp.invoiceId);
  const so = soId ? sos.find((s) => s.id === soId) : undefined;
  const inv = invId ? invoices.find((i) => i.id === invId) : undefined;
  if (inv) {
    defaults.invoiceId = inv.id;
    defaults.partyId = inv.partyId;
    if (inv.salesOrderId) defaults.salesOrderId = inv.salesOrderId;
    const left = new Map([...(undelivered.get(inv.id) ?? [])].filter(([, q]) => q > 0.001));
    const invSo = inv.salesOrderId ? sos.find((s) => s.id === inv.salesOrderId) : undefined;
    defaultLines = invSo ? rowsForOrder(invSo, left) : [...left].map(([itemId, qty]) => ({ itemId, qty: r3(qty) }));
  } else if (so) {
    defaults.salesOrderId = so.id;
    defaults.partyId = so.partyId;
    const left = new Map<number, number>();
    for (const l of goodsLines(so)) left.set(l.itemId, r3((left.get(l.itemId) ?? 0) + leftOf(l)));
    defaultLines = rowsForOrder(so, left);
  }
  const partyId = idParam(sp.partyId);
  if (partyId && !defaults.partyId) defaults.partyId = partyId;
  // Round 6: ship-to from the invoice / order, else the party's default address; transporter from the party.
  const docShipTo = inv?.shipToAddressId ?? (inv?.salesOrderId ? sos.find((s) => s.id === inv.salesOrderId)?.shipToAddressId : null) ?? so?.shipToAddressId ?? null;
  const preParty = typeof defaults.partyId === "number" ? defaults.partyId : null;
  const shipToDefault = shipTos.find((a) => a.id === docShipTo && a.partyId === preParty) ?? shipTos.find((a) => a.partyId === preParty && a.isDefault);
  if (shipToDefault) defaults.shipToAddressId = shipToDefault.id;
  const preTransporter = preParty ? parties.find((p) => p.id === preParty)?.transporterName : null;
  if (preTransporter) defaults.transporterName = preTransporter;

  return (
    <DocForm title="New Dispatch Challan" subtitle="Outward Party is independent from Bill To · linked dispatches use Transaction + Jobcard + Inward IDs and post stock OUT once"
      endpoint="/api/dispatch" successBase="/dispatch" back="/dispatch" taxMode="plain"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      defaults={Object.keys(defaults).length ? defaults : undefined}
      defaultLines={defaultLines?.length ? defaultLines : undefined}
      headers={[
        { key: "transactionId", label: "Jobwork transaction", type: "select", hint: "Optional — pick when dispatching a jobwork (customer-material) job.", opts: [{ value: "", label: "— Not linked (direct sale) —" }, ...transactions.map((transaction) => ({ value: transaction.id, label: `${transaction.number} · Outward ${transaction.outwardParty.name} · Bill To ${transaction.billToParty.name}` }))] },
        { key: "jobcardId", label: "Jobcard link", type: "select", hint: "Required when a jobwork transaction is selected.", opts: [{ value: "", label: "— Select linked Jobcard —" }, ...jobcards.map((jobcard) => ({ value: jobcard.id, label: `${jobcard.number} · ${jobcard.transaction?.number ?? ""} · Inward #${jobcard.inwardMovementId ?? jobcard.inwardMovement?.id ?? "-"} · ${jobcard.inwardMovement?.itemDescription ?? jobcard.itemDescription}` }))] },
        { key: "partyId", label: "Dispatch to party", type: "select", required: true, hint: "Where the goods physically go — can differ from the bill-to customer (e.g. jobwork material returns to its owner).", opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "warehouseId", label: "Dispatch from warehouse", type: "select",
          hint: "Stock leaves (and returns on cancel to) this store; it must hold the goods now. Leave blank for the default: finished goods from WH-FG, others from WH-MAIN. Production bay, QC hold and rejected stores cannot ship.",
          opts: warehouses.map((w) => ({ value: w.id, label: `${w.code} · ${w.name}` })) },
        { key: "salesOrderId", label: "Sales order (optional)", type: "select",
          hint: `Only orders with quantity left to ship. Drafts already raised count against what is left.${lineChoiceSos.length ? " When an order has several lines for one item, pick the order line on each row." : ""}`,
          opts: sos.map((s) => ({ value: s.id, label: `${s.number} · ${s.party.name}` })) },
        { key: "invoiceId", label: "Invoice", type: "select", hint: "Optional — only invoices with goods still to deliver. Bill To may differ from the dispatch party only within the same jobwork transaction.",
          opts: invoices.map((i) => ({ value: i.id, label: `${i.number} · Bill To ${i.party.name} · ₹${Number(i.total)}${i.transactionId ? ` · Txn #${i.transactionId}` : ""}` })) },
        { key: "vehicleNo", label: "Vehicle no", type: "text", placeholder: "MH12 AB 1234" },
        { key: "driverName", label: "Driver name", type: "text", placeholder: "Ramesh Yadav" },
        { key: "driverPhone", label: "Driver phone", type: "text", placeholder: "98XX XXXXXX" },
        { key: "ewayBillNo", label: "E-way bill no", type: "text", placeholder: "from NIC portal" },
        { key: "shipToAddressId", label: "Ship to (consignee address)", type: "select",
          hint: "Blank ships to the party's billing / ship-to address. Pick an address of the dispatch party; the order's ship-to is the default.",
          opts: [{ value: "", label: "— Billing / party ship-to address —" }, ...shipTos.map((a) => ({ value: a.id, label: `${a.party.name} · ${addressOneLine(a)}${a.isDefault ? " (default)" : ""}` }))] },
        { key: "transporterName", label: "Transporter", type: "text", placeholder: "Blank uses the party's preferred transporter" },
        { key: "lrNo", label: "LR / docket no.", type: "text" },
        { key: "lrDate", label: "LR date", type: "date", defaultValue: "" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item / Material ID", kind: "item" },
        { key: "qty", label: "Qty to dispatch", kind: "number" },
        ...(lineChoiceSos.length ? [{ key: "salesOrderLineId", label: "Order line", kind: "select" as const, opts: orderLineOpts }] : []),
      ]}
      lineInit={lineChoiceSos.length ? { itemId: "", qty: "", salesOrderLineId: "" } : { itemId: "", qty: "" }}
    />
  );
}
