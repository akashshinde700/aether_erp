import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Tailwind's `sr-only` is `position: absolute` (a 1x1 clipped box). When no ancestor up to the page is positioned, its
 * containing block is the initial containing block, so the `overflow-x-auto` wrapper of a wide table and main's
 * `overflow-x-hidden` cannot clip it. Sitting at its static position far right in a table, it widens the whole document on
 * phones: innerWidth grows past the device width, the top bar's menu button and the fixed bottom navigation move off
 * screen, and a sideways swipe pans the page (/advances, /pm/timesheets and /shifts did this). The fix is `relative` on the
 * cell, button or element that directly contains the sr-only node.
 *
 * Round 4 (hf2b): on desktop the same unanchored box, placed at its static position below the fold, made the whole document
 * scroll at 1366x768 next to main's own scroller (/eway-bills/new and /:id/edit, /pm/tasks list and board, the project tasks
 * tab, /mrp/new, /advances/1). globals.css now makes `.dashboard-main` (the dashboard <main>) position: relative, so such a
 * box is held by main and can no longer lengthen or widen the document; the rules below still ask for a positioned parent,
 * because inside a wide table on a phone the box would still widen main's own (hidden) scroll area.
 *
 * Rules, checked statically in every src/**\/*.tsx file:
 *  1. A JSX element with the `sr-only` class whose nearest JSX parent is a <th>, <td>, <button>, the ui <Button>, a <label>,
 *     a <table> (thead or caption), a <fieldset> (legend) or the ui <Card> (its children sit in an unpositioned body div)
 *     needs a parent whose className has `relative`, `absolute`, `fixed` or `sticky`. The exception is an ancestor in the same JSX
 *     tree that is `fixed` (a dialog: fixed boxes are not part of the document's scrollable area).
 *  2. A <table> must not carry `sr-only` itself. A table never shrinks below its content, and phones give every table
 *     min-width 36rem. Put sr-only on a wrapper instead.
 *  3. An `sr-only` element with a <table> child needs an inline `style={{ overflow: "hidden" }}`. Otherwise the unlayered
 *     mobile rule `div:has(> table) { overflow-x: auto }` in globals.css beats the utility and makes it a 1x1 focusable scroller.
 *
 * Understood className values: string literals, template literals, `cn(...)` and `clsx(...)` calls, and identifiers bound
 * to string constants in the same file or exported from src/components/ui.tsx (`th`, `td`, ...). <Button> adds the
 * `base` classes of ui.tsx's Button. A position utility counts only when it applies on phones and every time: an
 * unprefixed token outside any condition. `md:relative`, `cond && "relative"` or a ternary branch do not count.
 *
 * Known limits. Keep them in mind when you review a new sr-only:
 *  - Only the direct JSX parent is checked, within one file (`seen` records every sr-only node with its parent, checked or not). An sr-only node inside a label, span or div in a table cell
 *    is not seen. One example is the serial-chip checkbox that lots/CandidatePicker.tsx's SerialPicker renders into a
 *    <td>. A parent rendered by another component is not seen either.
 *  - The test cannot tell whether the parent really sits in a wide or scrolling container. Buttons in wrapping toolbars,
 *    card layouts or the desktop rail are listed in REVIEWED_SAFE with the reason. An entry that no longer matches a finding
 *    fails the test, so the list cannot go stale.
 *  - A className it cannot resolve (a variable from another module, or a call other than cn/clsx) counts as "no position",
 *    so the finding asks for an explicit `relative`.
 *
 * Set SR_ONLY_ROOT to scan another copy of the app (read only), e.g. to show the scan fails on a tree that still has the bug.
 */
const ROOT = path.resolve(process.env.SR_ONLY_ROOT || path.join(__dirname, ".."));

const POSITION = new Set(["relative", "absolute", "fixed", "sticky"]);
/**
 * Parents whose box can sit low in a long page or inside a scroller: table cells and buttons (round 3), plus labels, tables
 * (thead.sr-only), fieldsets (legend.sr-only) and the ui <Card>, whose children render in an unpositioned body div (round 4).
 */
const CHECKED_PARENTS = new Set(["th", "td", "button", "Button", "label", "table", "fieldset", "Card"]);
const CLASS_CALLS = new Set(["cn", "clsx"]);

