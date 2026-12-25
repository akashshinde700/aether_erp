import Link from "next/link";
import type { ReactNode } from "react";
import { Check, CircleAlert, Info, Ban, Hourglass, PauseCircle } from "lucide-react";
import { Badge, cn } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import {
  LOT_STATUS_HINT, LOT_STATUS_LABEL, SERIAL_STATUS_LABEL, expiryState, expiryText,
  type LotStatusName, type SerialStatusName,
} from "@/lib/lots";

/* Small, server-safe building blocks shared by the lot pages and panels. */

export function LotStatusBadge({ status }: { status: string }) {
  return <Badge status={status} label={LOT_STATUS_LABEL[status as LotStatusName]} />;
}

export function SerialStatusBadge({ status }: { status: string }) {
  return <Badge status={status} label={SERIAL_STATUS_LABEL[status as SerialStatusName]} />;
}

/** Expiry date with a coloured "n days left / expired" hint. */
export function ExpiryChip({ expiry, today, compact = false }: { expiry: Date | string | null | undefined; today: Date | string; compact?: boolean }) {
  const day = typeof today === "string" ? new Date(today) : today;
  const state = expiryState(expiry, day);
  if (state === "NONE") return <span className="text-xs text-slate-400">No expiry</span>;
  const tone = state === "EXPIRED"
    ? "bg-rose-50 text-rose-700 ring-rose-200"
    : state === "EXPIRING"
      ? "bg-amber-50 text-amber-800 ring-amber-200"
      : "bg-slate-50 text-slate-600 ring-slate-200";
  const hint = expiryText(expiry, day);
  if (compact) {
    return (
      <span title={hint} className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset whitespace-nowrap", tone)}>
        {fmtDate(expiry)}
      </span>
    );
  }
  return (
    <span className="inline-flex flex-col leading-tight">
      <span className="whitespace-nowrap text-sm text-slate-700">{fmtDate(expiry)}</span>
      <span className={cn("mt-0.5 inline-flex w-fit items-center rounded-full px-1.5 py-px text-[10px] font-medium ring-1 ring-inset whitespace-nowrap", tone)}>{hint}</span>
    </span>
  );
}

/** "12.5 KG" with tabular figures. */
export function Qty({ value, uom, strong = false }: { value: number | string | null | undefined; uom?: string | null; strong?: boolean }) {
  return (
    <span className={cn("tabular-nums whitespace-nowrap", strong && "font-semibold text-slate-900")}>
      {fmtQty(value)}{uom ? <span className="ml-1 text-xs font-normal text-slate-400">{uom}</span> : null}
    </span>
  );
}

