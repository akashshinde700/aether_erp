// Bounded, resumable, safeguard-equipped runner for the current-UI training flow.
// It never starts a server. Mutations require an explicit local BASE_URL, an external
// disposable DB path, a backup, and ALLOW_MUTATING_DIAGNOSTIC=YES.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { chromiumLaunchOptionsFromEnv } from "./chromium-runtime.mjs";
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
fs.mkdirSync(path.dirname(backup), { recursive: true });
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

const { executablePath, args } = await chromiumLaunchOptionsFromEnv();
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

// Recording captions are explicit review input, never silently generated from English titles.
// A draft file may be used for a candidate, but recording metadata always remains unapproved.
let captionById = {};
let captionStatus = "not-applicable-diagnostic-run";
let captionSourceSha256 = null;
if (process.env.FLOW_RECORD_DIR) {
  if (!process.env.FLOW_CAPTIONS_JSON) throw new Error("Recording requires FLOW_CAPTIONS_JSON with reviewed Hindi text for every selected step; English titles are not captions");
  const captionPath = path.resolve(process.env.FLOW_CAPTIONS_JSON);
  const captionDocument = JSON.parse(fs.readFileSync(captionPath, "utf8"));
  if (captionDocument.language !== "hi") throw new Error("FLOW_CAPTIONS_JSON must declare language: hi");
  captionById = captionDocument.captions || {};
  captionStatus = String(captionDocument.status || "unapproved");
  if (!captionStatus.trim()) throw new Error("FLOW_CAPTIONS_JSON must declare its review status");
  captionSourceSha256 = hash(captionPath);
  const knownIds = new Set(ids);
  for (const id of Object.keys(captionById)) if (!knownIds.has(id)) throw new Error(`Unknown caption step ID: ${id}`);
  for (const step of selected) {
    const caption = captionById[step.id];
    if (typeof caption !== "string" || !/[\u0900-\u097f]/.test(caption)) throw new Error(`Missing Hindi Devanagari caption for ${step.id}`);
    if (caption.length < 8 || caption.length > 180) throw new Error(`Caption for ${step.id} must contain 8–180 characters`);
    if (/\[(?:SCREEN|CURSOR|EVIDENCE|FORM WALKTHROUGH)/i.test(caption) || /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(caption)) throw new Error(`Caption for ${step.id} contains a production marker or email identity`);
  }
}

// Optional media capture is deliberately separate from verification. Raw video, screenshots,
// cookies and timelines must remain in an external local-only course/training directory.
const recordDir = process.env.FLOW_RECORD_DIR ? path.resolve(process.env.FLOW_RECORD_DIR) : "";
if (recordDir) {
  if (recordDir.startsWith(root + path.sep) || !/course|training|disposable/i.test(recordDir)) {
    throw new Error("FLOW_RECORD_DIR must be outside Git and identify course/training/disposable media");
  }
  if (process.env.FLOW_SCREENSHOT_DIR && path.resolve(process.env.FLOW_SCREENSHOT_DIR).startsWith(root + path.sep)) {
    throw new Error("Raw recording screenshots must remain outside Git");
  }
  fs.mkdirSync(recordDir, { recursive: true });
}
const recording = Boolean(recordDir);
let recordingWallStart = 0;
const timeline = [];
const timelinePath = recording ? path.join(recordDir, "timeline.json") : "";
let recordingMetadata = null;
const overlaySource = recording
  ? fs.readFileSync(new URL("./recording-overlay.js", import.meta.url), "utf8")
  : "";
const devanagariFontPath = path.join(root, "training-video/runtime/fonts/NotoSansDevanagari.woff2");
if (recording && !fs.existsSync(devanagariFontPath)) throw new Error("Recording requires the licensed full Noto Devanagari WOFF2 font; refusing to produce blank Hindi captions");
const devanagariFontData = recording
  ? `data:font/woff2;base64,${fs.readFileSync(devanagariFontPath).toString("base64")}`
  : "";
const overlayInitSource = recording
  ? `window.__trainingDevanagariFont=${JSON.stringify(devanagariFontData)};\n${overlaySource}`
  : "";
const slowMo = recording ? Math.max(0, Number(process.env.FLOW_SLOW_MO || 180)) : 0;
const leadHold = recording ? Math.max(0, Number(process.env.FLOW_LEAD_HOLD_MS || 650)) : 0;
const resultHold = recording ? Math.max(0, Number(process.env.FLOW_RESULT_HOLD_MS || 1800)) : 0;
const stepTimeoutSetting = Number(process.env.FLOW_STEP_TIMEOUT_MS || 180000);
const stepTimeoutMs = Number.isFinite(stepTimeoutSetting) ? Math.min(300000, Math.max(15000, stepTimeoutSetting)) : 180000;

if (process.env.FLOW_PREFLIGHT_ONLY === "YES") {
  console.log(`Preflight only: ${selected.length} selected step(s) validated; no browser, mutation, step result or video was created`);
  process.exit(0);
}
const browser = await chromium.launch({ executablePath, headless: true, args, slowMo });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 }, acceptDownloads: true,
  storageState: previousState?.storageState || undefined,
  ...(recording ? { recordVideo: { dir: recordDir, size: { width: 1440, height: 900 } } } : {}),
});
let page;
if (recording) {
  await context.exposeFunction("__trainingCaptureZoom", async (rect) => {
    if (!page) return null;
    const clip = {
      x: Math.max(0, Math.floor(rect.x - 12)), y: Math.max(0, Math.floor(rect.y - 12)),
      width: Math.max(24, Math.ceil(rect.width + 24)), height: Math.max(20, Math.ceil(rect.height + 24)),
    };
    clip.width = Math.min(clip.width, 1440 - clip.x);
    clip.height = Math.min(clip.height, 900 - clip.y);
    await page.evaluate(() => document.querySelectorAll("[data-training-overlay]").forEach((el) => { el.style.visibility = "hidden"; }));
    try {
      const buffer = await page.screenshot({ clip, timeout: 8000 });
      return `data:image/png;base64,${buffer.toString("base64")}`;
    } finally {
      await page.evaluate(() => document.querySelectorAll("[data-training-overlay]").forEach((el) => { el.style.visibility = "visible"; }));
    }
  });
  await context.addInitScript({ content: overlayInitSource });
}
recordingWallStart = Date.now();
page = await context.newPage();
page.setDefaultTimeout(15000);
page.setDefaultNavigationTimeout(30000);
autoConfirm(page);
let currentCaption = "";
const applyCaption = async () => {
  if (!currentCaption || page.isClosed()) return;
  let outerTimer;
  try {
    // page.evaluate has no default timeout. Bound both the browser font wait and
    // the Node-side call; never silently record a fallback-font/missing caption.
    await Promise.race([
      page.evaluate(async (text) => {
        if (typeof window.__trainingSetCaption !== "function") throw new Error("Training caption overlay is unavailable");
        if (document.fonts?.load) {
          let fontTimer;
          try {
            await Promise.race([
              document.fonts.load('600 18px "Training Devanagari"', text),
              new Promise((_, reject) => { fontTimer = setTimeout(() => reject(new Error("Devanagari font load timed out")), 4000); }),
            ]);
          } finally { clearTimeout(fontTimer); }
        }
        if (document.fonts && !document.fonts.check('600 18px "Training Devanagari"', text)) {
          throw new Error("Devanagari font is unavailable for the caption text");
        }
        window.__trainingSetCaption(text);
        const caption = document.getElementById("training-caption");
        if (!caption || getComputedStyle(caption).display === "none" || !caption.textContent.trim()) {
          throw new Error("Caption did not become visible after navigation");
        }
      }, currentCaption),
      new Promise((_, reject) => { outerTimer = setTimeout(() => reject(new Error("Caption application timed out")), 8000); }),
    ]);
  } catch (error) {
    failClosed(`Caption/font setup failed: ${String(error.message || error).slice(0, 300)}`);
  } finally { clearTimeout(outerTimer); }
};
if (recording) {
  hooks.step = async (step) => {
    currentCaption = captionById[step.id];
    await applyCaption();
    // Do not hold on an initial about:blank page. A real initial navigation below
    // supplies the first meaningful frame; residual encoder lead-in is measured
    // and trimmed during media review rather than mistaken for course content.
    if (page.url() !== "about:blank") await page.waitForTimeout(leadHold);
  };
  hooks.pause = async (kind) => {
    await applyCaption();
    const delay = kind === "look" ? Math.max(650, slowMo * 3) : kind === "result" ? resultHold : Math.max(220, slowMo);
    await page.waitForTimeout(delay);
  };
}
const initialUrl = previousState?.lastUrl && previousState.lastUrl !== "about:blank"
  ? previousState.lastUrl
  : new URL("/login", base).href;
