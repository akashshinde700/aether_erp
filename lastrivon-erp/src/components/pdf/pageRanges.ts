// Pure page-range helpers shared by the PDF page picker (client) and the
// assignment services (server). No React, no pdf.js — safe to import anywhere.

/** Sorted, de-duplicated positive page numbers. */
export function normalizePages(pages: Iterable<number>): number[] {
  return [...new Set([...pages].map(Number).filter((p) => Number.isSafeInteger(p) && p >= 1))].sort((a, b) => a - b);
}

/** "1, 3-5, 8" → [1,3,4,5,8]. Throws a readable Error on bad input. `max` caps page numbers when known. */
export function parsePageSpec(spec: string, max?: number | null): number[] {
  const tokens = spec.split(/[,;\s]+/).map((t) => t.trim()).filter(Boolean);
  if (!tokens.length) throw new Error("Enter page numbers, e.g. 1, 3-5, 8");
  const out: number[] = [];
  for (const token of tokens) {
    const m = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(token);
    if (!m) throw new Error(`"${token}" is not a page or range. Use examples like 1, 3-5, 8.`);
    const first = Number(m[1]);
    const last = Number(m[2] ?? m[1]);
    if (first < 1) throw new Error("Page numbers start at 1");
    if (last < first) throw new Error(`Range "${token}" goes backwards`);
    if (max && last > max) throw new Error(`This PDF has ${max} page${max === 1 ? "" : "s"}; page ${last} does not exist`);
    if (out.length + (last - first + 1) > 5000) throw new Error("Select no more than 5,000 pages at once");
    for (let p = first; p <= last; p++) out.push(p);
  }
  return normalizePages(out);
}

/** [1,2,3,5,7,8] → "1–3, 5, 7–8". */
export function formatPageRanges(pages: readonly number[]): string {
  const sorted = normalizePages(pages);
  const parts: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j === i ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(", ");
}

/** Chip text: "All pages" for a whole-document grant, else "p. 3–7" / "pp. 1–3, 9". */
export function pageChip(pages: readonly number[] | null | undefined): string {
  if (!pages || !pages.length) return "All pages";
  return `${pages.length === 1 ? "p." : "pp."} ${formatPageRanges(pages)}`;
}

/** Parse an Assignment.pageNumbers JSON column leniently (null = whole document). */
export function pagesFromJson(raw: string | null | undefined): number[] | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value)) {
      const pages = normalizePages(value.map(Number));
      return pages.length ? pages : null;
    }
  } catch {
    /* malformed: treat as unknown */
  }
  return null;
}

/** Every page 1..n. */
export function allPages(count: number): number[] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => i + 1);
}
