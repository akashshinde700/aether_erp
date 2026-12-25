import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

/*
 * Round 4 · phone layout (390x844 browser pass). Static guards for the fixes; the runtime pass re-measures
 * main.scrollWidth <= main.clientWidth on the pages.
 *
 * 1. A grid written `grid gap-N lg:grid-cols-N` has no column template below the breakpoint: its one implicit `auto` track
 *    grows to the widest child's min-content (a table, or OeeTrendChart's SVG, whose width state started at 720), and
 *    main's overflow-x: hidden then cut off controls (OEE Day/Week, e-way "Prepare" / "Open draft", GST "Download items
 *    XML", planner filters). Each such grid now starts at `grid-cols-1` (repeat(1, minmax(0, 1fr)) in Tailwind 4), and the
 *    ui <Card> is `min-w-0`, so a card can shrink below its content inside any grid.
 * 2. OeeTrendChart starts at a phone-safe 320 px and measures its box in a layout effect, before the first paint.
 * 3. DataTable's "Date … to …" row did not wrap and was 400 px wide on a phone, hiding the "To date" calendar button.
 * 4. /warehouses/[id]'s stock table scrolls in its own wrapper; long party e-mail and website links break.
 */

const read = (p: string) => readFileSync(path.resolve(__dirname, "..", p), "utf8");
const tokens = (s: string) => s.split(/\s+/).filter(Boolean);
const BREAKPOINT_COLS = /^(sm|md|lg|xl|2xl):grid-cols-/;

function classesAt(src: string, re: RegExp, what: string): string[] {
  const m = re.exec(src);
  assert.ok(m, `${what} not found`);
  return tokens(m[1]);
}

function assertHas(classes: string[], wanted: string[], what: string) {
  for (const c of wanted) assert.ok(classes.includes(c), `${what} has ${c} (classes: ${classes.join(" ")})`);
}

/** Every literal className="..." that is a grid with a breakpoint column count, with its 1-based line. */
function breakpointGrids(src: string): { line: number; classes: string[] }[] {
  const out: { line: number; classes: string[] }[] = [];
  src.split("\n").forEach((text, i) => {
    for (const m of text.matchAll(/className="([^"]*)"/g)) {
      const classes = tokens(m[1]);
      if (classes.includes("grid") && classes.some((c) => BREAKPOINT_COLS.test(c))) out.push({ line: i + 1, classes });
    }
  });
  return out;
}

/** The grids named in the finding, by file: the breakpoint column class of each (a file may hold more grids). */
const GRIDS: [string, string[]][] = [
  ["src/app/(dashboard)/oee/page.tsx", ["xl:grid-cols-3", "md:grid-cols-3", "lg:grid-cols-2"]],
  ["src/app/(dashboard)/eway-bills/page.tsx", ["lg:grid-cols-3"]],
  ["src/app/(dashboard)/eway-bills/[id]/page.tsx", ["lg:grid-cols-3"]],
  ["src/app/(dashboard)/gst-returns/GstReturnsClient.tsx", ["lg:grid-cols-2", "lg:grid-cols-2"]],
  ["src/app/(dashboard)/scheduling/page.tsx", ["lg:grid-cols-2"]],
  ["src/app/(dashboard)/scheduling/planner/PlannerWorkbench.tsx", ["lg:grid-cols-[1fr_280px]"]],
  ["src/app/(dashboard)/service-calls/[id]/page.tsx", ["xl:grid-cols-3"]],
  ["src/app/(dashboard)/service-calls/contracts/[id]/page.tsx", ["xl:grid-cols-3"]],
  ["src/app/(dashboard)/settings/books/valuation/page.tsx", ["lg:grid-cols-2"]],
  ["src/app/(dashboard)/project-costing/[id]/CostSheetView.tsx", ["xl:grid-cols-2", "xl:grid-cols-2"]],
  ["src/app/(dashboard)/material-requirements/[id]/page.tsx", ["lg:grid-cols-2"]],
  ["src/app/(dashboard)/reports/balance-sheet/page.tsx", ["lg:grid-cols-2"]],
  ["src/app/(dashboard)/items/[id]/page.tsx", ["lg:grid-cols-3", "xl:grid-cols-2"]],
  ["src/app/(dashboard)/parties/[id]/page.tsx", ["lg:grid-cols-3", "xl:grid-cols-2"]],
];

