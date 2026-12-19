#!/usr/bin/env node
// Draft editorial assignment of every integrated flow step to the 38-module course.
// This is review input, not route/action/media certification or release approval.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const read = (relative) => JSON.parse(fs.readFileSync(path.join(root, relative), "utf8"));
const write = (relative, value) => {
  const destination = path.join(root, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, `${JSON.stringify(value, null, 2)}\n`);
};
process.env.TRAINING_USERS_JSON = JSON.stringify(["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR", "VENDOR"].map((role) => [role, `${role}@invalid.example`, "not-a-credential"]));
const { steps } = await import("./course-flow.mjs");
const course = read("training-video/plan/route-map.json");
const captions = read("training-video/scripts/course-captions.hi.DRAFT.json");
const coverage = read("training-video/evidence/recording-coverage.json");
const availability = read("training-video/evidence/artifact-availability.json");
const independentPreflight = read("training-video/evidence/independent-login-preflight-001.json");
const independentLoginPassed = independentPreflight.sourceResult?.passed === 1
  && independentPreflight.sourceResult?.failed === 0
  && independentPreflight.sourceResult?.recording === null
  && independentPreflight.recordedCoverageGranted === false;

// Primary homes are editorial review assignments. Related route references remain
// in route-map.json; a step is not duplicated merely because it is recapped later.
const moduleSteps = {
  "01": ["login", "home", "admin-again", "landing-logout", "offline-boundary"],
  "02": ["user", "numbering", "notifications", "numbering-actions", "user-grant-revoke", "notification-actions-offline", "topbar-bell-online-offline"],
  "03": ["scheduling"],
  "04": ["customer", "supplier"],
  "05": ["item-raw", "item-fg", "calculator"],
  "06": ["warehouse", "stock-entry", "stock"],
  "07": ["lead", "quotation", "quotation-convert"],
  "08": ["so-confirm", "back-orders", "backorder-so-a", "backorder-dispatch-a1", "backorder-edit-rejected", "backorder-dispatch-a2", "backorder-fulfil", "backorder-so-b", "backorder-dispatch-b", "backorder-cancel"],
  "09": ["invoice", "print", "invoice-attachment-panel"],
  "10": ["dispatch"],
  "11": ["payment"],
  "12": ["sales-return", "credit-note"],
  "13": ["po", "po-approve", "suggestions", "approvals"],
  "14": ["grn", "grn-accept", "vendor-bill", "vendor-bill-post", "vendor-bill-attachment-panel"],
  "15": ["purchase-return"],
  "16": ["bom"],
  "17": ["jobcard"],
  "18": ["pe-upload", "pe-assign", "dh-submit", "pe-review", "pe-history", "jobcard-collaboration-actions", "attachment-actions"],
  "19": ["dh-delegate", "op-submit", "dh-review", "operation-direct", "operation-assign", "operation-submit", "operation-rework", "operation-resubmit", "operation-approve", "operation-skip"],
  "20": ["issue-slip"],
  "21": ["production", "production-complete", "production-rework", "production-rework-complete"],
  "22": ["quality"],
  "23": ["jobwork", "jobwork-attachment-panel"],
  "24": ["transaction-create", "transaction-inward", "transaction-jobcard", "transaction-outward-material", "billto-request", "billto-confirm", "billto-reverse-request", "billto-reverse-cancel", "transaction-invoice", "transaction-dispatch"],
  "25": ["customer-material"],
  "26": ["vwo-create", "vwo-issue", "vendor-grn-accept", "vwo-action-audit-create", "vwo-action-audit-issue", "vwo-action-audit-grn"],
  "27": ["vendor-delivery", "vendor-scope", "vendor-dispose-rework", "vendor-dispose-return", "vendor-dispose-scrap", "vwo-action-audit-delivery", "vwo-action-audit-role-scope"],
  "28": ["journal"],
  "29": ["expense", "employee", "leave", "department"],
  "30": ["machine", "process"],
  "31": ["analytics", "projects"],
  "32": ["reports"],
  "33": ["gst", "hsn", "export-formats", "gst-remaining-actions", "hsn-actions"],
  "34": ["search", "list-route-sweep", "list-controls", "csv-exports", "all-export-controls", "topbar-create-search-shortcuts"],
  "35": ["print-pdf", "printbar-window-print"],
  "36": ["form-sweep-1", "form-sweep-2", "form-sweep-3", "form-sweep-4", "form-sweep-5", "form-sweep-6", "negative-journal", "settings-required-cancel", "vendor-bill-validation-back", "negative-payment", "negative-returns", "negative-stock"],
  "37": ["capstone-fresh-project", "capstone-production", "capstone-packing", "capstone-close-project", "capstone-manager-staff", "capstone-qc-fail-setup", "capstone-qc-fail-boundary", "capstone-manual-rework", "capstone-manual-invoice", "capstone-tally-export", "capstone-seven-roles"],
  "38": ["recover-master-ids", "details-sales", "details-operations", "details-purchase-admin"],
};

