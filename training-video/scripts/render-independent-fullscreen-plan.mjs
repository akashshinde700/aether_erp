#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const repository = path.resolve(import.meta.dirname, "../..");
const arguments_ = process.argv.slice(2);
const planArgument = arguments_.indexOf("--plan");
const jsonPath = planArgument >= 0
  ? path.resolve(arguments_[planArgument + 1])
  : path.join(repository, "training-video/plan/independent-fullscreen-scenario-01.json");
const markdownPath = jsonPath.replace(/\.json$/, ".md");
const plan = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
const esc = (value) => String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const lines = [
  `# ${plan.title}`,
  "",
  `**Scenario:** \`${plan.scenarioId}\`  `,
  `**Status:** ${plan.status}  `,
  `**Training date:** ${plan.sessionDate}`,
  "",
  "## Authorization boundary",
  "",
  "- New independent scenario on a fresh disposable fixture only; no historical driver, result, segment, or completed mutation is rerun.",
  `- Raw media storage: **${plan.scope.rawMediaStorage}**. No Git commit/push of raw media, Drive upload, or public sharing is approved.`,
  `- Current activity permission: **${plan.scope.activityPermission ?? "unspecified — recording forbidden"}**. A preflight-only plan cannot be invoked in record mode.`,
  `- Storage/privacy scope evidence: \`${plan.authorizationEvidence}\`; preparation evidence: \`${plan.preparationEvidence}\``,
  "- Credential entry is not recorded. Authentication occurs by local API request before the first recorded page; no cookie logging/export or storage-state file.",
  "- This is a clean full-viewport candidate with diagnostic action offsets only. Draft captions and narration are not burned in.",
  `- Timing: **${plan.capture.timingMode ?? "unspecified"}**. Approved prefix/transition trims and narration synchronization must use measured output frames, not wall-clock action offsets.`,
  `- Confirmation explanation: **${plan.capture.confirmationExplanation?.approach ?? "unspecified"}**. Native confirmation event/message and HTTP/DB evidence are retained; native-dialog footage is not claimed and shared application behavior is not rewritten.`,
  "- The 38-module map, short captions, complete Hindi script, final synchronization, chapters, 60-minute duration, final privacy review, and release remain unapproved.",
  "",
  "## Capture and completion rules",
  "",
  `- Viewport/video: **${plan.capture.viewportWidth} × ${plan.capture.viewportHeight}** at device scale factor ${plan.capture.deviceScaleFactor}; long forms are scrolled so every control is shown.`,
  `- Overlay: minimal cursor/highlight only; zoom=${plan.capture.zoomOverlay}, draft captions=${plan.capture.draftCaptionBurnIn}, recorded narration=${plan.capture.recordedNarration}.`,
  `- ${plan.formCompletionRule}`,
  `- Explanation status: ${plan.explanationStatus}`,
  "",
  "## Forms and field-level plan",
  "",
];

if (plan.attempt) lines.push(`**Attempt:** ${plan.attempt}`, "");
if (plan.dateBasis) lines.push(`**Date basis:** ${plan.dateBasis}`, "");
if (plan.capture?.videoRuntimeSmokeEvidence ?? plan.videoRuntimeSmokeEvidence) lines.push(`**Synthetic video runtime smoke:** \`${plan.capture?.videoRuntimeSmokeEvidence ?? plan.videoRuntimeSmokeEvidence}\` (required before ERP recording)`, "");
if (plan.capture?.captureRuntimeSmokeEvidence ?? plan.captureRuntimeSmokeEvidence) lines.push(`**Synthetic capture/glyph smoke:** \`${plan.capture?.captureRuntimeSmokeEvidence ?? plan.captureRuntimeSmokeEvidence}\` (required before ERP recording)`, "");
if (plan.capture?.overlayTransitionSmokeEvidence ?? plan.overlayTransitionSmokeEvidence) lines.push(`**Synthetic overlay transition smoke:** \`${plan.capture?.overlayTransitionSmokeEvidence ?? plan.overlayTransitionSmokeEvidence}\` (required before ERP recording)`, "");
if (plan.submitEndpoints) lines.push(`**Source-verified submit endpoints:** \`${JSON.stringify(plan.submitEndpoints)}\``, "");
if (plan.capture?.hydrationSafeIdentityMasks) lines.push(`**Identity privacy:** document-start CSS prevents original identity paint; separate opaque fixed masks cover the targets${plan.capture.transientIdentityMaskRetention ? " and retain their last valid geometry during transient React unmounts" : ""}${plan.capture.privacyCssPersistent ? "; privacy CSS is restored if head reconciliation removes it" : ""}; React-owned DOM must remain untouched and console/hydration errors must be empty`, "");
if (plan.capture?.syntheticDetailLedgerSemantics) lines.push(`**Synthetic semantics gate:** uppercase-rendered/DOM labels, exact and reversed ledger order, and finite numeric tolerance (${plan.capture.numericTolerance}) must pass before recording`, "");
if (plan.retryLineage) {
  lines.push("## Retry lineage", "", plan.retryLineage.reason, "");
  for (const [key, value] of Object.entries(plan.retryLineage)) {
    if (key !== "reason") lines.push(`- ${key}: **${typeof value === "object" ? JSON.stringify(value) : value}**`);
  }
  lines.push("");
}