/** Reviewed sites flagged by rule 1 that cannot widen the page (file + the sr-only text as written in the JSX). */
const REVIEWED_SAFE: { file: string; text: string; reason: string }[] = [
  { file: "src/components/pm/TimesheetGrid.tsx", text: "Previous week", reason: "wrapping week toolbar above the grid, not inside the scrolling table" },
  { file: "src/components/pm/TimesheetGrid.tsx", text: "Next week", reason: "wrapping week toolbar above the grid, not inside the scrolling table" },
  { file: "src/components/Sidebar.tsx", text: "{g.label}", reason: "collapsed desktop rail only (hidden below md); the phone drawer is a fixed dialog" },
  // Round 4: label / table / fieldset parents. None sits in a horizontal scroller at a point past the screen edge, and
  // `.dashboard-main` is positioned (asserted below), so none can lengthen or widen the document. Each should still get
  // `relative` on its parent from the file's owner (round-4 integration request); then drop the entry here.
  { file: "src/app/(dashboard)/action-center/ActionCenterView.tsx", text: "{list.label}: parties ranked by overdue amount, then by balance", reason: "caption sits at the table's top-left corner, the start of its scroller; held by the positioned main" },
  { file: "src/app/(dashboard)/mrp/new/ProjectMrpForm.tsx", text: "Supply sources", reason: "legend at the top-left of a fieldset in a card, no table or scroller; held by the positioned main" },
  { file: "src/components/crm/FilterBar.tsx", text: "{f.label}", reason: "label in the wrapping (flex-wrap) filter row at the top of a list page; held by the positioned main" },
  { file: "src/components/lots/AllocationForm.tsx", text: "<input>", reason: "serial chip checkbox in a wrapping, vertically scrolling chip box, no table; held by the positioned main" },
  { file: "src/components/lots/LotActions.tsx", text: "<input>", reason: "serial chip checkboxes and the direction radios render inside LotDialog, a fixed dialog" },
  { file: "src/components/lots/SerialInput.tsx", text: "{label}", reason: "legend of the serial box in lot entry cards (grid rows, no table) or a fixed LotDialog; held by the positioned main" },
  { file: "src/components/lots/SerialInput.tsx", text: "<input>", reason: "mode radios in a wrapping segmented control in lot entry cards or a fixed LotDialog; held by the positioned main" },
  { file: "src/components/lots/TrackingSettingsTable.tsx", text: "Show", reason: "label in the wrapping filter row above the table, not inside it; held by the positioned main" },
  { file: "src/components/lots/TrackingSettingsTable.tsx", text: "Item type", reason: "label in the wrapping filter row above the table, not inside it; held by the positioned main" },
];

type Classes = { always: string[]; maybe: string[] };
type Finding = { file: string; line: number; rule: "parent" | "table" | "table-wrapper"; parent: string; text: string };
type Seen = { file: string; line: number; parent: string; text: string; positioned: boolean; inFixed: boolean };
type Scan = { files: number; srOnly: number; findings: Finding[]; seen: Seen[] };
type JsxEl = ts.JsxElement | ts.JsxSelfClosingElement;

const isEl = (n: ts.Node): n is JsxEl => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n);
const opening = (el: JsxEl) => (ts.isJsxElement(el) ? el.openingElement : el);
const tagOf = (el: JsxEl) => opening(el).tagName.getText();
const tokens = (s: string) => s.split(/\s+/).filter(Boolean).map((t) => t.replace(/^!|!$/g, ""));

function attr(el: JsxEl, name: string): ts.JsxAttribute | undefined {
  for (const p of opening(el).attributes.properties) {
    if (ts.isJsxAttribute(p) && p.name.getText() === name) return p;
  }
  return undefined;
}

/** Collects the class strings of an expression; `conditional` strings may or may not apply. */
function collect(expr: ts.Expression, consts: Map<string, string>, conditional: boolean, out: Classes): void {
  const push = (s: string) => (conditional ? out.maybe : out.always).push(...tokens(s));
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) push(expr.text);
  else if (ts.isTemplateExpression(expr)) {
    push(expr.head.text);
    for (const span of expr.templateSpans) {
      collect(span.expression, consts, conditional, out);
      push(span.literal.text);
    }
  } else if (ts.isIdentifier(expr)) {
    const v = consts.get(expr.text);
    if (v !== undefined) push(v);
  } else if (ts.isParenthesizedExpression(expr)) collect(expr.expression, consts, conditional, out);
  else if (ts.isConditionalExpression(expr)) {
    collect(expr.whenTrue, consts, true, out);
    collect(expr.whenFalse, consts, true, out);
  } else if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) collect(expr.right, consts, true, out);
    else if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      collect(expr.left, consts, true, out);
      collect(expr.right, consts, true, out);
    } else if (op === ts.SyntaxKind.PlusToken) {
      collect(expr.left, consts, conditional, out);
      collect(expr.right, consts, conditional, out);
    }
  } else if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && CLASS_CALLS.has(expr.expression.text)) {
    for (const a of expr.arguments) collect(a, consts, conditional, out);
  } else if (ts.isArrayLiteralExpression(expr)) {
    for (const e of expr.elements) collect(e, consts, conditional, out);
  }
}

