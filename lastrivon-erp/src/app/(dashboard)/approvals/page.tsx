import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { fmtMoney } from "@/lib/format";
import { approvalQueue } from "@/server/api/approvalQueue";
import { ApprovalsInbox } from "@/components/approvals/ApprovalsInbox";
import { APPROVAL_KIND_RIGHTS } from "@/components/approvals/meta";

export const dynamic = "force-dynamic";

/**
 * Round 3 · C6 approvalsInbox: one inbox for every decision waiting on the signed-in user — purchase
 * orders, indents, BOMs, work-order release, quality checks, stock adjustments, projects, HSN codes
 * and timesheets. Each list holds only what this user can decide now (grants and limits, row scope,
 * maker-checker), so the buttons work; the owning endpoints check everything again.
 */
export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<{ tab?: string | string[]; q?: string | string[] }> }) {
  const user = await requirePageAccess("approvals");
  const sp = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
  const queue = await approvalQueue(user);

  const oldest = queue.sections.flatMap((s) => s.items).reduce((m, i) => Math.max(m, i.ageDays), 0);
  const subtitle = queue.sections.length === 0
    ? "Nothing waits on you"
    : queue.total === 0
      ? "Nothing is waiting for your decision"
      : `${queue.total} item${queue.total === 1 ? "" : "s"} waiting on you${oldest > 0 ? ` · oldest ${oldest} day${oldest === 1 ? "" : "s"}` : ""}`;

  return (
    <div className="space-y-4">
      <PageHeader title="Approvals" subtitle={subtitle} />
      {queue.sections.length > 0 && (
        <p className="-mt-3 text-xs text-slate-500">
          <span className="font-medium text-slate-600">Your rights: </span>
          {queue.rights.map((k) => (k === "PURCHASE_ORDER" && typeof queue.poLimit === "number"
            ? `${APPROVAL_KIND_RIGHTS[k]} up to ${fmtMoney(queue.poLimit)}`
            : APPROVAL_KIND_RIGHTS[k])).join(" · ")}
        </p>
      )}
      <ApprovalsInbox queue={queue} initialTab={first(sp.tab) || null} initialQuery={first(sp.q).slice(0, 100)} />
    </div>
  );
}
