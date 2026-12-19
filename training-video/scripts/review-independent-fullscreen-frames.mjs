#!/usr/bin/env node
// Read-only fixed-region review for the 1920x1080 independent candidate.
// This is a triage scan, not OCR, privacy proof, or human visual approval.
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const rawAfter = (name) => {
  const index = args.indexOf(name);
  if (index < 0 || !args[index + 1]) throw new Error(`Missing ${name}`);
  return args[index + 1];
};
const valueAfter = (name) => path.resolve(rawAfter(name));
const video = valueAfter("--video");
const ffmpeg = valueAfter("--ffmpeg");
const output = valueAfter("--output");
const fps = Number(rawAfter("--fps"));
if (!Number.isFinite(fps) || fps <= 0) throw new Error("--fps must be positive");
if (fs.existsSync(output)) throw new Error("Refusing to overwrite review output");

const regions = {
  top: { width: 140, height: 22, x: 1760, y: 2, referenceFrame: 13, presentSd: 0.15, blankSd: 0.08 },
  side: { width: 210, height: 42, x: 8, y: 972, referenceFrame: 13, presentSd: 0.07, blankSd: 0.01 },
};
const run = (command, commandArgs, options = {}) => execFileSync(command, commandArgs, { maxBuffer: 64 * 1024 * 1024, ...options });
const reference = (region) => {
  const filter = `select='eq(n,${region.referenceFrame - 1})',crop=${region.width}:${region.height}:${region.x}:${region.y}`;
  const data = run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", video, "-vf", filter, "-frames:v", "1", "-fps_mode", "passthrough", "-an", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
  const expected = region.width * region.height * 3;
  if (data.length !== expected) throw new Error(`Reference frame ${region.referenceFrame} returned ${data.length} bytes, expected ${expected}`);
  return data;
};

function metrics(data, referenceData) {
  let sum = 0;
  let squareSum = 0;
  let referenceSquareError = 0;
  for (let index = 0; index < data.length; index += 1) {
    const value = data[index] / 255;
    const difference = value - referenceData[index] / 255;
    sum += value;
    squareSum += value * value;
    referenceSquareError += difference * difference;
  }
  const count = data.length;
  const mean = sum / count;
  const variance = Math.max(0, squareSum / count - mean * mean);
  return { mean, standardDeviation: Math.sqrt(variance), referenceRmse: Math.sqrt(referenceSquareError / count) };
}

async function scan(region, referenceData) {
  const frameBytes = region.width * region.height * 3;
  const child = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", video, "-vf", `crop=${region.width}:${region.height}:${region.x}:${region.y}`, "-fps_mode", "passthrough", "-an", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const rows = [];
  let pending = Buffer.alloc(0);
  for await (const chunk of child.stdout) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= frameBytes) {
      const data = pending.subarray(0, frameBytes);
      pending = pending.subarray(frameBytes);
      const frame = rows.length + 1;
      const values = metrics(data, referenceData);
      const presence = values.standardDeviation >= region.presentSd ? "present-candidate" : values.standardDeviation <= region.blankSd ? "blank-candidate" : "ambiguous-review";
      rows.push({ frame, seconds: (frame - 1) / fps, ...values, presence, referenceMatchCandidate: values.referenceRmse <= 0.04 });
    }
  }
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  if (exitCode !== 0) throw new Error(`FFmpeg region scan exited ${exitCode}: ${stderr}`);
  if (pending.length) throw new Error(`Partial raw frame remained: ${pending.length} bytes`);
  return rows;
}

const references = Object.fromEntries(Object.entries(regions).map(([key, region]) => [key, reference(region)]));
const rows = Object.fromEntries(await Promise.all(Object.entries(regions).map(async ([key, region]) => [key, await scan(region, references[key])])));
const frameCount = rows.top.length;
if (rows.side.length !== frameCount) throw new Error("Region frame counts differ");
const combined = Array.from({ length: frameCount }, (_, index) => ({
  frame: index + 1,
  seconds: index / fps,
  top: rows.top[index],
  side: rows.side[index],
}));
const runs = (predicate) => {
  const result = [];
  for (const row of combined) {
    if (!predicate(row)) continue;
    const last = result.at(-1);
    if (last && row.frame === last.endFrame + 1) {
      last.endFrame = row.frame;
      last.endSeconds = row.seconds;
      last.frames += 1;
    } else {
      result.push({ startFrame: row.frame, endFrame: row.frame, startSeconds: row.seconds, endSeconds: row.seconds, frames: 1 });
    }
  }
  return result;
};
const report = {
  status: "automated-triage-complete-human-review-required",
  purpose: "fixed-region fictional-identity-label presence triage only; not OCR, continuous privacy proof, or approval",
  source: { fileLabel: path.basename(video), sha256: run("sha256sum", [video]).toString().trim().split(/\s+/)[0] },
  ffmpeg: { fileLabel: path.basename(ffmpeg), sha256: run("sha256sum", [ffmpeg]).toString().trim().split(/\s+/)[0] },
  fps,
  frameCount,
  regions,
  referenceMatchRmseThreshold: 0.04,
  summary: {
    topBlankRuns: runs((row) => row.top.presence === "blank-candidate"),
    sideBlankRuns: runs((row) => row.side.presence === "blank-candidate"),
    topAmbiguousRuns: runs((row) => row.top.presence === "ambiguous-review"),
    sideAmbiguousRuns: runs((row) => row.side.presence === "ambiguous-review"),
    topNonReferenceRuns: runs((row) => !row.top.referenceMatchCandidate),
    sideNonReferenceRuns: runs((row) => !row.side.referenceMatchCandidate),
    eitherBlankRuns: runs((row) => row.top.presence === "blank-candidate" || row.side.presence === "blank-candidate"),
    eitherAmbiguousRuns: runs((row) => row.top.presence === "ambiguous-review" || row.side.presence === "ambiguous-review"),
  },
  limitations: [
    "A reference match is consistent with the fictional label; it is not OCR or proof that no other sensitive pixels exist.",
    "Blank/ambiguous classifications require visual inspection of the source frame.",
    "Only the two fixed identity regions are scanned; the rest of each frame is outside this scanner's scope.",
    "Human visual, privacy, Hindi, narration, and synchronization approvals remain false.",
  ],
  humanVisualReview: false,
  humanPrivacyApproval: false,
  releaseReady: false,
  rows: combined,
};
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ output, frameCount, summary: report.summary }, null, 2));
