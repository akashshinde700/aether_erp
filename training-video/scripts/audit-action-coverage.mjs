// Conservative action-level coverage index for the training release audit.
// It deliberately does not infer certification from a route visit or an API call.
// Usage: node training-video/scripts/audit-action-coverage.mjs [--require-complete]
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const training = path.join(root, "training-video");
const inventory = JSON.parse(fs.readFileSync(path.join(training, "source-inventory.json"), "utf8"));
const summary = JSON.parse(fs.readFileSync(path.join(training, "evidence/aether-course-flow-summary.json"), "utf8"));
const routeCoverage = JSON.parse(fs.readFileSync(path.join(training, "plan/route-coverage.json"), "utf8"));
const routeEvidence = JSON.parse(fs.readFileSync(path.join(training, "evidence/aether-course-route-coverage.json"), "utf8"));
const roleMatrix = JSON.parse(fs.readFileSync(path.join(training, "evidence/role-matrix.source.json"), "utf8"));
const postconditions = JSON.parse(fs.readFileSync(path.join(training, "evidence/aether-course-disposable-postconditions.json"), "utf8"));
const vendorActionPostconditions = JSON.parse(fs.readFileSync(path.join(training, "evidence/aether-course-vendor-action-postconditions.json"), "utf8"));
const printPdfs = JSON.parse(fs.readFileSync(path.join(training, "evidence/aether-course-print-pdf-inspection.json"), "utf8"));

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const routeMatches = (template, concrete) => {
  if (!template || !concrete) return false;
  if (!template.includes("[id]")) return template === concrete;
  const expression = template.split("[id]").map(escapeRegExp).join("[^/]+");
  return new RegExp(`^${expression}$`).test(concrete);
};
const cleanEndpoint = (value) => {
  if (typeof value !== "string") return "";
  let result = value.trim();
  if ((result.startsWith("{") && result.endsWith("}")) || (result.startsWith("`") && result.endsWith("`")) || (result.startsWith('"') && result.endsWith('"'))) result = result.slice(1, -1);
  return result.replace(/\$\{[^}]+\}/g, "[^/]+").replace(/\[id\]/g, "[^/]+").replace(/[?*].*$/, "");
};
const endpointMatches = (expression, concrete) => {
  const endpoint = cleanEndpoint(expression);
  if (!endpoint.startsWith("/api/")) return false;
  const pattern = endpoint.split("/").map((part) => part === "[^/]+" ? part : escapeRegExp(part)).join("/");
  return new RegExp(`^${pattern}$`).test(concrete);
};

// Latest passing reports are candidate evidence only. Direct API requests made by
// a step are not necessarily present in the runner's page-response log, so the
// report never treats absence here as proof that an action was not attempted.
const evidenceByStep = new Map();
for (const step of summary.steps || []) {
  if (!step.latest?.ok) continue;
  const file = path.join(training, step.latest.evidenceFile);
  if (!fs.existsSync(file)) continue;
  const report = JSON.parse(fs.readFileSync(file, "utf8"));
  const result = (report.results || []).find((entry) => entry.id === step.id);
  if (!result) continue;
  evidenceByStep.set(step.id, {
    stepId: step.id,
    module: result.module || "",
    title: result.title || "",
    evidenceFile: step.latest.evidenceFile,
    resultNumber: step.latest.resultNumber,
    visited: result.visited || [],
    api: result.api || [],
    downloads: result.downloads || [],
    hasReturnedEvidence: Boolean(result.evidence),
  });
}
const evidence = [...evidenceByStep.values()];
const candidatesFor = (routes, endpoints = []) => {
  const routeList = (Array.isArray(routes) ? routes : [routes]).filter(Boolean);
  return evidence.filter((item) => {
    const routeMatch = (item.visited || []).some((concrete) => routeList.some((route) => routeMatches(route, concrete)));
    const endpointMatch = (item.api || []).some((call) => endpoints.some((endpoint) => endpointMatches(endpoint, call.path)));
    return routeMatch || endpointMatch;
  }).map((item) => ({
    stepId: item.stepId,
    resultNumber: item.resultNumber,
    evidenceFile: item.evidenceFile,
    matchedBy: [
      ...(item.visited.some((concrete) => routeList.some((route) => routeMatches(route, concrete))) ? ["route-visit"] : []),
      ...(item.api.some((call) => endpoints.some((endpoint) => endpointMatches(endpoint, call.path))) ? ["api-observation"] : []),
    ],
  }));
};

