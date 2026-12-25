/**
 * DataTable cells hold whatever a server page put in its rows: text, numbers, dates and JSX.
 * Past ~3.2 KB of RSC payload React's Flight server stops inlining the row elements and the client
 * receives them as lazy nodes ({ $$typeof: Symbol.for("react.lazy") }), which isValidElement()
 * rejects. The old cell() then printed String(node) = "[object Object]" (29 live pages). These
 * tests pin what a cell shows and what search sees for every kind of value.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement, Fragment, lazy, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { cellContent, DataTable, isNodeValue, searchText, type Col } from "../src/components/DataTable";

const LAZY = Symbol.for("react.lazy");

/** A lazy node the way React's Flight client builds it for an element sent in a later chunk. */
function flightLazy(value: ReactNode, status: "fulfilled" | "pending" = "fulfilled") {
  const chunk = { status, value, reason: null };
  return {
    $$typeof: LAZY,
    _payload: chunk,
    _init(c: typeof chunk): ReactNode {
      if (c.status === "fulfilled") return c.value;
      throw c; // still streaming: React suspends on the chunk
    },
  };
}

/** A React.lazy() object whose module resolves to an element (what a lazy node resolves to). */
async function resolvedReactLazy(value: ReactNode) {
  const node = lazy(async () => ({ default: value as unknown as ComponentType }));
  const init = (node as unknown as { _init(p: unknown): unknown; _payload: unknown });
  try { init._init(init._payload); } catch (pending) { await pending; }
  return node;
}

const html = (node: ReactNode) => renderToStaticMarkup(createElement("td", null, node));
const chip = (text: string) => createElement("span", { className: "chip" }, text);

describe("DataTable cellContent / isNodeValue", () => {
  it("treats elements, arrays, portals and lazy nodes (Flight, React.lazy, bare) as nodes", () => {
    assert.equal(isNodeValue(chip("Hot")), true);
    assert.equal(isNodeValue([chip("a"), "b"]), true);
    assert.equal(isNodeValue([]), true);
    assert.equal(isNodeValue(flightLazy(chip("Hot"))), true);
    assert.equal(isNodeValue(lazy(async () => ({ default: () => null }))), true);
    assert.equal(isNodeValue({ $$typeof: Symbol.for("react.lazy") }), true);
    assert.equal(isNodeValue({ $$typeof: Symbol.for("react.portal") }), true);
  });

  it("treats data as text: strings, numbers, booleans, dates, null, undefined, plain objects", () => {
    for (const v of ["Acme", "", 0, 42, -1.5, true, false, null, undefined, new Date("2026-12-01T00:00:00Z"), { a: 1 }, { $$typeof: Symbol.for("react.other") }]) {
      assert.equal(isNodeValue(v), false, String(v));
    }
  });

  it("renders lazy nodes as their element, never as [object Object]", async () => {
    const flight = flightLazy(chip("Overdue"));
    // Untyped, text and the text-like types all hand the node to React unchanged.
    assert.equal(cellContent(flight), flight);
    assert.equal(cellContent(flight, "text"), flight);
    assert.equal(cellContent(flight, undefined, "overdue"), flight, "search highlight never stringifies a node");
    assert.equal(html(cellContent(flight)), '<td><span class="chip">Overdue</span></td>');
    assert.equal(html(cellContent(flight, "strong")), '<td><span class="font-medium text-slate-900"><span class="chip">Overdue</span></span></td>');
    assert.equal(html(cellContent(flight, "docnum")), '<td><span class="font-medium text-indigo-700"><span class="chip">Overdue</span></span></td>');

    const reactLazy = await resolvedReactLazy(chip("Due today"));
    assert.equal(cellContent(reactLazy), reactLazy);
    assert.equal(html(cellContent(reactLazy)), '<td><span class="chip">Due today</span></td>');

    // A lazy node that resolves to plain text (Flight also defers long strings).
    assert.equal(html(cellContent(flightLazy("12 Dec 2026"))), "<td>12 Dec 2026</td>");
  });

  it("renders arrays and elements unchanged", () => {
    const arr = [chip("A"), " · ", createElement("b", { key: "b" }, "B")].map((n, i) => (typeof n === "string" ? n : createElement(Fragment, { key: i }, n)));
    assert.equal(cellContent(arr), arr);
    assert.equal(html(cellContent(arr)), '<td><span class="chip">A</span> · <b>B</b></td>');
    const el = chip("Won");
    assert.equal(cellContent(el), el);
    assert.equal(cellContent(el, "strong", "won") !== el, true, "wrapped in the strong span");
    assert.equal(html(cellContent(el, "strong", "won")), '<td><span class="font-medium text-slate-900"><span class="chip">Won</span></span></td>');
  });

  it("shows strings and numbers as text, highlighted by the search query", () => {
    assert.equal(cellContent("Acme Forge"), "Acme Forge");
    assert.equal(html(cellContent("Acme Forge", undefined, "forge")), '<td><span>Acme </span><mark class="rounded-sm bg-amber-100 text-inherit">Forge</mark></td>');
    assert.equal(html(cellContent("Acme Forge", "docnum", "zzz")), '<td><span class="font-medium text-indigo-700">Acme Forge</span></td>');
    assert.equal(cellContent(42), "42");
    assert.equal(cellContent(0), "0");
    assert.equal(html(cellContent(1205, undefined, "120")), '<td><mark class="rounded-sm bg-amber-100 text-inherit">120</mark><span>5</span></td>');
  });

  it("shows '-' for null/undefined and true/false for booleans", () => {
    assert.equal(cellContent(null), "-");
    assert.equal(cellContent(undefined), "-");
    assert.equal(html(cellContent(null, "strong")), '<td><span class="font-medium text-slate-900">-</span></td>');
    assert.equal(cellContent(true), "true");
    assert.equal(cellContent(false), "false");
    assert.equal(html(cellContent(false, "text")), "<td>false</td>");
  });

  it("keeps the typed columns as they were", () => {
    assert.equal(html(cellContent("IN_PROGRESS", "badge")).includes("IN PROGRESS"), true);
    assert.equal(cellContent(7, "state"), "07");
    assert.equal(cellContent(null, "state"), "-");
    assert.equal(html(cellContent(1234, "num")), '<td><span class="tabular-nums">1,234</span></td>');
  });
});

