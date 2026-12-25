"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Plus, Trash2, Layers, FileStack, CheckCircle2, ShieldCheck, X, ClipboardCheck, TriangleAlert } from "lucide-react";
import { Button, Field, Input, PageHeader, Select, Textarea } from "../ui";
import { SearchSelect, type SearchSelectOption } from "../SearchSelect";
import { todayISO } from "@/lib/format";
import { PROCESS_STAGES, stageLabel } from "@/lib/processStages";
import type { ProcessRow } from "@/server/api/processes";
import { DrawingDropZones, useDrawingQueue } from "./DrawingUploader";

type Option = { value: string | number; label: string; sub?: string };

export type JobcardFormInitial = {
  itemId?: number | null;
  qtyOrdered?: number | null;
  itemDescription?: string | null;
  bom?: { id: number; code: string; name: string; revision: number } | null;
  /** Round 3 · B6 prefill (?projectId= / ?salesOrderLineId=). */
  projectId?: number | null;
  salesOrderLineId?: number | null;
  partyId?: number | null;
};

/** BOM picker row (status-aware: built with bomSelectOptions on the server). */
export type JobcardBomOption = {
  value: number;
  label: string;
  code: string;
  name: string;
  revision: number;
  itemId: number;
  projectId: number | null;
  isActive: boolean;
};
/** Open line of a confirmed / in-process sales order a work order can be raised for. */
export type JobcardSoLineOption = {
  value: number;
  label: string;
  itemId: number;
  itemName: string;
  partyId: number;
  openQty: number;
  /** Project raised for the sales order (the work order joins it). */
  projectId: number | null;
};
export type JobcardProjectOption = { value: number; label: string; code: string };

type OperationLine = {
  key: number;
  processName: string;
  machineName: string;
  assignedTo: string;
  estimatedHours: string;
  stage: string;
  requiresApproval: boolean | null;
  inspectionRequired: boolean;
};

let lineSeq = 1;
const blankLine = (): OperationLine => ({ key: lineSeq++, processName: "", machineName: "", assignedTo: "", estimatedHours: "", stage: "", requiresApproval: null, inspectionRequired: false });

const PRIORITIES = [
  { value: "LOW", label: "Low" },
  { value: "MEDIUM", label: "Medium" },
  { value: "HIGH", label: "High" },
  { value: "URGENT", label: "Urgent" },
];

/**
 * Jobcard create form: header, operations routed through the Process master
 * (stage / department / approval come from the master when the name matches),
 * and a "Drawing documents" section whose PDFs upload right after the jobcard
 * is created, with per-file progress and retry.
 */
