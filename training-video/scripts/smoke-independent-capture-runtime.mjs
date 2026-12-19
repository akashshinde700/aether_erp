#!/usr/bin/env node
// Synthetic-only capture runtime smoke. No ERP server, database, credentials,
// cookies, course media, narration, synchronization or human approval is involved.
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
const valueAfter = (name, fallback = "") => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const outputPath = path.resolve(valueAfter("--output", path.join(repository, "training-video/evidence/independent-capture-runtime-smoke.json")));
const externalDir = path.resolve(valueAfter("--external-dir")); // Legacy CLI name; approved ignored-runtime paths are also accepted.
const scopeEvidencePath = path.resolve(valueAfter("--scope-evidence"));
if (!valueAfter("--external-dir") || !valueAfter("--scope-evidence")) throw new Error("Require --external-dir and --scope-evidence");
if (!outputPath.startsWith(evidenceDirectory + path.sep) || !scopeEvidencePath.startsWith(evidenceDirectory + path.sep)) throw new Error("Smoke output and scope evidence must be inside training-video/evidence");
const scopeEvidence = JSON.parse(fs.readFileSync(scopeEvidencePath, "utf8"));
const authorizedStorage = scopeEvidence.recordingScope?.rawMediaStorage;
const dirInIgnoredRuntime = inside(ignoredRuntimeRoot, externalDir);
const rawStorage = dirInIgnoredRuntime ? "git-ignored-workspace-local-only" : "external-local-only";
if (!["external-local-only", "git-ignored-workspace-local-only"].includes(authorizedStorage) || authorizedStorage !== rawStorage) throw new Error("Smoke directory does not match the authorized storage scope");
if (rawStorage === "git-ignored-workspace-local-only" && (scopeEvidence.storageAuthorization?.userDelegatedChoice !== true || scopeEvidence.storageAuthorization?.gitIgnored !== true)) throw new Error("Ignored-runtime smoke authorization is incomplete");
if (rawStorage === "external-local-only" && (externalDir === repository || externalDir.startsWith(repository + path.sep))) throw new Error("External-scope smoke media must be outside Git");
if (fs.existsSync(outputPath)) throw new Error("Smoke evidence already exists; preserve it and choose a fresh output");
if (fs.existsSync(externalDir)) throw new Error("Synthetic smoke local directory already exists");
const ffmpeg = process.env.FFMPEG_BINARY;
const registry = process.env.PLAYWRIGHT_BROWSERS_PATH;
const rupeeFont = process.env.CAPTURE_RUPEE_FONT ? path.resolve(process.env.CAPTURE_RUPEE_FONT) : "";
if (!ffmpeg || !registry || !rupeeFont) throw new Error("FFMPEG_BINARY, PLAYWRIGHT_BROWSERS_PATH and CAPTURE_RUPEE_FONT are required");
const assetMatchesStorage = (value) => {
  if (!value || !path.isAbsolute(value)) return false;
  const resolved = path.resolve(value);
  const withinRepository = resolved === repository || resolved.startsWith(repository + path.sep);
  return rawStorage === "git-ignored-workspace-local-only" ? inside(ignoredRuntimeRoot, resolved) : !withinRepository;
};
const assetValues = [ffmpeg, registry, rupeeFont, process.env.FONTCONFIG_PATH, process.env.SPARTICUZ_CHROMIUM_MODULE, process.env.TMPDIR];
if (assetValues.some((value) => !assetMatchesStorage(value) || !fs.existsSync(value))) throw new Error("Every smoke tool/font/tmp asset must exist inside the authorized local storage scope");
const chromiumModulePath = path.resolve(process.env.SPARTICUZ_CHROMIUM_MODULE);
const chromiumPackage = JSON.parse(fs.readFileSync(path.join(path.dirname(chromiumModulePath), "../package.json"), "utf8"));
const chromiumBinDirectory = path.join(path.dirname(chromiumModulePath), "../bin");
const chromiumArchiveSha256 = Object.fromEntries(["chromium.br", "fonts.tar.br", "al2023.tar.br", "swiftshader.tar.br"].map((name) => [name, sha256(path.join(chromiumBinDirectory, name))]));
const playwrightPackage = JSON.parse(fs.readFileSync(path.join(repository, "lastrivon-erp/node_modules/playwright-core/package.json"), "utf8"));
const browsersJson = JSON.parse(fs.readFileSync(path.join(repository, "lastrivon-erp/node_modules/playwright-core/browsers.json"), "utf8"));
const ffmpegRevision = browsersJson.browsers.find((browser) => browser.name === "ffmpeg")?.revision;
const registryFfmpeg = path.join(registry, `ffmpeg-${ffmpegRevision}`, "ffmpeg-linux");
if (!fs.existsSync(registryFfmpeg) || fs.realpathSync(registryFfmpeg) !== fs.realpathSync(ffmpeg)) {
  throw new Error("Playwright registry FFmpeg must resolve to FFMPEG_BINARY");
}

