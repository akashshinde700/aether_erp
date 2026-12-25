"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Lock, Save } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { fmtMoney } from "@/lib/format";
import { PRIORITIES, PRIORITY_LABEL, PROJECT_REASON_MIN } from "@/lib/pm";
import { Note } from "./Modal";
import { errorText, parseNumber, sendJson } from "./api";

export type ProjectFormOptionsProp = {
  customers: { id: number; code: string; name: string; city: string | null }[];
  salesOrders: {
    id: number; number: string; date: string; partyId: number; partyName: string; status: string; subtotal: number; projects: string[];
    /** Non-cancelled projects on the order (one order carries one project). */
    projectIds?: number[];
    /** Delivery day (YYYY-MM-DD) — prefills the end date. */
    deliveryDate?: string | null;
  }[];
  managers: { id: number; name: string; role: string }[];
  /** Order statuses a project may be raised on (null / missing = any but cancelled). */
  soStatuses?: string[] | null;
};

export type ProjectFormValues = {
  id?: number; code?: string; name: string; partyId: number | null; salesOrderId: number | null; managerId: number | null;
  location: string; startDate: string; endDate: string; priority: string;
  contractValue: number | null; budgetMaterial: number | null; budgetLabour: number | null; budgetOther: number | null; description: string;
  budgetMachine?: number | null; budgetOverhead?: number | null;
  /** Revised end date (YYYY-MM-DD or ""), set once the baseline is locked. */
  revisedEndDate?: string;
  /** ISO time the baseline was locked (approval); dates then move through the revised end date. */
  baselineLockedAt?: string | null;
  /** Waiting for approval: the plan (customer, order, dates, contract value, budgets) is frozen until it is decided. */
  pendingApproval?: boolean;
};

/** Labels of the fields whose change on an approved project needs a reason (server REVISION_FIELDS). */
const REVISION_LABELS = {
  partyId: "customer", salesOrderId: "sales order", contractValue: "contract value", budgetMaterial: "material budget",
  budgetLabour: "labour budget", budgetOther: "other budget", budgetMachine: "machine budget", budgetOverhead: "overhead budget",
  revisedEndDate: "revised end date",
} as const;

const ROLE_LABEL: Record<string, string> = { ADMIN: "Admin", MANAGER: "Manager", PROJECT_ENGINEER: "Project engineer" };
const money = (v: number | null) => (v === null || v === undefined ? "" : String(v));

