#!/usr/bin/env node
// Integrated fail-closed tests for the real recorder entry point. Every case must
// reject during validateGuard before root creation, server/browser launch or report write.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const repository = path.resolve(import.meta.dirname, "../..");
const runtime = path.join(repository, "training-video/runtime");
const evidenceDirectory = path.join(repository, "training-video/evidence");
const args = process.argv.slice(2);
const outputIndex = args.indexOf("--output");
const directoryIndex = args.indexOf("--directory");
if (outputIndex < 0 || directoryIndex < 0 || !args[outputIndex + 1] || !args[directoryIndex + 1]) throw new Error("Require fresh --output and --directory");
const output = path.resolve(args[outputIndex + 1]);
const directory = path.resolve(args[directoryIndex + 1]);
if (!output.startsWith(evidenceDirectory + path.sep) || !directory.startsWith(path.join(runtime, "smoke") + path.sep)) throw new Error("Output/directory outside approved locations");
if (fs.existsSync(output) || fs.existsSync(directory)) throw new Error("Integrated guard test output/directory already exists");
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const originalDb = path.join(repository, "lastrivon-erp/prisma/dev.db");
const originalBefore = sha256(originalDb);
fs.mkdirSync(directory, { mode: 0o700, recursive: true });
const recorder = path.join(import.meta.dirname, "record-independent-fullscreen-course.mjs");
const cases = [
  { name: "record-rejects-preflight-only", mode: "record", permission: "preflight-only", expected: /separate recording authorization and a newly bound plan\/root/ },
  { name: "preflight-rejects-missing-permission", mode: "preflight", permission: undefined, expected: /activityPermission is missing or invalid/ },
  { name: "record-rejects-missing-permission", mode: "record", permission: undefined, expected: /activityPermission is missing or invalid/ },
];
const results = [];
for (const [index, item] of cases.entries()) {
  const planPath = path.join(directory, `plan-${index}.json`);
  const root = path.join(runtime, "roots", `course-fullscreen-guard-11-${index}`);
  const report = path.join(evidenceDirectory, `independent-fullscreen-guard-test-11-${index}.json`);
  const preflightReport = path.join(evidenceDirectory, `independent-fullscreen-guard-preflight-test-11-${index}.json`);
  fs.writeFileSync(planPath, `${JSON.stringify({ scope: item.permission === undefined ? {} : { activityPermission: item.permission } })}\n`, { flag: "wx", mode: 0o600 });
  const invoked = spawnSync(process.execPath, [recorder, "--mode", item.mode, "--plan", planPath, "--root", root, "--report", report, "--preflight-report", preflightReport], { cwd: repository, encoding: "utf8", timeout: 30000 });
  const error = String(invoked.stderr || "");
  const passed = invoked.status === 1 && item.expected.test(error) && !fs.existsSync(root) && !fs.existsSync(report) && !fs.existsSync(preflightReport);
  results.push({ name: item.name, mode: item.mode, permission: item.permission ?? null, exitStatus: invoked.status, expectedRejectionMatched: item.expected.test(error), rootCreated: fs.existsSync(root), reportCreated: fs.existsSync(report) || fs.existsSync(preflightReport), passed, sanitizedError: error.trim().slice(0, 500) });
}
const originalAfter = sha256(originalDb);
const report = {
  schemaVersion: 1,
  sessionDate: "2026-12-18",
  status: results.every((item) => item.passed) && originalAfter === originalBefore ? "passed" : "failed",
  purpose: "integrated-recorder-activity-permission-negative-tests-only",
  syntheticContent: true,
  erpData: false,
  credentialsOrCookies: false,
  candidateMedia: false,
  recorderSha256: sha256(recorder),
  activityPermissionRuntimeSha256: sha256(path.join(import.meta.dirname, "recording-activity-permission.mjs")),
  testScriptSha256: sha256(path.join(import.meta.dirname, "test-recording-activity-permission-integration.mjs")),
  cases: results,
  protectedOriginalDatabase: { sha256Before: originalBefore, sha256After: originalAfter, unchanged: originalAfter === originalBefore },
  serverStarted: false,
  browserStarted: false,
  recordingStarted: false,
  formsFilled: 0,
  formsSubmitted: 0,
  humanApproval: false,
  releaseReady: false,
};
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(report, null, 2));
if (report.status !== "passed") process.exitCode = 1;
