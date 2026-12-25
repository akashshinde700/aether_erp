"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ClipboardCheck, PlayCircle, RefreshCcw, Send } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { NCR_DISPOSITION_LABELS, type NcrDispositionKey } from "@/lib/qualityTemplates";
import { dispositionChoices } from "./gateChoices";

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** A refused request; `code` is the API's machine code (e.g. DISPOSITION_PENDING). */
class RequestError extends Error {
  code: string | null;
  constructor(message: string, code: string | null) {
    super(message);
    this.code = code;
  }
}

async function post(url: string, body: Record<string, unknown>) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new RequestError(data.error || "Request failed", typeof data.code === "string" ? data.code : null);
  return data as Record<string, unknown>;
}

export type GateActionsProps = {
  qcId: number; qcNumber: string; derived: string; result: string; hasTemplate: boolean; started: boolean;
  canWrite: boolean; canSignOff: boolean; branch: string | null; inspectedQty: number | null; uom: string | null;
  rejectDisposition: string | null; rejectedQty: number | null;
};

/**
 * Actions of a QC-gate check: start the inspection, record the decision of a check without a template
 * (accepted / rejected quantities and the reject disposition; QC sign-off), and post — or retry — the
 * disposition. Every rule is enforced again on the server; this only hides what cannot apply.
 */