function classesOf(el: JsxEl, consts: Map<string, string>): Classes {
  const out: Classes = { always: [], maybe: [] };
  const init = attr(el, "className")?.initializer;
  if (!init) return out;
  if (ts.isStringLiteral(init)) collect(init, consts, false, out);
  else if (ts.isJsxExpression(init) && init.expression) collect(init.expression, consts, false, out);
  return out;
}

/** The JSX element whose children hold `el` (fragments and {expressions}, map callbacks included, are transparent). */
function parentOf(el: JsxEl): JsxEl | undefined {
  let prev: ts.Node = el;
  for (let n: ts.Node | undefined = el.parent; n && !ts.isSourceFile(n); prev = n, n = n.parent) {
    if (ts.isJsxElement(n)) return n.children.some((c) => c === prev) ? n : undefined;
    if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n) || ts.isJsxAttribute(n)) return undefined;
  }
  return undefined;
}

function ancestorsOf(el: JsxEl): JsxEl[] {
  const out: JsxEl[] = [];
  for (let n: ts.Node | undefined = el.parent; n && !ts.isSourceFile(n); n = n.parent) if (isEl(n)) out.push(n);
  return out;
}

function childElements(el: JsxEl): JsxEl[] {
  if (!ts.isJsxElement(el)) return [];
  const out: JsxEl[] = [];
  const take = (e: ts.Node | undefined): void => {
    if (!e) return;
    if (isEl(e)) out.push(e);
    else if (ts.isParenthesizedExpression(e)) take(e.expression);
    else if (ts.isConditionalExpression(e)) { take(e.whenTrue); take(e.whenFalse); }
    else if (ts.isBinaryExpression(e)) take(e.right);
  };
  for (const c of el.children) {
    if (ts.isJsxExpression(c)) take(c.expression);
    else take(c);
  }
  return out;
}

function hasInlineOverflowHidden(el: JsxEl): boolean {
  const init = attr(el, "style")?.initializer;
  const obj = init && ts.isJsxExpression(init) ? init.expression : undefined;
  if (!obj || !ts.isObjectLiteralExpression(obj)) return false;
  return obj.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText().replace(/["']/g, "") === "overflow"
    && ts.isStringLiteral(p.initializer) && (p.initializer.text === "hidden" || p.initializer.text === "clip"));
}

function textOf(el: JsxEl): string {
  if (!ts.isJsxElement(el)) return `<${tagOf(el)}>`;
  const s = el.children.map((c) => (ts.isJsxText(c) ? c.text : ts.isJsxExpression(c) ? `{${c.expression?.getText() ?? ""}}` : `<${isEl(c) ? tagOf(c) : "?"}>`)).join("");
  return s.replace(/\s+/g, " ").trim();
}

const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** String constants exported from ui.tsx (th, td, ...) and the always-applied `base` classes of its Button. */
function readUi(text: string | undefined): { consts: Map<string, string>; buttonBase: string[] } {
  const consts = new Map<string, string>();
  const buttonBase: string[] = [];
  if (text === undefined) return { consts, buttonBase };
  const sf = parse("ui.tsx", text);
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isStringLiteral(d.initializer) || ts.isNoSubstitutionTemplateLiteral(d.initializer))) consts.set(d.name.text, d.initializer.text);
      }
    }
    if (ts.isFunctionDeclaration(st) && st.name?.text === "Button" && st.body) {
      const visit = (n: ts.Node): void => {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "base" && n.initializer && ts.isStringLiteral(n.initializer)) buttonBase.push(...tokens(n.initializer.text));
        ts.forEachChild(n, visit);
      };
      visit(st.body);
    }
  }
  return { consts, buttonBase };
}

