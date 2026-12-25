import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { DeliveryChallanForm, type DcFormValues, type DcLineValues } from "@/components/dc/DeliveryChallanForm";
import { blankDcLine } from "@/components/dc/lines";
import { DEFAULT_RETURNABLE_TERMS } from "@/components/dc/meta";
import { loadChallanFormData } from "../_data";

export const dynamic = "force-dynamic";

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function NewDeliveryChallanPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("delivery-challans", "write");
  const sp = await searchParams;
  const salesOrderId = posInt(one(sp.salesOrderId) ?? "");
  const jobcardId = posInt(one(sp.jobcardId) ?? "");
  const partyIdParam = posInt(one(sp.partyId) ?? "");

  const data = await loadChallanFormData();
  const today = todayISO();
  const values: DcFormValues = {
    partyId: "", date: today, purpose: "JOB_WORK", challanType: "RETURNABLE", expectedReturnDate: addDays(today, 30),
    warehouseId: data.defaultWarehouseId ? String(data.defaultWarehouseId) : "",
    shipToName: "", shipToAddress: "", shipToStateCode: "", referenceNo: "", referenceDate: "",
    transportMode: "ROAD", transporterName: "", vehicleNo: "", lrNo: "", ewayBillNo: "", driverName: "", driverPhone: "",
    salesOrderId: "", jobcardId: "", invoiceId: "", notes: "", terms: DEFAULT_RETURNABLE_TERMS,
    lines: [blankDcLine()],
  };
  const notices: string[] = [];

  const applyParty = (partyId: number) => {
    const p = data.parties.find((x) => x.id === partyId);
    if (!p) return;
    values.partyId = String(p.id);
    values.shipToName = p.ship.name;
    values.shipToAddress = p.ship.address;
    values.shipToStateCode = s(p.ship.stateCode);
    values.transporterName = p.transporterName ?? "";
  };
  const itemById = new Map(data.items.map((i) => [i.id, i]));

  if (salesOrderId) {
    const so = await prisma.salesOrder.findUnique({ where: { id: salesOrderId }, include: { lines: { orderBy: { id: "asc" } }, party: true } });
    if (so) {
      applyParty(so.partyId);
      // Goods the customer has ordered but not yet received — sent here on approval (a plain delivery uses a Dispatch Challan).
      values.purpose = "APPROVAL";
      values.salesOrderId = String(so.id);
      values.referenceNo = so.number;
      values.referenceDate = so.date.toISOString().slice(0, 10);
      const lines: DcLineValues[] = so.lines
        .map((l) => ({ l, left: Math.round((Number(l.qty) - Number(l.qtyDispatched)) * 1000) / 1000 }))
        .filter((x) => x.left > 0)
        .map(({ l, left }) => {
          const it = itemById.get(l.itemId);
          return {
            ...blankDcLine(),
            itemId: it ? String(it.id) : "",
            description: l.description || it?.name || "",
            hsnCode: it?.hsnCode ?? "",
            uom: it?.uom ?? "",
            qty: String(left),
            rate: String(Number(l.rate)),
            gstRate: String(Number(l.gstRate)),
          };
        });
      if (lines.length) values.lines = lines;
      notices.push(`Prefilled from sales order ${so.number} (quantities still to deliver). To deliver and bill this order, use a Dispatch Challan instead.`);
      if (!data.salesOrders.some((x) => x.id === so.id)) data.salesOrders.unshift({ id: so.id, label: `${so.number} · ${so.party.name}`, partyId: so.partyId });
    }
  }

  if (jobcardId) {
    const jc = await prisma.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, number: true, itemId: true, itemDescription: true, qtyOrdered: true, qtyProduced: true, partyId: true, status: true } });
    if (jc && jc.status !== "CANCELLED") {
      values.jobcardId = String(jc.id);
      values.referenceNo = values.referenceNo || jc.number;
      if (!salesOrderId) {
        const it = jc.itemId ? itemById.get(jc.itemId) : undefined;
        const produced = Number(jc.qtyProduced);
        values.lines = [{
          ...blankDcLine(),
          itemId: it ? String(it.id) : "",
          description: it?.name ?? jc.itemDescription,
          hsnCode: it?.hsnCode ?? "",
          uom: it?.uom ?? "",
          qty: String(produced > 0 ? produced : Number(jc.qtyOrdered)),
          rate: it ? String(it.rate) : "",
          gstRate: it ? String(it.gstRate) : "",
        }];
        notices.push(`Prefilled from jobcard ${jc.number}. Pick the job worker the goods are going to and adjust the quantity.`);
      }
    }
  }

  if (partyIdParam && !values.partyId) applyParty(partyIdParam);

  return (
    <DeliveryChallanForm
      mode="create"
      notices={notices}
      initial={values}
      parties={data.parties}
      items={data.items}
      warehouses={data.warehouses}
      salesOrders={data.salesOrders}
      jobcards={data.jobcards}
      invoices={data.invoices}
      stock={data.stock}
      states={data.states}
    />
  );
}