for (const form of plan.forms) {
  lines.push(
    `### ${form.title}`,
    "",
    `**Route:** \`${form.route}\` · **Submit:** ${form.submitLabel}  `,
    `${form.formExplanation}`,
    "",
    "| # | Control | Explicit value / selection | Draft Hindi explanation |",
    "|---:|---|---|---|",
  );
  form.fields.forEach((field, index) => {
    const selection = field.optionLabel ?? field.value;
    const raw = field.value !== null && field.optionLabel ? ` (\`${esc(field.value)}\`)` : "";
    lines.push(`| ${index + 1} | ${esc(field.label)} (\`${esc(field.key)}\`) | ${esc(selection)}${raw} | ${esc(field.explanation)} |`);
  });
  lines.push("", "**Auxiliary controls:**");
  for (const action of form.auxiliaryActions) lines.push(`- **${esc(action.control)}** — ${esc(action.action)}: ${esc(action.reason)}`);
  lines.push("", "**Resulting-data checks:**");
  for (const check of form.resultChecks) lines.push(`- ${check}`);
  lines.push("");
}

lines.push("## Verification views", "");
for (const view of plan.verificationViews) {
  lines.push(`### ${view.id}`, "", `**Route:** \`${view.route}\`  `, `${view.purpose}`, "");
  if (view.expectedRowOrder) lines.push(`**Expected ledger row order:** ${view.expectedRowOrder.join(" → ")} (date DESC, id DESC)`, "");
  for (const control of view.controls) lines.push(`- **${esc(control.label)}**: ${esc(control.optionLabel ?? control.value ?? control.action)}`);
  for (const action of view.optionalActions ?? []) lines.push(`- **${esc(action.control)}** — ${esc(action.action)}: ${esc(action.reason)}`);
  lines.push("");
}

lines.push("## Global auxiliary-control reasons", "");
for (const action of plan.globalAuxiliaryControls) {
  lines.push(`- **${esc(action.context)} / ${esc(action.control)}** — ${esc(action.action)}: ${esc(action.reason)}`);
}

lines.push(
  "",
  "## Final expected result",
  "",
  `- Opening: **+${plan.finalExpected.openingQuantity} PCS**`,
  `- Adjustment: **${plan.finalExpected.adjustmentQuantity} PCS**`,
  `- Final balance: **${plan.finalExpected.finalBalance} PCS** across **${plan.finalExpected.ledgerMovementCount}** ledger movements`,
  `- Minimum stock: ${plan.finalExpected.minStock ?? plan.finalExpected.minimumStock} PCS; final balance above minimum: ${plan.finalExpected.aboveMinimumStock}`,
  "- DRAFT creation must not create a ledger row; only Post changes stock.",
  "- Historical item and warehouse balances must remain unchanged.",
  "",
  "## Protected fixture",
  "",
  `- Original SHA-256: \`${plan.scope.originalFixtureSha256}\``,
  `- Prepared disposable SHA-256: \`${plan.scope.preparedDisposableSha256}\``,
  "- The original database is read only for hash comparison and is never seeded, migrated, or used by the app server.",
  "",
  "## Approval state",
  "",
);
for (const [key, value] of Object.entries(plan.approvals)) lines.push(`- ${key}: **${value}**`);
lines.push("", "Explanations above are planning topics, not an approved complete narration script. Final visual/privacy/Hindi/synchronization review is still required.", "");
fs.writeFileSync(markdownPath, lines.join("\n"), { flag: "wx" });
console.log(`Rendered ${path.relative(repository, markdownPath)} from ${path.relative(repository, jsonPath)}`);
