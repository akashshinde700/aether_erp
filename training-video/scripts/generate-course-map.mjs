// Regenerate the human course map from the authoritative route/module artifacts.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const training = path.join(root, "training-video");
const read = (relative) => JSON.parse(fs.readFileSync(path.join(training, relative), "utf8"));
const map = read("plan/route-map.json");
const coverage = read("plan/route-coverage.json");
const flow = read("evidence/aether-course-flow-summary.json");
const actions = read("evidence/aether-course-action-coverage.json");
const routes = read("evidence/aether-course-route-coverage.json");
const postconditions = read("evidence/aether-course-disposable-postconditions.json");
const vendorPostconditions = read("evidence/aether-course-vendor-action-postconditions.json");
const scriptMetrics = read("evidence/aether-course-script-metrics.json");
const PDFs = read("evidence/aether-course-print-pdf-inspection.json");

// Legacy planning values are preserved for review, not represented as measured or
// approved durations. The old prose said ~150 while these rows total 228.
const legacyMinutes = [5, 7, 6, 4, 6, 7, 6, 6, 7, 5, 5, 6, 7, 8, 4, 5, 8, 7, 7, 5, 7, 5, 5, 7, 6, 7, 6, 5, 7, 3, 5, 6, 8, 4, 3, 8, 12, 3];
const notes = {
  "01": "Landing/logout/offline steps pass; private-data and queued-mutation boundaries remain separate from notification limitations.",
  "02": "User grant/revoke and notification-page evidence exists; TopBar bell offline behavior is incomplete-as-wired.",
  "08": "Back Order Edit remains incomplete-as-wired; teach supported dispatch/fulfil/cancel paths only.",
  "09": "Invoice attachment panel and PrintBar handler/PDF evidence pass; native print dialog and remaining actions stay gated.",
  "14": "Fresh vendor-bill panel/draft Cancel and isolated GRN evidence pass; accepted 1 kg/quarantined 3 kg and the balanced ₹240 journal were verified; other transitions remain gated.",
  "18": "Jobcard collaboration and attachment evidence pass; the complete drawing delegation/page-review chain is not certified.",
  "19": "Assigned-operation workflow and fresh operation Skip evidence pass; all-role capstone remains pending.",
  "23": "Jobwork attachment panel and STAFF denial evidence pass; parent status remained RECEIVED.",
  "26": "Results 38–39 verified a fresh four kg VWO, duplicate/over/repeat-issue guards and exactly one stock-out; other roles, multi-line and concurrency boundaries remain pending.",
  "27": "Results 40–42 verified pending-GRN/no-stock delivery, SUBMITTED persistence and selected VENDOR/PROJECT_ENGINEER denials; dispositions and every-role review remain pending.",
  "33": "GSTR-3B draft, e-invoice JSON-only and Tally endpoint/limits labels remain mandatory.",
  "34": "Export/form sweeps and TopBar search evidence exist; every list control is not certified. Only eight quick-create links render.",
  "35": `All four PrintBar window.print handlers verified in result 37; ${PDFs.fileCount} PDFs parse with expected text; native print dialog requires manual review.`,
  "36": "Multiple validation/common-error steps pass; the 179-entry action matrix still requires exhaustive review.",
  "37": "Upstream workflow evidence exists; the integrated all-role capstone is not approved.",
  "38": "Offline notification page and TopBar bell are incomplete-as-wired; all standing limitation labels remain release-blocking.",
};
const routeRow = (route) => coverage.routes.find((entry) => entry.route === route);
const stateFor = (module) => {
  if (notes[module.id]) return notes[module.id];
  const missing = module.routes.filter((route) => !routeRow(route)?.flowObservation?.realUiVisited);
  return missing.length ? `Release blocked: no real-UI visit for ${missing.join(", ")}` : "Real-UI route visits recorded; every-action, related-data, narration and final-media gates remain pending.";
};
const routeList = (items) => items.length ? items.map((route) => `\`${route}\``).join(", ") : "—";
const lines = [
  "# Course map — all 118 source route entries",
  "",
  "**Draft structure; no timing or release approval.** This file is generated from `plan/route-map.json`; do not renumber modules manually. Every source route has exactly one primary home. `relatedRoutes` identifies cross-cutting demonstration panels without creating duplicate primary assignments.",
  "",
  `Verification snapshot: **${flow.latestPassingSteps}/${flow.sourceStepCount} latest-passing steps**, **${routes.realUiVisitedRouteCount}/${routes.sourceRouteCount} real-UI route templates visited**, **${actions.counts.totalEntries} inventoried component/form entries**, and **${actions.counts.certified} automatically certified entries**. Scoped reviews: ${actions.controlReviewCounts.total} total (${actions.controlReviewCounts.verifiedScoped} verified-scoped, ${actions.controlReviewCounts.verifiedWithManualGate} with manual gate, ${actions.controlReviewCounts.candidateEvidenceReviewRequired} candidate-only, ${actions.controlReviewCounts.incompleteAsWired} incomplete-as-wired, ${actions.controlReviewCounts.limitedAsWired} limited-as-wired). Failed attempts remain visible (${flow.failedAttemptsRetained}); unexpected HTTP 5xx: ${flow.unexpectedHttp5xx.length}. Scoped postconditions passed: ${postconditions.allPassed} (${postconditions.checks.length}/${postconditions.checks.length}, results 32–37); isolated vendor-action postconditions passed: ${vendorPostconditions.allPassed} (${vendorPostconditions.checks.filter((check) => check.passed).length}/${vendorPostconditions.checks.length}, results 38–42). These facts do not clear the release blockers.`,
  "",
  `**Timing discrepancy retained for human review:** legacy row values total **${legacyMinutes.reduce((sum, value) => sum + value, 0)} minutes**, while the superseded narrative said approximately 150 minutes. The current draft has **${scriptMetrics.narrationLineCount} narration lines / ${scriptMetrics.narrationWhitespaceTokens} spoken whitespace tokens**, an illustrative **${scriptMetrics.illustrativeMinutes.at130TokensPerMinute}–${scriptMetrics.illustrativeMinutes.at110TokensPerMinute} minutes** at 130–110 tokens/minute. Neither legacy rows nor this token-based estimate is measured or approved; the final continuous real-UI demonstration must be at least 60:00 with no static-slide padding.`,
  "",
  "| # | Module | Primary route entries | Related cross-cutting routes | Legacy plan (min) | Current evidence state / release blocker |",
  "|---:|---|---|---|---:|---|",
];
for (const [index, module] of map.modules.entries()) {
  lines.push(`| ${module.id} | ${module.title} | ${routeList(module.routes)} | ${routeList(module.relatedRoutes || [])} | ${legacyMinutes[index] ?? "—"} | ${stateFor(module)} |`);
}
lines.push(
  "",
  "**Coverage rule:** a route visit is not action verification. Release requires each primary and related demonstration to have current-screen evidence plus explicit available/incomplete/unavailable labeling. `plan/route-coverage.json` and `evidence/aether-course-action-coverage.json` remain blocking until their reviews are complete; no route is marked certified by this map.",
  "",
  "## Standing limitation labels",
  "",
  "- **Back Order Edit — incomplete as wired:** controlled fields are rejected; use dispatch/fulfil/cancel instead.",
  "- **Offline notification page and TopBar bell — incomplete as wired:** offline styling can claim read while the server remains unread; reload restores server truth. Online Mark all persisted in the disposable tests.",
  "- **TopBar quick create — limited as wired:** 15 actions are defined but only the first eight render; do not narrate the other seven as menu items.",
  "- **Print / Save as PDF:** PrintBar calls `window.print()` and print CSS produces parseable PDFs; native dialog completion and final rendered-media review remain manual gates.",
  "- **GSTR-3B — draft worksheet:** zeroed/unverified ITC and accountant review must be explained.",
  "- **E-invoice — JSON download:** not government IRN generation or submission.",
  "- **Tally — bounded export/optional push:** no automatic bidirectional sync/reconciliation claim; state endpoint and size/row/day limits only with evidence.",
  "- **Offline ERP data:** no private ERP offline records or queued changes; server confirmation is required.",
  "- **Seed/detail gaps:** absence of demo data is a fixture gap, not proof that a feature is unavailable.",
  "",
);
const destination = path.join(training, "plan/course-map.md");
fs.writeFileSync(destination, lines.join("\n"));
console.log(`Wrote ${path.relative(root, destination)}: ${map.modules.length} modules, ${coverage.assignedRouteCount} primary routes, ${coverage.relatedRouteReferenceCount} related references; legacy minutes ${legacyMinutes.reduce((sum, value) => sum + value, 0)}`);
