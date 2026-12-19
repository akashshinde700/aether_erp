#!/usr/bin/env node
// New independent full-screen course preflight/recorder. This file intentionally
// does not import or invoke any historical flow driver, result, or segment runner.
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { chromium } from "../../lastrivon-erp/node_modules/@playwright/test/index.mjs";
import { chromiumLaunchOptionsFromEnv } from "./chromium-runtime.mjs";
import { assertActivityPermission, candidateRecordingAuthorized } from "./recording-activity-permission.mjs";
import {
  sha256,
  sanitize,
  stable,
  plainRow,
  withReadOnlyDb,
  snapshotDatabase,
  assertPreflightDiff,
  assertRecordDiff,
  assertScenarioAbsent,
  startAppServer,
  ffmpegPreflight,
  verifyRecordedVideo,
} from "./independent-course-runtime.mjs";

const repository = path.resolve(import.meta.dirname, "../..");
const app = path.join(repository, "lastrivon-erp");
const ignoredRuntimeRoot = path.join(repository, "training-video/runtime");
const inside = (parent, candidate) => {
  const relative = path.relative(parent, path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative);
};
const originalDb = path.join(app, "prisma/dev.db");
const arguments_ = process.argv.slice(2);
const valueAfter = (name, fallback = "") => {
  const index = arguments_.indexOf(name);
  return index >= 0 ? arguments_[index + 1] : fallback;
};
const mode = valueAfter("--mode", "preflight");
if (!['preflight', 'record'].includes(mode)) throw new Error("Mode must be preflight or record");
const root = path.resolve(valueAfter("--root"));
const planPath = path.resolve(valueAfter("--plan", path.join(repository, "training-video/plan/independent-fullscreen-scenario-01.json")));
const evidenceDirectory = path.join(repository, "training-video/evidence");
const preflightReportPath = path.resolve(valueAfter("--preflight-report", path.join(evidenceDirectory, "independent-fullscreen-runtime-preflight-01.json")));
const reportPath = path.resolve(valueAfter("--report", mode === "preflight" ? preflightReportPath : path.join(evidenceDirectory, "independent-fullscreen-course-result-01.json")));
const videoSmokePath = path.resolve(valueAfter("--video-smoke-evidence", path.join(evidenceDirectory, "independent-video-runtime-smoke-02.json")));
const captureSmokePath = path.resolve(valueAfter("--capture-smoke-evidence", path.join(evidenceDirectory, "independent-capture-runtime-smoke-03.json")));
const overlayTransitionSmokePath = path.resolve(valueAfter("--overlay-smoke-evidence", path.join(evidenceDirectory, "independent-overlay-transition-smoke-after-05.json")));
for (const evidencePath of [videoSmokePath, captureSmokePath, overlayTransitionSmokePath]) {
  if (!evidencePath.startsWith(evidenceDirectory + path.sep)) throw new Error("Synthetic smoke evidence must be inside training-video/evidence");
}
const overlayPath = path.join(import.meta.dirname, "independent-recording-overlay.js");
const overlaySource = fs.readFileSync(overlayPath, "utf8");
const sourceFiles = {
  recorder: path.join(import.meta.dirname, "record-independent-fullscreen-course.mjs"),
  identityOverlay: overlayPath,
  courseRuntime: path.join(import.meta.dirname, "independent-course-runtime.mjs"),
  chromiumRuntime: path.join(import.meta.dirname, "chromium-runtime.mjs"),
  activityPermissionRuntime: path.join(import.meta.dirname, "recording-activity-permission.mjs"),
  planGenerator: path.join(import.meta.dirname, "generate-independent-fullscreen-successor-plan.mjs"),
  planRenderer: path.join(import.meta.dirname, "render-independent-fullscreen-plan.mjs"),
  preparationRuntime: path.join(import.meta.dirname, "prepare-independent-course-db.mjs"),
  captureSmokeRuntime: path.join(import.meta.dirname, "smoke-independent-capture-runtime.mjs"),
  overlayTransitionSmokeRuntime: path.join(import.meta.dirname, "smoke-independent-overlay-transitions.mjs"),
  identityFrameReviewRuntime: path.join(import.meta.dirname, "review-independent-fullscreen-frames.mjs"),
  videoSmokeRuntime: path.join(import.meta.dirname, "smoke-independent-video-runtime.mjs"),
  gitignore: path.join(repository, ".gitignore"),
  nextConfig: path.join(app, "next.config.ts"),
  entityForm: path.join(app, "src/components/EntityForm.tsx"),
  docForm: path.join(app, "src/components/DocForm.tsx"),
  docActions: path.join(app, "src/components/DocActions.tsx"),
  docDetail: path.join(app, "src/components/DocDetail.tsx"),
  dataTable: path.join(app, "src/components/DataTable.tsx"),
  pwaRuntime: path.join(app, "src/components/PwaRuntime.tsx"),
  sidebar: path.join(app, "src/components/Sidebar.tsx"),
  topBar: path.join(app, "src/components/TopBar.tsx"),
  ui: path.join(app, "src/components/ui.tsx"),
  globalCss: path.join(app, "src/app/globals.css"),
  format: path.join(app, "src/lib/format.ts"),
  stock: path.join(app, "src/lib/stock.ts"),
  numbering: path.join(app, "src/lib/numbering.ts"),
  auth: path.join(app, "src/lib/auth.ts"),
  scoping: path.join(app, "src/lib/scoping.ts"),
  apiRoute: path.join(app, "src/app/api/[...path]/route.ts"),
  mastersApi: path.join(app, "src/server/api/masters.ts"),
  documentsApi: path.join(app, "src/server/api/documents.ts"),
  actionsApi: path.join(app, "src/server/api/actions.ts"),
  partyNew: path.join(app, "src/app/(dashboard)/parties/new/page.tsx"),
  partyDetail: path.join(app, "src/app/(dashboard)/parties/[id]/page.tsx"),
  warehouseNew: path.join(app, "src/app/(dashboard)/warehouses/new/page.tsx"),
  warehouseList: path.join(app, "src/app/(dashboard)/warehouses/page.tsx"),
  itemNew: path.join(app, "src/app/(dashboard)/items/new/page.tsx"),
  itemDetail: path.join(app, "src/app/(dashboard)/items/[id]/page.tsx"),
  itemList: path.join(app, "src/app/(dashboard)/items/page.tsx"),
  stockEntryNew: path.join(app, "src/app/(dashboard)/stock-entries/new/page.tsx"),
  stockEntryDetail: path.join(app, "src/app/(dashboard)/stock-entries/[id]/page.tsx"),
  stockEntryList: path.join(app, "src/app/(dashboard)/stock-entries/page.tsx"),
  stockList: path.join(app, "src/app/(dashboard)/stock/page.tsx"),
};
const currentSourceHashes = () => Object.fromEntries(Object.entries(sourceFiles).map(([key, file]) => [key, sha256(file)]));
const currentChromiumRuntimeHashes = () => {
  const modulePath = path.resolve(process.env.SPARTICUZ_CHROMIUM_MODULE);
  const packagePath = path.join(path.dirname(modulePath), "../package.json");
  const binDirectory = path.join(path.dirname(modulePath), "../bin");
  const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  return {
    chromiumPackageVersion: packageJson.version,
    chromiumArchiveSha256: Object.fromEntries(["chromium.br", "fonts.tar.br", "al2023.tar.br", "swiftshader.tar.br"].map((name) => [name, sha256(path.join(binDirectory, name))])),
  };
};
const holdMs = (page, milliseconds) => page.waitForTimeout(milliseconds);
const roundMs = (value) => Math.round(value * 1000) / 1000;
let reportAllowed = false;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function writeReport(file, report) {
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
}

function adminCredential() {
  assert(process.env.TRAINING_USERS_JSON, "Disposable training-user configuration is missing");
  const users = JSON.parse(process.env.TRAINING_USERS_JSON);
  const admin = users.find((entry) => Array.isArray(entry) && entry[0] === "ADMIN");
  assert(admin && typeof admin[1] === "string" && typeof admin[2] === "string", "Disposable Admin credential is missing");
  return { email: admin[1], password: admin[2] };
}