/** Create / edit a project: customer and sales order (prefills the contract value), manager, dates, budgets. */
export function ProjectForm({ initial, options }: { initial: ProjectFormValues; options: ProjectFormOptionsProp }) {
  const router = useRouter();
  const editing = Boolean(initial.id);
  const [name, setName] = useState(initial.name);
  const [partyId, setPartyId] = useState(initial.partyId ? String(initial.partyId) : "");
  const [salesOrderId, setSalesOrderId] = useState(initial.salesOrderId ? String(initial.salesOrderId) : "");
  const [managerId, setManagerId] = useState(initial.managerId ? String(initial.managerId) : "");
  const [location, setLocation] = useState(initial.location);
  const [startDate, setStartDate] = useState(initial.startDate);
  const [endDate, setEndDate] = useState(initial.endDate);
  const [priority, setPriority] = useState(initial.priority || "MEDIUM");
  const [contractValue, setContractValue] = useState(money(initial.contractValue));
  const [budgetMaterial, setBudgetMaterial] = useState(money(initial.budgetMaterial));
  const [budgetLabour, setBudgetLabour] = useState(money(initial.budgetLabour));
  const [budgetOther, setBudgetOther] = useState(money(initial.budgetOther));
  const [budgetMachine, setBudgetMachine] = useState(money(initial.budgetMachine ?? null));
  const [budgetOverhead, setBudgetOverhead] = useState(money(initial.budgetOverhead ?? null));
  const [revisedEndDate, setRevisedEndDate] = useState(initial.revisedEndDate ?? "");
  const [reason, setReason] = useState("");
  const [description, setDescription] = useState(initial.description);
  const locked = Boolean(initial.baselineLockedAt);
  // The server refuses plan changes while the project waits for approval (409).
  const frozen = !locked && Boolean(initial.pendingApproval);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const customerOptions = useMemo(() => options.customers.map((c) => ({
    value: c.id, label: c.name, sub: [c.code, c.city].filter(Boolean).join(" · "), keywords: c.code,
  })), [options.customers]);
  // One order carries one project; while project approval is required only confirmed / processing /
  // dispatched orders qualify. The order already on the project always stays pickable.
  const orderOptions = useMemo(() => options.salesOrders
    .filter((so) => String(so.id) === salesOrderId || String(so.id) === String(initial.salesOrderId ?? "") || (
      (!so.projectIds || so.projectIds.every((pid) => pid === initial.id)) && (!options.soStatuses || options.soStatuses.includes(so.status))))
    .filter((so) => !partyId || String(so.partyId) === partyId || String(so.id) === salesOrderId)
    .map((so) => ({
      value: so.id, label: `${so.number} · ${so.partyName}`,
      sub: `${fmtMoney(so.subtotal)}${so.projects.length ? ` · on ${so.projects.join(", ")}` : ""}`,
      keywords: so.status,
    })), [options.salesOrders, options.soStatuses, partyId, salesOrderId, initial.id, initial.salesOrderId]);
  const managerOptions = useMemo(() => options.managers.map((m) => ({ value: m.id, label: m.name, sub: ROLE_LABEL[m.role] ?? m.role })), [options.managers]);

  const nums = {
    contractValue: parseNumber(contractValue), budgetMaterial: parseNumber(budgetMaterial),
    budgetLabour: parseNumber(budgetLabour), budgetOther: parseNumber(budgetOther),
    budgetMachine: parseNumber(budgetMachine), budgetOverhead: parseNumber(budgetOverhead),
  };
  // Fields changed on an approved (baseline-locked) project: the server wants a reason for them.
  const same = (a: number | null, b: number | null | undefined) => (a ?? 0) === (b ?? 0);
  const revised = !locked ? [] : ([
    ["partyId", (partyId || "") !== String(initial.partyId ?? "")],
    ["salesOrderId", (salesOrderId || "") !== String(initial.salesOrderId ?? "")],
    ["contractValue", !same(nums.contractValue, initial.contractValue)],
    ["budgetMaterial", !same(nums.budgetMaterial, initial.budgetMaterial)],
    ["budgetLabour", !same(nums.budgetLabour, initial.budgetLabour)],
    ["budgetOther", !same(nums.budgetOther, initial.budgetOther)],
    ["budgetMachine", !same(nums.budgetMachine, initial.budgetMachine)],
    ["budgetOverhead", !same(nums.budgetOverhead, initial.budgetOverhead)],
    ["revisedEndDate", revisedEndDate !== (initial.revisedEndDate ?? "")],
  ] as [keyof typeof REVISION_LABELS, boolean][]).filter(([, changed]) => changed).map(([k]) => REVISION_LABELS[k]);
  const needReason = revised.length > 0;
  const badNumber = (v: number | null) => v !== null && (Number.isNaN(v) || v < 0);
  const errors = {
    name: name.trim().length < 3 ? "Give the project a name (at least 3 characters)" : null,
    endDate: startDate && endDate && endDate < startDate ? "The end date can't be before the start date" : null,
    contractValue: badNumber(nums.contractValue) ? "Enter a non-negative amount" : null,
    budgetMaterial: badNumber(nums.budgetMaterial) ? "Enter a non-negative amount" : null,
    budgetLabour: badNumber(nums.budgetLabour) ? "Enter a non-negative amount" : null,
    budgetOther: badNumber(nums.budgetOther) ? "Enter a non-negative amount" : null,
    budgetMachine: badNumber(nums.budgetMachine) ? "Enter a non-negative amount" : null,
    budgetOverhead: badNumber(nums.budgetOverhead) ? "Enter a non-negative amount" : null,
    revisedEndDate: locked && revisedEndDate && startDate && revisedEndDate < startDate ? "The revised end date can't be before the start date" : null,
    reason: needReason && reason.trim().length < PROJECT_REASON_MIN.revision
      ? `Give a reason (at least ${PROJECT_REASON_MIN.revision} characters) for changing the ${revised.join(", ")}` : null,
  };
  const invalid = Object.values(errors).some(Boolean);
  const budgetTotal = [nums.budgetMaterial, nums.budgetLabour, nums.budgetOther, nums.budgetMachine, nums.budgetOverhead]
    .reduce<number>((s, v) => s + (v && !Number.isNaN(v) ? v : 0), 0);
  const selectedOrder = options.salesOrders.find((so) => String(so.id) === salesOrderId) ?? null;

  function pickOrder(value: string) {
    setSalesOrderId(value);
    const so = options.salesOrders.find((o) => String(o.id) === value);
    if (!so) return;
    setPartyId(String(so.partyId));
    const prev = options.salesOrders.find((o) => String(o.id) === salesOrderId);
    const cv = parseNumber(contractValue);
    if (cv === null || cv === 0 || (prev && cv === prev.subtotal)) setContractValue(String(so.subtotal));
    // The delivery date is the natural end of the project (never moves a locked baseline).
    if (!locked && so.deliveryDate && (!endDate || (prev?.deliveryDate && endDate === prev.deliveryDate))) setEndDate(so.deliveryDate);
  }
  function pickCustomer(value: string) {
    setPartyId(value);
    const so = options.salesOrders.find((o) => String(o.id) === salesOrderId);
    if (so && value && String(so.partyId) !== value) setSalesOrderId("");
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (invalid) return;
    setBusy(true);
    setError(null);
    const body = {
      name: name.trim(), partyId: partyId || null, salesOrderId: salesOrderId || null, managerId: managerId || null,
      location: location.trim(), startDate: startDate || null, endDate: endDate || null, priority,
      contractValue: contractValue.trim() === "" ? null : nums.contractValue,
      budgetMaterial: nums.budgetMaterial ?? 0, budgetLabour: nums.budgetLabour ?? 0, budgetOther: nums.budgetOther ?? 0,
      budgetMachine: nums.budgetMachine ?? 0, budgetOverhead: nums.budgetOverhead ?? 0,
      description: description.trim(),
      ...(locked ? { revisedEndDate: revisedEndDate || null } : {}),
      ...(needReason ? { reason: reason.trim() } : {}),
    };
    try {
      if (editing) {
        await sendJson(`/api/pm-projects/${initial.id}`, body, "PUT");
        router.push(`/pm/projects/${initial.id}`);
      } else {
        const res = await sendJson<{ id: number; code: string }>("/api/pm-projects", body);
        router.push(`/pm/projects/${res.id}`);
      }
      router.refresh();
    } catch (err) {
      setError(errorText(err, "Could not save the project"));
      setBusy(false);
    }
  }

  const show = (msg: string | null) => (touched && msg ? <p className="mt-1 text-xs text-rose-600">{msg}</p> : null);

  return (
    <form onSubmit={submit} noValidate className="space-y-5">
      {frozen && (
        <Note tone="warn">
          This project is waiting for approval: its customer, sales order, dates, contract value and budgets stay as submitted until it is
          approved or rejected. The name, manager, location, priority and description can still be changed.
        </Note>
      )}
      <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="mb-4 text-sm font-semibold text-slate-800">Project</h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="md:col-span-2">
            <Field label="Project name *">
              <Input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => setTouched(true)} maxLength={160}
                placeholder="e.g. Flange line retrofit — Bay 3" aria-invalid={Boolean(touched && errors.name)} autoFocus={!editing} />
            </Field>
            {show(errors.name)}
          </div>
          <Field label="Customer" hint="Leave empty for an internal project">
            <SearchSelect value={partyId} onChange={(v) => pickCustomer(v)} options={customerOptions} placeholder="Internal project" label="Customer" disabled={frozen} />
          </Field>
          <Field label="Sales order" hint="Optional — fills the customer and the contract value">
            <SearchSelect value={salesOrderId} onChange={(v) => pickOrder(v)} options={orderOptions} placeholder="No sales order" label="Sales order" disabled={frozen} />
          </Field>
          <Field label="Project manager" hint="Approves the team's hours; added to the team automatically">
            <SearchSelect value={managerId} onChange={(v) => setManagerId(v)} options={managerOptions} placeholder="Not assigned" label="Project manager" />
          </Field>
          <Field label="Site / location">
            <Input value={location} onChange={(e) => setLocation(e.target.value)} maxLength={160} placeholder="e.g. Customer plant, Chakan" />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start date" hint={locked ? "Locked by the approved baseline" : undefined}>
              <Input type="date" value={startDate} disabled={locked || frozen} onChange={(e) => setStartDate(e.target.value)} />
            </Field>
            <div>
              <Field label="End date" hint={locked ? "Locked — set a revised end date" : undefined}>
                <Input type="date" value={endDate} disabled={locked || frozen} min={startDate || undefined} onChange={(e) => setEndDate(e.target.value)} aria-invalid={Boolean(errors.endDate)} />
              </Field>
              {errors.endDate && <p className="mt-1 text-xs text-rose-600">{errors.endDate}</p>}
            </div>
            {locked && (
              <div className="col-span-2">
                <Field label="Revised end date" hint="The new planned end; the baseline end stays for comparison">
                  <Input type="date" value={revisedEndDate} min={startDate || undefined} onChange={(e) => setRevisedEndDate(e.target.value)}
                    aria-invalid={Boolean(errors.revisedEndDate)} />
                </Field>
                {errors.revisedEndDate && <p className="mt-1 text-xs text-rose-600">{errors.revisedEndDate}</p>}
              </div>
            )}
          </div>
          <Field label="Priority">
            <Select value={priority} onChange={(e) => setPriority(e.target.value)}>
              {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
            </Select>
          </Field>
          <div className="md:col-span-2">
            <Field label="Description / scope">
              <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000}
                placeholder="Scope of work, deliverables, acceptance criteria" />
            </Field>
          </div>
        </div>
      </section>

      <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="text-sm font-semibold text-slate-800">Contract value and budget</h2>
        <p className="mb-4 mt-0.5 text-xs text-slate-500">
          Actual cost is collected automatically: material issued to the project&apos;s jobcards, approved hours × team cost rates, and expenses booked to the project. Amounts are before GST.
        </p>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <Field label="Contract value (₹)" hint={selectedOrder ? `Order value ${fmtMoney(selectedOrder.subtotal)}` : "Revenue expected from the customer"}>
              <Input inputMode="decimal" value={contractValue} disabled={frozen} onChange={(e) => setContractValue(e.target.value)} placeholder="0" />
            </Field>
            {show(errors.contractValue)}
          </div>
          <div>
            <Field label="Material budget (₹)">
              <Input inputMode="decimal" value={budgetMaterial} disabled={frozen} onChange={(e) => setBudgetMaterial(e.target.value)} placeholder="0" />
            </Field>
            {show(errors.budgetMaterial)}
          </div>
          <div>
            <Field label="Labour budget (₹)">
              <Input inputMode="decimal" value={budgetLabour} disabled={frozen} onChange={(e) => setBudgetLabour(e.target.value)} placeholder="0" />
            </Field>
            {show(errors.budgetLabour)}
          </div>
          <div>
            <Field label="Other budget (₹)" hint="Outside services, travel, testing">
              <Input inputMode="decimal" value={budgetOther} disabled={frozen} onChange={(e) => setBudgetOther(e.target.value)} placeholder="0" />
            </Field>
            {show(errors.budgetOther)}
          </div>
          <div>
            <Field label="Machine budget (₹)" hint="Machine hours at the machine-hour rates">
              <Input inputMode="decimal" value={budgetMachine} disabled={frozen} onChange={(e) => setBudgetMachine(e.target.value)} placeholder="0" />
            </Field>
            {show(errors.budgetMachine)}
          </div>
          <div>
            <Field label="Overhead budget (₹)" hint="Factory overheads absorbed by the project">
              <Input inputMode="decimal" value={budgetOverhead} disabled={frozen} onChange={(e) => setBudgetOverhead(e.target.value)} placeholder="0" />
            </Field>
            {show(errors.budgetOverhead)}
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-4 py-3 text-sm">
          <span className="text-slate-600">Total budget</span>
          <span className="font-semibold tabular-nums text-slate-900">{fmtMoney(budgetTotal)}</span>
          {nums.contractValue !== null && !Number.isNaN(nums.contractValue) && nums.contractValue > 0 && (
            <span className={`w-full text-xs ${nums.contractValue - budgetTotal < 0 ? "text-rose-600" : "text-slate-500"}`}>
              Planned margin {fmtMoney(nums.contractValue - budgetTotal)}
              {budgetTotal > 0 && ` (${Math.round(((nums.contractValue - budgetTotal) / nums.contractValue) * 100)}%)`}
            </span>
          )}
        </div>
      </section>

      {locked && (
        <section className="rounded-xl bg-amber-50/60 p-5 ring-1 ring-amber-200">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-amber-900">
            <Lock className="h-4 w-4" aria-hidden="true" /> Approved baseline
          </h2>
          <p className="mb-3 mt-0.5 text-xs text-amber-800">
            This project is approved: its planned dates and budgets are the baseline. Changing the customer, sales order, contract value,
            a budget or the revised end date needs a reason, and every change is kept in the project history.
          </p>
          <Field label={needReason ? "Reason for the change *" : "Reason for the change"} hint={needReason ? `Changing: ${revised.join(", ")}` : "Needed once you change a budget, the contract value or the revised end date"}>
            <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500}
              placeholder="e.g. Customer added two extra sets — order amended" aria-invalid={Boolean(touched && errors.reason)} />
          </Field>
          {show(errors.reason)}
        </section>
      )}

      {error && <Note tone="error">{error}</Note>}
      {touched && invalid && <Note tone="warn">Fix the highlighted fields to save.</Note>}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link href={editing ? `/pm/projects/${initial.id}` : "/pm/projects"}
          className="rounded-md px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">Cancel</Link>
        <Button type="submit" disabled={busy}>
          <Save className="h-4 w-4" aria-hidden="true" />
          {busy ? "Saving…" : editing ? "Save changes" : "Create project"}
        </Button>
      </div>
    </form>
  );
}
