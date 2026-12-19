// Validate draft/approved Hindi caption input without launching a browser.
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../..");
const file = path.resolve(process.argv[2] || path.join(root, "training-video/scripts/course-captions.hi.DRAFT.json"));
process.env.TRAINING_USERS_JSON = JSON.stringify(["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR", "VENDOR"].map((role) => [role, `${role.toLowerCase()}@invalid.example`, "not-a-credential"]));
const { steps } = await import("./course-flow.mjs");
const document = JSON.parse(fs.readFileSync(file, "utf8"));
const captions = document.captions || {};
const ids = steps.map((step) => step.id);
const errors = [];
if (document.language !== "hi") errors.push("document: language must be hi");
if (typeof document.status !== "string" || !document.status.trim()) errors.push("document: review status is required");
for (const id of ids) {
  const text = captions[id];
  if (typeof text !== "string") errors.push(`${id}: missing`);
  else {
    if (!/[\u0900-\u097f]/.test(text)) errors.push(`${id}: no Devanagari`);
    if (text.length < 8 || text.length > 180) errors.push(`${id}: length ${text.length}`);
    if (/\[(?:SCREEN|CURSOR|EVIDENCE|FORM WALKTHROUGH)/i.test(text)) errors.push(`${id}: production marker`);
    if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text)) errors.push(`${id}: email identity`);
  }
}
for (const id of Object.keys(captions)) if (!ids.includes(id)) errors.push(`${id}: unknown ID`);
const output = { file: path.relative(root, file), status: document.status, language: document.language, sourceSteps: ids.length, captionCount: Object.keys(captions).length, missing: ids.filter((id) => !captions[id]), unknown: Object.keys(captions).filter((id) => !ids.includes(id)), errors, approved: false };
console.log(JSON.stringify(output, null, 2));
if (errors.length || output.missing.length || output.unknown.length) process.exitCode = 1;