const stepById = new Map(steps.map((step) => [step.id, step]));
const coverageById = new Map(coverage.steps.map((step) => [step.id, step]));
const courseIds = course.modules.map((module) => module.id);
const mappingIds = Object.keys(moduleSteps);
const assigned = Object.values(moduleSteps).flat();
const duplicates = assigned.filter((id, index) => assigned.indexOf(id) !== index);
const unknown = assigned.filter((id) => !stepById.has(id));
const missing = steps.map((step) => step.id).filter((id) => !assigned.includes(id));
const missingModules = courseIds.filter((id) => !mappingIds.includes(id));
const unknownModules = mappingIds.filter((id) => !courseIds.includes(id));
const emptyModules = mappingIds.filter((id) => !moduleSteps[id].length);
if (course.modules.length !== 38 || duplicates.length || unknown.length || missing.length || missingModules.length || unknownModules.length || emptyModules.length || assigned.length !== steps.length) {
  throw new Error(`Invalid draft map: ${JSON.stringify({ courseModules: course.modules.length, steps: steps.length, assigned: assigned.length, duplicates, unknown, missing, missingModules, unknownModules, emptyModules })}`);
}

const generatedAt = new Date().toISOString();
const map = {
  version: 1,
  generatedAt,
  status: "DRAFT — human editorial review required",
  scope: "One primary course-module home for each integrated flow step. Related routes and recaps remain in plan/route-map.json; this assignment does not certify any route, action, recording or caption.",
  courseModuleCount: course.modules.length,
  integratedStepCount: steps.length,
  assignedStepCount: assigned.length,
  modules: course.modules.map((module) => ({ id: module.id, title: module.title, primaryStepIds: moduleSteps[module.id], primaryRoutes: module.routes || [], relatedRoutes: module.relatedRoutes || [] })),
  humanMappingApproved: false,
  releaseReady: false,
};
write("training-video/plan/step-module-map.json", map);

