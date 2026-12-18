// Map latest passing real-UI flow visits back to all source route templates.
// A visited route is not certification of every exposed form/action.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const inventory = JSON.parse(fs.readFileSync(path.join(root, "training-video/source-inventory.json"), "utf8"));
const summary = JSON.parse(fs.readFileSync(path.join(root, "training-video/evidence/aether-course-flow-summary.json"), "utf8"));
const coveragePath = path.join(root, "training-video/plan/route-coverage.json");
const coverage = JSON.parse(fs.readFileSync(coveragePath, "utf8"));
const templates = inventory.routes.map((entry) => entry.route);
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const matches = (template, concrete) => {
  if (!template.includes("[id]")) return template === concrete;
  const expression = template.split("[id]").map(escape).join("[^/]+");
  return new RegExp(`^${expression}$`).test(concrete);
};
const visits = new Map();
for (const step of summary.steps) {
  if (!step.latest?.ok) continue;
  const report = JSON.parse(fs.readFileSync(path.join(root, "training-video", step.latest.evidenceFile), "utf8"));
  const result = (report.results || []).find((entry) => entry.id === step.id);
  for (const concrete of result?.visited || []) {
    if (!visits.has(concrete)) visits.set(concrete, []);
    visits.get(concrete).push({ stepId: step.id, evidenceFile: step.latest.evidenceFile, resultNumber: step.latest.resultNumber });
  }
}
const routes = templates.map((template) => {
  const observed = [...visits.entries()].filter(([concrete]) => matches(template, concrete)).map(([concrete, evidence]) => ({ concrete, evidence }));
  return {
    route: template,
    realUiVisited: observed.length > 0,
    verificationLevel: observed.length ? "real-ui-route-visited" : "not-visited",
    everyExposedActionVerified: false,
    relatedDataReview: "pending",
    observations: observed,
  };
});
const missing = routes.filter((route) => !route.realUiVisited).map((route) => route.route);
const evidence = {
  generatedAt: new Date().toISOString(),
  sourceRouteCount: templates.length,
  realUiVisitedRouteCount: routes.length - missing.length,
  missing,
  interpretation: "All listed routes have a latest-passing real-UI visit when missing is empty. This does not certify every button, form, validation, permission, related-data change or narration claim.",
  routes,
};
fs.writeFileSync(path.join(root, "training-video/evidence/aether-course-route-coverage.json"), `${JSON.stringify(evidence, null, 2)}\n`);
for (const entry of coverage.routes || []) {
  const route = routes.find((candidate) => candidate.route === entry.route);
  if (!route) continue;
  entry.flowObservation = {
    realUiVisited: route.realUiVisited,
    verificationLevel: route.verificationLevel,
    observations: route.observations,
  };
  entry.demonstrationStatus = route.realUiVisited ? "real-ui-route-visited-action-verification-pending" : "not-tested";
  entry.actionEvidence = {
    flowRouteEvidence: route.realUiVisited,
    everyExposedActionVerified: false,
    relatedDataReview: "pending",
  };
  entry.releaseBlocker = true;
}
coverage.flowAudit = {
  generatedAt: evidence.generatedAt,
  sourceRouteCount: templates.length,
  realUiVisitedRouteCount: evidence.realUiVisitedRouteCount,
  missing,
  evidence: "evidence/aether-course-route-coverage.json",
  releaseNote: "Route visits do not clear every-form/action, related-data, script, voice, caption or final-media blockers.",
};
fs.writeFileSync(coveragePath, `${JSON.stringify(coverage, null, 2)}\n`);
console.log(JSON.stringify({ sourceRouteCount: templates.length, realUiVisitedRouteCount: evidence.realUiVisitedRouteCount, missing }, null, 2));
if (missing.length) process.exitCode = 1;
