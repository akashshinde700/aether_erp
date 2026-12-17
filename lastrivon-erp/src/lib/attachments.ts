// Local-disk attachment storage, ported from UTech's attachment controller:
// files live under <app>/uploads with randomized UUID names; the API streams
// them with a server-derived content type so stored names never leak.
import { randomUUID } from "crypto";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import path from "path";

export const UPLOAD_DIR = path.join(process.cwd(), "uploads");

// extension ↔ client-declared MIME must agree (signature scanning out of scope)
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
export const MAX_PER_RECORD = 100;
// JOBCARD = drawing PDFs (assignment flow) · VENDOR_BILL = supplier's bill
// copy · INVOICE = customer payment proof upload · JOBWORK = vendor
// calculation/drawing against an outward challan
export const ALLOWED_REF_TYPES = new Set(["JOBCARD", "VENDOR_BILL", "INVOICE", "JOBWORK"]);

export function extOf(filename: string): string {
  return path.extname(filename || "").toLowerCase();
}

/** Throws a plain Error when the file is not allowed — caller maps to 400. */
export function assertAllowed(filename: string, mime: string): void {
  const ext = extOf(filename);
  const allowed = ALLOWED_FILE_TYPES[ext];
  const m = String(mime || "").toLowerCase();
  if (!allowed || !allowed.includes(m)) {
    throw new Error(`File type not allowed (${ext || "no extension"} / ${m || "unknown mime"})`);
  }
}

export async function ensureUploadDir() {
  await mkdir(UPLOAD_DIR, { recursive: true });
}

export async function saveUpload(originalName: string, mime: string, bytes: Uint8Array) {
  await ensureUploadDir();
  const ext = extOf(originalName);
  const storedName = `${randomUUID()}${ext}`;
  await writeFile(path.join(UPLOAD_DIR, storedName), bytes);
  return { storedName, size: bytes.byteLength, mimeType: mime };
}

export async function readStored(storedName: string): Promise<Buffer> {
  // resolve + prefix check: storedName is DB data, never trust it blindly
  const full = path.resolve(UPLOAD_DIR, storedName);
  if (!full.startsWith(path.resolve(UPLOAD_DIR) + path.sep)) throw new Error("Bad stored name");
  return readFile(full);
}

export async function removeStored(storedName: string) {
  try {
    await unlink(path.join(UPLOAD_DIR, storedName));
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