export function Note({ tone = "info", children, className }: { tone?: "info" | "warn" | "error" | "ok"; children: ReactNode; className?: string }) {
  const cls = tone === "error"
    ? "bg-rose-50 text-rose-800 ring-rose-200"
    : tone === "warn"
      ? "bg-amber-50 text-amber-900 ring-amber-200"
      : tone === "ok"
        ? "bg-emerald-50 text-emerald-800 ring-emerald-200"
        : "bg-sky-50 text-sky-900 ring-sky-200";
  const Icon = tone === "error" || tone === "warn" ? CircleAlert : tone === "ok" ? Check : Info;
  return (
    <div role={tone === "error" ? "alert" : undefined} className={cn("flex items-start gap-2 rounded-lg px-3 py-2 text-xs ring-1 ring-inset", cls, className)}>
      <Icon className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** KPI tile; a link when `href` is given. */
export function Kpi({ label, value, hint, href, tone = "slate", icon }: {
  label: string; value: ReactNode; hint?: string; href?: string; tone?: "slate" | "amber" | "rose" | "emerald" | "indigo"; icon?: ReactNode;
}) {
  const tones = {
    slate: "text-slate-900",
    amber: "text-amber-700",
    rose: "text-rose-700",
    emerald: "text-emerald-700",
    indigo: "text-indigo-700",
  };
  const body = (
    <>
      <div className="flex items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-wide text-slate-500">
        <span>{label}</span>{icon}
      </div>
      <div className={cn("mt-1 text-2xl font-bold tabular-nums", tones[tone])}>{value}</div>
      {hint && <div className="mt-0.5 text-[11px] text-slate-400">{hint}</div>}
    </>
  );
  const cls = "block rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200";
  return href
    ? <Link href={href} className={cn(cls, "transition hover:ring-indigo-300 focus:outline-none focus:ring-2 focus:ring-indigo-400")}>{body}</Link>
    : <div className={cls}>{body}</div>;
}

const STEP_INDEX: Record<string, number> = { QUARANTINE: 0, RELEASED: 1, CONSUMED: 2 };

/**
 * Status stepper: Quarantine → Released → Consumed, with hold / rejection / expiry shown as a side
 * exit at the step the lot left from. Items without QC skip the quarantine step.
 */
export function LotStepper({ status, qcRequired, previous }: { status: string; qcRequired: boolean; previous?: string | null }) {
  const steps = (qcRequired || status === "QUARANTINE" ? ["QUARANTINE", "RELEASED", "CONSUMED"] : ["RELEASED", "CONSUMED"]) as LotStatusName[];
  const side = status === "ON_HOLD" || status === "REJECTED" || status === "EXPIRED" ? status : null;
  const at = side
    ? STEP_INDEX[side === "REJECTED" ? (previous === "RELEASED" ? "RELEASED" : "QUARANTINE") : previous === "QUARANTINE" ? "QUARANTINE" : "RELEASED"] ?? 1
    : STEP_INDEX[status] ?? 0;
  const offset = steps.length === 2 ? 1 : 0;
  const sideTone = side === "ON_HOLD" ? "bg-amber-50 text-amber-800 ring-amber-300" : "bg-rose-50 text-rose-700 ring-rose-300";
  const SideIcon = side === "ON_HOLD" ? PauseCircle : side === "EXPIRED" ? Hourglass : Ban;
  return (
    <div className="overflow-x-auto">
      <ol className="flex min-w-max items-center gap-2 text-xs" aria-label="Lot status">
        {steps.map((step, i) => {
          const idx = i + offset;
          const done = idx < at || (!side && idx === at && status === "CONSUMED");
          const current = idx === at;
          return (
            <li key={step} className="flex items-center gap-2" aria-current={current && !side ? "step" : undefined}>
              {i > 0 && <span className={cn("h-px w-6 sm:w-10", idx <= at ? "bg-indigo-400" : "bg-slate-200")} aria-hidden />}
              <span className={cn(
                "flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold ring-1",
                done ? "bg-indigo-600 text-white ring-indigo-600"
                  : current && !side ? "bg-indigo-50 text-indigo-700 ring-indigo-400"
                    : current && side ? cn(sideTone)
                      : "bg-white text-slate-400 ring-slate-200",
              )}>
                {done ? <Check className="h-3.5 w-3.5" aria-hidden /> : current && side ? <SideIcon className="h-3.5 w-3.5" aria-hidden /> : i + 1}
              </span>
              <span className={cn("font-medium", current ? "text-slate-900" : done ? "text-slate-700" : "text-slate-400")}>{LOT_STATUS_LABEL[step]}</span>
              {current && side && (
                <span className={cn("ml-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset", sideTone)}>
                  {LOT_STATUS_LABEL[side as LotStatusName]}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      <p className="mt-1.5 text-[11px] text-slate-500">{LOT_STATUS_HINT[status as LotStatusName] ?? ""}</p>
    </div>
  );
}

/** Lot number link with the status dot, for compact lists. */
export function LotLink({ id, lotNo, status, qty, uom }: { id: number; lotNo: string; status?: string; qty?: number; uom?: string }) {
  const dot = status === "RELEASED" ? "bg-emerald-500"
    : status === "QUARANTINE" ? "bg-amber-500"
      : status === "ON_HOLD" ? "bg-slate-500"
        : status === "REJECTED" || status === "EXPIRED" ? "bg-rose-500"
          : "bg-slate-300";
  return (
    <Link href={`/lots/${id}`} className="inline-flex items-center gap-1.5 rounded-md bg-slate-50 px-2 py-0.5 text-xs font-medium text-indigo-700 ring-1 ring-slate-200 hover:bg-indigo-50"
      title={status ? LOT_STATUS_LABEL[status as LotStatusName] ?? status : undefined}>
      {status && <span className={cn("h-1.5 w-1.5 rounded-full", dot)} aria-hidden />}
      {lotNo}
      {qty !== undefined && <span className="tabular-nums text-slate-500">{fmtQty(qty)}{uom ? ` ${uom}` : ""}</span>}
    </Link>
  );
}
