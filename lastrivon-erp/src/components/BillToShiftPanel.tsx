"use client";

import { fmtDate } from "@/lib/format";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Field, Input, Select } from "./ui";

type Party = { id: number; name: string; code?: string | null };
type Shift = {
  id: number;
  reason: string;
  status: string;
  createdAt: string | Date;
  confirmedAt?: string | Date | null;
  cancelledAt?: string | Date | null;
  cancellationReason?: string | null;
  fromParty: Party;
  toParty: Party;
  requestedBy?: { name: string; email: string } | null;
  confirmedBy?: { name: string; email: string } | null;
};

/** Bill To is independent from Inward and Outward. Only future invoices read
 * the confirmed value; finalized invoice rows and journals are never edited. */
export function BillToShiftPanel({
  transactionId, currentBillToParty, originalBillToParty, parties, shifts, canRequest, canConfirm,
}: {
  transactionId: number;
  currentBillToParty: Party;
  originalBillToParty: Party;
  parties: Party[];
  shifts: Shift[];
  canRequest: boolean;
  canConfirm: boolean;
}) {
  const router = useRouter();
  const [formOpen, setFormOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [toPartyId, setToPartyId] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function post(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetch(`/api/jobwork-transactions/${transactionId}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(String(data.error ?? "Action failed"));
    return data;
  }

  async function submit(confirm: boolean) {
    if (!toPartyId || !reason.trim()) {
      setError("Select a new Bill To Party and enter a Shift Reason.");
      return;
    }
    setBusy(confirm ? "confirm" : "request"); setError(""); setMessage("");
    try {
      const created = await post("shift-request", { toPartyId: Number(toPartyId), reason: reason.trim() });
      if (confirm) await post("shift-confirm", { shiftId: Number(created.id) });
      setMessage(confirm ? "Bill To shift confirmed. Future invoices will use the new party; existing invoices are unchanged." : "Shift requested and is awaiting confirmation.");
      setFormOpen(false); setToPartyId(""); setReason(""); setHistoryOpen(true);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy("");
    }
  }

  async function cancelShift(shiftId: number) {
    if (!window.confirm("Cancel this pending Bill To shift?")) return;
    setBusy(`cancel-${shiftId}`); setError(""); setMessage("");
    try {
      await post("shift-cancel", { shiftId, reason: "Cancelled from Shift History" });
      setMessage("Pending shift cancelled; current Bill To Party is unchanged.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy("");
    }
  }

  async function confirmShift(shiftId: number) {
    if (!window.confirm("Confirm this Bill To shift for future invoices?")) return;
    setBusy(`confirm-${shiftId}`); setError(""); setMessage("");
    try {
      await post("shift-confirm", { shiftId });
      setMessage("Shift confirmed. Existing invoices and accounting were not changed.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center gap-2">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Bill To Party</h2>
          <p className="mt-1 text-xs text-slate-500">Current: <strong>{currentBillToParty.name}</strong> · Original: {originalBillToParty.name}</p>
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          {canRequest && <Button variant="secondary" onClick={() => { setFormOpen((open) => !open); setError(""); }}>Shift Bill To Party</Button>}
          <Button variant="ghost" onClick={() => setHistoryOpen((open) => !open)}>{historyOpen ? "Hide Shift History" : "View Shift History"} ({shifts.length})</Button>
        </div>
      </div>
      <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
        Confirmed shifts apply to future invoices only. Existing invoice party, tax and finalized accounting are not silently rewritten; use the document amendment/cancellation workflow for finalized bills.
      </p>
      {error && <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</p>}
      {message && <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{message}</p>}

      {formOpen && (
        <form className="mt-4 grid gap-3 border-t border-slate-100 pt-4 md:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void submit(false); }}>
          <Field label="New Bill To Party">
            <Select value={toPartyId} required onChange={(event) => setToPartyId(event.target.value)}>
              <option value="">— Select party —</option>
              {parties.filter((party) => party.id !== currentBillToParty.id).map((party) => <option key={party.id} value={party.id}>{party.name}{party.code ? ` · ${party.code}` : ""}</option>)}
            </Select>
          </Field>
          <Field label="Shift Reason">
            <Input value={reason} required minLength={3} onChange={(event) => setReason(event.target.value)} placeholder="Why is billing moving to this party?" />
          </Field>
          <div className="flex flex-wrap gap-2 md:col-span-2">
            <Button type="submit" variant="secondary" disabled={Boolean(busy)}>{busy === "request" ? "Requesting…" : "Request Shift"}</Button>
            {canConfirm && <Button type="button" variant="primary" disabled={Boolean(busy)} onClick={() => void submit(true)}>{busy === "confirm" ? "Confirming…" : "Confirm Shift"}</Button>}
            <Button type="button" variant="ghost" onClick={() => setFormOpen(false)}>Cancel</Button>
          </div>
        </form>
      )}

      {historyOpen && (
        <div className="mt-4 overflow-x-auto border-t border-slate-100 pt-4">
          {shifts.length === 0 ? <p className="text-xs text-slate-400">No Bill To shifts recorded. The original party is still the current Bill To Party.</p> : (
            <table className="w-full min-w-[760px] text-left text-xs">
              <thead className="text-slate-500"><tr><th className="py-2 pr-3">Original Party</th><th className="py-2 pr-3">Shifted Party</th><th className="py-2 pr-3">Shift Reason</th><th className="py-2 pr-3">Shift Date / By</th><th className="py-2 pr-3">Approval Status</th><th className="py-2">Actions</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {shifts.map((shift) => (
                  <tr key={shift.id}>
                    <td className="py-3 pr-3 font-medium text-slate-800">{shift.fromParty.name}</td>
                    <td className="py-3 pr-3 font-medium text-indigo-700">{shift.toParty.name}</td>
                    <td className="max-w-xs py-3 pr-3 text-slate-600">{shift.reason}{shift.cancellationReason ? ` · Cancel: ${shift.cancellationReason}` : ""}</td>
                    <td className="py-3 pr-3 text-slate-600">{fmtDate(shift.createdAt)}<br /><span className="text-slate-400">{shift.requestedBy?.name ?? "Unknown user"}{shift.confirmedBy ? ` · confirmed by ${shift.confirmedBy.name}` : ""}</span></td>
                    <td className="py-3 pr-3"><Badge status={shift.status} /></td>
                    <td className="py-3">
                      {shift.status === "PENDING" && canConfirm && <Button variant="primary" disabled={Boolean(busy)} onClick={() => void confirmShift(shift.id)}>Confirm Shift</Button>}
                      {shift.status === "PENDING" && canRequest && <Button variant="danger" disabled={Boolean(busy)} onClick={() => void cancelShift(shift.id)}>Cancel Shift</Button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
