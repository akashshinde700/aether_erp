"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Ban, CalendarClock, FileJson, Pencil, Send, Trash2, Truck } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { fmtDateTime } from "@/lib/format";
import { STATE_OPTIONS } from "@/lib/partyMaster";
import {
  EWB_CANCEL_REASONS, EWB_CONSIGNMENT_STATUSES, EWB_EXTENSION_REASONS, EWB_TRANS_MODES, EWB_VEHICLE_REASONS,
  cancelDeadline, extendedValidUntil, extensionWindow, istDateTimeInput, normalizeEwbNo, parseIstDateTime,
  validUntilFrom, validityDays, kmPerDay, vehicleNoError,
  type EwbDisplayStatus,
} from "@/lib/ewayBill";
import { EwbDialog } from "./EwbDialog";
import { downloadFile, sendJson } from "./download";

type Props = {
  id: number;
  number: string;
  status: "DRAFT" | "GENERATED" | "CANCELLED";
  display: EwbDisplayStatus;
  canWrite: boolean;
  errorCount: number;
  nowIso: string;
  ewbNo: string | null;
  ewbDate: string | null;
  validUntil: string | null;
  distanceKm: number | null;
  vehicleType: string;
  transMode: string;
  vehicleNo: string;
  transDocNo: string;
  fromPlace: string;
  fromStateCode: number | null;
  fromPincode: string;
};

type Dialog = null | "generate" | "cancel" | "vehicle" | "extend";

function Err({ text }: { text: string }) {
  return text ? <p role="alert" className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{text}</p> : null;
}

function Footer({ busy, onCancel, submit, variant = "primary", disabled }: { busy: boolean; onCancel: () => void; submit: ReactNode; variant?: "primary" | "danger" | "success"; disabled?: boolean }) {
  return (
    <div className="mt-5 flex justify-end gap-2">
      <Button variant="secondary" onClick={onCancel}>Close</Button>
      <Button type="submit" variant={variant} disabled={busy || disabled}>{busy ? "Saving…" : submit}</Button>
    </div>
  );
}

