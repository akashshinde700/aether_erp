import Link from "next/link";
import { ClipboardList, FileWarning, Ruler } from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { qualityOverviewStats } from "@/server/api/qualityTemplates";
import { Tile } from "./bits";

/** KPI strip and shortcuts for the quality checks list (templates, NCRs, AQL tables). */
export async function QualityOverview({ user }: { user: SessionUser }) {
  const s = await qualityOverviewStats(user);
  const passRate = s.decided30 ? Math.round((s.passed30 / s.decided30) * 100) : null;
  const canTemplates = can(user.role, "quality-templates", "read");
  const link = "inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-1.5 text-xs font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50";
  return (
    <div className="mb-4 space-y-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="Pending checks" value={s.pending} sub={s.templatePending ? `${s.templatePending} with a template` : "awaiting a result"} tone={s.pending ? "amber" : "slate"}
          href="/quality?result=PENDING" />
        <Tile label="Pass rate · 30 days" value={passRate === null ? "—" : `${passRate}%`} sub={`${s.passed30} passed · ${s.failed30} failed`} tone={passRate !== null && passRate < 90 ? "red" : "green"} />
        <Tile label="Open NCRs" value={s.openNcrs + s.investigatingNcrs} sub={`${s.openNcrs} open · ${s.investigatingNcrs} in investigation`} tone={s.openNcrs + s.investigatingNcrs ? "red" : "slate"}
          href={canTemplates ? "/quality-templates/ncr" : undefined} />
        <Tile label="Active templates" value={s.activeTemplates} sub="inspection plans" href={canTemplates ? "/quality-templates" : undefined} />
      </div>
      {canTemplates && (
        <div className="flex flex-wrap gap-2">
          <Link href="/quality-templates" className={link}><ClipboardList className="h-3.5 w-3.5" aria-hidden="true" />Quality templates</Link>
          <Link href="/quality-templates/ncr" className={link}><FileWarning className="h-3.5 w-3.5" aria-hidden="true" />NCRs</Link>
          <Link href="/quality-templates/aql" className={link}><Ruler className="h-3.5 w-3.5" aria-hidden="true" />AQL tables</Link>
        </div>
      )}
    </div>
  );
}