describe("DataTable searchText over node cells", () => {
  it("finds lazy, array and element cells by the text they show", async () => {
    assert.equal(searchText(flightLazy(chip("Overdue"))), "Overdue");
    assert.equal(searchText(flightLazy(createElement("span", null, "12 Dec 2026", " · overdue"))), "12 Dec 2026 · overdue");
    assert.equal(searchText(await resolvedReactLazy(chip("Due today"))), "Due today");
    assert.equal(searchText([chip("Hot"), "lead"]), "Hot lead");
    assert.equal(searchText(chip("Won")), "Won");
    // Text-typed columns too: the type never turns a node into "[object Object]".
    assert.equal(searchText(flightLazy(chip("Overdue")), "strong"), "Overdue");
    assert.equal(searchText(flightLazy(chip("Overdue")), "docnum"), "Overdue");
  });

  it("does not throw on lazy nodes that are still streaming", () => {
    assert.equal(searchText(flightLazy(chip("Later"), "pending")), "");
    assert.equal(searchText({ $$typeof: Symbol.for("react.lazy") }), "");
    assert.equal(searchText(lazy(async () => ({ default: () => null }))), "");
  });

  it("keeps plain values searchable as before", () => {
    assert.equal(searchText("Acme"), "Acme");
    assert.equal(searchText(42), "42");
    assert.equal(searchText(1234, "num"), "1234 1,234");
    assert.equal(searchText(true), "true");
    assert.equal(searchText(false), "false");
    assert.equal(searchText(null), "");
    assert.equal(searchText(undefined), "");
    assert.equal(searchText("IN_PROGRESS", "status"), "IN_PROGRESS IN PROGRESS");
  });
});

describe("DataTable rendering rows from a large RSC payload", () => {
  const router: AppRouterInstance = {
    back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, prefetch() {},
  } as unknown as AppRouterInstance;

  function render(rows: Record<string, unknown>[], columns: Col[], query = "") {
    const params = new URLSearchParams(query ? { q: query } : {});
    return renderToStaticMarkup(
      createElement(AppRouterContext.Provider, { value: router },
        createElement(SearchParamsContext.Provider, { value: params },
          createElement(DataTable, { rows, columns, searchable: true, pageSize: 50 }))),
    );
  }

  const columns: Col[] = [
    { key: "number", label: "Number", type: "docnum" },
    { key: "due", label: "Due" },
    { key: "status", label: "Status" },
    { key: "related", label: "Related" },
    { key: "done", label: "Done" },
  ];

  async function rows() {
    const out: Record<string, unknown>[] = [];
    for (let i = 1; i <= 30; i++) {
      // The first rows arrive as elements; later ones as lazy nodes, the way Flight sends them.
      const early = i <= 3;
      out.push({
        id: i,
        number: `TASK-${String(i).padStart(3, "0")}`,
        due: early ? chip(i === 1 ? "Overdue" : "Next week") : flightLazy(chip(i === 30 ? "Overdue" : "Next week")),
        status: i === 20 ? await resolvedReactLazy(chip("Blocked")) : early ? chip("Open") : flightLazy(chip("Open")),
        related: i % 2 ? [chip("Lead"), " ", createElement("a", { key: "a", href: `/crm/leads/${i}` }, `L-${i}`)].map((n, k) => (typeof n === "string" ? n : createElement(Fragment, { key: k }, n))) : null,
        done: i % 3 === 0,
      });
    }
    return out;
  }

  it("shows every cell's element and never [object Object]", async () => {
    const out = render(await rows(), columns);
    assert.equal(out.includes("[object Object]"), false);
    assert.equal(out.match(/class="chip">Overdue</g)?.length, 2);
    assert.equal(out.match(/class="chip">Open</g)?.length, 29);
    assert.equal(out.match(/class="chip">Blocked</g)?.length, 1);
    assert.match(out, /<a href="\/crm\/leads\/29">L-29<\/a>/);
    assert.match(out, /<td class="px-3 py-2 text-sm text-slate-700 ">true<\/td>/);
    assert.match(out, /<td class="px-3 py-2 text-sm text-slate-700 ">-<\/td>/);
    assert.match(out, /30 records/);
  });

  it("searches lazy, array and element cells by their shown text", async () => {
    const data = await rows();
    const overdue = render(data, columns, "overdue");
    assert.match(overdue, /2 of 30 records/);
    assert.match(overdue, /TASK-001/);
    assert.match(overdue, /TASK-030/);
    assert.equal(overdue.includes("TASK-002"), false);

    assert.match(render(data, columns, "blocked"), /1 of 30 records/);
    assert.match(render(data, columns, "L-29"), /1 of 30 records/);
    assert.match(render(data, columns, "lead"), /15 of 30 records/);
    // A word that only "[object Object]" contained must match nothing.
    assert.match(render(data, columns, "object"), /No records match/);
  });
});
