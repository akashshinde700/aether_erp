#!/usr/bin/env node
// Synthetic-only Playwright video-mux smoke. No ERP server, database,
// credentials, cookies, candidate media, narration or human approval is used.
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
const outputPath = path.resolve(valueAfter("--output"));
const localDir = path.resolve(valueAfter("--local-dir"));
const scopeEvidencePath = path.resolve(valueAfter("--scope-evidence"));
if (!valueAfter("--output") || !valueAfter("--local-dir") || !valueAfter("--scope-evidence")) throw new Error("Require --output, --local-dir and --scope-evidence");
if (!outputPath.startsWith(evidenceDirectory + path.sep) || !scopeEvidencePath.startsWith(evidenceDirectory + path.sep)) throw new Error("Smoke output and scope evidence must be inside training-video/evidence");
if (fs.existsSync(outputPath)) throw new Error("Smoke evidence already exists; preserve it and choose a fresh output");
if (fs.existsSync(localDir)) throw new Error("Synthetic smoke local directory already exists");
const scopeEvidence = JSON.parse(fs.readFileSync(scopeEvidencePath, "utf8"));
const authorizedStorage = scopeEvidence.recordingScope?.rawMediaStorage;
const dirInIgnoredRuntime = inside(ignoredRuntimeRoot, localDir);
const rawStorage = dirInIgnoredRuntime ? "git-ignored-workspace-local-only" : "external-local-only";
if (!["external-local-only", "git-ignored-workspace-local-only"].includes(authorizedStorage) || authorizedStorage !== rawStorage) throw new Error("Smoke directory does not match the authorized storage scope");
if (rawStorage === "git-ignored-workspace-local-only" && (scopeEvidence.storageAuthorization?.userDelegatedChoice !== true || scopeEvidence.storageAuthorization?.gitIgnored !== true)) throw new Error("Ignored-runtime smoke authorization is incomplete");
if (rawStorage === "external-local-only" && (localDir === repository || localDir.startsWith(repository + path.sep))) throw new Error("External-scope smoke media must be outside Git");

const ffmpeg = process.env.FFMPEG_BINARY;
const registry = process.env.PLAYWRIGHT_BROWSERS_PATH;
const assetMatchesStorage = (value) => {
  if (!value || !path.isAbsolute(value)) return false;
  const resolved = path.resolve(value);
  const withinRepository = resolved === repository || resolved.startsWith(repository + path.sep);
  return rawStorage === "git-ignored-workspace-local-only" ? inside(ignoredRuntimeRoot, resolved) : !withinRepository;
};
const assetValues = [ffmpeg, registry, process.env.FONTCONFIG_PATH, process.env.SPARTICUZ_CHROMIUM_MODULE, process.env.TMPDIR];
if (assetValues.some((value) => !assetMatchesStorage(value) || !fs.existsSync(value))) throw new Error("Every smoke tool/font/tmp asset must exist inside the authorized local storage scope");
const chromiumModulePath = path.resolve(process.env.SPARTICUZ_CHROMIUM_MODULE);
const chromiumPackage = JSON.parse(fs.readFileSync(path.join(path.dirname(chromiumModulePath), "../package.json"), "utf8"));
const chromiumBinDirectory = path.join(path.dirname(chromiumModulePath), "../bin");
const chromiumArchiveSha256 = Object.fromEntries(["chromium.br", "fonts.tar.br", "al2023.tar.br", "swiftshader.tar.br"].map((name) => [name, sha256(path.join(chromiumBinDirectory, name))]));
const playwrightPackage = JSON.parse(fs.readFileSync(path.join(repository, "lastrivon-erp/node_modules/playwright-core/package.json"), "utf8"));
const browsersJson = JSON.parse(fs.readFileSync(path.join(repository, "lastrivon-erp/node_modules/playwright-core/browsers.json"), "utf8"));
const ffmpegRevision = browsersJson.browsers.find((browser) => browser.name === "ffmpeg")?.revision;
if (!ffmpegRevision) throw new Error("Playwright FFmpeg revision is missing");
const registryFfmpeg = path.join(registry, `ffmpeg-${ffmpegRevision}`, "ffmpeg-linux");
if (!fs.existsSync(registryFfmpeg) || fs.realpathSync(registryFfmpeg) !== fs.realpathSync(ffmpeg)) throw new Error("Playwright registry FFmpeg must resolve to FFMPEG_BINARY");

fs.mkdirSync(localDir, { mode: 0o700 });
const report = {
  sessionDate: process.env.SESSION_DATE || "2026-12-18",
  status: "running",
  purpose: "synthetic-playwright-video-mux-runtime-smoke-only",
  syntheticContent: true,
  erpData: false,
  credentialsOrCookies: false,
  candidateMedia: false,
  rawStorage,
  storageAuthorization: { evidence: path.relative(repository, scopeEvidencePath), sha256: sha256(scopeEvidencePath) },
  smokeScriptSha256: sha256(path.join(import.meta.dirname, "smoke-independent-video-runtime.mjs")),
  courseRuntimeSha256: sha256(path.join(import.meta.dirname, "independent-course-runtime.mjs")),
  chromiumRuntimeSha256: sha256(path.join(import.meta.dirname, "chromium-runtime.mjs")),
  chromiumPackageVersion: chromiumPackage.version,
  chromiumArchiveSha256,
  playwrightVersion: playwrightPackage.version,
  playwrightFfmpegRevision: ffmpegRevision,
  ffmpegVersion: ffmpegPreflight(ffmpeg),
  ffmpegSha256: sha256(ffmpeg),
  registryConfiguration: "PLAYWRIGHT_BROWSERS_PATH local registry with ffmpeg-linux resolving to the pinned FFMPEG_BINARY",
  humanApproval: false,
  releaseReady: false,
};
let browser;
try {
  const launch = await chromiumLaunchOptionsFromEnv(process.env);
  browser = await chromium.launch({ ...launch, headless: true });
  report.chromiumVersion = browser.version();
  const context = await browser.newContext({
    viewport: { width: 640, height: 360 },
    deviceScaleFactor: 1,
    recordVideo: { dir: localDir, size: { width: 640, height: 360 } },
  });
  const page = await context.newPage();
  const video = page.video();
  await page.route("https://video-smoke.invalid/", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><html><head><meta charset=\"utf-8\"><title>Synthetic video smoke</title></head><body style=\"margin:0;background:white;color:#172033;font:16px sans-serif\"><main style=\"padding:24px\">Synthetic video mux runtime smoke</main></body></html>",
  }));
  await page.goto("https://video-smoke.invalid/");
  await page.waitForTimeout(700);
  report.textPreserved = (await page.locator("main").innerText()) === "Synthetic video mux runtime smoke";
  if (!report.textPreserved) throw new Error("Synthetic video smoke text mismatch");
  await context.close();
  const producedVideoPath = await video.path();
  const stableVideoPath = path.join(localDir, "synthetic.webm");
  fs.renameSync(producedVideoPath, stableVideoPath);
  const media = verifyRecordedVideo(ffmpeg, stableVideoPath);
  if (media.width !== 640 || media.height !== 360 || !media.fullDecodePassed) throw new Error("Synthetic video validation failed");
  report.video = { ...media, fileLabel: "synthetic.webm" };
  report.status = "passed";
  report.automatedRuntimeSmokePassed = true;
} catch (error) {
  report.status = "failed";
  report.error = sanitize(error.message).slice(0, 2000);
} finally {
  if (browser) await browser.close();
}
fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(report, null, 2));
if (report.status !== "passed") process.exitCode = 1;
