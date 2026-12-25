"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDownLeft, ArrowUpRight, LoaderCircle } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "../ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import {
  ADVANCE_MODES, CASH_PAYMENT_DEDUCTIBLE_LIMIT, CASH_RECEIPT_LIMIT, DIRECTION_META, money2, type AdvanceMode,
} from "@/lib/advances";
import { PartyPicker, type PartyOption } from "./PartyPicker";
import { Note } from "./Modal";

type Direction = "RECEIVED" | "PAID";

type Order = {
  id: number; kind: "SO" | "PO" | "PI"; number: string; date: string; status: string; total: number;
  advanced: number; requested: number | null; salesOrderId: number | null;
};
type Context = {
  party: { id: number; name: string; code: string; type: string; isActive: boolean; panNo: string | null; tdsApplicable: boolean; tdsSection: string | null };
  openAdvances: { id: number; number: string; date: string; balance: number }[];
  openBalance: number;
  openDocs: number;
  openDocsOutstanding: number;
  orders: Order[];
};

export type AdvanceFormInitial = {
  direction: Direction;
  partyId: number | null;
  /** "SO:12", "PI:3", "PO:4" or "". */
  link: string;
  amount: string;
};

const KIND_LABEL: Record<Order["kind"], string> = { SO: "Sales order", PI: "Proforma invoice", PO: "Purchase order" };

/** Remaining room on an order (or the proforma's requested advance) for new advances. */
function roomOn(o: Order): number {
  const cap = o.kind === "PI" && o.requested ? Math.min(o.requested, o.total || o.requested) : o.total;
  return Math.max(0, money2(cap - o.advanced));
}

