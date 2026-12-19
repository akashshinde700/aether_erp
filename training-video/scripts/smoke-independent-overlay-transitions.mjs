#!/usr/bin/env node
// Synthetic-only overlay transition regression. No ERP server, database,
// credentials, cookies, course media, narration, or human approval is involved.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../../lastrivon-erp/node_modules/@playwright/test/index.mjs";
import { chromiumLaunchOptionsFromEnv } from "./chromium-runtime.mjs";
import { ffmpegPreflight, sanitize, sha256, verifyRecordedVideo } from "./independent-course-runtime.mjs";

const repository = path.resolve(import.meta.dirname, "../..");
const ignoredRuntimeRoot = path.join(repository, "training-video/runtime");
const evidenceDirectory = path.join(repository, "training-video/evidence");
const inside = (parent, candidate) => {
  const relative = path.relative(parent, path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative);
};
const args = process.argv.slice(2);
const valueAfter = (name) => {
  const index = args.indexOf(name);
  if (index < 0 || !args[index + 1]) throw new Error(`Missing ${name}`);
  return path.resolve(args[index + 1]);
};
const outputPath = valueAfter("--output");
const externalDir = valueAfter("--external-dir");
const scopeEvidencePath = valueAfter("--scope-evidence");
const overlayPath = valueAfter("--overlay");
if (!outputPath.startsWith(evidenceDirectory + path.sep) || !scopeEvidencePath.startsWith(evidenceDirectory + path.sep)) throw new Error("Output and scope evidence must be inside training-video/evidence");
if (path.dirname(overlayPath) !== path.join(repository, "training-video/scripts")) throw new Error("Overlay must be the bound training-video script");
if (fs.existsSync(outputPath) || fs.existsSync(externalDir)) throw new Error("Fresh output and synthetic directory are required");
const scopeEvidence = JSON.parse(fs.readFileSync(scopeEvidencePath, "utf8"));
const authorizedStorage = scopeEvidence.recordingScope?.rawMediaStorage;
const dirInIgnoredRuntime = inside(ignoredRuntimeRoot, externalDir);
const rawStorage = dirInIgnoredRuntime ? "git-ignored-workspace-local-only" : "external-local-only";
if (!["external-local-only", "git-ignored-workspace-local-only"].includes(authorizedStorage) || authorizedStorage !== rawStorage) throw new Error("Synthetic directory does not match authorized storage");
if (rawStorage === "git-ignored-workspace-local-only" && (scopeEvidence.storageAuthorization?.userDelegatedChoice !== true || scopeEvidence.storageAuthorization?.gitIgnored !== true)) throw new Error("Ignored-runtime authorization is incomplete");
const assetMatchesStorage = (value) => {
  if (!value || !path.isAbsolute(value)) return false;
  const resolved = path.resolve(value);
  const withinRepository = resolved === repository || resolved.startsWith(repository + path.sep);
  return rawStorage === "git-ignored-workspace-local-only" ? inside(ignoredRuntimeRoot, resolved) : !withinRepository;
};
const assetValues = [process.env.FFMPEG_BINARY, process.env.PLAYWRIGHT_BROWSERS_PATH, process.env.CAPTURE_RUPEE_FONT, process.env.FONTCONFIG_PATH, process.env.SPARTICUZ_CHROMIUM_MODULE, process.env.TMPDIR];
if (assetValues.some((value) => !assetMatchesStorage(value) || !fs.existsSync(value))) throw new Error("Every synthetic tool/font/tmp asset must exist inside authorized local storage");
const chromiumModulePath = path.resolve(process.env.SPARTICUZ_CHROMIUM_MODULE);
const chromiumPackage = JSON.parse(fs.readFileSync(path.join(path.dirname(chromiumModulePath), "../package.json"), "utf8"));
const chromiumBinDirectory = path.join(path.dirname(chromiumModulePath), "../bin");
const chromiumArchiveSha256 = Object.fromEntries(["chromium.br", "fonts.tar.br", "al2023.tar.br", "swiftshader.tar.br"].map((name) => [name, sha256(path.join(chromiumBinDirectory, name))]));
const playwrightPackage = JSON.parse(fs.readFileSync(path.join(repository, "lastrivon-erp/node_modules/playwright-core/package.json"), "utf8"));
const browsersJson = JSON.parse(fs.readFileSync(path.join(repository, "lastrivon-erp/node_modules/playwright-core/browsers.json"), "utf8"));
const ffmpegRevision = browsersJson.browsers.find((browser) => browser.name === "ffmpeg")?.revision;
const registryFfmpeg = path.join(process.env.PLAYWRIGHT_BROWSERS_PATH, `ffmpeg-${ffmpegRevision}`, "ffmpeg-linux");
if (!ffmpegRevision || !fs.existsSync(registryFfmpeg) || fs.realpathSync(registryFfmpeg) !== fs.realpathSync(process.env.FFMPEG_BINARY)) throw new Error("Playwright registry FFmpeg must resolve to the pinned binary");
const overlaySource = fs.readFileSync(overlayPath, "utf8");
fs.mkdirSync(externalDir, { mode: 0o700, recursive: true });