const matrix = {
  generatedAt,
  sessionDate: generatedAt.slice(0, 10),
  status: "DRAFT REVIEW MATRIX — no final-course coverage or approval granted",
  courseModuleCount: course.modules.length,
  integratedStepCount: steps.length,
  mappedStepCount: assigned.length,
  modulesWithPrimarySteps: course.modules.filter((module) => moduleSteps[module.id].length).length,
  captionDocumentStatus: captions.status,
  draftCaptionCount: Object.keys(captions.captions || {}).length,
  captionApproved: false,
  historicalEvidence: {
    readablePassingSteps: coverage.readablePassingRecordedSteps,
    cleanRunReadableSteps: coverage.cleanRunReadableSteps,
    currentRawMediaAvailable: availability.checks.allHistoricalCandidateVideosPresent,
    currentHistoricalCandidateVideosPresent: availability.counts.historicalCandidateVideosPresent,
    historicalCandidateVideosExpected: availability.counts.historicalCandidateVideosExpected,
    interpretation: "Historical readable/diagnostic flags are not current raw-file availability, final continuous-course coverage, visual/privacy approval or Hindi synchronization approval.",
  },
  independentPreflight: { loginPassedWithoutRecording: independentLoginPassed, recordedStepsAdded: 0, evidence: "evidence/independent-login-preflight-001.json" },
  finalContinuousCourse: { produced: false, measuredSeconds: null, minimumSeconds: 3600, everyModulePresent: false },
  humanMappingApproval: false,
  humanMediaPrivacyHindiChapterApproval: false,
  releaseReady: false,
  modules: course.modules.map((module) => ({
    id: module.id,
    title: module.title,
    primaryRoutes: module.routes || [],
    relatedRoutes: module.relatedRoutes || [],
    finalCoursePresence: "not-established",
    steps: moduleSteps[module.id].map((id) => {
      const step = stepById.get(id);
      const evidence = coverageById.get(id);
      return {
        id,
        title: step.title,
        flowLabel: step.module,
        draftHindiCaption: captions.captions[id],
        captionApproved: false,
        historicalPassingDiagnostic: evidence?.hasPassingDiagnosticEvidence === true,
        historicalPassingRecordedStep: evidence?.hasPassingRecordedStepEvidence === true,
        historicalReadablePassingMedia: evidence?.hasReadablePassingRecordedStepEvidence === true,
        historicalCleanRunReadableMedia: evidence?.hasCleanRunReadableStepEvidence === true,
        currentRawMediaVerified: false,
        newIndependentRecordedCoverage: false,
        finalCoursePresence: "not-established",
      };
    }),
  })),
};
write("training-video/evidence/module-coverage-matrix.json", matrix);
const review = [
  "# Aether ERP — 38-module Hindi course review",
  "",
  `Generated: ${generatedAt}`,
  "",
  "> **DRAFT — human review required. No final-course coverage, media/privacy/Hindi approval or release approval is granted.**",
  "",
  `- Course modules with primary steps: **${matrix.modulesWithPrimarySteps}/38**`,
  `- Integrated steps mapped exactly once: **${matrix.mappedStepCount}/152**`,
  `- Draft Hindi captions: **${matrix.draftCaptionCount}/152** — unapproved`,
  `- Historical readable passing steps: **${matrix.historicalEvidence.readablePassingSteps}/152**; clean-run readable: **${matrix.historicalEvidence.cleanRunReadableSteps}/152**`,
  `- Current historical raw candidates available: **${matrix.historicalEvidence.currentHistoricalCandidateVideosPresent}/${matrix.historicalEvidence.historicalCandidateVideosExpected}**`,
  "- New independent login preflight passed **without recording** and adds **0 recorded steps**.",
  "- Continuous final course: **not produced**; every-module presence: **not established**.",
  "",
  "Review the editorial primary-home assignment and Hindi wording. ‘Historical readable’ is only an old technical container/result flag; it is not current availability, visual/privacy approval, narration synchronization or final-course coverage. Related routes and recaps remain in `plan/route-map.json`.",
  "",
];
for (const module of matrix.modules) {
  review.push(`## Module ${module.id} — ${module.title}`, "");
  if (module.primaryRoutes.length) review.push(`Primary routes: ${module.primaryRoutes.map((route) => `\`${route}\``).join(", ")}`, "");
  if (module.relatedRoutes.length) review.push(`Related/cross-cutting routes: ${module.relatedRoutes.map((route) => `\`${route}\``).join(", ")}`, "");
  for (const step of module.steps) {
    review.push(`- [ ] **${step.id}** — ${step.title}`, `  - Hindi draft: ${step.draftHindiCaption}`, `  - Historical readable: ${step.historicalReadablePassingMedia ? "yes" : "no"}; clean-run readable: ${step.historicalCleanRunReadableMedia ? "yes" : "no"}; current raw verified: no; final-course presence: not established.`, "");
  }
}
review.push("## Explicit human gates", "", "- [ ] 38-module editorial mapping approved or corrections supplied", "- [ ] Complete Hindi narration script approved (separate from these short captions)", "- [ ] Natural Hindi voice approved for the complete series", "- [ ] Local recording privacy scope approved; credentials/cookies/original DB excluded", "- [ ] Exact private-Drive file set and privacy scope approved before any upload", "- [ ] Final rendered media, all modules, measured chapters, captions/narration sync and privacy reviewed", "", "**Release remains blocked until every applicable gate is explicitly satisfied.**", "");
fs.writeFileSync(path.join(root, "training-video/plan/module-review.md"), review.join("\n"));
console.log(JSON.stringify({ courseModules: matrix.courseModuleCount, integratedSteps: matrix.integratedStepCount, mappedSteps: matrix.mappedStepCount, modulesWithPrimarySteps: matrix.modulesWithPrimarySteps, draftCaptions: matrix.draftCaptionCount, historicalReadablePassingSteps: matrix.historicalEvidence.readablePassingSteps, historicalCleanRunReadableSteps: matrix.historicalEvidence.cleanRunReadableSteps, currentRawMediaAvailable: matrix.historicalEvidence.currentRawMediaAvailable, finalCourseEveryModulePresent: false, humanApproval: false, releaseReady: false }, null, 2));
