/**
 * Pure rules behind the Party 360 page (no React, no Prisma): which "create" shortcuts a viewer
 * gets for a party, and the quantities shown for its delivery challans. Unit tested in
 * tests/integration-prefill.test.ts; the round-2 module links and advance KPIs in
 * tests/r2-masters-360.test.ts.
 */
import { OPEN_RETURNABLE_STATUSES, lineOutstanding } from "@/components/dc/meta";
import { ADVANCE_EPS, advanceBalance, money2 } from "@/lib/advances";

/** `can(role, module, action)` bound to the viewer's role. */
export type Allow = (module: string, action?: "read" | "write") => boolean;

export type CreateLink = {
  key: string;
  href: string;
  /** Visible text (after a + icon, or a banknote icon for receipts). */
  label: string;
  /** Accessible name — the + icon alone does not say "new". */
  name: string;
  icon: "plus" | "banknote";
  primary?: boolean;
};

type PartyLike = { id: number; type: string; isActive: boolean };

/**
 * Header shortcuts to new documents for this party. Each target page reads `?partyId=` and
 * preselects the party (see components/party/prefill.ts); none is offered for an inactive party,
 * which those pages ignore.
 */
export function partyCreateLinks(party: PartyLike, allow: Allow): CreateLink[] {
  if (!party.isActive) return [];
  const isCustomer = party.type !== "SUPPLIER";
  const isSupplier = party.type !== "CUSTOMER";
  const q = `?partyId=${party.id}`;
  const out: CreateLink[] = [];
  const add = (cond: boolean, link: CreateLink) => { if (cond) out.push(link); };
  add(isCustomer && allow("quotations", "write"), { key: "quotation", href: `/quotations/new${q}`, label: "Quotation", name: "New quotation", icon: "plus" });
  add(isCustomer && allow("sales-orders", "write"), { key: "sales-order", href: `/sales-orders/new${q}`, label: "Sales order", name: "New sales order", icon: "plus" });
  add(isCustomer && allow("invoices", "write"), { key: "invoice", href: `/invoices/new${q}`, label: "Invoice", name: "New invoice", icon: "plus", primary: true });
  add(isCustomer && allow("payments", "write"), { key: "receipt", href: `/payments/new${q}`, label: "Receive payment", name: "Receive payment", icon: "banknote" });
  add(isSupplier && allow("purchase-orders", "write"), { key: "purchase-order", href: `/purchase-orders/new${q}`, label: "Purchase order", name: "New purchase order", icon: "plus", primary: !isCustomer });
  add(isSupplier && allow("vendor-bills", "write"), { key: "vendor-bill", href: `/vendor-bills/new${q}`, label: "Vendor bill", name: "New vendor bill", icon: "plus" });
  // Challans go to customers (approval, samples, supply) and suppliers (job work, repair) alike.
  add(allow("delivery-challans", "write"), { key: "delivery-challan", href: `/delivery-challans/new${q}`, label: "Delivery challan", name: "New delivery challan", icon: "plus" });
  return out;
}

/** CRM tab shortcuts: deals are for customers; tasks can follow up with any party. */
export function partyCrmLinks(party: PartyLike, allow: Allow): CreateLink[] {
  if (!party.isActive || !allow("crm", "write")) return [];
  const q = `?partyId=${party.id}`;
  const out: CreateLink[] = [];
  if (party.type !== "SUPPLIER") out.push({ key: "deal", href: `/crm/deals/new${q}`, label: "Deal", name: "New deal", icon: "plus" });
  out.push({ key: "task", href: `/crm/tasks/new${q}`, label: "Task", name: "New task", icon: "plus" });
  return out;
}

/**
 * Round-2 module shortcuts, shown after the create links: proforma, customer advance, service call,
 * service contract and project for customers; RFQ and supplier advance for suppliers. Same rules as
 * partyCreateLinks (none for an inactive party, each gated by write on its module); every target
 * page reads the query and preselects the party.
 */
export function partyModuleLinks(party: PartyLike, allow: Allow): CreateLink[] {
  if (!party.isActive) return [];
  const isCustomer = party.type !== "SUPPLIER";
  const isSupplier = party.type !== "CUSTOMER";
  const id = party.id;
  const out: CreateLink[] = [];
  const add = (cond: boolean, link: CreateLink) => { if (cond) out.push(link); };
  add(isCustomer && allow("proforma-invoices", "write"), { key: "proforma", href: `/proforma-invoices/new?partyId=${id}`, label: "Proforma", name: "New proforma invoice", icon: "plus" });
  add(isCustomer && allow("advances", "write"), { key: "advance-received", href: `/advances/new?direction=RECEIVED&partyId=${id}`, label: "Receive advance", name: "Receive customer advance", icon: "banknote" });
  add(isCustomer && allow("service-calls", "write"), { key: "service-call", href: `/service-calls/new?partyId=${id}`, label: "Service call", name: "New service call", icon: "plus" });
  add(isCustomer && allow("service-calls", "write"), { key: "service-contract", href: `/service-calls/contracts/new?partyId=${id}`, label: "Service contract", name: "New service contract", icon: "plus" });
  add(isCustomer && allow("pm", "write"), { key: "project", href: `/pm/projects/new?partyId=${id}`, label: "Project", name: "New project", icon: "plus" });
  add(isSupplier && allow("rfqs", "write"), { key: "rfq", href: `/rfqs/new?supplierId=${id}`, label: "RFQ", name: "New request for quotation", icon: "plus" });
  add(isSupplier && allow("advances", "write"), { key: "advance-paid", href: `/advances/new?direction=PAID&partyId=${id}`, label: "Pay advance", name: "Pay supplier advance", icon: "banknote" });
  return out;
}

