// Build a deterministic route-to-module checklist from source-inventory.json.
// The map is intentionally explicit: adding an ERP route must fail this check until
// a trainer assigns it to a module and supplies demonstration evidence.
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../..");
const source = JSON.parse(fs.readFileSync(path.join(root, "training-video/source-inventory.json"), "utf8"));
const mapPath = path.join(root, "training-video/plan/route-map.json");
const map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
const routes = source.routes.map((r) => r.route);
const assigned = new Map();
const errors = [];
for (const module of map.modules) {
  if (!module.id || !module.title || !Array.isArray(module.routes)) errors.push(`Invalid module: ${JSON.stringify(module)}`);
  if (module.relatedRoutes !== undefined && !Array.isArray(module.relatedRoutes)) errors.push(`${module.id}: relatedRoutes must be an array`);
  for (const route of module.routes || []) {
    if (!routes.includes(route)) errors.push(`${module.id}: unknown route ${route}`);
    if (assigned.has(route)) errors.push(`${route}: assigned to both ${assigned.get(route)} and ${module.id}`);
    assigned.set(route, module.id);
  }
  // Cross-cutting modules demonstrate panels on routes whose primary home is
  // another module. Validate these references without creating duplicate primary
  // assignments or inflating assignedRouteCount.
  const relatedSeen = new Set();
  for (const route of module.relatedRoutes || []) {
    if (!routes.includes(route)) errors.push(`${module.id}: unknown related route ${route}`);
    if ((module.routes || []).includes(route)) errors.push(`${module.id}: related route ${route} is already a primary route`);
    if (relatedSeen.has(route)) errors.push(`${module.id}: duplicate related route ${route}`);
    relatedSeen.add(route);
  }
}
for (const route of routes) if (!assigned.has(route)) errors.push(`Unassigned source route: ${route}`);
const ui = JSON.parse(fs.readFileSync(path.join(root, "training-video/evidence/ui-inventory.readonly.json"), "utf8"));
const details = JSON.parse(fs.readFileSync(path.join(root, "training-video/evidence/detail-inventory.readonly.json"), "utf8"));
const detailByTemplate = new Map(details.results.map((r) => [r.template, r]));
const coverage = routes.map((route) => {
  const moduleId = assigned.get(route);
  const adminPage = ui.roles.ADMIN?.pages.find((p) => p.template === route || p.requested === route);
  const detail = detailByTemplate.get(route);
  const observed = adminPage || detail;
  const dynamicWithoutSeed = route.includes("[") && !observed;
  return {
    route, moduleId,
    sourceFile: source.routes.find((r) => r.route === route)?.file,
    readOnlyObservation: observed ? {
      status: observed.status ?? null,
      requested: observed.requested ?? route,
      finalPath: observed.finalPath ?? null,
      heading: observed.heading ?? "",
      evidence: detail ? "evidence/detail-inventory.readonly.json" : "evidence/ui-inventory.readonly.json",
    } : null,
    // These are deliberately not release statuses. Mutation evidence is separate.
    demonstrationStatus: dynamicWithoutSeed ? "needs-training-record" : observed ? "read-only-observed-action-verification-pending" : "not-observed",
    actionEvidence: null,
    narrationStatus: "draft-not-approved",
    releaseBlocker: true,
  };
});
const out = {
  generatedAt: new Date().toISOString(),
  sourceRouteCount: routes.length,
  assignedRouteCount: assigned.size,
  moduleCount: map.modules.length,
  relatedRouteReferenceCount: map.modules.reduce((count, module) => count + (module.relatedRoutes?.length || 0), 0),
  errors,
  important: "Read-only observation is not action verification. Every releaseBlocker must be cleared with evidence before final rendering.",
  modules: map.modules,
  routes: coverage,
};
const outPath = path.join(root, "training-video/plan/route-coverage.json");
fs.writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
console.log(`${routes.length} source routes; ${assigned.size} assigned; ${map.modules.length} modules; ${errors.length} mapping errors`);
if (errors.length) { console.error(errors.join("\n")); process.exitCode = 1; }
else console.log(`Wrote ${outPath}`);
