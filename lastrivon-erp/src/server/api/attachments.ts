import type { NextRequest } from "next/server";
import type { AttachmentCategory, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { HttpError, audit, bad, errorResponse, ok } from "@/lib/api";
import {
  departmentAttachmentAccessError,
  jobcardAccessError,
  operatorAttachmentAccessError,
} from "@/lib/scoping";
import {
  ALLOWED_REF_TYPES,
  MAX_PER_RECORD,
  MAX_TOTAL_UPLOAD_MB,
  MAX_UPLOAD_MB,
  MIME_BY_EXT,
  assertAllowed,
  attachmentCsp,
  extOf,
  readStored,
  removeStored,
  safeDownloadName,
  saveUpload,
} from "@/lib/attachments";
import { attachmentCategorySchema } from "@/lib/validation";
import { PUBLIC_ATTACHMENT_SELECT, ASSIGNMENT_INCLUDE } from "./assignments";
import { extractAssignedPages, mergeAssignedPages, parseAssignedPages } from "@/lib/pdfPageAccess";

async function checkAttachmentRefAccess(
  user: SessionUser,
  refType: string,
  refId: number,
  mode: "read" | "write",
): Promise<{
  denied: Response | null;
  lockedJobcard?: "COMPLETED" | "CANCELLED";
  restrictOperatorAttachments?: boolean;
  jobcardAssignedOperatorId?: number | null;
  jobcardProjectEngineerId?: number | null;
}> {
  if (!ALLOWED_REF_TYPES.has(refType)) return { denied: bad("Invalid refType") };
  if (refType === "JOBCARD") {
    if (!can(user.role, "jobcards", mode)) {
      return { denied: bad(`Your role (${user.role}) cannot access jobcard attachments`, 403) };
    }
    const jc = await prisma.jobcard.findUnique({ where: { id: refId } });
    if (!jc) return { denied: bad("Jobcard not found", 404) };
    const denied = await jobcardAccessError(user, jc);
    if (denied) return { denied };
    if (mode === "write" && !["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user.role)) {
      return { denied: bad("Only Admin, Manager or the Project Engineer can modify project drawings", 403) };
    }
    return {
      denied: null,
      lockedJobcard: jc.status === "COMPLETED" || jc.status === "CANCELLED" ? jc.status : undefined,
      restrictOperatorAttachments: user.role === "OPERATOR" && jc.assignedOperatorId !== user.id,
      jobcardAssignedOperatorId: jc.assignedOperatorId,
      jobcardProjectEngineerId: jc.projectEngineerId,
    };
  }
  if (refType === "VENDOR_BILL") {
    if (!can(user.role, "vendor-bills", mode)) {
      return { denied: bad(`Your role (${user.role}) cannot access vendor bill attachments`, 403) };
    }
    const vb = await prisma.vendorBill.findUnique({ where: { id: refId }, select: { id: true } });
    if (!vb) return { denied: bad("Vendor bill not found", 404) };
    return { denied: null };
  }
  if (refType === "INVOICE") {
    if (!can(user.role, "invoices", mode)) {
      return { denied: bad(`Your role (${user.role}) cannot access invoice attachments`, 403) };
    }
    const inv = await prisma.salesInvoice.findUnique({ where: { id: refId }, select: { id: true } });
    if (!inv) return { denied: bad("Invoice not found", 404) };
    return { denied: null };
  }
  if (refType === "JOBWORK") {
    if (!can(user.role, "jobwork", mode)) {
      return { denied: bad("Jobwork attachments are restricted to Admin/Manager", 403) };
    }
    const jw = await prisma.jobworkChallan.findUnique({ where: { id: refId }, select: { id: true } });
    if (!jw) return { denied: bad("Jobwork challan not found", 404) };
    return { denied: null };
  }
  return { denied: bad("Invalid refType") };
}

async function pagesAllowedForDownload(
  user: SessionUser,
  attachmentId: number,
  access: { jobcardAssignedOperatorId?: number | null; jobcardProjectEngineerId?: number | null },
): Promise<number[] | null> {
  if (["ADMIN", "MANAGER", "STAFF"].includes(user.role)) return null;
  if (user.role === "PROJECT_ENGINEER" &&
      (access.jobcardProjectEngineerId === user.id || access.jobcardAssignedOperatorId === user.id)) return null;
  if (user.role === "OPERATOR" && access.jobcardAssignedOperatorId === user.id) return null;

  let grantWhere: Prisma.AssignmentWhereInput;
  if (user.role === "DEPARTMENT_HEAD") {
    const deptId = user.departmentId ??
      (await prisma.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId;
    if (!deptId) throw new HttpError("Your account is not assigned to a department", 403);
    grantWhere = { departmentId: deptId };
  } else if (user.role === "OPERATOR" || user.role === "PROJECT_ENGINEER") {
    grantWhere = { assignedToId: user.id };
  } else {
    throw new HttpError("Your role cannot download this jobcard attachment", 403);
  }

  const grants = await prisma.assignment.findMany({
    where: { ...grantWhere, attachmentId, status: { not: "CANCELLED" } },
    select: { pageNumbers: true },
  });
  if (!grants.length) throw new HttpError("No active assignment permits this download", 403);
  return mergeAssignedPages(grants.map((grant) => parseAssignedPages(grant.pageNumbers)));
}

function lockedJobcardMessage(status: "COMPLETED" | "CANCELLED", verb: "uploading" | "deleting"): string {
  return status === "COMPLETED"
    ? `Revert the job card before ${verb} files`
    : `Cannot ${verb === "uploading" ? "upload" : "delete"} files on a cancelled job card`;
}

export async function uploadAttachments(
  req: NextRequest,
  user: SessionUser,
  refType: string,
  refId: number,
): Promise<Response> {
  if (!refId || refId <= 0) return bad("Invalid record id");
  const access = await checkAttachmentRefAccess(user, refType, refId, "write");
  if (access.denied) return access.denied;
  if (refType === "JOBCARD" && access.lockedJobcard) {
    return bad(lockedJobcardMessage(access.lockedJobcard, "uploading"), 409);
  }

  // Reject an obviously oversized body before buffering the whole multipart
  // payload in memory (formData() has already consumed it by then).
  const maxTotalBytes = MAX_TOTAL_UPLOAD_MB * 1024 * 1024;
  const declaredLength = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > maxTotalBytes) {
    return bad(`Upload too large (max ${MAX_TOTAL_UPLOAD_MB} MB per request)`, 413);
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return bad("Expected a valid multipart/form-data upload");
  }

  const catParsed = attachmentCategorySchema.safeParse(String(form.get("category") ?? "GENERAL"));
  if (!catParsed.success) return bad("Invalid category");
  const category: AttachmentCategory = catParsed.data;

  const files = form.getAll("files").filter((f): f is File => f instanceof File && Boolean(f.name));
  if (!files.length) return bad("No files uploaded");

  const existing = await prisma.attachment.count({ where: { refType, refId } });
  if (existing + files.length > MAX_PER_RECORD) {
    return bad(`Per-record attachment limit (${MAX_PER_RECORD}) exceeded`);
  }

  const savedIds: number[] = [];
  const writtenFiles: string[] = [];
  const createdPublic: unknown[] = [];
  const maxBytes = MAX_UPLOAD_MB * 1024 * 1024;
  // Content-Length can be absent (chunked); also enforce an actual total cap.
  const declaredTotal = files.reduce((sum, f) => sum + f.size, 0);
  if (declaredTotal > maxTotalBytes) {
    return bad(`Upload too large (max ${MAX_TOTAL_UPLOAD_MB} MB per request)`, 413);
  }
  let totalBytes = 0;
  try {
    for (const f of files) {
      if (f.size > maxBytes) {
        throw new HttpError(`File too large (max ${MAX_UPLOAD_MB} MB): ${f.name}`, 400);
      }
      if (f.size === 0) throw new HttpError(`File is empty: ${f.name}`, 400);
      const bytes = new Uint8Array(await f.arrayBuffer());
      totalBytes += bytes.byteLength;
      if (totalBytes > maxTotalBytes) {
        throw new HttpError(`Upload too large (max ${MAX_TOTAL_UPLOAD_MB} MB per request)`, 413);
      }
      if (bytes.byteLength > maxBytes) {
        throw new HttpError(`File too large (max ${MAX_UPLOAD_MB} MB): ${f.name}`, 400);
      }
      if (bytes.byteLength === 0) throw new HttpError(`File is empty: ${f.name}`, 400);
      try {
        assertAllowed(f.name, f.type, bytes);
      } catch (err) {
        throw new HttpError(err instanceof Error ? err.message : "File type not allowed", 400);
      }
      const stored = await saveUpload(f.name, f.type, bytes);
      // Track immediately so a subsequent DB insert failure never leaves an orphan file on disk.
      writtenFiles.push(stored.storedName);
      const row = await prisma.attachment.create({
        data: {
          refType,
          refId,
          category,
          filename: f.name,
          storedName: stored.storedName,
          mimeType: stored.mimeType,
          size: stored.size,
          uploadedById: user.id,
        },
        select: PUBLIC_ATTACHMENT_SELECT,
      });
      savedIds.push(row.id);
      createdPublic.push(row);
    }
  } catch (e) {
    for (const id of savedIds) {
      await prisma.attachment.delete({ where: { id } }).catch(() => {});
    }
    for (const storedName of writtenFiles) {
      await removeStored(storedName);
    }
    return errorResponse(e);
  }

  await audit(user.email, "UPLOAD", `Attachment:${refType}`, refId);
  return ok(createdPublic, 201);
}

export async function listAttachments(user: SessionUser, refType: string, refId: number): Promise<Response> {
  if (!refId || refId <= 0) return bad("Invalid record id");
  const access = await checkAttachmentRefAccess(user, refType, refId, "read");
  if (access.denied) return access.denied;

  let where: Prisma.AttachmentWhereInput = { refType, refId };
  let assignmentWhere: Prisma.AssignmentWhereInput | undefined;
  if (refType === "JOBCARD" && user.role === "DEPARTMENT_HEAD") {
    const member = await prisma.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
    const deptId = member?.departmentId ?? -1;
    where = { ...where, assignments: { some: { departmentId: deptId, status: { not: "CANCELLED" } } } };
    assignmentWhere = { departmentId: deptId, status: { not: "CANCELLED" } };
  } else if (refType === "JOBCARD" && user.role === "PROJECT_ENGINEER"
    && access.jobcardProjectEngineerId !== user.id && access.jobcardAssignedOperatorId !== user.id) {
    // A project-level grant must not expose metadata for every other drawing on
    // the same Jobcard. Download applies the same attachment/page grant below.
    where = { ...where, assignments: { some: { assignedToId: user.id, status: { not: "CANCELLED" } } } };
    assignmentWhere = { assignedToId: user.id, status: { not: "CANCELLED" } };
  } else if (refType === "JOBCARD" && access.restrictOperatorAttachments) {
    where = { ...where, assignments: { some: { assignedToId: user.id, status: { not: "CANCELLED" } } } };
    assignmentWhere = { assignedToId: user.id, status: { not: "CANCELLED" } };
  }

  const items = await prisma.attachment.findMany({
    where,
    orderBy: { createdAt: "desc" },
    select: {
      ...PUBLIC_ATTACHMENT_SELECT,
      assignments: {
        where: assignmentWhere,
        include: ASSIGNMENT_INCLUDE,
      },
    },
  });
  return ok(items);
}

export async function downloadAttachment(user: SessionUser, id: number, req: NextRequest): Promise<Response> {
  if (!id || id <= 0) return bad("Invalid attachment id");
  const a = await prisma.attachment.findUnique({ where: { id } });
  if (!a) return bad("Attachment not found", 404);

  const access = await checkAttachmentRefAccess(user, a.refType, a.refId, "read");
  if (access.denied) return access.denied;
  if (a.refType === "JOBCARD") {
    const departmentDenied = await departmentAttachmentAccessError(user, id);
    if (departmentDenied) return departmentDenied;
    const operatorDenied = await operatorAttachmentAccessError(user, id, {
      assignedOperatorId: access.jobcardAssignedOperatorId ?? null,
    });
    if (operatorDenied) return operatorDenied;
  }

  let bytes: Uint8Array;
  try {
    bytes = await readStored(a.storedName);
  } catch {
    return bad("File missing on disk", 404);
  }

  const mimeType = MIME_BY_EXT[extOf(a.storedName)] || "application/octet-stream";
  let downloadName = safeDownloadName(a.filename);
  if (a.refType === "JOBCARD") {
    const pages = await pagesAllowedForDownload(user, id, access);
    const filtered = await extractAssignedPages(bytes, mimeType, pages);
    bytes = filtered.bytes;
    if (filtered.suffix) {
      const extension = extOf(downloadName);
      downloadName = `${downloadName.slice(0, downloadName.length - extension.length)}${filtered.suffix}${extension}`;
    }
  }

  const isDownload = Boolean(req.nextUrl.searchParams.get("dl"));
  const disposition = isDownload ? "attachment" : "inline";

  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new Response(body, {
    headers: {
      "content-type": mimeType,
      "content-disposition": `${disposition}; filename="${downloadName}"`,
      "content-length": String(bytes.byteLength),
      "cache-control": "private, no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "x-frame-options": isDownload ? "DENY" : "SAMEORIGIN",
      "content-security-policy": attachmentCsp(mimeType, isDownload),
    },
  });
}

export async function deleteAttachment(user: SessionUser, id: number): Promise<Response> {
  if (!id || id <= 0) return bad("Invalid attachment id");
  const a = await prisma.attachment.findUnique({ where: { id }, include: { assignments: true } });
  if (!a) return bad("Attachment not found", 404);

  const access = await checkAttachmentRefAccess(user, a.refType, a.refId, "write");
  if (access.denied) return access.denied;
  if (a.refType === "JOBCARD") {
    if (access.lockedJobcard) {
      return bad(lockedJobcardMessage(access.lockedJobcard, "deleting"), 409);
    }
    const departmentDenied = await departmentAttachmentAccessError(user, id);
    if (departmentDenied) return departmentDenied;
  }

  const open = a.assignments.filter((x) => x.status !== "COMPLETED" && x.status !== "CANCELLED");
  if (open.length) {
    return bad(`${open.length} assignment(s) on this file are still open — finish or cancel them before deleting it`);
  }

  await prisma.$transaction(async (tx) => {
    // Clear self-referential parent links first so SQLite FK checks allow deleting delegated rows.
    await tx.assignment.updateMany({
      where: { attachmentId: id, parentAssignmentId: { not: null } },
      data: { parentAssignmentId: null },
    });
    await tx.assignment.deleteMany({ where: { attachmentId: id } });
    await tx.attachment.delete({ where: { id } });
    await audit(user.email, "DELETE", `Attachment:${a.refType}`, a.refId, tx);
  });
  await removeStored(a.storedName);
  return ok({ ok: true });
}