fs.mkdirSync(externalDir, { mode: 0o700, recursive: true });
const report = {
  sessionDate: process.env.SESSION_DATE || "2026-12-18",
  status: "running",
  purpose: "synthetic-independent-capture-runtime-smoke-only",
  syntheticContent: true,
  erpData: false,
  credentialsOrCookies: false,
  candidateMedia: false,
  rawStorage,
  storageAuthorization: { evidence: path.relative(repository, scopeEvidencePath), sha256: sha256(scopeEvidencePath) },
  smokeScriptSha256: sha256(path.join(import.meta.dirname, "smoke-independent-capture-runtime.mjs")),
  courseRuntimeSha256: sha256(path.join(import.meta.dirname, "independent-course-runtime.mjs")),
  chromiumRuntimeSha256: sha256(path.join(import.meta.dirname, "chromium-runtime.mjs")),
  chromiumPackageVersion: chromiumPackage.version,
  chromiumArchiveSha256,
  playwrightVersion: playwrightPackage.version,
  playwrightFfmpegRevision: ffmpegRevision,
  ffmpegVersion: ffmpegPreflight(ffmpeg),
  ffmpegSha256: sha256(ffmpeg),
  rupeeFont: {
    fileLabel: "DejaVuSans.ttf",
    sha256: sha256(rupeeFont),
    fontConfigPath: process.env.FONTCONFIG_PATH,
    fontConfigSha256: sha256(path.join(process.env.FONTCONFIG_PATH, "fonts.conf")),
    source: "Pinned local DejaVu font added to the authorized local Chromium fontconfig directory",
  },
  humanVisualReview: false,
  humanApproval: false,
  releaseReady: false,
};
let browser;
try {
  const launch = await chromiumLaunchOptionsFromEnv(process.env);
  browser = await chromium.launch({ ...launch, headless: true });
  report.chromiumVersion = browser.version();
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    recordVideo: { dir: externalDir, size: { width: 1920, height: 1080 } },
  });
  await context.addInitScript(() => {
    try { localStorage.setItem("lastrivon:install-dismissed", "1"); } catch { /* synthetic origin may block storage */ }
  });
  const page = await context.newPage();
  const video = page.video();
  await page.route("https://capture-smoke.invalid/", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><html><head><meta charset=\"utf-8\"><title>Synthetic capture runtime smoke</title></head><body style=\"margin:0;background:white;font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif\"><main style=\"padding:24px\"><span id=\"rupee\" style=\"font-size:16px\">Credit limit (₹)</span><p id=\"preference\"></p></main><script>document.getElementById('preference').textContent=localStorage.getItem('lastrivon:install-dismissed')</script></body></html>",
  }));
  await page.goto("https://capture-smoke.invalid/");
  await page.waitForTimeout(700);
  report.textPreserved = (await page.locator("#rupee").innerText()) === "Credit limit (₹)";
  report.installDismissPreference = await page.evaluate(() => localStorage.getItem("lastrivon:install-dismissed"));
  const cdp = await context.newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  await cdp.send("DOM.getDocument", { depth: -1 });
  const evaluated = await cdp.send("Runtime.evaluate", { expression: "document.querySelector('#rupee').firstChild" });
  if (evaluated.result.subtype !== "node" || !evaluated.result.objectId) throw new Error("Synthetic rupee text node was not found");
  const { nodeId } = await cdp.send("DOM.requestNode", { objectId: evaluated.result.objectId });
  const platformFonts = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
  await cdp.detach();
  report.platformFonts = platformFonts.fonts;
  report.rupeeGlyphProof = platformFonts.fonts.some((font) => font.familyName === "DejaVu Sans" && font.postScriptName === "DejaVuSans" && font.glyphCount === 1);
  report.otherGlyphCount = platformFonts.fonts.filter((font) => font.postScriptName !== "DejaVuSans").reduce((sum, font) => sum + font.glyphCount, 0);
  if (!report.textPreserved || report.installDismissPreference !== "1" || !report.rupeeGlyphProof || report.otherGlyphCount !== 15) {
    throw new Error("Synthetic text, install preference or per-glyph font proof failed");
  }
  const screenshotPath = path.join(externalDir, "synthetic-rupee.png");
  await page.screenshot({ path: screenshotPath, fullPage: false });
  report.screenshot = { fileLabel: "synthetic-rupee.png", sha256: sha256(screenshotPath), bytes: fs.statSync(screenshotPath).size, visualReviewStatus: "not-human-reviewed" };
  await context.close();
  const producedVideoPath = await video.path();
  const stableVideoPath = path.join(externalDir, "synthetic-capture.webm");
  fs.renameSync(producedVideoPath, stableVideoPath);
  const media = verifyRecordedVideo(ffmpeg, stableVideoPath);
  if (media.width !== 1920 || media.height !== 1080 || !media.fullDecodePassed) throw new Error("Synthetic 1920x1080 video validation failed");
  report.video = { ...media, fileLabel: "synthetic-capture.webm" };
  report.status = "passed";
  report.automatedRuntimeSmokePassed = true;
} catch (error) {
  report.status = "failed";
  report.error = sanitize(error.message).slice(0, 2000);
} finally {
  if (browser) await browser.close();
}
fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
console.log(JSON.stringify(report, null, 2));
if (report.status !== "passed") process.exitCode = 1;