export type RecordLink = { key: string; href: string; label: string };

/** The advances list tab a party's advances live on. */
export function advanceTabOf(type: string): "customer" | "supplier" | "all" {
  return type === "SUPPLIER" ? "supplier" : type === "CUSTOMER" ? "customer" : "all";
}

/**
 * Read-only lists of the party's round-2 records, each list page filtered to the party (inactive
 * parties keep them: their history stays visible). Each is gated by read on its module.
 */
export function partyRecordLinks(party: { id: number; type: string; name: string }, allow: Allow): RecordLink[] {
  const isCustomer = party.type !== "SUPPLIER";
  const isSupplier = party.type !== "CUSTOMER";
  const id = party.id;
  const out: RecordLink[] = [];
  const add = (cond: boolean, link: RecordLink) => { if (cond) out.push(link); };
  add(isCustomer && allow("proforma-invoices"), { key: "proformas", href: `/proforma-invoices?partyId=${id}`, label: "Proforma invoices" });
  add(isCustomer && allow("service-calls"), { key: "service-calls", href: `/service-calls?partyId=${id}`, label: "Service calls" });
  add(isCustomer && allow("service-calls"), { key: "service-contracts", href: `/service-calls/contracts?partyId=${id}`, label: "Service contracts" });
  add(allow("advances"), { key: "advances", href: `/advances?tab=${advanceTabOf(party.type)}&partyId=${id}`, label: "Advances" });
  add(isSupplier && allow("rfqs"), { key: "rfqs", href: `/rfqs?supplierId=${id}`, label: "RFQs" });
  // The vendor price list filters on text (supplier or item), so it is searched by the party's name.
  add(isSupplier && allow("rfqs"), { key: "vendor-prices", href: `/vendor-prices?q=${encodeURIComponent(party.name)}`, label: "Vendor prices" });
  // TDS is deducted on what we pay, so the register is a supplier-side view.
  add(isSupplier && allow("tds"), { key: "tds", href: `/tds?party=${id}`, label: "TDS deducted" });
  return out;
}

type Amount = number | string | { toString(): string } | null | undefined;
export type OpenAdvanceRow = { direction: string; amount: Amount; adjustedAmount: Amount; refundedAmount: Amount };
export type AdvanceKpi = { key: "advance-received" | "advance-paid"; label: string; balance: number; open: number; href: string };

/**
 * "Advance balance" KPIs, one per side the party trades on (received from a customer, paid to a
 * supplier): the unadjusted balance (amount − adjusted − refunded) summed over the party's open
 * advances, which the caller loads (statuses OPEN / PARTIALLY_ADJUSTED). Each links to that tab of
 * the advances list, filtered to the party.
 */
export function partyAdvanceKpis(party: { id: number; type: string }, openAdvances: OpenAdvanceRow[]): AdvanceKpi[] {
  const both = party.type === "BOTH";
  const side = (direction: "RECEIVED" | "PAID") => {
    const balances = openAdvances.filter((a) => a.direction === direction).map((a) => advanceBalance(a)).filter((b) => b > ADVANCE_EPS);
    return { balance: money2(balances.reduce((s, b) => s + b, 0)), open: balances.length };
  };
  const out: AdvanceKpi[] = [];
  if (party.type !== "SUPPLIER") {
    out.push({ key: "advance-received", label: both ? "Advance received" : "Advance balance", ...side("RECEIVED"), href: `/advances?tab=customer&partyId=${party.id}` });
  }
  if (party.type !== "CUSTOMER") {
    out.push({ key: "advance-paid", label: both ? "Advance paid" : "Advance balance", ...side("PAID"), href: `/advances?tab=supplier&partyId=${party.id}` });
  }
  return out;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Challan statuses whose goods never left, or came back on cancel (the issue's stock-out is reversed). */
const NOTHING_SENT_STATUSES: readonly string[] = ["DRAFT", "CANCELLED"];

/**
 * Quantities of a challan: `planned` is what its lines list; `sent` what actually went out (none
 * for a draft, which has not been issued, or a cancelled challan, whose stock movement was
 * reversed); `stillOut` what an issued or partly returned returnable challan still has with the party.
 */
export function challanQtyOut(dc: {
  challanType: string; status: string; lines: { qty: unknown; returnedQty: unknown }[];
}): { planned: number; sent: number; stillOut: number } {
  const planned = r3(dc.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0));
  const sent = NOTHING_SENT_STATUSES.includes(dc.status) ? 0 : planned;
  const open = dc.challanType === "RETURNABLE" && (OPEN_RETURNABLE_STATUSES as readonly string[]).includes(dc.status);
  const stillOut = open ? r3(dc.lines.reduce((s, l) => s + lineOutstanding(l), 0)) : 0;
  return { planned, sent, stillOut };
}
