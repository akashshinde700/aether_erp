/**
 * Safe CSV cell encoding with formula-injection neutralization (OWASP):
 * values beginning with optional whitespace followed by =, +, -, @, tab, or CR
 * are prefixed with a single quote before RFC 4180 quoting so spreadsheets do
 * not execute them as formulas.
 */
const FORMULA_PREFIX = /^[\s]*[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  // Preserve plain signed numbers such as -42.50 without breaking spreadsheet numeric columns
  const isPlainNumber = typeof value === "number" || /^[+-]?\d+(\.\d+)?$/.test(text.trim());
  if (!isPlainNumber && FORMULA_PREFIX.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

export function buildCsv(headers: string[], rows: unknown[][]): string {
  return [
    headers.map(csvCell).join(","),
    ...rows.map((row) => row.map(csvCell).join(",")),
  ].join("\n");
}
