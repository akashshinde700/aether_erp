import { ALL_NAV_LINKS, canSeeNavLink, type NavHit } from "./nav";

/** Tax returns and statutory exports that are reports in all but path. */
const EXTRA_REPORT_HREFS = new Set(["/gst-returns", "/tds/returns"]);

/** Nav links that are reports: every "Reports" section, /reports/*, analytics and the tax returns. */
export function isReportLink(l: { href: string; section?: string }): boolean {
  if (l.href === "/reports") return false;
  return l.section === "Reports" || l.href.startsWith("/reports/") || l.href.startsWith("/analytics/") || EXTRA_REPORT_HREFS.has(l.href);
}

/** Round 6: the reports a role may open, grouped by nav group (sidebar order). */
export function reportCentreFor(role: string): { id: string; label: string; links: NavHit[] }[] {
  const groups: { id: string; label: string; links: NavHit[] }[] = [];
  for (const l of ALL_NAV_LINKS) {
    if (!isReportLink(l) || !canSeeNavLink(role, l)) continue;
    const g = groups.find((x) => x.id === l.groupId);
    if (g) g.links.push(l);
    else groups.push({ id: l.groupId, label: l.groupLabel, links: [l] });
  }
  return groups;
}