export function JobcardForm({
  parties, items, operators, engineers, isEngineer, selfId, transactions, inwardRows, processes, machines, initial, maxUploadMb,
  boms = [], projects = [], soLines = [], isManager = false,
}: {
  parties: Option[];
  items: Option[];
  operators: Option[];
  engineers: Option[];
  isEngineer: boolean;
  selfId: number;
  transactions: Option[];
  inwardRows: Option[];
  processes: ProcessRow[];
  machines: string[];
  initial?: JobcardFormInitial;
  maxUploadMb?: number;
  /** Round 3 · B6 work-order links (all optional). */
  boms?: JobcardBomOption[];
  projects?: JobcardProjectOption[];
  soLines?: JobcardSoLineOption[];
  /** Admin / Manager: may use an inactive alternate BOM without a reason and split a lot. */
  isManager?: boolean;
}) {
  const router = useRouter();
  const queue = useDrawingQueue(maxUploadMb);
  const [hv, setHv] = useState<Record<string, string>>(() => ({
    date: todayISO(),
    transactionId: "",
    inwardMovementId: "",
    partyId: initial?.partyId ? String(initial.partyId) : "",
    itemId: initial?.itemId ? String(initial.itemId) : "",
    lotBatchNo: "",
    itemDescription: initial?.itemDescription ?? "",
    qtyOrdered: initial?.qtyOrdered ? String(initial.qtyOrdered) : "",
    priority: "MEDIUM",
    projectNumber: "",
    drawingNumber: "",
    assemblyNumber: "",
    startDate: todayISO(),
    endDate: "",
    assignedOperatorId: "",
    projectEngineerId: isEngineer ? String(selfId) : "",
    remarks: "",
    projectId: initial?.projectId ? String(initial.projectId) : "",
    salesOrderLineId: initial?.salesOrderLineId ? String(initial.salesOrderLineId) : "",
    alternateBomReason: "",
  }));
  const [bom, setBom] = useState(initial?.bom ?? null);
  const [lines, setLines] = useState<OperationLine[]>(() => [blankLine()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{ id: number } | null>(null);
  const [uploadState, setUploadState] = useState<"idle" | "uploading" | "failed">("idle");
  const [duplicate, setDuplicate] = useState(false);

  // Round 3 · B6: BOMs for the chosen item, standard ones plus the chosen project's (the picked one always stays).
  const projectScope = hv.projectId ? Number(hv.projectId) : null;
  const bomChoices = useMemo(() => boms.filter((b) => b.value === bom?.id
    || ((!hv.itemId || b.itemId === Number(hv.itemId)) && (b.projectId === null || b.projectId === projectScope))), [boms, bom?.id, hv.itemId, projectScope]);
  const pickedBom = bom ? boms.find((b) => b.value === bom.id) ?? null : null;
  const needsAlternateReason = Boolean(pickedBom && !pickedBom.isActive && !isManager);
  const pickBom = (value: string) => {
    const row = boms.find((b) => String(b.value) === value);
    setBom(row ? { id: row.value, code: row.code, name: row.name, revision: row.revision } : null);
  };
  const pickSoLine = (value: string) => {
    const line = soLines.find((l) => String(l.value) === value);
    setHv((current) => ({
      ...current,
      salesOrderLineId: value,
      ...(line ? {
        itemId: String(line.itemId),
        // The order's customer (the server refuses a jobcard for another customer than its order).
        partyId: String(line.partyId),
        qtyOrdered: current.qtyOrdered || (line.openQty > 0 ? String(line.openQty) : ""),
        itemDescription: current.itemDescription || line.itemName,
        projectId: line.projectId ? String(line.projectId) : current.projectId,
      } : {}),
    }));
    // The one prefill that picks a BOM: a single active BOM for the line's item.
    if (line && !bom) {
      const scope = line.projectId ?? projectScope;
      const fits = boms.filter((b) => b.itemId === line.itemId && b.isActive && (b.projectId === null || b.projectId === scope));
      const own = fits.filter((b) => b.projectId !== null && b.projectId === scope);
      const only = own.length === 1 ? own[0] : fits.length === 1 ? fits[0] : null;
      if (only) setBom({ id: only.value, code: only.code, name: only.name, revision: only.revision });
    }
  };

  const masterByName = useMemo(() => {
    const map = new Map<string, ProcessRow>();
    for (const row of processes) if (row.isActive) map.set(row.name.trim().toLowerCase(), row);
    return map;
  }, [processes]);
  const processNames = useMemo(() => [...new Set(processes.filter((p) => p.isActive).map((p) => p.name))], [processes]);
  const operatorNames = useMemo(() => operators.map((o) => String(o.label).split(" · ")[0]), [operators]);

  const set = (key: string) => (value: string) => setHv((current) => ({ ...current, [key]: value }));
  const setLine = (key: number, patch: Partial<OperationLine>) => setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  const masterFor = (line: OperationLine) => masterByName.get(line.processName.trim().toLowerCase()) ?? null;
  const locked = Boolean(created);

  function payload() {
    const ops = lines
      .filter((line) => [line.processName, line.machineName, line.assignedTo, line.estimatedHours].some((v) => v.trim() !== ""))
      .map((line) => {
        const master = masterFor(line);
        return {
          processName: line.processName.trim(),
          machineName: line.machineName.trim(),
          assignedTo: line.assignedTo.trim(),
          estimatedHours: line.estimatedHours,
          processId: master?.id ?? null,
          stage: line.stage || master?.stage || null,
          departmentId: master?.departmentId ?? null,
          requiresApproval: line.requiresApproval ?? master?.requiresApproval ?? null,
          inspectionRequired: line.inspectionRequired,
        };
      });
    const { projectId, salesOrderLineId, alternateBomReason, ...header } = hv;
    return {
      ...header,
      bomId: bom?.id ?? null,
      lines: ops,
      ...(projectId ? { projectId } : {}),
      ...(salesOrderLineId ? { salesOrderLineId } : {}),
      ...(bom && alternateBomReason.trim() ? { alternateBomReason: alternateBomReason.trim() } : {}),
    };
  }

  async function uploadDrawings(id: number): Promise<boolean> {
    const pending = queue.items.filter((item) => item.state === "queued" || (item.state === "error" && !item.fatal));
    if (!pending.length) return true;
    setUploadState("uploading");
    const { failed } = await queue.uploadAll("JOBCARD", id);
    setUploadState(failed ? "failed" : "idle");
    return failed === 0;
  }

  async function submit(event: React.FormEvent | null, allowDuplicate = false) {
    event?.preventDefault();
    if (created) {
      // Jobcard exists already: only retry the drawings.
      if (await uploadDrawings(created.id)) router.push(`/jobcards/${created.id}`);
      return;
    }
    setBusy(true);
    setError("");
    setDuplicate(false);
    try {
      const res = await fetch("/api/jobcards", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...payload(), ...(allowDuplicate ? { allowDuplicate: true } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const message = (data as { error?: string }).error || "Save failed";
        // Duplicate work order for the same BOM and sales-order line / project: a manager may split the lot.
        if (res.status === 409 && isManager && /is already open for BOM/.test(message)) setDuplicate(true);
        throw new Error(message);
      }
      const id = Number((data as { id?: number }).id);
      setCreated({ id });
      const uploaded = await uploadDrawings(id);
      if (uploaded) {
        router.push(`/jobcards/${id}`);
        router.refresh();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  const queued = queue.items.filter((item) => item.state !== "error" || !item.fatal).length;
  const submitLabel = created
    ? uploadState === "uploading" ? "Uploading drawings…" : "Retry failed uploads"
    : busy ? "Saving…" : queued ? `Create jobcard & upload ${queued} file${queued === 1 ? "" : "s"}` : "Create jobcard";

  return (
    <form onSubmit={submit}>
      <PageHeader title="New Jobcard" subtitle="Project details, operations and drawing PDFs — assign pages to departments after it is created"
        actions={<Button variant="secondary" onClick={() => router.push("/jobcards")}>Cancel</Button>} />
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {duplicate && !created && (
        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200">
          <span>Need a second work order for the same line (a split lot)?</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void submit(null, true)}>Create anyway (split lot)</Button>
        </div>
      )}
      {bom && (
        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg bg-indigo-50 px-4 py-2.5 text-sm text-indigo-900 ring-1 ring-indigo-100">
          <Layers className="h-4 w-4 text-indigo-600" />
          <span>Planned from BOM <Link href={`/boms/${bom.id}`} className="font-semibold underline">{bom.code}</Link> — {bom.name} (rev {bom.revision}). The BOM is linked to the work order; its material is planned and reserved on release and issued against it in production.</span>
          {pickedBom && !pickedBom.isActive && (
            <span className="flex items-center gap-1 text-xs text-amber-800"><TriangleAlert className="h-3.5 w-3.5" />Inactive alternate{isManager ? "" : " — give a reason below"}</span>
          )}
          {!locked && (
            <button type="button" aria-label="Do not link the BOM" onClick={() => setBom(null)} className="ml-auto rounded p-1 text-indigo-500 hover:bg-indigo-100"><X className="h-4 w-4" /></button>
          )}
        </div>
      )}

      <fieldset disabled={locked} className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Date"><Input type="date" required value={hv.date} onChange={(e) => set("date")(e.target.value)} /></Field>
          <Field label="Jobwork transaction" hint="Optional — pick when this job works on customer-supplied material; it links inward, outward and billing together.">
            <SearchSelect value={hv.transactionId} label="Jobwork transaction" placeholder="— Not linked (internal job) —" options={transactions as SearchSelectOption[]} onChange={set("transactionId")} />
          </Field>
          <Field label="Material inward row" hint="Which received-material row this jobcard consumes. Required when a jobwork transaction is selected.">
            <SearchSelect value={hv.inwardMovementId} label="Material inward row" placeholder="— Select exact IN row —" options={inwardRows as SearchSelectOption[]} onChange={set("inwardMovementId")} />
          </Field>
          {soLines.length > 0 && (
            <Field label="Sales order line" hint="Optional — a work order for a confirmed or in-process sales order line; fills the item, customer, quantity and project.">
              <SearchSelect value={hv.salesOrderLineId} label="Sales order line" placeholder="— Not for a sales order —" options={soLines as SearchSelectOption[]} onChange={pickSoLine} />
            </Field>
          )}
          <Field label="Customer" hint="Party whose job/material we are working on.">
            <SearchSelect value={hv.partyId} label="Customer" options={parties as SearchSelectOption[]} onChange={set("partyId")} />
          </Field>
          <Field label="Item">
            <SearchSelect value={hv.itemId} label="Item" options={items as SearchSelectOption[]}
              onChange={(value, option) => setHv((current) => ({
                ...current,
                itemId: value,
                itemDescription: current.itemDescription || (option ? String(option.label).split(" · ").slice(1).join(" · ") || String(option.label) : ""),
              }))} />
          </Field>
          {(boms.length > 0 || bom) && (
            <Field label="BOM" hint={hv.itemId ? "Approved BOMs of this item: standard ones and the chosen project's. Material is planned and reserved from it when the work order is released." : "Pick the item first to see its BOMs."}>
              <Select value={bom ? String(bom.id) : ""} onChange={(e) => pickBom(e.target.value)}>
                <option value="">— No BOM —</option>
                {bom && !bomChoices.some((b) => b.value === bom.id) && <option value={bom.id}>{bom.code} (rev {bom.revision})</option>}
                {bomChoices.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}
              </Select>
            </Field>
          )}
          {needsAlternateReason && (
            <Field label="Alternate BOM reason" hint="This BOM is an inactive alternate — say why it is used (recorded on the jobcard).">
              <Input required minLength={3} maxLength={500} value={hv.alternateBomReason} placeholder="e.g. Standard bar size out of stock — use the 45 mm route"
                onChange={(e) => set("alternateBomReason")(e.target.value)} />
            </Field>
          )}
          <Field label="Lot / Batch ID"><Input value={hv.lotBatchNo} placeholder="Must match linked Inward lot when present" onChange={(e) => set("lotBatchNo")(e.target.value)} /></Field>
          <Field label="Job description"><Input required value={hv.itemDescription} placeholder="Flange DN50 machining lot" onChange={(e) => set("itemDescription")(e.target.value)} /></Field>
          <Field label="Qty ordered"><Input type="number" step="any" min="0" required value={hv.qtyOrdered} onChange={(e) => set("qtyOrdered")(e.target.value)} /></Field>
          <Field label="Priority">
            <Select value={hv.priority} onChange={(e) => set("priority")(e.target.value)}>
              {PRIORITIES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </Select>
          </Field>
          <Field label="Project number"><Input value={hv.projectNumber} placeholder="PRJ-2026-014" onChange={(e) => set("projectNumber")(e.target.value)} /></Field>
          {projects.length > 0 && (
            <Field label="Project" hint="Optional — links the work order to a PM project (a sales order's project is used automatically).">
              <SearchSelect value={hv.projectId} label="Project" placeholder="— No project —" options={projects as SearchSelectOption[]} onChange={set("projectId")} />
            </Field>
          )}
          <Field label="Drawing number"><Input value={hv.drawingNumber} placeholder="DRG-A-4582" onChange={(e) => set("drawingNumber")(e.target.value)} /></Field>
          <Field label="Assembly number"><Input value={hv.assemblyNumber} placeholder="ASM-07" onChange={(e) => set("assemblyNumber")(e.target.value)} /></Field>
          <Field label="Start date"><Input type="date" value={hv.startDate} onChange={(e) => set("startDate")(e.target.value)} /></Field>
          <Field label="Target end date"><Input type="date" value={hv.endDate} min={hv.startDate || undefined} onChange={(e) => set("endDate")(e.target.value)} /></Field>
          <Field label="Assigned operator">
            <SearchSelect value={hv.assignedOperatorId} label="Assigned operator" placeholder="— unassigned —" options={operators as SearchSelectOption[]} onChange={set("assignedOperatorId")} />
          </Field>
          <Field label="Project engineer" hint={isEngineer ? "Jobcards you create are assigned to you" : undefined}>
            {isEngineer ? (
              <Select value={hv.projectEngineerId} required onChange={(e) => set("projectEngineerId")(e.target.value)}>
                {engineers.map((e) => <option key={e.value} value={e.value}>{e.label}</option>)}
              </Select>
            ) : (
              <SearchSelect value={hv.projectEngineerId} label="Project engineer" placeholder="— unassigned —" options={engineers as SearchSelectOption[]} onChange={set("projectEngineerId")} />
            )}
          </Field>
          <Field label="Remarks" className="sm:col-span-2"><Textarea value={hv.remarks} onChange={(e) => set("remarks")(e.target.value)} /></Field>
        </div>

        <div className="mt-6">
          <div className="mb-2 flex items-center gap-2">
            <span className="text-sm font-semibold text-slate-800">Operations</span>
            <span className="text-[11px] text-slate-500">Type or pick a process from the master — its stage, department and approval rule are filled in automatically.</span>
          </div>
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="w-8 px-2 py-2 text-left font-semibold">#</th>
                  <th className="px-2 py-2 text-left font-semibold">Operation (process)</th>
                  <th className="px-2 py-2 text-left font-semibold">Machine</th>
                  <th className="px-2 py-2 text-left font-semibold">Operator</th>
                  <th className="w-24 px-2 py-2 text-left font-semibold">Est. hours</th>
                  <th className="px-2 py-2 text-left font-semibold">Stage</th>
                  <th className="px-2 py-2 text-left font-semibold">Approval</th>
                  <th className="px-2 py-2 text-left font-semibold">Inspection</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {lines.map((line, index) => {
                  const master = masterFor(line);
                  const approval = line.requiresApproval ?? master?.requiresApproval ?? false;
                  return (
                    <tr key={line.key} className="align-top">
                      <td className="px-2 py-2 text-xs text-slate-400">{index + 1}</td>
                      <td className="px-2 py-1.5">
                        <input list="jobcard-process-names" value={line.processName} placeholder="OD Turning" aria-label={`Operation, line ${index + 1}`}
                          className="w-full min-w-40 rounded-md border-0 px-2 py-1 text-sm ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500"
                          onChange={(e) => {
                            const next = masterByName.get(e.target.value.trim().toLowerCase());
                            setLine(line.key, {
                              processName: e.target.value,
                              ...(next && !line.estimatedHours && next.standardHours !== null ? { estimatedHours: String(next.standardHours) } : {}),
                            });
                          }} />
                        {master && (
                          <div className="mt-0.5 text-[10px] text-indigo-700">{master.code}{master.department ? ` · ${master.department.name}` : ""}</div>
                        )}
                      </td>
                      <td className="px-2 py-1.5">
                        <input list="jobcard-machine-names" value={line.machineName} placeholder="CNC Vertical Mill VMC-850" aria-label={`Machine, line ${index + 1}`}
                          className="w-full min-w-36 rounded-md border-0 px-2 py-1 text-sm ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500"
                          onChange={(e) => setLine(line.key, { machineName: e.target.value })} />
                      </td>
                      <td className="px-2 py-1.5">
                        <input list="jobcard-operator-names" value={line.assignedTo} aria-label={`Operator, line ${index + 1}`}
                          className="w-full min-w-32 rounded-md border-0 px-2 py-1 text-sm ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500"
                          onChange={(e) => setLine(line.key, { assignedTo: e.target.value })} />
                      </td>
                      <td className="px-2 py-1.5">
                        <input type="number" step="any" min="0" value={line.estimatedHours} aria-label={`Estimated hours, line ${index + 1}`}
                          className="w-full rounded-md border-0 px-2 py-1 text-sm ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500"
                          onChange={(e) => setLine(line.key, { estimatedHours: e.target.value })} />
                      </td>
                      <td className="px-2 py-1.5">
                        <select value={line.stage || master?.stage || ""} aria-label={`Stage, line ${index + 1}`}
                          className="w-full min-w-36 rounded-md border-0 px-2 py-1 text-xs ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500"
                          onChange={(e) => setLine(line.key, { stage: e.target.value })}>
                          <option value="">—</option>
                          {PROCESS_STAGES.map((stage) => <option key={stage.key} value={stage.key}>{stageLabel(stage.key)}</option>)}
                        </select>
                      </td>
                      <td className="px-2 py-2">
                        <label className="flex items-center gap-1 whitespace-nowrap text-[11px] text-slate-600" title="Department head must approve each operator submission">
                          <input type="checkbox" checked={approval} onChange={(e) => setLine(line.key, { requiresApproval: e.target.checked })} />
                          <ShieldCheck className="h-3 w-3" /> DH approves
                        </label>
                      </td>
                      <td className="px-2 py-2">
                        <label className="flex items-center gap-1 whitespace-nowrap text-[11px] text-slate-600" title="Quality inspection is required before this operation is signed off">
                          <input type="checkbox" checked={line.inspectionRequired} aria-label={`Inspection required, line ${index + 1}`}
                            onChange={(e) => setLine(line.key, { inspectionRequired: e.target.checked })} />
                          <ClipboardCheck className="h-3 w-3" /> Inspect
                        </label>
                      </td>
                      <td className="px-2 py-1.5">
                        {lines.length > 1 && (
                          <button type="button" aria-label={`Remove line ${index + 1}`} onClick={() => setLines((current) => current.filter((l) => l.key !== line.key))}
                            className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"><Trash2 className="h-4 w-4" /></button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <datalist id="jobcard-process-names">{processNames.map((name) => <option key={name} value={name} />)}</datalist>
          <datalist id="jobcard-machine-names">{machines.map((name) => <option key={name} value={name} />)}</datalist>
          <datalist id="jobcard-operator-names">{operatorNames.map((name) => <option key={name} value={name} />)}</datalist>
          <Button variant="ghost" size="sm" className="mt-2" onClick={() => setLines((current) => [...current, blankLine()])}>
            <Plus className="h-3.5 w-3.5" /> Add line
          </Button>
        </div>
      </fieldset>

      <div className="mt-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <FileStack className="h-4 w-4 text-indigo-500" />
          <span className="text-sm font-semibold text-slate-800">Drawing documents</span>
          <span className="text-[11px] text-slate-500">Optional — PDFs are uploaded right after the jobcard is created. You can add more later on the jobcard page.</span>
        </div>
        <DrawingDropZones queue={queue} disabled={uploadState === "uploading"}
          onRetry={created ? (key) => void queue.uploadAll("JOBCARD", created.id, [key]).then(({ failed }) => { if (!failed && !queue.items.some((i) => i.key !== key && i.state === "error" && !i.fatal)) router.push(`/jobcards/${created.id}`); }) : undefined} />
      </div>

      {created && (
        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-900 ring-1 ring-emerald-200">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          <span>Jobcard created.{uploadState === "failed" ? " Some drawings did not upload — retry them here or upload them later on the jobcard page." : uploadState === "uploading" ? " Uploading drawings…" : ""}</span>
          <Link href={`/jobcards/${created.id}`} className="ml-auto font-semibold text-emerald-800 underline">Open jobcard</Link>
        </div>
      )}

      <div className="mt-4 flex justify-end gap-2">
        <Button variant="secondary" onClick={() => router.push(created ? `/jobcards/${created.id}` : "/jobcards")}>{created ? "Skip uploads" : "Cancel"}</Button>
        <Button type="submit" disabled={busy || uploadState === "uploading" || (Boolean(created) && uploadState !== "failed")}>{submitLabel}</Button>
      </div>
    </form>
  );
}
