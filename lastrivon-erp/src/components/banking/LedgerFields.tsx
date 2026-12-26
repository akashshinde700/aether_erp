"use client";

import { Field } from "@/components/ui";
import {
  PAYMENT_MODES, defaultLedgerFor, isCashMode, ledgerLabel, ledgersForMode, type LedgerFieldsValue, type LedgerOption,
} from "@/lib/banking";

const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-400";

/**
 * Round 6 · mode, bank / cash ledger, cheque number and date, bank charges of a receipt or payment.
 * Changing the mode re-picks the default ledger of that mode (cash ledgers for CASH, bank ledgers
 * otherwise). Without any flagged ledger the server posts to the round-1 default (1005 / 1200).
 */
export function LedgerFields({
  value, onChange, ledgers, direction, modes,
}: {
  value: LedgerFieldsValue;
  onChange: (v: LedgerFieldsValue) => void;
  ledgers: readonly LedgerOption[];
  direction: "RECEIPT" | "PAYMENT";
  /** Limit the modes offered (default: all). */
  modes?: readonly string[];
}) {
  const offered = PAYMENT_MODES.filter((m) => !modes || modes.includes(m.value));
  const fit = ledgersForMode(ledgers, value.mode);
  const cash = isCashMode(value.mode);
  const set = (patch: Partial<LedgerFieldsValue>) => onChange({ ...value, ...patch });

  function changeMode(mode: string) {
    const l = defaultLedgerFor(ledgers, mode);
    onChange({
      ...value, mode, accountId: l ? String(l.id) : "",
      chequeNo: mode === "CHEQUE" ? value.chequeNo : "", chequeDate: mode === "CHEQUE" ? value.chequeDate : "",
      bankCharges: isCashMode(mode) ? "" : value.bankCharges,
    });
  }

  return (
    <>
      <Field label="Mode">
        <select value={value.mode} onChange={(e) => changeMode(e.target.value)} className={inputCls}>
          {offered.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
        </select>
      </Field>
      <Field label={cash ? "Cash ledger" : "Bank ledger"} hint={fit.length ? undefined : `No ${cash ? "cash" : "bank"} ledger is set up: the default ${cash ? "Cash in Hand (1005)" : "Bank (1200)"} is used`}>
        <select value={value.accountId} onChange={(e) => set({ accountId: e.target.value })} className={inputCls}>
          {fit.length === 0 && <option value="">Default {cash ? "cash" : "bank"} ledger</option>}
          {fit.map((l) => <option key={l.id} value={l.id}>{ledgerLabel(l)}</option>)}
        </select>
      </Field>
      {value.mode === "CHEQUE" && (
        <>
          <Field label="Cheque number">
            <input value={value.chequeNo} onChange={(e) => set({ chequeNo: e.target.value })} maxLength={30} inputMode="numeric" className={inputCls} />
          </Field>
          <Field label="Cheque date">
            <input type="date" value={value.chequeDate} onChange={(e) => set({ chequeDate: e.target.value })} className={inputCls} />
          </Field>
        </>
      )}
      {!cash && (
        <Field label="Bank charges (₹)" hint={direction === "RECEIPT" ? "Kept by the bank: the ledger gets the amount less charges" : "Charged on top: the ledger pays amount plus charges"}>
          <input type="number" inputMode="decimal" min={0} step="any" value={value.bankCharges} placeholder="0"
            onChange={(e) => set({ bankCharges: e.target.value })} className={inputCls} />
        </Field>
      )}
    </>
  );
}
