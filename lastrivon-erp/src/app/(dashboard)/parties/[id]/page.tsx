import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import type { Prisma } from "@prisma/client";
import {
  AlertTriangle, ArrowLeft, BadgeCheck, Banknote, ChevronRight, ExternalLink, FileText, Landmark, Mail, MapPin, MessageCircle, NotebookPen,
  Pencil, Phone, Plus, ShieldCheck, Users,
} from "lucide-react";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { Badge, cn } from "@/components/ui";
import { SimpleAttachmentPanel } from "@/components/SimpleAttachmentPanel";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtDate, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { effectiveInvoiceStatus, invoiceOutstanding, POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { OPEN_VENDOR_BILL_STATUSES, POSTED_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "@/lib/vendorBill";
import {
  bankAccountTypeLabel, gstRegTypeLabel, msmeTypeLabel, partyCategoryLabel, partyTypeLabel, stateLabel, tdsSectionLabel, whatsappNumber,
} from "@/lib/partyMaster";
import { buildPartyStatement, computePartyBalances, ledgerSidesOf, type LedgerSide } from "@/lib/partyLedger";
import { VENDOR_SCORE_MIN_RECEIPTS, VENDOR_SCORE_WEIGHTS, vendorScorecard } from "@/lib/vendorScore";
import {
  AgingStrip, DrCr, InfoCard, InfoRows, KpiCard, MiniTable, ScoreBar, StatementTable, TabNav, type MiniRow,
} from "@/components/party/party360";
import {
  challanQtyOut, partyAdvanceKpis, partyCreateLinks, partyCrmLinks, partyModuleLinks, partyRecordLinks, type Allow, type CreateLink,
} from "@/components/party/party360Data";
import { dcStatusLabel, isChallanOverdue, purposeLabel, typeLabel } from "@/components/dc/meta";
import { ACTIONABLE_ADVANCE_STATUSES } from "@/lib/advances";
import { PartyAddressesPanel, type PartyAddressRow } from "@/components/party/PartyAddressesPanel";
import { partyAddresses } from "@/server/api/partyAddresses";

export const dynamic = "force-dynamic";

const TABS = ["overview", "transactions", "ledger", "documents", "crm", "scorecard"] as const;
type Tab = (typeof TABS)[number];

function fyStart(): Date {
  const [y, m] = todayISO().split("-").map(Number);
  return new Date(`${m >= 4 ? y : y - 1}-04-01T00:00:00.000Z`);
}

function maskAccount(no: string | null): string {
  if (!no) return "";
  return no.length <= 4 ? no : `${"•".repeat(Math.min(8, no.length - 4))}${no.slice(-4)}`;
}

function telHref(raw: string | null | undefined) {
  return raw ? `tel:${raw.replace(/[^\d+]/g, "")}` : undefined;
}

export default async function PartyDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string }> }) {
  const user = await requirePageAccess("parties");
  const { id } = await params;
  const sp = await searchParams;
  const partyId = posInt(id);
  if (!partyId) notFound();

  const p = await prisma.party.findUnique({
    where: { id: partyId },
    include: { salesperson: { select: { name: true } }, contacts: { orderBy: [{ isPrimary: "desc" }, { name: "asc" }] } },
  });
  if (!p) notFound();

  const r = user.role;
  const allow: Allow = (module, action = "read") => can(r, module, action);
  const perm = {
    writeParty: can(r, "parties", "write"),
    invoices: can(r, "invoices", "read"),
    quotations: can(r, "quotations", "read"),
    salesOrders: can(r, "sales-orders", "read"),
    payments: can(r, "payments", "read"),
    salesReturns: can(r, "sales-returns", "read"),
    pos: can(r, "purchase-orders", "read"),
    grn: can(r, "grn", "read"),
    bills: can(r, "vendor-bills", "read"), writeBills: can(r, "vendor-bills", "write"),
    purchaseReturns: can(r, "purchase-returns", "read"),
    challans: can(r, "delivery-challans", "read"),
    crm: can(r, "crm", "read"),
    reports: can(r, "reports", "read"),
  };
  // New-document shortcuts (each form preselects the party from ?partyId=); none for an inactive party.
  const createLinks = partyCreateLinks(p, allow);
  // Round-2 modules (proforma, advances, service, projects, RFQs) after them, then read-only lists.
  const moduleLinks = partyModuleLinks(p, allow);
  const recordLinks = partyRecordLinks(p, allow);
  const createBlocked = !p.isActive
    && (partyCreateLinks({ ...p, isActive: true }, allow).length > 0 || partyModuleLinks({ ...p, isActive: true }, allow).length > 0);
  const seeAdvances = allow("advances");
  const isCustomer = p.type !== "SUPPLIER";
  const isSupplier = p.type !== "CUSTOMER";
  const seeSales = isCustomer && perm.invoices;
  const seePurchases = isSupplier && perm.bills;
  const seeMoney = perm.invoices || perm.bills;

  const available: Tab[] = TABS.filter((t) =>
    t === "crm" ? perm.crm : t === "scorecard" ? isSupplier && perm.grn : t === "ledger" ? seeMoney : true);
  const tab: Tab = available.includes(sp.tab as Tab) ? (sp.tab as Tab) : "overview";
  const base = `/parties/${p.id}`;
  const since = fyStart();

  const zero = Promise.resolve(null);
  const [company, balanceMap, billed, billedFy, received, openSo, openPo, purchased, paidOut, attachmentCount, crmCount, openBills, openAdvances] = await Promise.all([
    prisma.company.findFirst({ select: { name: true } }),
    seeMoney ? computePartyBalances(prisma, [p]) : Promise.resolve(null),
    seeSales ? prisma.salesInvoice.aggregate({ where: { partyId, status: { in: POSTED_INVOICE_STATUSES } }, _sum: { total: true }, _count: { _all: true } }) : zero,
    seeSales ? prisma.salesInvoice.aggregate({ where: { partyId, status: { in: POSTED_INVOICE_STATUSES }, date: { gte: since } }, _sum: { total: true } }) : zero,
    isCustomer && perm.payments ? prisma.payment.aggregate({ where: { partyId, direction: "RECEIPT" }, _sum: { amount: true }, _max: { date: true } }) : zero,
    isCustomer && perm.salesOrders ? prisma.salesOrder.aggregate({ where: { partyId, status: { in: ["CONFIRMED", "PROCESSING"] } }, _sum: { total: true }, _count: { _all: true } }) : zero,
    isSupplier && perm.pos ? prisma.purchaseOrder.aggregate({ where: { partyId, status: { in: ["PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED"] } }, _sum: { total: true }, _count: { _all: true } }) : zero,
    seePurchases ? prisma.vendorBill.aggregate({ where: { partyId, status: { in: POSTED_VENDOR_BILL_STATUSES } }, _sum: { total: true }, _count: { _all: true } }) : zero,
    isSupplier && perm.bills ? prisma.payment.aggregate({ where: { partyId, direction: "PAYMENT" }, _sum: { amount: true } }) : zero,
    prisma.attachment.count({ where: { refType: "PARTY", refId: partyId } }),
    perm.crm
      ? Promise.all([
          prisma.lead.count({ where: { partyId } }), prisma.deal.count({ where: { partyId } }),
          prisma.crmTask.count({ where: { partyId } }), prisma.crmActivity.count({ where: { partyId } }),
        ]).then((c) => c.reduce((a, b) => a + b, 0))
      : Promise.resolve(0),
    when(seePurchases && perm.writeBills, () => prisma.vendorBill.findMany({
      where: { partyId, status: { in: OPEN_VENDOR_BILL_STATUSES } }, orderBy: [{ dueDate: "asc" }, { date: "asc" }], take: 1, select: { id: true, number: true },
    })),
    // Open advances (still carrying a balance to adjust or refund) for the "Advance balance" KPIs.
    when(seeAdvances, () => prisma.partyAdvance.findMany({
      where: { partyId, status: { in: [...ACTIONABLE_ADVANCE_STATUSES] } },
      select: { direction: true, amount: true, adjustedAmount: true, refundedAmount: true },
    })),
  ]);
  const advanceKpis = seeAdvances ? partyAdvanceKpis(p, openAdvances) : [];
  const bal = balanceMap?.get(p.id) ?? { receivable: 0, payable: 0, net: 0, overdue: 0, openInvoices: 0, openBills: 0 };
  const limit = Number(p.creditLimit ?? 0);
  const used = limit > 0 ? Math.max(0, bal.receivable) / limit : 0;
  const overLimit = limit > 0 && bal.receivable > limit + 0.005;

  // ── contact shortcuts ──
  const primary = p.contacts.find((c) => c.isPrimary) ?? p.contacts[0];
  const phone = p.mobile || p.phone || primary?.phone || null;
  const email = p.email || primary?.email || null;
  const wa = whatsappNumber(p.mobile || primary?.phone || p.phone);
  const greetName = p.contactPerson || primary?.name || p.nickName || p.name;
  const shipToAddresses = tab === "overview" ? await partyAddresses(p.id, true) : [];
  const companyName = company?.name ?? "us";
  const waText = isCustomer && bal.receivable > 0.5
    ? `Dear ${greetName}, this is a gentle reminder from ${companyName}: ${fmtMoney(bal.receivable)} is outstanding on your account` +
      `${bal.overdue > 0.5 ? `, of which ${fmtMoney(bal.overdue)} is overdue` : ""}. Kindly arrange the payment at the earliest. Thank you.`
    : `Dear ${greetName}, greetings from ${companyName}.`;
  const waHref = wa ? `https://wa.me/${wa}?text=${encodeURIComponent(waText)}` : null;

  const tabs = available.map((t) => ({
    key: t,
    label: { overview: "Overview", transactions: "Transactions", ledger: "Ledger", documents: "Documents", crm: "CRM", scorecard: "Vendor scorecard" }[t],
    count: t === "documents" ? attachmentCount : t === "crm" ? crmCount : undefined,
  }));

  const actionCls = "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium";
  const primaryCls = cn(actionCls, "bg-indigo-600 text-white hover:bg-indigo-700");
  const secondaryCls = cn(actionCls, "bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50");

  return (
    <div className="space-y-5">
      {/* ── header ── */}
      <div>
        <Link href={isCustomer && !isSupplier ? "/parties?type=CUSTOMER" : isSupplier && !isCustomer ? "/parties?type=SUPPLIER" : "/parties"}
          className="mb-2 inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-700">
          <ArrowLeft className="h-3.5 w-3.5" />Customers & Suppliers
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-slate-900">{p.name}</h1>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
              <span className="font-mono font-medium text-slate-700">{p.code}</span>
              {p.nickName && <span>· “{p.nickName}”</span>}
              {p.legalName && p.legalName !== p.name && <span>· {p.legalName}</span>}
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Badge status="PLAIN" label={partyTypeLabel(p.type)} />
              {p.category && <Badge status="PLAIN" label={partyCategoryLabel(p.category)} />}
              <Badge status={p.isActive ? "ACTIVE" : "INACTIVE"} label={p.isActive ? "Active" : "Inactive"} />
              <Badge status={p.gstin ? "APPROVED" : "PLAIN"} label={gstRegTypeLabel(p.gstRegType) || "GST: not set"} />
              {p.msmeType && <Badge status="CONFIRMED" label={`MSME · ${msmeTypeLabel(p.msmeType)}`} />}
              {overLimit && <Badge status="OVERDUE" label="Over credit limit" />}
              {bal.overdue > 0.5 && <Badge status="OVERDUE" label={`${fmtMoney(bal.overdue)} overdue`} />}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {phone && <a href={telHref(phone)} className={secondaryCls} title={`Call ${phone}`}><Phone className="h-4 w-4" />Call</a>}
            {email && <a href={`mailto:${email}`} className={secondaryCls} title={`Email ${email}`}><Mail className="h-4 w-4" />Email</a>}
            {waHref && (
              <a href={waHref} target="_blank" rel="noopener noreferrer" className={cn(actionCls, "bg-emerald-600 text-white hover:bg-emerald-700")}
                title={isCustomer && bal.receivable > 0.5 ? "Send a payment reminder on WhatsApp" : "Message on WhatsApp"}>
                <MessageCircle className="h-4 w-4" />{isCustomer && bal.receivable > 0.5 ? "WhatsApp reminder" : "WhatsApp"}
              </a>
            )}
            {perm.writeParty && <Link href={`${base}/edit`} className={secondaryCls}><Pencil className="h-4 w-4" />Edit</Link>}
          </div>
        </div>
        {/* quick create — each form reads ?partyId= and preselects this party */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {createLinks.map((l) => (
            <Link key={l.key} href={l.href} aria-label={l.name !== l.label ? l.name : undefined} className={l.primary ? primaryCls : secondaryCls}>
              <CreateIcon link={l} className="h-4 w-4" />{l.label}
            </Link>
          ))}
          {createLinks.length > 0 && moduleLinks.length > 0 && <span className="mx-0.5 hidden h-5 w-px bg-slate-200 sm:block" aria-hidden="true" />}
          {moduleLinks.map((l) => (
            <Link key={l.key} href={l.href} aria-label={l.name !== l.label ? l.name : undefined} className={secondaryCls}>
              <CreateIcon link={l} className="h-4 w-4" />{l.label}
            </Link>
          ))}
          {openBills[0] && <Link href={`/vendor-bills/${openBills[0].id}`} className={secondaryCls} title={`Pay the oldest open bill ${openBills[0].number}`}><Banknote className="h-4 w-4" />Pay bill {openBills[0].number}</Link>}
          {seeMoney && perm.reports && <Link href={`/reports/party-ledger?partyId=${p.id}`} className={secondaryCls}><FileText className="h-4 w-4" />Statement</Link>}
          {createBlocked && <span className="text-xs text-slate-500">Inactive party — reactivate it to create new documents for it.</span>}
        </div>
        {recordLinks.length > 0 && (
          <nav aria-label="Related records" className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="text-slate-400">Also see</span>
            {recordLinks.map((l) => (
              <Link key={l.key} href={l.href} className="inline-flex items-center gap-0.5 font-medium text-indigo-700 hover:underline">
                {l.label}<ChevronRight className="h-3 w-3" aria-hidden="true" />
              </Link>
            ))}
          </nav>
        )}
      </div>

      {/* ── KPIs ── */}
      {(seeMoney || advanceKpis.length > 0) && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
          {seeSales && (
            <>
              <KpiCard label="Billed" value={fmtMoney(Number(billed?._sum.total ?? 0))} sub={`${billed?._count._all ?? 0} invoices · ${fmtMoney(Number(billedFy?._sum.total ?? 0))} this FY`} />
              <KpiCard label="Received" value={fmtMoney(Number(received?._sum.amount ?? 0))} tone="emerald"
                sub={received?._max.date ? `last on ${fmtDate(received._max.date)}` : "no receipts yet"} />
              <KpiCard label="Outstanding" value={<DrCr side="CUSTOMER" value={bal.receivable} />} tone={bal.receivable > 0.5 ? "amber" : "slate"}
                sub={`${bal.openInvoices} open invoice${bal.openInvoices === 1 ? "" : "s"}`} href={`${base}?tab=ledger`} />
              <KpiCard label="Overdue" value={fmtMoney(bal.overdue)} tone={bal.overdue > 0.5 ? "rose" : "slate"} sub={bal.overdue > 0.5 ? "past the due date" : "nothing overdue"} />
              <KpiCard label="Credit used" value={limit > 0 ? `${Math.round(used * 100)}%` : "No limit"} tone={overLimit ? "rose" : used >= 0.8 ? "amber" : "slate"}
                bar={limit > 0 ? { pct: used, tone: overLimit ? "rose" : used >= 0.8 ? "amber" : "emerald" } : undefined}
                sub={limit > 0 ? `of ${fmtMoney(limit)}${p.creditDays ? ` · ${p.creditDays} days` : ""}` : p.creditDays ? `${p.creditDays} credit days` : "set a limit in Edit"} />
            </>
          )}
          {isCustomer && perm.salesOrders && (
            <KpiCard label="Open sales orders" value={openSo?._count._all ?? 0} sub={fmtMoney(Number(openSo?._sum.total ?? 0))} tone="indigo" />
          )}
          {isSupplier && perm.pos && (
            <KpiCard label="Open POs" value={openPo?._count._all ?? 0} sub={fmtMoney(Number(openPo?._sum.total ?? 0))} tone="indigo" />
          )}
          {seePurchases && (
            <>
              <KpiCard label="Purchases" value={fmtMoney(Number(purchased?._sum.total ?? 0))} sub={`${purchased?._count._all ?? 0} bills · paid ${fmtMoney(Number(paidOut?._sum.amount ?? 0))}`} />
              <KpiCard label="Payable" value={<DrCr side="SUPPLIER" value={bal.payable} />} tone={bal.payable > 0.5 ? "violet" : "slate"}
                sub={`${bal.openBills} open bill${bal.openBills === 1 ? "" : "s"}`} href={`${base}?tab=ledger`} />
            </>
          )}
          {advanceKpis.map((k) => (
            <KpiCard key={k.key} label={k.label} value={fmtMoney(k.balance)} href={k.href}
              tone={k.balance > 0.5 ? (k.key === "advance-received" ? "emerald" : "violet") : "slate"}
              sub={k.open ? `${k.open} open advance${k.open === 1 ? "" : "s"} to adjust` : "no open advance"} />
          ))}
        </div>
      )}

      <div>
        <TabNav tabs={tabs} active={tab} base={base} />
        {tab === "overview" && (
          <Overview party={p} canSeeBank={perm.writeParty} primaryPhone={phone} waNumber={wa}
            addresses={shipToAddresses} canWriteAddresses={perm.writeParty} />
        )}
        {tab === "transactions" && <Transactions partyId={p.id} isCustomer={isCustomer} isSupplier={isSupplier} perm={perm} role={r} />}
        {tab === "ledger" && <LedgerTab party={p} sides={ledgerSidesOf(p.type).filter((s) => (s === "CUSTOMER" ? perm.invoices : perm.bills))} reports={perm.reports} role={r} />}
        {tab === "documents" && <DocumentsTab partyId={p.id} canUpload={perm.writeParty} />}
        {tab === "crm" && <CrmTab partyId={p.id} links={partyCrmLinks(p, allow)} role={r} />}
        {tab === "scorecard" && <ScorecardTab partyId={p.id} />}
      </div>
      {/* Round 3 · A2: who changed the master and what (bank account numbers masked for viewers without party write) */}
      {tab === "overview" && <AuditHistory entity="Party" id={p.id} defaultOpen={false} />}
    </div>
  );
}