function validateGuard() {
  // Authorize the requested mode before reading credentials, launching anything,
  // or creating reports. Missing permission never defaults to recording approval.
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  const activityPermission = assertActivityPermission(mode, plan.scope?.activityPermission);
  const rootInIgnoredRuntime = inside(ignoredRuntimeRoot, root);
  assert(root && root !== repository && (!root.startsWith(repository + path.sep) || rootInIgnoredRuntime), "Disposable root must be external or inside the explicitly approved ignored runtime");
  assert(/course|training|disposable/i.test(path.basename(root)), "Root basename must identify course/training/disposable data");
  assert(fs.existsSync(root), "Prepared disposable root does not exist");
  assert((fs.statSync(root).mode & 0o777) === 0o700, "Disposable root permissions must be 0700");
  assert(reportPath.startsWith(evidenceDirectory + path.sep), "Report must be inside training-video/evidence");
  assert(!fs.existsSync(reportPath), "Report already exists; choose a fresh root/report and never rerun a scenario");
  reportAllowed = true;
  if (mode === "preflight") assert(reportPath === preflightReportPath, "Preflight must use its bound report path");
  const configPath = path.join(root, "config/local.env");
  assert(fs.existsSync(configPath), "Prepared local config is missing");
  assert((fs.statSync(configPath).mode & 0o777) === 0o600, "Local config permissions must be 0600");
  const dbPath = path.join(root, "disposable-course.db");
  const backupPath = path.join(root, "disposable-course-backup.db");
  assert(fs.existsSync(dbPath) && fs.existsSync(backupPath), "Disposable database or backup is missing");
  assert(process.env.TRAINING_DB_PATH === dbPath, "TRAINING_DB_PATH does not match the prepared approved-local root");
  assert(process.env.DATABASE_URL === `file:${dbPath}`, "DATABASE_URL does not match the prepared disposable DB");
  assert(process.env.TRAINING_DB_BACKUP === backupPath, "Disposable backup environment mismatch");
  assert(path.resolve(process.env.TRAINING_DB_PATH) !== originalDb, "Protected original DB must never be used");
  assert(process.env.NODE_ENV === "development", "Disposable recording requires development mode");
  assert(process.env.INDEPENDENT_CLEAN_CAPTURE === "YES", "Explicit clean-capture configuration is required");
  const assetLocationAllowed = (value) => {
    if (!value || !path.isAbsolute(value)) return false;
    const resolved = path.resolve(value);
    const withinRepository = resolved === repository || resolved.startsWith(repository + path.sep);
    return !withinRepository || inside(ignoredRuntimeRoot, resolved);
  };
  assert(assetLocationAllowed(process.env.FONTCONFIG_PATH), "Chromium fontconfig must be external or inside the approved ignored runtime");
  assert(assetLocationAllowed(process.env.CAPTURE_RUPEE_FONT) && fs.existsSync(process.env.CAPTURE_RUPEE_FONT), "Approved-local rupee-capable font is required");
  assert(process.env.JWT_SECRET?.length >= 32, "Disposable JWT secret is missing");
  assert(assetLocationAllowed(process.env.SPARTICUZ_CHROMIUM_MODULE) && fs.existsSync(process.env.SPARTICUZ_CHROMIUM_MODULE), "Approved-local Chromium module is missing");
  assert(process.env.SPARTICUZ_USE_BUNDLED_LIBS === "YES", "Bundled AL2023 libraries must be enabled");
  assert(assetLocationAllowed(process.env.FFMPEG_BINARY) && fs.existsSync(process.env.FFMPEG_BINARY), "Approved-local FFmpeg binary is missing");
  assert(assetLocationAllowed(process.env.TMPDIR) && fs.existsSync(process.env.TMPDIR), "Approved-local Chromium TMPDIR is required");
  const playwrightRegistry = process.env.PLAYWRIGHT_BROWSERS_PATH;
  assert(assetLocationAllowed(playwrightRegistry), "Approved-local Playwright registry is required for video muxing");
  const runtimeAssetPaths = Object.fromEntries(Object.entries({
    fontConfig: process.env.FONTCONFIG_PATH,
    rupeeFont: process.env.CAPTURE_RUPEE_FONT,
    chromiumModule: process.env.SPARTICUZ_CHROMIUM_MODULE,
    ffmpeg: process.env.FFMPEG_BINARY,
    tmpdir: process.env.TMPDIR,
    playwrightRegistry,
  }).map(([key, value]) => [key, path.resolve(value)]));
  const chromiumRuntimeHashes = currentChromiumRuntimeHashes();
  const playwrightCorePackage = JSON.parse(fs.readFileSync(path.join(app, "node_modules/playwright-core/package.json"), "utf8"));
  const browsersJson = JSON.parse(fs.readFileSync(path.join(app, "node_modules/playwright-core/browsers.json"), "utf8"));
  const ffmpegRevision = browsersJson.browsers.find((browser) => browser.name === "ffmpeg")?.revision;
  assert(ffmpegRevision, "Playwright FFmpeg revision is missing");
  const registryFfmpeg = path.join(playwrightRegistry, `ffmpeg-${ffmpegRevision}`, "ffmpeg-linux");
  assert(fs.existsSync(registryFfmpeg), "Playwright registry FFmpeg is missing");
  assert(fs.realpathSync(registryFfmpeg) === fs.realpathSync(process.env.FFMPEG_BINARY), "Playwright registry FFmpeg must resolve to the pinned approved-local binary");
  const videoSmoke = JSON.parse(fs.readFileSync(videoSmokePath, "utf8"));
  assert(videoSmoke.status === "passed" && videoSmoke.syntheticContent === true && videoSmoke.erpData === false && videoSmoke.credentialsOrCookies === false && videoSmoke.candidateMedia === false, "Synthetic video runtime smoke has not passed");
  assert(videoSmoke.playwrightVersion === playwrightCorePackage.version, "Playwright version changed since video smoke");
  assert(String(videoSmoke.playwrightFfmpegRevision) === String(ffmpegRevision), "Playwright FFmpeg revision changed since video smoke");
  assert(videoSmoke.ffmpegSha256 === sha256(process.env.FFMPEG_BINARY), "FFmpeg binary changed since video smoke");
  assert(videoSmoke.smokeScriptSha256 === sha256(sourceFiles.videoSmokeRuntime), "Video smoke evidence was not produced by the bound smoke script");
  const captureSmoke = JSON.parse(fs.readFileSync(captureSmokePath, "utf8"));
  assert(captureSmoke.status === "passed" && captureSmoke.automatedRuntimeSmokePassed === true, "Synthetic capture runtime smoke has not passed");
  assert(captureSmoke.syntheticContent === true && captureSmoke.erpData === false && captureSmoke.credentialsOrCookies === false && captureSmoke.candidateMedia === false, "Capture smoke is not synthetic-only");
  assert(captureSmoke.playwrightVersion === playwrightCorePackage.version && String(captureSmoke.playwrightFfmpegRevision) === String(ffmpegRevision), "Playwright changed since capture smoke");
  assert(captureSmoke.ffmpegSha256 === sha256(process.env.FFMPEG_BINARY), "FFmpeg changed since capture smoke");
  assert(captureSmoke.smokeScriptSha256 === sha256(sourceFiles.captureSmokeRuntime), "Capture smoke evidence was not produced by the bound smoke script");
  assert(captureSmoke.rupeeFont?.sha256 === sha256(process.env.CAPTURE_RUPEE_FONT), "Rupee font changed since capture smoke");
  assert(captureSmoke.rupeeFont?.fontConfigPath === process.env.FONTCONFIG_PATH, "Fontconfig changed since capture smoke");
  assert(captureSmoke.rupeeFont?.fontConfigSha256 === sha256(path.join(process.env.FONTCONFIG_PATH, "fonts.conf")), "Fontconfig content changed since capture smoke");
  assert(captureSmoke.rupeeGlyphProof === true && captureSmoke.textPreserved === true && captureSmoke.installDismissPreference === "1", "Capture smoke lacks glyph/privacy-preference proof");
  assert(captureSmoke.video?.width === 1920 && captureSmoke.video?.height === 1080 && captureSmoke.video?.fullDecodePassed === true, "Capture smoke lacks full-HD video proof");
  const overlayTransitionSmoke = JSON.parse(fs.readFileSync(overlayTransitionSmokePath, "utf8"));
  assert(overlayTransitionSmoke.status === "passed" && overlayTransitionSmoke.automatedRuntimeSmokePassed === true && overlayTransitionSmoke.failures.length === 0, "Synthetic overlay transition smoke has not passed");
  assert(overlayTransitionSmoke.syntheticContent === true && overlayTransitionSmoke.erpData === false && overlayTransitionSmoke.credentialsOrCookies === false && overlayTransitionSmoke.candidateMedia === false, "Overlay transition smoke is not synthetic-only");
  assert(overlayTransitionSmoke.playwrightVersion === playwrightCorePackage.version && String(overlayTransitionSmoke.playwrightFfmpegRevision) === String(ffmpegRevision), "Playwright changed since overlay transition smoke");
  assert(overlayTransitionSmoke.ffmpegSha256 === sha256(process.env.FFMPEG_BINARY), "FFmpeg changed since overlay transition smoke");
  assert(overlayTransitionSmoke.smokeScriptSha256 === sha256(sourceFiles.overlayTransitionSmokeRuntime), "Overlay smoke evidence was not produced by the bound smoke script");
  assert(overlayTransitionSmoke.overlay?.fileLabel === path.basename(overlayPath) && overlayTransitionSmoke.overlay?.sha256 === sha256(overlayPath), "Overlay changed since its synthetic transition smoke");
  assert(overlayTransitionSmoke.initialSettledProblems?.length === 0 && overlayTransitionSmoke.reinsertedSettledProblems?.length === 0, "Overlay smoke has settled-state failures");
  assert(overlayTransitionSmoke.transientAbsence?.animationFrameSamples >= 30 && overlayTransitionSmoke.transientAbsence?.observedSampleWindowMs >= 2500 && overlayTransitionSmoke.transientAbsence?.problemCount === 0 && overlayTransitionSmoke.transientAbsence?.masksRetainedThroughoutAbsence === true, "Overlay smoke did not prove transient mask retention");
  assert(overlayTransitionSmoke.privacyCssReinstalled === true && overlayTransitionSmoke.originalTargetsHiddenAfterCssRemoval === true && overlayTransitionSmoke.privacyCssRemoval?.styleCount === 1, "Overlay smoke did not prove privacy-CSS persistence");
  assert(overlayTransitionSmoke.video?.width === 1920 && overlayTransitionSmoke.video?.height === 1080 && overlayTransitionSmoke.video?.fullDecodePassed === true, "Overlay smoke lacks full-HD video proof");
  for (const smoke of [videoSmoke, captureSmoke, overlayTransitionSmoke]) {
    assert(smoke.chromiumPackageVersion === chromiumRuntimeHashes.chromiumPackageVersion && stable(smoke.chromiumArchiveSha256) === stable(chromiumRuntimeHashes.chromiumArchiveSha256), "Chromium package/archives changed since synthetic smoke");
    assert(smoke.courseRuntimeSha256 === sha256(sourceFiles.courseRuntime) && smoke.chromiumRuntimeSha256 === sha256(sourceFiles.chromiumRuntime), "Smoke evidence is not bound to the current runtime helpers");
  }
  const base = new URL(process.env.BASE_URL);
  assert(base.hostname === "127.0.0.1" && base.protocol === "http:", "BASE_URL must be explicit loopback HTTP");
  adminCredential();

  const planSha256 = sha256(planPath);
  assert(plan.plannedPreflightEvidence === path.relative(repository, preflightReportPath), "Preflight report path is not bound to the frozen plan");
  const scopePath = path.resolve(repository, plan.authorizationEvidence);
  const preparationPath = path.resolve(repository, plan.preparationEvidence);
  const activityDecisionPath = path.resolve(repository, plan.scope.activityDecisionEvidence ?? "");
  assert(scopePath.startsWith(evidenceDirectory + path.sep) && preparationPath.startsWith(evidenceDirectory + path.sep) && activityDecisionPath.startsWith(evidenceDirectory + path.sep), "Scope, activity-decision and preparation evidence must stay in training-video/evidence");
  assert(plan.authorizationEvidenceSha256 === sha256(scopePath) && plan.preparationEvidenceSha256 === sha256(preparationPath), "Plan is not bound to the exact scope/preparation evidence content");
  assert(plan.scope.activityDecisionEvidenceSha256 === sha256(activityDecisionPath), "Plan is not bound to the exact activity-decision evidence");
  assert(plan.capture.videoRuntimeSmokeEvidence === path.relative(repository, videoSmokePath) && plan.capture.captureRuntimeSmokeEvidence === path.relative(repository, captureSmokePath) && plan.capture.overlayTransitionSmokeEvidence === path.relative(repository, overlayTransitionSmokePath), "Plan is not bound to the required synthetic runtime smoke evidence");
  assert(plan.capture.videoRuntimeSmokeSha256 === sha256(videoSmokePath) && plan.capture.captureRuntimeSmokeSha256 === sha256(captureSmokePath) && plan.capture.overlayTransitionSmokeSha256 === sha256(overlayTransitionSmokePath), "Plan is not bound to the exact synthetic smoke evidence content");
  assert((plan.videoRuntimeSmokeEvidence ?? plan.capture.videoRuntimeSmokeEvidence) === plan.capture.videoRuntimeSmokeEvidence && (plan.captureRuntimeSmokeEvidence ?? plan.capture.captureRuntimeSmokeEvidence) === plan.capture.captureRuntimeSmokeEvidence && (plan.overlayTransitionSmokeEvidence ?? plan.capture.overlayTransitionSmokeEvidence) === plan.capture.overlayTransitionSmokeEvidence, "Duplicate plan smoke references are inconsistent");
  const scope = JSON.parse(fs.readFileSync(scopePath, "utf8"));
  const preparation = JSON.parse(fs.readFileSync(preparationPath, "utf8"));
  const activityDecision = JSON.parse(fs.readFileSync(activityDecisionPath, "utf8"));
  assert(scope.explicitUserDecisions.independentLocalRecordingPrivacy === "approved", "Independent local recording is not authorized");
  assert(scope.explicitUserDecisions.fullScreen === "required-by-user", "Full-screen requirement is missing");
  assert(scope.explicitUserDecisions.formsFilledCompletely === "required-by-user", "Complete-form requirement is missing");
  assert(scope.explicitUserDecisions.explanationRequired === "required-by-user", "Explanation requirement is missing");
  assert(scope.recordingScope.historicalDriversResultsSegmentsOrCompletedMutationsMayBeRerun === false, "Historical rerun prohibition is missing");
  assert(scope.recordingScope.originalFixtureMayBeMutated === false && scope.recordingScope.freshDisposableDbStateAndOutputRequired === true && scope.recordingScope.credentialCookieAndSessionStateExclusionRequired === true, "Disposable/privacy scope guards are incomplete");
  const rawMediaStorage = scope.recordingScope.rawMediaStorage;
  assert(["external-local-only", "git-ignored-workspace-local-only"].includes(rawMediaStorage), "Unsupported raw-media storage scope");
  if (rawMediaStorage === "git-ignored-workspace-local-only") {
    assert(rootInIgnoredRuntime, "Ignored-runtime scope requires its root under training-video/runtime");
    assert(plan.scope.disposableRoot === path.relative(repository, root), "Plan is not bound to this exact ignored-runtime disposable root");
    assert(scope.storageAuthorization?.userDelegatedChoice === true && scope.storageAuthorization?.gitIgnored === true && scope.storageAuthorization?.rawMediaStorage === rawMediaStorage, "Ignored-runtime storage authorization is incomplete");
    assert(fs.readFileSync(path.join(repository, ".gitignore"), "utf8").split(/\r?\n/).includes("/training-video/runtime/"), "Raw-media runtime must remain Git-ignored");
    assert(Object.values(runtimeAssetPaths).every((file) => inside(ignoredRuntimeRoot, file)), "Ignored-runtime scope requires all recording tools/assets inside that runtime");
  } else {
    assert(!rootInIgnoredRuntime, "External-local scope cannot use the workspace runtime");
    assert(Object.values(runtimeAssetPaths).every((file) => file !== repository && !file.startsWith(repository + path.sep)), "External-local scope requires tools/assets outside Git");
  }
  assert(videoSmoke.rawStorage === rawMediaStorage && captureSmoke.rawStorage === rawMediaStorage && overlayTransitionSmoke.rawStorage === rawMediaStorage, "Synthetic smoke storage scope does not match the candidate scope");
  for (const smoke of [videoSmoke, captureSmoke, overlayTransitionSmoke]) {
    assert(smoke.storageAuthorization?.evidence === path.relative(repository, scopePath) && smoke.storageAuthorization?.sha256 === sha256(scopePath), "Synthetic smoke is not bound to the candidate storage authorization");
  }
  assert(scope.explicitUserDecisions.driveUpload === "not-approved" && scope.explicitUserDecisions.publicSharing === "not-approved", "Drive/public sharing must remain unapproved");
  assert(plan.approvals.candidateIndependentLocalRecording === candidateRecordingAuthorized(activityPermission) && plan.approvals.release === false, "Plan approval flags do not match its activity permission");
  assert(activityDecision.successorScenarioId === plan.scenarioId && activityDecision.successorActivity?.permission === activityPermission, "Activity decision does not match this scenario and permission");
  assert(activityDecision.successorActivity?.recordingAllowed === candidateRecordingAuthorized(activityPermission), "Activity decision recording flag is inconsistent");
  assert(activityDecision.successorActivity?.formSubmissionAllowed === candidateRecordingAuthorized(activityPermission) && activityDecision.successorActivity?.driveUploadAllowed === false && activityDecision.successorActivity?.publicSharingAllowed === false, "Activity decision exceeds the authorized boundary");
  if (activityPermission === "preflight-only") assert(activityDecision.successorActivity?.freshRootAndFrozenPlanAllowed === true && activityDecision.successorActivity?.onePreflightAllowed === true && activityDecision.successorActivity?.narrationOrReleaseAllowed === false, "Preflight-only decision evidence is incomplete");
  assert(plan.scope.rawMediaStorage === rawMediaStorage, "Plan and scope storage decisions differ");
  assert(plan.capture.timingMode === "measured-post-production-output-frames" && plan.capture.actionOffsets === "diagnostic-only", "Measured post-production timing boundary is missing");
  const confirmation = plan.capture.confirmationExplanation;
  assert(confirmation?.approach === "labeled-post-production-explanation" && confirmation?.nativeDialogVisuallyCaptured === false && confirmation?.nativeConfirmationEventAndMessageEvidenceRetained === true && confirmation?.httpAndDatabaseEvidenceRetained === true && confirmation?.claimNativeDialogFootage === false && confirmation?.applicationBehaviorChanged === false, "Labeled confirmation-explanation boundary is missing");
  assert(activityDecision.delegatedConfirmationDecision?.selectedByAgentUnderUserDelegation === "labeled-explanation" && activityDecision.delegatedConfirmationDecision?.nativeDialogVisuallyCaptured === false && activityDecision.timingDecision?.actionOffsetsAreFrameAccurate === false, "Activity decision does not preserve confirmation/timing limits");
  assert(plan.capture.viewportWidth === 1920 && plan.capture.viewportHeight === 1080, "Plan viewport must be 1920x1080");
  assert(plan.capture.videoWidth === 1920 && plan.capture.videoHeight === 1080, "Plan video must be 1920x1080");
  assert(plan.capture.fullViewportRealUi && plan.capture.cleanCandidate, "Clean full-viewport capture is required");
  assert(plan.capture.nextDevIndicators === false && plan.capture.pwaInstallDismissed === true && plan.capture.hydrationSafeIdentityMasks === true && plan.capture.privacyCssFromDocumentStart === true && plan.capture.privacyCssPersistent === true && plan.capture.opaqueIdentityMasks === true && plan.capture.transientIdentityMaskRetention === true, "Clean-capture runtime requirements are not explicit");
  assert(plan.capture.syntheticDetailLedgerSemantics === true && plan.capture.numericTolerance === 1e-9, "Synthetic detail/ledger semantics and numeric tolerance are not explicit");
  assert(!plan.capture.draftCaptionBurnIn && !plan.capture.recordedNarration && !plan.capture.zoomOverlay, "Draft captions, narration and zoom are forbidden in clean capture");
  const expectedSubmitEndpoints = { party: "/api/parties", warehouse: "/api/warehouses", item: "/api/items", opening: "/api/stock-entries", adjustment: "/api/stock-entries" };
  assert(stable(plan.submitEndpoints) === stable(expectedSubmitEndpoints), "Plan submit endpoints do not match the source-verified routes");
  assert(stable(plan.verificationViews.find((view) => view.id === "opening-ledger")?.expectedRowOrder) === stable(["opening"]), "Opening ledger order is not explicit");
  assert(stable(plan.verificationViews.find((view) => view.id === "final-ledger")?.expectedRowOrder) === stable(["adjustment", "opening"]), "Final ledger must explicitly expect adjustment then opening for date DESC, id DESC");
  assert(plan.forms.reduce((count, form) => count + form.fields.length, 0) === 42, "Plan must contain exactly 42 explicitly reviewed data controls");
  assert(preparation.status === "prepared" && preparation.originalFixture.unchanged === true, "Preparation evidence is not valid");
  assert(preparation.recordingStarted === false && preparation.serverStarted === false, "Preparation evidence already records activity");
  assert(preparation.scenarioId === plan.scenarioId && preparation.disposableRoot === plan.scope.disposableRoot, "Preparation is not bound to this scenario and root");
  assert(preparation.activityDecision?.evidence === path.relative(repository, activityDecisionPath) && preparation.activityDecision?.sha256 === sha256(activityDecisionPath) && preparation.activityDecision?.permission === activityPermission, "Preparation is not bound to the current activity decision");
  assert(preparation.seededDisposableSha256 === plan.scope.preparedDisposableSha256, "Prepared disposable hash does not match plan");
  if (rawMediaStorage === "git-ignored-workspace-local-only") {
    assert(preparation.storageAuthorization?.rawMediaStorage === rawMediaStorage && preparation.storageAuthorization?.gitIgnored === true && preparation.storageAuthorization?.sha256 === sha256(scopePath), "Preparation is not bound to the ignored-runtime storage authorization");
  }
  const sourceHashes = currentSourceHashes();
  assert(plan.generation?.generatorSha256 === sourceHashes.planGenerator && plan.generation?.rendererSha256 === sourceHashes.planRenderer && plan.generation?.writeOnce === true, "Plan generator/renderer provenance is not bound to the current scripts");
  const originalHashBefore = sha256(originalDb);
  assert(originalHashBefore === plan.scope.originalFixtureSha256, "Protected original DB hash mismatch");
  assert(sha256(backupPath) === plan.scope.preparedDisposableSha256, "Disposable backup hash mismatch");
  assertScenarioAbsent(dbPath, plan);
  const baselineSnapshot = snapshotDatabase(dbPath);
  const backupSnapshot = snapshotDatabase(backupPath);
  let preflightEvidence = null;
  if (mode === "preflight") {
    assert(sha256(dbPath) === plan.scope.preparedDisposableSha256, "Preflight requires the untouched freshly seeded DB");
  } else {
    preflightEvidence = JSON.parse(fs.readFileSync(preflightReportPath, "utf8"));
    assert(preflightEvidence.status === "passed", "Runtime preflight has not passed");
    assert(preflightEvidence.planSha256 === planSha256, "Plan changed after runtime preflight");
    assert(preflightEvidence.scopeSha256 === sha256(scopePath), "Scope changed after runtime preflight");
    assert(preflightEvidence.preparationSha256 === sha256(preparationPath), "Preparation evidence changed after preflight");
    assert(preflightEvidence.postDatabaseSha256 === sha256(dbPath), "Disposable DB changed since runtime preflight");
    assert(preflightEvidence.recordingStarted === false && preflightEvidence.rawMediaCreated === false, "Preflight already created recording activity");
    assert(preflightEvidence.videoRuntimeSmoke?.passed === true && preflightEvidence.videoRuntimeSmoke?.evidenceSha256 === sha256(videoSmokePath), "Preflight is not bound to the passing synthetic video smoke");
    assert(preflightEvidence.captureRuntimeSmoke?.passed === true && preflightEvidence.captureRuntimeSmoke?.evidenceSha256 === sha256(captureSmokePath), "Preflight is not bound to the passing synthetic capture smoke");
    assert(preflightEvidence.overlayTransitionSmoke?.passed === true && preflightEvidence.overlayTransitionSmoke?.evidenceSha256 === sha256(overlayTransitionSmokePath) && preflightEvidence.overlayTransitionSmoke?.overlaySha256 === sha256(overlayPath), "Preflight is not bound to the passing synthetic overlay transition smoke");
    assert(preflightEvidence.syntheticSemantics?.passed === true && preflightEvidence.syntheticSemantics?.syntheticContent === true && preflightEvidence.syntheticSemantics?.erpData === false && preflightEvidence.syntheticSemantics?.reversedOrderRejected === true && Object.values(preflightEvidence.syntheticSemantics?.numericToleranceChecks ?? {}).every(Boolean), "Preflight lacks passing synthetic detail/ledger/tolerance semantics");
    assert(stable(preflightEvidence.sourceHashes) === stable(sourceHashes), "Recorder, overlay or app source changed after runtime preflight");
    assertPreflightDiff(backupSnapshot, baselineSnapshot);
  }
  // Strip all historical driver controls from this process as well as the child server.
  for (const key of Object.keys(process.env)) if (key.startsWith("FLOW_")) delete process.env[key];
  delete process.env.ALLOW_MUTATING_DIAGNOSTIC;
  delete process.env.MAX_STEPS;
  return {
    plan,
    planSha256,
    scopeSha256: sha256(scopePath),
    preparationSha256: sha256(preparationPath),
    sourceHashes,
    rawMediaStorage,
    activityPermission,
    rootInIgnoredRuntime,
    dbPath,
    backupPath,
    originalHashBefore,
    baselineSnapshot,
    preflightEvidence,
    ffmpegVersion: ffmpegPreflight(process.env.FFMPEG_BINARY),
    videoSmoke: {
      ...videoSmoke,
      evidence: path.relative(repository, videoSmokePath),
      evidenceSha256: sha256(videoSmokePath),
    },
    captureSmoke: {
      ...captureSmoke,
      evidence: path.relative(repository, captureSmokePath),
      evidenceSha256: sha256(captureSmokePath),
    },
    overlayTransitionSmoke: {
      ...overlayTransitionSmoke,
      evidence: path.relative(repository, overlayTransitionSmokePath),
      evidenceSha256: sha256(overlayTransitionSmokePath),
    },
  };
}

