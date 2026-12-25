// Local-disk attachment storage:
// files live under <app>/uploads with randomized UUID names; the API streams
// them with a server-derived content type and verifies magic bytes on upload.
import { randomUUID } from "crypto";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import path from "path";
import type { DbClient } from "./db";
import { countPdfPages } from "./pdfPageAccess";

export const UPLOAD_DIR = path.join(process.cwd(), "uploads");

export const ALLOWED_FILE_TYPES: Record<string, string[]> = {
  ".pdf": ["application/pdf"],
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".webp": ["image/webp"],
};

export const MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export const MAX_UPLOAD_MB = 10;
/** Total payload cap for one multipart request (guards memory before parsing). */
export const MAX_TOTAL_UPLOAD_MB = 50;
export const MAX_PER_RECORD = 100;
export const ALLOWED_REF_TYPES = new Set([
  "JOBCARD", "VENDOR_BILL", "INVOICE", "JOBWORK",
  // Simple record attachments: module permission + the record must exist (server/api/attachments.ts).
  "PARTY", "DELIVERY_CHALLAN", "REQUISITION", "BOM", "LEAD", "DEAL",
  // Work output files an operator attaches when submitting a drawing assignment.
  "ASSIGNMENT",
]);

export function extOf(filename: string): string {
  return path.extname(filename || "").toLowerCase();
}

/** Detect MIME type from leading magic bytes for the allowed upload formats. */
export function detectMimeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength >= 5 &&
      bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return "application/pdf";
  }
  if (bytes.byteLength >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 &&
      bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.byteLength >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  return null;
}

/** Throws a plain Error when the file extension, MIME, or magic bytes are disallowed. */
export function assertAllowed(filename: string, mime: string, bytes?: Uint8Array): void {
  const ext = extOf(filename);
  const allowed = ALLOWED_FILE_TYPES[ext];
  const m = String(mime || "").toLowerCase();
  if (!allowed || !allowed.includes(m)) {
    throw new Error(`File type not allowed (${ext || "no extension"} / ${m || "unknown mime"})`);
  }
  if (bytes !== undefined) {
    const detected = detectMimeFromBytes(bytes);
    if (!detected || !allowed.includes(detected)) {
      throw new Error(`File contents do not match declared type (${ext})`);
    }
  }
}

export function resolveStoredPath(storedName: string): string {
  if (!storedName || storedName.includes("\0") || path.basename(storedName) !== storedName) {
    throw new Error("Bad stored name");
  }
  const root = path.resolve(UPLOAD_DIR);
  const full = path.resolve(root, storedName);
  if (!full.startsWith(root + path.sep)) {
    throw new Error("Bad stored name");
  }
  return full;
}

export async function ensureUploadDir(): Promise<void> {
  await mkdir(UPLOAD_DIR, { recursive: true });
}

export async function saveUpload(originalName: string, mime: string, bytes: Uint8Array) {
  assertAllowed(originalName, mime, bytes);
  await ensureUploadDir();
  const ext = extOf(originalName);
  const storedName = `${randomUUID()}${ext}`;
  await writeFile(resolveStoredPath(storedName), bytes);
  return { storedName, size: bytes.byteLength, mimeType: MIME_BY_EXT[ext] || mime };
}

export async function readStored(storedName: string): Promise<Buffer> {
  return readFile(resolveStoredPath(storedName));
}

export async function removeStored(storedName: string): Promise<void> {
  let full: string;
  try {
    full = resolveStoredPath(storedName);
  } catch {
    return;
  }
  try {
    await unlink(full);
  } catch {
    /* file may already be gone */
  }
}

/** Server-derived download filename — original name is user input. */
export function safeDownloadName(filename: string): string {
  return (
    path.basename(filename || "download")
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .slice(0, 120) || "download"
  );
}

/** Content-Security-Policy header for streamed attachment responses. */
export function attachmentCsp(mimeType: string, download: boolean): string {
  if (download) return "default-src 'none'; sandbox; frame-ancestors 'none'";
  if (mimeType === "application/pdf") {
    return "default-src 'none'; object-src 'self'; frame-ancestors 'self'";
  }
  return "default-src 'none'; img-src 'self'; sandbox; frame-ancestors 'self'";
}

/**
 * Cached PDF page count for an attachment, backfilled lazily when the column is
 * still null (rows uploaded before page counting existed). Returns null for
 * non-PDFs and for files that are missing or unreadable: callers then skip the
 * page-range ceiling check instead of blocking the work (fail open; downloads
 * still refuse unreadable PDFs on their own).
 */
export async function ensureAttachmentPageCount(
  attachment: { id: number; mimeType: string; storedName: string; pageCount: number | null },
  db: DbClient,
): Promise<number | null> {
  if (attachment.pageCount && attachment.pageCount > 0) return attachment.pageCount;
  if (attachment.mimeType !== "application/pdf") {
    // Images are one "page" for assignment purposes (see extractAssignedPages).
    return attachment.mimeType.startsWith("image/") ? 1 : null;
  }
  let bytes: Uint8Array;
  try {
    bytes = await readStored(attachment.storedName);
  } catch {
    return null;
  }
  const count = await countPdfPages(bytes);
  if (count) {
    await db.attachment.update({ where: { id: attachment.id }, data: { pageCount: count } }).catch(() => {});
  }
  return count;
}
