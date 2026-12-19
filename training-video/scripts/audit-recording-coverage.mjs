// Audit diagnostic, recorded-result and technically readable media evidence separately.
// This reads sanitized tracked results/status only; it never starts a browser or mutates a DB.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const root = path.resolve(import.meta.dirname, "../..");
const flowDir = path.join(root, "training-video/evidence/flow");
process.env.TRAINING_USERS_JSON = JSON.stringify(["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR", "VENDOR"].map((role) => [role, `${role.toLowerCase()}@invalid.example`, "not-a-credential"]));
const { steps: sourceSteps } = await import("./course-flow.mjs");
const files = fs.readdirSync(flowDir).filter((name) => /^aether-course-flow-result-\d+\.json$/.test(name))
  .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
const reports = files.map((file) => ({ file, resultNumber: Number(file.match(/(\d+)/)[1]), report: JSON.parse(fs.readFileSync(path.join(flowDir, file), "utf8")) }));
const mediaPath = path.join(root, "training-video/evidence/media-production-status.json");
const media = fs.existsSync(mediaPath) ? JSON.parse(fs.readFileSync(mediaPath, "utf8")) : { candidateReviews: [] };
const readableResults = new Map((media.candidateReviews || []).map((review) => [review.resultNumber, review.containerReadable === true]));
const availabilityPath = path.join(root, "training-video/evidence/artifact-availability.json");
const availability = fs.existsSync(availabilityPath) ? JSON.parse(fs.readFileSync(availabilityPath, "utf8")) : null;
const cleanRun = ({ report }) => Boolean(
  report.recording?.file
  && Array.isArray(report.selected) && Array.isArray(report.results)
  && report.results.length === report.selected.length
  && report.results.length > 0
  && report.results.every((step) => step.ok && !(step.pageErrors || []).length)
  && !report.fatalRunError
  && !(report.serverErrors || []).length
  && !(report.unattributedPageErrors || []).length
  && !(report.stateErrors || []).length
);
const rows = sourceSteps.map((step) => {
  const diagnosticResultNumbers = [];
  const recordedResultNumbers = [];
  const cleanRecordedResultNumbers = [];
  const readableRecordedResultNumbers = [];
  const cleanRunReadableResultNumbers = [];
  for (const entry of reports) {
    const result = (entry.report.results || []).find((item) => item.id === step.id);
    if (!result?.ok) continue;
    diagnosticResultNumbers.push(entry.resultNumber);
    if (!entry.report.recording?.file || (result.pageErrors || []).length) continue;
    recordedResultNumbers.push(entry.resultNumber);
    const clean = cleanRun(entry);
    if (clean) cleanRecordedResultNumbers.push(entry.resultNumber);
    if (readableResults.get(entry.resultNumber) === true) {
      readableRecordedResultNumbers.push(entry.resultNumber);
      if (clean) cleanRunReadableResultNumbers.push(entry.resultNumber);
    }
  }
  return {
    id: step.id,
    module: step.module,
    diagnosticResultNumbers,
    recordedResultNumbers,
    cleanRecordedResultNumbers,
    readableRecordedResultNumbers,
    cleanRunReadableResultNumbers,
    hasPassingDiagnosticEvidence: diagnosticResultNumbers.length > 0,
    hasPassingRecordedStepEvidence: recordedResultNumbers.length > 0,
    hasCleanRunRecordedStepEvidence: cleanRecordedResultNumbers.length > 0,
    hasReadablePassingRecordedStepEvidence: readableRecordedResultNumbers.length > 0,
    hasCleanRunReadableStepEvidence: cleanRunReadableResultNumbers.length > 0,
    mediaApproval: "not-approved",
  };
});
const count = (key) => rows.filter((row) => row[key]).length;
const originalDb = path.join(root, "lastrivon-erp/prisma/dev.db");
const output = {
  sessionDate: process.env.SESSION_DATE || new Date().toISOString().slice(0, 10),
  sensitivity: "Sanitized evidence only. Raw video, cookies, credentials, disposable DBs and full-frame captures remain local-only.",
  sourceStepCount: rows.length,
  passingDiagnosticSteps: count("hasPassingDiagnosticEvidence"),
  passingRecordedSteps: count("hasPassingRecordedStepEvidence"),
  cleanRunRecordedSteps: count("hasCleanRunRecordedStepEvidence"),
  readablePassingRecordedSteps: count("hasReadablePassingRecordedStepEvidence"),
  cleanRunReadableSteps: count("hasCleanRunReadableStepEvidence"),
  withoutPassingRecordedStepEvidence: rows.filter((row) => !row.hasPassingRecordedStepEvidence).map((row) => row.id),
  withoutCleanRunRecordedStepEvidence: rows.filter((row) => !row.hasCleanRunRecordedStepEvidence).map((row) => row.id),
  withoutReadablePassingMedia: rows.filter((row) => !row.hasReadablePassingRecordedStepEvidence).map((row) => row.id),
  withoutCleanRunReadableMedia: rows.filter((row) => !row.hasCleanRunReadableStepEvidence).map((row) => row.id),
  originalFixtureSha256: crypto.createHash("sha256").update(fs.readFileSync(originalDb)).digest("hex"),
  currentRawMediaAvailable: availability ? availability.checks?.allHistoricalCandidateVideosPresent === true : null,
  currentHistoricalCandidateVideosPresent: availability ? availability.counts?.historicalCandidateVideosPresent ?? null : null,
  artifactAvailabilityReport: availability ? "evidence/artifact-availability.json" : null,
  interpretation: "Diagnostic passes, recorded results, clean runs and technically readable containers are different evidence classes. Readable does not mean visually/privacy approved. No count certifies visible-control coverage, Hindi captions, continuous duration, chapter alignment or final-media approval. Failed attempts remain in the flow ledger. Historical counts do not assert current raw-file availability; see artifact-availability.json.",
  steps: rows,
};
const destination = path.join(root, "training-video/evidence/recording-coverage.json");
fs.writeFileSync(destination, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify({ ...output, steps: undefined }, null, 2));