/** ui.tsx constants imported by this file, overlaid with its own `const x = "..."` (a name bound twice to different strings is dropped). */
function fileConsts(sf: ts.SourceFile, file: string, srcDir: string, ui: Map<string, string>): Map<string, string> {
  const consts = new Map<string, string>();
  const uiPath = path.join(srcDir, "components", "ui");
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    const target = spec.startsWith("@/") ? path.join(srcDir, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : "";
    if (path.normalize(target).replace(/\.tsx?$/, "") !== path.normalize(uiPath)) continue;
    const named = st.importClause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const s of named.elements) {
        const v = ui.get((s.propertyName ?? s.name).text);
        if (v !== undefined) consts.set(s.name.text, v);
      }
    }
  }
  const local = new Map<string, string | null>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isStringLiteral(n.initializer) || ts.isNoSubstitutionTemplateLiteral(n.initializer))
      && ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.Const)) {
      const prev = local.get(n.name.text);
      local.set(n.name.text, prev === undefined || prev === n.initializer.text ? n.initializer.text : null);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  for (const [k, v] of local) {
    if (v === null) consts.delete(k);
    else consts.set(k, v);
  }
  return consts;
}

/** Scans `files` (absolute path → source) of an app whose source directory is `srcDir`. Pure: works on an in-memory tree. */
function scanSrOnly(files: Map<string, string>, srcDir: string): Scan {
  const root = path.dirname(srcDir);
  const ui = readUi(files.get(path.join(srcDir, "components", "ui.tsx")));
  const scan: Scan = { files: 0, srOnly: 0, findings: [], seen: [] };
  for (const [file, text] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    if (!file.endsWith(".tsx")) continue;
    scan.files++;
    const sf = parse(file, text);
    const consts = fileConsts(sf, file, srcDir, ui.consts);
    const rel = path.relative(root, file).split(path.sep).join("/");
    const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const visit = (n: ts.Node): void => {
      if (isEl(n)) {
        const c = classesOf(n, consts);
        const tag = tagOf(n);
        if ([...c.always, ...c.maybe].includes("sr-only")) {
          scan.srOnly++;
          const base = { file: rel, line: lineOf(n), text: textOf(n) };
          if (tag === "table") scan.findings.push({ ...base, rule: "table", parent: "table" });
          if (childElements(n).some((ch) => tagOf(ch) === "table") && !hasInlineOverflowHidden(n)) scan.findings.push({ ...base, rule: "table-wrapper", parent: tag });
          const p = parentOf(n);
          const ptag = p ? tagOf(p) : "";
          if (p) {
            const always = [...classesOf(p, consts).always, ...(ptag === "Button" ? ui.buttonBase : [])];
            const positioned = always.some((t) => POSITION.has(t));
            const inFixed = ancestorsOf(n).some((a) => classesOf(a, consts).always.includes("fixed"));
            scan.seen.push({ ...base, parent: ptag, positioned, inFixed });
            if (CHECKED_PARENTS.has(ptag) && !positioned && !inFixed) scan.findings.push({ ...base, rule: "parent", parent: ptag });
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return scan;
}

function loadTree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== ".next") walk(p);
      } else if (e.name.endsWith(".tsx")) files.set(p, fs.readFileSync(p, "utf8"));
    }
  };
  walk(path.join(root, "src"));
  return files;
}

const show = (f: Finding) => `${f.file}:${f.line} [${f.rule}] <${f.parent}> "${f.text}"`;

