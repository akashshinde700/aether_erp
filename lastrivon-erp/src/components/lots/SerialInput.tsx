"use client";

import { useId } from "react";
import { Input, Textarea, cn } from "@/components/ui";
import { SERIAL_NO_RE, findDuplicates, listPreview, parseSerialList, serialRange } from "@/lib/lots";

export type SerialMode = "auto" | "list" | "range";
export type SerialSpec = { mode: SerialMode; list: string; prefix: string; start: string };

export const EMPTY_SERIALS: SerialSpec = { mode: "auto", list: "", prefix: "", start: "0001" };

/** What a serial spec sends to the API for `needed` units, and what is wrong with it (if anything). */
export function resolveSerials(spec: SerialSpec, needed: number): { serialNos: string[]; autoSerials: boolean; problem: string | null } {
  const units = Number.isFinite(needed) ? needed : 0;
  if (units <= 0) return { serialNos: [], autoSerials: false, problem: null };
  if (!Number.isInteger(units)) return { serialNos: [], autoSerials: false, problem: "Serial-tracked items need a whole-number quantity" };
  if (spec.mode === "auto") return { serialNos: [], autoSerials: true, problem: null };
  const serialNos = spec.mode === "list" ? parseSerialList(spec.list) : serialRange(spec.prefix, spec.start, units);
  if (spec.mode === "range" && !serialNos.length) return { serialNos, autoSerials: false, problem: "Enter a numeric start such as 0001" };
  const dups = findDuplicates(serialNos);
  if (dups.length) return { serialNos, autoSerials: false, problem: `Duplicate serial numbers: ${listPreview(dups)}` };
  const bad = serialNos.filter((s) => !SERIAL_NO_RE.test(s));
  if (bad.length) return { serialNos, autoSerials: false, problem: `Not valid serial numbers (letters, digits . _ / # - only): ${listPreview(bad)}` };
  if (serialNos.length !== units) {
    return { serialNos, autoSerials: false, problem: `Enter ${units} serial number${units === 1 ? "" : "s"} (${serialNos.length} entered)` };
  }
  return { serialNos, autoSerials: false, problem: null };
}

const MODES: { value: SerialMode; label: string }[] = [
  { value: "auto", label: "Auto-number" },
  { value: "list", label: "Paste / scan" },
  { value: "range", label: "Prefix + range" },
];

/** Serial numbers for `needed` units: auto (SN-YY-NNNNN), a pasted / scanned list, or prefix + start + count. */
export function SerialInput({ value, onChange, needed, label = "Serial numbers" }: {
  value: SerialSpec; onChange: (next: SerialSpec) => void; needed: number; label?: string;
}) {
  const id = useId();
  const res = resolveSerials(value, needed);
  const count = value.mode === "list" ? parseSerialList(value.list).length : value.mode === "range" ? res.serialNos.length : needed;
  return (
    <fieldset className="relative rounded-lg bg-slate-50 p-3 ring-1 ring-inset ring-slate-200">
      <legend className="sr-only">{label}</legend>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-600">{label}</span>
        <div role="radiogroup" aria-label={`${label} entry mode`} className="inline-flex rounded-md bg-white p-0.5 ring-1 ring-slate-200">
          {MODES.map((m) => (
            <label key={m.value} className={cn(
              "relative cursor-pointer rounded px-2 py-1 text-[11px] font-medium focus-within:ring-2 focus-within:ring-indigo-300",
              value.mode === m.value ? "bg-indigo-600 text-white" : "text-slate-600 hover:bg-slate-100",
            )}>
              <input type="radio" className="sr-only" name={`${id}-mode`} value={m.value} checked={value.mode === m.value}
                onChange={() => onChange({ ...value, mode: m.value })} />
              {m.label}
            </label>
          ))}
        </div>
      </div>
      {value.mode === "auto" && (
        <p className="mt-2 text-[11px] text-slate-500">
          {needed > 0 ? `${needed} serial number${needed === 1 ? "" : "s"} will be generated (SN-YY-00001 …) when you save.` : "Enter the quantity first."}
        </p>
      )}
      {value.mode === "list" && (
        <div className="mt-2">
          <Textarea aria-label={`${label}: one per line`} rows={4} value={value.list} placeholder={"One per line, or separated by commas.\nA barcode scanner that ends with Enter works too."}
            onChange={(e) => onChange({ ...value, list: e.target.value })} className="font-mono text-xs" />
        </div>
      )}
      {value.mode === "range" && (
        <div className="mt-2 grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-1 block text-[11px] text-slate-500">Prefix</span>
            <Input value={value.prefix} placeholder="FLG-" onChange={(e) => onChange({ ...value, prefix: e.target.value })} />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-slate-500">Start number</span>
            <Input value={value.start} inputMode="numeric" placeholder="0001" onChange={(e) => onChange({ ...value, start: e.target.value })} />
          </label>
        </div>
      )}
      {value.mode !== "auto" && needed > 0 && (
        <p className={cn("mt-2 text-[11px]", res.problem ? "text-rose-700" : "text-emerald-700")} aria-live="polite">
          {res.problem ?? `${count} serial number${count === 1 ? "" : "s"}: ${listPreview(res.serialNos, 4)}`}
        </p>
      )}
    </fieldset>
  );
}
