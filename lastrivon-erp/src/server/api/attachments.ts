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
}> {
  if (!ALLOWED_REF_TYPES.has(refType)) return { denied: bad("Invalid refType") };
  if (refType === "JOBCARD") {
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
  try {
    for (const f of files) {
      if (f.size > maxBytes) {
        throw new HttpError(`File too large (max ${MAX_UPLOAD_MB} MB): ${f.name}`, 400);
      }
      if (f.size === 0) throw new HttpError(`File is empty: ${f.name}`, 400);
      const bytes = new Uint8Array(await f.arrayBuffer());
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
    where = { ...where, assignments: { some: { departmentId: deptId } } };
    assignmentWhere = { departmentId: deptId };
  } else if (refType === "JOBCARD" && access.restrictOperatorAttachments) {
    where = { ...where, assignments: { some: { assignedToId: user.id } } };
    assignmentWhere = { assignedToId: user.id };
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

  let bytes: Buffer;
  try {
    bytes = await readStored(a.storedName);
  } catch {
    return bad("File missing on disk", 404);
  }

  const isDownload = Boolean(req.nextUrl.searchParams.get("dl"));
  const mimeType = MIME_BY_EXT[extOf(a.storedName)] || "application/octet-stream";
  const disposition = isDownload ? "attachment" : "inline";

  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": mimeType,
      "content-disposition": `${disposition}; filename="${safeDownloadName(a.filename)}"`,
      "content-length": String(bytes.length),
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