async function authenticateBeforeFirstPage(context, origin) {
  const admin = adminCredential();
  // No page exists yet, so no login page or credential entry can enter the video.
  // Playwright's context request shares its in-memory cookie store with later pages.
  const response = await context.request.post(`${origin}/api/auth/login`, {
    headers: { origin },
    data: { email: admin.email, password: admin.password },
  });
  assert(response.status() === 200, `Disposable authentication failed with HTTP ${response.status()}`);
  // Deliberately do not read/log the response user object or any cookie value.
  return { method: "local-api-before-first-page", httpStatus: response.status(), loginPageCreated: false, responseBodyRead: false, cookieValuesAccessed: false, storageStateExported: false };
}

async function makePage(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(60000);
  await page.addInitScript({ content: overlaySource });
  const errors = { pageErrors: [], consoleErrors: [], serverErrors: [], unexpectedDialogs: [], dialogs: [] };
  page.on("pageerror", (error) => errors.pageErrors.push(sanitize(error.message).slice(0, 500)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.consoleErrors.push(sanitize(message.text()).slice(0, 1000));
  });
  page.on("response", (response) => {
    if (response.status() >= 500) {
      let pathname = "unknown";
      try { pathname = new URL(response.url()).pathname; } catch { /* ignored */ }
      errors.serverErrors.push({ status: response.status(), pathname });
    }
  });
  return { page, errors };
}

async function configureCleanCaptureContext(context) {
  await context.addInitScript(() => {
    try { localStorage.setItem("lastrivon:install-dismissed", "1"); } catch { /* storage can be unavailable on non-app origins */ }
  });
}

async function assertCleanCaptureRuntime(page) {
  await holdMs(page, 150);
  const state = await page.evaluate(() => {
    const portals = [...document.querySelectorAll("nextjs-portal")];
    const badges = portals.flatMap((portal, portalIndex) => [...(portal.shadowRoot?.querySelectorAll("[data-next-badge]") ?? [])].map((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const visible = rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0;
      return { portalIndex, visible, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, display: style.display, visibility: style.visibility, opacity: style.opacity, text: element.textContent?.trim().replace(/\s+/g, " ").slice(0, 160) ?? "" };
    }));
    const openOverlays = portals.flatMap((portal, portalIndex) => [...(portal.shadowRoot?.querySelectorAll("dialog[open]") ?? [])].map((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { portalIndex, visible: rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 };
    })).filter((overlay) => overlay.visible);
    return {
      nextDevPortals: portals.length,
      nextDevBadges: badges,
      visibleNextDevBadges: badges.filter((badge) => badge.visible),
      openOverlays,
      installButtons: document.querySelectorAll("button[aria-label='Install Lastrivon ERP'], button[aria-label='Hide the install button']").length,
      installHelpText: document.body.innerText.includes("Install help"),
      installDismissPreference: localStorage.getItem("lastrivon:install-dismissed"),
      mutatedReactOwnedMasks: document.querySelectorAll("[data-independent-session-mask]:not([data-independent-training-overlay]), .independent-session-mask").length,
    };
  });
  assert(state.visibleNextDevBadges.length === 0 && state.openOverlays.length === 0, `Visible Next development tooling in clean capture: ${stable({ badges: state.visibleNextDevBadges, overlays: state.openOverlays })}`);
  assert(state.installButtons === 0 && !state.installHelpText && state.installDismissPreference === "1", "PWA install UI is not dismissed by its own preference");
  assert(state.mutatedReactOwnedMasks === 0, "Overlay mutated a React-owned identity node");
  return state;
}

async function assertPrivacyOverlay(page) {
  await page.waitForFunction(() => {
    const masks = [...document.querySelectorAll("[data-independent-training-overlay][data-independent-session-mask]")];
    return masks.length === 3 && masks.every((mask) => getComputedStyle(mask).display !== "none");
  });
  const masks = await page.locator("[data-independent-training-overlay][data-independent-session-mask]").evaluateAll((elements) => {
    const divisions = [...document.querySelectorAll("div")];
    const topBarName = divisions.find((element) => element.classList.contains("text-xs") && element.classList.contains("font-semibold") && element.classList.contains("leading-4") && element.classList.contains("text-slate-800") && element.parentElement?.classList.contains("text-right"));
    const sidebarFooter = document.querySelector("aside .shrink-0.border-t");
    const targets = {
      "topbar-name": topBarName,
      "sidebar-name": sidebarFooter?.querySelector(":scope > div.font-medium.text-slate-200"),
      "sidebar-email": sidebarFooter?.querySelector(":scope > div.truncate.text-slate-500"),
    };
    return elements.map((element) => {
      const key = element.getAttribute("data-independent-mask-target");
      const target = targets[key];
      const rect = element.getBoundingClientRect();
      const targetRect = target?.getBoundingClientRect();
      const style = getComputedStyle(element);
      const slashAlpha = style.backgroundColor.match(/\/\s*([\d.]+)(%)?\s*\)?\s*$/);
      const rgbaAlpha = style.backgroundColor.match(/^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([\d.]+)\s*\)$/);
      const backgroundAlpha = slashAlpha ? Number(slashAlpha[1]) / (slashAlpha[2] ? 100 : 1) : rgbaAlpha ? Number(rgbaAlpha[1]) : 1;
      return {
        key,
        label: element.getAttribute("data-independent-session-mask"),
        display: style.display,
        pointerEvents: style.pointerEvents,
        backgroundColor: style.backgroundColor,
        backgroundAlpha,
        targetHiddenByDocumentStartCss: Boolean(target && getComputedStyle(target).visibility === "hidden"),
        targetUntouched: Boolean(target && !target.hasAttribute("data-independent-session-mask") && !target.classList.contains("independent-session-mask")),
        coversTarget: Boolean(targetRect && rect.left <= targetRect.left && rect.top <= targetRect.top && rect.right >= targetRect.right && rect.bottom >= targetRect.bottom),
      };
    });
  });
  assert(masks.filter((mask) => mask.label === "Training Admin").length === 2, "Expected two visual session-name masks");
  assert(masks.filter((mask) => mask.label === "Credential hidden").length === 1, "Expected one visual credential-email mask");
  assert(masks.every((mask) => mask.display !== "none" && mask.pointerEvents === "none" && mask.backgroundAlpha >= 0.999 && mask.targetHiddenByDocumentStartCss && mask.targetUntouched && mask.coversTarget), "A session-identity mask is translucent, leaves the original paintable, mutates React DOM, or does not cover its target");
  const cleanCapture = await assertCleanCaptureRuntime(page);
  const overlay = await page.evaluate(() => ({
    cursor: document.querySelectorAll("#independent-training-cursor").length,
    highlight: document.querySelectorAll("#independent-training-highlight").length,
    forbidden: document.querySelectorAll("#training-caption, #training-zoom, #independent-training-caption, #independent-training-zoom").length,
    privacyCss: document.querySelectorAll("#independent-privacy-css[data-independent-training-overlay='privacy-css']").length,
    cursorDisplay: getComputedStyle(document.querySelector("#independent-training-cursor")).display,
  }));
  assert(overlay.privacyCss === 1, "Document-start privacy CSS is missing");
  assert(overlay.cursor === 1 && overlay.highlight === 1, "Minimal cursor/highlight overlay is missing");
  assert(overlay.forbidden === 0, "Caption or zoom overlay is forbidden in this clean candidate");
  return { sessionMaskCount: masks.length, masks, reactOwnedDomUntouched: true, cleanCapture, ...overlay };
}