describe("sr-only boxes cannot widen the page on phones", () => {
  it("the scanner flags unpositioned th/td/button parents, sr-only tables and scrolling sr-only wrappers, and accepts positioned ones", () => {
    const src = path.join(path.sep, "fixture", "src");
    const files = new Map<string, string>([
      [path.join(src, "components", "ui.tsx"), `export function Button({ children, className }: { children: React.ReactNode; className?: string }) {
  const base = "inline-flex items-center gap-1.5 rounded-md";
  return <button type="button" className={cn(base, className)}>{children}</button>;
}
export const th = "px-3 py-2 text-left bg-slate-50";
export const td = "px-3 py-2 text-sm";`],
      [path.join(src, "app", "page.tsx"), `import { Button, cn, td, th as headCls } from "@/components/ui";
const stickyCls = "sticky left-0 z-10";
export default function Page({ on }: { on: boolean }) {
  return (
    <div>
      <table><thead><tr>
        <th className={headCls}><span className="sr-only">bad th constant</span></th>
        <th className={\`\${headCls} relative\`}><span className="sr-only">ok template</span></th>
        <th className={cn(headCls, "relative")}><span className="sr-only">ok cn</span></th>
        <th className="px-2 py-2"><span className="sr-only">bad literal</span></th>
        <th className={stickyCls}><span className="sr-only">ok sticky constant</span></th>
        <th className={cn(headCls, on && "relative")}><span className="sr-only">bad conditional position</span></th>
        <th className="md:relative px-2"><span className="sr-only">bad prefixed position</span></th>
      </tr></thead>
      <tbody><tr>
        <td className={td}>{on && <span className="sr-only">bad td</span>}</td>
        <td><button type="button" className="rounded p-1"><svg /><span className="sr-only">bad button</span></button></td>
        <td><button type="button" className="relative rounded p-1"><span className="sr-only">ok button</span></button></td>
        <td><Button><span className="sr-only">bad Button</span></Button></td>
        <td><Button className="relative"><span className="sr-only">ok Button</span></Button></td>
        <td><label className="flex"><input type="checkbox" className="sr-only" /></label></td>
      </tr></tbody></table>
      <table className="sr-only"><tbody /></table>
      <div className="sr-only"><table /></div>
      <div className="sr-only" style={{ overflow: "hidden" }}><table /></div>
      <div className="fixed inset-0"><div><button type="button"><span className="sr-only">ok in a fixed dialog</span></button></div></div>
      {[1].map((i) => <button key={i} type="button"><span className={cn("sr-only")}>bad in a map</span></button>)}
      <label className="mb-1 flex gap-1">Field<span className="sr-only">bad label</span></label>
      <label className="relative mb-1 flex gap-1">Field<span className="sr-only">ok label</span></label>
      <table className="w-full"><thead className="sr-only"><tr><th>A</th></tr></thead></table>
      <table className="relative w-full"><caption className="sr-only">ok table</caption></table>
      <fieldset className="space-y-3"><legend className="sr-only">bad fieldset</legend></fieldset>
      <fieldset className="relative space-y-3"><legend className="sr-only">ok fieldset</legend></fieldset>
      <Card title="Notes"><label htmlFor="n" className="sr-only">bad Card</label></Card>
      <Card title="Notes" className="relative"><span className="sr-only">ok Card</span></Card>
      <Card title="Notes"><div className="relative"><label htmlFor="n" className="sr-only">ok div in Card</label></div></Card>
    </div>
  );
}`],
    ]);
    const scan = scanSrOnly(files, src);
    assert.deepEqual(scan.findings.map((f) => `${f.line} ${f.rule} ${f.parent} ${f.text}`), [
      "7 parent th bad th constant",
      "10 parent th bad literal",
      "12 parent th bad conditional position",
      "13 parent th bad prefixed position",
      "16 parent td bad td",
      "17 parent button bad button",
      "19 parent Button bad Button",
      "21 parent label <input>",
      "23 table table <tbody>",
      "24 table-wrapper div <table>",
      "27 parent button bad in a map",
      "28 parent label bad label",
      "30 parent table <tr>",
      "32 parent fieldset bad fieldset",
      "34 parent Card bad Card",
    ]);
    assert.equal(scan.srOnly, 27, "every sr-only element is found, including cn(\"sr-only\") and the label checkbox");
    assert.deepEqual(scan.seen.filter((s) => s.positioned || s.inFixed).map((s) => s.text),
      ["ok template", "ok cn", "ok sticky constant", "ok button", "ok Button", "ok in a fixed dialog",
        "ok label", "ok table", "ok fieldset", "ok Card", "ok div in Card"]);
  });

  it(`finds no sr-only box that can escape its table in ${path.relative(path.join(__dirname, ".."), ROOT) || "this app"}`, () => {
    const files = loadTree(ROOT);
    const scan = scanSrOnly(files, path.join(ROOT, "src"));
    assert.ok(scan.files >= 300, `tsx files scanned: ${scan.files}`);
    assert.ok(scan.srOnly >= 40, `sr-only elements found: ${scan.srOnly}`);

    const key = (file: string, text: string) => `${file}|${text}`;
    const reviewed = new Map(REVIEWED_SAFE.map((r) => [key(r.file, r.text), r]));
    const matched = new Set<string>();
    const open = scan.findings.filter((f) => {
      const k = key(f.file, f.text);
      if (f.rule === "parent" && reviewed.has(k)) { matched.add(k); return false; }
      return true;
    });
    assert.deepEqual(open.map(show), [], "add `relative` to the th, td or button that holds the sr-only node (see the comment at the top of this file)");
    assert.deepEqual(REVIEWED_SAFE.filter((r) => !matched.has(key(r.file, r.text))).map((r) => `${r.file} "${r.text}"`), [],
      "REVIEWED_SAFE entries that match no finding any more: remove them");

    // The scan sees the sites that widened phones before (and the hf2 fix), each with a positioned parent now.
    const at = (file: string, text: string, parent: string) => scan.seen.find((s) => s.file === file && s.text === text && s.parent === parent);
    for (const [file, text, parent] of [
      ["src/app/(dashboard)/advances/page.tsx", "Links", "th"],
      ["src/components/pm/TimesheetGrid.tsx", "Remove row {ri + 1}", "button"],
      ["src/components/oee/ShiftsManager.tsx", "Actions", "th"],
      ["src/app/(dashboard)/accounting/page.tsx", "Line", "th"],
      // Round 4 (hf2b, desktop document scroll). Scanned read-only with SR_ONLY_ROOT set to the round-1 deploy source,
      // which still has these nodes unpositioned, the extended scan reports exactly these 8 open findings:
      //   src/app/(dashboard)/advances/[id]/page.tsx:263 [parent] <table> "<tr>"   (thead.sr-only)
      //   src/components/eway/EwbForm.tsx:46 [parent] <label> "(from the source document)"
      //   src/components/eway/EwbForm.tsx:419 [parent] <Card> "Notes"
      //   src/components/mrp/MrpRunForm.tsx:152 [parent] <fieldset> "Demand sources"
      //   src/components/mrp/MrpRunForm.tsx:167 [parent] <fieldset> "Supply sources"
      //   src/components/mrp/MrpRunForm.tsx:266 [parent] <Button> "Remove line {i + 1}"
      //   src/components/pm/TaskBoard.tsx:134 [parent] <Button> "Edit {t.title}"
      //   src/components/pm/TaskBoard.tsx:137 [parent] <Button> "Delete {t.title}"
      // (the last three were REVIEWED_SAFE until round 4; their Buttons are relative now) and the .dashboard-main check fails.
      ["src/app/(dashboard)/advances/[id]/page.tsx", "<tr>", "table"],
      ["src/components/eway/EwbForm.tsx", "(from the source document)", "label"],
      ["src/components/eway/EwbForm.tsx", "Notes", "div"],
      ["src/components/pm/TaskBoard.tsx", "Edit {t.title}", "Button"],
      ["src/components/pm/TaskBoard.tsx", "Delete {t.title}", "Button"],
      ["src/components/mrp/MrpRunForm.tsx", "Remove line {i + 1}", "Button"],
      ["src/components/mrp/MrpRunForm.tsx", "Demand sources", "fieldset"],
      ["src/components/mrp/MrpRunForm.tsx", "Supply sources", "fieldset"],
    ] as const) {
      const s = at(file, text, parent);
      assert.ok(s, `${file} "${text}" is scanned`);
      assert.ok(s.positioned, `${file}:${s.line} "${text}": its <${parent}> is positioned`);
    }
  });

  it("the dashboard <main> is positioned, so an unanchored absolute box cannot lengthen or widen the document", () => {
    const css = fs.readFileSync(path.join(ROOT, "src", "app", "globals.css"), "utf8");
    const rule = /(^|\})\s*\.dashboard-main\s*\{([^}]*)\}/m.exec(css.replace(/\/\*[\s\S]*?\*\//g, ""));
    assert.ok(rule, "globals.css has a top-level .dashboard-main rule");
    assert.match(rule[2], /(^|;)\s*position:\s*relative\s*(;|$)/, ".dashboard-main is position: relative");
    assert.doesNotMatch(rule[2], /z-index/, "no z-index: main must not become a stacking context under the shell's fixed bars");
    const layout = fs.readFileSync(path.join(ROOT, "src", "app", "(dashboard)", "layout.tsx"), "utf8");
    assert.match(layout, /<main className="dashboard-main /, "the dashboard layout's <main> carries the dashboard-main class");
  });
});
