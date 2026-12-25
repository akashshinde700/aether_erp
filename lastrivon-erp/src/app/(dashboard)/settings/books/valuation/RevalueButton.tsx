"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Calculator } from "lucide-react";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";
import { fmtDate, fmtMoney } from "@/lib/format";

type Posted = { skipped: boolean; journalId?: number | null; journalNumber?: string | null; difference?: number };

/**
 * Admin action of /settings/books/valuation: posts one Stock 1300 / Inventory Adjustment 5060 journal
 * for the difference between the valuation and the ledger. Sends the previewed difference so the
 * server refuses when the stock moved in between.
 */
export function RevalueButton({ asOf, difference, disabledReason }: { asOf: string; difference: number; disabledReason: string | null }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<Posted | null>(null);
  const amount = Math.abs(difference);
  const direction = difference > 0
    ? `Debit Stock (1300) and credit Inventory Adjustment (5060) by ${fmtMoney(amount)}`
    : `Debit Inventory Adjustment (5060) and credit Stock (1300) by ${fmtMoney(amount)}`;

  async function revalue(reason: string) {
    const res = await fetch("/api/stock-valuation/revalue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asOf, reason, expectedDifference: difference }),
    });
    const data = (await res.json().catch(() => ({}))) as Posted & { error?: string };
    if (!res.ok) throw new Error(data.error ?? "Could not post the revaluation");
    setDone(data);
    router.refresh();
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button variant="primary" disabled={!!disabledReason} title={disabledReason ?? undefined} onClick={() => { setDone(null); setOpen(true); }}>
        <Calculator className="h-4 w-4" aria-hidden="true" /> Post revaluation…
      </Button>
      {disabledReason && <span className="text-[11px] text-slate-400">{disabledReason}</span>}
      {done && (
        <span role="status" className="text-xs text-emerald-700">
          {done.skipped || !done.journalId
            ? "Nothing to post: the ledger already matches."
            : <>Posted <Link href={`/journals/${done.journalId}`} className="font-medium underline">{done.journalNumber ?? `journal #${done.journalId}`}</Link>.</>}
        </span>
      )}
      <ReasonDialog
        open={open}
        title="Post stock revaluation"
        message={`${direction}, dated ${fmtDate(asOf)}. The journal is posted at once and cannot be edited; after correcting item rates, a new revaluation posts the remaining difference.`}
        label="Reason"
        confirmLabel="Post journal"
        tone="primary"
        placeholder="e.g. Align the ledger with the year-end physical count"
        onConfirm={revalue}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}