describe("phone layout: cards, grids and wide content stay inside a 390 px screen", () => {
  it("the ui <Card> can shrink below its content (min-w-0 on its root)", () => {
    const src = read("src/components/ui.tsx");
    const classes = classesAt(src, /export function Card\b[\s\S]*?<div className=\{cn\("([^"]+)", className\)\}>/, "Card root");
    assertHas(classes, ["min-w-0"], "Card root");
  });

  for (const [file, wanted] of GRIDS) {
    it(`${file.replace(/^src\/app\/\(dashboard\)\//, "")}: every breakpoint grid has a one-column base template`, () => {
      const grids = breakpointGrids(read(file));
      const bare = grids.filter((g) => !g.classes.some((c) => /^grid-cols-/.test(c)));
      assert.deepEqual(bare.map((g) => `${file}:${g.line} ${g.classes.join(" ")}`), [],
        "add grid-cols-1 (or another base grid-cols-*) next to the breakpoint grid-cols-*");
      const oneCol = grids.filter((g) => g.classes.includes("grid-cols-1")).map((g) => g.classes.find((c) => BREAKPOINT_COLS.test(c)));
      for (const bp of wanted) {
        const i = oneCol.indexOf(bp);
        assert.ok(i >= 0, `${file}: a grid with grid-cols-1 next to ${bp} (found: ${oneCol.join(", ")})`);
        oneCol.splice(i, 1);
      }
    });
  }

  it("OEE: the Pareto rows scroll inside their card instead of widening the page", () => {
    assert.match(read("src/app/(dashboard)/oee/page.tsx"), /<div className="overflow-x-auto"><ParetoBars rows=\{report\.pareto\} \/><\/div>/);
  });

  it("OeeTrendChart starts phone-narrow and measures its box before the first paint", () => {
    const src = read("src/components/oee/OeeTrendChart.tsx");
    const init = /const \[width, setWidth\] = useState\(([^)]*)\);/.exec(src);
    assert.ok(init, "width state found");
    assert.ok(!/720/.test(init[1]), `initial width is not 720 (got ${init[1]})`);
    assert.ok(/^\d+$/.test(init[1].trim()) && Number(init[1]) <= 360, `initial width is a phone-safe constant (got ${init[1]})`);
    assert.match(src, /useLayoutEffect\(\(\) => \{\s*const el = box\.current;\s*if \(!el\) return;\s*if \(el\.clientWidth > 0\) setWidth\(/,
      "the box is measured in a layout effect");
    assert.match(src, /new ResizeObserver\(/, "and followed with a ResizeObserver");
    assert.doesNotMatch(src, /\buseEffect\(\(\) => \{\s*const el = box\.current/, "not measured in a passive effect (after paint)");
  });

  it("DataTable: the date range row wraps and its date inputs can shrink", () => {
    const src = read("src/components/DataTable.tsx");
    const row = classesAt(src, /\{dateRangeKey && \(\s*<div className="([^"]+)">\s*<span>Date<\/span>/, "date range row");
    assertHas(row, ["flex", "flex-wrap", "max-w-full", "min-w-0"], "date range row");
    for (const label of ["From date", "To date"]) {
      const input = classesAt(src, new RegExp(`<Input type="date" aria-label="${label}" [^\n]*?className="([^"]+)"`), `${label} input`);
      assertHas(input, ["min-w-0"], `${label} input`);
    }
  });

  it("warehouse detail: the stock table sits in its own horizontal scroller", () => {
    const src = read("src/app/(dashboard)/warehouses/[id]/page.tsx");
    const from = src.indexOf('id="wh-stock"');
    assert.ok(from >= 0, "stock section found");
    const rest = src.slice(from);
    const m = /<div className="([^"]*)">\s*<table\b/.exec(rest);
    assert.ok(m && m.index < rest.indexOf("<table"), "the stock table's direct wrapper is a div");
    assertHas(tokens(m[1]), ["overflow-x-auto"], "stock table wrapper");
  });

  it("party detail: long e-mail and website links break instead of widening the card", () => {
    const src = read("src/app/(dashboard)/parties/[id]/page.tsx");
    assertHas(classesAt(src, /\["Email", p\.email \? <a href=\{`mailto:\$\{p\.email\}`\} className="([^"]+)"/, "party e-mail"), ["break-all"], "party e-mail link");
    assertHas(classesAt(src, /\["Website", p\.website \? <a [^\n]*?className="([^"]+)"/, "party website"), ["break-all", "min-w-0", "max-w-full"], "party website link");
    assertHas(classesAt(src, /\{c\.email && <a href=\{`mailto:\$\{c\.email\}`\} className="([^"]+)"/, "contact e-mail"), ["break-all", "min-w-0"], "contact e-mail link");
  });
});