// Conditional client-side endpoints are not always recoverable from a single
// fetch argument. Keep these source-reviewed supplements visible in the audit.
const supplementalEndpoints = {
  VendorWorkOrderActions: ["/api/vendor-work-orders/[id]/issue", "/api/vendor-portal/deliveries", "/api/vendor-work-orders/[id]/submit"],
};
const inheritedRoutesFor = (usage) => {
  if (usage.route) return [usage.route];
  const importedComponent = path.basename(usage.file, ".tsx");
  return [...new Set((inventory.componentUsages || []).filter((candidate) => {
    if (candidate.component !== importedComponent || !candidate.route || candidate.file === usage.file) return false;
    const sourceFile = path.join(root, "lastrivon-erp", candidate.file);
    if (!fs.existsSync(sourceFile)) return false;
    return fs.readFileSync(sourceFile, "utf8").includes(importedComponent);
  }).map((candidate) => candidate.route))];
};

const usageEntries = (inventory.componentUsages || []).map((usage, index) => {
  const definition = (inventory.componentDefinitions || []).find((item) => item.component === usage.component);
  const endpoints = [...(definition?.endpoints || []).map((item) => item.expression), ...(supplementalEndpoints[usage.component] || [])];
  const routes = inheritedRoutesFor(usage);
  const candidates = candidatesFor(routes, endpoints);
  return {
    id: `component-${String(index + 1).padStart(3, "0")}`,
    kind: "component-usage",
    source: { file: usage.file, route: usage.route, inheritedRoutes: usage.route ? [] : routes, component: usage.component, line: usage.line },
    definition: definition ? { file: definition.file, actions: definition.actions, endpoints: definition.endpoints, fields: definition.fields } : null,
    candidateEvidence: candidates,
    coverageStatus: candidates.length ? "candidate-evidence-review-required" : "no-linked-evidence",
    certification: "not-certified",
    checks: { realUiAction: false, permission: false, validation: false, relatedData: false, exportOrPrintOpened: false },
    reason: "A static usage and/or route/API candidate does not prove the exposed action, its guard, validation or resulting related data.",
  };
});

const formEntries = (inventory.componentUsage || []).map((usage, index) => {
  const endpoints = [usage.props?.endpoint, ...(usage.actions || []).map((action) => action.endpoint)].filter(Boolean);
  const candidates = candidatesFor(usage.route, endpoints);
  return {
    id: `form-${String(index + 1).padStart(3, "0")}`,
    kind: "form-action-usage",
    source: { file: usage.file, route: usage.route, component: usage.component, line: usage.line, props: usage.props, fields: usage.fields, lineColumns: usage.lineColumns, actions: usage.actions },
    candidateEvidence: candidates,
    coverageStatus: candidates.length ? "candidate-evidence-review-required" : "no-linked-evidence",
    certification: "not-certified",
    checks: { validSave: false, requiredValidation: false, boundaryValidation: false, cancel: false, permission: false, relatedData: false },
    reason: "Form metadata and candidate route/API evidence require field-level valid-save, validation, Cancel, permission and resulting-data review.",
  };
});

const entries = [...usageEntries, ...formEntries];
for (const entry of entries) entry.scopedControlReviewIds = [];

