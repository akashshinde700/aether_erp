"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CircleAlert, LoaderCircle } from "lucide-react";
import { Button, Card, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { CONTRACT_TYPE_HINT, CONTRACT_TYPE_KEYS, CONTRACT_TYPE_LABEL, daysBetween, defaultContractEnd, type ContractTypeKey } from "./meta";
import { callApi, errorText } from "./api";

export type ContractFormValues = {
  partyId: string; contractType: string; itemId: string; serialNo: string; serialId: string; siteAddress: string;
  startDate: string; endDate: string; visitsIncluded: string; value: string; notes: string;
};

type Props = {
  mode: "create" | "edit";
  contractId?: number;
  contractNumber?: string;
  parties: SearchSelectOption[];
  products: SearchSelectOption[];
  initial: ContractFormValues;
  partyLocked?: boolean;
  /** Edit: calls were logged under the contract, so its type (their cover) is fixed. */
  typeLocked?: boolean;
  valueLocked?: string | null;
};

type Ctx = {
  party: { id: number; siteAddress: string | null };
  serials: { id: number; serialNo: string; item: string; itemId: number; warrantyUntil: string | null }[];
  serial: { id: number; itemId: number; item: string } | null;
  serialError: string | null;
};

const err = "mt-1 flex items-center gap-1 text-[11px] font-medium text-rose-600";

/** Create or edit an AMC / CAMC / warranty contract: customer, what it covers, period, visits and value. */
export function ContractForm({ mode, contractId, contractNumber, parties, products, initial, partyLocked, typeLocked, valueLocked }: Props) {
  const router = useRouter();
  const [v, setV] = useState<ContractFormValues>(initial);
  // Context answers are kept with the customer they belong to, so another customer's serials never show.
  const [fetched, setFetched] = useState<{ partyId: string; data: Ctx } | null>(null);
  const ctx = fetched && v.partyId && fetched.partyId === v.partyId ? fetched.data : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tried, setTried] = useState(false);
  const endTouched = useRef(mode === "edit");
  const siteTouched = useRef(mode === "edit");
  const lastParty = useRef<string>(mode === "edit" ? initial.partyId : "");
  const set = <K extends keyof ContractFormValues>(k: K, val: ContractFormValues[K]) => setV((p) => ({ ...p, [k]: val }));

  useEffect(() => {
    if (!v.partyId) return;
    const partyId = v.partyId;
    const ac = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const qs = new URLSearchParams({ partyId });
        if (v.itemId) qs.set("itemId", v.itemId);
        if (v.serialId) qs.set("serialId", v.serialId);
        else if (v.serialNo.trim()) qs.set("serialNo", v.serialNo.trim());
        const data = await callApi<Ctx>(`/api/service-calls/context?${qs.toString()}`, "GET", undefined, ac.signal);
        setFetched({ partyId, data });
        if (lastParty.current !== partyId) {
          lastParty.current = partyId;
          if (!siteTouched.current) setV((p) => ({ ...p, siteAddress: data.party.siteAddress ?? "" }));
        }
        if (data.serial) {
          const s = data.serial;
          setV((p) => (p.itemId ? p : { ...p, itemId: String(s.itemId) }));
        }
      } catch {
        /* the form still submits; the server validates */
      }
    }, 350);
    return () => { clearTimeout(timer); ac.abort(); };
  }, [v.partyId, v.itemId, v.serialNo, v.serialId]);

  function setStart(start: string) {
    setV((p) => ({ ...p, startDate: start, endDate: !endTouched.current && /^\d{4}-\d{2}-\d{2}$/.test(start) ? defaultContractEnd(start) : p.endDate }));
  }

  const span = /^\d{4}-\d{2}-\d{2}$/.test(v.startDate) && /^\d{4}-\d{2}-\d{2}$/.test(v.endDate) ? daysBetween(v.startDate, v.endDate) + 1 : null;
  const errors: Record<string, string> = {
    partyId: v.partyId ? "" : "Select the customer",
    startDate: v.startDate ? "" : "Enter the start date",
    endDate: !v.endDate ? "Enter the end date" : span !== null && span <= 0 ? "The end date cannot be before the start date" : span !== null && span > 3660 ? "A contract can run for at most 10 years" : "",
    visitsIncluded: v.visitsIncluded && !(/^\d+$/.test(v.visitsIncluded) && Number(v.visitsIncluded) <= 365) ? "Whole number from 0 to 365" : "",
    value: v.value && !(Number(v.value) >= 0) ? "Enter a valid amount" : "",
    serial: ctx?.serialError ?? "",
  };
  const invalid = Object.values(errors).some(Boolean);
  const show = (k: string) => tried && errors[k];

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    setError("");
    if (invalid) return;
    const body: Record<string, unknown> = {
      contractType: v.contractType, itemId: v.itemId || null, serialNo: v.serialNo, siteAddress: v.siteAddress,
      startDate: v.startDate, endDate: v.endDate, visitsIncluded: v.visitsIncluded === "" ? null : v.visitsIncluded, notes: v.notes,
    };
    if (v.serialId) body.serialId = v.serialId;
    if (!partyLocked) body.partyId = v.partyId;
    if (!valueLocked) body.value = v.value === "" ? null : v.value;
    setBusy(true);
    try {
      if (mode === "create") {
        const data = await callApi<{ id: number }>("/api/service-contracts", "POST", body);
        router.push(`/service-calls/contracts/${data.id}`);
      } else {
        await callApi(`/api/service-contracts/${contractId}`, "PUT", body);
        router.push(`/service-calls/contracts/${contractId}`);
      }
      router.refresh();
    } catch (ex) {
      setError(errorText(ex));
      setBusy(false);
    }
  }

  const type = (CONTRACT_TYPE_KEYS as readonly string[]).includes(v.contractType) ? (v.contractType as ContractTypeKey) : "AMC";

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Customer and cover">
          <div className="space-y-3">
            <Field label="Customer *" hint={partyLocked ? "Calls were logged under this contract, so the customer is fixed" : undefined}>
              <SearchSelect label="Customer" value={v.partyId} options={parties} placeholder="Search customer" onChange={(val) => set("partyId", val)} disabled={partyLocked || busy} allowEmpty={false} />
              {show("partyId") && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.partyId}</span>}
            </Field>
            <Field label="Contract type" hint={typeLocked ? "Calls were logged under this contract, so the type is fixed" : CONTRACT_TYPE_HINT[type]}>
              <Select value={v.contractType} disabled={typeLocked || busy} onChange={(e) => set("contractType", e.target.value)}>
                {CONTRACT_TYPE_KEYS.map((k) => <option key={k} value={k}>{CONTRACT_TYPE_LABEL[k]}</option>)}
              </Select>
            </Field>
            <Field label="Product" hint="Leave blank to cover all the customer's equipment">
              <SearchSelect label="Product" value={v.itemId} options={products} placeholder="All equipment" onChange={(val) => { set("itemId", val); set("serialId", ""); }} />
            </Field>
            <Field label="Serial number" hint="Fill to cover one machine only">
              <Input value={v.serialNo} maxLength={80} list="amc-serials" autoComplete="off" onChange={(e) => { set("serialNo", e.target.value); set("serialId", ""); }} />
              <datalist id="amc-serials">
                {(ctx?.serials ?? []).map((s) => <option key={s.id} value={s.serialNo}>{s.item}</option>)}
              </datalist>
              {errors.serial && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.serial}</span>}
            </Field>
            <Field label="Site address">
              <Textarea rows={2} maxLength={500} value={v.siteAddress} onChange={(e) => { siteTouched.current = true; set("siteAddress", e.target.value); }} />
            </Field>
          </div>
        </Card>

        <Card title="Period and value">
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Start date *">
                <Input type="date" value={v.startDate} onChange={(e) => setStart(e.target.value)} />
                {show("startDate") && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.startDate}</span>}
              </Field>
              <Field label="End date *" hint={span && span > 0 ? `${span} days` : "Default: one year"}>
                <Input type="date" value={v.endDate} min={v.startDate || undefined} onChange={(e) => { endTouched.current = true; set("endDate", e.target.value); }} />
                {(show("endDate") || (errors.endDate && v.endDate)) && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.endDate}</span>}
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Visits included" hint="Preventive visits in the period (blank = not limited)">
                <Input type="number" min={0} max={365} step={1} value={v.visitsIncluded} onChange={(e) => set("visitsIncluded", e.target.value)} />
                {errors.visitsIncluded && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.visitsIncluded}</span>}
              </Field>
              <Field label="Contract value (₹, before GST)" hint={valueLocked ?? "Billed from the contract page"}>
                <Input type="number" min={0} step="0.01" value={v.value} disabled={Boolean(valueLocked)} onChange={(e) => set("value", e.target.value)} />
                {errors.value && <span className={err}><CircleAlert className="h-3 w-3" aria-hidden="true" />{errors.value}</span>}
              </Field>
            </div>
            <Field label="Notes"><Textarea rows={3} maxLength={2000} value={v.notes} onChange={(e) => set("notes", e.target.value)} placeholder="Scope, exclusions, response commitments" /></Field>
          </div>
        </Card>
      </div>
      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {tried && invalid && !error && <p role="alert" className="text-sm font-medium text-rose-600">Fix the highlighted fields to continue.</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link href={mode === "edit" && contractId ? `/service-calls/contracts/${contractId}` : "/service-calls/contracts"} className="rounded-md px-3.5 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">Cancel</Link>
        <Button type="submit" disabled={busy}>{busy && <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />}{mode === "create" ? "Create contract" : `Save ${contractNumber ?? "contract"}`}</Button>
      </div>
    </form>
  );
}
