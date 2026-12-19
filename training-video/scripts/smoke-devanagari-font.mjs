#!/usr/bin/env node
// Blank-page Chromium smoke for the actual recording overlay and packaged font.
// No ERP server, credentials, database, mutation or course approval is involved.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { chromium } from "../../lastrivon-erp/node_modules/@playwright/test/index.mjs";
import { chromiumLaunchOptionsFromEnv } from "./chromium-runtime.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const args = process.argv.slice(2);
const valueAfter = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const fontPath = path.resolve(valueAfter("--font", path.join(root, "training-video/runtime/fonts/NotoSansDevanagari.woff2")));
const captionsPath = path.resolve(valueAfter("--captions", path.join(root, "training-video/scripts/course-captions.hi.DRAFT.json")));
const outputPath = path.resolve(valueAfter("--output", path.join(root, "training-video/evidence/font-browser-smoke.json")));
const screenshotArgument = valueAfter("--screenshot-dir", "");
const screenshotDir = screenshotArgument ? path.resolve(screenshotArgument) : "";
if (screenshotDir && (screenshotDir === root || screenshotDir.startsWith(root + path.sep))) throw new Error("Smoke screenshots must remain outside Git");
if (screenshotDir && fs.existsSync(screenshotDir) && fs.readdirSync(screenshotDir).length) throw new Error("Screenshot directory must be fresh/empty");
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const captionDocument = JSON.parse(fs.readFileSync(captionsPath, "utf8"));
const captions = captionDocument.captions || {};
const fontData = fs.readFileSync(fontPath).toString("base64");
const overlaySource = fs.readFileSync(path.join(root, "training-video/scripts/recording-overlay.js"), "utf8");
const representativeIds = ["login", "user-grant-revoke", "capstone-seven-roles"];
const report = {
  sessionDate: process.env.SESSION_DATE || new Date().toISOString().slice(0, 10),
  status: "running",
  scope: "Blank-page Chromium smoke of the actual recording overlay; no ERP server, DB, mutation, narration, synchronization or human approval",
  fontSha256: hash(fs.readFileSync(fontPath)),
  captionFileSha256: hash(fs.readFileSync(captionsPath)),
  captionCount: Object.keys(captions).length,
  failures: [],
  pageErrors: [],
  screenshots: [],
  visualReviewStatus: "not-reviewed",
  shapingApproved: false,
  humanApproval: false,
  releaseReady: false,
};
let browser;
try {
  const options = await chromiumLaunchOptionsFromEnv();
  report.bundledLibrariesUsed = Boolean(options.bundledLibraryPath);
  browser = await chromium.launch({ ...options, headless: true });
  report.chromiumVersion = browser.version();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript({ content: `window.__trainingDevanagariFont=${JSON.stringify(`data:font/woff2;base64,${fontData}`)};\n${overlaySource}` });
  const page = await context.newPage();
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await page.route("https://font-smoke.invalid/", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><html><head><meta charset=\"utf-8\"><title>Devanagari overlay smoke</title></head><body><main>Blank font smoke — no ERP data</main></body></html>",
  }));
  // A real intercepted navigation preserves the init-script/DOMContentLoaded
  // ordering; document.write/setContent can discard the overlay's listener.
  await page.goto("https://font-smoke.invalid/");
  await page.waitForFunction(() => typeof window.__trainingSetCaption === "function" && document.getElementById("training-caption"));
  report.initialOverlay = await page.evaluate(() => {
    const cursor = document.getElementById("training-cursor");
    const highlight = document.getElementById("training-highlight");
    const rect = cursor?.getBoundingClientRect();
    return {
      cursorDisplay: cursor ? getComputedStyle(cursor).display : "missing",
      cursorRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
      highlightDisplay: highlight ? getComputedStyle(highlight).display : "missing",
    };
  });
  if (report.initialOverlay.cursorDisplay !== "none" || report.initialOverlay.highlightDisplay !== "none") {
    report.failures.push({ harness: "Initial navigation painted a cursor/highlight artifact", ...report.initialOverlay });
  }
  report.fontFaces = await page.evaluate(() => [...document.fonts].map((face) => ({ family: face.family, status: face.status, weight: face.weight })));
  for (const [id, text] of Object.entries(captions)) {
    const result = await page.evaluate(async (value) => {
      window.__trainingSetCaption(value);
      await document.fonts.load('600 18px "Training Devanagari"', value);
      const element = document.getElementById("training-caption");
      const style = getComputedStyle(element);
      return {
        loaded: document.fonts.check('600 18px "Training Devanagari"', value),
        display: style.display,
        fontSize: style.fontSize,
        fontFamily: style.fontFamily,
        width: element.getBoundingClientRect().width,
        textPreserved: element.textContent === value,
      };
    }, text);
    if (!result.loaded || result.display === "none" || result.fontSize !== "18px" || !(result.width > 0) || !result.textPreserved) {
      report.failures.push({ id, ...result });
    }
  }
  if (screenshotDir) {
    fs.mkdirSync(screenshotDir, { recursive: true });
    for (const id of representativeIds) {
      if (!captions[id]) throw new Error(`Missing representative caption ${id}`);
      await page.evaluate((text) => window.__trainingSetCaption(text), captions[id]);
      const destination = path.join(screenshotDir, `${id}.png`);
      await page.screenshot({ path: destination, fullPage: true });
      report.screenshots.push({ id, sha256: hash(fs.readFileSync(destination)), bytes: fs.statSync(destination).size });
    }
  }
  report.status = report.failures.length || report.pageErrors.length ? "failed" : "passed";
} catch (error) {
  report.status = "failed";
  report.failures.push({ harness: error.message.split("\n").slice(0, 5).join("\n") });
} finally {
  if (browser) await browser.close();
}
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
if (report.status !== "passed") process.exitCode = 1;
