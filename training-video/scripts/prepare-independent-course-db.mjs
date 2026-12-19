#!/usr/bin/env node
// Prepare one fresh, independent disposable course fixture. Never rerun on an
// existing root: the unified seed wipes its configured database.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
const bcrypt = require("../../lastrivon-erp/node_modules/bcryptjs");
const repository = path.resolve(import.meta.dirname, "../..");
const app = path.join(repository, "lastrivon-erp");
const evidenceDirectory = path.join(repository, "training-video/evidence");
const originalDb = path.join(app, "prisma/dev.db");
const arguments_ = process.argv.slice(2);
const valueAfter = (name, fallback = "") => {
  const index = arguments_.indexOf(name);
  return index >= 0 ? arguments_[index + 1] : fallback;
};
const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const clean = (value) => String(value)
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email-redacted]")
  .replace(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/g, "[local-training-server]")
  .replace(/\/tmp\/[^\s"']+/g, "[external-local-path]")
  .replace(/\/home\/[^\s"']+/g, "[workspace-path]");
const shellQuote = (value) => `'${String(value).replace(/'/g, `'"'"'`)}'`;

const root = path.resolve(valueAfter("--root"));
const expectedOriginal = valueAfter("--expected-original-sha256");
const chromiumModule = path.resolve(valueAfter("--chromium-module"));
const reportPath = path.resolve(valueAfter("--report", path.join(repository, "training-video/evidence/independent-course-preparation.json")));
const scopeEvidencePath = path.resolve(valueAfter("--scope-evidence"));
const activityDecisionPath = path.resolve(valueAfter("--activity-decision"));
const scenarioId = valueAfter("--scenario-id");
const captionsPath = path.join(repository, "training-video/scripts/course-captions.hi.DRAFT.json");
const ignoredRuntimeRoot = path.join(repository, "training-video/runtime");
const inside = (parent, candidate) => {
  const relative = path.relative(parent, candidate);
  return Boolean(relative) && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative);
};
if (!root || !expectedOriginal || !valueAfter("--chromium-module") || !valueAfter("--scope-evidence") || !valueAfter("--activity-decision") || !scenarioId) throw new Error("Require --root, --expected-original-sha256, --chromium-module, --scope-evidence, --activity-decision and --scenario-id");
if (!fs.existsSync(scopeEvidencePath) || !fs.existsSync(activityDecisionPath)) throw new Error("Storage/privacy scope or activity-decision evidence does not exist");
if (![reportPath, scopeEvidencePath, activityDecisionPath].every((file) => file.startsWith(evidenceDirectory + path.sep))) throw new Error("Preparation report, scope and activity-decision evidence must be inside training-video/evidence");
const scopeEvidence = JSON.parse(fs.readFileSync(scopeEvidencePath, "utf8"));
const activityDecision = JSON.parse(fs.readFileSync(activityDecisionPath, "utf8"));
const activityPermission = activityDecision.successorActivity?.permission;
const preparationRecordingAuthorized = activityPermission === "one-candidate";
if (!["preflight-only", "one-candidate"].includes(activityPermission) || activityDecision.successorScenarioId !== scenarioId || activityDecision.successorActivity?.freshRootAndFrozenPlanAllowed !== true || activityDecision.successorActivity?.onePreflightAllowed !== true || activityDecision.successorActivity?.recordingAllowed !== preparationRecordingAuthorized || activityDecision.successorActivity?.formSubmissionAllowed !== preparationRecordingAuthorized || activityDecision.successorActivity?.driveUploadAllowed !== false || activityDecision.successorActivity?.publicSharingAllowed !== false) throw new Error("Current activity decision does not authorize this fresh disposable preparation");
if (activityPermission === "preflight-only" && activityDecision.successorActivity?.narrationOrReleaseAllowed !== false) throw new Error("Preflight-only preparation requires narration and release to remain forbidden");
const scenarioSuffix = scenarioId.match(/(\d+)$/)?.[1];
if (!scenarioSuffix || !root.endsWith(`-${scenarioSuffix}`)) throw new Error("Disposable root does not match the authorized successor scenario");
if (scopeEvidence.explicitUserDecisions?.independentLocalRecordingPrivacy !== "approved" || scopeEvidence.explicitUserDecisions?.driveUpload !== "not-approved" || scopeEvidence.explicitUserDecisions?.publicSharing !== "not-approved") throw new Error("Independent local-only recording scope is not authorized");
if (scopeEvidence.recordingScope?.historicalDriversResultsSegmentsOrCompletedMutationsMayBeRerun !== false || scopeEvidence.recordingScope?.originalFixtureMayBeMutated !== false || scopeEvidence.recordingScope?.freshDisposableDbStateAndOutputRequired !== true || scopeEvidence.recordingScope?.credentialCookieAndSessionStateExclusionRequired !== true) throw new Error("Disposable preparation privacy guards are incomplete");
const rawMediaStorage = scopeEvidence.recordingScope?.rawMediaStorage;
const rootInIgnoredRuntime = inside(ignoredRuntimeRoot, root);
if (!["external-local-only", "git-ignored-workspace-local-only"].includes(rawMediaStorage)) throw new Error("Unsupported raw-media storage scope");
if (rawMediaStorage === "external-local-only" && (root === repository || root.startsWith(repository + path.sep))) throw new Error("External-scope disposable root must be outside Git");
if (rawMediaStorage === "git-ignored-workspace-local-only") {
  if (!rootInIgnoredRuntime) throw new Error("Ignored-runtime scope requires a fresh descendant of training-video/runtime");
  if (scopeEvidence.storageAuthorization?.userDelegatedChoice !== true || scopeEvidence.storageAuthorization?.gitIgnored !== true) throw new Error("Ignored-runtime storage authorization evidence is incomplete");
  if (!fs.readFileSync(path.join(repository, ".gitignore"), "utf8").split(/\r?\n/).includes("/training-video/runtime/")) throw new Error("training-video/runtime must remain Git-ignored");
}
if (root === repository || (!rootInIgnoredRuntime && root.startsWith(repository + path.sep))) throw new Error("Disposable root must be external or inside the explicitly approved ignored runtime");
if (!/course|training|disposable/i.test(path.basename(root))) throw new Error("Root basename must identify course/training/disposable data");
if (fs.existsSync(root)) throw new Error("Root already exists; choose a fresh root and never rerun the seed on this fixture");
if (fs.existsSync(reportPath)) throw new Error("Report already exists; choose a fresh report path");
if (!fs.existsSync(chromiumModule)) throw new Error("Chromium module does not exist");
const originalBefore = hash(originalDb);
if (originalBefore !== expectedOriginal) throw new Error("Original fixture SHA-256 does not match the expected protected value");

fs.mkdirSync(root, { mode: 0o700 });
fs.chmodSync(root, 0o700);
for (const directory of ["state", "segments", "results", "screenshots", "config", "tmp"]) fs.mkdirSync(path.join(root, directory), { mode: 0o700 });
const dbPath = path.join(root, "disposable-course.db");
const pristineCopy = path.join(root, "original-fixture-copy.db");
const backupPath = path.join(root, "disposable-course-backup.db");
fs.copyFileSync(originalDb, pristineCopy);
// The protected fixture is intentionally historical and may have an older schema.
// Create a new empty disposable DB from the current schema instead of migrating or
// seeding over that historical copy. This also keeps the two databases independent.
if (hash(pristineCopy) !== originalBefore) throw new Error("Pristine fixture copy hash mismatch");
if (fs.existsSync(dbPath)) throw new Error("Disposable DB must start as a new empty path");

const roleSeeds = [
  ["ADMIN", "admin@shreeforge.example.com", "SEED_ADMIN_PASSWORD"],
  ["MANAGER", "manager@shreeforge.example.com", "SEED_MANAGER_PASSWORD"],
  ["STAFF", "staff@shreeforge.example.com", "SEED_STAFF_PASSWORD"],
  ["PROJECT_ENGINEER", "pe.rahul@shreeforge.example.com", "SEED_ENGINEER_PASSWORD"],
  ["DEPARTMENT_HEAD", "dh.suresh@shreeforge.example.com", "SEED_DEPT_PASSWORD"],
  ["OPERATOR", "op.ganesh@shreeforge.example.com", "SEED_OPERATOR_PASSWORD"],
  ["VENDOR", "vendor.s0001@shreeforge.example.com", "SEED_VENDOR_PASSWORD"],
];
const secrets = Object.fromEntries(roleSeeds.map(([, , key]) => [key, crypto.randomBytes(18).toString("hex")]));
secrets.SEED_HSN_PASSWORD = crypto.randomBytes(18).toString("hex");
const generatedUserPassword = crypto.randomBytes(18).toString("hex");
const jwtSecret = crypto.randomBytes(32).toString("hex");
const suffix = crypto.randomBytes(4).toString("hex").toUpperCase();
const trainingUsers = roleSeeds.map(([role, email, key]) => [role, email, secrets[key]]);
const databaseUrl = `file:${dbPath}`;
const schemaLog = path.join(root, "config/prisma-schema.log");
const schema = spawnSync("npx", ["prisma", "db", "push", "--skip-generate", "--accept-data-loss"], {
  cwd: app,
  env: { ...process.env, DATABASE_URL: databaseUrl, NODE_ENV: "development" },
  text: true,
  maxBuffer: 10 * 1024 * 1024,
});
fs.writeFileSync(schemaLog, `${schema.stdout || ""}\n${schema.stderr || ""}`, { mode: 0o600 });
if (hash(originalDb) !== originalBefore || hash(pristineCopy) !== originalBefore) throw new Error("CRITICAL: protected original or pristine copy changed during schema push");
if (schema.error || schema.status !== 0 || !fs.existsSync(dbPath)) throw new Error(`Disposable schema creation failed; preserve this root and use a fresh root for any retry: ${clean(schema.error?.message || schema.stderr).slice(0, 1000)}`);
const generateLog = path.join(root, "config/prisma-generate.log");
const generated = spawnSync("npm", ["run", "db:generate"], {
  cwd: app,
  env: { ...process.env, DATABASE_URL: databaseUrl, NODE_ENV: "development" },
  text: true,
  maxBuffer: 10 * 1024 * 1024,
});
fs.writeFileSync(generateLog, `${generated.stdout || ""}\n${generated.stderr || ""}`, { mode: 0o600 });
if (hash(originalDb) !== originalBefore) throw new Error("CRITICAL: protected original DB changed during Prisma generate");
if (generated.error || generated.status !== 0) throw new Error(`Prisma generate failed; preserve this root and use a fresh root for any retry: ${clean(generated.error?.message || generated.stderr).slice(0, 1000)}`);
const seedLog = path.join(root, "config/seed.log");
const seeded = spawnSync("npm", ["run", "db:seed"], {
  cwd: app,
  env: { ...process.env, ...secrets, DATABASE_URL: databaseUrl, NODE_ENV: "development", JWT_SECRET: jwtSecret },
  text: true,
  maxBuffer: 10 * 1024 * 1024,
});
fs.writeFileSync(seedLog, `${seeded.stdout || ""}\n${seeded.stderr || ""}`, { mode: 0o600 });
const originalAfterSeed = hash(originalDb);
if (originalAfterSeed !== originalBefore) throw new Error("CRITICAL: protected original DB changed during disposable seed");
if (seeded.error || seeded.status !== 0) throw new Error(`Disposable seed failed; preserve this root and use a fresh root for any retry: ${clean(seeded.error?.message || seeded.stderr).slice(0, 1000)}`);
if (hash(pristineCopy) !== originalBefore) throw new Error("Pristine fixture copy changed");
const seededHash = hash(dbPath);
if (seededHash === originalBefore) throw new Error("Seed did not create an independent fixture");
const seededDatabase = new DatabaseSync(dbPath, { readOnly: true });
const userColumns = seededDatabase.prepare('PRAGMA table_info("User")').all().map((row) => row.name);
const partyColumns = seededDatabase.prepare('PRAGMA table_info("Party")').all().map((row) => row.name);
seededDatabase.close();
for (const column of ["partyId", "canApproveHsn", "departmentId"]) if (!userColumns.includes(column)) throw new Error(`Seeded User schema lacks ${column}`);
if (!partyColumns.includes("type") || !partyColumns.includes("isActive")) throw new Error("Seeded Party schema lacks vendor-scope columns");
fs.copyFileSync(dbPath, backupPath);

const database = new DatabaseSync(dbPath, { readOnly: true });
const rows = database.prepare('SELECT email, role, passwordHash, isActive, partyId, departmentId FROM "User"').all();
database.close();
const validatedRoles = [];
for (const [role, email, key] of roleSeeds) {
  const row = rows.find((candidate) => candidate.email === email && candidate.role === role);
  if (!row || !Boolean(row.isActive)) throw new Error(`Missing/inactive disposable role ${role}`);
  if (!bcrypt.compareSync(secrets[key], row.passwordHash)) throw new Error(`Disposable credential verification failed for ${role}`);
  if (role === "VENDOR" && !row.partyId) throw new Error("Disposable VENDOR has no party scope");
  if (["DEPARTMENT_HEAD", "OPERATOR"].includes(role) && !row.departmentId) throw new Error(`Disposable ${role} has no department scope`);
  validatedRoles.push(role);
}

const statePath = path.join(root, "state/independent-course-disposable-state.json");
const recordDir = path.join(root, "segments/independent-001-login");
const screenshotDir = path.join(root, "screenshots/independent-001");
const resultPath = path.join(root, "results/independent-001.json");
const localEnv = path.join(root, "config/local.env");
const values = {
  ...secrets,
  TRAINING_GENERATED_USER_PASSWORD: generatedUserPassword,
  JWT_SECRET: jwtSecret,
  TRAINING_USERS_JSON: JSON.stringify(trainingUsers),
  DATABASE_URL: databaseUrl,
  NODE_ENV: "development",
  BASE_URL: "http://127.0.0.1:3100",
  ALLOW_MUTATING_DIAGNOSTIC: "YES",
  TRAINING_DB_PATH: dbPath,
  TRAINING_DB_BACKUP: backupPath,
  FLOW_STATE_OUT: statePath,
  FLOW_SUFFIX: suffix,
  FLOW_ONLY: "login",
  MAX_STEPS: "1",
  FLOW_RECORD_DIR: recordDir,
  FLOW_SCREENSHOT_DIR: screenshotDir,
  FLOW_RESULT_OUT: resultPath,
  FLOW_CAPTIONS_JSON: captionsPath,
  SPARTICUZ_CHROMIUM_MODULE: chromiumModule,
  SPARTICUZ_USE_BUNDLED_LIBS: "YES",
  TMPDIR: path.join(root, "tmp"),
};
fs.writeFileSync(localEnv, `${Object.entries(values).map(([key, value]) => `export ${key}=${shellQuote(value)}`).join("\n")}\n`, { mode: 0o600 });
fs.chmodSync(localEnv, 0o600);
const originalFinal = hash(originalDb);
if (originalFinal !== originalBefore) throw new Error("CRITICAL: protected original DB changed during preparation");

const report = {
  sessionDate: process.env.SESSION_DATE || new Date().toISOString().slice(0, 10),
  status: "prepared",
  scenarioId,
  scenarioClass: "new-independent-disposable-fixture",
  disposableRoot: path.relative(repository, root),
  activityDecision: { evidence: path.relative(repository, activityDecisionPath), sha256: hash(activityDecisionPath), permission: activityPermission },
  historicalResultsModified: false,
  firstResultFile: "independent-001.json",
  originalFixture: { sha256Before: originalBefore, sha256After: originalFinal, unchanged: true },
  pristineCopySha256: hash(pristineCopy),
  schemaCreation: "current Prisma schema pushed only to a new empty disposable DB; historical fixture was not migrated",
  prismaGenerateStatus: "passed-on-disposable-database-url",
  seededUserColumns: userColumns,
  seededDisposableSha256: seededHash,
  preRecordingBackupSha256: hash(backupPath),
  validatedRoles,
  credentialVerification: "bcrypt compare passed for all seven roles; emails, passwords, hashes and session secrets are not included in this report",
  localConfig: { location: rawMediaStorage, permissions: "0600", includedInReport: false },
  storageAuthorization: { evidence: path.relative(repository, scopeEvidencePath), sha256: hash(scopeEvidencePath), rawMediaStorage, gitIgnored: rootInIgnoredRuntime },
  recordingStarted: false,
  serverStarted: false,
  recordedCoverageGranted: false,
  humanApproval: false,
  releaseReady: false,
  retryRule: "Never rerun seed on this root. Preserve failures and choose a fresh approved local root/report for any retry.",
};
fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
