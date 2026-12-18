// Bounded, resumable, safeguard-equipped runner for the current-UI training flow.
// It never starts a server. Mutations require an explicit local BASE_URL, an external
// disposable DB path, a backup, and ALLOW_MUTATING_DIAGNOSTIC=YES.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("../../lastrivon-erp/node_modules/@playwright/test");
const root = path.resolve(import.meta.dirname, "../..");
const base = process.env.BASE_URL || "";
let parsedBase;
try { parsedBase = new URL(base); } catch { throw new Error("Set BASE_URL to an explicit local disposable training server"); }
if (!["127.0.0.1", "localhost", "::1"].includes(parsedBase.hostname)) throw new Error("BASE_URL must be loopback only");
if (process.env.ALLOW_MUTATING_DIAGNOSTIC !== "YES") throw new Error("Set ALLOW_MUTATING_DIAGNOSTIC=YES only for a disposable DB");
const dbPath = path.resolve(process.env.TRAINING_DB_PATH || "");
const originalDb = path.join(root, "lastrivon-erp/prisma/dev.db");
if (!process.env.TRAINING_DB_PATH || !fs.existsSync(dbPath)) throw new Error("Set TRAINING_DB_PATH to an existing disposable SQLite copy");
if (dbPath === originalDb || dbPath.startsWith(root + path.sep)) throw new Error("TRAINING_DB_PATH must be outside the Git repository and must never be prisma/dev.db");
if (!/training|disposable|course/i.test(path.basename(dbPath))) throw new Error("Disposable DB filename must identify it as training/disposable/course data");
const backup = path.resolve(process.env.TRAINING_DB_BACKUP || "");
if (!process.env.TRAINING_DB_BACKUP) throw new Error("Set TRAINING_DB_BACKUP to a separate backup path");
if (backup === dbPath || backup === originalDb) throw new Error("Backup must differ from the live and original DBs");
const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const dbBefore = hash(dbPath);
if (process.env.BACKUP_BEFORE_RUN === "YES") {
  fs.copyFileSync(dbPath, backup);
  console.log(`Backed up disposable DB to ${backup}`);
}
if (!fs.existsSync(backup)) throw new Error("Backup does not exist; set BACKUP_BEFORE_RUN=YES for the first bounded run");

// Resume data contains session cookies and is therefore local-only, never a Git artifact.
const statePath = path.resolve(process.env.FLOW_STATE_OUT || "");
if (!process.env.FLOW_STATE_OUT) throw new Error("Set FLOW_STATE_OUT to a local-only resumable state path");
if (statePath.startsWith(root + path.sep) || !/course|training|disposable/i.test(path.basename(statePath))) {
  throw new Error("FLOW_STATE_OUT must be outside Git and identify course/training/disposable state");
}
const resume = process.env.FLOW_RESUME === "1";
let previousState = null;
if (resume) {
  if (!fs.existsSync(statePath)) throw new Error("FLOW_RESUME=1 but the state file does not exist");
  previousState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (previousState.dbPath !== dbPath) throw new Error("Resume state belongs to a different disposable DB");
  process.env.FLOW_SUFFIX = previousState.ctx.suffix;
} else if (fs.existsSync(statePath)) {
  throw new Error("State file already exists; use FLOW_RESUME=1 or choose a fresh state path");
}

let executablePath = process.env.CHROMIUM_EXECUTABLE || undefined;
let args = ["--no-sandbox", "--disable-dev-shm-usage"];
if (process.env.SPARTICUZ_CHROMIUM_MODULE) {
  const chromiumPackage = (await import(pathToFileURL(path.resolve(process.env.SPARTICUZ_CHROMIUM_MODULE)).href)).default;
  executablePath = await chromiumPackage.executablePath(); args = chromiumPackage.args;
}
// Import only after safety checks and suffix restoration: course-flow validates identities at module load.
const { steps, ctx } = await import("./course-flow.mjs");
if (previousState) Object.assign(ctx, previousState.ctx);
const { autoConfirm, hooks } = await import("../../lastrivon-erp/e2e/lib.mjs");
const ids = steps.map((step) => step.id);
const start = process.env.FLOW_START ? ids.indexOf(process.env.FLOW_START) : 0;
const end = process.env.FLOW_END ? ids.indexOf(process.env.FLOW_END) : ids.length - 1;
if (start < 0 || end < 0 || end < start) throw new Error(`Invalid FLOW_START/FLOW_END; choose from ${ids.join(", ")}`);
const maxSteps = Math.min(20, Math.max(1, Number(process.env.MAX_STEPS || 8)));
let selected = steps.slice(start, end + 1).slice(0, maxSteps);
if (process.env.FLOW_ONLY) {
  const only = new Set(process.env.FLOW_ONLY.split(",").map((id) => id.trim()));
  selected = steps.filter((step) => only.has(step.id));
  for (const id of only) if (!ids.includes(id)) throw new Error(`Unknown FLOW_ONLY step ${id}`);
}
if (!selected.length || selected.length > 20) throw new Error("A run must contain between 1 and 20 steps");
if (selected.some((step) => ["user", "user-grant-revoke"].includes(step.id)) && !process.env.TRAINING_GENERATED_USER_PASSWORD) {
  throw new Error("Set TRAINING_GENERATED_USER_PASSWORD from local-only configuration before selecting disposable user steps; never commit it");
}
console.log(`Bounded run: ${selected.map((step) => step.id).join(", ")}`);

