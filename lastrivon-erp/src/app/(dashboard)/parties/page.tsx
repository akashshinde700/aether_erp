import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { PartyTable, type PartyListRow, type PartyTableFilters } from "@/components/party/PartyTable";
import { PARTY_CATEGORIES, STATE_OPTIONS, partyCategoryLabel, stateName } from "@/lib/partyMaster";
import { computePartyBalances } from "@/lib/partyLedger";
import Link from "next/link";
import { Plus } from "lucide-react";

export const dynamic = "force-dynamic";

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function PartiesPage({ searchParams }: { searchParams: Promise<SP> }) {
  const user = await requirePageAccess("parties");
  const sp = await searchParams;
  const canWrite = can(user.role, "parties", "write");
  // Money columns follow the invoice/vendor-bill read rights of the viewer.
  const canSeeMoney = can(user.role, "invoices", "read") || can(user.role, "vendor-bills", "read");

  const parties = await prisma.party.findMany({
    orderBy: { name: "asc" },
    select: {
      id: true, code: true, name: true, nickName: true, legalName: true, type: true, category: true, city: true, stateCode: true,
      gstin: true, panNo: true, mobile: true, phone: true, email: true, contactPerson: true, creditLimit: true, isActive: true,
      openingBalance: true, openingBalanceType: true, salesperson: { select: { name: true } },
    },
  });
  const balances = canSeeMoney ? await computePartyBalances(prisma, parties) : new Map();

  const rows: PartyListRow[] = parties.map((p) => {
    const b = balances.get(p.id);
    return {
      id: p.id, code: p.code, name: p.name, nickName: p.nickName ?? "", legalName: p.legalName ?? "", type: p.type,
      category: p.category ?? "", categoryLabel: partyCategoryLabel(p.category), city: p.city ?? "", stateCode: p.stateCode,
      stateName: stateName(p.stateCode), gstin: p.gstin ?? "", panNo: p.panNo ?? "", mobile: p.mobile ?? "", phone: p.phone ?? "",
      email: p.email ?? "", contactPerson: p.contactPerson ?? "", salesperson: p.salesperson?.name ?? "",
      creditLimit: Number(p.creditLimit ?? 0),
      receivable: b?.receivable ?? 0, payable: b?.payable ?? 0, net: b?.net ?? 0, overdue: b?.overdue ?? 0,
      isActive: p.isActive,
    };
  });

  const usedStates = new Set(parties.map((p) => p.stateCode).filter((c): c is number => c != null));
  const usedCategories = new Set(parties.map((p) => p.category).filter(Boolean));
  const typeParam = one(sp.type).toUpperCase();
  const status = one(sp.status);
  const initial: PartyTableFilters = {
    type: ["CUSTOMER", "SUPPLIER", "BOTH"].includes(typeParam) ? typeParam : "",
    q: one(sp.q).slice(0, 100),
    category: one(sp.category),
    state: one(sp.state),
    status: status === "inactive" || status === "all" ? status : "active",
    dues: one(sp.dues) === "1",
  };
  const newHref = initial.type ? `/parties/new?type=${initial.type}` : "/parties/new";

  return (
    <div>
      <PageHeader
        title="Customers & Suppliers"
        subtitle="Party master — search by name, nick name, code, GSTIN, mobile or city"
        actions={canWrite ? (
          <div className="flex flex-wrap gap-2">
            {initial.type !== "SUPPLIER" && (
              <Link href="/parties/new?type=SUPPLIER" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                <Plus className="h-4 w-4" />New supplier
              </Link>
            )}
            <Link href={newHref} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">
              <Plus className="h-4 w-4" />New Party
            </Link>
          </div>
        ) : undefined}
      />
      <PartyTable
        rows={rows}
        canWrite={canWrite}
        initial={initial}
        categories={PARTY_CATEGORIES.filter((c) => usedCategories.has(c.value)).map((c) => ({ value: c.value, label: c.label }))}
        states={STATE_OPTIONS.filter((s) => usedStates.has(s.value)).map((s) => ({ value: String(s.value), label: s.label }))}
      />
    </div>
  );
}
