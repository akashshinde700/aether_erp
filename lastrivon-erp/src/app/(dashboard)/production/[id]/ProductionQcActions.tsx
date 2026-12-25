"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { Button, Field, Input, Select } from "@/components/ui";
import { checkDisposition } from "./_qcView";

/**
 * "Retry posting": GET /api/production/:id/qc-status, which posts the decided-but-unposted final QC
 * dispositions of the batch for production writers (pull-based settle), then refreshes the page.
 */
export function DispositionRetryButton({ batchId }: { batchId: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  async function retry() {
    setBusy(true);
    setNote("");
    try {
      const res = await fetch(`/api/production/${batchId}/qc-status`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNote(data.error || "Could not retry the posting");
        return;
      }
      const rows: { status?: string; number?: string; pendingReason?: string | null }[] = Array.isArray(data.qualityChecks) ? data.qualityChecks : [];
      const still = rows.filter((r) => r.status === "DISPOSITION_PENDING");
      setNote(still.length
        ? `Still pending: ${still.map((r) => `${r.number}${r.pendingReason ? ` (${r.pendingReason})` : ""}`).join("; ")}`
        : "Dispositions posted.");
      router.refresh();
    } catch {
      setNote("Network error: nothing was posted");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button size="sm" variant="secondary" onClick={retry} disabled={busy} title="Post the decided dispositions again">
        <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} aria-hidden="true" /> Retry posting
      </Button>
      {note && <span role="status" className="text-xs text-slate-700">{note}</span>}
    </span>
  );
}

/**
 * Record the disposition of a decided final QC (POST /api/quality/:id/disposition): how much of the
 * rejected quantity is reworked or scrapped (any remainder needs "use as is"), or one disposition for
 * all of it when no split is given (rules: checkDisposition in ./_qcView), with a reason. The server
 * checks the QC sign-off right, the split and posts the stock; a 409 DISPOSITION_PENDING means it was
 * recorded but could not post yet (the reason is shown, "Retry posting" tries again).
 */
export function DispositionForm({ qcId, number, rejectedQty }: { qcId: number; number: string; rejectedQty: number }) {
  const router = useRouter();
  const [rework, setRework] = useState(String(rejectedQty));
  const [scrap, setScrap] = useState("0");
  const [disposition, setDisposition] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const reworkN = Number(rework || 0);
  const scrapN = Number(scrap || 0);
  const splitGiven = Number.isFinite(reworkN) && Number.isFinite(scrapN) && reworkN + scrapN > 0.0005;
  // With a split only "use as is" applies to the rest; rework / scrap of all apply without one.
  const choice = splitGiven && disposition !== "USE_AS_IS" ? "" : disposition;
  const check = checkDisposition({ rejectedQty, rework, scrap, disposition: choice, reason });
  const remainder = check.remainder;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!check.ok) { setError(check.error); return; }
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/quality/${qcId}/disposition`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(check.body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setDone(`${number}: disposition posted.`);
        router.refresh();
      } else if (res.status === 409 && data.code === "DISPOSITION_PENDING") {
        setDone(`${number}: recorded, but it could not post yet: ${data.error}`);
        router.refresh();
      } else {
        setError(data.error || "The disposition could not be recorded");
      }
    } catch {
      setError("Network error: nothing was recorded");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-2 grid gap-2 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200 sm:grid-cols-5" aria-label={`Disposition of ${number}`}>
      <Field label="Qty to rework">
        <Input type="number" min={0} step="0.001" inputMode="decimal" value={rework} onChange={(e) => setRework(e.target.value)} aria-label={`Qty to rework on ${number}`} />
      </Field>
      <Field label="Qty to scrap">
        <Input type="number" min={0} step="0.001" inputMode="decimal" value={scrap} onChange={(e) => setScrap(e.target.value)} aria-label={`Qty to scrap on ${number}`} />
      </Field>
      <Field label={splitGiven ? "Rest of the rejected qty" : "Disposition"}>
        <Select value={choice} onChange={(e) => { setDisposition(e.target.value); setError(""); }} aria-label={`Remainder disposition on ${number}`}>
          <option value="">{splitGiven ? (remainder > 0 ? `${remainder} left: choose` : "None left (split above)") : "Choose…"}</option>
          <option value="USE_AS_IS">{splitGiven ? "Use the rest as is" : `Use all ${rejectedQty} as is`}</option>
          {!splitGiven && <option value="REWORK">{`Rework all ${rejectedQty}`}</option>}
          {!splitGiven && <option value="SCRAP">{`Scrap all ${rejectedQty}`}</option>}
        </Select>
      </Field>
      <Field label="Disposition reason" className="sm:col-span-2">
        <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="e.g. Bore oversize, re-machine to next size"
          aria-label={`Disposition reason for ${number}`} />
      </Field>
      <div className="flex flex-wrap items-center gap-2 sm:col-span-5">
        <Button type="submit" size="sm" disabled={busy}>Record disposition</Button>
        {error && <span role="alert" className="text-xs text-rose-700">{error}</span>}
        {done && <span role="status" className="text-xs text-emerald-700">{done}</span>}
      </div>
    </form>
  );
}