const html = `<!doctype html><html><head><meta charset="utf-8"><title>Synthetic overlay transition smoke</title></head><body style="margin:0;background:#f8fafc;font-family:Arial,sans-serif">
<div id="app">
<header style="position:fixed;left:230px;right:0;top:0;height:56px;background:rgb(255,255,255)">
  <div class="text-right" style="position:absolute;right:16px;top:8px">
    <div id="top-name" class="text-xs font-semibold leading-4 text-slate-800" style="font-size:12px;line-height:16px;color:rgb(30,41,59)">Synthetic Original Name</div>
    <div style="font-size:10px;line-height:12px;color:rgb(148,163,184)">ADMIN</div>
  </div>
</header>
<aside style="position:fixed;left:0;top:0;bottom:0;width:230px;background:rgb(15,23,42)">
  <div class="shrink-0 border-t" style="position:absolute;left:0;right:0;bottom:0;padding:12px 16px;border-top:1px solid rgb(30,41,59);color:rgb(226,232,240);font-size:11px;line-height:16px">
    <div id="side-name" class="font-medium text-slate-200">Synthetic Original Name</div>
    <div id="side-email" class="truncate text-slate-500" style="color:rgb(100,116,139)">synthetic-original@invalid.example</div>
    <button style="margin-top:8px;min-height:44px;color:rgb(165,180,252);background:transparent;border:0">Sign out</button>
  </div>
</aside>
<main id="route" style="position:fixed;left:260px;top:90px;font-size:24px">Synthetic route A</main>
</div></body></html>`;
const targetSelectors = {
  "topbar-name": "div.text-right > div.text-xs.font-semibold.leading-4.text-slate-800",
  "sidebar-name": "aside .shrink-0.border-t > div.font-medium.text-slate-200",
  "sidebar-email": "aside .shrink-0.border-t > div.truncate.text-slate-500",
};
const expectedLabels = { "topbar-name": "Training Admin", "sidebar-name": "Training Admin", "sidebar-email": "Credential hidden" };
const originalFragments = {
  "topbar-name": `<div id="top-name" class="text-xs font-semibold leading-4 text-slate-800" style="font-size:12px;line-height:16px;color:rgb(30,41,59)">Synthetic Original Name</div>`,
  "sidebar-name": `<div id="side-name" class="font-medium text-slate-200">Synthetic Original Name</div>`,
  "sidebar-email": `<div id="side-email" class="truncate text-slate-500" style="color:rgb(100,116,139)">synthetic-original@invalid.example</div>`,
};

