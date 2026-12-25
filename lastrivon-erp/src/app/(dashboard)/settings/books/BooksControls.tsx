"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarCheck, Lock, LockOpen, TriangleAlert } from "lucide-react";
import { Button, Card, Field, Input, Select } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";
import { fmtDate } from "@/lib/format";

export type BooksControlsStatus = {
  locked: boolean;
  lockedUntil: string | null;
  today: string;
  currentFy: string;
  closableFys: { label: string; from: string; to: string }[];
};

type Blocker = { kind: string; label: string; id: number; number: string; date: string; status: string; href: string };
type Notice = { tone: "ok" | "warn" | "error"; text: string };

/** YYYY-MM-DD shifted by whole days. */
function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

async function postJson(url: string, body: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, data };
}

function NoticeBox({ notice }: { notice: Notice | null }) {
  if (!notice) return null;
  const tone = notice.tone === "ok" ? "bg-emerald-50 text-emerald-800 ring-emerald-200"
    : notice.tone === "warn" ? "bg-amber-50 text-amber-800 ring-amber-200" : "bg-rose-50 text-rose-700 ring-rose-200";
  return <p role={notice.tone === "error" ? "alert" : "status"} className={`mt-3 rounded-md px-3 py-2 text-xs ring-1 ${tone}`}>{notice.text}</p>;
}

