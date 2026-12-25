"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Input } from "./ui";
import { ReasonDialog } from "./ReasonDialog";
import { GRN_LINE_QC_LABELS, type GrnLineQcState } from "@/lib/qcGate/meta";

export type GrnAcceptanceLine = {
  id: number;
  item: { code: string; name: string };
  qty: number | string;
  rate: number | string | null;
  warehouseLabel?: string | null;
};

type QcRef = { id: number; number: string; result: string; remarks: string | null; acceptedQty: number | null; rejectedQty: number | null };
type LineQc = {
  lineId: number;
  qcRequired: boolean;
  gate: boolean;
  state: GrnLineQcState;
  decided: QcRef | null;
  pending: QcRef | null;
  defaultAccepted: number;
  maxAccepted: number;
  rejectReason: string | null;
};
type QcStatus = { gateOn: boolean; ready: boolean; lines: LineQc[] };

const STATE_TONE: Record<GrnLineQcState, string> = {
  NOT_REQUIRED: "bg-slate-100 text-slate-600",
  MISSING: "bg-amber-100 text-amber-800",
  PENDING: "bg-amber-100 text-amber-800",
  UNDER_INSPECTION: "bg-sky-100 text-sky-800",
  PASS: "bg-emerald-100 text-emerald-800",
  FAIL: "bg-rose-100 text-rose-800",
};

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * Line-wise acceptance of a pending GRN. Behind the inward QC gate each QC line shows its inspection
 * state; the accepted quantity defaults to (and is capped by) the QC's accepted quantity, and only
 * rejections on top of the QC need a reason (the QC remarks explain the rest). Accepted quantity
 * alone posts stock and the GRN journal. `openQcIds` are the checks the viewer can open (the page
 * checks quality read and the row scope server-side); any other check number shows as plain text.
 */
