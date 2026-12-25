"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Landmark, LoaderCircle } from "lucide-react";
import type { TdsRegisterRow } from "@/server/api/tds";
import { Badge, Button, Field, Input, Select, Textarea } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { BSR_REGEX, CHALLAN_SERIAL_REGEX, MAJOR_HEAD_LABELS, buildCin, lateDepositInterest, quarterLabel, type ChallanMajorHead } from "@/lib/tds";

type Group = { key: string; sectionCode: string; majorHead: ChallanMajorHead; financialYear: string; quarter: number; rows: TdsRegisterRow[]; total: number };

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Pending deductions grouped by section, major head and quarter, with the challan entry form: one
 * ITNS-281 challan pays one section of one quarter under one major head (0020 company deductees,
 * 0021 the others), and its tax amount is always the selected deductions' total.
 */
export function ChallanForm({ pending, accounts, canWrite, today }: {
  pending: TdsRegisterRow[];
  accounts: { code: string; name: string }[];
  canWrite: boolean;
  today: string;
}) {
  const router = useRouter();
  const groups = useMemo<Group[]>(() => {
    const by = new Map<string, Group>();
    for (const r of pending) {
      const key = `${r.sectionCode}|${r.majorHead}|${r.financialYear}|${r.quarter}`;
      const g = by.get(key) ?? { key, sectionCode: r.sectionCode, majorHead: r.majorHead, financialYear: r.financialYear, quarter: r.quarter, rows: [], total: 0 };
      g.rows.push(r);
      g.total = r2(g.total + r.amount);
      by.set(key, g);
    }
    return [...by.values()].sort((a, b) => a.financialYear.localeCompare(b.financialYear) || a.quarter - b.quarter
      || a.sectionCode.localeCompare(b.sectionCode) || a.majorHead.localeCompare(b.majorHead));
  }, [pending]);

  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [groupKey, setGroupKey] = useState<string | null>(null);
  const [depositDate, setDepositDate] = useState(today);
  const [bsrCode, setBsrCode] = useState("");
  const [serial, setSerial] = useState("");
  const [interest, setInterest] = useState<string | null>(null);
  const [lateFee, setLateFee] = useState("0");
  const [accountCode, setAccountCode] = useState(accounts.find((a) => a.code === "1200")?.code ?? accounts[0]?.code ?? "");
  const [notes, setNotes] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const chosen = pending.filter((r) => selected.has(r.id));
  const tax = r2(chosen.reduce((s, r) => s + r.amount, 0));
  const suggested = chosen.reduce((s, r) => s + lateDepositInterest(r.amount, r.date, depositDate || today), 0);
  const interestValue = interest === null ? suggested : Number(interest || 0);
  const fee = Number(lateFee || 0);
  const total = r2(tax + (Number.isFinite(interestValue) ? interestValue : 0) + (Number.isFinite(fee) ? fee : 0));
  const cin = BSR_REGEX.test(bsrCode) && CHALLAN_SERIAL_REGEX.test(serial) && depositDate ? buildCin(bsrCode, depositDate, serial) : "";
  const group = groups.find((g) => g.key === groupKey) ?? null;
  const tooEarly = chosen.filter((r) => r.date > depositDate);

  function toggle(row: TdsRegisterRow, g: Group) {
    setError("");
    if (groupKey !== g.key) {
      setGroupKey(g.key);
      setSelected(new Set([row.id]));
      return;
    }
    const next = new Set(selected);
    if (next.has(row.id)) next.delete(row.id); else next.add(row.id);
    setSelected(next);
    if (!next.size) setGroupKey(null);
  }
  function toggleGroup(g: Group) {
    setError("");
    const all = g.rows.every((r) => selected.has(r.id)) && groupKey === g.key;
    if (all) { setSelected(new Set()); setGroupKey(null); return; }
    setGroupKey(g.key);
    setSelected(new Set(g.rows.map((r) => r.id)));
  }

  function check(): string {
    if (!chosen.length) return "Pick the deductions this challan pays";
    if (!depositDate) return "Enter the deposit date";
    if (depositDate > today) return "The deposit date cannot be in the future";
    if (tooEarly.length) return `The deposit date is before the deduction date of ${tooEarly[0].number}`;
    if (!BSR_REGEX.test(bsrCode)) return "BSR code must be 7 digits";
    if (!CHALLAN_SERIAL_REGEX.test(serial)) return "Challan serial number must be 5 digits";
    if (!Number.isFinite(interestValue) || interestValue < 0) return "Interest must be zero or more";
    if (!Number.isFinite(fee) || fee < 0) return "Late fee must be zero or more";
    if (!accountCode) return "Choose the bank or cash account";
    return "";
  }

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/tds/challans", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deductionIds: chosen.map((r) => r.id), depositDate, bsrCode, challanSerialNo: serial, cin,
          taxAmount: tax, interest: r2(interestValue), lateFee: r2(fee), accountCode, notes,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record the challan");
      setConfirm(false);
      setSelected(new Set());
      setGroupKey(null);
      setBsrCode(""); setSerial(""); setInterest(null); setLateFee("0"); setNotes("");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not record the challan");
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  }

  if (!pending.length) {
    return <p className="py-6 text-center text-sm text-slate-500">Nothing is waiting for deposit. Deduct TDS on a vendor bill and it appears here.</p>;
  }

  return (
    <div className="space-y-5">
      {groups.map((g) => {
        const all = groupKey === g.key && g.rows.every((r) => selected.has(r.id));
        const overdue = g.rows.filter((r) => r.overdue).length;
        return (
          <div key={g.key} className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 px-3 py-2 text-sm">
              <label className="flex items-center gap-2 font-semibold text-slate-800">
                {canWrite && <input type="checkbox" className="h-4 w-4 rounded border-slate-300" checked={all} onChange={() => toggleGroup(g)} aria-label={`Select all ${g.sectionCode} ${g.majorHead} ${quarterLabel(g.quarter)}`} />}
                {g.sectionCode} · {quarterLabel(g.quarter)} · FY {g.financialYear}
                <span className="font-normal text-slate-500">· {MAJOR_HEAD_LABELS[g.majorHead]}</span>
              </label>
              <span className="text-slate-600">
                {g.rows.length} deduction(s) · <span className="font-semibold tabular-nums">{fmtMoney(g.total)}</span>
                {overdue > 0 && <span className="ml-2"><Badge status="OVERDUE" label={`${overdue} overdue`} /></span>}
              </span>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-slate-500">
                  {canWrite && <th className="w-8 px-3 py-1.5" />}
                  <th className="px-3 py-1.5 font-semibold">TDS no.</th><th className="px-3 py-1.5 font-semibold">Date</th>
                  <th className="px-3 py-1.5 font-semibold">Party</th><th className="px-3 py-1.5 font-semibold">Against</th>
                  <th className="px-3 py-1.5 text-right font-semibold">TDS</th><th className="px-3 py-1.5 font-semibold">Due</th>
                  <th className="px-3 py-1.5 text-right font-semibold">Interest to date</th>
                </tr>
              </thead>
              <tbody>
                {g.rows.map((r) => (
                  <tr key={r.id} className="border-t border-slate-100">
                    {canWrite && (
                      <td className="px-3 py-1.5">
                        <input type="checkbox" className="h-4 w-4 rounded border-slate-300" checked={selected.has(r.id)} onChange={() => toggle(r, g)} aria-label={`Select ${r.number}`} />
                      </td>
                    )}
                    <td className="px-3 py-1.5 font-medium text-slate-800">{r.number}</td>
                    <td className="px-3 py-1.5">{fmtDate(r.date)}</td>
                    <td className="px-3 py-1.5">{r.partyName}{r.panNo ? <span className="ml-1 text-xs text-slate-400">{r.panNo}</span> : null}</td>
                    <td className="px-3 py-1.5">{r.refHref ? <Link href={r.refHref} className="text-indigo-700 hover:underline">{r.refNo}</Link> : r.refNo ?? "-"}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{fmtMoney(r.amount)}</td>
                    <td className="px-3 py-1.5">{r.overdue ? <Badge status="OVERDUE" label={`Overdue since ${fmtDate(r.dueDate)}`} /> : fmtDate(r.dueDate)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{r.interest ? fmtMoney(r.interest) : "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}

      {canWrite && (
        <div className="rounded-lg bg-white p-4 ring-1 ring-indigo-200">
          <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-800">
            <Landmark className="h-4 w-4 text-indigo-600" aria-hidden="true" /> Record challan (ITNS 281)
            {group && <span className="font-normal text-slate-500">· {group.sectionCode} · {quarterLabel(group.quarter)} · major head {group.majorHead} · {chosen.length} deduction(s)</span>}
          </h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Deposit date">
              <Input type="date" value={depositDate} max={today} onChange={(e) => setDepositDate(e.target.value)} />
            </Field>
            <Field label="BSR code" hint="7 digits, from the challan counterfoil">
              <Input value={bsrCode} inputMode="numeric" maxLength={7} onChange={(e) => setBsrCode(e.target.value.replace(/\D/g, ""))} />
            </Field>
            <Field label="Challan serial no." hint="5 digits">
              <Input value={serial} inputMode="numeric" maxLength={5} onChange={(e) => setSerial(e.target.value.replace(/\D/g, ""))} />
            </Field>
            <Field label="Paid from">
              <Select value={accountCode} onChange={(e) => setAccountCode(e.target.value)}>
                {accounts.map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}
              </Select>
            </Field>
            <Field label="Tax (sum of selected)">
              <Input value={fmtMoney(tax)} readOnly aria-label="Tax amount" />
            </Field>
            <Field label="Interest (₹)" hint={`Suggested ${fmtMoney(suggested)}: 1.5% per month or part, for information`}>
              <Input type="number" step="any" min={0} value={interest ?? String(suggested)} onChange={(e) => setInterest(e.target.value)} />
            </Field>
            <Field label="Late fee (₹)">
              <Input type="number" step="any" min={0} value={lateFee} onChange={(e) => setLateFee(e.target.value)} />
            </Field>
            <Field label="Total paid">
              <Input value={fmtMoney(total)} readOnly aria-label="Total paid" />
            </Field>
            <Field label="Notes" className="sm:col-span-2 lg:col-span-4">
              <Textarea value={notes} maxLength={500} rows={2} onChange={(e) => setNotes(e.target.value)} />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-slate-500">{cin ? `CIN ${cin}` : "The CIN is built from the BSR code, the deposit date and the serial number."}</span>
            <Button onClick={() => { const e = check(); setError(e); if (!e) setConfirm(true); }} disabled={!chosen.length}>
              <Landmark className="h-4 w-4" aria-hidden="true" /> Record challan {chosen.length ? fmtMoney(total) : ""}
            </Button>
          </div>
          {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        </div>
      )}

      {confirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={(e) => e.target === e.currentTarget && !busy && setConfirm(false)}>
          <div role="dialog" aria-modal="true" aria-label="Confirm challan" className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="mb-3 text-base font-semibold text-slate-900">Record challan of {fmtMoney(total)}?</h3>
            <ul className="space-y-1.5 text-sm text-slate-600">
              <li>{chosen.length} deduction(s) of {group?.sectionCode} are marked deposited{group ? ` (tax applicable ${MAJOR_HEAD_LABELS[group.majorHead]})` : ""}.</li>
              <li>Journal on {fmtDate(depositDate)}: Dr TDS Payable {fmtMoney(tax)}{interestValue + fee > 0 ? ` + Dr Interest & Late Fee on TDS ${fmtMoney(r2(interestValue + fee))}` : ""} / Cr {accounts.find((a) => a.code === accountCode)?.name ?? accountCode} {fmtMoney(total)}.</li>
              <li>BSR {bsrCode} · serial {serial} · CIN {cin}</li>
            </ul>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setConfirm(false)} disabled={busy}>Cancel</Button>
              <Button onClick={submit} disabled={busy}>
                {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Record challan
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