function BlockerTable({ blockers, total }: { blockers: Blocker[]; total: number }) {
  if (!blockers.length) return null;
  return (
    <div className="mt-3 overflow-x-auto rounded-lg ring-1 ring-amber-200">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="bg-amber-50 text-[11px] uppercase tracking-wide text-amber-800">
            <th className="px-3 py-2 text-left">Document</th>
            <th className="px-3 py-2 text-left">Number</th>
            <th className="px-3 py-2 text-left">Date</th>
            <th className="px-3 py-2 text-left">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-amber-100">
          {blockers.map((b) => (
            <tr key={`${b.kind}-${b.id}`}>
              <td className="px-3 py-2 text-slate-700">{b.label}</td>
              <td className="px-3 py-2"><Link href={b.href} className="font-medium text-indigo-700 hover:underline">{b.number}</Link></td>
              <td className="px-3 py-2 text-slate-700">{fmtDate(b.date)}</td>
              <td className="px-3 py-2 text-slate-500">{b.status.replace(/_/g, " ").toLowerCase()}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {total > blockers.length && <p className="px-3 py-2 text-xs text-amber-800">Showing {blockers.length} of {total}.</p>}
    </div>
  );
}

/** Lock, close-FY and reopen forms of /settings/books (Admin and Manager; reopen is Admin only). */
export function BooksControls({ status, canReopen }: { status: BooksControlsStatus; canReopen: boolean }) {
  const router = useRouter();
  const yesterday = shiftDay(status.today, -1);
  const minLock = status.lockedUntil ? shiftDay(status.lockedUntil, 1) : undefined;

  /* ── lock ── */
  const [upTo, setUpTo] = useState(yesterday);
  const [lockReason, setLockReason] = useState("");
  const [lockBusy, setLockBusy] = useState(false);
  const [lockNotice, setLockNotice] = useState<Notice | null>(null);
  const lockDateError = !upTo ? "Choose the last day to lock"
    : upTo >= status.today ? "Choose a day before today"
      : status.lockedUntil && upTo <= status.lockedUntil ? `Choose a day after ${fmtDate(status.lockedUntil)} (the current lock)` : "";
  const lockReasonError = lockReason.trim().length < 3 ? "Enter a reason (at least 3 characters)" : "";
  const lockError = lockDateError || lockReasonError;
  const lockHint = lockDateError || (lockReason ? lockReasonError : "");

  async function lock(e: FormEvent) {
    e.preventDefault();
    if (lockError || lockBusy) return;
    if (!window.confirm(`Lock every posting dated on or before ${fmtDate(upTo)}? Only an Admin can reopen the books.`)) return;
    setLockBusy(true);
    setLockNotice(null);
    try {
      const r = await postJson("/api/books/lock", { upTo, reason: lockReason.trim() });
      if (!r.ok) throw new Error(String(r.data.error ?? "Could not lock the books"));
      const left = (r.data.unposted as { total?: number } | undefined)?.total ?? 0;
      setLockReason("");
      setLockNotice(left > 0
        ? { tone: "warn", text: `Books locked up to ${fmtDate(upTo)}. ${left} unposted document${left === 1 ? " is" : "s are"} dated in the locked period and can no longer be posted on that date.` }
        : { tone: "ok", text: `Books locked up to ${fmtDate(upTo)}.` });
      router.refresh();
    } catch (err) {
      setLockNotice({ tone: "error", text: err instanceof Error ? err.message : "Could not lock the books" });
    } finally {
      setLockBusy(false);
    }
  }

  /* ── close FY ── */
  const [fy, setFy] = useState(status.closableFys[0]?.label ?? "");
  const [note, setNote] = useState("");
  const [fyBusy, setFyBusy] = useState(false);
  const [fyNotice, setFyNotice] = useState<Notice | null>(null);
  const [blockers, setBlockers] = useState<{ list: Blocker[]; total: number } | null>(null);
  const chosen = status.closableFys.find((f) => f.label === fy) ?? status.closableFys[0];

  async function closeFy(e: FormEvent) {
    e.preventDefault();
    if (!chosen || fyBusy) return;
    if (!window.confirm(`Close FY ${chosen.label}? Every posting dated on or before ${fmtDate(chosen.to)} will be refused until an Admin reopens the books.`)) return;
    setFyBusy(true);
    setFyNotice(null);
    setBlockers(null);
    try {
      const r = await postJson("/api/books/close-fy", { fy: chosen.label, note: note.trim() || null });
      if (r.status === 409 && Array.isArray(r.data.blockers)) {
        setBlockers({ list: r.data.blockers as Blocker[], total: Number(r.data.total ?? 0) });
        throw new Error(String(r.data.error ?? "The financial year cannot be closed"));
      }
      if (!r.ok) throw new Error(String(r.data.error ?? "Could not close the financial year"));
      setNote("");
      setFyNotice({ tone: "ok", text: `FY ${chosen.label} closed: books locked up to ${fmtDate(chosen.to)}.` });
      router.refresh();
    } catch (err) {
      setFyNotice({ tone: "error", text: err instanceof Error ? err.message : "Could not close the financial year" });
    } finally {
      setFyBusy(false);
    }
  }

  /* ── reopen ── */
  const [keepUntil, setKeepUntil] = useState("");
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenNotice, setReopenNotice] = useState<Notice | null>(null);
  const keepError = keepUntil && status.lockedUntil && keepUntil >= status.lockedUntil
    ? `Choose a day before ${fmtDate(status.lockedUntil)}, or leave it empty to open every period` : "";

  async function reopen(reason: string) {
    const r = await postJson("/api/books/reopen", { upTo: keepUntil || null, reason });
    if (!r.ok) throw new Error(String(r.data.error ?? "Could not reopen the books"));
    setReopenNotice({ tone: "ok", text: keepUntil ? `Books reopened after ${fmtDate(keepUntil)}.` : "Books reopened: every period is open." });
    setKeepUntil("");
    router.refresh();
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Lock books">
        <form onSubmit={lock} className="space-y-3" noValidate>
          <p className="text-xs text-slate-500">
            Postings, cancellations and reversals dated on or before the lock day are refused everywhere (invoices, bills,
            payments, journals, stock). The lock only moves forward.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Lock up to (inclusive)" hint={status.lockedUntil ? `Currently locked up to ${fmtDate(status.lockedUntil)}` : "Must be before today"}>
              <Input type="date" value={upTo} max={yesterday} min={minLock} required onChange={(e) => setUpTo(e.target.value)} aria-invalid={lockDateError ? true : undefined} />
            </Field>
            <Field label="Reason" hint="e.g. GST return for November filed">
              <Input value={lockReason} maxLength={500} required onChange={(e) => setLockReason(e.target.value)} placeholder="Why the period is closed" />
            </Field>
          </div>
          {lockHint && <p className="text-xs text-amber-700">{lockHint}</p>}
          <Button type="submit" disabled={!!lockError || lockBusy}>
            <Lock className="h-3.5 w-3.5" aria-hidden="true" /> {lockBusy ? "Locking…" : "Lock books"}
          </Button>
          <NoticeBox notice={lockNotice} />
        </form>
      </Card>

      <Card title="Close a financial year">
        {status.closableFys.length === 0 ? (
          <p className="text-sm text-slate-500">
            Every finished financial year is already locked. FY {status.currentFy} can be closed after it ends.
          </p>
        ) : (
          <form onSubmit={closeFy} className="space-y-3">
            <p className="text-xs text-slate-500">
              Locks the books up to the last day of the year. Draft journals, invoices, vendor bills, notes, stock entries,
              dispatches and delivery challans, pending GRNs and unprocessed returns dated in that span must be posted,
              cancelled or re-dated first.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Financial year">
                <Select value={chosen?.label ?? ""} onChange={(e) => { setFy(e.target.value); setBlockers(null); setFyNotice(null); }}>
                  {status.closableFys.map((f) => (
                    <option key={f.label} value={f.label}>FY {f.label} ({fmtDate(f.from)} – {fmtDate(f.to)})</option>
                  ))}
                </Select>
              </Field>
              <Field label="Note (optional)" hint="e.g. Accounts audited">
                <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
              </Field>
            </div>
            <Button type="submit" variant="secondary" disabled={!chosen || fyBusy}>
              <CalendarCheck className="h-3.5 w-3.5" aria-hidden="true" /> {fyBusy ? "Checking…" : `Close FY ${chosen?.label ?? ""}`}
            </Button>
            <NoticeBox notice={fyNotice} />
            {blockers && (
              <div>
                <p className="mt-2 flex items-center gap-1.5 text-xs font-medium text-amber-800">
                  <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" /> Resolve these documents, then close the year again:
                </p>
                <BlockerTable blockers={blockers.list} total={blockers.total} />
              </div>
            )}
          </form>
        )}
      </Card>

      {canReopen && status.locked && status.lockedUntil && (
        <Card title="Reopen books" className="lg:col-span-2">
          <div className="space-y-3">
            <p className="text-xs text-slate-500">
              Admin only. Moves the lock earlier (or removes it) so a period can be corrected. The reason is recorded in the audit log.
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Keep locked up to (optional)" hint={`Leave empty to open every period; must be before ${fmtDate(status.lockedUntil)}`} className="w-full sm:w-72">
                <Input type="date" value={keepUntil} max={shiftDay(status.lockedUntil, -1)} onChange={(e) => setKeepUntil(e.target.value)} aria-invalid={!!keepError} />
              </Field>
              <Button variant="danger" disabled={!!keepError} onClick={() => { setReopenNotice(null); setReopenOpen(true); }}>
                <LockOpen className="h-3.5 w-3.5" aria-hidden="true" /> Reopen books…
              </Button>
            </div>
            {keepError && <p className="text-xs text-amber-700">{keepError}</p>}
            <NoticeBox notice={reopenNotice} />
          </div>
          <ReasonDialog
            open={reopenOpen}
            title="Reopen locked books"
            message={keepUntil
              ? `Postings after ${fmtDate(keepUntil)} become possible again; the books stay locked up to that day.`
              : `Every period up to ${fmtDate(status.lockedUntil)} becomes open for postings again.`}
            label="Reason for reopening"
            confirmLabel="Reopen books"
            minLength={10}
            placeholder="e.g. Correct the GST on invoice INV-26-00042 after the auditor's note"
            onConfirm={reopen}
            onClose={() => setReopenOpen(false)}
          />
        </Card>
      )}
    </div>
  );
}