export function AdvanceForm({ today, customers, suppliers, initial }: {
  today: string;
  customers: PartyOption[];
  suppliers: PartyOption[];
  initial: AdvanceFormInitial;
}) {
  const router = useRouter();
  const [direction, setDirection] = useState<Direction>(initial.direction);
  const [partyId, setPartyId] = useState<number | null>(initial.partyId);
  const [date, setDate] = useState(today);
  const [amount, setAmount] = useState(initial.amount);
  const [mode, setMode] = useState<AdvanceMode>("BANK");
  const [reference, setReference] = useState("");
  const [link, setLink] = useState(initial.link);
  const [notes, setNotes] = useState("");
  const [context, setContext] = useState<Context | null>(null);
  const [contextError, setContextError] = useState("");
  const [loading, setLoading] = useState(Boolean(initial.partyId));
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState("");

  const meta = DIRECTION_META[direction];
  const parties = direction === "RECEIVED" ? customers : suppliers;

  useEffect(() => {
    if (!partyId) return;
    const ctrl = new AbortController();
    fetch(`/api/advances/party-context?direction=${direction}&partyId=${partyId}`, { signal: ctrl.signal })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Could not load the party");
        const loaded = data as Context;
        setContext(loaded);
        // A prefilled order that cannot take an advance (closed, not approved, other party) is dropped, not sent
        // silently; `prefillDropped` below tells the user.
        setLink((l) => (l && !loaded.orders.some((o) => `${o.kind}:${o.id}` === l) ? "" : l));
      })
      .catch((e: unknown) => {
        // A request superseded by a newer party / direction must not touch the newer one's state.
        if (ctrl.signal.aborted) return;
        setContext(null);
        setContextError(e instanceof Error && e.message ? e.message : "Could not load the party");
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [direction, partyId]);

  function chooseParty(id: number | null) {
    setPartyId(id);
    setLink("");
    setContext(null);
    setContextError("");
    setLoading(Boolean(id));
  }

  function chooseDirection(next: Direction) {
    if (next === direction) return;
    setDirection(next);
    setLink("");
    setContext(null);
    setContextError("");
    const list = next === "RECEIVED" ? customers : suppliers;
    // A party set up as both stays and reloads for the new direction; any other is cleared. Either way
    // the loading flag is set here: a load in flight is aborted and will not reset it.
    const keep = partyId !== null && list.some((p) => p.id === partyId);
    if (!keep) setPartyId(null);
    setLoading(keep);
  }

  const orders = useMemo(() => context?.orders ?? [], [context]);
  const linked = orders.find((o) => `${o.kind}:${o.id}` === link) ?? null;
  // The order in the link (?purchaseOrderId= / ?salesOrderId= / ?proformaId=) cannot take an advance.
  const prefillDropped = Boolean(initial.link) && partyId === initial.partyId && direction === initial.direction
    && context !== null && !context.orders.some((o) => `${o.kind}:${o.id}` === initial.link);
  const amt = money2(Number(String(amount).replace(/,/g, "")) || 0);

  const errors: Record<string, string> = {};
  if (!partyId) errors.party = `Select the ${meta.partyLabel.toLowerCase()}`;
  if (!(amt > 0)) errors.amount = "Enter an amount more than zero";
  if (!date) errors.date = "Enter the date";
  else if (date > today) errors.date = "The date cannot be in the future";
  if (mode === "CHEQUE" && !reference.trim()) errors.reference = "Enter the cheque number";
  if (direction === "RECEIVED" && mode === "CASH" && amt >= CASH_RECEIPT_LIMIT) {
    errors.mode = `Cash of ${fmtMoney(CASH_RECEIPT_LIMIT)} or more from one person in a day is not allowed (section 269ST) — use bank, UPI or cheque`;
  }
  if (linked && amt > 0 && linked.total > 0 && amt > money2(linked.total - linked.advanced) + 0.01) {
    errors.amount = `Only ${fmtMoney(Math.max(0, linked.total - linked.advanced))} of ${linked.number} is not yet covered by advances`;
  }
  const valid = Object.keys(errors).length === 0;
  const show = (key: string) => (touched ? errors[key] : undefined);

  const liquidity = mode === "CASH" ? "Cash in Hand (1005)" : "Bank (1200)";
  const journal = direction === "RECEIVED"
    ? [{ side: "Dr", account: liquidity }, { side: "Cr", account: meta.ledger }]
    : [{ side: "Dr", account: meta.ledger }, { side: "Cr", account: liquidity }];

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    setServerError("");
    if (!valid) return;
    setBusy(true);
    try {
      const [kind, id] = link.split(":");
      const res = await fetch("/api/advances", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          direction, partyId, date, amount: amt, mode, reference, notes,
          salesOrderId: kind === "SO" ? Number(id) : linked?.kind === "PI" ? linked.salesOrderId : null,
          proformaInvoiceId: kind === "PI" ? Number(id) : null,
          purchaseOrderId: kind === "PO" ? Number(id) : null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save the advance");
      router.push(`/advances/${data.id}`);
      router.refresh();
    } catch (err) {
      setServerError(err instanceof Error ? err.message : "Could not save the advance");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-4 lg:grid-cols-3">
      <div className="space-y-4 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
        <div role="radiogroup" aria-label="Advance direction" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(["RECEIVED", "PAID"] as const).map((d) => {
            const on = d === direction;
            const Icon = d === "RECEIVED" ? ArrowDownLeft : ArrowUpRight;
            return (
              <button key={d} type="button" role="radio" aria-checked={on} onClick={() => chooseDirection(d)}
                className={`flex items-start gap-3 rounded-lg px-3 py-2.5 text-left ring-1 ring-inset transition focus:outline-none focus:ring-2 focus:ring-indigo-400 ${
                  on ? "bg-indigo-50 ring-indigo-400" : "bg-white ring-slate-200 hover:bg-slate-50"}`}>
                <Icon className={`mt-0.5 h-4 w-4 ${on ? "text-indigo-600" : "text-slate-400"}`} aria-hidden="true" />
                <span>
                  <span className="block text-sm font-semibold text-slate-800">{DIRECTION_META[d].action}</span>
                  <span className="block text-xs text-slate-500">
                    {d === "RECEIVED" ? "Money in before the invoice — held as a liability until adjusted" : "Money out before the bill — held as an asset until adjusted"}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label htmlFor="adv-party" className="mb-1 block text-xs font-medium text-slate-600">{meta.partyLabel} *</label>
            <PartyPicker inputId="adv-party" options={parties} value={partyId} onChange={chooseParty} invalid={Boolean(show("party"))} />
            {show("party") && <p className="mt-1 text-xs text-rose-600">{show("party")}</p>}
            {parties.length === 0 && (
              <p className="mt-1 text-xs text-slate-500">
                No active {meta.partyLabel.toLowerCase()}s yet. <Link href="/parties/new" className="text-indigo-700 underline">Add a party</Link>
              </p>
            )}
          </div>

          <Field label="Date *">
            <Input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} aria-invalid={Boolean(show("date")) || undefined} />
            {show("date") && <span className="mt-1 block text-xs text-rose-600">{show("date")}</span>}
          </Field>
          <Field label="Amount (₹) *">
            <Input inputMode="decimal" value={amount} placeholder="0.00" onChange={(e) => setAmount(e.target.value)}
              aria-invalid={Boolean(show("amount")) || undefined} className="tabular-nums" />
            {show("amount") && <span className="mt-1 block text-xs text-rose-600">{show("amount")}</span>}
          </Field>

          <Field label="Mode *">
            <Select value={mode} onChange={(e) => setMode(e.target.value as AdvanceMode)} aria-invalid={Boolean(show("mode")) || undefined}>
              {ADVANCE_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </Select>
            {show("mode") && <span className="mt-1 block text-xs text-rose-600">{show("mode")}</span>}
          </Field>
          <Field label={mode === "CHEQUE" ? "Cheque number *" : mode === "CASH" ? "Receipt / voucher no." : "UTR / transaction reference"}>
            <Input value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)}
              placeholder={mode === "CHEQUE" ? "e.g. 004512, Sinhagad Bank" : mode === "UPI" ? "UPI transaction ID" : mode === "CASH" ? "optional" : "e.g. SNHGN26123456789"}
              aria-invalid={Boolean(show("reference")) || undefined} />
            {show("reference") && <span className="mt-1 block text-xs text-rose-600">{show("reference")}</span>}
          </Field>

          <div className="sm:col-span-2">
            <label htmlFor="adv-link" className="mb-1 block text-xs font-medium text-slate-600">
              Against {direction === "RECEIVED" ? "sales order / proforma invoice" : "purchase order"} (optional)
            </label>
            <Select id="adv-link" value={link} onChange={(e) => setLink(e.target.value)} disabled={!partyId || loading}>
              <option value="">{loading ? "Loading…" : "Not linked — general advance on account"}</option>
              {(["SO", "PI", "PO"] as const).map((kind) => {
                const group = orders.filter((o) => o.kind === kind);
                if (!group.length) return null;
                return (
                  <optgroup key={kind} label={`${KIND_LABEL[kind]}s`}>
                    {group.map((o) => (
                      <option key={`${o.kind}:${o.id}`} value={`${o.kind}:${o.id}`}>
                        {o.number} · {fmtDate(o.date)} · {fmtMoney(o.total)}{o.advanced > 0 ? ` · ${fmtMoney(o.advanced)} advanced` : ""} · {o.status.replace(/_/g, " ").toLowerCase()}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </Select>
            {linked && (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span>
                  {KIND_LABEL[linked.kind]} value {fmtMoney(linked.total)}; advances so far {fmtMoney(linked.advanced)}
                  {linked.requested ? `; advance requested ${fmtMoney(linked.requested)}` : ""}.
                </span>
                {roomOn(linked) > 0 && (
                  <button type="button" className="font-medium text-indigo-700 underline" onClick={() => setAmount(String(roomOn(linked)))}>
                    Use {fmtMoney(roomOn(linked))}
                  </button>
                )}
              </div>
            )}
            {prefillDropped && !link && (
              <p className="mt-1 text-xs text-amber-700">
                The order you came from cannot take an advance (it is closed, not approved yet, or belongs to another party). Pick an open order or record the advance on account.
              </p>
            )}
            {contextError && !loading && (
              <p className="mt-1 text-xs text-amber-700" role="alert">
                {contextError} — the party&apos;s orders and open {meta.docPlural} are not shown, but you can still record the advance.
              </p>
            )}
          </div>

          <Field label="Notes" className="sm:col-span-2">
            <Textarea value={notes} maxLength={1000} rows={2} onChange={(e) => setNotes(e.target.value)} placeholder="Purpose, terms or who handed it over" />
          </Field>
        </div>

        {direction === "PAID" && mode === "CASH" && amt > CASH_PAYMENT_DEDUCTIBLE_LIMIT && (
          <Note tone="warn">
            Cash payments above {fmtMoney(CASH_PAYMENT_DEDUCTIBLE_LIMIT)} to one person in a day are not allowed as a business expense (section 40A(3)). Prefer bank transfer.
          </Note>
        )}
        {serverError && <Note tone="error">{serverError}</Note>}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-3">
          <Button variant="ghost" onClick={() => router.push("/advances")} disabled={busy}>Cancel</Button>
          <Button type="submit" disabled={busy || (touched && !valid)}>
            {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {direction === "RECEIVED" ? "Record advance received" : "Record advance paid"}
          </Button>
        </div>
      </div>

      <aside className="space-y-3">
        <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <h3 className="text-sm font-semibold text-slate-800">Journal on save</h3>
          <table className="mt-2 w-full text-xs">
            <tbody>
              {journal.map((j) => (
                <tr key={j.side} className="border-b border-slate-100 last:border-0">
                  <td className="py-1.5 pr-2 font-semibold text-slate-500">{j.side}</td>
                  <td className="py-1.5 text-slate-700">{j.account}</td>
                  <td className="py-1.5 text-right tabular-nums text-slate-800">{amt > 0 ? fmtMoney(amt) : "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-[11px] text-slate-500">
            A {direction === "RECEIVED" ? "receipt" : "payment"} document (PAY-) is created on account, so the party statement shows it.
          </p>
        </div>

        {partyId && loading && <div className="rounded-xl bg-white p-4 text-xs text-slate-500 shadow-sm ring-1 ring-slate-200">Loading the party’s position…</div>}
        {context && !loading && (
          <div className="space-y-2 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
            <h3 className="text-sm font-semibold text-slate-800">{context.party.name}</h3>
            <dl className="grid grid-cols-2 gap-2 text-xs">
              <div>
                <dt className="text-slate-400">Open advances</dt>
                <dd className="font-semibold tabular-nums text-slate-800">{fmtMoney(context.openBalance)}</dd>
              </div>
              <div>
                <dt className="text-slate-400">Open {meta.docPlural}</dt>
                <dd className="font-semibold tabular-nums text-slate-800">{fmtMoney(context.openDocsOutstanding)} <span className="font-normal text-slate-400">({context.openDocs})</span></dd>
              </div>
            </dl>
            {context.openAdvances.length > 0 && (
              <ul className="space-y-0.5 text-xs">
                {context.openAdvances.slice(0, 5).map((a) => (
                  <li key={a.id}>
                    <Link href={`/advances/${a.id}`} className="text-indigo-700 hover:underline">{a.number}</Link>
                    <span className="text-slate-500"> · {fmtDate(a.date)} · {fmtMoney(a.balance)} unadjusted</span>
                  </li>
                ))}
              </ul>
            )}
            {context.openDocsOutstanding > 0 && (
              <Note>
                {context.party.name} has {fmtMoney(context.openDocsOutstanding)} outstanding on {context.openDocs} open {context.openDocs === 1 ? meta.docLabel : meta.docPlural}.
                {direction === "RECEIVED"
                  ? " If this money settles those invoices, record a payment against them instead — or adjust the advance right after saving."
                  : " If this money settles those bills, pay the bills instead — or adjust the advance right after saving."}
              </Note>
            )}
            {direction === "PAID" && context.party.tdsApplicable && (
              <Note tone="warn">
                TDS{context.party.tdsSection ? ` under section ${context.party.tdsSection}` : ""} applies to this supplier. Record the deduction in TDS after saving — enter here only the cash actually paid.
                {!context.party.panNo ? " No PAN on file: the higher no-PAN rate applies." : ""}
              </Note>
            )}
          </div>
        )}

        <Note>
          {direction === "RECEIVED"
            ? "No GST is charged on advances received for goods (Notification 66/2017-Central Tax). For services, GST is due when the advance is received — raise the tax document separately."
            : "No input GST arises on an advance; it is claimed on the supplier's tax invoice."}
        </Note>
      </aside>
    </form>
  );
}
