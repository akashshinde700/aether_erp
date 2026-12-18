// Consolidate bounded fresh-DB results without hiding failed attempts.
// Usage: node training-video/scripts/summarize-flow-evidence.mjs
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const flowDir = path.join(root, "training-video/evidence/flow");
// Import the actual step list so generated/bounded groups are counted too.
// Dummy identities are module-load requirements only; this script performs no login or network request.
process.env.TRAINING_USERS_JSON = JSON.stringify(["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR", "VENDOR"].map((role) => [role, `${role.toLowerCase()}@invalid.example`, "not-a-credential"]));
const { steps: sourceSteps } = await import("./course-flow.mjs");
const stepIds = sourceSteps.map((step) => step.id);
const files = fs.readdirSync(flowDir).filter((name) => /^aether-course-flow-result-\d+\.json$/.test(name))
  .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
const latest = new Map();
const attempts = [];
const unexpectedHttp5xx = [];
for (const file of files) {
  const resultNumber = Number(file.match(/(\d+)/)[1]);
  const report = JSON.parse(fs.readFileSync(path.join(flowDir, file), "utf8"));
  for (const result of report.results || []) {
    const attempt = {
      resultNumber,
      id: result.id,
      ok: result.ok,
      seconds: result.seconds,
      error: result.ok ? null : result.error || "Failed without an error message",
      evidenceFile: `evidence/flow/${file}`,
    };
    attempts.push(attempt);
    latest.set(result.id, attempt);
  }
  for (const error of report.serverErrors || []) unexpectedHttp5xx.push({ resultNumber, ...error });
}
const steps = stepIds.map((id) => ({ id, latest: latest.get(id) || null }));
const missing = steps.filter((step) => !step.latest).map((step) => step.id);
const failing = steps.filter((step) => step.latest && !step.latest.ok).map((step) => step.id);
const unknown = [...latest.keys()].filter((id) => !stepIds.includes(id));
const output = {
  generatedAt: new Date().toISOString(),
  sourceStepCount: stepIds.length,
  evidenceResultFiles: files.length,
  uniqueStepsWithEvidence: latest.size,
  latestPassingSteps: steps.filter((step) => step.latest?.ok).length,
  missing,
  failing,
  unknown,
  failedAttemptsRetained: attempts.filter((attempt) => !attempt.ok).length,
  unexpectedHttp5xx,
  interpretation: "Latest-pass consolidation is not release approval. Failed attempts remain in evidence/flow; related-data, every-form/action, Hindi review, natural voice, captions and final-media gates remain separate.",
  steps,
  attempts,
};
const destination = path.join(root, "training-video/evidence/aether-course-flow-summary.json");
fs.writeFileSync(destination, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify({ sourceStepCount: output.sourceStepCount, latestPassingSteps: output.latestPassingSteps, missing, failing, unknown, failedAttemptsRetained: output.failedAttemptsRetained, unexpectedHttp5xx: unexpectedHttp5xx.length }, null, 2));
if (missing.length || failing.length || unknown.length || unexpectedHttp5xx.length) process.exitCode = 1;