export function GateActions(p: GateActionsProps) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [warning, setWarning] = useState("");
  const lot = p.inspectedQty ?? 0;
  const [verdict, setVerdict] = useState<"PASS" | "FAIL">("PASS");
  const [accepted, setAccepted] = useState(String(lot));
  const [rejected, setRejected] = useState("0");
  const [disposition, setDisposition] = useState(p.rejectDisposition ?? "");
  const [remarks, setRemarks] = useState("");
  const [rework, setRework] = useState("");
  const [scrap, setScrap] = useState("");
  const [reason, setReason] = useState("");
  const choices = dispositionChoices(p.branch);
  const pending = p.result === "PENDING";
  const rejectedNum = Number(rejected) || 0;

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key); setError(""); setNotice(""); setWarning("");
    try {
      await fn();
      router.refresh();
    } catch (e) {
      if (e instanceof RequestError && e.code === "DISPOSITION_PENDING") {
        // The disposition was recorded; only its posting still waits (retry once the blocker is cleared).
        setWarning(`Recorded, but it could not post yet: ${e.message}`);
        router.refresh();
      } else {
        setError(e instanceof Error ? e.message : "Request failed");
      }
    } finally {
      setBusy("");
    }
  }

  const startInspection = () => run("start", async () => {
    await post(`/api/quality/${p.qcId}/start-inspection`, {});
    setNotice("Inspection started.");
  });

  const decide = () => {
    const a = Number(accepted);
    const r = Number(rejected);
    if (!Number.isFinite(a) || !Number.isFinite(r) || a < 0 || r < 0) { setError("Enter the accepted and rejected quantities"); return; }
    if (p.inspectedQty !== null && Math.abs(a + r - lot) > 0.0005) { setError(`Accepted + rejected must equal the ${r3(lot)} inspected`); return; }
    if (r > 0 && !disposition) { setError("Choose the reject disposition"); return; }
    if (!window.confirm(`Record ${p.qcNumber} as ${verdict}: ${r3(a)} accepted, ${r3(r)} rejected${r > 0 ? ` (${NCR_DISPOSITION_LABELS[disposition as NcrDispositionKey] ?? disposition})` : ""}? The decision cannot be changed afterwards.`)) return;
    void run("decide", async () => {
      const data = await post(`/api/quality/${p.qcId}/result`, {
        result: verdict, acceptedQty: a, rejectedQty: r, remarks: remarks.trim() || undefined, ...(r > 0 ? { rejectDisposition: disposition } : {}),
      });
      if (data.dispositionPending) setWarning(`Recorded. Disposition pending: ${String(data.dispositionReason ?? data.dispositionError ?? "")}`);
    });
  };

  const postDisposition = (retry: boolean) => {
    const body: Record<string, unknown> = {};
    if (!retry) {
      if (!disposition) { setError("Choose the reject disposition"); return; }
      if (reason.trim().length < 3) { setError("Give a reason (at least 3 characters)"); return; }
      body.rejectDisposition = disposition;
      body.reason = reason.trim();
      if (p.branch === "PRODUCTION" && (rework || scrap)) {
        body.reworkQty = Number(rework) || 0;
        body.scrapQty = Number(scrap) || 0;
      }
      if (!window.confirm(`Post the disposition of ${p.qcNumber} (${NCR_DISPOSITION_LABELS[disposition as NcrDispositionKey] ?? disposition})? Stock moves cannot be undone from here.`)) return;
    }
    void run(retry ? "retry" : "dispose", async () => {
      // 409 DISPOSITION_PENDING (recorded, still waiting) is handled by run().
      await post(`/api/quality/${p.qcId}/disposition`, body);
      setNotice("Disposition posted.");
    });
  };

  const showStart = pending && !p.started && p.canWrite;
  const showDecide = pending && !p.hasTemplate && p.canWrite && p.canSignOff;
  const showDispose = p.derived === "DISPOSITION_PENDING" && p.canWrite && p.canSignOff;
  if (!showStart && !showDecide && !showDispose && !(pending && !p.hasTemplate && p.canWrite)) return null;

  return (
    <div className="mt-4 space-y-3 rounded-lg bg-slate-50 p-4 ring-1 ring-slate-200">
      {showStart && (
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={startInspection} disabled={!!busy}>
            {busy === "start" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <PlayCircle className="h-3.5 w-3.5" />}Start inspection
          </Button>
          <span className="text-xs text-slate-500">Marks the check as under inspection, so stores and planning see it is being worked on.</span>
        </div>
      )}
      {pending && !p.hasTemplate && p.canWrite && !p.canSignOff && (
        <p className="text-xs text-amber-700">Recording the decision needs QC sign-off. Ask a user with the QC sign-off grant (or a manager) to decide this check.</p>
      )}
      {showDecide && (
        <div className="grid gap-3 md:grid-cols-5">
          <Field label="Decision">
            <Select value={verdict} onChange={(e) => {
              const v = e.target.value === "FAIL" ? "FAIL" : "PASS";
              setVerdict(v);
              if (v === "PASS") { setAccepted(String(lot)); setRejected("0"); } else { setAccepted("0"); setRejected(String(lot)); }
            }}>
              <option value="PASS">PASS</option>
              <option value="FAIL">FAIL</option>
            </Select>
          </Field>
          <Field label={`Accepted${p.uom ? ` (${p.uom})` : ""}`} hint={p.inspectedQty !== null ? `Inspected ${r3(lot)}` : undefined}>
            <Input type="number" min={0} step="any" value={accepted} onChange={(e) => { setAccepted(e.target.value); const n = Number(e.target.value); if (p.inspectedQty !== null && Number.isFinite(n)) setRejected(String(r3(Math.max(0, lot - n)))); }} />
          </Field>
          <Field label={`Rejected${p.uom ? ` (${p.uom})` : ""}`}>
            <Input type="number" min={0} step="any" value={rejected} onChange={(e) => { setRejected(e.target.value); const n = Number(e.target.value); if (p.inspectedQty !== null && Number.isFinite(n)) setAccepted(String(r3(Math.max(0, lot - n)))); }} />
          </Field>
          <Field label={rejectedNum > 0 ? "Reject disposition *" : "Reject disposition"}>
            <Select value={disposition} onChange={(e) => setDisposition(e.target.value)} disabled={rejectedNum <= 0}>
              <option value="">{rejectedNum > 0 ? "Choose…" : "Nothing rejected"}</option>
              {choices.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
            </Select>
          </Field>
          <div className="flex items-end">
            <Button variant={verdict === "FAIL" ? "danger" : "success"} onClick={decide} disabled={!!busy}>
              {busy === "decide" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <ClipboardCheck className="h-3.5 w-3.5" />}Record {verdict}
            </Button>
          </div>
          <Field label="Remarks" hint="Becomes the rejection reason on a GRN line" className="md:col-span-5">
            <Textarea rows={2} maxLength={2000} value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder="e.g. 3 bars pitted at the ends" />
          </Field>
        </div>
      )}
      {showDispose && (
        <div className="space-y-2">
          <div className="text-xs font-medium text-amber-800">The decision is recorded but its disposition is not posted yet.</div>
          <div className="flex flex-wrap items-end gap-3">
            <Button variant="secondary" onClick={() => postDisposition(true)} disabled={!!busy}>
              {busy === "retry" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <RefreshCcw className="h-3.5 w-3.5" />}Retry posting
            </Button>
            {(p.rejectedQty ?? 0) > 0 && (
              <>
                <Field label="Reject disposition">
                  <Select value={disposition} onChange={(e) => setDisposition(e.target.value)}>
                    <option value="">Choose…</option>
                    {choices.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
                  </Select>
                </Field>
                {p.branch === "PRODUCTION" && (
                  <>
                    <Field label="Rework qty"><Input type="number" min={0} step="any" value={rework} onChange={(e) => setRework(e.target.value)} className="w-28" /></Field>
                    <Field label="Scrap qty"><Input type="number" min={0} step="any" value={scrap} onChange={(e) => setScrap(e.target.value)} className="w-28" /></Field>
                  </>
                )}
                <Field label="Reason *" className="min-w-64 flex-1">
                  <Input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="Why this disposition" />
                </Field>
                <Button variant="primary" onClick={() => postDisposition(false)} disabled={!!busy}>
                  {busy === "dispose" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}Post disposition
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      {error && <p className="text-sm text-rose-600" role="alert">{error}</p>}
      {!error && warning && <p className="text-sm text-amber-700" role="status">{warning}</p>}
      {!error && !warning && notice && <p className="text-sm text-emerald-700">{notice}</p>}
    </div>
  );
}