const report = {
  sessionDate: process.env.SESSION_DATE || "2026-12-18",
  status: "running",
  purpose: "synthetic-independent-overlay-transition-regression-only",
  syntheticContent: true,
  erpData: false,
  credentialsOrCookies: false,
  candidateMedia: false,
  rawStorage,
  storageAuthorization: { evidence: path.relative(repository, scopeEvidencePath), sha256: sha256(scopeEvidencePath) },
  smokeScriptSha256: sha256(path.join(import.meta.dirname, "smoke-independent-overlay-transitions.mjs")),
  courseRuntimeSha256: sha256(path.join(import.meta.dirname, "independent-course-runtime.mjs")),
  chromiumRuntimeSha256: sha256(path.join(import.meta.dirname, "chromium-runtime.mjs")),
  chromiumPackageVersion: chromiumPackage.version,
  chromiumArchiveSha256,
  playwrightVersion: playwrightPackage.version,
  playwrightFfmpegRevision: ffmpegRevision,
  ffmpegVersion: ffmpegPreflight(process.env.FFMPEG_BINARY),
  ffmpegSha256: sha256(process.env.FFMPEG_BINARY),
  overlay: { fileLabel: path.basename(overlayPath), sha256: sha256(overlayPath) },
  humanVisualReview: false,
  humanApproval: false,
  releaseReady: false,
  failures: [],
};
let browser;
let context;
let cssContext;
let video;
try {
  const launch = await chromiumLaunchOptionsFromEnv(process.env);
  browser = await chromium.launch({ ...launch, headless: true });
  report.chromiumVersion = browser.version();
  context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, recordVideo: { dir: externalDir, size: { width: 1920, height: 1080 } } });
  await context.addInitScript({ content: overlaySource });
  const page = await context.newPage();
  video = page.video();
  await page.route("https://overlay-smoke.invalid/", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
  await page.goto("https://overlay-smoke.invalid/");
  await page.waitForFunction(() => {
    const masks = [...document.querySelectorAll("[data-independent-session-mask]")];
    return masks.length === 3 && masks.every((mask) => getComputedStyle(mask).display !== "none");
  });
  await page.evaluate((selectors) => {
    window.__snapshotSyntheticOverlay = () => Object.fromEntries(Object.entries(selectors).map(([key, selector]) => {
      const target = document.querySelector(selector);
      const mask = document.querySelector(`[data-independent-mask-target="${key}"]`);
      const rect = (element) => {
        if (!element) return null;
        const value = element.getBoundingClientRect();
        return { left: value.left, top: value.top, right: value.right, bottom: value.bottom, width: value.width, height: value.height };
      };
      const style = mask ? getComputedStyle(mask) : null;
      return [key, {
        targetPresent: Boolean(target),
        targetVisibility: target ? getComputedStyle(target).visibility : null,
        targetRect: rect(target),
        maskPresent: Boolean(mask),
        maskDisplay: style?.display ?? null,
        maskVisibility: style?.visibility ?? null,
        maskOpacity: style ? Number(style.opacity) : null,
        maskBackground: style?.backgroundColor ?? null,
        maskLabel: mask?.getAttribute("data-independent-session-mask") ?? null,
        maskRect: rect(mask),
      }];
    }));
  }, targetSelectors);
  const snapshot = () => page.evaluate(() => window.__snapshotSyntheticOverlay());
  const opaque = (color) => {
    const rgba = String(color).match(/^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([\d.]+)\s*\)$/);
    return rgba ? Number(rgba[1]) >= 0.999 : true;
  };
  const settledProblems = (state) => Object.entries(state).flatMap(([key, value]) => {
    const problems = [];
    if (!value.targetPresent || value.targetVisibility !== "hidden") problems.push(`${key}: original target is not hidden`);
    if (!value.maskPresent || value.maskDisplay === "none" || value.maskVisibility !== "visible" || !(value.maskOpacity > 0) || !opaque(value.maskBackground)) problems.push(`${key}: mask is not visibly opaque`);
    if (value.maskLabel !== expectedLabels[key]) problems.push(`${key}: fictional label mismatch`);
    if (value.targetRect && value.maskRect && (value.maskRect.left > value.targetRect.left + 1 || value.maskRect.top > value.targetRect.top + 1 || value.maskRect.right < value.targetRect.right - 1 || value.maskRect.bottom < value.targetRect.bottom - 1)) problems.push(`${key}: mask does not cover target`);
    return problems;
  });
  const before = await snapshot();
  report.initialSettledProblems = settledProblems(before);
  if (report.initialSettledProblems.length) report.failures.push("initial-settled-overlay");
  const screenshot = async (name) => {
    const file = path.join(externalDir, name);
    await page.screenshot({ path: file, fullPage: false });
    return { fileLabel: name, sha256: sha256(file), bytes: fs.statSync(file).size, visualReviewStatus: "not-human-reviewed" };
  };
  report.screenshots = { before: await screenshot("before.png") };
  await page.evaluate(() => {
    // Remove first and schedule sampling in the same JavaScript task so frame
    // zero cannot accidentally describe the pre-removal settled state.
    for (const id of ["top-name", "side-name", "side-email"]) document.getElementById(id)?.remove();
    document.getElementById("route").textContent = "Synthetic route B";
    window.__syntheticOverlaySamples = [];
    window.__syntheticOverlaySampling = true;
    const sample = () => {
      if (!window.__syntheticOverlaySampling) return;
      window.__syntheticOverlaySamples.push({ atMs: performance.now(), state: window.__snapshotSyntheticOverlay() });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.waitForTimeout(500);
  report.screenshots.during = await screenshot("during-absence.png");
  await page.waitForTimeout(2000);
  const samples = await page.evaluate(() => {
    window.__syntheticOverlaySampling = false;
    return window.__syntheticOverlaySamples;
  });
  const retentionProblems = [];
  let retentionProblemCount = 0;
  for (const [index, sample] of samples.entries()) {
    for (const [key, value] of Object.entries(sample.state)) {
      const rect = before[key].maskRect;
      const moved = !value.maskRect || !rect || Math.abs(value.maskRect.left - rect.left) > 1 || Math.abs(value.maskRect.top - rect.top) > 1 || Math.abs(value.maskRect.width - rect.width) > 1 || Math.abs(value.maskRect.height - rect.height) > 1;
      if (value.targetPresent || value.maskDisplay === "none" || value.maskVisibility !== "visible" || !(value.maskOpacity > 0) || !opaque(value.maskBackground) || value.maskLabel !== expectedLabels[key] || moved) {
        retentionProblemCount += 1;
        if (retentionProblems.length < 30) retentionProblems.push({ sample: index, atMs: sample.atMs, key, state: value });
      }
    }
  }
  report.transientAbsence = { requestedHoldMs: 2500, observedSampleWindowMs: samples.length > 1 ? samples.at(-1).atMs - samples[0].atMs : 0, animationFrameSamples: samples.length, problemCount: retentionProblemCount, problemExamples: retentionProblems, masksRetainedThroughoutAbsence: retentionProblemCount === 0 };
  if (samples.length < 30 || retentionProblemCount) report.failures.push("transient-identity-node-absence");
  await page.evaluate((fragments) => {
    document.querySelector("div.text-right").insertAdjacentHTML("afterbegin", fragments["topbar-name"]);
    const footer = document.querySelector("aside .shrink-0.border-t");
    footer.insertAdjacentHTML("afterbegin", fragments["sidebar-email"]);
    footer.insertAdjacentHTML("afterbegin", fragments["sidebar-name"]);
    document.getElementById("route").textContent = "Synthetic route C";
  }, originalFragments);
  await page.waitForTimeout(250);
  const after = await snapshot();
  report.reinsertedSettledProblems = settledProblems(after);
  if (report.reinsertedSettledProblems.length) report.failures.push("reinserted-settled-overlay");
  report.screenshots.after = await screenshot("after-reinsertion.png");
  await context.close();
  context = null;
  const producedVideoPath = await video.path();
  const stableVideoPath = path.join(externalDir, "synthetic-overlay-transitions.webm");
  fs.renameSync(producedVideoPath, stableVideoPath);
  const media = verifyRecordedVideo(process.env.FFMPEG_BINARY, stableVideoPath);
  report.video = { ...media, fileLabel: "synthetic-overlay-transitions.webm" };
  if (media.width !== 1920 || media.height !== 1080 || !media.fullDecodePassed) report.failures.push("synthetic-video-decode");

  cssContext = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  await cssContext.addInitScript({ content: overlaySource });
  const cssPage = await cssContext.newPage();
  await cssPage.route("https://overlay-smoke.invalid/", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
  await cssPage.goto("https://overlay-smoke.invalid/");
  await cssPage.waitForTimeout(250);
  await cssPage.evaluate(() => document.getElementById("independent-privacy-css")?.remove());
  await cssPage.waitForTimeout(250);
  report.privacyCssRemoval = await cssPage.evaluate((selectors) => ({
    styleCount: document.querySelectorAll("#independent-privacy-css[data-independent-training-overlay='privacy-css']").length,
    targetVisibilities: Object.fromEntries(Object.entries(selectors).map(([key, selector]) => {
      const target = document.querySelector(selector);
      return [key, target ? getComputedStyle(target).visibility : "missing"];
    })),
  }), targetSelectors);
  report.privacyCssReinstalled = report.privacyCssRemoval.styleCount === 1;
  report.originalTargetsHiddenAfterCssRemoval = Object.values(report.privacyCssRemoval.targetVisibilities).every((value) => value === "hidden");
  if (!report.privacyCssReinstalled || !report.originalTargetsHiddenAfterCssRemoval) report.failures.push("privacy-css-persistence");
  await cssContext.close();
  cssContext = null;
  report.status = report.failures.length ? "failed" : "passed";
  report.automatedRuntimeSmokePassed = report.failures.length === 0;
} catch (error) {
  report.status = "failed";
  report.error = sanitize(error.message).slice(0, 2000);
  report.failures.push("exception");
} finally {
  if (cssContext) await cssContext.close().catch(() => {});
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
}
fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(report, null, 2));
if (report.status !== "passed") process.exitCode = 1;