async function assertRupeeGlyphRuntime(page, label) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    await cdp.send("DOM.getDocument", { depth: -1 });
    const expression = `(() => { const span = [...document.querySelectorAll("main form label > span")].find((element) => element.textContent?.trim() === ${JSON.stringify(label)}); return span?.firstChild ?? null; })()`;
    const evaluated = await cdp.send("Runtime.evaluate", { expression });
    assert(evaluated.result.subtype === "node" && evaluated.result.objectId, `Rupee label text node missing: ${label}`);
    const { nodeId } = await cdp.send("DOM.requestNode", { objectId: evaluated.result.objectId });
    const result = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    const fonts = result.fonts;
    const rupeeGlyphs = fonts.filter((font) => font.familyName === "DejaVu Sans" && font.postScriptName === "DejaVuSans").reduce((sum, font) => sum + font.glyphCount, 0);
    const totalGlyphs = fonts.reduce((sum, font) => sum + font.glyphCount, 0);
    assert(rupeeGlyphs === 1 && totalGlyphs === Array.from(label).length, `Rupee glyph is not visibly backed by the pinned fallback font: ${label}`);
    return { label, textPreserved: true, rupeeGlyphs, totalGlyphs, fonts };
  } finally {
    await cdp.detach();
  }
}

async function gotoPage(page, origin, route, heading) {
  const response = await page.goto(`${origin}${route}`, { waitUntil: "domcontentloaded" });
  assert(response && response.status() === 200, `GET ${route} did not return HTTP 200`);
  await page.locator("main").waitFor();
  if (heading) {
    await page.locator("main h1").filter({ hasText: heading }).first().waitFor();
    const actual = (await page.locator("main h1").first().innerText()).trim();
    assert(actual === heading, `Heading mismatch at ${route}: ${actual}`);
  }
  await holdMs(page, 300);
  assert(new URL(page.url()).pathname !== "/login", `Unexpected login redirect at ${route}`);
  const privacy = await assertPrivacyOverlay(page);
  return { route, httpStatus: response.status(), heading: heading ?? null, privacy };
}

async function wrappedControl(page, label) {
  const labels = page.locator("main form label");
  const matches = [];
  for (let index = 0; index < await labels.count(); index += 1) {
    const candidate = labels.nth(index);
    const span = candidate.locator(":scope > span").first();
    if (!await span.count()) continue;
    const text = ((await span.innerText()) ?? "").trim();
    if (text === label) matches.push(index);
  }
  assert(matches.length === 1, `Expected one wrapped form label ${label}; found ${matches.length}`);
  const control = labels.nth(matches[0]).locator("input, select, textarea").first();
  assert(await control.count() === 1, `Expected one control for ${label}`);
  return control;
}

async function controlForField(page, field) {
  if (field.kind === "line-select" || field.kind === "line-number") {
    const row = page.locator("main form tbody tr").nth(field.line - 1);
    assert(await row.count() === 1, `Missing stock line ${field.line}`);
    const control = field.kind === "line-select" ? row.locator("select").first() : row.locator('input[type="number"]').first();
    assert(await control.count() === 1, `Missing line control ${field.label}`);
    return control;
  }
  return wrappedControl(page, field.label);
}

async function inventoryForm(page, form) {
  const heading = ["opening", "adjustment"].includes(form.id) ? "New Stock Entry" : form.title;
  await page.locator("main h1").filter({ hasText: heading }).first().waitFor();
  assert((await page.locator("main h1").first().innerText()).trim() === heading, `Form heading mismatch for ${form.id}`);
  await page.locator("main form").first().waitFor();
  const privacy = await assertPrivacyOverlay(page);
  const expectedHeaderLabels = form.fields.filter((field) => !field.kind.startsWith("line-")).map((field) => field.label);
  const actualHeaderLabels = await page.locator("main form label").evaluateAll((labels) => labels.map((label) => label.querySelector(":scope > span")?.textContent?.trim()).filter(Boolean));
  assert(stable(actualHeaderLabels) === stable(expectedHeaderLabels), `Header label inventory mismatch for ${form.id}: ${stable(actualHeaderLabels)}`);
  const expectedLineLabels = form.fields.filter((field) => field.kind.startsWith("line-")).map((field) => field.label);
  const actualLineLabels = (await page.locator("main form thead th").allTextContents()).map((text) => text.trim()).filter(Boolean);
  assert(stable(actualLineLabels) === stable(expectedLineLabels), `Line label inventory mismatch for ${form.id}: ${stable(actualLineLabels)}`);
  const actualControlCount = await page.locator("main form input, main form select, main form textarea").count();
  assert(actualControlCount === form.fields.length, `Control count mismatch for ${form.id}: ${actualControlCount} instead of ${form.fields.length}`);
  const fields = [];
  for (const field of form.fields) {
    const control = await controlForField(page, field);
    assert(await control.count() === 1, `Non-unique control for ${form.id}/${field.key}`);
    assert(await control.isVisible(), `Control is not visible for ${form.id}/${field.key}`);
    assert(await control.isEnabled(), `Control is not enabled for ${form.id}/${field.key}`);
    fields.push({ key: field.key, label: field.label, kind: field.kind, uniqueLocator: true, visible: true, enabled: true });
  }
  const rupeeGlyphChecks = [];
  for (const label of new Set(form.fields.map((field) => field.label).filter((label) => label.includes("₹")))) {
    rupeeGlyphChecks.push(await assertRupeeGlyphRuntime(page, label));
  }
  const submit = page.locator("main form button[type='submit']").first();
  assert(await submit.count() === 1 && await submit.isVisible(), `Submit control missing for ${form.id}`);
  assert((await submit.innerText()).trim() === form.submitLabel, `Submit label mismatch for ${form.id}`);
  return {
    id: form.id,
    route: form.route,
    heading,
    expectedControlCount: form.fields.length,
    actualControlCount,
    headerLabelsMatch: true,
    lineLabelsMatch: true,
    allFieldLocatorsUnique: true,
    submitLabel: form.submitLabel,
    submitVisible: true,
    fields,
    privacy,
    rupeeGlyphChecks,
    dynamicNewRecordOptionsDeferredUntilCreation: ["opening", "adjustment"].includes(form.id),
    filled: false,
    submitted: false,
  };
}

async function inventoryListStructures(page, origin) {
  const reports = [];
  for (const route of ["/parties", "/warehouses", "/stock-entries"]) {
    const headings = { "/parties": "Customers & Suppliers", "/warehouses": "Warehouses", "/stock-entries": "Stock Entries" };
    const navigation = await gotoPage(page, origin, route, headings[route]);
    const searchCount = await page.getByPlaceholder("Search…", { exact: true }).count();
    assert(searchCount === 1, `Expected one list search at ${route}`);
    reports.push({ ...navigation, searchCount, optionalExportReason: "CSV export is outside this scenario and is not clicked" });
  }
  const items = await gotoPage(page, origin, "/items", "Items");
  const filterLabels = await page.locator("main select").evaluateAll((selects) => selects.map((select) => select.options[0]?.textContent?.trim()).filter(Boolean));
  assert(stable(filterLabels) === stable(["Material: all", "Size: all", "Type: all"]), `Item filter inventory mismatch: ${stable(filterLabels)}`);
  assert(await page.getByPlaceholder("Search…", { exact: true }).count() === 1, "Item search is missing");
  reports.push({ ...items, searchCount: 1, filterLabels, newItemOptionsDeferredUntilCreation: true });
  const stock = await gotoPage(page, origin, "/stock", "Stock Ledger");
  assert(await page.getByLabel("Item", { exact: true }).count() === 1, "Stock ledger Item filter is missing");
  assert(await page.getByLabel("Warehouse", { exact: true }).count() === 1, "Stock ledger Warehouse filter is missing");
  assert(await page.getByRole("button", { name: "Apply", exact: true }).count() === 1, "Stock ledger Apply button is missing");
  reports.push({ ...stock, itemFilter: true, warehouseFilter: true, apply: true, newRecordOptionsDeferredUntilCreation: true });
  return reports;
}

function timelineOffset(session) {
  return roundMs(performance.now() - session.videoOrigin);
}

function beginAction(session, action) {
  return { action, startOffsetMs: timelineOffset(session) };
}

function endAction(session, token, details = {}) {
  const endOffsetMs = timelineOffset(session);
  const entry = {
    sequence: session.timeline.length + 1,
    action: token.action,
    startOffsetMs: token.startOffsetMs,
    endOffsetMs,
    durationMs: roundMs(endOffsetMs - token.startOffsetMs),
    ...details,
  };
  session.timeline.push(entry);
  return entry;
}

async function moveMouse(session, locator) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert(box && box.width > 0 && box.height > 0, "Cannot move to an invisible control");
  await session.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
  await holdMs(session.page, 140);
  return box;
}

async function assertUnobscured(locator) {
  const state = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const top = document.elementFromPoint(x, y);
    return {
      insideViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      hitTarget: top === element || element.contains(top) || top?.contains(element) || false,
    };
  });
  assert(state.insideViewport && state.hitTarget, "Control is outside the viewport or obscured at its center");
  return state;
}

async function readControl(control) {
  const value = await control.inputValue();
  const selectedLabel = await control.evaluate((element) => element.tagName === "SELECT"
    ? element.options[element.selectedIndex]?.textContent?.trim() ?? ""
    : null);
  return { value, selectedLabel };
}

function assertFieldValue(field, state) {
  assert(String(state.value).length > 0, `Control ${field.key} is blank after explicit input`);
  if (field.kind === "select" || field.kind === "line-select") {
    assert(state.selectedLabel === field.optionLabel, `Selected label mismatch for ${field.key}: ${state.selectedLabel}`);
    if (field.value !== null) assert(state.value === String(field.value), `Selected value mismatch for ${field.key}`);
  } else {
    assert(state.value === String(field.value), `Value mismatch for ${field.key}: ${state.value}`);
  }
}

async function fillField(session, form, field) {
  const token = beginAction(session, `field:${form.id}:${field.key}`);
  const control = await controlForField(session.page, field);
  await control.scrollIntoViewIfNeeded();
  assert(await control.isVisible() && await control.isEnabled(), `Field ${form.id}/${field.key} is not visible and enabled`);
  const before = await readControl(control);
  await moveMouse(session, control);
  await assertUnobscured(control);
  if (field.kind === "select" || field.kind === "line-select") {
    await control.selectOption({ label: field.optionLabel });
  } else if (field.kind === "date") {
    await control.click();
    await control.fill(String(field.value));
  } else {
    await control.click();
    await control.fill("");
    await control.pressSequentially(String(field.value), { delay: 18 });
  }
  const after = await readControl(control);
  assertFieldValue(field, after);
  await assertUnobscured(control);
  await holdMs(session.page, 180);
  const entry = endAction(session, token, {
    formId: form.id,
    fieldKey: field.key,
    label: field.label,
    kind: field.kind,
    before,
    after,
    visibleAtAction: true,
    unobscuredAtAction: true,
    exactValueAsserted: true,
    passed: true,
  });
  session.fieldEvidence[form.id] ??= [];
  session.fieldEvidence[form.id].push(entry);
  return entry;
}

function screenshotEvidence(file, fileLabel) {
  const stat = fs.statSync(file);
  return {
    fileLabel,
    sha256: sha256(file),
    bytes: stat.size,
    deviceId: stat.dev,
    inode: stat.ino,
    modifiedAt: stat.mtime.toISOString(),
    changedAt: stat.ctime.toISOString(),
    provenanceLimit: "Immediate file metadata supports recapture lineage but does not alone prove independent origin",
  };
}

async function reviewForm(session, form) {
  const token = beginAction(session, `review:${form.id}`);
  const actualControlCount = await session.page.locator("main form input, main form select, main form textarea").count();
  assert(actualControlCount === form.fields.length, `Pre-submit control count changed for ${form.id}`);
  const emptyControls = [];
  for (const field of form.fields) {
    const control = await controlForField(session.page, field);
    const state = await readControl(control);
    if (!String(state.value).length) emptyControls.push(field.key);
    assertFieldValue(field, state);
  }
  assert(emptyControls.length === 0, `Blank controls remain in ${form.id}: ${emptyControls.join(", ")}`);
  await session.page.locator("main.dashboard-main").evaluate((element) => element.scrollTo({ top: 0, behavior: "instant" }));
  await session.page.mouse.move(0, 0);
  await holdMs(session.page, 400);
  const screenshotBase = path.join(session.screenshotDir, `${form.id}-filled-top.png`);
  await session.page.screenshot({ path: screenshotBase, fullPage: false });
  const topScreenshot = `${form.id}-filled-top.png`;
  const topScreenshotEvidence = screenshotEvidence(screenshotBase, topScreenshot);
  session.screenshots.push(topScreenshot);
  session.screenshotEvidence.push(topScreenshotEvidence);
  const metrics = await session.page.locator("main.dashboard-main").evaluate((element) => ({ scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, scrollTop: element.scrollTop }));
  let bottomScreenshot = null;
  let bottomScreenshotEvidence = null;
  if (metrics.scrollHeight > metrics.clientHeight + 20) {
    await session.page.locator("main.dashboard-main").evaluate((element) => element.scrollTo({ top: element.scrollHeight, behavior: "instant" }));
    await holdMs(session.page, 400);
    bottomScreenshot = `${form.id}-filled-bottom.png`;
    const bottomScreenshotPath = path.join(session.screenshotDir, bottomScreenshot);
    await session.page.screenshot({ path: bottomScreenshotPath, fullPage: false });
    bottomScreenshotEvidence = screenshotEvidence(bottomScreenshotPath, bottomScreenshot);
    session.screenshots.push(bottomScreenshot);
    session.screenshotEvidence.push(bottomScreenshotEvidence);
    await session.page.locator("main.dashboard-main").evaluate((element) => element.scrollTo({ top: 0, behavior: "instant" }));
    await holdMs(session.page, 300);
  }
  const entry = endAction(session, token, {
    formId: form.id,
    preSubmitAllFieldsMatch: true,
    preSubmitControlCount: actualControlCount,
    emptyControls,
    scrollMetrics: metrics,
    topScreenshot,
    topScreenshotEvidence,
    bottomScreenshot,
    bottomScreenshotEvidence,
    screenshotsLocalOnly: true,
  });
  session.formReviews[form.id] = entry;
  return entry;
}

