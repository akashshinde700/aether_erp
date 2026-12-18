// Preserve resumable local runtime state and publish only a sanitized JSON result.
// Usage: node training-video/scripts/sync-flow-runtime.mjs /tmp/aether-course-flow-result-1.json
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const resultArg = process.argv[2];
if (!resultArg) throw new Error("Usage: node training-video/scripts/sync-flow-runtime.mjs <flow-result.json>");
const result = path.resolve(resultArg);
if (!fs.existsSync(result)) throw new Error(`Result does not exist: ${result}`);
const runtime = path.join(root, "training-video/runtime");
const evidence = path.join(root, "training-video/evidence/flow");
fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(runtime, "results"), { recursive: true, mode: 0o700 });
fs.mkdirSync(evidence, { recursive: true });
const basename = path.basename(result);
const copies = [
  ["/tmp/aether-course-test.db", path.join(runtime, "course-test.db")],
  ["/tmp/aether-course-resume-state.json", path.join(runtime, "course-resume-state.json")],
  [result, path.join(runtime, "results", basename)],
];
for (const [source, destination] of copies) {
  if (!fs.existsSync(source)) throw new Error(`Runtime source does not exist: ${source}`);
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, 0o600);
}
const published = path.join(evidence, basename);
fs.copyFileSync(result, published);
const sanitizer = path.join(root, "training-video/scripts/sanitize-evidence.mjs");
const cleaned = spawnSync(process.execPath, [sanitizer, published], { cwd: root, stdio: "inherit" });
if (cleaned.status !== 0) throw new Error("Evidence sanitizer failed; do not publish the copy");
console.log(`Preserved local runtime and sanitized ${path.relative(root, published)}. Screenshots were not copied.`);