await page.goto(initialUrl, { waitUntil: "load" });
const out = path.resolve(process.env.FLOW_RESULT_OUT || "/tmp/aether-course-flow-result.json");
const screenshotDir = process.env.FLOW_SCREENSHOT_DIR ? path.resolve(process.env.FLOW_SCREENSHOT_DIR) : "";
if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
const cleanText = (text) => text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email-redacted]").replace(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/g, "[local-training-server]");
async function snapshot() {
  const main = page.locator("main");
  const scope = (await main.count()) ? main : page.locator("body");
  const text = await scope.innerText().catch(() => "");
  const headingLocator = page.locator("h1").first();
  const heading = await headingLocator.count() ? await headingLocator.innerText().catch(() => "") : "";
  return {
    url: cleanText(page.url()), heading: cleanText(heading),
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
let fatalRunError = null;
const serverErrors = [];
const unattributedPageErrors = [];
const stateErrors = [];
const failClosed = (message) => {
  const clean = cleanText(String(message).slice(0, 500));
  if (!fatalRunError) fatalRunError = clean;
  console.error(`FAIL-CLOSED: ${clean}`);
  // Event handlers cannot throw into the awaited step. Closing the page makes the
  // current browser operation reject immediately; the step/final exit gates also
  // retain the original error if the browser had already finished that operation.
  void page.close({ runBeforeUnload: false }).catch(() => {});
};
page.on("pageerror", (error) => {
  const message = cleanText(error.message.slice(0, 500));
  if (active) active.pageErrors.push(message);
  else unattributedPageErrors.push(message);
  failClosed(`Unexpected browser page error${active ? ` during ${active.id}` : ""}: ${message}`);
});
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
    else {
      serverErrors.push({ step: active.id, ...item });
      failClosed(`Unexpected server response during ${active.id}: ${item.method} ${item.path} returned ${item.status}`);
    }
  }
});
const save = () => fs.writeFileSync(out, `${JSON.stringify({
  baseUrl: "[local-training-server]", startedAt: new Date(started).toISOString(), finishedAt: new Date().toISOString(),
  dbBefore, dbAfter: hash(dbPath), backup: "[external-disposable-backup]", selected: selected.map((step) => step.id),
  interpretation: "Current-UI diagnostic evidence. A passed step still requires review of resulting related data before course release.",
  stepTimeoutMs,
  recording: recordingMetadata,
  results, serverErrors, unattributedPageErrors, stateErrors,
  fatalRunError: fatalRunError ? cleanText(fatalRunError) : null,
}, null, 2)}\n`);
for (const step of selected) {
  const began = Date.now();
  active = { id: step.id, api: [], pageErrors: [], visited: [], downloads: [], expectedHttp: [], expectedResponses: step.expectedResponses || [] };
  const result = { id: step.id, module: step.module, title: step.title, ok: false, seconds: 0, api: active.api, pageErrors: active.pageErrors, visited: active.visited, downloads: active.downloads, expectedHttp: active.expectedHttp };
  results.push(result);
  let stepTimer;
  let stepTimeoutMessage = "";
  try {
    result.before = await snapshot();
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${step.id}-before.png`), fullPage: true }).catch(() => {});
    await hooks.step(step);
    const evidence = await Promise.race([
      step.run(page),
      new Promise((_, reject) => {
        stepTimeoutMessage = `Step ${step.id} exceeded the ${stepTimeoutMs}ms watchdog`;
        stepTimer = setTimeout(() => reject(new Error(stepTimeoutMessage)), stepTimeoutMs);
      }),
    ]);
    if (fatalRunError) throw new Error(fatalRunError);
    if (evidence !== undefined) {
      const serialized = cleanText(JSON.stringify(evidence));
      result.evidence = serialized.length <= 20000 ? JSON.parse(serialized) : { truncated: true, characters: serialized.length };
    }
    result.after = await snapshot();
    if (fatalRunError) throw new Error(fatalRunError);
    if (recording) await applyCaption();
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${step.id}-after.png`), fullPage: true }).catch(() => {});
    result.ok = active.pageErrors.length === 0;
    console.log(`OK ${step.id} ${((Date.now() - began) / 1000).toFixed(1)}s`);
  } catch (error) {
    if (stepTimeoutMessage && error.message === stepTimeoutMessage) failClosed(error.message);
    result.ok = false;
    result.error = cleanText((fatalRunError || error.message).split("\n").slice(0, 10).join("\n"));
    result.after = await snapshot().catch(() => null);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${step.id}-failure.png`), fullPage: true }).catch(() => {});
    console.log(`FAIL ${step.id}: ${result.error.split("\n")[0]}`);
  } finally {
    clearTimeout(stepTimer);
    if (recording) {
      await applyCaption();
      await page.waitForTimeout(resultHold).catch(() => {});
    }
    if (active.pageErrors.length || fatalRunError) result.ok = false;
    result.seconds = (Date.now() - began) / 1000;
    if (recording) {
      timeline.push({
        id: step.id, module: step.module, title: step.title, ok: result.ok,
        startMs: Math.max(0, began - recordingWallStart), endMs: Math.max(0, Date.now() - recordingWallStart),
        beforeHeading: cleanText(result.before?.heading || ""), afterHeading: cleanText(result.after?.heading || ""),
        error: result.error ? cleanText(result.error.split("\n")[0]) : null,
      });
      fs.writeFileSync(timelinePath, `${JSON.stringify({ sensitivity: "LOCAL ONLY", steps: timeline }, null, 2)}\n`, { mode: 0o600 });
    }
    await saveState().catch((error) => {
      const message = cleanText(error.message.slice(0, 500));
      stateErrors.push({ step: step.id, error: message });
      result.ok = false;
      console.log(`STATE SAVE FAILED: ${message}`);
    });
    save();
    active = null;
  }
  if (fatalRunError) break;
  if (!result.ok && process.env.CONTINUE !== "1") break;
}
const video = page.video();
await browser.close();
if (recording && video) {
  const source = await video.path();
  const slug = (value) => value.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 70);
  const filename = `segment-${slug(selected[0].id)}-to-${slug(selected.at(-1).id)}.webm`;
  const destination = path.join(recordDir, filename);
  fs.renameSync(source, destination);
  fs.chmodSync(destination, 0o600);
  recordingMetadata = {
    file: filename, width: 1440, height: 900, sensitivity: "LOCAL ONLY: redact and review before release",
    wallDurationMs: Date.now() - recordingWallStart, timelineFile: "timeline.json",
    cursorHighlight: true, controlZoom: true, privateDataRedaction: true,
    devanagariFontEmbedded: true, devanagariFont: "Noto Sans Devanagari full variable font (OFL)",
    captionLanguage: "hi", captionInputStatus: captionStatus, captionSourceSha256,
    approval: "not-approved",
  };
  fs.writeFileSync(path.join(recordDir, "recording.json"), `${JSON.stringify(recordingMetadata, null, 2)}\n`, { mode: 0o600 });
}
save();
const passed = results.filter((result) => result.ok).length;
const clean = passed === results.length && results.length === selected.length
  && results.every((result) => result.pageErrors.length === 0)
  && !serverErrors.length && !unattributedPageErrors.length && !stateErrors.length && !fatalRunError;
console.log(`Wrote ${out}; ${passed}/${results.length} steps passed; ${serverErrors.length} unexpected server responses; ${unattributedPageErrors.length} unattributed page errors`);
process.exitCode = clean ? 0 : 1;