async function waitForPathContent(session) {
  const currentPath = new URL(session.page.url()).pathname;
  const headings = {
    "/parties": "Customers & Suppliers",
    "/parties/new": "New Party",
    "/warehouses": "Warehouses",
    "/warehouses/new": "New Warehouse",
    "/items": "Items",
    "/items/new": "New Item",
    "/stock-entries": "Stock Entries",
    "/stock-entries/new": "New Stock Entry",
    "/stock": "Stock Ledger",
  };
  if (headings[currentPath]) {
    const heading = headings[currentPath];
    await session.page.locator("main h1").filter({ hasText: heading }).first().waitFor();
    assert((await session.page.locator("main h1").first().innerText()).trim() === heading, `Heading did not settle at ${currentPath}`);
    return;
  }
  if (/^\/parties\/\d+$/.test(currentPath)) {
    await session.page.locator("main h1").filter({ hasText: session.plan.values.party.name }).first().waitFor();
    return;
  }
  if (/^\/items\/\d+$/.test(currentPath)) {
    await session.page.locator("main h1").filter({ hasText: `${session.plan.values.item.code} · ${session.plan.values.item.name}` }).first().waitFor();
    return;
  }
  if (/^\/stock-entries\/\d+$/.test(currentPath)) {
    await session.page.locator("main h1").filter({ hasText: /^Stock Entry SE-/ }).first().waitFor();
  }
}

async function submitForm(session, form) {
  const token = beginAction(session, `submit:${form.id}`);
  const endpoint = session.plan.submitEndpoints[form.id];
  assert(endpoint, `No source-verified submit endpoint for ${form.id}`);
  const responsePromise = session.page.waitForResponse((response) => {
    if (response.request().method() !== "POST") return false;
    try { return new URL(response.url()).pathname === endpoint; } catch { return false; }
  });
  const submit = session.page.locator("main form button[type='submit']").first();
  await moveMouse(session, submit);
  await submit.click();
  const response = await responsePromise;
  assert(response.status() === 200, `Submit ${form.id} returned HTTP ${response.status()}`);
  const data = await response.json();
  const id = Number(data.id ?? data.doc?.id);
  assert(Number.isSafeInteger(id) && id > 0, `Submit ${form.id} did not return a valid new ID`);
  await session.page.waitForURL((url) => ["opening", "adjustment"].includes(form.id)
    ? url.pathname === `/stock-entries/${id}`
    : url.pathname === form.successRoute);
  await session.page.locator("main").waitFor();
  await waitForPathContent(session);
  await holdMs(session.page, 550);
  await assertPrivacyOverlay(session.page);
  const entry = endAction(session, token, {
    formId: form.id,
    httpStatus: response.status(),
    createdId: id,
    hsnPendingApproval: Boolean(data.hsnPendingApproval),
    finalPath: new URL(session.page.url()).pathname,
  });
  return { id, data, entry };
}

async function clickNavigation(session, locator, expectedPath, action) {
  const token = beginAction(session, action);
  assert(await locator.count() === 1, `Expected one navigation control for ${action}`);
  await moveMouse(session, locator);
  await locator.click();
  await session.page.waitForURL((url) => expectedPath instanceof RegExp ? expectedPath.test(url.pathname) : url.pathname === expectedPath);
  await session.page.locator("main").waitFor();
  await waitForPathContent(session);
  await holdMs(session.page, 400);
  await assertPrivacyOverlay(session.page);
  return endAction(session, token, { finalPath: new URL(session.page.url()).pathname });
}

async function clickMainLink(session, label, expectedPath) {
  return clickNavigation(session, session.page.locator("main").getByRole("link", { name: label, exact: true }), expectedPath, `main-link:${label}`);
}

async function clickSidebar(session, label, expectedPath) {
  return clickNavigation(session, session.page.locator("aside:visible").getByRole("link", { name: label, exact: true }), expectedPath, `sidebar:${label}`);
}

async function searchList(session, value) {
  const token = beginAction(session, "list-search");
  const search = session.page.getByPlaceholder("Search…", { exact: true });
  assert(await search.count() === 1, "Expected one list search control");
  const before = await search.inputValue();
  await moveMouse(session, search);
  await search.click();
  await search.fill("");
  await search.pressSequentially(value, { delay: 12 });
  assert(await search.inputValue() === value, "List search value mismatch");
  await holdMs(session.page, 300);
  return { search, entry: endAction(session, token, { before, after: value, exactValueAsserted: true }) };
}

async function filterSelectByAllLabel(session, label, optionLabel) {
  const token = beginAction(session, `list-filter:${label}`);
  const selects = session.page.locator("main select");
  const matches = [];
  for (let index = 0; index < await selects.count(); index += 1) {
    const first = await selects.nth(index).locator("option").first().innerText();
    if (first.trim() === `${label}: all`) matches.push(index);
  }
  assert(matches.length === 1, `Expected one ${label} list filter`);
  const select = selects.nth(matches[0]);
  const before = await readControl(select);
  await moveMouse(session, select);
  await select.selectOption({ label: optionLabel });
  const after = await readControl(select);
  assert(after.selectedLabel === optionLabel, `${label} filter selection mismatch`);
  await holdMs(session.page, 250);
  return endAction(session, token, { label, before, after, exactSelectionAsserted: true });
}

async function applyItemFilters(session) {
  await searchList(session, session.plan.values.item.code);
  await filterSelectByAllLabel(session, "Material", session.plan.values.item.metal);
  await filterSelectByAllLabel(session, "Size", session.plan.values.item.size);
  await filterSelectByAllLabel(session, "Type", "finished");
  const row = session.page.locator("main tbody tr").filter({ hasText: session.plan.values.item.code });
  await row.waitFor();
  assert(await row.count() === 1, "Item filters did not isolate exactly one new row");
  return row;
}

async function detailValue(page, label) {
  const terms = page.locator("main dt");
  const matches = [];
  for (let index = 0; index < await terms.count(); index += 1) {
    if (((await terms.nth(index).textContent()) ?? "").trim() === label) matches.push(index);
  }
  assert(matches.length === 1, `Expected one detail term ${label}`);
  return (await terms.nth(matches[0]).locator("..").locator("dd").first().innerText()).trim();
}

function numericText(value) {
  return Number(String(value).replace(/[^0-9.-]/g, ""));
}

const NUMERIC_TOLERANCE = 1e-9;
function numericMatches(actual, expected) {
  const a = typeof actual === "number" ? actual : numericText(actual);
  const e = typeof expected === "number" ? expected : Number(expected);
  if (!Number.isFinite(a) || !Number.isFinite(e)) return false;
  return Math.abs(a - e) <= NUMERIC_TOLERANCE * Math.max(1, Math.abs(a), Math.abs(e));
}

function recordCheck(session, name, condition, evidence = null) {
  assert(condition, `Verification failed: ${name}`);
  const check = { name, passed: true, evidence };
  session.checks.push(check);
  return check;
}

async function assertDetailValue(session, label, expected, numeric = false) {
  const actual = await detailValue(session.page, label);
  const matches = numeric ? numericMatches(actual, expected) : actual === String(expected);
  return recordCheck(session, `detail:${label}`, matches, { expected, actual });
}

function formById(session, id) {
  const form = session.plan.forms.find((candidate) => candidate.id === id);
  assert(form, `Unknown plan form ${id}`);
  return form;
}

async function verifyPartyRecord(session, id) {
  const form = formById(session, "party");
  const row = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT * FROM Party WHERE id = ?').get(id));
  recordCheck(session, "db:party:exists", Boolean(row), { id });
  for (const field of form.fields) {
    const actual = row[field.key];
    const matches = ["number", "date"].includes(field.kind)
      ? numericMatches(actual, field.value)
      : actual === field.value;
    recordCheck(session, `db:party:${field.key}`, matches, { expected: field.value, actual: plainRow({ value: actual }).value });
  }
  recordCheck(session, "db:party:auto-code", typeof row.code === "string" && row.code.length > 0, { code: row.code });
  const duplicate = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT COUNT(*) AS count FROM Party WHERE code = ?').get(row.code));
  recordCheck(session, "db:party:unique-code", Number(duplicate.count) === 1, { count: Number(duplicate.count) });
  return plainRow(row);
}

async function verifyPartyDetail(session, id) {
  const values = session.plan.values.party;
  await assertDetailValue(session, "Type", values.type);
  await assertDetailValue(session, "GSTIN", values.gstin);
  await assertDetailValue(session, "MSEB consumer no.", values.msebNo);
  await assertDetailValue(session, "State code", values.stateCode);
  await assertDetailValue(session, "Credit limit", values.creditLimit, true);
  await assertDetailValue(session, "Credit days", values.creditDays);
  await assertDetailValue(session, "Email", values.email);
  await assertDetailValue(session, "Phone", values.phone);
  await assertDetailValue(session, "City", values.city);
  const row = await verifyPartyRecord(session, id);
  recordCheck(session, "party:address-pincode-db-coverage", row.addressLine === values.addressLine && row.pincode === values.pincode, {
    reason: "The detail grid does not display addressLine or pincode; both are verified in the read-only row",
    addressLine: row.addressLine,
    pincode: row.pincode,
  });
  return row;
}

async function verifyWarehouse(session, id, expectedStock, expectedMovements) {
  await searchList(session, session.plan.values.warehouse.code);
  const rowLocator = session.page.locator("main tbody tr").filter({ hasText: session.plan.values.warehouse.code });
  await rowLocator.waitFor();
  assert(await rowLocator.count() === 1, "Warehouse search did not isolate one row");
  const cells = (await rowLocator.locator("td").allTextContents()).map((text) => text.trim());
  recordCheck(session, "warehouse:list-code-name", cells[0] === session.plan.values.warehouse.code && cells[1] === session.plan.values.warehouse.name, { cells });
  recordCheck(session, "warehouse:list-stock", numericMatches(cells[2], expectedStock), { expected: expectedStock, actual: cells[2] });
  recordCheck(session, "warehouse:list-movements", numericMatches(cells[3], expectedMovements), { expected: expectedMovements, actual: cells[3] });
  const row = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT * FROM Warehouse WHERE id = ?').get(id));
  recordCheck(session, "db:warehouse:exists", Boolean(row), { id });
  recordCheck(session, "db:warehouse:code", row.code === session.plan.values.warehouse.code, { actual: row.code });
  recordCheck(session, "db:warehouse:name", row.name === session.plan.values.warehouse.name, { actual: row.name });
  return { row: plainRow(row), uiCells: cells };
}

async function verifyItem(session, id, expectedStock, expectedMovements) {
  const form = formById(session, "item");
  const values = session.plan.values.item;
  const row = withReadOnlyDb(session.dbPath, (db) => db.prepare(`
    SELECT i.*, c.name AS categoryName, u.code AS uomCode, u.name AS uomName
    FROM Item i
    LEFT JOIN ItemCategory c ON c.id = i.categoryId
    LEFT JOIN Uom u ON u.id = i.uomId
    WHERE i.id = ?
  `).get(id));
  recordCheck(session, "db:item:exists", Boolean(row), { id });
  for (const field of form.fields) {
    if (field.key === "categoryId") {
      recordCheck(session, "db:item:category", row.categoryName === values.category, { expected: values.category, actual: row.categoryName, categoryId: row.categoryId });
    } else if (field.key === "uomId") {
      recordCheck(session, "db:item:uom", row.uomCode === "PCS" && row.uomName === "Pieces" && field.optionLabel === "PCS — Pieces", { expected: field.optionLabel, actual: `${row.uomCode} — ${row.uomName}`, uomId: row.uomId });
    } else if (field.key === "hsnUrgency") {
      const task = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT COUNT(*) AS count FROM HsnTask WHERE itemId = ?').get(id));
      recordCheck(session, "item:hsn-urgency-conditional-behavior", Number(task.count) === 0, {
        reason: "HSN urgency is not an Item column; admin direct-HSN creation must not open an approval task",
        hsnTaskCount: Number(task.count),
        explicitlySelected: field.optionLabel,
      });
    } else {
      const actual = row[field.key];
      const matches = field.kind === "number" ? numericMatches(actual, field.value) : actual === field.value;
      recordCheck(session, `db:item:${field.key}`, matches, { expected: field.value, actual: plainRow({ value: actual }).value });
    }
  }
  const rates = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT * FROM ItemRateHistory WHERE itemId = ? ORDER BY id DESC').all(id)).map(plainRow);
  recordCheck(session, "item:create-rate-history", rates.length === 1 && rates[0].source === "CREATE" && numericMatches(rates[0].purchaseRate, values.purchaseRate) && numericMatches(rates[0].saleRate, values.saleRate), { rates });
  const stock = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(qtyIn - qtyOut), 0) AS balance FROM StockLedger WHERE itemId = ?').get(id));
  recordCheck(session, "item:db-stock", Number(stock.count) === expectedMovements && numericMatches(stock.balance, expectedStock), { expectedStock, expectedMovements, actualStock: Number(stock.balance), actualMovements: Number(stock.count) });
  await assertDetailValue(session, "Type", values.type);
  await assertDetailValue(session, "Category", values.category);
  await assertDetailValue(session, "UOM", "PCS");
  await assertDetailValue(session, "HSN", values.hsnCode);
  await assertDetailValue(session, "GST %", values.gstRate);
  await assertDetailValue(session, "Purchase rate", values.purchaseRate, true);
  await assertDetailValue(session, "Sale rate", values.saleRate, true);
  await assertDetailValue(session, "Min stock", values.minStock, true);
  await assertDetailValue(session, "Weight/pc", values.weightKg, true);
  await assertDetailValue(session, "Metal", values.metal);
  await assertDetailValue(session, "Size", values.size);
  await assertDetailValue(session, "Current stock", expectedStock, true);
  await assertDetailValue(session, "Shape", values.shape);
  const mainText = await session.page.locator("main").innerText();
  recordCheck(session, "item:description-visible", mainText.includes(values.description), { description: values.description });
  recordCheck(session, "item:create-rate-history-visible", mainText.includes("CREATE"), { source: "CREATE" });
  return { item: plainRow(row), rates, stock: { balance: Number(stock.balance), movements: Number(stock.count) } };
}

