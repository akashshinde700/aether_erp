import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import type { ReactNode } from "react";

export const dynamic = "force-dynamic";

const tone: Record<string, string> = {
  ASSET: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  LIABILITY: "bg-amber-50 text-amber-700 ring-amber-200",
  EQUITY: "bg-violet-50 text-violet-700 ring-violet-200",
  INCOME: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  EXPENSE: "bg-rose-50 text-rose-700 ring-rose-200",
};

export default async function AccountsPage() {
  await requirePageAccess("accounts");
  const all = await prisma.account.findMany({ orderBy: { code: "asc" } });
  const roots = all.filter((a) => !a.parentId);
  const byParent: Record<number, typeof all> = {};
  for (const a of all) if (a.parentId) (byParent[a.parentId] ??= []).push(a);

  function node(a: (typeof all)[number], depth: number): ReactNode {
    const children = byParent[a.id] ?? [];
    return (
      <div key={a.id} className={depth === 0 ? "mb-2" : ""}>
        <div className={`flex items-center gap-3 rounded-md px-3 py-1.5 ${depth === 0 ? "bg-slate-50 font-semibold" : ""}`}
          style={{ marginLeft: depth * 24 }}>
          <span className="w-14 text-xs tabular-nums text-slate-500">{a.code}</span>
          <span className={depth > 0 ? "text-sm text-slate-700" : "text-sm"}>{a.name}</span>
          {a.isGroup && <span className="text-[10px] uppercase tracking-wide text-slate-400">group</span>}
          <span className={`ml-auto inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${tone[a.type] ?? ""}`}>{a.type}</span>
          {!a.isActive && <Badge status="CANCELLED" label="INACTIVE" />}
        </div>
        {children.map((c) => node(c, depth + 1))}
      </div>
    );
  }

  return (
    <div>
      <PageHeader title="Chart of Accounts" subtitle="Double-entry ledger accounts — the posting targets for every journal" />
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        {roots.map((r) => node(r, 0))}
      </div>
    </div>
  );
}
