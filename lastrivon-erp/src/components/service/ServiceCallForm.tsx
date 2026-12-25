"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CircleAlert, LoaderCircle, ShieldAlert, ShieldCheck, TriangleAlert } from "lucide-react";
import { Button, Card, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import {
  CALL_SOURCE_KEYS, CALL_SOURCE_LABEL, CALL_TYPE_KEYS, CALL_TYPE_LABEL, PRIORITY_KEYS, PRIORITY_LABEL, SLA_HOURS,
  callStatusLabel, contractTypeLabel, istInstant, isPriority,
} from "./meta";
import { callApi, errorText, looksLikePhone } from "./api";

export type CallFormValues = {
  partyId: string;
  contactName: string;
  contactPhone: string;
  siteAddress: string;
  source: string;
  itemId: string;
  serialNo: string;
  serialId: string;
  contractId: string;
  callType: string;
  priority: string;
  issue: string;
  /** datetime-local, IST */
  openedAt: string;
  assignedToId: string;
  /** null = follow the coverage default */
  isChargeable: boolean | null;
  serviceCharge: string;
};

export type EngineerOption = { id: number; name: string; role: string; department: string | null; openCalls: number };

type Ctx = {
  party: { id: number; name: string; contactName: string | null; contactPhone: string | null; siteAddress: string | null };
  serial: { id: number; serialNo: string; itemId: number; item: string; status: string; warrantyUntil: string | null; holder: string | null; holderIsCustomer: boolean } | null;
  serialNo: string | null;
  serialError: string | null;
  itemId: number | null;
  coverage: {
    covered: boolean; underWarranty: boolean; labourChargeable: boolean; sparesChargeable: boolean; summary: string;
    contract: { id: number; number: string; contractType: string; end: string } | null;
  };
  serials: { id: number; serialNo: string; status: string; itemId: number; item: string; warrantyUntil: string | null }[];
  contracts: { id: number; number: string; contractType: string; start: string; end: string; scope: string }[];
  openCalls: { id: number; number: string; status: string; issue: string; openedAt: string }[];
};

type Props = {
  mode: "create" | "edit";
  callId?: number;
  callNumber?: string;
  parties: SearchSelectOption[];
  products: SearchSelectOption[];
  engineers: EngineerOption[];
  initial: CallFormValues;
  /** Service desk: may set chargeability and the service charge. */
  canSetCharges: boolean;
  /** Edit: the customer can no longer change (work started, spares issued or billed). */
  partyLocked?: boolean;
  /** Edit: the charges are frozen (billed). */
  chargesLocked?: string | null;
  /** Now as a datetime-local value (IST), from the server. */
  nowLocal: string;
};

const err = "mt-1 flex items-center gap-1 text-[11px] font-medium text-rose-600";

/** Log or edit a service call: customer and contact, equipment and live coverage, problem, SLA, engineer, charges. */
export function ServiceCallForm({ mode, callId, callNumber, parties, products, engineers, initial, canSetCharges, partyLocked, chargesLocked, nowLocal }: Props) {
  const router = useRouter();
  const [v, setV] = useState<CallFormValues>(initial);
  // Context answers are kept with the customer they belong to, so another customer's coverage never shows.
  const [fetched, setFetched] = useState<{ partyId: string; data: Ctx } | null>(null);
  const ctx = fetched && v.partyId && fetched.partyId === v.partyId ? fetched.data : null;
  const [ctxBusy, setCtxBusy] = useState(false);
  const [ctxError, setCtxError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tried, setTried] = useState(false);
  const [seen, setSeen] = useState<Record<string, boolean>>({});
  // Prefilled contact / site values (e.g. from a contract) are kept when the customer's defaults arrive.
  const touched = useRef<Record<string, boolean>>({
    contactName: Boolean(initial.contactName), contactPhone: Boolean(initial.contactPhone), siteAddress: Boolean(initial.siteAddress),
  });
  const lastParty = useRef<number | null>(mode === "edit" ? Number(initial.partyId) || null : null);

  const set = <K extends keyof CallFormValues>(k: K, val: CallFormValues[K]) => {
    touched.current[k] = true;
    setV((p) => ({ ...p, [k]: val }));
  };
  const blur = (k: string) => setSeen((s) => ({ ...s, [k]: true }));

  useEffect(() => {
    if (!v.partyId) return;
    const partyId = v.partyId;
    const ac = new AbortController();
    const timer = setTimeout(async () => {
      setCtxBusy(true);
      setCtxError("");
      try {
        const qs = new URLSearchParams({ partyId });
        if (v.itemId) qs.set("itemId", v.itemId);
        if (v.serialId) qs.set("serialId", v.serialId);
        else if (v.serialNo.trim()) qs.set("serialNo", v.serialNo.trim());
        if (v.openedAt) qs.set("openedAt", v.openedAt);
        const data = await callApi<Ctx>(`/api/service-calls/context?${qs.toString()}`, "GET", undefined, ac.signal);
        setFetched({ partyId, data });
        if (mode === "create" && lastParty.current !== data.party.id) {
          lastParty.current = data.party.id;
          setV((p) => ({
            ...p,
            contactName: touched.current.contactName ? p.contactName : data.party.contactName ?? "",
            contactPhone: touched.current.contactPhone ? p.contactPhone : data.party.contactPhone ?? "",
            siteAddress: touched.current.siteAddress ? p.siteAddress : data.party.siteAddress ?? "",
          }));
        }
        if (data.serial) {
          const s = data.serial;
          setV((p) => (p.itemId ? p : { ...p, itemId: String(s.itemId) }));
        }
      } catch (e) {
        if (!ac.signal.aborted) setCtxError(errorText(e));
      } finally {
        if (!ac.signal.aborted) setCtxBusy(false);
      }
    }, 350);
    return () => { clearTimeout(timer); ac.abort(); };
  }, [v.partyId, v.itemId, v.serialNo, v.serialId, v.openedAt, mode]);

  const cov = ctx?.coverage ?? null;
  const chargeable = v.isChargeable ?? (cov ? cov.labourChargeable : true);
  const priority = isPriority(v.priority) ? v.priority : "MEDIUM";
  const dueText = useMemo(() => {
    if (mode !== "create" || !v.openedAt) return null;
    const [day, time] = v.openedAt.split("T");
    if (!day || !time) return null;
    const start = istInstant(day, time.slice(0, 5));
    if (Number.isNaN(start.getTime())) return null;
    const due = new Date(start.getTime() + SLA_HOURS[priority] * 3_600_000);
    return due.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  }, [v.openedAt, priority, mode]);

  const duplicates = (ctx?.openCalls ?? []).filter((c) => c.id !== callId);
  const engineerOptions: SearchSelectOption[] = engineers.map((e) => ({
    value: e.id, label: e.name,
    sub: `${e.role.replace(/_/g, " ").toLowerCase()}${e.department ? ` · ${e.department}` : ""} · ${e.openCalls} open`,
  }));
  const serialOptions = ctx?.serials ?? [];

  const errors: Record<string, string> = {
    partyId: v.partyId ? "" : "Select the customer",
    issue: v.issue.trim().length >= 5 ? "" : "Describe the problem (at least 5 characters)",
    contactPhone: v.contactPhone.trim() && !looksLikePhone(v.contactPhone) ? "Enter a 10-digit mobile or a landline with STD code" : "",
    callType: v.callType === "WARRANTY" && cov && !cov.underWarranty ? "Nothing on record puts this equipment under warranty — pick another call type or add the serial" : "",
    openedAt: mode === "create" && v.openedAt && v.openedAt > nowLocal ? "The call cannot be logged in the future" : "",
    serviceCharge: chargeable && v.serviceCharge.trim() && !(Number(v.serviceCharge) >= 0) ? "Enter a valid amount" : "",
    serial: ctx?.serialError ?? "",
  };
  const show = (k: string) => (tried || seen[k]) && errors[k];
  const invalid = Object.values(errors).some(Boolean);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    setError("");
    if (invalid) return;
    const body: Record<string, unknown> = {
      contactName: v.contactName,
      contactPhone: v.contactPhone,
      siteAddress: v.siteAddress,
      source: v.source,
      itemId: v.itemId || null,
      serialNo: v.serialNo,
      callType: v.callType,
      priority: v.priority,
      issue: v.issue,
      contractId: v.contractId || null,
    };
    if (v.serialId) body.serialId = v.serialId;
    if (!partyLocked) body.partyId = v.partyId;
    if (canSetCharges && !chargesLocked) {
      // Send what the checkbox shows. Left on the default ("null") when logging, the server applies the cover
      // itself, so a slow or failed cover check never makes a covered call chargeable.
      if (v.isChargeable !== null || (mode === "edit" && cov)) body.isChargeable = chargeable;
      body.serviceCharge = chargeable ? v.serviceCharge || 0 : 0;
    }
    if (mode === "create") {
      body.openedAt = v.openedAt;
      if (v.assignedToId) body.assignedToId = v.assignedToId;
    }
    setBusy(true);
    try {
      if (mode === "create") {
        const data = await callApi<{ id: number }>("/api/service-calls", "POST", body);
        router.push(`/service-calls/${data.id}`);
      } else {
        await callApi(`/api/service-calls/${callId}`, "PUT", body);
        router.push(`/service-calls/${callId}`);
      }
      router.refresh();
    } catch (ex) {
      setError(errorText(ex));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Customer and contact">
          <div className="space-y-3">
            <Field label="Customer *" hint={partyLocked ? "Work has started on this call, so the customer is fixed" : undefined}>
              <SearchSelect
                label="Customer" value={v.partyId} options={parties} placeholder="Search customer by name, code or city"
                onChange={(val) => { set("partyId", val); set("contractId", ""); set("serialId", ""); }} disabled={partyLocked || busy} allowEmpty={false}
              />
              {show("partyId") && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.partyId}</span>}
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Contact person">
                <Input value={v.contactName} maxLength={120} onChange={(e) => set("contactName", e.target.value)} placeholder="Who reported the problem" />
              </Field>
              <Field label="Contact phone">
                <Input value={v.contactPhone} maxLength={40} inputMode="tel" onChange={(e) => set("contactPhone", e.target.value)} onBlur={() => blur("contactPhone")} placeholder="98xxxxxxxx" aria-invalid={Boolean(show("contactPhone"))} />
                {show("contactPhone") && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.contactPhone}</span>}
              </Field>
            </div>
            <Field label="Site address" hint="Where the engineer goes — defaults to the customer's ship-to address">
              <Textarea rows={2} maxLength={500} value={v.siteAddress} onChange={(e) => set("siteAddress", e.target.value)} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Received by">
                <Select value={v.source} onChange={(e) => set("source", e.target.value)}>
                  <option value="">Not recorded</option>
                  {CALL_SOURCE_KEYS.map((k) => <option key={k} value={k}>{CALL_SOURCE_LABEL[k]}</option>)}
                </Select>
              </Field>
              {mode === "create" ? (
                <Field label="Logged at" hint="Change it when the call came in earlier">
                  <Input type="datetime-local" value={v.openedAt} max={nowLocal} onChange={(e) => set("openedAt", e.target.value)} onBlur={() => blur("openedAt")} />
                  {show("openedAt") && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.openedAt}</span>}
                </Field>
              ) : (
                <Field label="Call number"><Input value={callNumber ?? ""} disabled readOnly /></Field>
              )}
            </div>
          </div>
        </Card>

        <Card title="Equipment and coverage">
          <div className="space-y-3">
            <Field label="Product" hint="The machine or part being serviced (optional for general complaints)">
              <SearchSelect label="Product" value={v.itemId} options={products} placeholder="Search item code or name" onChange={(val) => { set("itemId", val); set("serialId", ""); set("contractId", ""); }} disabled={busy} />
            </Field>
            <Field label="Serial number" hint={serialOptions.length ? `${serialOptions.length} serial(s) on record for this customer — start typing to pick` : "Free text when the serial is not on record"}>
              <Input
                value={v.serialNo} maxLength={80} list="svc-serials" autoComplete="off"
                onChange={(e) => { set("serialNo", e.target.value); set("serialId", ""); set("contractId", ""); }} onBlur={() => blur("serial")} placeholder="e.g. SB-26-0007"
              />
              <datalist id="svc-serials">
                {serialOptions.map((s) => <option key={s.id} value={s.serialNo}>{`${s.item}${s.warrantyUntil ? ` · warranty until ${s.warrantyUntil}` : ""}`}</option>)}
              </datalist>
              {errors.serial && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.serial}</span>}
              {ctx?.serial && (
                <span className="mt-1 block text-[11px] text-slate-500">
                  On record: {ctx.serial.item} · {ctx.serial.status.replace(/_/g, " ").toLowerCase()}
                  {ctx.serial.warrantyUntil ? ` · warranty until ${ctx.serial.warrantyUntil}` : " · no warranty date"}
                  {ctx.serial.holder && !ctx.serial.holderIsCustomer ? ` · supplied to ${ctx.serial.holder}` : ""}
                </span>
              )}
            </Field>
            {(ctx?.contracts.length ?? 0) > 0 && (
              <Field label="Contract" hint="Leave on automatic to use the best matching active contract">
                <Select value={v.contractId} onChange={(e) => set("contractId", e.target.value)}>
                  <option value="">Automatic</option>
                  {ctx?.contracts.map((c) => (
                    <option key={c.id} value={c.id}>{`${c.number} · ${contractTypeLabel(c.contractType)} · ${c.scope} · until ${c.end}`}</option>
                  ))}
                </Select>
              </Field>
            )}
            <div aria-live="polite">
              {!v.partyId ? (
                <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500 ring-1 ring-slate-200">Pick the customer to check warranty and AMC cover.</p>
              ) : ctxBusy && !ctx ? (
                <p className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500 ring-1 ring-slate-200"><LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Checking cover…</p>
              ) : ctxError ? (
                <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 ring-1 ring-rose-200">{ctxError}</p>
              ) : cov ? (
                <div className={`flex items-start gap-2 rounded-lg px-3 py-2 text-xs ring-1 ${cov.covered ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : "bg-amber-50 text-amber-800 ring-amber-200"}`}>
                  {cov.covered ? <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> : <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
                  <span>
                    <b className="font-semibold">{cov.covered ? "Covered" : "Not covered"}</b> — {cov.summary}
                    {ctxBusy && <LoaderCircle className="ml-1 inline h-3 w-3 animate-spin" aria-hidden="true" />}
                  </span>
                </div>
              ) : null}
            </div>
            {duplicates.length > 0 && (
              <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-200">
                <p className="flex items-center gap-1 font-semibold"><TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" /> Already open for this {v.serialNo || v.itemId ? "equipment" : "customer"}</p>
                <ul className="mt-1 space-y-0.5">
                  {duplicates.map((c) => (
                    <li key={c.id}>
                      <Link href={`/service-calls/${c.id}`} className="font-medium text-indigo-700 hover:underline">{c.number}</Link>
                      {` · ${callStatusLabel(c.status)} · ${c.issue}`}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </Card>

        <Card title="Problem and priority">
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Call type">
                <Select value={v.callType} onChange={(e) => set("callType", e.target.value)} onBlur={() => blur("callType")} aria-invalid={Boolean(show("callType"))}>
                  {CALL_TYPE_KEYS.map((k) => <option key={k} value={k}>{CALL_TYPE_LABEL[k]}</option>)}
                </Select>
                {errors.callType && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.callType}</span>}
              </Field>
              <Field label="Priority" hint={`Resolve within ${SLA_HOURS[priority]} h${dueText ? ` — by ${dueText}` : ""}`}>
                <Select value={v.priority} onChange={(e) => set("priority", e.target.value)}>
                  {PRIORITY_KEYS.map((k) => <option key={k} value={k}>{`${PRIORITY_LABEL[k]} (${SLA_HOURS[k]} h)`}</option>)}
                </Select>
              </Field>
            </div>
            <Field label="Problem reported *">
              <Textarea
                rows={4} maxLength={2000} value={v.issue} onChange={(e) => set("issue", e.target.value)} onBlur={() => blur("issue")}
                placeholder="What the customer reports: symptoms, error codes, when it started" aria-invalid={Boolean(show("issue"))}
              />
              {show("issue") && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.issue}</span>}
            </Field>
          </div>
        </Card>

        <Card title={mode === "create" ? "Engineer and charges" : "Charges"}>
          <div className="space-y-3">
            {mode === "create" && (
              <Field label="Assign engineer" hint="Optional — the engineer is notified; assign later from the call">
                <SearchSelect label="Engineer" value={v.assignedToId} options={engineerOptions} placeholder="Not assigned yet" onChange={(val) => set("assignedToId", val)} disabled={busy} />
              </Field>
            )}
            {canSetCharges ? (
              <>
                {chargesLocked && <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 ring-1 ring-slate-200">{chargesLocked}</p>}
                <label className="flex items-start gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox" className="mt-0.5 h-4 w-4 rounded border-slate-300" checked={chargeable} disabled={Boolean(chargesLocked)}
                    onChange={(e) => set("isChargeable", e.target.checked)}
                  />
                  <span>
                    Chargeable service (bill the visit / labour charge)
                    <span className="block text-[11px] text-slate-500">
                      {cov ? (cov.labourChargeable ? "Default: chargeable — no cover found." : "Default: free under the cover above.") : "Default follows the warranty / AMC cover."}
                      {v.isChargeable !== null && cov && v.isChargeable !== cov.labourChargeable && (
                        <button type="button" className="ml-1 font-medium text-indigo-700 hover:underline" onClick={() => set("isChargeable", null)}>Use the default</button>
                      )}
                    </span>
                  </span>
                </label>
                {chargeable && (
                  <Field label="Service charge (₹, before GST)" hint="Can be set or changed when billing; spares are billed separately">
                    <Input type="number" min={0} step="0.01" inputMode="decimal" value={v.serviceCharge} disabled={Boolean(chargesLocked)} onChange={(e) => set("serviceCharge", e.target.value)} onBlur={() => blur("serviceCharge")} />
                    {show("serviceCharge") && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.serviceCharge}</span>}
                  </Field>
                )}
                {cov && !cov.sparesChargeable && <p className="text-[11px] text-emerald-700">Spares on this call default to no charge ({cov.underWarranty ? "warranty" : "comprehensive cover"}).</p>}
              </>
            ) : (
              <p className="text-sm text-slate-500">Charges are set by the service desk.</p>
            )}
          </div>
        </Card>
      </div>

      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {tried && invalid && !error && <p role="alert" className="text-sm font-medium text-rose-600">Fix the highlighted fields to continue.</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link href={mode === "edit" && callId ? `/service-calls/${callId}` : "/service-calls"} className="rounded-md px-3.5 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">Cancel</Link>
        <Button type="submit" disabled={busy}>
          {busy && <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {mode === "create" ? "Log service call" : "Save changes"}
        </Button>
      </div>
    </form>
  );
}