async function verifyStockDetail(session, form, id, expectedStatus) {
  const token = beginAction(session, `verify:${form.id}:${expectedStatus}`);
  const values = session.plan.values[form.id];
  await session.page.locator("main h1").filter({ hasText: /^Stock Entry SE-/ }).first().waitFor();
  const heading = (await session.page.locator("main h1").first().innerText()).trim();
  const number = heading.replace(/^Stock Entry\s+/, "");
  recordCheck(session, `${form.id}:system-number`, heading === `Stock Entry ${number}` && /^SE-\d{2}-\d{5}$/.test(number), { heading, number });
  const actualStatus = await detailValue(session.page, "Status");
  recordCheck(session, `${form.id}:detail-status`, actualStatus.toLowerCase() === expectedStatus.toLowerCase(), { expected: expectedStatus, actual: actualStatus });
  const typeValue = form.fields.find((field) => field.key === "type").value;
  const actualType = await detailValue(session.page, "Type");
  recordCheck(session, `${form.id}:detail-type`, actualType.toLowerCase() === typeValue.toLowerCase(), { expected: typeValue, actual: actualType });
  await assertDetailValue(session, "Warehouse", session.plan.values.warehouse.name);
  const dateText = await detailValue(session.page, "Date");
  recordCheck(session, `${form.id}:detail-date-present`, dateText.length > 0, { actual: dateText, explicitPlanDate: session.plan.values.stockDate });
  const mainText = await session.page.locator("main").innerText();
  recordCheck(session, `${form.id}:notes-visible`, mainText.includes(values.notes), { notes: values.notes });
  recordCheck(session, `${form.id}:item-visible`, mainText.includes(session.plan.values.item.code) && mainText.includes(session.plan.values.item.name), { item: session.plan.values.item.code });
  const lineLocator = session.page.locator("main table tbody tr");
  assert(await lineLocator.count() === 1, `${form.id} should show exactly one line`);
  const cells = (await lineLocator.locator("td").allTextContents()).map((text) => text.trim());
  recordCheck(session, `${form.id}:line-item`, cells[0].includes(session.plan.values.item.code) && cells[0].includes(session.plan.values.item.name), { actual: cells[0] });
  recordCheck(session, `${form.id}:line-quantity`, numericMatches(cells[1], values.qty), { expected: Number(values.qty), actual: cells[1] });
  recordCheck(session, `${form.id}:quantity-only-rate`, cells[2] === "-", { actual: cells[2], reason: "This stock form has no rate column; money total is not a valuation" });
  const entry = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT * FROM StockEntry WHERE id = ?').get(id));
  const lines = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT * FROM StockEntryLine WHERE stockEntryId = ?').all(id)).map(plainRow);
  recordCheck(session, `${form.id}:db-entry`, Boolean(entry) && entry.warehouseId === session.ids.warehouseId && entry.type === typeValue && entry.status === expectedStatus && entry.notes === values.notes && String(entry.date).startsWith(session.plan.values.stockDate), {
    id,
    warehouseId: entry?.warehouseId,
    type: entry?.type,
    status: entry?.status,
    date: entry?.date,
    notes: entry?.notes,
  });
  recordCheck(session, `${form.id}:db-line`, lines.length === 1 && lines[0].itemId === session.ids.itemId && numericMatches(lines[0].qty, values.qty), { lines });
  const ledger = withReadOnlyDb(session.dbPath, (db) => db.prepare('SELECT * FROM StockLedger WHERE itemId = ? AND warehouseId = ? ORDER BY id').all(session.ids.itemId, session.ids.warehouseId)).map(plainRow);
  const expectedCount = form.id === "opening" ? (expectedStatus === "POSTED" ? 1 : 0) : (expectedStatus === "POSTED" ? 2 : 1);
  const expectedBalance = form.id === "opening" ? (expectedStatus === "POSTED" ? 40 : 0) : (expectedStatus === "POSTED" ? 35 : 40);
  const balance = ledger.reduce((sum, row) => sum + Number(row.qtyIn) - Number(row.qtyOut), 0);
  recordCheck(session, `${form.id}:ledger-count-${expectedStatus}`, ledger.length === expectedCount, { expected: expectedCount, actual: ledger.length, ledger });
  recordCheck(session, `${form.id}:ledger-balance-${expectedStatus}`, numericMatches(balance, expectedBalance), { expected: expectedBalance, actual: balance });
  const result = { number, entry: plainRow(entry), lines, ledger, balance, status: expectedStatus };
  endAction(session, token, { formId: form.id, documentNumber: number, status: expectedStatus, ledgerCount: ledger.length, balance });
  return result;
}

async function postStock(session, form, id, number) {
  const token = beginAction(session, `post:${form.id}`);
  const expectedMessage = `Post ${number}? Movements write to the stock ledger.`;
  session.expectedDialogMessage = expectedMessage;
  const responsePromise = session.page.waitForResponse((response) => {
    if (response.request().method() !== "POST") return false;
    try { return new URL(response.url()).pathname === `/api/stock-entries/${id}/post`; } catch { return false; }
  });
  try {
    const button = session.page.getByRole("button", { name: "Post to ledger", exact: true });
    assert(await button.count() === 1 && await button.isVisible(), `Post button is not visible for ${form.id}`);
    await moveMouse(session, button);
    await button.click();
    const response = await responsePromise;
    assert(response.status() === 200, `Post ${form.id} returned HTTP ${response.status()}`);
    await session.page.waitForFunction(() => {
      const term = [...document.querySelectorAll("main dt")].find((element) => element.textContent?.trim() === "Status");
      return term?.parentElement?.querySelector("dd")?.textContent?.trim().toLowerCase() === "posted";
    });
    await button.waitFor({ state: "hidden" });
  } finally {
    session.expectedDialogMessage = null;
  }
  const confirmation = session.errors.dialogs.find((dialog) => dialog.message === expectedMessage);
  recordCheck(session, `${form.id}:exact-confirmation`, Boolean(confirmation), { message: expectedMessage, nativeDialogVisuallyCaptured: false });
  return endAction(session, token, { formId: form.id, documentNumber: number, httpStatus: 200, confirmationMessage: expectedMessage, nativeDialogVisuallyCaptured: false });
}

async function applyStockFilters(session, viewId) {
  const token = beginAction(session, viewId);
  const controls = [
    { label: "Item", optionLabel: `${session.plan.values.item.code} · ${session.plan.values.item.name}`, key: "itemId" },
    { label: "Warehouse", optionLabel: session.plan.values.warehouse.name, key: "warehouseId" },
  ];
  const evidence = [];
  for (const item of controls) {
    const select = session.page.getByLabel(item.label, { exact: true });
    assert(await select.count() === 1, `Missing stock filter ${item.label}`);
    const before = await readControl(select);
    await moveMouse(session, select);
    await select.selectOption({ label: item.optionLabel });
    const after = await readControl(select);
    assert(after.selectedLabel === item.optionLabel && after.value.length > 0, `Stock filter ${item.label} was not selected`);
    evidence.push({ label: item.label, before, after });
  }
  const apply = session.page.getByRole("button", { name: "Apply", exact: true });
  await moveMouse(session, apply);
  await apply.click();
  await session.page.waitForURL((url) => url.pathname === "/stock" && url.searchParams.get("itemId") === String(session.ids.itemId) && url.searchParams.get("warehouseId") === String(session.ids.warehouseId));
  await session.page.locator("main").waitFor();
  await waitForPathContent(session);
  await holdMs(session.page, 450);
  await assertPrivacyOverlay(session.page);
  session.verificationControls.push({ viewId, controls: evidence, applyClicked: true });
  return endAction(session, token, { viewId, itemId: session.ids.itemId, warehouseId: session.ids.warehouseId, applyClicked: true });
}

async function verifyLedger(session, expected) {
  const rows = session.page.locator("main tbody tr");
  assert(await rows.count() === expected.length, `Ledger should show ${expected.length} rows`);
  const actualRefs = (await rows.locator("td:nth-child(4)").allTextContents()).map((text) => text.trim());
  const expectedRefs = expected.map((row) => row.number);
  recordCheck(session, "ledger:exact-row-order", stable(actualRefs) === stable(expectedRefs), { expected: expectedRefs, actual: actualRefs, sourceOrder: "date DESC, id DESC" });
  const evidence = [];
  for (let index = 0; index < expected.length; index += 1) {
    const expectedRow = expected[index];
    const row = rows.nth(index);
    const cells = (await row.locator("td").allTextContents()).map((text) => text.trim());
    recordCheck(session, `ledger:${expectedRow.number}:item-warehouse`, cells[1].includes(session.plan.values.item.code) && cells[2] === session.plan.values.warehouse.name, { cells });
    recordCheck(session, `ledger:${expectedRow.number}:ref-type`, cells[3] === expectedRow.number && cells[4].toLowerCase() === expectedRow.type.toLowerCase(), { cells });
    recordCheck(session, `ledger:${expectedRow.number}:qty-in`, numericMatches(cells[5], expectedRow.qtyIn), { expected: expectedRow.qtyIn, actual: cells[5] });
    recordCheck(session, `ledger:${expectedRow.number}:qty-out`, numericMatches(cells[6], expectedRow.qtyOut), { expected: expectedRow.qtyOut, actual: cells[6] });
    recordCheck(session, `ledger:${expectedRow.number}:balance`, numericMatches(cells[7], expectedRow.balance), { expected: expectedRow.balance, actual: cells[7] });
    evidence.push({ rowIndex: index, number: expectedRow.number, cells });
  }
  return evidence;
}

