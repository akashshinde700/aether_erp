import Link from "next/link";
import { PageHeader, LinkButton } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { getControls, CONTROL_FLAGS } from "@/lib/controls";
import { fmtDate } from "@/lib/format";
import { WorkflowControlsForm, type WorkflowState } from "@/components/controls/WorkflowControlsForm";

export const dynamic = "force-dynamic";

export default async function WorkflowSettingsPage() {
  const user = await requirePageAccess("settings");
  const canEdit = user.role === "ADMIN";
  const c = await getControls();

  if (c.companyId === null) {
    return (
      <div>
        <PageHeader title="Workflow controls" subtitle="Approval gates, quality gates and tolerances" />
        <div className="rounded-xl bg-white px-6 py-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm text-slate-600">Set up the company profile first — the workflow controls are stored on it.</p>
          <div className="mt-4"><LinkButton href="/settings" label="Open company settings" /></div>
        </div>
      </div>
    );
  }

  const initial = {
    ...(Object.fromEntries(CONTROL_FLAGS.map((f) => [f, c[f]])) as Record<(typeof CONTROL_FLAGS)[number], boolean>),
    poApprovalLimit: c.poApprovalLimit,
    matchRateTolerancePct: c.matchRateTolerancePct,
    productionTolerancePct: c.productionTolerancePct,
    overheadPct: c.overheadPct,
    fyStartMonth: c.fyStartMonth,
  } satisfies WorkflowState;

  return (
    <div>
      <PageHeader
        title="Workflow controls"
        subtitle="Turn on the approval, quality and stock gates your company works with. Each gate says what it blocks."
        actions={<LinkButton href="/settings" label="All settings" variant="secondary" />}
      />
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-slate-500">
        <span>
          Books: {c.booksLockedUntil ? <b className="text-rose-700">locked up to {fmtDate(c.booksLockedUntil)}</b> : <b className="text-emerald-700">open</b>}
          {" · "}<Link href="/settings/books" className="text-indigo-700 hover:underline">Books lock &amp; financial year</Link>
        </span>
        <span>Approval rights and personas: <Link href="/settings/approvers" className="text-indigo-700 hover:underline">Approvers</Link></span>
      </div>
      <WorkflowControlsForm initial={initial} canEdit={canEdit} />
    </div>
  );
}
