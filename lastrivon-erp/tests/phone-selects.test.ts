import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

/*
 * Round 4 · phone selects: a select is as wide as its longest option, and a flex item does not shrink
 * below its content (min-width: auto), so at 390 px the task list's project select and the item,
 * jobcard and project selects of the stock statement and BOM variance filters ran past the screen.
 * Each now carries max-w-full min-w-0, on itself or on its wrapper in the filter row; a select that is
 * itself the flex item is full width on a phone and auto-sized from sm up.
 * Round 4 browser pass: the /stock filter's Item select (f-itemId) measured 527 px from its longest option; it and the
 * warehouse select got the same cap.
 */

const read = (p: string) => readFileSync(path.resolve(__dirname, "..", p), "utf8");

function classList(src: string, re: RegExp, what: string): string[] {
  const m = re.exec(src);
  assert.ok(m, `${what} not found`);
  const cls = m.slice(1).find((g) => g !== undefined);
  assert.ok(cls !== undefined, `${what}: no class list captured`);
  return cls.split(/\s+/).filter(Boolean);
}

function assertHas(classes: string[], wanted: string[], what: string) {
  for (const c of wanted) assert.ok(classes.includes(c), `${what} has ${c} (classes: ${classes.join(" ")})`);
}

describe("phone: long selects stay inside the screen", () => {
  it("task list: the project and status selects (direct flex items) are full width on a phone, auto from sm, never wider than the row", () => {
    const src = read("src/components/pm/TaskBoard.tsx");
    for (const label of ["Project", "Status"]) {
      const classes = classList(src, new RegExp(`<Select [^\n]*?aria-label="${label}" className="([^"]+)"`), `${label} select`);
      assertHas(classes, ["w-full", "sm:w-auto", "max-w-full", "min-w-0"], `${label} select`);
      assert.ok(!classes.includes("!w-auto"), `${label} select: an important auto width would override w-full on a phone`);
    }
  });

  for (const [file, ids] of [
    ["src/app/(dashboard)/reports/stock-statement/page.tsx", ["ss-item", "ss-wh", "ss-group"]],
    ["src/app/(dashboard)/reports/bom-variance/page.tsx", ["bv-jobcard", "bv-project", "bv-item"]],
    ["src/app/(dashboard)/stock/page.tsx", ["f-itemId", "f-warehouseId"]],
  ] as const) {
    it(`${path.basename(path.dirname(file))}: each filter select and its wrapper in the flex row are capped at the row width`, () => {
      const src = read(file);
      for (const id of ids) {
        const wrapper = classList(src, new RegExp(`<div className="([^"]+)">\\s*<label htmlFor="${id}"`), `${id} wrapper`);
        assertHas(wrapper, ["max-w-full", "min-w-0"], `${id} wrapper`);
        // stock-statement and bom-variance write className={`${inputCls} ...`}; /stock writes a plain string.
        const select = classList(src, new RegExp(`<select id="${id}" [^\n]*?className=(?:\\{\`\\$\\{inputCls\\} ([^\`]+)\`\\}|"([^"]+)")>`), `${id} select`);
        assertHas(select, ["max-w-full"], `${id} select`);
      }
    });
  }
});
