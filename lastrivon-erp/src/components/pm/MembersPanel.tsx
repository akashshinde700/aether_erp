"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Trash2, UserPlus, Users } from "lucide-react";
import { Badge, Button, Field, Input } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { fmtMoney } from "@/lib/format";
import { MEMBER_ROLE_SUGGESTIONS, fmtHours } from "@/lib/pm";
import { ConfirmDialog, Modal, Note } from "./Modal";
import { errorText, parseNumber, sendJson } from "./api";

export type MemberRow = {
  id: number; userId: number; name: string; email: string; role: string | null; userRole: string; active: boolean; isManager: boolean;
  costRatePerHour: number | null; billRatePerHour: number | null; approvedHours: number; pendingHours: number; draftHours: number;
  labourCost: number | null; openTasks: number;
};
export type MemberCandidate = { id: number; name: string; role: string; department: string | null };

const ROLE_LABEL: Record<string, string> = {
  ADMIN: "Admin", MANAGER: "Manager", STAFF: "Staff", PROJECT_ENGINEER: "Project engineer", DEPARTMENT_HEAD: "Department head", OPERATOR: "Operator",
};

type Draft = { id?: number; userId: string; name?: string; role: string; cost: string; bill: string };

/** The project team: role on the project, cost rate (costs approved hours) and bill rate; hours booked so far. */
export function MembersPanel({ projectId, members, candidates, canManage, projectOpen, showRates }: {
  projectId: number; members: MemberRow[]; candidates: MemberCandidate[]; canManage: boolean; projectOpen: boolean; showRates: boolean;
}) {
  const router = useRouter();
  const listId = useId();
  const editable = canManage && projectOpen;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<MemberRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cost = draft ? parseNumber(draft.cost) : null;
  const bill = draft ? parseNumber(draft.bill) : null;
  const draftError = !draft ? null
    : !draft.id && !draft.userId ? "Choose the person to add"
      : cost !== null && (Number.isNaN(cost) || cost < 0) ? "Cost rate must be a non-negative amount"
        : bill !== null && (Number.isNaN(bill) || bill < 0) ? "Bill rate must be a non-negative amount" : null;

  async function save() {
    if (!draft || draftError) return;
    setBusy(true);
    setError(null);
    const body = { projectId, userId: draft.userId || undefined, role: draft.role.trim(), costRatePerHour: cost ?? 0, billRatePerHour: bill };
    try {
      if (draft.id) await sendJson(`/api/pm-members/${draft.id}`, { role: body.role, costRatePerHour: body.costRatePerHour, billRatePerHour: body.billRatePerHour }, "PUT");
      else await sendJson("/api/pm-members", body);
      setDraft(null);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not save the team member"));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!removing) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/api/pm-members/${removing.id}`, {}, "DELETE");
      setRemoving(null);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not remove the member"));
    } finally {
      setBusy(false);
    }
  }

  const totals = members.reduce((s, m) => ({
    approved: s.approved + m.approvedHours, pending: s.pending + m.pendingHours, cost: s.cost + (m.labourCost ?? 0),
  }), { approved: 0, pending: 0, cost: 0 });

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-500">
          Team members can book hours on the project. Approved hours are costed at the cost rate in force when the hours were booked.
        </p>
        {editable && (
          <Button size="sm" onClick={() => { setError(null); setDraft({ userId: "", role: "", cost: "", bill: "" }); }} disabled={!candidates.length}>
            <UserPlus className="h-3.5 w-3.5" aria-hidden="true" /> Add member
          </Button>
        )}
      </div>
      {members.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 p-6 text-center">
          <Users className="mx-auto h-6 w-6 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No team members yet</p>
          <p className="mt-0.5 text-xs text-slate-500">Add the engineers, supervisors and operators who will book hours on this project.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2">Member</th>
                <th className="px-2 py-2">Role on project</th>
                {showRates && <th className="px-2 py-2 text-right">Cost / h</th>}
                {showRates && <th className="px-2 py-2 text-right">Bill / h</th>}
                <th className="px-2 py-2 text-right">Approved</th>
                <th className="px-2 py-2 text-right">Awaiting</th>
                {showRates && <th className="px-2 py-2 text-right">Labour cost</th>}
                <th className="px-2 py-2 text-right">Open tasks</th>
                {editable && <th className="px-2 py-2" />}
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id} className="border-b border-slate-100">
                  <td className="px-2 py-2">
                    <div className="flex flex-wrap items-center gap-1.5 font-medium text-slate-800">
                      {m.name}
                      {m.isManager && <Badge status="ACTIVE" label="Manager" />}
                      {!m.active && <Badge status="CANCELLED" label="Inactive" />}
                    </div>
                    <div className="text-[11px] text-slate-500">{ROLE_LABEL[m.userRole] ?? m.userRole}</div>
                  </td>
                  <td className="px-2 py-2 text-slate-700">{m.role || <span className="text-slate-400">—</span>}</td>
                  {showRates && <td className="px-2 py-2 text-right tabular-nums">{m.costRatePerHour ? fmtMoney(m.costRatePerHour) : <span className="text-amber-700">not set</span>}</td>}
                  {showRates && <td className="px-2 py-2 text-right tabular-nums">{m.billRatePerHour ? fmtMoney(m.billRatePerHour) : "—"}</td>}
                  <td className="px-2 py-2 text-right tabular-nums">{fmtHours(m.approvedHours)}</td>
                  <td className="px-2 py-2 text-right tabular-nums text-slate-600">{m.pendingHours ? fmtHours(m.pendingHours) : "—"}</td>
                  {showRates && <td className="px-2 py-2 text-right tabular-nums">{fmtMoney(m.labourCost ?? 0)}</td>}
                  <td className="px-2 py-2 text-right tabular-nums">{m.openTasks || "—"}</td>
                  {editable && (
                    <td className="px-2 py-2 text-right">
                      <Button size="sm" variant="ghost" title="Edit member" className="relative"
                        onClick={() => { setError(null); setDraft({ id: m.id, userId: String(m.userId), name: m.name, role: m.role ?? "", cost: m.costRatePerHour ? String(m.costRatePerHour) : "", bill: m.billRatePerHour ? String(m.billRatePerHour) : "" }); }}>
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" /><span className="sr-only">Edit {m.name}</span>
                      </Button>
                      {!m.isManager && (
                        <Button size="sm" variant="ghost" title="Remove from team" className="relative" onClick={() => { setError(null); setRemoving(m); }}>
                          <Trash2 className="h-3.5 w-3.5 text-rose-600" aria-hidden="true" /><span className="sr-only">Remove {m.name}</span>
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="text-xs font-semibold text-slate-700">
                <td className="px-2 py-2" colSpan={showRates ? 4 : 2}>Team total</td>
                <td className="px-2 py-2 text-right tabular-nums">{fmtHours(totals.approved)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{totals.pending ? fmtHours(totals.pending) : "—"}</td>
                {showRates && <td className="px-2 py-2 text-right tabular-nums">{fmtMoney(totals.cost)}</td>}
                <td colSpan={editable ? 2 : 1} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {draft && (
        <Modal open title={draft.id ? `Edit ${draft.name}` : "Add team member"} onClose={() => !busy && setDraft(null)} busy={busy}
          footer={
            <>
              <Button variant="secondary" onClick={() => setDraft(null)} disabled={busy}>Cancel</Button>
              <Button onClick={save} disabled={busy || Boolean(draftError)}>{busy ? "Saving…" : draft.id ? "Save" : "Add member"}</Button>
            </>
          }>
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            {!draft.id && (
              <Field label="Person *">
                <SearchSelect value={draft.userId} onChange={(v) => setDraft({ ...draft, userId: v })} label="Person" placeholder="Choose a user"
                  options={candidates.map((c) => ({ value: c.id, label: c.name, sub: [ROLE_LABEL[c.role] ?? c.role, c.department].filter(Boolean).join(" · ") }))} />
              </Field>
            )}
            <Field label="Role on this project">
              <Input list={listId} value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })} maxLength={80} placeholder="e.g. Design engineer" />
              <datalist id={listId}>{MEMBER_ROLE_SUGGESTIONS.map((r) => <option key={r} value={r} />)}</datalist>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Cost rate (₹ / hour)" hint="Internal cost of one hour">
                <Input inputMode="decimal" value={draft.cost} onChange={(e) => setDraft({ ...draft, cost: e.target.value })} placeholder="0" />
              </Field>
              <Field label="Bill rate (₹ / hour)" hint="Optional, for billable hours">
                <Input inputMode="decimal" value={draft.bill} onChange={(e) => setDraft({ ...draft, bill: e.target.value })} placeholder="—" />
              </Field>
            </div>
            {draft.id && <Note>A new cost rate applies to hours booked from now on, and to hours not yet approved that were booked while no rate was set. Hours booked at an earlier rate keep it.</Note>}
            {draftError && (draft.cost || draft.bill) && <p className="text-xs text-rose-600">{draftError}</p>}
            {error && <Note tone="error">{error}</Note>}
            <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
          </form>
        </Modal>
      )}
      {removing && (
        <ConfirmDialog open title={`Remove ${removing.name} from the team?`}
          message={removing.approvedHours || removing.pendingHours
            ? "Hours they already booked stay on the project and keep their cost; they can't book new hours."
            : "They can no longer book hours on this project."}
          confirmLabel="Remove" tone="danger" busy={busy} error={error} onConfirm={remove} onClose={() => !busy && setRemoving(null)} />
      )}
    </div>
  );
}