const evidenceRef = (stepId) => {
  const item = evidenceByStep.get(stepId);
  if (!item) throw new Error(`Scoped control review references missing/latest-failing step: ${stepId}`);
  return { stepId, resultNumber: item.resultNumber, evidenceFile: item.evidenceFile };
};
const controlReviews = [
  {
    id: "printbar-invoice-window-print",
    control: "Invoice PrintBar Print / Save as PDF",
    status: "verified-with-manual-gate",
    scope: "Result 37 invoice boundary: Back link, actual button, one native window.print call, print CSS and Chromium PDF. The native dialog was not automated.",
    sources: ["lastrivon-erp/src/app/(print)/PrintBar.tsx (PrintBar onClick)", "lastrivon-erp/src/app/(print)/invoices/[id]/print/page.tsx"],
    locator: { component: "PrintBar", route: "/invoices/[id]/print" },
    evidence: [evidenceRef("printbar-window-print"), { evidenceFile: "evidence/aether-course-print-pdf-inspection.json" }],
    checks: { realUiHandler: "verified", nativeWindowPrintCall: "verified", printCss: "verified", openedPdfText: "verified", nativePrintDialog: "pending-manual", otherRoles: "pending" },
    remaining: "Complete and inspect the native print dialog/Save-as-PDF workflow manually; test the other roles if they will be narrated.",
  },
  {
    id: "printbar-other-routes-window-print",
    control: "Quotation, jobcard and quality PrintBar buttons",
    status: "verified-with-manual-gate",
    scope: "Latest result 37 clicked each actual button, verified one native window.print call and print CSS, and generated a fresh PDF for each route. Native dialogs were not automated.",
    sources: ["lastrivon-erp/src/app/(print)/PrintBar.tsx (shared definition)"],
    locator: { component: "PrintBar" },
    routeFilter: ["/quotations/[id]/print", "/jobcards/[id]/print", "/quality/[id]/print"],
    evidence: [evidenceRef("printbar-window-print"), evidenceRef("print-pdf"), { evidenceFile: "evidence/aether-course-print-pdf-inspection.json" }],
    checks: { openedPdfText: "verified", actualButtonHandler: "verified", backLinks: "verified", printCss: "verified", nativePrintDialog: "pending-manual", otherRoles: "pending" },
    remaining: "Complete the native print dialog/Save-as-PDF review manually and test other roles if they will be narrated.",
  },
  {
    id: "topbar-quick-create",
    control: "TopBar New menu and New Party Cancel",
    status: "limited-as-wired",
    scope: "ADMIN menu exposes the first eight of 15 defined quick actions. New Party navigation and Cancel caused no party mutation.",
    sources: ["lastrivon-erp/src/components/TopBar.tsx (QUICK_ACTIONS and QuickCreate common = actions.slice(0, 8))", "lastrivon-erp/src/lib/permissions.ts (allowedQuick)"],
    locator: { component: "TopBar" },
    evidence: [evidenceRef("topbar-create-search-shortcuts")],
    checks: { eightRenderedLinks: "verified", newPartyCancel: "verified", partyRowsUnchanged: "verified", remainingSevenLinks: "confirmed-not-rendered", otherRoleMenus: "pending" },
    remaining: "Teach only the eight visible links or change the product separately; review every role menu before claiming complete quick-create coverage.",
  },
  {
    id: "topbar-search-shortcuts",
    control: "TopBar global search, command palette and keyboard help",
    status: "verified-scoped",
    scope: "ADMIN remote invoice search, result navigation, no-match state, Ctrl+K, Escape, shortcut help and g-then-h.",
    sources: ["lastrivon-erp/src/components/TopBar.tsx (CommandPalette and onKey)", "lastrivon-erp/src/server/api/misc.ts (searchAll)", "lastrivon-erp/src/lib/permissions.ts"],
    locator: { component: "TopBar" },
    evidence: [evidenceRef("topbar-create-search-shortcuts")],
    checks: { remoteSearch: "verified", resultNavigation: "verified", noMatch: "verified", ctrlKAndEscape: "verified", helpAndGThenH: "verified", everyShortcutAndRole: "pending" },
    remaining: "Exercise the other shortcut destinations, local/remote result classes and role-scoped search denials before full certification.",
  },
  {
    id: "topbar-bell",
    control: "TopBar notification bell Mark all read",
    status: "incomplete-as-wired",
    scope: "MANAGER online Mark all persisted 4→0 unread. Offline styling claimed read while server state stayed unread; reload restored unread.",
    sources: ["lastrivon-erp/src/components/TopBar.tsx (BellMenu markAllRead)", "lastrivon-erp/src/server/api/misc.ts (notifications)", "lastrivon-erp/src/server/api/rbac.ts"],
    locator: { component: "TopBar" },
    evidence: [evidenceRef("topbar-bell-online-offline"), { evidenceFile: "evidence/aether-course-disposable-postconditions.json" }],
    checks: { onlinePersistence: "verified", offlineUiClaim: "confirmed-misleading", offlineServerMutation: "verified-none", reloadRestoresUnread: "verified", truthfulOfflineConfirmation: "incomplete-as-wired" },
    remaining: "Product correction is required before claiming truthful offline behavior; meanwhile narrate the limitation and require reload/server confirmation.",
  },
  {
    id: "operation-skip-fresh-unassigned",
    control: "Jobcard operation Start/Skip",
    status: "verified-scoped",
    scope: "Fresh unassigned operation 40 on disposable jobcard 11: Start, confirm-Cancel, blank-reason Cancel, direct 422, ADMIN Skip and STAFF 403.",
    sources: ["lastrivon-erp/src/app/(dashboard)/jobcards/[id]/page.tsx (OpActions)", "lastrivon-erp/src/server/api/actions.ts (runOperationStatus)", "lastrivon-erp/src/lib/permissions.ts"],
    locator: { component: "DocActions", file: "src/app/(dashboard)/jobcards/[id]/page.tsx", line: 253 },
    evidence: [evidenceRef("operation-skip"), { evidenceFile: "evidence/aether-course-disposable-postconditions.json" }],
    checks: { start: "verified", confirmCancelNoRequest: "verified", blankReasonNoRequest: "verified", serverReasonGuard422: "verified", managerSkip200: "verified", staffSkip403: "verified", timestampsNotesAndJobcardStatus: "verified", assignedTaskSkipGuard: "pending" },
    remaining: "Test Skip with incomplete assigned operator tasks and other authorized roles; do not generalize this scoped result to every DocActions usage.",
  },
  {
    id: "invoice-simple-attachment-panel",
    control: "INVOICE SimpleAttachmentPanel",
    status: "verified-scoped",
    scope: "Fresh invoice 16 payment-proof panel; invalid PDF, upload/view/exact download, Delete Cancel, PROJECT_ENGINEER UI/API denial and confirmed cleanup.",
    sources: ["lastrivon-erp/src/components/SimpleAttachmentPanel.tsx", "lastrivon-erp/src/server/api/attachments.ts (checkAttachmentRefAccess)", "lastrivon-erp/src/lib/attachments.ts (assertAllowed)", "lastrivon-erp/src/lib/permissions.ts"],
    locator: { component: "SimpleAttachmentPanel", route: "/invoices/[id]" },
    evidence: [evidenceRef("invoice-attachment-panel"), { evidenceFile: "evidence/aether-course-disposable-postconditions.json" }],
    checks: { invalidMagicBytes400: "verified", upload201: "verified", view200: "verified", exactDownload: "verified", cancelDeleteNoRequest: "verified", readOnlyUiAndApi403: "verified", delete200And404: "verified", parentStatusUnchanged: "verified", otherRolesAndLimits: "pending" },
    remaining: "Review remaining roles, image formats, size/count limits and final-media capture; this is not every attachment-feature certification.",
  },
  {
    id: "vendor-bill-simple-attachment-panel",
    control: "VENDOR_BILL SimpleAttachmentPanel",
    status: "verified-scoped",
    scope: "Fresh draft vendor bill 4; invalid PDF, upload/view/exact download, Delete Cancel, PROJECT_ENGINEER UI/API denial and confirmed cleanup.",
    sources: ["lastrivon-erp/src/components/SimpleAttachmentPanel.tsx", "lastrivon-erp/src/server/api/attachments.ts (checkAttachmentRefAccess)", "lastrivon-erp/src/lib/attachments.ts (assertAllowed)", "lastrivon-erp/src/lib/permissions.ts"],
    locator: { component: "SimpleAttachmentPanel", route: "/vendor-bills/[id]" },
    evidence: [evidenceRef("vendor-bill-attachment-panel"), { evidenceFile: "evidence/aether-course-disposable-postconditions.json" }],
    checks: { invalidMagicBytes400: "verified", upload201: "verified", view200: "verified", exactDownload: "verified", cancelDeleteNoRequest: "verified", readOnlyUiAndApi403: "verified", delete200And404: "verified", paidBill3Untouched: "verified", otherRolesAndLimits: "pending" },
    remaining: "Review remaining roles, image formats, size/count limits and final-media capture.",
  },
  {
    id: "jobwork-simple-attachment-panel",
    control: "JOBWORK SimpleAttachmentPanel",
    status: "verified-scoped",
    scope: "Fresh jobwork challan 4 calculations/drawings; invalid PDF, upload/view/exact download, Delete Cancel, STAFF page/API denial and confirmed cleanup.",
    sources: ["lastrivon-erp/src/components/SimpleAttachmentPanel.tsx", "lastrivon-erp/src/server/api/attachments.ts (checkAttachmentRefAccess)", "lastrivon-erp/src/lib/attachments.ts (assertAllowed)", "lastrivon-erp/src/lib/permissions.ts"],
    locator: { component: "SimpleAttachmentPanel", route: "/jobwork/[id]" },
    evidence: [evidenceRef("jobwork-attachment-panel"), { evidenceFile: "evidence/aether-course-disposable-postconditions.json" }],
    checks: { invalidMagicBytes400: "verified", upload201: "verified", view200: "verified", exactDownload: "verified", cancelDeleteNoRequest: "verified", staffPageAndApi403: "verified", delete200And404: "verified", parentStatusUnchanged: "verified", otherRolesAndLimits: "pending" },
    remaining: "Review Manager behavior, image formats, size/count limits and final-media capture.",
  },
  {
    id: "vendor-bill-fresh-draft-cancel",
    control: "Vendor bill Cancel bill",
    status: "verified-scoped",
    scope: "Fresh draft bill 4 only: dismissed Cancel sent zero requests; confirmed Cancel returned 200, persisted CANCELLED and left journals 52→52. Paid bill 3 was unchanged.",
    sources: ["lastrivon-erp/src/app/(dashboard)/vendor-bills/[id]/page.tsx (DocActions Cancel bill)", "lastrivon-erp/src/server/api/actions.ts (vendor-bill cancel)", "lastrivon-erp/src/server/api/rbac.ts"],
    locator: { component: "DocActions", file: "src/app/(dashboard)/vendor-bills/[id]/page.tsx", line: 41 },
    evidence: [evidenceRef("vendor-bill-attachment-panel"), { evidenceFile: "evidence/aether-course-disposable-postconditions.json" }],
    checks: { dismissNoRequest: "verified", confirm200: "verified", persistedCancelled: "verified", journalCountUnchanged: "verified", paidBillUntouched: "verified", paidOrLinkedReturnGuards: "pending" },
    remaining: "Exercise hidden/denied Cancel states for paid bills and linked returns, plus denied roles, before certifying every transition.",
  },
  {
    id: "vendor-work-order-inherited-actions",
    control: "VendorWorkOrderActions issue/delivery/submit",
    status: "verified-scoped",
    scope: "Fresh isolated four kg single-line VWO 4, results 38–42: create, duplicate/over/repeat-issue guards, one stock-out, early/over/repeat-delivery-submit guards, pending GRN with no stock, SUBMITTED persistence, accepted 1/quarantined 3 GRN, balanced ₹240 journal, and selected VENDOR/PROJECT_ENGINEER denials. Fifty-eight DB/report checks passed.",
    sources: ["lastrivon-erp/src/components/VendorWorkOrderCard.tsx", "lastrivon-erp/src/components/VendorWorkOrderActions.tsx", "lastrivon-erp/src/server/api/vendorFlow.ts", "lastrivon-erp/src/server/api/rbac.ts"],
    locator: { component: "VendorWorkOrderActions" },
    evidence: [evidenceRef("vwo-action-audit-create"), evidenceRef("vwo-action-audit-issue"), evidenceRef("vwo-action-audit-delivery"), evidenceRef("vwo-action-audit-grn"), evidenceRef("vwo-action-audit-role-scope"), { evidenceFile: "evidence/aether-course-vendor-action-postconditions.json" }],
    checks: { inheritedRoutesResolved: "verified", fieldLevelQuantityAndRelatedDataReview: "verified-scoped", issueStockOutOnce: "verified", deliverySubmitNoStock: "verified", acceptedOnlyStockAndJournal: "verified", selectedRoleAndRepeatGuards: "verified", everyRoleAndBoundary: "pending" },
    remaining: "Review other roles, partial/multi-line and concurrent attempts, other record linkages, and fresh rejection dispositions before full certification; do not generalize this single-line chain.",
  },
  {
    id: "notification-page-offline",
    control: "Notifications page Mark one/all read",
    status: "incomplete-as-wired",
    scope: "Existing result 29: online actions persisted; offline Mark one visually cleared while server remained unread and offline Mark all made zero server changes.",
    sources: ["lastrivon-erp/src/app/(dashboard)/notifications/page.tsx", "lastrivon-erp/src/server/api/misc.ts (notifications)"],
    locator: null,
    evidence: [evidenceRef("notification-actions-offline")],
    checks: { onlinePersistence: "verified", offlineServerMutation: "verified-none", truthfulOfflineUi: "incomplete-as-wired" },
    remaining: "Keep the limitation explicit in script, captions and final media; do not convert the passing evidence-collection step into a functionality pass.",
  },
];
for (const review of controlReviews) {
  if (!review.locator) { review.inventoryEntryIds = []; continue; }
  review.inventoryEntryIds = entries.filter((entry) => {
    if (review.routeFilter && !review.routeFilter.includes(entry.source.route)) return false;
    return Object.entries(review.locator).every(([key, value]) => entry.source[key] === value);
  }).map((entry) => entry.id);
  for (const id of review.inventoryEntryIds) entries.find((entry) => entry.id === id).scopedControlReviewIds.push(review.id);
}
const authoritativeSourceKeysFor = (entry) => {
  const keys = new Set(["permissions", "scoping", "rbac"]);
  const component = entry.source.component;
  if (entry.kind === "form-action-usage") for (const key of ["validation", "documents", "masters"]) keys.add(key);
  if (component === "TopBar") keys.add("misc");
  if (["SimpleAttachmentPanel", "AttachmentPanel", "AssignmentItem", "DepartmentDelegation"].includes(component)) for (const key of ["attachments", "validation", "actions"]) keys.add(key);
  if (component === "DocActions") for (const key of ["validation", "documents", "masters", "actions"]) keys.add(key);
  if (component === "VendorWorkOrderActions" || component === "VendorWorkOrderCard") for (const key of ["vendorFlow", "actions", "validation"]) keys.add(key);
  if (["OperationTasksPanel", "OperationAssignForm"].includes(component)) for (const key of ["operationTasks", "actions"]) keys.add(key);
  return [...keys];
};
for (const entry of entries) entry.authoritativeSourceKeys = authoritativeSourceKeysFor(entry);
const controlReviewCounts = {
  total: controlReviews.length,
  verifiedScoped: controlReviews.filter((review) => review.status === "verified-scoped").length,
  verifiedWithManualGate: controlReviews.filter((review) => review.status === "verified-with-manual-gate").length,
  candidateEvidenceReviewRequired: controlReviews.filter((review) => review.status === "candidate-evidence-review-required").length,
  incompleteAsWired: controlReviews.filter((review) => review.status === "incomplete-as-wired").length,
  limitedAsWired: controlReviews.filter((review) => review.status === "limited-as-wired").length,
};
const counts = {
  componentUsages: usageEntries.length,
  formActionUsages: formEntries.length,
  totalEntries: entries.length,
  candidateEvidenceReviewRequired: entries.filter((entry) => entry.coverageStatus === "candidate-evidence-review-required").length,
  noLinkedEvidence: entries.filter((entry) => entry.coverageStatus === "no-linked-evidence").length,
  certified: entries.filter((entry) => entry.certification === "certified").length,
  incompleteAsWired: entries.filter((entry) => entry.certification === "incomplete-as-wired").length,
};
const output = {
  generatedAt: new Date().toISOString(),
  sourceInventory: "source-inventory.json",
  flowSummary: "evidence/aether-course-flow-summary.json",
  routeCoverage: "plan/route-coverage.json",
  roleMatrix: "evidence/role-matrix.source.json",
  authoritativeSources: {
    permissions: "lastrivon-erp/src/lib/permissions.ts",
    scoping: "lastrivon-erp/src/lib/scoping.ts",
    rbac: "lastrivon-erp/src/server/api/rbac.ts",
    validation: "lastrivon-erp/src/lib/validation.ts",
    attachments: "lastrivon-erp/src/server/api/attachments.ts + lastrivon-erp/src/lib/attachments.ts",
    actions: "lastrivon-erp/src/server/api/actions.ts",
    misc: "lastrivon-erp/src/server/api/misc.ts",
    vendorFlow: "lastrivon-erp/src/server/api/vendorFlow.ts",
    documents: "lastrivon-erp/src/server/api/documents.ts",
    masters: "lastrivon-erp/src/server/api/masters.ts",
    operationTasks: "lastrivon-erp/src/server/api/operationTasks.ts",
  },
  counts,
  controlReviewCounts,
  releaseReady: false,
  routeAudit: {
    sourceRouteCount: routeCoverage.sourceRouteCount,
    assignedRouteCount: routeCoverage.assignedRouteCount,
    relatedRouteReferenceCount: routeCoverage.relatedRouteReferenceCount || 0,
    realUiVisitedRouteCount: routeEvidence.realUiVisitedRouteCount,
    missingRoutes: routeEvidence.missing || [],
  },
  roleInventory: { roles: roleMatrix.roles || [], moduleCount: Object.keys(roleMatrix.modules || {}).length, modules: roleMatrix.modules || {} },
  scopedEvidence: {
    postconditions: { evidenceFile: "evidence/aether-course-disposable-postconditions.json", allPassed: postconditions.allPassed, checks: postconditions.checks.map((check) => ({ id: check.id, passed: check.passed })) },
    vendorActionPostconditions: { evidenceFile: "evidence/aether-course-vendor-action-postconditions.json", allPassed: vendorActionPostconditions.allPassed, checkCount: vendorActionPostconditions.checks.length, failed: vendorActionPostconditions.checks.filter((check) => !check.passed).map((check) => check.id) },
    printPdfs: { evidenceFile: "evidence/aether-course-print-pdf-inspection.json", fileCount: printPdfs.fileCount, allParsed: printPdfs.allParsed, allExpectedMarkersPresent: printPdfs.allExpectedMarkersPresent, nativePrintDialogAutomated: printPdfs.nativePrintDialogAutomated },
  },
  interpretation: "This is an audit index, not a release certificate. The 179 inventory entries remain not-certified by default. Scoped control reviews record only the exact source/role/data boundary actually tested; candidate-evidence-review-required still needs human inspection. no-linked-evidence is a coverage gap. releaseReady is false while any entry, guard, limitation or media gate remains open.",
  knownLimitations: [
    "Offline notification Mark one can visually clear while the server remains unread; see notification-actions-offline evidence (incomplete-as-wired).",
    "TopBar bell Mark all read has the same offline UI/server mismatch; online Mark all persisted (incomplete-as-wired).",
    "TopBar defines 15 quick actions but renders only the first eight (limited-as-wired).",
    "All four PrintBar handlers and eight parsed PDFs are verified; native print-dialog completion remains a manual gate.",
    "Back Order Edit is rejected for controlled fields; use the supported dispatch/fulfil/cancel path.",
    "GSTR-3B is a draft worksheet; e-invoice is JSON only; Tally push is optional and endpoint-dependent.",
  ],
  controlReviews,
  entries,
};
const destination = path.join(training, "evidence/aether-course-action-coverage.json");
fs.writeFileSync(destination, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify({ destination: path.relative(root, destination), counts, controlReviewCounts, routeAudit: output.routeAudit }, null, 2));
const reviewsResolved = controlReviews.every((review) => ["certified", "accepted-limitation"].includes(review.status));
const scopedEvidencePassed = postconditions.allPassed && vendorActionPostconditions.allPassed && printPdfs.allParsed && printPdfs.allExpectedMarkersPresent;
const complete = counts.certified === counts.totalEntries && counts.noLinkedEvidence === 0 && reviewsResolved && scopedEvidencePassed;
if (process.argv.includes("--require-complete") && !complete) {
  console.error("Release completeness gate failed: inventory entries, scoped reviews and known limitations still require resolution.");
  process.exitCode = 1;
}