/* ───────────────────────── tabs ───────────────────────── */

type PartyRow = Prisma.PartyGetPayload<{ include: { salesperson: { select: { name: true } }; contacts: true } }>;

/** Run the query only when the viewer may see it (typed empty list otherwise). */
function when<T>(allowed: boolean, query: () => Promise<T[]>): Promise<T[]> {
  return allowed ? query() : Promise.resolve([]);
}

function CreateIcon({ link, className }: { link: CreateLink; className: string }) {
  return link.icon === "banknote" ? <Banknote className={className} aria-hidden="true" /> : <Plus className={className} aria-hidden="true" />;
}

function Overview({ party: p, canSeeBank, primaryPhone, waNumber, addresses, canWriteAddresses }: {
  party: PartyRow; canSeeBank: boolean; primaryPhone: string | null; waNumber: string | null;
  addresses: PartyAddressRow[]; canWriteAddresses: boolean;
}) {
  const billing = [p.addressLine, p.addressLine2, [p.city, p.district].filter(Boolean).join(", "), [stateLabel(p.stateCode), p.pincode].filter(Boolean).join(" – "), p.country !== "India" ? p.country : ""]
    .filter(Boolean);
  const shipping = p.shipSameAsBilling ? null : [p.shipName, p.shipAddressLine, p.shipAddressLine2, p.shipCity, [stateLabel(p.shipStateCode), p.shipPincode].filter(Boolean).join(" – ")].filter(Boolean);
  const opening = Number(p.openingBalance ?? 0);
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <InfoCard title="Contact" icon={<Phone className="h-4 w-4" />}>
        <InfoRows rows={[
          ["Contact person", p.contactPerson],
          ["Mobile", p.mobile ? <a href={telHref(p.mobile)} className="text-indigo-700 hover:underline">{p.mobile}</a> : null],
          ["Phone", p.phone ? <a href={telHref(p.phone)} className="text-indigo-700 hover:underline">{p.phone}</a> : null],
          ["Alt. phone", p.altPhone],
          ["Email", p.email ? <a href={`mailto:${p.email}`} className="break-all text-indigo-700 hover:underline">{p.email}</a> : null],
          ["Website", p.website ? <a href={/^https?:\/\//i.test(p.website) ? p.website : `https://${p.website}`} target="_blank" rel="noopener noreferrer" className="inline-flex min-w-0 max-w-full items-center gap-1 break-all text-indigo-700 hover:underline">{p.website}<ExternalLink className="h-3 w-3" /></a> : null],
          ["Salesperson", p.salesperson?.name],
          ["WhatsApp", waNumber ? `+${waNumber}` : primaryPhone ? "Not a mobile number" : null],
        ]} />
      </InfoCard>

      <InfoCard title="Addresses" icon={<MapPin className="h-4 w-4" />}>
        <div className="space-y-3 text-sm">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Billing</div>
            {billing.length ? billing.map((l, i) => <div key={i} className="text-slate-800">{l}</div>) : <div className="text-slate-400">No address yet</div>}
          </div>
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Shipping / consignee</div>
            {shipping === null ? <div className="text-slate-500">Same as billing</div> : shipping.map((l, i) => <div key={i} className="text-slate-800">{l}</div>)}
            {!p.shipSameAsBilling && p.shipGstin && <div className="mt-0.5 font-mono text-xs text-slate-500">GSTIN {p.shipGstin}</div>}
          </div>
          {p.transporterName && <div className="text-xs text-slate-500">Preferred transporter: <span className="font-medium text-slate-700">{p.transporterName}</span></div>}
        </div>
      </InfoCard>

      <InfoCard title="GST & compliance" icon={<BadgeCheck className="h-4 w-4" />}>
        <InfoRows rows={[
          ["Registration", gstRegTypeLabel(p.gstRegType)],
          ["GSTIN", p.gstin ? <span className="font-mono">{p.gstin}</span> : "Unregistered"],
          ["State", stateLabel(p.stateCode)],
          ["PAN", p.panNo ? <span className="font-mono">{p.panNo}</span> : null],
          ["TAN", p.tanNo],
          ["CIN", p.cinNo],
          ["MSME", p.msmeType ? `${msmeTypeLabel(p.msmeType)}${p.udyamNo ? ` · ${p.udyamNo}` : ""}` : null],
          ["TDS", p.tdsApplicable ? tdsSectionLabel(p.tdsSection) || "Applicable" : null],
          ["TCS", p.tcsApplicable ? "Applicable" : null],
          ["MSEB consumer no.", p.msebNo],
          ["Tally ledger", p.tallyLedgerName],
        ]} />
      </InfoCard>

      <InfoCard title="Bank details" icon={<Landmark className="h-4 w-4" />}>
        {p.bankAccountNo || p.upiId ? (
          <InfoRows rows={[
            ["Bank", p.bankName],
            ["Branch", p.bankBranch],
            ["IFSC", p.bankIfsc ? <span className="font-mono">{p.bankIfsc}</span> : null],
            ["Account holder", p.bankAccountName],
            ["Account no.", p.bankAccountNo ? <span className="font-mono">{canSeeBank ? p.bankAccountNo : maskAccount(p.bankAccountNo)}</span> : null],
            ["Account type", bankAccountTypeLabel(p.bankAccountType)],
            ["UPI", p.upiId],
          ]} />
        ) : <p className="text-sm text-slate-400">No bank details yet{canSeeBank ? " — add them in Edit for vendor payments and refunds." : "."}</p>}
      </InfoCard>

      <InfoCard title="Credit & terms" icon={<Banknote className="h-4 w-4" />}>
        <InfoRows rows={[
          ["Credit limit", Number(p.creditLimit ?? 0) > 0 ? fmtMoney(Number(p.creditLimit)) : "No limit"],
          ["Credit days", p.creditDays ? `${p.creditDays} days` : "Immediate"],
          ["Payment terms", p.paymentTerms],
          ["Discount", p.discountPct != null && Number(p.discountPct) > 0 ? `${Number(p.discountPct)}%` : null],
          ["Opening balance", opening > 0 ? `${fmtMoney(opening)} ${p.openingBalanceType === "CR" ? "Cr (we owe)" : "Dr (they owe)"}` : null],
          ["Created", fmtDate(p.createdAt)],
        ]} />
      </InfoCard>

      <InfoCard title="Contact persons" icon={<Users className="h-4 w-4" />}>
        {p.contacts.length === 0 ? (
          <p className="text-sm text-slate-400">No contact persons yet.</p>
        ) : (
          <ul className="divide-y divide-slate-50">
            {p.contacts.map((c) => {
              const cWa = whatsappNumber(c.phone);
              return (
                <li key={c.id} className="py-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-slate-800">{c.name}</span>
                    {c.isPrimary && <span className="rounded-full bg-indigo-50 px-1.5 text-[10px] font-semibold text-indigo-700">Primary</span>}
                  </div>
                  <div className="text-xs text-slate-500">{[c.designation, c.department].filter(Boolean).join(" · ")}</div>
                  <div className="mt-0.5 flex flex-wrap gap-3 text-xs">
                    {c.phone && <a href={telHref(c.phone)} className="text-indigo-700 hover:underline">{c.phone}</a>}
                    {c.email && <a href={`mailto:${c.email}`} className="min-w-0 break-all text-indigo-700 hover:underline">{c.email}</a>}
                    {cWa && <a href={`https://wa.me/${cWa}`} target="_blank" rel="noopener noreferrer" className="text-emerald-700 hover:underline">WhatsApp</a>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </InfoCard>

      {/* Round 6: ship-to (consignee) addresses used by sales orders, invoices and dispatch challans */}
      <PartyAddressesPanel partyId={p.id} addresses={addresses} canWrite={canWriteAddresses && p.isActive} />

      {p.remarks && (
        <InfoCard title="Internal notes" icon={<NotebookPen className="h-4 w-4" />} className="lg:col-span-3">
          <p className="whitespace-pre-wrap text-sm text-slate-700">{p.remarks}</p>
          <p className="mt-2 text-[11px] text-slate-400">Internal only — never printed on documents.</p>
        </InfoCard>
      )}
    </div>
  );
}

type Perm = Record<string, boolean>;

async function Transactions({ partyId, isCustomer, isSupplier, perm, role }: { partyId: number; isCustomer: boolean; isSupplier: boolean; perm: Perm; role: string }) {
  const take = 15;
  const [quotes, orders, invoices, receipts, salesReturns, pos, grns, bills, payments, purchaseReturns, challans] = await Promise.all([
    when(isCustomer && perm.quotations, () => prisma.quotation.findMany({ where: { partyId }, orderBy: { date: "desc" }, take })),
    when(isCustomer && perm.salesOrders, () => prisma.salesOrder.findMany({ where: { partyId }, orderBy: { date: "desc" }, take })),
    when(isCustomer && perm.invoices, () => prisma.salesInvoice.findMany({ where: { partyId }, orderBy: { date: "desc" }, take })),
    when(isCustomer && perm.payments, () => prisma.payment.findMany({
      where: { partyId, direction: "RECEIPT" }, orderBy: { date: "desc" }, take,
      include: { invoice: { select: { number: true } }, allocations: { select: { invoice: { select: { number: true } }, vendorBill: { select: { number: true } } } } },
    })),
    when(isCustomer && perm.salesReturns, () => prisma.salesReturn.findMany({ where: { partyId }, orderBy: { date: "desc" }, take })),
    when(isSupplier && perm.pos, () => prisma.purchaseOrder.findMany({ where: { partyId }, orderBy: { date: "desc" }, take })),
    when(isSupplier && perm.grn, () => prisma.gRN.findMany({ where: { partyId }, orderBy: { date: "desc" }, take, include: { po: { select: { number: true } } } })),
    when(isSupplier && perm.bills, () => prisma.vendorBill.findMany({ where: { partyId }, orderBy: { date: "desc" }, take })),
    when(isSupplier && perm.bills, () => prisma.payment.findMany({
      where: { partyId, direction: "PAYMENT" }, orderBy: { date: "desc" }, take,
      include: { vendorBill: { select: { id: true, number: true } }, allocations: { select: { vendorBill: { select: { number: true } } } } },
    })),
    when(isSupplier && perm.purchaseReturns, () => prisma.purchaseReturn.findMany({ where: { partyId }, orderBy: { date: "desc" }, take })),
    // Delivery challans go to customers and suppliers alike (job work, repair, approval, samples).
    when(perm.challans, () => prisma.deliveryChallan.findMany({
      where: { partyId }, orderBy: [{ date: "desc" }, { id: "desc" }], take,
      select: {
        id: true, number: true, date: true, challanType: true, purpose: true, status: true, expectedReturnDate: true,
        lines: { select: { qty: true, returnedQty: true } },
      },
    })),
  ]);
  const st = (s: string) => <Badge status={s} />;
  const sections: ReactNode[] = [];
  const today = todayISO();

  if (isCustomer && perm.quotations) sections.push(
    <MiniTable key="q" role={role} title="Quotations" columns={["Number", "Date", "Valid till", "Total", "Status"]} right={[3]} emptyText="No quotations yet."
      rows={quotes.map((q): MiniRow => ({ key: q.id, href: `/quotations/${q.id}`, cells: [q.number, fmtDate(q.date), fmtDate(q.validTill), fmtMoney(Number(q.total)), st(q.status)] }))} />);
  if (isCustomer && perm.salesOrders) sections.push(
    <MiniTable key="so" role={role} title="Sales orders" columns={["Number", "Date", "Total", "Status"]} right={[2]} emptyText="No sales orders yet."
      rows={orders.map((o): MiniRow => ({ key: o.id, href: `/sales-orders/${o.id}`, cells: [o.number, fmtDate(o.date), fmtMoney(Number(o.total)), st(o.status)] }))} />);
  if (isCustomer && perm.invoices) sections.push(
    <MiniTable key="inv" role={role} title="Invoices" columns={["Number", "Date", "Due", "Total", "Outstanding", "Status"]} right={[3, 4]} emptyText="No invoices yet."
      rows={invoices.map((i): MiniRow => {
        const status = effectiveInvoiceStatus(i);
        const open = ["DRAFT", "CANCELLED"].includes(i.status) ? 0 : invoiceOutstanding(i);
        return { key: i.id, href: `/invoices/${i.id}`, cells: [i.number, fmtDate(i.date), fmtDate(i.dueDate), fmtMoney(Number(i.total)), open > 0.005 ? <span className={status === "OVERDUE" ? "font-semibold text-rose-600" : ""}>{fmtMoney(open)}</span> : "—", st(status)] };
      })} />);
  if (isCustomer && perm.payments) sections.push(
    <MiniTable key="rc" role={role} title="Receipts" columns={["Number", "Date", "Mode", "Against", "Amount"]} right={[4]} emptyText="No receipts yet."
      rows={receipts.map((x): MiniRow => ({
        key: x.id, cells: [x.number, fmtDate(x.date), x.mode, x.allocations.length ? x.allocations.map((a) => a.invoice?.number ?? a.vendorBill?.number ?? "bill").join(", ") : x.invoice?.number ?? "On account", fmtMoney(Number(x.amount))],
      }))} />);
  if (isCustomer && perm.salesReturns && salesReturns.length) sections.push(
    <MiniTable key="sr" role={role} title="Sales returns" columns={["Number", "Date", "Total", "Status"]} right={[2]} emptyText="No returns."
      rows={salesReturns.map((x): MiniRow => ({ key: x.id, href: `/sales-returns/${x.id}`, cells: [x.number, fmtDate(x.date), fmtMoney(Number(x.total)), st(x.status)] }))} />);
  if (isSupplier && perm.pos) sections.push(
    <MiniTable key="po" role={role} title="Purchase orders" columns={["Number", "Date", "Expected", "Total", "Status"]} right={[3]} emptyText="No purchase orders yet."
      rows={pos.map((o): MiniRow => ({ key: o.id, href: `/purchase-orders/${o.id}`, cells: [o.number, fmtDate(o.date), fmtDate(o.expectedDate), fmtMoney(Number(o.total)), st(o.status)] }))} />);
  if (isSupplier && perm.grn) sections.push(
    <MiniTable key="grn" role={role} title="Goods receipts (GRN)" columns={["Number", "Date", "PO", "Status"]} emptyText="No goods received yet."
      rows={grns.map((g): MiniRow => ({ key: g.id, href: `/grn/${g.id}`, cells: [g.number, fmtDate(g.date), g.po?.number ?? "—", st(g.status)] }))} />);
  if (isSupplier && perm.bills) sections.push(
    <MiniTable key="vb" role={role} title="Vendor bills" columns={["Number", "Date", "Due", "Total", "Outstanding", "Status"]} right={[3, 4]} emptyText="No vendor bills yet."
      rows={bills.map((b): MiniRow => {
        const open = ["DRAFT", "CANCELLED"].includes(b.status) ? 0 : vendorBillOutstanding(b);
        return { key: b.id, href: `/vendor-bills/${b.id}`, cells: [b.number, fmtDate(b.date), fmtDate(b.dueDate), fmtMoney(Number(b.total)), open > 0.005 ? fmtMoney(open) : "—", st(b.status)] };
      })} />);
  if (isSupplier && perm.bills) sections.push(
    <MiniTable key="pay" role={role} title="Payments made" columns={["Number", "Date", "Mode", "Bill", "Amount"]} right={[4]} emptyText="No payments made yet."
      rows={payments.map((x): MiniRow => ({ key: x.id, href: x.vendorBill ? `/vendor-bills/${x.vendorBill.id}` : `/payments/${x.id}`, cells: [x.number, fmtDate(x.date), x.mode, x.vendorBill?.number ?? (x.allocations.length ? x.allocations.map((a) => a.vendorBill?.number ?? "invoice").join(", ") : "On account"), fmtMoney(Number(x.amount))] }))} />);
  if (isSupplier && perm.purchaseReturns && purchaseReturns.length) sections.push(
    <MiniTable key="pr" role={role} title="Purchase returns" columns={["Number", "Date", "Total", "Status"]} right={[2]} emptyText="No returns."
      rows={purchaseReturns.map((x): MiniRow => ({ key: x.id, href: `/purchase-returns/${x.id}`, cells: [x.number, fmtDate(x.date), fmtMoney(Number(x.total)), st(x.status)] }))} />);
  if (perm.challans) sections.push(
    <MiniTable key="dc" role={role} title="Delivery challans" columns={["Number", "Date", "Type", "Purpose", "Status", "Qty out"]} right={[5]} emptyText="No delivery challans yet."
      rows={challans.map((d): MiniRow => {
        const { planned, sent, stillOut } = challanQtyOut(d);
        const overdue = stillOut > 0 && isChallanOverdue(d, today);
        return {
          key: d.id, href: `/delivery-challans/${d.id}`,
          cells: [
            d.number, fmtDate(d.date), typeLabel(d.challanType), purposeLabel(d.purpose), <Badge key="s" status={d.status} label={dcStatusLabel(d.status)} />,
            // A draft has not gone out yet and a cancelled challan's stock came back: neither counts as out.
            sent > 0 ? (
              <span key="q">
                {fmtQty(sent)}
                {stillOut > 0 && <span className={cn("block text-[10px]", overdue ? "font-semibold text-rose-600" : "text-amber-700")}>{fmtQty(stillOut)} still out{overdue ? " · overdue" : ""}</span>}
              </span>
            ) : d.status === "DRAFT" ? (
              <span key="q" className="text-slate-400" title="Not issued yet">{fmtQty(planned)} planned</span>
            ) : "—",
          ],
        };
      })} />);

  if (!sections.length) return <p className="rounded-xl bg-white p-6 text-sm text-slate-400 ring-1 ring-slate-200">You do not have access to this party&apos;s documents.</p>;
  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500">Latest {take} of each document type, newest first.</p>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">{sections}</div>
    </div>
  );
}

async function LedgerTab({ party, sides, reports, role }: { party: PartyRow; sides: LedgerSide[]; reports: boolean; role: string }) {
  if (!sides.length) return <p className="rounded-xl bg-white p-6 text-sm text-slate-400 ring-1 ring-slate-200">You do not have access to this party&apos;s accounts.</p>;
  const statements = await Promise.all(sides.map((s) => buildPartyStatement(prisma, party, s)));
  return (
    <div className="space-y-6">
      {statements.map((st) => {
        const customer = st.side === "CUSTOMER";
        const tail = st.lines.slice(-12);
        return (
          <section key={st.side} className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <h3 className="text-sm font-semibold text-slate-800">{customer ? "Customer account (receivable)" : "Supplier account (payable)"}</h3>
              {reports && (
                <Link href={`/reports/party-ledger?partyId=${party.id}&side=${customer ? "customer" : "supplier"}`} className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:underline">
                  Full statement, period filter & print <ExternalLink className="h-3 w-3" />
                </Link>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
              <KpiCard label="Closing balance" value={<DrCr side={st.side} value={st.closing} />} tone={st.closing > 0.5 ? (customer ? "amber" : "violet") : "slate"}
                sub={st.closing < -0.5 ? (customer ? "credit with us (advance / excess receipt)" : "advance paid to supplier") : customer ? "they owe us" : "we owe them"} />
              <KpiCard label="Total debit" value={fmtMoney(st.totalDebit)} sub={customer ? "invoices, debit notes, refunds" : "payments, returns, credit notes"} />
              <KpiCard label="Total credit" value={fmtMoney(st.totalCredit)} sub={customer ? "receipts, returns, credit notes" : "bills, debit notes"} />
              <KpiCard label={customer ? "On-account receipts" : "On-account payments"} value={fmtMoney(st.unapplied)} sub="not linked to an invoice / bill" />
            </div>
            <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
              <AgingStrip aging={st.aging} label={`${customer ? "Open invoices" : "Open bills"} by days past due (${st.openDocs})`} />
            </div>
            <StatementTable side={st.side} lines={tail} role={role} />
            {st.lines.length > tail.length && <p className="text-xs text-slate-400">Showing the last {tail.length} of {st.lines.length} lines.</p>}
          </section>
        );
      })}
    </div>
  );
}

async function DocumentsTab({ partyId, canUpload }: { partyId: number; canUpload: boolean }) {
  const attachments = await prisma.attachment.findMany({
    where: { refType: "PARTY", refId: partyId },
    orderBy: { createdAt: "desc" },
    select: { id: true, filename: true, category: true, size: true, createdAt: true },
  });
  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-500">Keep the GST certificate, cancelled cheque, PAN / Udyam copies, agreements and rate contracts with the party.</p>
      <SimpleAttachmentPanel refType="PARTY" refId={partyId} attachments={attachments} canUpload={canUpload}
        heading="Party documents" uploadLabel="Upload document" emptyText="No documents uploaded yet." />
    </div>
  );
}

async function CrmTab({ partyId, links, role }: { partyId: number; links: CreateLink[]; role: string }) {
  const [leads, deals, tasks, activities] = await Promise.all([
    prisma.lead.findMany({ where: { partyId }, orderBy: { createdAt: "desc" }, take: 20, include: { owner: { select: { name: true } } } }),
    prisma.deal.findMany({ where: { partyId }, orderBy: { createdAt: "desc" }, take: 20, include: { owner: { select: { name: true } } } }),
    prisma.crmTask.findMany({ where: { partyId }, orderBy: [{ status: "asc" }, { dueDate: "asc" }], take: 20, include: { assignedTo: { select: { name: true } } } }),
    prisma.crmActivity.findMany({ where: { partyId }, orderBy: { at: "desc" }, take: 20, include: { user: { select: { name: true } } } }),
  ]);
  const st = (s: string) => <Badge status={s} />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-slate-500">Read-only view — open a record to work on it.</span>
        {links.map((l, i) => (
          <Link key={l.key} href={l.href} aria-label={l.name}
            className={cn(i === 0 && "ml-auto", "inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1 font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50")}>
            <CreateIcon link={l} className="h-3.5 w-3.5" />{l.label}
          </Link>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <MiniTable role={role} title="Deals" columns={["Deal", "Stage", "Value", "Close by", "Owner"]} right={[2]} emptyText="No deals with this party."
          rows={deals.map((d): MiniRow => ({ key: d.id, href: `/crm/deals/${d.id}`, cells: [`${d.number} · ${d.name}`, st(d.stage), fmtMoney(Number(d.value)), fmtDate(d.expectedCloseDate), d.owner?.name ?? "—"] }))} />
        <MiniTable role={role} title="Leads" columns={["Lead", "Status", "Value", "Next follow-up", "Owner"]} right={[2]} emptyText="No leads linked to this party."
          rows={leads.map((l): MiniRow => ({ key: l.id, href: `/crm/leads/${l.id}`, cells: [l.name, st(l.status), l.value != null ? fmtMoney(Number(l.value)) : "—", fmtDate(l.nextFollowUpAt), l.owner?.name ?? "—"] }))} />
        <MiniTable role={role} title="Tasks" columns={["Task", "Status", "Priority", "Due", "Assigned to"]} emptyText="No tasks for this party."
          rows={tasks.map((t): MiniRow => ({ key: t.id, href: `/crm/tasks/${t.id}`, cells: [t.subject, st(t.status), st(t.priority), fmtDate(t.dueDate), t.assignedTo?.name ?? "—"] }))} />
        <MiniTable role={role} title="Activity" columns={["Subject", "Type", "When", "By"]} emptyText="No calls, meetings or visits logged."
          rows={activities.map((a): MiniRow => ({ key: a.id, cells: [<span key="s" title={a.notes ?? undefined}>{a.subject}{a.outcome ? <span className="text-slate-400"> · {a.outcome}</span> : null}</span>, st(a.type), fmtDate(a.at), a.user?.name ?? "—"] }))} />
      </div>
    </div>
  );
}

async function ScorecardTab({ partyId }: { partyId: number }) {
  const s = await vendorScorecard(prisma, partyId);
  const d = s.details;
  const pct = s.score === null ? null : Math.round(s.score * 100);
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-800"><ShieldCheck className="h-4 w-4 text-indigo-500" />Overall score</div>
        {s.enough && pct !== null ? (
          <>
            <div className={cn("mt-3 text-4xl font-bold tabular-nums", pct >= 80 ? "text-emerald-600" : pct >= 60 ? "text-amber-600" : "text-rose-600")}>{pct}<span className="text-lg text-slate-400">/100</span></div>
            <div className="mt-2"><Badge status={s.risk === "LOW" ? "APPROVED" : s.risk === "MEDIUM" ? "PENDING" : "REJECTED"} label={`${s.risk === "LOW" ? "Low" : s.risk === "MEDIUM" ? "Medium" : "High"} risk`} /></div>
          </>
        ) : (
          <div className="mt-3 flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-800 ring-1 ring-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Not enough history: {s.receipts} goods receipt{s.receipts === 1 ? "" : "s"} in the last {s.windowDays} days — the score needs at least {VENDOR_SCORE_MIN_RECEIPTS}.</span>
          </div>
        )}
        <p className="mt-3 text-[11px] text-slate-400">Last {s.windowDays} days · {s.receipts} receipts. Low risk ≥ 80, medium ≥ 60, else high.</p>
      </div>
      <div className="space-y-4 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
        <ScoreBar label="Quality" value={s.quality} weight={VENDOR_SCORE_WEIGHTS.quality}
          hint={d.acceptedQty + d.rejectedQty > 0 ? `${d.acceptedQty} accepted / ${d.rejectedQty} rejected on GRN inspection` : d.qcDecided ? `${d.qcPass} of ${d.qcDecided} quality checks passed` : "No inspected receipts yet"} />
        <ScoreBar label="On-time delivery" value={s.delivery} weight={VENDOR_SCORE_WEIGHTS.delivery}
          hint={d.withExpectedDate ? `${d.onTime} of ${d.withExpectedDate} receipts on or before the PO's expected date${d.avgDaysLate ? ` · late ones ${d.avgDaysLate} days late on average` : ""}` : "No receipts against POs with an expected date"} />
        <ScoreBar label="Returns" value={s.returns} weight={VENDOR_SCORE_WEIGHTS.returns}
          hint={d.receivedValue > 0 ? `${fmtMoney(d.returnedValue)} returned of ${fmtMoney(d.receivedValue)} received` : "No received value yet"} />
        <p className="text-[11px] text-slate-400">Components without data are left out and the remaining weights are scaled up.</p>
      </div>
    </div>
  );
}
