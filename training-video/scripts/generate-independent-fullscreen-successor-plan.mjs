#!/usr/bin/env node
// Build one write-once successor plan from a rejected candidate and fresh evidence.
// This script never starts a server/browser, seeds a database, or records media.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const repository = path.resolve(import.meta.dirname, "../..");
const evidenceDirectory = path.join(repository, "training-video/evidence");
const planDirectory = path.join(repository, "training-video/plan");
const ignoredRoots = path.join(repository, "training-video/runtime/roots");
const args = process.argv.slice(2);
const valueAfter = (name) => {
  const index = args.indexOf(name);
  if (index < 0 || !args[index + 1]) throw new Error(`Missing ${name}`);
  return path.resolve(args[index + 1]);
};
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const relative = (file) => path.relative(repository, file);
const inside = (parent, file) => {
  const rel = path.relative(parent, file);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const evidenceArg = (name) => {
  const file = valueAfter(name);
  assert(inside(evidenceDirectory, file), `${name} must be inside training-video/evidence`);
  assert(fs.existsSync(file), `${name} does not exist`);
  return file;
};

const basePath = valueAfter("--base");
const rejectedReviewPath = evidenceArg("--rejected-review");
const runtimeLossPath = evidenceArg("--runtime-loss-evidence");
const scopePath = evidenceArg("--scope");
const activityDecisionPath = evidenceArg("--activity-decision");
const preparationPath = evidenceArg("--preparation");
const videoSmokePath = evidenceArg("--video-smoke");
const captureSmokePath = evidenceArg("--capture-smoke");
const overlaySmokePath = evidenceArg("--overlay-smoke");
const outputPath = valueAfter("--output");
const root = valueAfter("--root");
const preflightReportPath = valueAfter("--preflight-report");
assert(inside(planDirectory, basePath) && inside(planDirectory, outputPath), "Base and output plans must be inside training-video/plan");
assert(inside(evidenceDirectory, preflightReportPath), "Preflight report must be inside training-video/evidence");
assert(inside(ignoredRoots, root), "Successor root must be a direct disposable descendant of the ignored runtime roots");

const base = readJson(basePath);
const rejectedReview = readJson(rejectedReviewPath);
const runtimeLoss = readJson(runtimeLossPath);
const scope = readJson(scopePath);
const activityDecision = readJson(activityDecisionPath);
const preparation = readJson(preparationPath);
const smokes = [readJson(videoSmokePath), readJson(captureSmokePath), readJson(overlaySmokePath)];
const attempt = base.attempt + 1;
const scenarioId = `independent-fullscreen-${attempt}`;
assert(Number.isInteger(attempt) && attempt > 1, "Base plan attempt is invalid");
assert(base.scenarioId === `independent-fullscreen-${base.attempt}`, "Base scenario/attempt mismatch");
assert(rejectedReview.scenarioId === base.scenarioId && rejectedReview.candidateApproved === false && rejectedReview.releaseReady === false && rejectedReview.status.startsWith("rejected-candidate"), "Base candidate is not explicitly rejected");
assert(runtimeLoss.status === "ignored-runtime-observed-absent-recovery-required-not-a-recording-result" && runtimeLoss.observed?.rejectedRoot10CandidateMediaPresent === false, "Runtime-loss evidence is invalid");
assert(activityDecision.successorScenarioId === scenarioId && activityDecision.successorActivity?.permission === "preflight-only", "Activity decision does not authorize this preflight-only successor");
assert(activityDecision.successorActivity?.freshRootAndFrozenPlanAllowed === true && activityDecision.successorActivity?.onePreflightAllowed === true && activityDecision.successorActivity?.recordingAllowed === false && activityDecision.successorActivity?.formSubmissionAllowed === false && activityDecision.successorActivity?.narrationOrReleaseAllowed === false, "Successor activity boundary is incomplete");
assert(activityDecision.delegatedConfirmationDecision?.selectedByAgentUnderUserDelegation === "labeled-explanation" && activityDecision.delegatedConfirmationDecision?.nativeDialogVisuallyCaptured === false && activityDecision.timingDecision?.actionOffsetsAreFrameAccurate === false, "Confirmation/timing decision is incomplete");
assert(preparation.status === "prepared" && preparation.scenarioId === scenarioId && preparation.disposableRoot === relative(root), "Preparation does not match successor scenario/root");
assert(preparation.activityDecision?.evidence === relative(activityDecisionPath) && preparation.activityDecision?.sha256 === sha256(activityDecisionPath) && preparation.activityDecision?.permission === "preflight-only", "Preparation activity binding mismatch");
assert(preparation.originalFixture?.unchanged === true && preparation.recordingStarted === false && preparation.serverStarted === false, "Preparation activity/protection boundary is invalid");
assert(scope.explicitUserDecisions?.driveUpload === "not-approved" && scope.explicitUserDecisions?.publicSharing === "not-approved" && scope.recordingScope?.rawMediaStorage === "git-ignored-workspace-local-only", "Storage/privacy scope is invalid");
assert(fs.existsSync(root) && (fs.statSync(root).mode & 0o777) === 0o700, "Prepared root is missing or not 0700");
assert(root !== path.resolve(repository, base.scope.disposableRoot), "Rejected base root cannot be reused");
assert(sha256(path.join(root, "disposable-course.db")) === preparation.seededDisposableSha256 && sha256(path.join(root, "disposable-course-backup.db")) === preparation.preRecordingBackupSha256, "Prepared DB/backup no longer match their evidence");
assert(sha256(path.join(repository, "lastrivon-erp/prisma/dev.db")) === preparation.originalFixture.sha256After, "Protected original DB changed after preparation");
for (const [index, smoke] of smokes.entries()) {
  const file = [videoSmokePath, captureSmokePath, overlaySmokePath][index];
  assert(path.basename(file).endsWith(`-${attempt}.json`), "Synthetic evidence must be newly named for this attempt");
  assert(smoke.status === "passed" && smoke.syntheticContent === true && smoke.erpData === false && smoke.credentialsOrCookies === false && smoke.candidateMedia === false, "Synthetic smoke did not pass with the required scope");
  assert(smoke.rawStorage === scope.recordingScope.rawMediaStorage && smoke.storageAuthorization?.evidence === relative(scopePath) && smoke.storageAuthorization?.sha256 === sha256(scopePath), "Synthetic smoke storage binding mismatch");
}
assert(path.basename(outputPath) === `${scenarioId.replace("independent-fullscreen", "independent-fullscreen-scenario")}.json`, "Output filename does not match successor scenario");
assert(!fs.existsSync(outputPath) && !fs.existsSync(outputPath.replace(/\.json$/, ".md")), "Plan JSON/Markdown already exists; refusing to overwrite");
assert(!fs.existsSync(preflightReportPath), "Preflight report already exists; choose a fresh authorized root/report");

const plan = structuredClone(base);
plan.scenarioId = scenarioId;
plan.title = `${base.title} — preflight-only successor`;
plan.status = "frozen-preflight-only-plan-user-review-required-not-recording-approved";
plan.sessionDate = activityDecision.sessionDate;
plan.authorizationEvidence = relative(scopePath);
plan.preparationEvidence = relative(preparationPath);
plan.plannedPreflightEvidence = relative(preflightReportPath);
plan.scope = {
  ...plan.scope,
  originalFixtureSha256: preparation.originalFixture.sha256After,
  preparedDisposableSha256: preparation.seededDisposableSha256,
  rawMediaStorage: scope.recordingScope.rawMediaStorage,
  disposableRoot: relative(root),
  activityPermission: "preflight-only",
  activityDecisionEvidence: relative(activityDecisionPath),
  activityDecisionEvidenceSha256: sha256(activityDecisionPath),
  driveUpload: false,
  publicSharing: false,
};
plan.approvals = { ...plan.approvals, candidateIndependentLocalRecording: false, release: false, driveUpload: false, publicSharing: false };
plan.attempt = attempt;
plan.capture = {
  ...plan.capture,
  timeline: "Diagnostic monotonic action offsets only; they are not media timestamps or final frame synchronization.",
  timingMode: "measured-post-production-output-frames",
  actionOffsets: "diagnostic-only",
  postProduction: "Preserve raw media. Separately review/approve any blank-prefix or transition trim in a derived artifact, then measure actual output frames for narration synchronization. The prefix-trimmer storage-scope mismatch remains unresolved and no derived trim is authorized here.",
  derivedTrimCreated: false,
  derivedTrimStorageScopeResolved: false,
  privacyCssPersistent: true,
  transientIdentityMaskRetention: true,
  confirmationExplanation: {
    approach: "labeled-post-production-explanation",
    applicationBehaviorChanged: false,
    nativeConfirmationEventAndMessageEvidenceRetained: true,
    httpAndDatabaseEvidenceRetained: true,
    nativeDialogVisuallyCaptured: false,
    claimNativeDialogFootage: false,
    requirement: activityDecision.delegatedConfirmationDecision.postProductionRequirement,
  },
  videoRuntimeSmokeEvidence: relative(videoSmokePath),
  videoRuntimeSmokeSha256: sha256(videoSmokePath),
  captureRuntimeSmokeEvidence: relative(captureSmokePath),
  captureRuntimeSmokeSha256: sha256(captureSmokePath),
  overlayTransitionSmokeEvidence: relative(overlaySmokePath),
  overlayTransitionSmokeSha256: sha256(overlaySmokePath),
};
plan.videoRuntimeSmokeEvidence = relative(videoSmokePath);
plan.captureRuntimeSmokeEvidence = relative(captureSmokePath);
plan.overlayTransitionSmokeEvidence = relative(overlaySmokePath);
plan.authorizationEvidenceSha256 = sha256(scopePath);
plan.preparationEvidenceSha256 = sha256(preparationPath);
plan.retryLineage = {
  previousScenarioId: base.scenarioId,
  previousResultEvidence: "training-video/evidence/independent-fullscreen-course-result-10.json",
  previousReviewEvidence: relative(rejectedReviewPath),
  previousReviewSha256: sha256(rejectedReviewPath),
  previousRoot: base.scope.disposableRoot,
  previousRootAvailable: false,
  previousRawMediaAvailable: false,
  previousRootReused: false,
  previousRootReseeded: false,
  runtimeLossEvidence: relative(runtimeLossPath),
  runtimeLossEvidenceSha256: sha256(runtimeLossPath),
  correctionEvidence: "training-video/evidence/independent-fullscreen-review-correction-07.json",
  activityDecisionEvidence: relative(activityDecisionPath),
  reason: "Candidate -10 completed but was rejected for identity/transition, confirmation-capture, timing, provenance, and approval defects. Its ignored runtime root/media were later observed absent; they are not claimed as preserved. This successor uses a fresh disposable root and is frozen for one preflight only. No recording, form submission, narration, Drive upload, public sharing, or release is authorized.",
  freshRootAndReportRequired: true,
  earlierLineage: base.retryLineage,
};
plan.generation = {
  generator: relative(path.join(import.meta.dirname, "generate-independent-fullscreen-successor-plan.mjs")),
  generatorSha256: sha256(path.join(import.meta.dirname, "generate-independent-fullscreen-successor-plan.mjs")),
  rendererSha256: sha256(path.join(import.meta.dirname, "render-independent-fullscreen-plan.mjs")),
  basePlanEvidence: relative(basePath),
  basePlanSha256: sha256(basePath),
  runtimeLossEvidence: relative(runtimeLossPath),
  runtimeLossEvidenceSha256: sha256(runtimeLossPath),
  writeOnce: true,
  recordingAllowed: false,
  serverStarted: false,
  browserStarted: false,
  databaseMutatedByGenerator: false,
};

fs.writeFileSync(outputPath, `${JSON.stringify(plan, null, 2)}\n`, { flag: "wx", mode: 0o600 });
const rendered = spawnSync(process.execPath, [path.join(import.meta.dirname, "render-independent-fullscreen-plan.mjs"), "--plan", outputPath], { cwd: repository, encoding: "utf8" });
if (rendered.error || rendered.status !== 0) throw new Error(`Plan JSON was preserved but Markdown rendering failed: ${rendered.error?.message || rendered.stderr}`);
console.log(JSON.stringify({ status: "frozen-preflight-only", scenarioId, plan: relative(outputPath), planSha256: sha256(outputPath), markdown: relative(outputPath.replace(/\.json$/, ".md")), root: relative(root), preflightReport: relative(preflightReportPath), recordingAllowed: false, releaseReady: false }, null, 2));