const browser = await chromium.launch({ executablePath, headless: true, args });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 }, acceptDownloads: true,
  storageState: previousState?.storageState || undefined,
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.setDefaultNavigationTimeout(30000);
autoConfirm(page);
if (previousState?.lastUrl && previousState.lastUrl !== "about:blank") {
  await page.goto(previousState.lastUrl, { waitUntil: "load" });
}
const out = path.resolve(process.env.FLOW_RESULT_OUT || "/tmp/aether-course-flow-result.json");
const screenshotDir = process.env.FLOW_SCREENSHOT_DIR ? path.resolve(process.env.FLOW_SCREENSHOT_DIR) : "";
if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
const cleanText = (text) => text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email-redacted]").replace(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/g, "[local-training-server]");
async function snapshot() {
  const main = page.locator("main");
  const scope = (await main.count()) ? main : page.locator("body");
  const text = await scope.innerText().catch(() => "");
  return {
    url: cleanText(page.url()), heading: await page.locator("h1").first().innerText().catch(() => ""),
    text: cleanText(text.slice(0, 12000)),
  };
}
async function saveState() {
  const state = {
    version: 1, dbPath, ctx, lastUrl: page.url(), storageState: await context.storageState(),
    updatedAt: new Date().toISOString(), sensitivity: "LOCAL ONLY: contains session cookies; never commit or include in media",
  };
  fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  fs.chmodSync(statePath, 0o600);
}
const results = [];
const started = Date.now();
let active = null;
const serverErrors = [];
page.on("pageerror", (error) => { if (active) active.pageErrors.push(error.message.slice(0, 500)); });
page.on("framenavigated", (frame) => {
  if (!active || frame !== page.mainFrame()) return;
  const pathname = new URL(frame.url()).pathname;
  if (pathname && !active.visited.includes(pathname)) active.visited.push(pathname);
});
page.on("download", (download) => {
  if (active) active.downloads.push({ suggestedFilename: download.suggestedFilename() });
});
page.on("response", (response) => {
  if (!active || !response.url().includes("/api/")) return;
  const item = { method: response.request().method(), path: new URL(response.url()).pathname, status: response.status() };
  active.api.push(item);
  if (response.status() >= 500) {
    const expected = active.expectedResponses.some((entry) => entry.method === item.method && entry.path === item.path && entry.status === item.status);
    if (expected) active.expectedHttp.push(item);
    else serverErrors.push({ step: active.id, ...item });
  }
});
const save = () => fs.writeFileSync(out, `${JSON.stringify({
  baseUrl: "[local-training-server]", startedAt: new Date(started).toISOString(), finishedAt: new Date().toISOString(),
  dbBefore, dbAfter: hash(dbPath), backup: "[external-disposable-backup]", selected: selected.map((step) => step.id),
  interpretation: "Current-UI diagnostic evidence. A passed step still requires review of resulting related data before course release.",
  results, serverErrors,
}, null, 2)}\n`);
for (const step of selected) {
  const began = Date.now();
  active = { id: step.id, api: [], pageErrors: [], visited: [], downloads: [], expectedHttp: [], expectedResponses: step.expectedResponses || [] };
  const result = { id: step.id, module: step.module, title: step.title, ok: false, seconds: 0, api: active.api, pageErrors: active.pageErrors, visited: active.visited, downloads: active.downloads, expectedHttp: active.expectedHttp };
  results.push(result);
  try {
    result.before = await snapshot();
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${step.id}-before.png`), fullPage: true }).catch(() => {});
    await hooks.step(step);
    const evidence = await step.run(page);
    if (evidence !== undefined) {
      const serialized = cleanText(JSON.stringify(evidence));
      result.evidence = serialized.length <= 20000 ? JSON.parse(serialized) : { truncated: true, characters: serialized.length };
    }
    result.after = await snapshot();
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${step.id}-after.png`), fullPage: true }).catch(() => {});
    result.ok = true;
    console.log(`OK ${step.id} ${((Date.now() - began) / 1000).toFixed(1)}s`);
  } catch (error) {
    result.error = cleanText(error.message.split("\n").slice(0, 10).join("\n"));
    result.after = await snapshot().catch(() => null);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${step.id}-failure.png`), fullPage: true }).catch(() => {});
    console.log(`FAIL ${step.id}: ${result.error.split("\n")[0]}`);
  } finally {
    result.seconds = (Date.now() - began) / 1000;
    await saveState().catch((error) => console.log(`STATE SAVE FAILED: ${error.message}`));
    save();
    active = null;
  }
  if (!result.ok && process.env.CONTINUE !== "1") break;
}
await browser.close();
save();
const passed = results.filter((result) => result.ok).length;
console.log(`Wrote ${out}; ${passed}/${results.length} steps passed; ${serverErrors.length} HTTP 5xx responses`);
process.exitCode = passed === results.length && results.length === selected.length && !serverErrors.length ? 0 : 1;
