// Extract a reviewable training inventory from the actual ERP TSX/Prisma source.
// Run from the Git root: node training-video/scripts/extract-source-inventory.mjs
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("../../lastrivon-erp/node_modules/typescript");
const root = path.resolve(import.meta.dirname, "../..");
const erp = path.join(root, "lastrivon-erp");
const appRoot = path.join(erp, "src/app");
const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.name.endsWith(".tsx")) files.push(file);
  }
}
walk(appRoot);
walk(path.join(erp, "src/components"));

function routeFor(file) {
  if (!file.startsWith(appRoot)) return null;
  let route = path.dirname(path.relative(appRoot, file)).split(path.sep)
    .filter((part) => part && !part.startsWith("(") && part !== ".").join("/");
  return `/${route}`;
}
function property(object, name) {
  return object.properties.find((p) => (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
}
function primitive(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  const text = node.getText();
  return text.length > 700 ? `${text.slice(0, 697)}…` : text;
}
function objectRecords(node, variables, seen = new Set()) {
  if (!node) return [];
  if (ts.isParenthesizedExpression(node)) return objectRecords(node.expression, variables, seen);
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.filter(ts.isObjectLiteralExpression).map((object) => {
      const record = {};
      for (const prop of object.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = prop.name.getText().replace(/^['"]|['"]$/g, "");
        record[key] = primitive(prop.initializer);
      }
      return record;
    });
  }
  if (ts.isIdentifier(node) && !seen.has(node.text)) {
    seen.add(node.text);
    return objectRecords(variables.get(node.text), variables, seen);
  }
  return [];
}

const inventory = { source: "lastrivon-erp", routes: [], componentUsage: [], componentUsages: [], componentDefinitions: [], prisma: { models: [], enums: [] }, notes: [] };
const trackedComponents = new Set([
  "DocForm", "EntityForm", "DocActions", "MiniForm", "DataTable", "AttachmentPanel", "SimpleAttachmentPanel",
  "AssignmentItem", "DepartmentDelegation", "BillToShiftPanel", "BomExplosion", "ChecklistPanel", "JobcardAssignPanel",
  "NotesPanel", "OperationTasksPanel", "OperationAssignForm", "GrnAcceptanceForm", "ProductionCompletionForm",
  "ProductionReworkForm", "QualityResultForm", "SourceReturnForm", "PaymentAllocForm", "VendorRejectionDispositionForm",
  "VendorWorkOrderActions", "VendorWorkOrderCard", "TopBar", "PrintBar",
]);
for (const file of files.sort()) {
  const relative = path.relative(erp, file);
  const route = path.basename(file) === "page.tsx" ? routeFor(file) : null;
  if (route && path.basename(file) === "page.tsx") inventory.routes.push({ route, file: relative });
  const text = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const variables = new Map();
  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) variables.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  }
  collect(sf);
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const component = node.tagName.getText();
      if (["DocForm", "EntityForm", "DocActions", "MiniForm"].includes(component)) {
        const record = { file: relative, route, component, props: {}, fields: [], lineColumns: [], actions: [] };
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr)) record.props[attr.name.text] = attr.initializer?.getText() ?? true;
        }
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || !attr.initializer || !ts.isJsxExpression(attr.initializer)) continue;
          const name = attr.name.text;
          const expression = attr.initializer.expression;
          const records = objectRecords(expression, variables);
          if (["headers", "fields"].includes(name)) record.fields = records;
          if (name === "lineCols") record.lineColumns = records;
          if (name === "actions") record.actions = records;
        }
        inventory.componentUsage.push(record);
      }
      if (trackedComponents.has(component)) {
        inventory.componentUsages.push({ file: relative, route, component, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}
const schema = fs.readFileSync(path.join(erp, "prisma/schema.prisma"), "utf8");
for (const match of schema.matchAll(/^model\s+(\w+)/gm)) inventory.prisma.models.push(match[1]);
for (const match of schema.matchAll(/^enum\s+(\w+)/gm)) inventory.prisma.enums.push(match[1]);
inventory.notes.push("Fields/actions are static TSX extraction; hidden expressions and server-side guards must also be reviewed.");
inventory.notes.push("A route's existence does not imply access for every role; use src/lib/permissions.ts and src/server/api/rbac.ts.");
inventory.notes.push("Component usage is a coverage index, not proof that a workflow is operable; inspect each definition and API guard.");
for (const component of [...trackedComponents].sort()) {
  // Some shared controls (notably PrintBar) live under src/app rather than
  // src/components. Search the already-walked TSX files so definitions and
  // usages cannot silently drift into separate inventories.
  const file = files.find((candidate) => path.basename(candidate) === `${component}.tsx`);
  if (!file) continue;
  const text = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const record = { component, file: path.relative(erp, file), fields: [], actions: [], endpoints: [], notes: [] };
  function inspect(node) {
    if (ts.isJsxAttribute(node)) {
      const opening = node.parent.parent;
      const control = opening.tagName?.getText() ?? "";
      const attribute = node.name.text;
      if (["name", "aria-label", "placeholder"].includes(attribute) || (control === "Field" && attribute === "label") || (control === "LinkButton" && attribute === "label")) {
        record.fields.push({ control, attribute, expression: node.initializer?.getText() ?? "true", line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
      }
    }
    if (ts.isJsxElement(node) && ts.isIdentifier(node.openingElement.tagName) && ["button", "Button", "SmallBtn", "ActionButton", "LinkButton"].includes(node.openingElement.tagName.text)) {
      const textValue = node.children.map((child) => {
        if (ts.isJsxText(child)) return child.text;
        if (ts.isJsxExpression(child)) return child.expression?.getText() ?? "";
        return "";
      }).join(" ").replace(/\s+/g, " ").trim();
      if (textValue) {
        const onClick = node.openingElement.attributes.properties.find((attr) => ts.isJsxAttribute(attr) && attr.name.text === "onClick");
        record.actions.push({ control: node.openingElement.tagName.text, label: textValue, onClick: onClick?.initializer?.getText() || null, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
      }
    }
    if (ts.isCallExpression(node) && ((ts.isIdentifier(node.expression) && node.expression.text === "fetch") || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "fetch"))) {
      const arg = node.arguments[0];
      if (arg) record.endpoints.push({ expression: arg.getText(), line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
    }
    ts.forEachChild(node, inspect);
  }
  inspect(sf);
  const seenActions = new Set();
  record.actions = record.actions.filter(a => !seenActions.has(a.label) && seenActions.add(a.label));
  inventory.componentDefinitions.push(record);
}
const destination = path.join(root, "training-video/source-inventory.json");
fs.writeFileSync(destination, `${JSON.stringify(inventory, null, 2)}\n`);
console.log(`Wrote ${path.relative(root, destination)}: ${inventory.routes.length} routes, ${inventory.componentUsage.length} form/action usages, ${inventory.prisma.models.length} models.`);
for (const item of inventory.componentUsage) {
  console.log(`${item.route ?? item.file} · ${item.component} · fields=${item.fields.length} lines=${item.lineColumns.length} actions=${item.actions.length}`);
}
