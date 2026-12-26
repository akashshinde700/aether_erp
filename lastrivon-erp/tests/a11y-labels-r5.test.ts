import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SearchSelect } from "../src/components/SearchSelect";

/*
 * Round 5 accessibility follow-up: line-table and header pickers had no accessible name outside a <label>
 * (invoices, quotations, proforma, RFQ forms). SearchSelect now names its control from `label` when no
 * aria-label is given (the combobox button adds the value it shows); DocForm names every line control
 * "<column>, line <n>"; the proforma textareas under card titles are named.
 */
const root = path.join(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

it("SearchSelect: the static <select> takes its name from label; an explicit aria-label wins", () => {
  const options = [{ value: 1, label: "RB-20 Round bar" }, { value: 2, label: "PL-10 Plate" }];
  const named = renderToStaticMarkup(createElement(SearchSelect, { value: 1, onChange: () => {}, options, label: "Item, line 1" }));
  assert.match(named, /<select[^>]*aria-label="Item, line 1"/);
  const explicit = renderToStaticMarkup(createElement(SearchSelect, { value: "", onChange: () => {}, options, label: "Item", "aria-label": "Item, line 2" }));
  assert.match(explicit, /<select[^>]*aria-label="Item, line 2"/);
  const unnamed = renderToStaticMarkup(createElement(SearchSelect, { value: "", onChange: () => {}, options }));
  assert.doesNotMatch(unnamed, /<select[^>]*aria-label=/, "no label given: no invented name");
});

it("SearchSelect: the async combobox button is named from label plus the value it shows", () => {
  const html = renderToStaticMarkup(createElement(SearchSelect, {
    value: 7, onChange: () => {}, label: "Customer", selectedLabel: "Orion Precision Works", loadOptions: async () => [],
  }));
  assert.match(html, /role="combobox"[^>]*aria-label="Customer: Orion Precision Works"/);
});

it("DocForm and ProformaForm name their line controls and text areas", () => {
  const doc = read("src/components/DocForm.tsx");
  const labels = doc.match(/aria-label=\{`\$\{c\.label\}, line \$\{i \+ 1\}`\}/g) ?? [];
  assert.equal(labels.length, 4, "item picker, searchable select, plain select and input of every line column");
  const proforma = read("src/components/proforma/ProformaForm.tsx");
  for (const name of ["Payment instructions", "Terms and conditions", "Internal notes"]) assert.ok(proforma.includes(`aria-label="${name}"`), name);
  assert.ok(proforma.includes("aria-label={`Description, line ${i + 1}`}"));
});
