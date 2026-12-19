// Sequential real-UI media capture on an explicitly disposable ERP server.
// Every child run retains the bounded runner's DB/credential/state safeguards.
// Usage: source local-only env, then node training-video/scripts/record-course-segments.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const originalDb = path.join(root, "lastrivon-erp/prisma/dev.db");
const dbPath = path.resolve(process.env.TRAINING_DB_PATH || "");
if (!process.env.TRAINING_DB_PATH || !fs.existsSync(dbPath)) throw new Error("Set TRAINING_DB_PATH to an existing disposable DB");
if (dbPath === originalDb || dbPath.startsWith(root + path.sep)) throw new Error("Recording DB must be outside Git and never the original fixture");
const outputRoot = path.resolve(process.env.RECORD_OUTPUT_ROOT || "");
if (!outputRoot || outputRoot.startsWith(root + path.sep) || !/course|training|disposable/i.test(outputRoot)) {
  throw new Error("RECORD_OUTPUT_ROOT must be an external local-only course/training/disposable directory");
}
if (!process.env.FLOW_STATE_OUT) throw new Error("Set FLOW_STATE_OUT to the local-only resumable course state");
fs.mkdirSync(outputRoot, { recursive: true });
const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const originalBefore = hash(originalDb);
const { steps } = await import("./course-flow.mjs");
const excluded = new Set((process.env.RECORD_EXCLUDE || "").split(",").map((id) => id.trim()).filter(Boolean));
for (const id of excluded) if (!steps.some((step) => step.id === id)) throw new Error(`Unknown RECORD_EXCLUDE step ${id}`);
const selected = steps.filter((step) => !excluded.has(step.id));
const startIndex = Math.max(0, Number(process.env.RECORD_START_INDEX || 0));
const groupSize = Math.min(20, Math.max(1, Number(process.env.RECORD_GROUP_SIZE || 20)));
const groups = [];
for (let index = startIndex; index < selected.length; index += groupSize) {
  groups.push(selected.slice(index, Math.min(selected.length, index + groupSize)));
}
const manifestPath = path.join(outputRoot, "driver-manifest.json");
const manifest = {
  sensitivity: "LOCAL ONLY: paths and hashes only; no credentials, cookies or private captures",
  originalDbSha256Before: originalBefore,
  sourceStepCount: steps.length,
  excludedSteps: [...excluded],
  exclusionReason: process.env.RECORD_EXCLUDE_REASON || "Explicit local recording decision; not a coverage certification",
  startIndex,
  groups: [],
  status: "running",
};
const save = () => fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
save();

for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
  const group = groups[groupIndex];
  const absoluteStart = startIndex + groupIndex * groupSize;
  const segmentName = `segment-${String(absoluteStart + 1).padStart(3, "0")}-${group[0].id}-to-${group.at(-1).id}`;
  const segmentDir = path.join(outputRoot, "segments", segmentName);
  const resultPath = path.join(outputRoot, "results", `${segmentName}.json`);
  const backupPath = path.join(outputRoot, "backups", `${segmentName}.db`);
  const stateExists = fs.existsSync(process.env.FLOW_STATE_OUT);
  const env = {
    ...process.env,
    FLOW_START: group[0].id,
    FLOW_END: group.at(-1).id,
    MAX_STEPS: String(group.length),
    FLOW_RESUME: stateExists ? "1" : "0",
    FLOW_RESULT_OUT: resultPath,
    FLOW_SCREENSHOT_DIR: path.join(outputRoot, "screens", segmentName),
    FLOW_RECORD_DIR: segmentDir,
    TRAINING_DB_BACKUP: backupPath,
    BACKUP_BEFORE_RUN: "YES",
  };
  delete env.FLOW_ONLY;
  delete env.CONTINUE;
  console.log(`Recording ${segmentName}; resume=${stateExists}`);
  const child = spawnSync(process.execPath, [path.join(import.meta.dirname, "run-course-flow.mjs")], {
    cwd: root, env, stdio: "inherit", timeout: Number(process.env.RECORD_SEGMENT_TIMEOUT_MS || 1800000),
  });
  const originalAfter = hash(originalDb);
  if (originalAfter !== originalBefore) throw new Error("Original fixture hash changed; recording stopped");
  const entry = {
    segmentName, stepIds: group.map((step) => step.id), exitCode: child.status,
    signal: child.signal || null, error: child.error?.message || null,
    resultFile: path.relative(outputRoot, resultPath), recordingDir: path.relative(outputRoot, segmentDir),
    originalDbSha256After: originalAfter,
  };
  if (fs.existsSync(resultPath)) {
    const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));
    entry.dbBefore = result.dbBefore;
    entry.dbAfter = result.dbAfter;
    entry.passed = result.results?.filter((item) => item.ok).length || 0;
    entry.total = result.results?.length || 0;
    entry.pageErrors = result.results?.flatMap((item) => item.pageErrors || []) || [];
    entry.unexpectedHttp5xx = result.serverErrors?.length || 0;
  }
  manifest.groups.push(entry);
  if (child.status !== 0 || entry.passed !== entry.total || entry.pageErrors.length || entry.unexpectedHttp5xx) {
    manifest.status = "stopped-on-failure";
    save();
    throw new Error(`${segmentName} did not pass cleanly; inspect preserved result/video. No later segment was attempted.`);
  }
  manifest.status = "running";
  save();
}
manifest.originalDbSha256After = hash(originalDb);
manifest.status = manifest.originalDbSha256After === originalBefore ? "completed" : "original-hash-mismatch";
save();
console.log(`Recording driver ${manifest.status}: ${manifest.groups.length} segments`);
if (manifest.status !== "completed") process.exitCode = 1;