export function EwbActions(p: Props) {
  const router = useRouter();
  const [open, setOpen] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const now = new Date(p.nowIso);
  const nowInput = istDateTimeInput(now);

  // dialog fields
  const [gen, setGen] = useState({ ewbNo: "", ewbDate: nowInput, distanceKm: p.distanceKm ? String(p.distanceKm) : "" });
  const [can, setCan] = useState({ reason: "DATA_ENTRY_MISTAKE", remarks: "", cancelledAt: nowInput, confirmed: false });
  const firstPartB = p.status === "GENERATED" && !p.validUntil;
  const [veh, setVeh] = useState({
    transMode: p.transMode || "ROAD", vehicleNo: "", reason: firstPartB ? "FIRST_TIME" : "BREAKDOWN", remarks: "",
    fromPlace: p.fromPlace, fromStateCode: p.fromStateCode ? String(p.fromStateCode) : "", transDocNo: "", transDocDate: "", date: nowInput,
  });
  const [ext, setExt] = useState({
    remainingKm: "", reason: "TRANSHIPMENT", remarks: "", consignmentStatus: "IN_MOVEMENT", fromPlace: "", fromPincode: "",
    fromStateCode: p.fromStateCode ? String(p.fromStateCode) : "", vehicleNo: p.vehicleNo, transitAddress: "", extendedAt: nowInput,
  });

  const validUntil = p.validUntil ? new Date(p.validUntil) : null;
  const ewbDate = p.ewbDate ? new Date(p.ewbDate) : null;
  const cancelBy = ewbDate ? cancelDeadline(ewbDate) : null;
  const extWin = validUntil ? extensionWindow(validUntil) : null;
  const generated = p.status === "GENERATED";
  const canCancel = generated && cancelBy !== null && now <= cancelBy;
  const canExtend = generated && extWin !== null && now >= extWin.opensAt && now <= extWin.closesAt;
  const canVehicle = generated && (!validUntil || now <= validUntil);

  function openDialog(d: Dialog) { setError(""); setOpen(d); }

  async function run(action: "generate" | "cancel" | "vehicle" | "extend", body: Record<string, unknown>) {
    setBusy(true);
    setError("");
    try {
      await sendJson(`/api/eway-bills/${p.id}/${action}`, "POST", body);
      setOpen(null);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!confirm(`Delete draft ${p.number}? This cannot be undone.`)) return;
    setBusy(true);
    try {
      await sendJson(`/api/eway-bills/${p.id}`, "DELETE");
      router.push("/eway-bills");
      router.refresh();
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : "Could not delete");
      setBusy(false);
    }
  }

  async function download() {
    setDownloadError("");
    try {
      await downloadFile(`/api/eway-bills/${p.id}/json`, `ewaybill-${p.number}.json`);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : "Download failed");
    }
  }

  // previews
  const genAt = parseIstDateTime(gen.ewbDate);
  const genKm = Number(gen.distanceKm) || 0;
  const hasPartB = p.transMode === "ROAD" ? Boolean(p.vehicleNo) : Boolean(p.transMode && p.transDocNo);
  const genValid = genAt && genKm > 0 && hasPartB ? validUntilFrom(genAt, genKm, { vehicleType: p.vehicleType, transMode: p.transMode }) : null;
  const extAt = parseIstDateTime(ext.extendedAt);
  const extKm = Number(ext.remainingKm) || 0;
  const extMode = p.transMode || "ROAD";
  const extValid = extAt && extKm > 0 ? extendedValidUntil(extAt, extKm, { vehicleType: p.vehicleType, transMode: extMode }, ewbDate) : null;
  const vehAt = parseIstDateTime(veh.date);
  const vehValid = firstPartB && vehAt && p.distanceKm ? validUntilFrom(vehAt, p.distanceKm, { vehicleType: p.vehicleType, transMode: veh.transMode }) : null;
  const vehicleProblem = veh.transMode === "ROAD" && veh.vehicleNo ? vehicleNoError(veh.vehicleNo) : null;

  const stateSelect = (id: string, value: string, onChange: (v: string) => void) => (
    <Select id={id} value={value} required onChange={(e) => onChange(e.target.value)}>
      <option value="">Select state</option>
      {STATE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </Select>
  );

  // a cancelled bill's JSON must not be uploaded again: it would generate a new, untracked e-way bill
  const showJson = p.status !== "CANCELLED";

  if (!p.canWrite) {
    if (!showJson) return null;
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" onClick={download} disabled={p.errorCount > 0} title={p.errorCount ? "Fix the issues first" : undefined}>
          <FileJson className="h-4 w-4" aria-hidden="true" /> Portal JSON
        </Button>
        {downloadError && <span role="alert" className="text-xs text-rose-600">{downloadError}</span>}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {p.status === "DRAFT" && (
          <>
            <Link href={`/eway-bills/${p.id}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Pencil className="h-4 w-4" aria-hidden="true" /> Edit
            </Link>
            <Button variant="ghost" onClick={remove} disabled={busy}><Trash2 className="h-4 w-4" aria-hidden="true" /> Delete draft</Button>
          </>
        )}
        {showJson && (
          <Button variant="secondary" onClick={download} disabled={p.errorCount > 0}
            title={p.errorCount ? `Fix ${p.errorCount} issue(s) first` : p.status === "DRAFT" ? "Bulk-generation JSON for the portal" : "Copy of the JSON this bill was generated from"}>
            <FileJson className="h-4 w-4" aria-hidden="true" /> Portal JSON
          </Button>
        )}
        {canVehicle && (
          <Button variant="secondary" onClick={() => openDialog("vehicle")}>
            <Truck className="h-4 w-4" aria-hidden="true" /> {firstPartB ? "Enter Part-B" : "Update vehicle"}
          </Button>
        )}
        {generated && validUntil && (
          <Button variant="secondary" onClick={() => openDialog("extend")} disabled={!canExtend}
            title={extWin ? `Extension window: ${fmtDateTime(extWin.opensAt)} to ${fmtDateTime(extWin.closesAt)}` : undefined}>
            <CalendarClock className="h-4 w-4" aria-hidden="true" /> Extend validity
          </Button>
        )}
        {generated && (
          <Button variant="danger" onClick={() => openDialog("cancel")} disabled={!canCancel}
            title={cancelBy ? (canCancel ? `Possible until ${fmtDateTime(cancelBy)}` : `The 24-hour window closed on ${fmtDateTime(cancelBy)}`) : undefined}>
            <Ban className="h-4 w-4" aria-hidden="true" /> Cancel
          </Button>
        )}
        {p.status === "DRAFT" && (
          <Button onClick={() => openDialog("generate")} disabled={p.errorCount > 0} title={p.errorCount ? `Fix ${p.errorCount} issue(s) before generating` : undefined}>
            <Send className="h-4 w-4" aria-hidden="true" /> Record generation
          </Button>
        )}
      </div>
      {downloadError && <p role="alert" className="max-w-xl text-right text-xs text-rose-600">{downloadError}</p>}

      <EwbDialog open={open === "generate"} title={`Record e-way bill for ${p.number}`} onClose={() => setOpen(null)}>
        <form onSubmit={(e) => { e.preventDefault(); void run("generate", gen); }}>
          <Err text={error} />
          <p className="mb-3 text-xs text-slate-500">Generate the bill on the e-way bill portal (upload the JSON or key it in), then record the portal&apos;s number and time here.</p>
          <div className="space-y-3">
            <Field label="E-way bill no. (12 digits)">
              <Input value={gen.ewbNo} required inputMode="numeric" autoComplete="off" maxLength={14} placeholder="331009876543"
                onChange={(e) => setGen({ ...gen, ewbNo: e.target.value })} />
            </Field>
            {gen.ewbNo && !/^\d{12}$/.test(normalizeEwbNo(gen.ewbNo)) && <p className="-mt-2 text-[11px] text-rose-600">The portal number has exactly 12 digits.</p>}
            <Field label="Generated on (IST)">
              <Input type="datetime-local" value={gen.ewbDate} required max={nowInput} onChange={(e) => setGen({ ...gen, ewbDate: e.target.value })} />
            </Field>
            <Field label="Distance (km)" hint="As entered on the portal">
              <Input type="number" min={1} max={4000} value={gen.distanceKm} required onChange={(e) => setGen({ ...gen, distanceKm: e.target.value })} />
            </Field>
            <p className="rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">
              {genValid
                ? <>Valid for {validityDays(genKm, kmPerDay({ vehicleType: p.vehicleType, transMode: p.transMode }))} day(s): until <b>{fmtDateTime(genValid)}</b>.</>
                : hasPartB ? "Enter the time and distance to see the validity." : "Part-B is not entered: validity starts when the vehicle is added."}
              {" "}It can be cancelled within 24 hours of generation.
            </p>
          </div>
          <Footer busy={busy} onCancel={() => setOpen(null)} submit="Record as generated" disabled={!/^\d{12}$/.test(normalizeEwbNo(gen.ewbNo))} />
        </form>
      </EwbDialog>

      <EwbDialog open={open === "cancel"} title={`Cancel e-way bill ${p.ewbNo ?? p.number}`} onClose={() => setOpen(null)}>
        <form onSubmit={(e) => { e.preventDefault(); void run("cancel", { reason: can.reason, remarks: can.remarks, cancelledAt: can.cancelledAt }); }}>
          <Err text={error} />
          {cancelBy && <p className="mb-3 text-xs text-slate-500">Cancellation is possible until {fmtDateTime(cancelBy)} (24 hours after generation). Goods must not move on a cancelled bill.</p>}
          <div className="space-y-3">
            <Field label="Reason">
              <Select value={can.reason} onChange={(e) => setCan({ ...can, reason: e.target.value })}>
                {EWB_CANCEL_REASONS.map((r) => <option key={r.value} value={r.value}>{r.code} · {r.label}</option>)}
              </Select>
            </Field>
            <Field label={can.reason === "OTHERS" ? "Remarks (required)" : "Remarks"}>
              <Textarea value={can.remarks} maxLength={100} required={can.reason === "OTHERS"} rows={2} onChange={(e) => setCan({ ...can, remarks: e.target.value })} />
            </Field>
            <Field label="Cancelled on the portal at (IST)">
              <Input type="datetime-local" value={can.cancelledAt} required max={nowInput} onChange={(e) => setCan({ ...can, cancelledAt: e.target.value })} />
            </Field>
            <label className="flex items-start gap-2 text-sm text-slate-700">
              <input type="checkbox" className="mt-1" checked={can.confirmed} onChange={(e) => setCan({ ...can, confirmed: e.target.checked })} />
              <span>I have cancelled e-way bill {p.ewbNo} on the portal. This cannot be undone.</span>
            </label>
          </div>
          <Footer busy={busy} onCancel={() => setOpen(null)} submit="Cancel e-way bill" variant="danger" disabled={!can.confirmed || (can.reason === "OTHERS" && !can.remarks.trim())} />
        </form>
      </EwbDialog>

      <EwbDialog open={open === "vehicle"} title={firstPartB ? "Enter Part-B" : "Update vehicle (Part-B)"} onClose={() => setOpen(null)}>
        <form onSubmit={(e) => {
          e.preventDefault();
          void run("vehicle", { ...veh, reason: firstPartB ? "FIRST_TIME" : veh.reason, fromStateCode: veh.fromStateCode ? Number(veh.fromStateCode) : null });
        }}>
          <Err text={error} />
          {firstPartB
            ? <p className="mb-3 text-xs text-slate-500">Validity starts now: {p.distanceKm ? `${p.distanceKm} km` : "the bill's distance"} sets the number of days.</p>
            : validUntil && <p className="mb-3 text-xs text-slate-500">Valid until {fmtDateTime(validUntil)}; changing the vehicle does not change the validity.</p>}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Mode">
              <Select value={veh.transMode} onChange={(e) => setVeh({ ...veh, transMode: e.target.value })}>
                {EWB_TRANS_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </Select>
            </Field>
            <Field label={veh.transMode === "ROAD" ? "Vehicle no." : "Vehicle no. (optional)"}>
              <Input value={veh.vehicleNo} required={veh.transMode === "ROAD"} maxLength={15} placeholder="MH12AB1234"
                onChange={(e) => setVeh({ ...veh, vehicleNo: e.target.value.toUpperCase() })} />
            </Field>
            {vehicleProblem && <p className="text-[11px] text-rose-600 sm:col-span-2">{vehicleProblem}</p>}
            {veh.transMode !== "ROAD" && (
              <>
                <Field label="Transport doc no.">
                  <Input value={veh.transDocNo} required maxLength={15} onChange={(e) => setVeh({ ...veh, transDocNo: e.target.value })} />
                </Field>
                <Field label="Transport doc date">
                  <Input type="date" value={veh.transDocDate} required onChange={(e) => setVeh({ ...veh, transDocDate: e.target.value })} />
                </Field>
              </>
            )}
            {!firstPartB && (
              <Field label="Reason">
                <Select value={veh.reason} onChange={(e) => setVeh({ ...veh, reason: e.target.value })}>
                  {EWB_VEHICLE_REASONS.filter((r) => r.value !== "FIRST_TIME").map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                </Select>
              </Field>
            )}
            <Field label="Place of change">
              <Input value={veh.fromPlace} required maxLength={50} onChange={(e) => setVeh({ ...veh, fromPlace: e.target.value })} />
            </Field>
            <Field label="State">{stateSelect("veh-state", veh.fromStateCode, (v) => setVeh({ ...veh, fromStateCode: v }))}</Field>
            <Field label="Updated at (IST)">
              <Input type="datetime-local" value={veh.date} required max={nowInput} onChange={(e) => setVeh({ ...veh, date: e.target.value })} />
            </Field>
            <Field label={firstPartB ? "Remarks" : "Remarks (required)"} className="sm:col-span-2">
              <Input value={veh.remarks} required={!firstPartB} maxLength={100} onChange={(e) => setVeh({ ...veh, remarks: e.target.value })} />
            </Field>
          </div>
          {vehValid && <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">Valid until <b>{fmtDateTime(vehValid)}</b>.</p>}
          <Footer busy={busy} onCancel={() => setOpen(null)} submit={firstPartB ? "Save Part-B" : "Update vehicle"} disabled={Boolean(vehicleProblem)} />
        </form>
      </EwbDialog>

      <EwbDialog open={open === "extend"} title="Extend validity" onClose={() => setOpen(null)} wide>
        <form onSubmit={(e) => {
          e.preventDefault();
          void run("extend", { ...ext, remainingKm: Number(ext.remainingKm) || null, fromStateCode: ext.fromStateCode ? Number(ext.fromStateCode) : null });
        }}>
          <Err text={error} />
          {extWin && validUntil && (
            <p className="mb-3 text-xs text-slate-500">
              Expires {fmtDateTime(validUntil)}. The portal allows extension from {fmtDateTime(extWin.opensAt)} to {fmtDateTime(extWin.closesAt)}.
              The new validity counts from now for the distance still to cover.
            </p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={`Remaining distance (km)${p.distanceKm ? `, at most ${p.distanceKm}` : ""}`}>
              <Input type="number" min={1} max={p.distanceKm ?? 4000} value={ext.remainingKm} required onChange={(e) => setExt({ ...ext, remainingKm: e.target.value })} />
            </Field>
            <Field label="Reason">
              <Select value={ext.reason} onChange={(e) => setExt({ ...ext, reason: e.target.value })}>
                {EWB_EXTENSION_REASONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
              </Select>
            </Field>
            <Field label="Consignment is">
              <Select value={ext.consignmentStatus} onChange={(e) => setExt({ ...ext, consignmentStatus: e.target.value })}>
                {EWB_CONSIGNMENT_STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </Select>
            </Field>
            {ext.consignmentStatus === "IN_MOVEMENT" ? (
              <Field label="Vehicle no.">
                <Input value={ext.vehicleNo} maxLength={15} required={extMode === "ROAD"} onChange={(e) => setExt({ ...ext, vehicleNo: e.target.value.toUpperCase() })} />
              </Field>
            ) : (
              <Field label="Transit address">
                <Input value={ext.transitAddress} required maxLength={120} onChange={(e) => setExt({ ...ext, transitAddress: e.target.value })} />
              </Field>
            )}
            <Field label="Current place">
              <Input value={ext.fromPlace} required maxLength={50} onChange={(e) => setExt({ ...ext, fromPlace: e.target.value })} />
            </Field>
            <Field label="PIN code">
              <Input value={ext.fromPincode} required inputMode="numeric" maxLength={6} pattern="[1-9][0-9]{5}" onChange={(e) => setExt({ ...ext, fromPincode: e.target.value })} />
            </Field>
            <Field label="State">{stateSelect("ext-state", ext.fromStateCode, (v) => setExt({ ...ext, fromStateCode: v }))}</Field>
            <Field label="Extended at (IST)">
              <Input type="datetime-local" value={ext.extendedAt} required max={nowInput} onChange={(e) => setExt({ ...ext, extendedAt: e.target.value })} />
            </Field>
            <Field label="Remarks" className="sm:col-span-2">
              <Input value={ext.remarks} required maxLength={100} onChange={(e) => setExt({ ...ext, remarks: e.target.value })} />
            </Field>
          </div>
          {extValid && <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">New validity: until <b>{fmtDateTime(extValid)}</b>.</p>}
          <Footer busy={busy} onCancel={() => setOpen(null)} submit="Extend validity" />
        </form>
      </EwbDialog>
    </div>
  );
}