export function GrnAcceptanceForm({ grnId, number, lines, vendorLinked, openQcIds }: {
  grnId: number; number: string; lines: GrnAcceptanceLine[]; vendorLinked: boolean; openQcIds: number[];
}) {
  const router = useRouter();
  const openQc = new Set(openQcIds);
  const [accepted, setAccepted] = useState<Record<number, string>>(() => Object.fromEntries(lines.map((line) => [line.id, String(line.qty)])));
  const [touched, setTouched] = useState<Record<number, boolean>>({});
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const [qc, setQc] = useState<QcStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const loadQc = useCallback(async () => {
    try {
      const res = await fetch(`/api/grn/${grnId}/qc-status`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as QcStatus;
      setQc(data);
      setAccepted((current) => {
        const next = { ...current };
        for (const l of data.lines) if (l.gate && (l.state === "PASS" || l.state === "FAIL")) next[l.lineId] = String(l.defaultAccepted);
        return next;
      });
    } catch { /* the form still works without the QC panel */ }
  }, [grnId]);

  // Loads the QC panel for this GRN; state is set only after the fetch resolves.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadQc(); }, [loadQc]);

  const qcOf = (lineId: number) => qc?.lines.find((l) => l.lineId === lineId) ?? null;
  const gateOn = qc?.gateOn ?? false;
  const waiting = (qc?.lines ?? []).filter((l) => l.gate && l.state !== "PASS" && l.state !== "FAIL");

  const lineView = (line: GrnAcceptanceLine) => {
    const info = qcOf(line.id);
    const qty = num(line.qty);
    const cap = info?.gate && (info.state === "PASS" || info.state === "FAIL") ? info.maxAccepted : qty;
    const value = accepted[line.id] ?? "";
    const rejected = r3(Math.max(0, qty - num(value)));
    const byQc = r3(Math.max(0, qty - cap));
    const extra = r3(Math.max(0, rejected - byQc));
    const needsReason = (vendorLinked && rejected > 0 && !(info?.gate && extra === 0 && byQc > 0)) || (gateOn && extra > 0);
    const over = num(value) > cap + 0.0005;
    return { info, qty, cap, value, rejected, byQc, extra, needsReason, over };
  };
  const views = lines.map((line) => ({ line, ...lineView(line) }));
  const missingReason = views.some((v) => v.needsReason && !(reasons[v.line.id] ?? "").trim());
  const overCap = views.some((v) => v.over);

  async function accept() {
    setBusy(true); setError(""); setNotice("");
    try {
      const res = await fetch(`/api/grn/${grnId}/accept`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accepted: Object.fromEntries(lines.map((line) => [line.id, touched[line.id] || !qcOf(line.id)?.gate ? accepted[line.id] ?? "" : ""])),
          rejectionReasons: Object.fromEntries(lines.map((line) => [line.id, reasons[line.id] ?? ""])),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.code === "QC_PENDING") {
        setNotice(data.error || "Inward QC was raised for this receipt — record the result, then accept.");
        await loadQc();
        // The page re-checks which of the new checks the viewer can open (openQcIds).
        router.refresh();
        return;
      }
      if (!res.ok) throw new Error(data.error || "GRN acceptance failed");
      router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <span className="text-sm font-semibold text-slate-800">QC acceptance — {number}</span>
        {gateOn && <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${waiting.length ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"}`}>{waiting.length ? `Inward QC pending on ${waiting.length} line${waiting.length === 1 ? "" : "s"}` : "Inward QC complete"}</span>}
      </div>
      <div className="space-y-3 p-4">
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Confirm the accepted quantity of every line. Only the accepted quantity goes into available stock and the GRN journal.
          {gateOn ? " Lines under inward QC take the QC's accepted quantity; a reason is needed only for what you reject on top of the QC." : ""}
          {vendorLinked ? " Rejected vendor quantity stays in the vendor rejection register for its disposition — do not reject this GRN wholesale." : " Rejected quantity is not posted to stock."}
        </p>
        <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full min-w-[860px] text-left text-xs">
            <thead className="bg-slate-50 text-slate-500"><tr><th className="px-3 py-2">Item</th><th className="px-3 py-2">Received</th><th className="px-3 py-2">Inward QC</th><th className="px-3 py-2">Accepted *</th><th className="px-3 py-2">Rejected (auto)</th><th className="px-3 py-2">Store</th><th className="px-3 py-2">Rejection reason</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {views.map(({ line, info, qty, cap, value, rejected, byQc, needsReason, over }) => {
                const ref = info?.state === "PASS" || info?.state === "FAIL" ? info.decided : info?.pending;
                const refText = ref ? `${ref.number}${info?.state === "FAIL" || info?.state === "PASS" ? ` · accepted ${cap}` : ""}` : "";
                const qcReason = info?.rejectReason ?? info?.decided?.remarks ?? null;
                return <tr key={line.id}>
                  <td className="px-3 py-2"><span className="font-medium text-slate-800">{line.item.code}</span><span className="block text-slate-400">{line.item.name}</span></td>
                  <td className="px-3 py-2 tabular-nums">{qty}</td>
                  <td className="px-3 py-2">
                    {info?.qcRequired
                      ? <span className="flex flex-col gap-0.5">
                        <span className={`w-fit rounded-full px-2 py-0.5 text-[11px] font-medium ${STATE_TONE[info.state]}`}>{GRN_LINE_QC_LABELS[info.state]}</span>
                        {ref && (openQc.has(ref.id)
                          ? <Link href={`/quality/${ref.id}`} className="text-[11px] text-indigo-600 hover:underline">{refText}</Link>
                          : <span className="text-[11px] text-slate-500">{refText}</span>)}
                      </span>
                      : <span className="text-slate-400">{qc ? "Not required" : "…"}</span>}
                  </td>
                  <td className="px-3 py-2">
                    <Input aria-label={`Accepted quantity for ${line.item.code}`} type="number" min="0" max={cap} step="any" value={value}
                      onChange={(event) => { const v = event.target.value; setTouched((t) => ({ ...t, [line.id]: true })); setAccepted((current) => ({ ...current, [line.id]: v })); }} required />
                    {over && <span className="mt-0.5 block text-[11px] text-rose-600">At most {cap} (QC accepted)</span>}
                  </td>
                  <td className={`px-3 py-2 tabular-nums ${rejected > 0 ? "font-semibold text-rose-700" : ""}`}>{rejected}{byQc > 0 && <span className="block text-[11px] font-normal text-slate-500">{byQc} by QC</span>}</td>
                  <td className="px-3 py-2">{line.warehouseLabel ?? "By item type (RM / FG store)"}</td>
                  <td className="px-3 py-2"><Input aria-label={`Rejection reason for ${line.item.code}`} value={reasons[line.id] ?? ""} onChange={(event) => setReasons((current) => ({ ...current, [line.id]: event.target.value }))}
                    placeholder={rejected > 0 ? (needsReason ? "Required" : qcReason ? `From QC: ${qcReason}` : "Optional") : "Not needed"} required={needsReason} /></td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
        {notice && <p className="rounded-md bg-sky-50 px-3 py-2 text-xs text-sky-800" role="status">{notice}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="success" disabled={busy || !lines.length || missingReason || overCap || waiting.length > 0} onClick={accept}>{busy ? "Posting QC / stock…" : "Post line-wise QC"}</Button>
          {waiting.length > 0 && <span className="text-xs text-amber-700">Waiting for inward QC: {waiting.map((w) => w.pending?.number ?? "not raised yet").join(", ")}. <Link href="/grn/pending-qc" className="text-indigo-600 hover:underline">Pending QC</Link></span>}
          {missingReason && <span className="text-xs text-amber-700">Enter a reason for every rejection that is not from the QC.</span>}
          {error && <span className="text-xs text-rose-600" role="alert">{error}</span>}
        </div>
      </div>
    </div>
  );
}

/**
 * Cancel an accepted GRN by reversal (Admin / Manager). Place on the GRN detail page for ACCEPTED
 * GRNs; the server refuses billed, returned or lot-tracked receipts and stock already used.
 */
export function GrnCancelButton({ grnId, number }: { grnId: number; number: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="danger" onClick={() => setOpen(true)}>Cancel GRN</Button>
      <ReasonDialog open={open} title={`Cancel ${number}?`} confirmLabel="Cancel GRN" label="Reason for cancelling"
        message="This reverses the receipt: stock goes out of the receiving store, the GRN journal is reversed (Dr GRN Clearing / Cr Stock) and the PO received quantity is rolled back. It is refused when the GRN is on a vendor bill or purchase return, has lots, or its stock was already used."
        onClose={() => setOpen(false)}
        onConfirm={async (reason) => {
          const res = await fetch(`/api/grn/${grnId}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason }) });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || "The GRN could not be cancelled");
          router.refresh();
        }} />
    </>
  );
}
