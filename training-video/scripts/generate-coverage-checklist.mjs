// Generate a user-facing completeness/gap checklist without source-code or API implementation detail.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const read = (relative) => JSON.parse(fs.readFileSync(path.join(root, relative), "utf8"));
const routes = read("training-video/plan/route-coverage.json");
const actions = read("training-video/evidence/aether-course-action-coverage.json");
const routeMap = read("training-video/plan/route-map.json");
const flow = read("training-video/evidence/aether-course-flow-summary.json");
const roleMatrix = read("training-video/evidence/role-matrix.source.json");
const mediaPath = path.join(root, "training-video/evidence/media-production-status.json");
const media = fs.existsSync(mediaPath) ? read("training-video/evidence/media-production-status.json") : null;
const reviews = new Map(actions.controlReviews.map((review) => [review.id, review]));
const md = (value) => String(value ?? "")
  .replace(/\bTopBar\b/g, "Top navigation bar")
  .replace(/\bPrintBar\b/g, "Print controls")
  .replace(/window\.print\(\)/g, "browser print action")
  .replace(/e-invoice is JSON only/g, "e-invoice is a download file only")
  .replace(/endpoint-dependent/g, "configuration-dependent")
  .replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
const code = (value) => `\`${String(value).replaceAll("`", "'")}\``;
const routeLabel = (entry) => entry.source.route || (entry.source.inheritedRoutes?.length
  ? entry.source.inheritedRoutes.join(", ")
  : "Shared navigation on signed-in screens");

function literal(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return null; }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("\\'", "'");
  return null;
}
function visibleLabel(raw, fallback = "Label needs on-screen confirmation") {
  const direct = literal(raw);
  if (direct) return direct;
  if (typeof raw !== "string") return fallback;
  const simplified = raw
    .replace(/`[^`]*`/g, "")
    .replace(/\$\{[^}]*\}/g, "")
    .replace(/\(\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?\s*\)/g, "")
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!simplified || simplified.length > 140 || /fetch\s*\(|=>|\/api\/|endpoint\s*:|===|&&|\|\||\b(?:const|let|return)\b/i.test(simplified)) return fallback;
  return simplified;
}
function fieldLabel(field) {
  if (field.label || field.key) return String(field.label || field.key);
  const expression = literal(field.expression);
  if (expression) return expression;
  if (field.attribute === "aria-label" || field.attribute === "placeholder") {
    const strings = typeof field.expression === "string" ? [...field.expression.matchAll(/["']([^"'\n]{2,120})["']/g)].map((match) => match[1]) : [];
    if (strings.length) return `${strings.join(" / ")} (state-dependent ${field.attribute === "placeholder" ? "placeholder" : "accessible label"})`;
  }
  const control = ({ Input: "Input field", input: "Input field", Select: "Dropdown", select: "Dropdown", Textarea: "Text area", textarea: "Text area", Button: "Button", button: "Button" })[field.control] || "Form control";
  return `${control} — visible label needs on-screen confirmation`;
}
function actionLabel(action) {
  const raw = action.label ?? action.control;
  if (typeof raw !== "string") return "Action label needs on-screen confirmation";
  if (raw.includes("<span") || /\bclassName\b|\bcount\s*[><]|<[/]?[A-Za-z]/.test(raw)) {
    if (/\bcount\s*[><]|99\+|rounded-full|bg-rose/.test(raw)) return "Notification count indicator — exact visible count needs on-screen confirmation";
    return "Icon/button with markup-based content — visible label needs on-screen confirmation";
  }
  if (/[?:]|\b(?:busy|internal|disabled|loading)\b|&&|\|\|/.test(raw)) {
    const strings = [...raw.matchAll(/["'`]([^"'`\n]{2,120})["'`]/g)].map((match) => match[1]).filter((text) => !/^[\s\W]+$/.test(text));
    if (strings.length) return `${[...new Set(strings)].join(" / ")} (state-dependent label)`;
    return "State-dependent action — visible label needs on-screen confirmation";
  }
  return visibleLabel(raw, "Action label needs on-screen confirmation");
}
const gapNames = {
  realUiAction: "real-UI action demonstration", permission: "role/permission boundary", validation: "validation",
  relatedData: "resulting screen and related data", exportOrPrintOpened: "opened export/print result",
  validSave: "valid save", requiredValidation: "required-field validation", boundaryValidation: "boundary validation",
  cancel: "Cancel/return path",
};
function entryRows(entry) {
  const rows = [];
  const occurrences = new Map();
  const add = (kind, label, origin) => {
    const clean = md(label);
    if (!clean) return;
    const key = `${origin}\0${kind}`;
    const occurrence = (occurrences.get(key) || 0) + 1;
    occurrences.set(key, occurrence);
    rows.push({ kind, label: clean, origin, occurrence });
  };
  for (const action of entry.source?.actions || []) add("Button/action", actionLabel(action), "screen inventory");
  for (const action of entry.definition?.actions || []) add("Button/action", actionLabel(action), "shared-control inventory");
  for (const field of entry.source?.fields || []) add("Form field", fieldLabel(field), "screen inventory");
  for (const field of entry.definition?.fields || []) add("Input/control", fieldLabel(field), "shared-control inventory");
  for (const column of entry.source?.lineColumns || []) add("Table column", column.label || column.key || "Column label needs on-screen confirmation", "screen inventory");
  if (!rows.length) add("Screen/content region", "Screen content and available actions need on-screen review", "screen inventory");
  return rows;
}
function entryStatus(entry) {
  const linked = (entry.scopedControlReviewIds || []).map((id) => reviews.get(id)).filter(Boolean);
  const limited = linked.some((review) => /incomplete|limited/.test(review.status));
  const mark = limited ? "!" : linked.length ? "~" : " ";
  const reviewText = linked.length
    ? linked.map((review) => `${review.id} (${review.status})`).join(", ")
    : "no scoped control review";
  const gaps = Object.entries(entry.checks || {}).filter(([, value]) => value !== true).map(([key]) => gapNames[key] || key);
  gaps.push("full role/record boundary", "approved Hindi narration and final rendered-media review");
  const candidates = entry.candidateEvidence || [];
  const routeVisits = candidates.filter((item) => (item.matchedBy || []).includes("route-visit")).length;
  const requestObservations = candidates.filter((item) => (item.matchedBy || []).includes("api-observation")).length;
  const evidence = candidates.length
    ? `${candidates.length} candidate association(s): ${routeVisits} route visit(s), ${requestObservations} request observation(s); none is control-level proof`
    : "no linked candidate evidence";
  return { mark, reviewText, gaps: [...new Set(gaps)].join("; "), evidence };
}

