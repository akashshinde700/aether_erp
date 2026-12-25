import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Server code must not call or read a value exported by a "use client" module. On the server
 * such an import is only a client reference: `blankDcLine()` in a server page throws "Attempted
 * to call blankDcLine() from the server but blankDcLine is on the client" and the page shows its
 * error boundary (React #441). Rendering the export as JSX (<Form />), passing it on as a JSX
 * prop, re-exporting it and type-only imports are fine.
 *
 * Scanned: every module under src/app and src/server without a "use client" directive, plus the
 * non-client modules they import (helpers in src/lib, src/components ...). Set
 * CLIENT_BOUNDARY_ROOT to scan another copy of the app (read only), e.g. to show the scan fails
 * on a tree that still has the bug.
 */
const ROOT = path.resolve(process.env.CLIENT_BOUNDARY_ROOT || path.join(__dirname, ".."));

const EXTS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"];

type Finding = { file: string; line: number; binding: string; from: string; usage: string };
type Scan = { findings: Finding[]; serverModules: string[]; clientModules: string[] };

/** Directive prologue check: `"use client"` must come before any other statement. */
function hasDirective(sf: ts.SourceFile, directive: string): boolean {
  for (const st of sf.statements) {
    if (!ts.isExpressionStatement(st) || !ts.isStringLiteral(st.expression)) return false;
    if (st.expression.text === directive) return true;
  }
  return false;
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Scans `files` (absolute path → source) of an app whose source directory is `srcDir`.
 * Pure: works on an in-memory tree as well as on the real one.
 */
function scanClientBoundary(files: Map<string, string>, srcDir: string): Scan {
  const norm = (p: string) => path.normalize(p);
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string) => {
    let sf = parsed.get(file);
    if (!sf) {
      sf = ts.createSourceFile(file, files.get(file) ?? "", ts.ScriptTarget.Latest, true, scriptKind(file));
      parsed.set(file, sf);
    }
    return sf;
  };
  const isClient = (file: string) => hasDirective(parse(file), "use client");
  const resolve = (from: string, spec: string): string | null => {
    let base: string;
    if (spec.startsWith("@/")) base = path.join(srcDir, spec.slice(2));
    else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
    else return null;
    for (const cand of [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => path.join(base, "index" + e))]) {
      if (files.has(norm(cand))) return norm(cand);
    }
    return null;
  };

  /** The "use client" module behind export `name` of `file`, following re-exports of plain modules. */
  const clientSource = (file: string, name: string, seen = new Set<string>()): string | null => {
    if (isClient(file)) return file;
    const key = `${file}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const sf = parse(file);
    for (const st of sf.statements) {
      if (!ts.isExportDeclaration(st) || st.isTypeOnly) continue;
      const from = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? resolve(file, st.moduleSpecifier.text) : null;
      if (!st.exportClause) {
        // export * from "./x"
        const hit = from && name !== "default" ? clientSource(from, name, seen) : null;
        if (hit) return hit;
        continue;
      }
      if (!ts.isNamedExports(st.exportClause)) continue;
      for (const el of st.exportClause.elements) {
        if (el.isTypeOnly || el.name.text !== name) continue;
        const local = (el.propertyName ?? el.name).text;
        if (from) return clientSource(from, local, seen);
        // import { x } from "./Client"; export { x };
        for (const imp of sf.statements) {
          if (!ts.isImportDeclaration(imp) || !imp.importClause || imp.importClause.isTypeOnly || !ts.isStringLiteral(imp.moduleSpecifier)) continue;
          const target = resolve(file, imp.moduleSpecifier.text);
          if (!target) continue;
          if (imp.importClause.name?.text === local) return clientSource(target, "default", seen);
          const nb = imp.importClause.namedBindings;
          if (nb && ts.isNamedImports(nb)) {
            for (const spec of nb.elements) {
              if (!spec.isTypeOnly && spec.name.text === local) return clientSource(target, (spec.propertyName ?? spec.name).text, seen);
            }
          }
        }
      }
    }
    return null;
  };

  const valueImports = (file: string): string[] => {
    const out: string[] = [];
    for (const st of parse(file).statements) {
      const spec = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)
        ? st.moduleSpecifier.text : null;
      if (!spec) continue;
      if (ts.isImportDeclaration(st) && st.importClause?.isTypeOnly) continue;
      if (ts.isExportDeclaration(st) && st.isTypeOnly) continue;
      const target = resolve(file, spec);
      if (target) out.push(target);
    }
    return out;
  };

  const all = [...files.keys()].filter((f) => EXTS.some((e) => f.endsWith(e)) && !f.endsWith(".d.ts"));
  const clientModules = all.filter(isClient);
  const under = (dir: string) => (f: string) => f.startsWith(path.join(srcDir, dir) + path.sep);
  const server = new Set<string>();
  const stack = all.filter((f) => (under("app")(f) || under("server")(f)) && !isClient(f));
  while (stack.length) {
    const f = stack.pop()!;
    if (server.has(f)) continue;
    server.add(f);
    for (const dep of valueImports(f)) if (!server.has(dep) && !isClient(dep)) stack.push(dep);
  }

  // Import bindings of server modules that resolve to a "use client" module.
  type Binding = { name: ts.Identifier; from: string; namespace: boolean };
  const tracked = new Map<string, Binding[]>();
  for (const f of server) {
    const list: Binding[] = [];
    for (const st of parse(f).statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const target = resolve(f, st.moduleSpecifier.text);
      if (!target) continue;
      const from = st.moduleSpecifier.text;
      const clause = st.importClause;
      if (clause.name && clientSource(target, "default")) list.push({ name: clause.name, from, namespace: false });
      const nb = clause.namedBindings;
      if (nb && ts.isNamespaceImport(nb) && isClient(target)) list.push({ name: nb.name, from, namespace: true });
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (!el.isTypeOnly && clientSource(target, (el.propertyName ?? el.name).text)) list.push({ name: el.name, from, namespace: false });
        }
      }
    }
    if (list.length) tracked.set(f, list);
  }

  // Exact (scope-aware) references through a checker over just those modules; nothing is resolved.
  const findings: Finding[] = [];
  if (tracked.size) {
    const host = ts.createCompilerHost({});
    host.getSourceFile = (fileName) => parsed.get(norm(fileName));
    host.fileExists = (fileName) => parsed.has(norm(fileName));
    host.readFile = (fileName) => files.get(norm(fileName));
    const program = ts.createProgram({
      rootNames: [...tracked.keys()],
      options: { noResolve: true, noLib: true, types: [], allowJs: true, jsx: ts.JsxEmit.Preserve, noEmit: true },
      host,
    });
    const checker = program.getTypeChecker();

    const isJsxTag = (n: ts.Node) => {
      const p = n.parent;
      return (ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p)) && p.tagName === n;
    };
    const inTypePosition = (n: ts.Node) => {
      for (let cur = n; cur.parent; cur = cur.parent) {
        const p = cur.parent;
        if (ts.isExpressionWithTypeArguments(p)) {
          // `interface I extends X` / `implements X` are types; `class C extends X` reads X.
          const clause = p.parent;
          return ts.isHeritageClause(clause) && (clause.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(clause.parent));
        }
        if (ts.isTypeNode(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p)) return true;
      }
      return false;
    };
    /** null = allowed (render, type, re-export, pass as a JSX prop); otherwise how the value is read. */
    const usageOf = (id: ts.Identifier, namespace: boolean): string | null => {
      if (inTypePosition(id)) return null;
      let node: ts.Node = id;
      const p0 = id.parent;
      if (namespace) {
        // NS.Export is the export itself; `NS` alone is the whole module proxy.
        if ((ts.isPropertyAccessExpression(p0) || ts.isElementAccessExpression(p0)) && p0.expression === id) node = p0;
        else if (!ts.isExportSpecifier(p0)) return "read";
      }
      const p = node.parent;
      if (isJsxTag(node) || ts.isExportSpecifier(p) || ts.isExportAssignment(p)) return null;
      if (ts.isJsxExpression(p) && p.expression === node && ts.isJsxAttribute(p.parent)) return null;
      if (ts.isCallExpression(p) && p.expression === node) return "call";
      if (ts.isTaggedTemplateExpression(p) && p.tag === node) return "call";
      if (ts.isNewExpression(p) && p.expression === node) return "new";
      if (ts.isPropertyAccessExpression(p) && p.expression === node) return "member";
      if (ts.isElementAccessExpression(p) && p.expression === node) return "index";
      if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || ts.isJsxSpreadAttribute(p)) return "spread";
      return "read";
    };

    for (const [f, bindings] of tracked) {
      const sf = program.getSourceFile(f)!;
      const byName = new Map<string, { b: Binding; sym: ts.Symbol | undefined }>();
      for (const b of bindings) byName.set(b.name.text, { b, sym: checker.getSymbolAtLocation(b.name) });
      const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node)) {
          const hit = byName.get(node.text);
          const decl = ts.isImportSpecifier(node.parent) || ts.isImportClause(node.parent) || ts.isNamespaceImport(node.parent);
          if (hit && hit.sym && !decl) {
            const sym = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
              ? checker.getShorthandAssignmentValueSymbol(node.parent)
              : checker.getSymbolAtLocation(node);
            if (sym === hit.sym) {
              const usage = ts.isShorthandPropertyAssignment(node.parent) ? "read" : usageOf(node, hit.b.namespace);
              if (usage) {
                findings.push({
                  file: path.relative(path.dirname(srcDir), f).split(path.sep).join("/"),
                  line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
                  binding: node.text, from: hit.b.from, usage,
                });
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  }
  return { findings, serverModules: [...server], clientModules };
}

function loadTree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== ".next") walk(p);
      } else if (EXTS.some((x) => e.name.endsWith(x))) {
        files.set(path.normalize(p), fs.readFileSync(p, "utf8"));
      }
    }
  };
  walk(path.join(root, "src"));
  return files;
}

describe("server code never calls or reads a value from a \"use client\" module", () => {
  it("the scanner flags calls, member reads, spreads and plain reads, and allows JSX, props, types and re-exports", () => {
    const src = path.resolve("/virtual-app/src");
    const at = (rel: string) => path.join(src, ...rel.split("/"));
    const files = new Map<string, string>([
      [at("components/Form.tsx"), `"use client";
export type Line = { qty: string };
export const blankLine = (): Line => ({ qty: "" });
export const DEFAULTS = { qty: "1" };
export const STEPS = ["a", "b"];
export function Form(_: { lines: Line[]; render?: unknown }) { return null; }
export default function Panel() { return null; }`],
      [at("components/barrel.ts"), `export { blankLine as makeLine } from "./Form";
export * from "./Form";`],
      [at("components/meta.ts"), `export const blank = () => ({ qty: "" });`],
      [at("app/broken/page.tsx"), `import { Form, blankLine, DEFAULTS, STEPS, type Line } from "@/components/Form";
import { makeLine } from "@/components/barrel";
export default function Page() {
  const lines: Line[] = [blankLine(), { ...DEFAULTS }, makeLine()];
  const first = STEPS[0];
  const bag = { blankLine };
  return <Form lines={lines} render={bag} />;
}`],
      [at("app/fine/page.tsx"), `import Panel, { Form, blankLine, type Line } from "@/components/Form";
import type { Line as L2 } from "@/components/Form";
import * as Client from "@/components/Form";
import { blank } from "@/components/meta";
type Props = { line: L2; make: typeof Client.blankLine; same: typeof blankLine };
export default function Page() {
  const blankLine = () => blank();
  const lines: Line[] = [blankLine()];
  return <><Panel /><Form lines={lines} render={Panel} /><Client.Form lines={lines} /></>;
}`],
      [at("components/clientOnly.tsx"), `"use client";
import { blankLine } from "./Form";
export const lines = [blankLine()];`],
    ]);
    const scan = scanClientBoundary(files, src);
    const got = scan.findings.map((f) => `${f.file}:${f.line} ${f.binding} ${f.usage}`).sort();
    assert.deepEqual(got, [
      "src/app/broken/page.tsx:4 DEFAULTS spread",
      "src/app/broken/page.tsx:4 blankLine call",
      "src/app/broken/page.tsx:4 makeLine call",
      "src/app/broken/page.tsx:5 STEPS index",
      "src/app/broken/page.tsx:6 blankLine read",
    ]);
    assert.ok(scan.serverModules.includes(at("components/barrel.ts")), "plain modules imported by server code are scanned too");
    assert.ok(!scan.serverModules.includes(at("components/clientOnly.tsx")), "client modules may call their own helpers");
  });

  it(`finds no such use in ${path.relative(path.join(__dirname, ".."), ROOT) || "this app"}`, () => {
    const files = loadTree(ROOT);
    const scan = scanClientBoundary(files, path.join(ROOT, "src"));
    // The scan really ran over the app (guards against a wrong root silently passing).
    assert.ok(scan.serverModules.length >= 300, `server modules scanned: ${scan.serverModules.length}`);
    assert.ok(scan.clientModules.length >= 100, `"use client" modules found: ${scan.clientModules.length}`);
    for (const page of ["delivery-challans/new/page.tsx", "requisitions/new/page.tsx"]) {
      assert.ok(scan.serverModules.includes(path.join(ROOT, "src", "app", "(dashboard)", ...page.split("/"))), `${page} is scanned`);
    }
    assert.deepEqual(
      scan.findings.map((f) => `${f.file}:${f.line} ${f.usage}s ${f.binding} from "use client" module ${f.from}`),
      [],
      "move these helpers into a plain module (no \"use client\") imported by both the server code and the client component",
    );
  });
});
