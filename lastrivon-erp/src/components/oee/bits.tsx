import Link from "next/link";
import type { ReactNode } from "react";
import { can, type RoleName } from "@/lib/permissions";
import { fmtPct, oeeBand } from "@/lib/oee";

/* Small server-safe pieces shared by the shifts, downtime, production-log and OEE pages. */

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export type MachineStateKey = "RUNNING" | "DOWN" | "PLANNED_STOP" | "RETIRED";

const STATE: Record<MachineStateKey, { label: string; cls: string; dot: string }> = {
  RUNNING: { label: "Running", cls: "bg-emerald-50 text-emerald-700 ring-emerald-200", dot: "bg-emerald-500" },
  DOWN: { label: "Down", cls: "bg-rose-50 text-rose-700 ring-rose-200", dot: "bg-rose-500" },
  PLANNED_STOP: { label: "Planned stop", cls: "bg-sky-50 text-sky-700 ring-sky-200", dot: "bg-sky-500" },
  RETIRED: { label: "Retired", cls: "bg-slate-100 text-slate-600 ring-slate-200", dot: "bg-slate-400" },
};

/** Running / down chip: a coloured dot plus the word, never colour alone. */
export function MachineStateBadge({ state, label }: { state: MachineStateKey; label?: string }) {
  const s = STATE[state];
  return (
    <span className={cx("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset", s.cls)}>
      <span aria-hidden className={cx("h-1.5 w-1.5 rounded-full", s.dot, state === "DOWN" && "animate-pulse")} />
      {label ?? s.label}
    </span>
  );
}

const BAND_CLS: Record<string, string> = {
  green: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  blue: "bg-sky-50 text-sky-700 ring-sky-200",
  amber: "bg-amber-50 text-amber-700 ring-amber-200",
  red: "bg-rose-50 text-rose-700 ring-rose-200",
  slate: "bg-slate-100 text-slate-600 ring-slate-200",
};

/** OEE value with its band ("World class", "Typical", …) as text beside it. */
export function OeeChip({ value, showBand = true }: { value: number | null | undefined; showBand?: boolean }) {
  const band = oeeBand(value);
  return (
    <span className={cx("inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ring-1 ring-inset", BAND_CLS[band.tone])}
      title={`OEE ${fmtPct(value)} — ${band.label}`}>
      {fmtPct(value)}
      {showBand && <span className="font-normal opacity-80">· {band.label}</span>}
    </span>
  );
}

/** Right-aligned number for a DataTable cell (keeps "—" for unmeasured values). */
export function NumCell({ children, muted }: { children: ReactNode; muted?: boolean }) {
  return <span className={cx("block text-right tabular-nums", muted && "text-slate-400")}>{children}</span>;
}

export function PctCell({ value }: { value: number | null | undefined }) {
  return <NumCell muted={value == null}>{fmtPct(value)}</NumCell>;
}

type Tab = { key: string; href: string; label: string; module: string };
const TABS: Tab[] = [
  { key: "downtime", href: "/downtime", label: "Downtime", module: "downtime" },
  { key: "logs", href: "/downtime/logs", label: "Production logs", module: "downtime" },
  { key: "oee", href: "/oee", label: "OEE", module: "oee" },
  { key: "shifts", href: "/shifts", label: "Shifts & holidays", module: "oee" },
];

/** Tabs across the shop-floor pages, limited to what the role may open. */
export function ShopFloorTabs({ active, role }: { active: string; role: RoleName }) {
  const tabs = TABS.filter((t) => can(role, t.module, "read"));
  if (tabs.length < 2) return null;
  return (
    <nav aria-label="Shop floor" className="-mt-2 mb-5 flex gap-1 overflow-x-auto border-b border-slate-200">
      {tabs.map((t) => (
        <Link key={t.key} href={t.href} aria-current={t.key === active ? "page" : undefined}
          className={cx(
            "whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium",
            t.key === active ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700",
          )}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

/** A labelled value block used on detail pages. */
export function Fact({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={className}>
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{label}</div>
      <div className="mt-0.5 text-sm text-slate-800">{children}</div>
    </div>
  );
}

/** Explanatory list of notes from the OEE report (data gaps, capped values …). */
export function NoteList({ notes }: { notes: string[] }) {
  if (!notes.length) return null;
  return (
    <ul className="space-y-1.5 text-sm text-amber-800">
      {notes.map((n) => (
        <li key={n} className="flex gap-2 rounded-md bg-amber-50 px-3 py-2 ring-1 ring-inset ring-amber-200">
          <span aria-hidden className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
          <span>{n}</span>
        </li>
      ))}
    </ul>
  );
}
