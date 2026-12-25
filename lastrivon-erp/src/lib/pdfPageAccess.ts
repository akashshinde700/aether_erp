import { PDFDocument } from "pdf-lib";
import { HttpError } from "./api";

/**
 * Page count of a PDF, or null when the bytes are not a readable PDF. Encryption is
 * ignored here because only the page tree is read (no content is extracted).
 */
export async function countPdfPages(source: Uint8Array): Promise<number | null> {
  try {
    const document = await PDFDocument.load(source, { ignoreEncryption: true, updateMetadata: false });
    const count = document.getPageCount();
    return Number.isSafeInteger(count) && count > 0 ? count : null;
  } catch {
    return null;
  }
}

/** Null means the whole document. Malformed or empty ranges fail closed. */
export function parseAssignedPages(raw: string | null): number[] | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new HttpError("The assignment has an invalid page range; download is blocked", 403);
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > 5000) {
    throw new HttpError("The assignment has no valid downloadable pages", 403);
  }
  const pages = value.map(Number);
  if (pages.some((page) => !Number.isSafeInteger(page) || page < 1)) {
    throw new HttpError("The assignment contains an invalid page number", 403);
  }
  return [...new Set(pages)].sort((a, b) => a - b);
}

/** Union multiple grants. Any whole-document grant intentionally allows the whole file. */
export function mergeAssignedPages(ranges: (number[] | null)[]): number[] | null {
  if (ranges.some((range) => range === null)) return null;
  const pages = ranges.flatMap((range) => range ?? []);
  if (!pages.length) throw new HttpError("No active page assignment permits this download", 403);
  return [...new Set(pages)].sort((a, b) => a - b);
}

/**
 * Return only the authorized pages. There is deliberately no original-file
 * fallback for encrypted, malformed or out-of-range PDFs.
 */
export async function extractAssignedPages(
  source: Uint8Array,
  mimeType: string,
  pages: number[] | null,
): Promise<{ bytes: Uint8Array; suffix: string }> {
  if (pages === null) return { bytes: source, suffix: "" };
  if (mimeType !== "application/pdf") {
    if (pages.length === 1 && pages[0] === 1) return { bytes: source, suffix: "" };
    throw new HttpError("Page-range downloads are supported only for PDF attachments", 403);
  }

  let document: PDFDocument;
  try {
    document = await PDFDocument.load(source, { ignoreEncryption: false });
  } catch {
    throw new HttpError("This PDF cannot be safely page-filtered; download is blocked", 422);
  }
  const pageCount = document.getPageCount();
  if (pages.some((page) => page > pageCount)) {
    throw new HttpError(`Assigned pages exceed this ${pageCount}-page PDF`, 403);
  }

  const filtered = await PDFDocument.create();
  const copied = await filtered.copyPages(document, pages.map((page) => page - 1));
  for (const page of copied) filtered.addPage(page);
  return {
    bytes: await filtered.save({ useObjectStreams: false }),
    suffix: `-pages-${pages.join("-")}`,
  };
}
