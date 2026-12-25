import { redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { actionCenter } from "@/server/api/actionCenter";
import { isActionSeverity, sectionForParam } from "@/lib/actionCenter";
import { ActionCenterView } from "./ActionCenterView";

export const dynamic = "force-dynamic";

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * /action-center: what needs attention today, most urgent first. Every signed-in internal user may
 * open it (module "dashboard"); each area is shown only when the user can read its module, with the
 * same row scope as its own list (src/server/api/actionCenter.ts). Vendors go to their portal.
 */
export default async function ActionCenterPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("dashboard");
  if (user.role === "VENDOR") redirect("/vendor-portal");
  const sp = await searchParams;
  const rawSeverity = (one(sp.severity) ?? "").toUpperCase();
  const severity = isActionSeverity(rawSeverity) ? rawSeverity : null;
  const sectionKey = sectionForParam(one(sp.section) ?? "");
  const ac = await actionCenter(user);
  return <ActionCenterView ac={ac} severity={severity} sectionKey={sectionKey} />;
}
