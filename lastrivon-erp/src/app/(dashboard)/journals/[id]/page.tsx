import Link from "next/link";
import { notFound } from "next/navigation";
import { Lock } from "lucide-react";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { getControls } from "@/lib/controls";
import { istDayOf } from "@/lib/controlsMeta";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtMoney, fmtDate, todayISO } from "@/lib/format";
import { journalOrigin, type JournalOrigin } from "@/server/api/books";
import { ReverseJournal } from "./ReverseJournal";

export const dynamic = "force-dynamic";

function originBadge(origin: JournalOrigin, draft: boolean) {
  if (draft) return <Badge status="DRAFT" label="Manual (draft)" />;
  switch (origin.kind) {
    case "MANUAL": return <Badge status="PLAIN" label="Manual journal" />;
    case "REVERSAL": return <Badge status="PLAIN" label="Reversal" />;
    case "LINKED": return <Badge status="PLAIN" label={`Posted by ${origin.what}`} />;
    default: return <Badge status="PLAIN" label="System journal" />;
  }
}

export default async function JournalDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("journals");
  const canWrite = can(user.role, "journals", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const j = await prisma.journalEntry.findUnique({
    where: { id: recordId },
    include: {
      lines: { include: { account: true }, orderBy: { id: "asc" } },
      reversalOf: { select: { id: true, number: true } },
      reversedBy: { select: { id: true, number: true, date: true } },
    },
  });
  if (!j) notFound();
  const dr = j.lines.reduce((s, l) => s + Number(l.debit), 0);
  const cr = j.lines.reduce((s, l) => s + Number(l.credit), 0);
  const draft = j.status === "DRAFT";
  const origin = await journalOrigin(j, prisma);
  const controls = await getControls(prisma);
  const lockedUntil = controls.booksLockedUntil ? istDayOf(controls.booksLockedUntil) : null;
  const today = todayISO();
  const journalDay = istDayOf(j.date) ?? today;
  const inLockedPeriod = !!lockedUntil && journalDay <= lockedUntil;
  const canReverse = canWrite && j.status === "POSTED" && origin.kind === "MANUAL" && !j.reversedBy;

  let reverseHint: React.ReactNode = null;
  if (j.status === "POSTED" && !j.reversedBy) {
    if (origin.kind === "SYSTEM") reverseHint = "Posted by a document (invoice, bill, payment, stock or revaluation): cancel or return that document to undo it.";
    else if (origin.kind === "LINKED") {
      reverseHint = <>Posted by {origin.what}: reverse or cancel it from {origin.href ? <Link href={origin.href} className="font-medium text-indigo-700 hover:underline">that document</Link> : "that document"}.</>;
    } else if (origin.kind === "REVERSAL") reverseHint = "A reversal cannot be reversed: post a new journal instead.";
  }

  return (
    <div>
      <PageHeader title={`Journal ${j.number}`} subtitle={j.narration ?? undefined}
        actions={<>
          <LinkButton href={`/journals/${j.id}/print`} label="Print voucher" variant="secondary" />
          {canReverse && (
            <ReverseJournal id={j.id} number={j.number} journalDay={journalDay} today={today} lockedUntil={lockedUntil} amount={Math.round(dr * 100) / 100} />
          )}
          <DocActions backHref="/journals" actions={[
            { label: "Post journal", endpoint: `/api/journals/${j.id}/post`, variant: "success", hidden: !canWrite || j.status !== "DRAFT", confirm: `Post ${j.number}? Debits must equal credits.` },
          ]} />
        </>} />
      {inLockedPeriod && (
        <p className="mb-4 flex items-center gap-2 rounded-lg bg-slate-50 px-4 py-2.5 text-xs text-slate-600 ring-1 ring-slate-200">
          <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {draft
            ? `Dated in a locked period (books locked up to ${fmtDate(lockedUntil)}): re-date it after that day to post it.`
            : `In a locked period (books locked up to ${fmtDate(lockedUntil)}). A reversal must be dated after that day.`}
        </p>
      )}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={j.status} /> },
          { label: "Date", value: fmtDate(j.date) },
          { label: "Origin", value: originBadge(origin, draft) },
          { label: "Balance check", value: Math.abs(dr - cr) <= 0.01 ? <Badge status="PASS" label="BALANCED" /> : <Badge status="FAIL" label={`OFF BY ${fmtMoney(Math.abs(dr - cr))}`} /> },
          ...(j.reversalOf ? [{ label: "Reversal of", value: <Link href={`/journals/${j.reversalOf.id}`} className="text-indigo-700 hover:underline">{j.reversalOf.number}</Link> }] : []),
          ...(j.reversedBy ? [{ label: "Reversed by", value: <><Link href={`/journals/${j.reversedBy.id}`} className="text-indigo-700 hover:underline">{j.reversedBy.number}</Link> <span className="text-xs font-normal text-slate-500">on {fmtDate(j.reversedBy.date)}</span></> }] : []),
          ...(j.reverseReason ? [{ label: "Reversal reason", value: j.reverseReason }] : []),
        ]} />
        {reverseHint && canWrite && <p className="mt-4 text-xs text-slate-500">{reverseHint}</p>}
        <div className="mt-5">
          <LineTable columns={[{ label: "Account" }, { label: "Debit" }, { label: "Credit" }, { label: "Notes" }]}
            rows={j.lines.map((l) => ({ key: l.id, cells: [`${l.account.code} · ${l.account.name}`, Number(l.debit) ? fmtMoney(Number(l.debit)) : "-", Number(l.credit) ? fmtMoney(Number(l.credit)) : "-", l.notes ?? "-"] }))} />
          <TotalsBox subtotal={dr} total={dr} extra={[{ label: "Total credits", value: fmtMoney(cr) }]} />
        </div>
      </div>
      <AuditHistory entity="JournalEntry" id={j.id} className="mt-4" />
    </div>
  );
}