async function assertSyntheticDetailAndLedgerSemantics(context) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(sanitize(error.message).slice(0, 500)));
  page.on("console", (message) => { if (message.type() === "error") errors.push(sanitize(message.text()).slice(0, 500)); });
  try {
    await page.route("https://detail-ledger-semantics.invalid/", (route) => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>Synthetic semantics</title></head><body><main>
        <dl>
          <div><dt style="text-transform:uppercase">Type</dt><dd>BOTH</dd></div>
          <div><dt style="text-transform:uppercase">MSEB consumer no.</dt><dd>TRAINING-000000</dd></div>
        </dl>
        <table><tbody>
          <tr><td>18 Dec 2026</td><td>SYNTH-ITEM · Synthetic item</td><td>Synthetic Warehouse</td><td>SE-26-00002</td><td>ADJUSTMENT</td><td></td><td>5</td><td>35</td></tr>
          <tr><td>18 Dec 2026</td><td>SYNTH-ITEM · Synthetic item</td><td>Synthetic Warehouse</td><td>SE-26-00001</td><td>OPENING</td><td>40</td><td></td><td>40</td></tr>
        </tbody></table>
      </main></body></html>`,
    }));
    await page.goto("https://detail-ledger-semantics.invalid/", { waitUntil: "domcontentloaded" });
    const renderedLabels = await page.locator("main dt").allInnerTexts();
    const sourceLabels = await page.locator("main dt").allTextContents();
    assert(stable(renderedLabels) === stable(["TYPE", "MSEB CONSUMER NO."]) && stable(sourceLabels) === stable(["Type", "MSEB consumer no."]), "Synthetic uppercase-label fixture did not exercise the failure mode");
    const detailValues = { Type: await detailValue(page, "Type"), "MSEB consumer no.": await detailValue(page, "MSEB consumer no.") };
    assert(stable(detailValues) === stable({ Type: "BOTH", "MSEB consumer no.": "TRAINING-000000" }), "DOM textContent detail-label matching failed");
    const semanticSession = { page, plan: { values: { item: { code: "SYNTH-ITEM" }, warehouse: { name: "Synthetic Warehouse" } } }, checks: [] };
    const adjustment = { number: "SE-26-00002", type: "ADJUSTMENT", qtyIn: 0, qtyOut: 5, balance: 35 };
    const opening = { number: "SE-26-00001", type: "OPENING", qtyIn: 40, qtyOut: 0, balance: 40 };
    const ledgerRows = await verifyLedger(semanticSession, [adjustment, opening]);
    assert(semanticSession.checks.length === 11, "Synthetic ledger positive checks did not all execute");
    let reversedOrderRejected = false;
    try { await verifyLedger(semanticSession, [opening, adjustment]); } catch (error) { reversedOrderRejected = String(error.message).includes("ledger:exact-row-order"); }
    assert(reversedOrderRejected, "Synthetic reversed ledger order was not rejected");
    const numericToleranceChecks = {
      withinToleranceAccepted: numericMatches("3.7000000001", 3.7),
      outsideToleranceRejected: !numericMatches("3.70000001", 3.7),
      nonFiniteRejected: !numericMatches("--", 3.7),
    };
    assert(Object.values(numericToleranceChecks).every(Boolean), "Synthetic numeric tolerance checks failed");
    assert(errors.length === 0, `Synthetic semantics page errors: ${stable(errors)}`);
    return {
      passed: true,
      syntheticContent: true,
      erpData: false,
      credentialsOrCookies: false,
      renderedLabels,
      sourceLabels,
      detailValues,
      ledgerRowOrder: ledgerRows.map((row) => row.number),
      reversedOrderRejected,
      syntheticCheckCount: semanticSession.checks.length,
      numericTolerance: NUMERIC_TOLERANCE,
      numericToleranceChecks,
      errors,
    };
  } finally {
    await page.close();
  }
}

async function finalDatabasePostconditions(session) {
  const result = withReadOnlyDb(session.dbPath, (db) => {
    const party = db.prepare('SELECT * FROM Party WHERE id = ?').get(session.ids.partyId);
    const warehouse = db.prepare('SELECT * FROM Warehouse WHERE id = ?').get(session.ids.warehouseId);
    const item = db.prepare('SELECT * FROM Item WHERE id = ?').get(session.ids.itemId);
    const entries = db.prepare('SELECT * FROM StockEntry WHERE id IN (?, ?) ORDER BY id').all(session.ids.openingId, session.ids.adjustmentId).map(plainRow);
    const lines = db.prepare('SELECT * FROM StockEntryLine WHERE stockEntryId IN (?, ?) ORDER BY id').all(session.ids.openingId, session.ids.adjustmentId).map(plainRow);
    const ledger = db.prepare('SELECT * FROM StockLedger WHERE itemId = ? AND warehouseId = ? ORDER BY id').all(session.ids.itemId, session.ids.warehouseId).map(plainRow);
    const hsnTasks = db.prepare('SELECT COUNT(*) AS count FROM HsnTask WHERE itemId = ?').get(session.ids.itemId);
    const rates = db.prepare('SELECT COUNT(*) AS count FROM ItemRateHistory WHERE itemId = ?').get(session.ids.itemId);
    return { party: plainRow(party), warehouse: plainRow(warehouse), item: plainRow(item), entries, lines, ledger, hsnTaskCount: Number(hsnTasks.count), rateHistoryCount: Number(rates.count) };
  });
  const balance = result.ledger.reduce((sum, row) => sum + Number(row.qtyIn) - Number(row.qtyOut), 0);
  recordCheck(session, "final:db-parties-warehouse-item", result.party?.name === session.plan.values.party.name && result.warehouse?.code === session.plan.values.warehouse.code && result.item?.code === session.plan.values.item.code, { partyId: session.ids.partyId, warehouseId: session.ids.warehouseId, itemId: session.ids.itemId });
  recordCheck(session, "final:db-two-posted-entries", result.entries.length === 2 && result.entries.every((entry) => entry.status === "POSTED"), { entries: result.entries.map((entry) => ({ number: entry.number, type: entry.type, status: entry.status })) });
  recordCheck(session, "final:db-two-lines", result.lines.length === 2 && numericMatches(result.lines[0].qty, 40) && numericMatches(result.lines[1].qty, -5), { lines: result.lines });
  recordCheck(session, "final:db-ledger", result.ledger.length === 2 && numericMatches(balance, 35) && numericMatches(result.ledger[0].balance, 40) && numericMatches(result.ledger[1].balance, 35), { balance, ledger: result.ledger });
  recordCheck(session, "final:no-hsn-task", result.hsnTaskCount === 0, { count: result.hsnTaskCount });
  recordCheck(session, "final:one-create-rate-history", result.rateHistoryCount === 1, { count: result.rateHistoryCount });
  return { ...result, computedBalance: balance };
}

async function closeBrowserResources(context, browser) {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
}

async function executeForm(session, form) {
  const inventory = await inventoryForm(session.page, form);
  session.inventories[form.id] = inventory;
  for (const field of form.fields) await fillField(session, form, field);
  await reviewForm(session, form);
  const submission = await submitForm(session, form);
  session.submissions[form.id] = submission.entry;
  return submission;
}

async function runRecording(guard) {
  const scenarioId = guard.plan.scenarioId;
  const recordDir = path.join(root, "segments", scenarioId);
  const screenshotDir = path.join(root, "screenshots", scenarioId);
  const rawResultPath = path.join(root, "results", `${scenarioId}.json`);
  assert(!fs.existsSync(recordDir) && !fs.existsSync(screenshotDir) && !fs.existsSync(rawResultPath), "Recording output already exists; refusing to rerun the scenario");
  const report = {
    scenarioId,
    mode: "independent-fullscreen-record",
    status: "running",
    sessionDate: guard.plan.sessionDate,
    planSha256: guard.planSha256,
    scopeSha256: guard.scopeSha256,
    preparationSha256: guard.preparationSha256,
    sourceHashes: guard.sourceHashes,
    preflight: {
      evidence: path.relative(repository, preflightReportPath),
      sha256: sha256(preflightReportPath),
      planSha256: guard.preflightEvidence.planSha256,
      postDatabaseSha256: guard.preflightEvidence.postDatabaseSha256,
      passed: true,
    },
    runtime: {
      ffmpegVersion: guard.ffmpegVersion,
      viewport: { width: 1920, height: 1080 },
      videoSize: { width: 1920, height: 1080 },
      chromiumRuntime: "local-pinned-sparticuz",
      rawMediaStorage: guard.rawMediaStorage,
      bundledAl2023Libraries: true,
      serverBind: "127.0.0.1 only; no public preview",
    },
    videoRuntimeSmoke: {
      passed: true,
      evidence: guard.videoSmoke.evidence,
      evidenceSha256: guard.videoSmoke.evidenceSha256,
      syntheticContent: true,
      erpData: false,
      playwrightVersion: guard.videoSmoke.playwrightVersion,
      chromiumVersion: guard.videoSmoke.chromiumVersion,
    },
    captureRuntimeSmoke: {
      passed: true,
      evidence: guard.captureSmoke.evidence,
      evidenceSha256: guard.captureSmoke.evidenceSha256,
      syntheticContent: true,
      erpData: false,
      rupeeGlyphProof: true,
      installDismissPreference: "1",
    },
    overlayTransitionSmoke: {
      passed: true,
      evidence: guard.overlayTransitionSmoke.evidence,
      evidenceSha256: guard.overlayTransitionSmoke.evidenceSha256,
      overlaySha256: guard.overlayTransitionSmoke.overlay.sha256,
      syntheticContent: true,
      erpData: false,
      transientMaskRetentionPassed: guard.overlayTransitionSmoke.transientAbsence.masksRetainedThroughoutAbsence,
      animationFrameSamples: guard.overlayTransitionSmoke.transientAbsence.animationFrameSamples,
      retentionProblemCount: guard.overlayTransitionSmoke.transientAbsence.problemCount,
      privacyCssPersistencePassed: guard.overlayTransitionSmoke.privacyCssReinstalled && guard.overlayTransitionSmoke.originalTargetsHiddenAfterCssRemoval,
    },
    numericComparison: { method: "finite scaled absolute/relative tolerance", relativeTolerance: NUMERIC_TOLERANCE, scaleFloor: 1, formInputStringAssertions: "exact" },
    capture: {
      fullViewportRealUi: true,
      browserChromeIncluded: false,
      cleanCandidate: true,
      minimalCursorAndHighlightOnly: true,
      zoomOverlay: false,
      draftCaptionBurnIn: false,
      recordedNarration: false,
      loginPageRecorded: false,
      timelineType: "diagnostic-monotonic-action-offsets-not-media-timestamps",
      timingMode: "measured-post-production-output-frames",
      actionOffsets: "diagnostic-only",
      confirmationExplanation: guard.plan.capture.confirmationExplanation,
    },
    authorization: {
      activityPermission: guard.activityPermission,
      candidateRecordingAuthorized: candidateRecordingAuthorized(guard.activityPermission),
      historicalReruns: false,
      driveUpload: false,
      publicSharing: false,
    },
    recordingStarted: false,
    rawMediaCreated: false,
    recordedCoverageGranted: false,
    continuousSixtyMinuteCourse: false,
    humanApproval: false,
    finalPrivacyReview: false,
    finalNarrationSynchronization: false,
    driveUpload: false,
    publicSharing: false,
    releaseReady: false,
  };
  const session = {
    plan: guard.plan,
    dbPath: guard.dbPath,
    page: null,
    errors: null,
    videoOrigin: 0,
    timeline: [],
    fieldEvidence: {},
    formReviews: {},
    inventories: {},
    submissions: {},
    checks: [],
    screenshots: [],
    screenshotEvidence: [],
    verificationControls: [],
    ids: {},
    expectedDialogMessage: null,
    screenshotDir,
  };
  let server;
  let browser;
  let context;
  let serverStarted = false;
  let serverStopped = false;
  let failure = null;
  let outputCreated = false;
  let video;
  let originalHashAfter = guard.originalHashBefore;
  const finalizeEvidence = () => {
    report.forms = guard.plan.forms.map((form) => ({
      id: form.id,
      route: form.route,
      expectedControlCount: form.fields.length,
      inventory: session.inventories[form.id] ? {
        actualControlCount: session.inventories[form.id].actualControlCount,
        headerLabelsMatch: session.inventories[form.id].headerLabelsMatch,
        lineLabelsMatch: session.inventories[form.id].lineLabelsMatch,
        allFieldLocatorsUnique: session.inventories[form.id].allFieldLocatorsUnique,
        submitVisible: session.inventories[form.id].submitVisible,
      } : null,
      fields: session.fieldEvidence[form.id] ?? [],
      filledFieldCount: session.fieldEvidence[form.id]?.length ?? 0,
      review: session.formReviews[form.id] ?? null,
      submission: session.submissions[form.id] ?? null,
      complete: (session.fieldEvidence[form.id]?.length ?? 0) === form.fields.length && Boolean(session.formReviews[form.id]) && Boolean(session.submissions[form.id]),
    }));
    report.timeline = session.timeline;
    report.checks = session.checks;
    report.verificationControls = session.verificationControls;
    report.screenshots = { localOnly: true, rawStorage: guard.rawMediaStorage, files: session.screenshots, evidence: session.screenshotEvidence, provenanceLimit: "Hashes and immediate file metadata support recapture lineage but do not alone prove independent origin" };
    report.ids = { ...session.ids };
  };
  try {
    server = await startAppServer({ root, app, mode });
    serverStarted = true;
    const launch = await chromiumLaunchOptionsFromEnv(process.env);
    browser = await chromium.launch({ ...launch, headless: true });
    report.runtime.chromiumVersion = browser.version();
    assert(report.runtime.chromiumVersion === guard.videoSmoke.chromiumVersion, "Chromium version changed since synthetic video smoke");
    assert(report.runtime.chromiumVersion === guard.captureSmoke.chromiumVersion, "Chromium version changed since synthetic capture smoke");
    assert(report.runtime.chromiumVersion === guard.overlayTransitionSmoke.chromiumVersion, "Chromium version changed since synthetic overlay transition smoke");
    fs.mkdirSync(recordDir, { mode: 0o700 });
    fs.mkdirSync(screenshotDir, { mode: 0o700 });
    outputCreated = true;
    context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
      serviceWorkers: "block",
      acceptDownloads: false,
      recordVideo: { dir: recordDir, size: { width: 1920, height: 1080 } },
    });
    context.setDefaultTimeout(20000);
    await configureCleanCaptureContext(context);
    report.authentication = await authenticateBeforeFirstPage(context, server.origin);
    session.videoOrigin = performance.now();
    const made = await makePage(context);
    session.page = made.page;
    session.errors = made.errors;
    video = session.page.video();
    assert(video, "Playwright did not attach video recording to the new page");
    report.recordingStarted = true;
    session.page.on("dialog", async (dialog) => {
      const entry = { type: dialog.type(), message: sanitize(dialog.message()), offsetMs: timelineOffset(session) };
      if (session.expectedDialogMessage && dialog.type() === "confirm" && dialog.message() === session.expectedDialogMessage) {
        session.errors.dialogs.push(entry);
        await dialog.accept();
      } else {
        session.errors.unexpectedDialogs.push(entry);
        await dialog.dismiss();
      }
    });

    let token = beginAction(session, "initial:parties");
    await gotoPage(session.page, server.origin, "/parties", "Customers & Suppliers");
    endAction(session, token, { finalPath: "/parties" });

    await clickMainLink(session, "New Party", "/parties/new");
    const party = await executeForm(session, formById(session, "party"));
    session.ids.partyId = party.id;
    await searchList(session, session.plan.values.party.name);
    const partyRow = session.page.locator("main tbody tr").filter({ hasText: session.plan.values.party.name });
    await partyRow.waitFor();
    assert(await partyRow.count() === 1, "Party search did not isolate one row");
    await clickNavigation(session, partyRow, new RegExp(`^/parties/${party.id}$`), "open:party");
    report.party = await verifyPartyDetail(session, party.id);

    await clickSidebar(session, "Warehouses", "/warehouses");
    await clickMainLink(session, "New Warehouse", "/warehouses/new");
    const warehouse = await executeForm(session, formById(session, "warehouse"));
    session.ids.warehouseId = warehouse.id;
    report.warehouseInitial = await verifyWarehouse(session, warehouse.id, 0, 0);

    await clickSidebar(session, "Items", "/items");
    await clickMainLink(session, "New Item", "/items/new");
    const item = await executeForm(session, formById(session, "item"));
    session.ids.itemId = item.id;
    let itemRow = await applyItemFilters(session);
    await clickNavigation(session, itemRow, new RegExp(`^/items/${item.id}$`), "open:item-initial");
    report.itemInitial = await verifyItem(session, item.id, 0, 0);

    await clickSidebar(session, "Stock Entries", "/stock-entries");
    await clickMainLink(session, "New Stock Entry", "/stock-entries/new");
    const opening = await executeForm(session, formById(session, "opening"));
    session.ids.openingId = opening.id;
    const openingDraft = await verifyStockDetail(session, formById(session, "opening"), opening.id, "DRAFT");
    session.ids.openingNumber = openingDraft.number;
    await postStock(session, formById(session, "opening"), opening.id, openingDraft.number);
    const openingPosted = await verifyStockDetail(session, formById(session, "opening"), opening.id, "POSTED");
    report.opening = { draft: { number: openingDraft.number, ledgerCount: openingDraft.ledger.length, balance: openingDraft.balance }, posted: { number: openingPosted.number, ledgerCount: openingPosted.ledger.length, balance: openingPosted.balance } };

    await clickSidebar(session, "Stock Ledger", "/stock");
    await applyStockFilters(session, "opening-ledger");
    report.openingLedgerUi = await verifyLedger(session, [{ number: openingDraft.number, type: "OPENING", qtyIn: 40, qtyOut: 0, balance: 40 }]);

    await clickSidebar(session, "Stock Entries", "/stock-entries");
    await clickMainLink(session, "New Stock Entry", "/stock-entries/new");
    const adjustment = await executeForm(session, formById(session, "adjustment"));
    session.ids.adjustmentId = adjustment.id;
    const adjustmentDraft = await verifyStockDetail(session, formById(session, "adjustment"), adjustment.id, "DRAFT");
    session.ids.adjustmentNumber = adjustmentDraft.number;
    await postStock(session, formById(session, "adjustment"), adjustment.id, adjustmentDraft.number);
    const adjustmentPosted = await verifyStockDetail(session, formById(session, "adjustment"), adjustment.id, "POSTED");
    report.adjustment = { draft: { number: adjustmentDraft.number, ledgerCount: adjustmentDraft.ledger.length, balance: adjustmentDraft.balance }, posted: { number: adjustmentPosted.number, ledgerCount: adjustmentPosted.ledger.length, balance: adjustmentPosted.balance } };

    await clickSidebar(session, "Stock Ledger", "/stock");
    await applyStockFilters(session, "final-ledger");
    report.finalLedgerUi = await verifyLedger(session, [
      { number: adjustmentDraft.number, type: "ADJUSTMENT", qtyIn: 0, qtyOut: 5, balance: 35 },
      { number: openingDraft.number, type: "OPENING", qtyIn: 40, qtyOut: 0, balance: 40 },
    ]);

    await clickSidebar(session, "Warehouses", "/warehouses");
    report.warehouseFinal = await verifyWarehouse(session, warehouse.id, 35, 2);
    await clickSidebar(session, "Items", "/items");
    itemRow = await applyItemFilters(session);
    await clickNavigation(session, itemRow, new RegExp(`^/items/${item.id}$`), "open:item-final");
    report.itemFinal = await verifyItem(session, item.id, 35, 2);

    token = beginAction(session, "final-hold");
    await holdMs(session.page, 1200);
    endAction(session, token, { finalPath: new URL(session.page.url()).pathname });
    assert(session.errors.pageErrors.length === 0, `Recording page errors: ${stable(session.errors.pageErrors)}`);
    assert(session.errors.consoleErrors.length === 0, `Recording console/hydration errors: ${stable(session.errors.consoleErrors)}`);
    assert(session.errors.serverErrors.length === 0, `Recording server errors: ${stable(session.errors.serverErrors)}`);
    assert(session.errors.unexpectedDialogs.length === 0, `Unexpected dialogs: ${stable(session.errors.unexpectedDialogs)}`);
    assert(session.errors.dialogs.length === 2, `Expected two stock confirmations, got ${session.errors.dialogs.length}`);
    report.pageErrors = session.errors.pageErrors;
    report.consoleErrors = session.errors.consoleErrors;
    report.unexpectedServerErrors = session.errors.serverErrors;
    report.confirmations = session.errors.dialogs;
    report.unexpectedDialogs = session.errors.unexpectedDialogs;

    await closeBrowserResources(context, browser);
    context = null;
    browser = null;
    const producedVideoPath = await video.path();
    const candidatePath = path.join(recordDir, "candidate.webm");
    fs.renameSync(producedVideoPath, candidatePath);
    report.rawMediaCreated = true;
    await server.stop();
    server = null;
    serverStopped = true;
    const media = verifyRecordedVideo(process.env.FFMPEG_BINARY, candidatePath);
    assert(media.width === 1920 && media.height === 1080, `Recorded dimensions are ${media.width}x${media.height}, expected 1920x1080`);
    report.video = { ...media, fileLabel: "candidate.webm", rawStorage: guard.rawMediaStorage, continuousSixtyMinuteCourse: false, finalFrameSynchronizationApproved: false };
    const afterSnapshot = snapshotDatabase(guard.dbPath);
    report.databaseDiff = assertRecordDiff(guard.baselineSnapshot, afterSnapshot);
    report.finalDatabase = await finalDatabasePostconditions(session);
    report.postDatabaseSha256 = sha256(guard.dbPath);
    assert(sha256(guard.backupPath) === guard.plan.scope.preparedDisposableSha256, "Disposable backup changed during recording");
    report.privacy = {
      credentialCookieAndSessionStateExcludedFromMediaAndEvidence: true,
      loginPageCreated: false,
      loginPageRecorded: false,
      cookieValuesAccessed: false,
      cookieValuesLogged: false,
      storageStateExported: false,
      sessionIdentityVisualMaskCountPerPage: 3,
      rawMediaLocalOnly: true,
      rawMediaStorage: guard.rawMediaStorage,
      screenshotsLocalOnly: true,
      originalDatabaseUsedByApp: false,
      finalVisualPrivacyReview: false,
      finalHumanPrivacyApproval: false,
    };
    report.status = "recorded-candidate-not-approved";
    report.candidateRecordingCompleted = true;
    report.nextGate = "Human visual/privacy/Hindi review, then separate script/caption/chapter approval and measured voice-02 synchronization; no Drive upload or release.";
  } catch (error) {
    failure = error;
    report.status = "failed";
    report.error = sanitize(error.message).slice(0, 2500);
  } finally {
    try { await closeBrowserResources(context, browser); } catch (error) { failure ??= error; report.status = "failed"; }
    if (server) {
      try { await server.stop(); serverStopped = true; server = null; } catch (error) { failure ??= error; report.status = "failed"; report.error = sanitize(error.message).slice(0, 2000); }
    }
    if (outputCreated && !report.rawMediaCreated) {
      try {
        report.rawMediaCreated = fs.readdirSync(recordDir).some((name) => name.endsWith(".webm"));
        report.unfinalizedRawMediaPreserved = report.rawMediaCreated;
      } catch { /* preserve the original failure */ }
    }
    originalHashAfter = sha256(originalDb);
    report.originalFixture = { sha256Before: guard.originalHashBefore, sha256After: originalHashAfter, unchanged: originalHashAfter === guard.originalHashBefore };
    if (originalHashAfter !== guard.originalHashBefore) {
      failure ??= new Error("CRITICAL: protected original DB changed");
      report.status = "failed";
    }
    report.serverStarted = serverStarted;
    report.serverStoppedLocally = serverStopped;
    if (session.errors) {
      report.pageErrors ??= session.errors.pageErrors;
      report.consoleErrors ??= session.errors.consoleErrors;
      report.unexpectedServerErrors ??= session.errors.serverErrors;
      report.unexpectedDialogs ??= session.errors.unexpectedDialogs;
      report.confirmations ??= session.errors.dialogs;
    }
    finalizeEvidence();
  }
  if (failure) {
    report.status = "failed";
    report.error ??= sanitize(failure.message).slice(0, 2500);
    report.candidateRecordingCompleted = false;
  }
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (outputCreated) fs.writeFileSync(rawResultPath, serialized, { flag: "wx", mode: 0o600 });
  writeReport(reportPath, report);
  if (failure) throw failure;
  return report;
}

async function runPreflight(guard) {
  const report = {
    scenarioId: guard.plan.scenarioId,
    mode: "runtime-preflight",
    status: "running",
    sessionDate: guard.plan.sessionDate,
    planSha256: guard.planSha256,
    scopeSha256: guard.scopeSha256,
    preparationSha256: guard.preparationSha256,
    sourceHashes: guard.sourceHashes,
    runtime: {
      ffmpegVersion: guard.ffmpegVersion,
      viewport: { width: 1920, height: 1080 },
      chromiumRuntime: "local-pinned-sparticuz",
      rawMediaStorage: guard.rawMediaStorage,
      bundledAl2023Libraries: true,
      serverBind: "127.0.0.1 only; no public preview",
    },
    authorization: {
      independentLocalRecordingScopeApproved: true,
      candidateRecordingAuthorized: candidateRecordingAuthorized(guard.activityPermission),
      activityPermission: guard.activityPermission,
      historicalReruns: false,
      rawMediaLocalOnly: true,
      rawMediaStorage: guard.rawMediaStorage,
      driveUpload: false,
      publicSharing: false,
    },
    videoRuntimeSmoke: {
      passed: true,
      evidence: guard.videoSmoke.evidence,
      evidenceSha256: guard.videoSmoke.evidenceSha256,
      syntheticContent: true,
      erpData: false,
      playwrightVersion: guard.videoSmoke.playwrightVersion,
      chromiumVersion: guard.videoSmoke.chromiumVersion,
    },
    captureRuntimeSmoke: {
      passed: true,
      evidence: guard.captureSmoke.evidence,
      evidenceSha256: guard.captureSmoke.evidenceSha256,
      syntheticContent: true,
      erpData: false,
      rupeeGlyphProof: true,
      installDismissPreference: "1",
    },
    overlayTransitionSmoke: {
      passed: true,
      evidence: guard.overlayTransitionSmoke.evidence,
      evidenceSha256: guard.overlayTransitionSmoke.evidenceSha256,
      overlaySha256: guard.overlayTransitionSmoke.overlay.sha256,
      syntheticContent: true,
      erpData: false,
      transientMaskRetentionPassed: guard.overlayTransitionSmoke.transientAbsence.masksRetainedThroughoutAbsence,
      animationFrameSamples: guard.overlayTransitionSmoke.transientAbsence.animationFrameSamples,
      retentionProblemCount: guard.overlayTransitionSmoke.transientAbsence.problemCount,
      privacyCssPersistencePassed: guard.overlayTransitionSmoke.privacyCssReinstalled && guard.overlayTransitionSmoke.originalTargetsHiddenAfterCssRemoval,
    },
    recordingStarted: false,
    rawMediaCreated: false,
    scenarioMutationCount: 0,
    humanApproval: false,
    releaseReady: false,
  };
  let server;
  let browser;
  let context;
  let serverStarted = false;
  let serverStopped = false;
  let failure = null;
  let runtimeErrors = null;
  let originalHashAfter = guard.originalHashBefore;
  try {
    server = await startAppServer({ root, app, mode });
    serverStarted = true;
    const launch = await chromiumLaunchOptionsFromEnv(process.env);
    browser = await chromium.launch({ ...launch, headless: true });
    report.runtime.chromiumVersion = browser.version();
    assert(report.runtime.chromiumVersion === guard.videoSmoke.chromiumVersion, "Chromium version changed since synthetic video smoke");
    assert(report.runtime.chromiumVersion === guard.captureSmoke.chromiumVersion, "Chromium version changed since synthetic capture smoke");
    assert(report.runtime.chromiumVersion === guard.overlayTransitionSmoke.chromiumVersion, "Chromium version changed since synthetic overlay transition smoke");
    context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
      serviceWorkers: "block",
      acceptDownloads: false,
      recordVideo: undefined,
    });
    context.setDefaultTimeout(20000);
    await configureCleanCaptureContext(context);
    report.authentication = await authenticateBeforeFirstPage(context, server.origin);
    const { page, errors } = await makePage(context);
    runtimeErrors = errors;
    report.forms = [];
    for (const form of guard.plan.forms) {
      const navigation = await gotoPage(page, server.origin, form.route, ["opening", "adjustment"].includes(form.id) ? "New Stock Entry" : form.title);
      const inventory = await inventoryForm(page, form);
      report.forms.push({ ...navigation, ...inventory, privacy: inventory.privacy });
    }
    report.verificationViews = await inventoryListStructures(page, server.origin);
    report.syntheticSemantics = await assertSyntheticDetailAndLedgerSemantics(context);
    assert(errors.pageErrors.length === 0, `Preflight page errors: ${stable(errors.pageErrors)}`);
    assert(errors.consoleErrors.length === 0, `Preflight console/hydration errors: ${stable(errors.consoleErrors)}`);
    assert(errors.serverErrors.length === 0, `Preflight server errors: ${stable(errors.serverErrors)}`);
    report.pageErrors = errors.pageErrors;
    report.consoleErrors = errors.consoleErrors;
    report.unexpectedServerErrors = errors.serverErrors;
    await closeBrowserResources(context, browser);
    context = null;
    browser = null;
    await server.stop();
    server = null;
    serverStopped = true;
    const afterSnapshot = snapshotDatabase(guard.dbPath);
    report.databaseDiff = assertPreflightDiff(guard.baselineSnapshot, afterSnapshot);
    report.postDatabaseSha256 = sha256(guard.dbPath);
    assert(sha256(guard.backupPath) === guard.plan.scope.preparedDisposableSha256, "Disposable backup changed during preflight");
    assertScenarioAbsent(guard.dbPath, guard.plan);
    report.database = {
      originalUnchanged: true,
      backupUnchanged: true,
      onlyDisposableLoginAuditAndInternalSequenceChanged: true,
      scenarioRowsCreated: 0,
      formsFilledOrSubmitted: 0,
    };
    report.status = "passed";
    report.runtimePreflightPassed = true;
    report.dynamicOptionAssertionsRemainingForRecording = ["new warehouse in stock forms", "new item in stock lines and ledger filters", "new item list filter values"];
    report.nextGate = guard.activityPermission === "preflight-only"
      ? "Stop for user review. Recording and form submission remain forbidden; later recording requires separate explicit authorization and a newly bound plan/root."
      : "Run the new independent recorder once against this exact plan hash and post-preflight DB hash; no historical driver.";
  } catch (error) {
    failure = error;
    report.status = "failed";
    report.error = sanitize(error.message).slice(0, 2000);
  } finally {
    try { await closeBrowserResources(context, browser); } catch (error) { failure ??= error; }
    if (server) {
      try { await server.stop(); serverStopped = true; server = null; } catch (error) { failure ??= error; report.status = "failed"; report.error = sanitize(error.message).slice(0, 2000); }
    }
    originalHashAfter = sha256(originalDb);
    report.originalFixture = { sha256Before: guard.originalHashBefore, sha256After: originalHashAfter, unchanged: originalHashAfter === guard.originalHashBefore };
    if (originalHashAfter !== guard.originalHashBefore) {
      failure ??= new Error("CRITICAL: protected original DB changed");
      report.status = "failed";
    }
    report.serverStarted = serverStarted;
    report.serverStoppedLocally = serverStopped;
    if (runtimeErrors) {
      report.pageErrors ??= runtimeErrors.pageErrors;
      report.consoleErrors ??= runtimeErrors.consoleErrors;
      report.unexpectedServerErrors ??= runtimeErrors.serverErrors;
    }
  }
  if (failure) report.error ??= sanitize(failure.message).slice(0, 2000);
  writeReport(reportPath, report);
  if (failure) throw failure;
  return report;
}

async function main() {
  const guard = validateGuard();
  const report = mode === "record" ? await runRecording(guard) : await runPreflight(guard);
  console.log(JSON.stringify({
    status: report.status,
    mode: report.mode,
    forms: report.forms.length,
    controls: report.forms.reduce((count, form) => count + (form.actualControlCount ?? form.expectedControlCount ?? 0), 0),
    filledFields: report.forms.reduce((count, form) => count + (form.filledFieldCount ?? 0), 0),
    recordingStarted: report.recordingStarted,
    rawMediaCreated: report.rawMediaCreated,
    video: report.video ? { durationSeconds: report.video.durationSeconds, width: report.video.width, height: report.video.height, fullDecodePassed: report.video.fullDecodePassed } : null,
    originalUnchanged: report.originalFixture.unchanged,
    releaseReady: report.releaseReady,
  }, null, 2));
}

main().catch((error) => {
  console.error(sanitize(error.message).slice(0, 2500));
  process.exitCode = 1;
});