const expanded = actions.entries.flatMap((entry) => entryRows(entry).map((row) => ({ entry, ...row })));
const rawCounts = { actions: 0, fields: 0, lineColumns: 0 };
for (const entry of actions.entries) {
  rawCounts.actions += (entry.source?.actions || []).length + (entry.definition?.actions || []).length;
  rawCounts.fields += (entry.source?.fields || []).length + (entry.definition?.fields || []).length;
  rawCounts.lineColumns += (entry.source?.lineColumns || []).length;
}
const rawOccurrenceCount = rawCounts.actions + rawCounts.fields + rawCounts.lineColumns;
const fallbackRowCount = expanded.filter((row) => row.kind === "Screen/content region").length;
if (expanded.length - fallbackRowCount !== rawOccurrenceCount) throw new Error(`Control occurrence loss: ${expanded.length - fallbackRowCount} rows vs ${rawOccurrenceCount} raw occurrences`);
if (new Set(expanded.map((row) => row.entry.id)).size !== actions.entries.length) throw new Error("Not every inventory entry reached the expanded checklist");
if (new Set(routes.routes.map((route) => route.route)).size !== routes.sourceRouteCount) throw new Error("Not every primary route reached the checklist");
const lines = [];
lines.push("# ERP training coverage and gap checklist", "");
lines.push("**Release ready: NO.** This checklist accounts for every discovered primary route, related-route reference and expanded inventoried control. It does not certify completion.", "");
lines.push("## Status legend", "");
lines.push("- [ ] **Open:** candidate/route evidence exists or a feature is discovered, but the required demonstration/review is incomplete.");
lines.push("- [~] **Scoped evidence only:** a named boundary has evidence; the whole row, other roles and final media remain open.");
lines.push("- [!] **Incomplete or limited as wired:** teach only the supported boundary and show the limitation.");
lines.push("- An unavailable automatic feature is labeled explicitly; it is never replaced with an invented workflow.", "");
lines.push("## Evidence snapshot", "");
lines.push(`- Primary routes: **${routes.sourceRouteCount}**; assigned: **${routes.assignedRouteCount}**; real-UI route templates visited: **${actions.routeAudit.realUiVisitedRouteCount}**.`);
lines.push(`- Course modules: **${routes.moduleCount}**; related-route references: **${routes.relatedRouteReferenceCount}**.`);
lines.push(`- Flow ledger: **${flow.latestPassingSteps}/${flow.sourceStepCount} latest-passing steps**; failed attempts retained: **${flow.failedAttemptsRetained}**; unexpected server errors: **${Array.isArray(flow.unexpectedHttp5xx) ? flow.unexpectedHttp5xx.length : flow.unexpectedHttp5xx}**.`);
lines.push(`- Action/form inventory entries: **${actions.counts.totalEntries}**; all **${actions.counts.candidateEvidenceReviewRequired}** still require candidate evidence review; automatically certified: **${actions.counts.certified}**.`);
lines.push(`- Raw inventoried occurrences: **${rawCounts.actions} actions**, **${rawCounts.fields} fields**, **${rawCounts.lineColumns} table columns** (${rawOccurrenceCount} total).`);
lines.push(`- Expanded checklist rows below: **${expanded.length}** = every **${rawOccurrenceCount} raw occurrences** plus **${fallbackRowCount} screen-review fallback rows**. Repeated labels and shared controls remain separate occurrences; this is not a count of unique physical buttons.`);
lines.push(`- Scoped control reviews: **${actions.controlReviewCounts.total}**; these do not clear the release gate.`, "");
lines.push("## Requested capability checklist", "");
const capabilities = [
  ["Seven actual login roles", "~", "ADMIN, MANAGER, STAFF, PROJECT_ENGINEER, DEPARTMENT_HEAD, OPERATOR and VENDOR appear in flow evidence. Same-project MANAGER/STAFF capstone views and exhaustive role/action matrix remain open. No extra Supervisor/Quality/Inventory/Accounts login is assumed."],
  ["Project creation, details, status and closure", "~", "Jobcard Project number creation/start is demonstrated. Projects is a register, not a standalone project form. Successful fresh closure and post-closure behavior are required add-ons."],
  ["Items, PDF/drawings and assignment chain", "~", "Item and drawing flows have candidate evidence. Every file format/size/count limit, delete/download/view action, role and page-scope boundary remains subject to review."],
  ["Department, supervisor and operator", "~", "Supervisor maps to DEPARTMENT_HEAD. Drawing delegation, direct jobcard operator and operation-task assignment must remain separate demonstrations; all-role/scope review is open."],
  ["Rework and reinspection", "~", "Operation rework/resubmit and manual production rework have evidence. Direct Quality FAIL → automatic rework is unavailable; a dedicated QC-FAIL boundary recording is open."],
  ["Inventory and stock", "~", "Receipts, issues, production and dispatch have candidate evidence. Every filter/column/export/role and concurrent/overdraft boundary is not certified."],
  ["Procurement, GRN and vendor bills", "~","Scoped PO/GRN/bill and isolated four kg vendor-chain evidence exists. Other roles, multi-line, concurrency and every reversal remain open; prior isolated results 38–42 are not rerun."],
  ["BOM, production and work orders", "~", "BOM explosion, actual consumption, good-only output and vendor work have evidence. Successful project closure and every work-order role/action remain open."],
  ["Quality", "~", "PASS and vendor QC/quarantine evidence exists. Direct QC-FAIL-to-production-rework automation is not present; dedicated negative/boundary media is open."],
  ["Finished goods, packing and dispatch", "~", "Finished stock and dispatch have evidence. Packing is a jobcard checklist item only; no separate packing module was discovered. Dedicated checklist/dispatch connection media is open."],
  ["Billing, accounts and Tally", "~", "Invoice, receipt, journals and exports have candidate evidence. Complete project does not auto-bill or auto-sync Tally. Final manual closure→invoice→export demonstration is open."],
  ["Admin, settings and permissions", "~", "User/settings/numbering/grant-revoke evidence is scoped. Every role/action, offline bell and quick-create limitation remains open."],
  ["Reports", "~", "Report routes and exports have candidate evidence. Every filter, column, period, role and resulting-value review remains open."],
  ["Reverse and correction workflows", "~", "Returns, credit notes, operation rework, Bill To cancellation and back-order paths have varying scoped evidence. Back Order Edit is incomplete-as-wired; no general project Reopen button was discovered."],
  ["Offline and notifications", "!", "Offline notification presentation can diverge from server state. No private ERP offline records or queued mutations are proven."],
  ["E-invoice and government filing", "!", "E-invoice is a download file, not government IRN submission. GSTR-3B is a draft worksheet; no return filing is claimed."],
  ["Tally integration", "!", "Only bounded export/optional configured push is described by evidence. Automatic bidirectional sync/reconciliation is unavailable/unproven."],
  ["Print and Save as PDF", "~", "Print handlers and parsed PDFs have scoped evidence. Native print-dialog completion, other roles and final rendered-media review remain manual gates."],
  ["Final Hindi video series", " ", "Natural Hindi voice audition is approved, but final narrated videos, measured chapters, aligned captions and human media review are not complete."],
];
for (const [name, mark, gap] of capabilities) lines.push(`- [${mark}] **${md(name)}** — ${md(gap)}`);
lines.push("", "## 38-module checklist", "");
const specificModuleGaps = {
  "01": "Offline private-data and queued-mutation boundary remains separate from notification limitations.",
  "02": "Offline notification behavior and every user/settings/permission action require review.",
  "08": "Back Order Edit is incomplete-as-wired; demonstrate supported dispatch/fulfil/cancel paths only.",
  "09": "E-invoice download is not government submission; native print and remaining actions are open.",
  "14": "Vendor/GRN evidence is scoped; other roles, lines and transitions remain open.",
  "18": "Complete drawing delegation/page-review chain is not certified.",
  "19": "All-role operation capstone is pending.",
  "26": "Isolated vendor evidence is single-line/scoped; other roles, multi-line and concurrency are open.",
  "27": "Dispositions and every-role review remain open; prior isolated results are not generalized.",
  "33": "GSTR-3B draft, e-invoice download-only and bounded Tally labels are mandatory.",
  "34": "Only eight quick-create links render although more are defined; every list control is not certified.",
  "35": "Native print-dialog completion and final rendered-media review are manual gates.",
  "36": "The expanded control inventory still requires exhaustive review.",
  "37": "Integrated all-role capstone and required add-ons are not approved.",
  "38": "All standing limitation labels remain release-blocking.",
};
for (const module of routeMap.modules) {
  const primary = module.routes || [];
  const related = module.relatedRoutes || [];
  const gap = specificModuleGaps[module.id] || "Every exposed action/field/column, role, validation, related-data effect, narration and final-media review remains open unless a narrower scoped row says otherwise.";
  lines.push(`- [ ] **Module ${module.id} — ${md(module.title)}**`);
  lines.push(`  - Primary routes: ${primary.length ? primary.map(code).join(", ") : "none (cross-cutting module)"}.`);
  lines.push(`  - Related demonstrations: ${related.length ? related.map(code).join(", ") : "none"}.`);
  lines.push(`  - Gap: ${md(gap)}`);
}
lines.push("", "## All 118 primary routes", "");
const sortedRoutes = [...routes.routes].sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.route.localeCompare(b.route));
for (const route of sortedRoutes) {
  const observations = (route.flowObservation?.observations || []).flatMap((observation) => observation.evidence || []);
  const steps = [...new Set(observations.map((item) => item.stepId))].join(", ") || "no linked flow step";
  lines.push(`- [ ] **M${route.moduleId} ${code(route.route)}** — real-UI route visited; every exposed action, role/validation boundary, related-data review, approved narration and final media remain open. Candidate steps: ${md(steps)}.`);
}
lines.push("", "## All 60 related-route references", "");
let relatedCount = 0;
for (const module of routeMap.modules) {
  for (const route of module.relatedRoutes || []) {
    relatedCount++;
    lines.push(`- [ ] **Module ${module.id} related demonstration ${code(route)}** — show the cross-cutting panel/workflow without duplicating the route’s primary module assignment; current action/role/data/narration/media review is open.`);
  }
}
if (relatedCount !== routes.relatedRouteReferenceCount) throw new Error(`Related route count mismatch: ${relatedCount} vs ${routes.relatedRouteReferenceCount}`);
lines.push("", "## Expanded button, field, table-column and screen-region checklist", "");
lines.push("Each row remains open even when a narrow scoped review exists. Similar labels on different routes are separate rows and must be distinguished in the video. Occurrence numbers preserve repeated or unlabeled controls instead of merging them.", "");
const sortedEntries = [...actions.entries].sort((a, b) => routeLabel(a).localeCompare(routeLabel(b)) || a.id.localeCompare(b.id));
for (const entry of sortedEntries) {
  const status = entryStatus(entry);
  for (const row of entryRows(entry)) {
    lines.push(`- [${status.mark}] **${entry.id} · ${code(routeLabel(entry))} · ${md(row.kind)} (${md(row.origin)} #${row.occurrence}): ${md(row.label)}** — ${md(status.reviewText)}. Open: ${md(status.gaps)}. Evidence: ${md(status.evidence)}.`);
  }
}
lines.push("", "## Standing unavailable / incomplete labels", "");
for (const limitation of actions.knownLimitations) lines.push(`- [!] ${md(limitation)}`);
lines.push("- [!] Direct Quality FAIL → automatic production rework: unavailable; show the manual production rejected-quantity path and the boundary.");
lines.push("- [!] Automatic rework completion → next department routing: unavailable; show a separate manual assignment.");
lines.push("- [!] Complete project → automatic invoice/Tally sync: unavailable; show separate manual billing and export actions.");
lines.push("- [!] General Reopen project: no user-facing button discovered; do not claim it.");
lines.push("- [!] Dedicated packing module/login: not discovered; Packing Done is a jobcard checklist item.", "");
lines.push("## Seven-role permission reference", "");
lines.push("**W** = read + write, **R** = read-only, **—** = no permission recorded in this source row. This is a permission reference, not proof that every button, record scope or denial was demonstrated. The capstone seven-role workspace walkthrough and exhaustive action matrix remain open.", "");
lines.push(`| Module | ${roleMatrix.roles.join(" | ")} |`);
lines.push(`|---|${roleMatrix.roles.map(() => "---").join("|")}|`);
for (const [module, permissions] of Object.entries(roleMatrix.modules)) {
  lines.push(`| ${md(module)} | ${roleMatrix.roles.map((role) => ({ write: "W", read: "R" })[permissions[role]] || "—").join(" | ")} |`);
}
lines.push("", "## Final media and release checklist", "");
if (media) {
  lines.push(`- [${media.voice?.naturalHindiAuditionApproved ? "~" : " "}] Natural Hindi voice audition: ${media.voice?.voiceId || "not approved"}; final narration rendered: **${media.voice?.finalNarrationRendered ? "yes" : "no"}**.`);
  lines.push(`- [ ] Recording status: **${md(media.recording?.status)}**; candidate segments: **${(media.recording?.candidateSegments || []).join(", ") || "none"}**. Candidate recording is not release approval.`);
  lines.push(`- [ ] Failed recording attempts preserved: **${media.recording?.failedAttemptsPreserved ?? "unknown"}**; prior isolated results not rerun: **${(media.recording?.priorIsolatedResultsNotRerun || []).join(", ") || "none"}**.`);
  for (const review of media.candidateReviews || []) {
    lines.push(`- [ ] **${md(review.segment)}: ${md(review.status)}** — measured container **${review.measuredContainerSeconds} seconds**; ${md(review.stepResult)}.`);
    for (const finding of review.findings || []) lines.push(`  - ${md(finding)}`);
    lines.push(`  - Privacy: ${md(review.privacyReview)}`);
  }
  lines.push(`- [ ] Original fixture unchanged at last check: **${media.recording?.originalFixtureUnchangedAtLastCheck ? "yes" : "no/unknown"}**. Recheck before every mutation and before release.`);
  lines.push(`- [ ] Complete course video produced: **${media.finalMedia?.completeCourseVideoProduced ? "yes" : "no"}**.`);
  lines.push(`- [ ] Hindi captions aligned to measured audio: **${media.finalMedia?.hindiCaptionsAligned ? "yes" : "no"}**.`);
  lines.push(`- [ ] Chapter titles/timestamps measured: **${media.finalMedia?.chapterTimestampsMeasured ? "yes" : "no"}**.`);
  lines.push(`- [ ] Human final-media review: **${media.finalMedia?.humanMediaReviewCompleted ? "yes" : "no"}**.`);
  lines.push(`- [ ] Minimum continuous real-UI duration approved without static padding: **${media.finalMedia?.minimumContinuousRealUiDurationApproved ? "yes" : "no"}**.`);
} else {
  lines.push("- [ ] No sanitized media-production status file is present; all final media gates are open.");
}
lines.push("", "## Release rule", "");
lines.push("Do not mark this checklist complete by changing labels alone. Every row needs current real-UI evidence or an explicit supported unavailable/incomplete label; every required add-on and all seven roles need demonstration; narration must use the approved natural Hindi voice; captions/chapters must use measured media timing; and a human must inspect the final rendered videos. The intentional release gate remains closed.", "");

const destination = path.join(root, "training-video/plan/coverage-gap-checklist.md");
fs.writeFileSync(destination, lines.join("\n"));
console.log(`Wrote ${path.relative(root, destination)}: ${routes.routes.length} routes, ${relatedCount} related references, ${actions.entries.length} inventory entries, ${expanded.length} expanded rows`);
