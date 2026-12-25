import type { NextRequest } from "next/server";
import type { AttachmentCategory, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { HttpError, audit, bad, errorResponse, ok } from "@/lib/api";
import {
  departmentAttachmentAccessError,
  jobcardAccessError,
  jobcardWriteAccessError,
  operatorAttachmentAccessError,
} from "@/lib/scoping";
import {
  ensureAttachmentPageCount,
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
import {
  PUBLIC_ATTACHMENT_SELECT,
  ASSIGNMENT_INCLUDE,
  pickerEligibleUsers,
  pickerHolds,
  pickerSources,
  type PickerHold,
} from "./assignments";
import { countPdfPages, extractAssignedPages, mergeAssignedPages, parseAssignedPages } from "@/lib/pdfPageAccess";
import { formatPageRanges } from "@/components/pdf/pageRanges";
import { requireVendorParty } from "./vendorFlow";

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
    if (mode === "write") {
      const writeDenied = jobcardWriteAccessError(user, jc);
      if (writeDenied) {
        return { denied: bad("Only Admin, Manager, Staff or the project's own Project Engineer can modify project drawings", 403) };
      }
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
  if (refType === "ASSIGNMENT") return checkAssignmentOutputAccess(user, refId, mode);
  const simple = SIMPLE_REF_TYPES[refType];
  if (simple) {
    if (!can(user.role, simple.module, mode)) {
      return { denied: bad(`Your role (${user.role}) cannot access ${simple.label} attachments`, 403) };
    }
    if (!(await simple.exists(refId))) return { denied: bad(`${simple.label[0].toUpperCase()}${simple.label.slice(1)} not found`, 404) };
    return { denied: null };
  }
  return { denied: bad("Invalid refType") };
}

const OPEN_FOR_OUTPUT = ["ASSIGNED", "IN_PROGRESS", "REOPENED"];

/**
 * Work-output files on a drawing assignment (refType ASSIGNMENT, refId = assignment id).
 * Read: the assignee, everyone up the delegation chain (who assigned it and the people
 * above them), the jobcard's Project Engineer, Admin and Manager.
 * Write (upload/delete): the assignee while the assignment is still open, Admin, Manager.
 */
async function checkAssignmentOutputAccess(
  user: SessionUser,
  assignmentId: number,
  mode: "read" | "write",
): Promise<{ denied: Response | null; lockedJobcard?: "COMPLETED" | "CANCELLED" }> {
  if (!can(user.role, "jobcardFlow", mode)) {
    return { denied: bad(`Your role (${user.role}) cannot access assignment files`, 403) };
  }
  const assignment = await prisma.assignment.findUnique({
    where: { id: assignmentId },
    select: {
      id: true, status: true, assignedToId: true, assignedById: true, parentAssignmentId: true,
      attachment: { select: { refType: true, refId: true } },
    },
  });
  if (!assignment) return { denied: bad("Assignment not found", 404) };
  const chain = new Set<number>([assignment.assignedById]);
  let parentId = assignment.parentAssignmentId;
  const seen = new Set<number>();
  while (parentId && !seen.has(parentId) && seen.size < 50) {
    seen.add(parentId);
    const parent = await prisma.assignment.findUnique({
      where: { id: parentId },
      select: { assignedToId: true, assignedById: true, parentAssignmentId: true },
    });
    if (!parent) break;
    chain.add(parent.assignedToId);
    chain.add(parent.assignedById);
    parentId = parent.parentAssignmentId;
  }
  const jobcard = assignment.attachment.refType === "JOBCARD"
    ? await prisma.jobcard.findUnique({ where: { id: assignment.attachment.refId }, select: { status: true, projectEngineerId: true } })
    : null;
  const manager = user.role === "ADMIN" || user.role === "MANAGER";
  const assignee = assignment.assignedToId === user.id;
  const canRead = manager || assignee || chain.has(user.id) || (jobcard?.projectEngineerId ?? null) === user.id;
  if (!canRead) {
    return { denied: bad("Only the assignee, the people who delegated this work, the project engineer or a manager can open these files", 403) };
  }
  if (mode === "write" && !manager && !(assignee && OPEN_FOR_OUTPUT.includes(assignment.status))) {
    return { denied: bad("Only the assignee can attach or remove output files, and only while the assignment is open", 403) };
  }
  return {
    denied: null,
    lockedJobcard: jobcard?.status === "COMPLETED" || jobcard?.status === "CANCELLED" ? jobcard.status : undefined,
  };
}

/** Record attachments guarded only by the module permission and the record's existence. */
const SIMPLE_REF_TYPES: Record<string, { module: string; label: string; exists: (id: number) => Promise<boolean> }> = {
  PARTY: { module: "parties", label: "party", exists: async (id) => !!(await prisma.party.findUnique({ where: { id }, select: { id: true } })) },
  DELIVERY_CHALLAN: { module: "delivery-challans", label: "delivery challan", exists: async (id) => !!(await prisma.deliveryChallan.findUnique({ where: { id }, select: { id: true } })) },
  REQUISITION: { module: "requisitions", label: "requisition", exists: async (id) => !!(await prisma.purchaseRequisition.findUnique({ where: { id }, select: { id: true } })) },
  BOM: { module: "boms", label: "BOM", exists: async (id) => !!(await prisma.bom.findUnique({ where: { id }, select: { id: true } })) },
  LEAD: { module: "crm", label: "lead", exists: async (id) => !!(await prisma.lead.findUnique({ where: { id }, select: { id: true } })) },
  DEAL: { module: "crm", label: "deal", exists: async (id) => !!(await prisma.deal.findUnique({ where: { id }, select: { id: true } })) },
};

/**
 * The original page numbers the caller's download of a jobcard drawing contains, or
 * null for the whole file. Throws a 403 HttpError when no active grant allows it.
 */
export async function pagesAllowedForDownload(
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
  if ((refType === "JOBCARD" || refType === "ASSIGNMENT") && access.lockedJobcard) {
    return bad(lockedJobcardMessage(access.lockedJobcard, "uploading"), 409);
  }

  // Reject an obviously oversized body before buffering the whole multipart
  // payload in memory (formData() has already consumed it by then).
  // A missing/garbled Content-Length (chunked upload) would let formData() buffer
  // an unbounded body before any cap applies, so require a declared length.
  const maxTotalBytes = MAX_TOTAL_UPLOAD_MB * 1024 * 1024;
  const rawLength = req.headers.get("content-length")?.trim() ?? "";
  if (!/^\d+$/.test(rawLength)) {
    return bad("Content-Length header is required for uploads", 411);
  }
  const declaredLength = Number(rawLength);
  if (!Number.isSafeInteger(declaredLength) || declaredLength > maxTotalBytes) {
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
      // Cache the page count for the visual page picker (null for images / unreadable PDFs).
      const pageCount = isPdfFilename(f.name) ? await countPdfPages(bytes) : null;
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
          pageCount,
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

function isPdfFilename(filename: string): boolean {
  return extOf(filename) === ".pdf";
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

/**
 * Supplier portal: a VENDOR may read (never list, upload or delete) only a jobcard
 * drawing linked to a live vendor work order of their own party, filtered to the
 * pages of the linked drawing assignment(s). The party is re-read from the DB.
 */
async function downloadVendorDrawing(
  user: SessionUser,
  a: { id: number; refType: string; storedName: string; filename: string },
  req: NextRequest,
): Promise<Response> {
  const partyId = await requireVendorParty(user);
  if (a.refType !== "JOBCARD") return bad("This file is not shared with your supplier account", 403);
  const grants = await prisma.assignment.findMany({
    where: {
      attachmentId: a.id,
      status: { not: "CANCELLED" },
      vendorWorkOrders: { some: { partyId, status: { not: "CANCELLED" } } },
    },
    select: { pageNumbers: true },
  });
  if (!grants.length) return bad("This drawing is not linked to a work order of your supplier party", 403);

  let bytes: Uint8Array;
  try {
    bytes = await readStored(a.storedName);
  } catch {
    return bad("File missing on disk", 404);
  }
  const mimeType = MIME_BY_EXT[extOf(a.storedName)] || "application/octet-stream";
  let downloadName = safeDownloadName(a.filename);
  const pages = mergeAssignedPages(grants.map((grant) => parseAssignedPages(grant.pageNumbers)));
  const filtered = await extractAssignedPages(bytes, mimeType, pages);
  bytes = filtered.bytes;
  if (filtered.suffix) {
    const extension = extOf(downloadName);
    downloadName = `${downloadName.slice(0, downloadName.length - extension.length)}${filtered.suffix}${extension}`;
  }
  await audit(user.email, "VENDOR_DOWNLOAD", "Attachment", a.id);
  return fileResponse(bytes, mimeType, downloadName, req);
}

export async function downloadAttachment(user: SessionUser, id: number, req: NextRequest): Promise<Response> {
  if (!id || id <= 0) return bad("Invalid attachment id");
  const a = await prisma.attachment.findUnique({ where: { id } });
  if (!a) return bad("Attachment not found", 404);

  if (user.role === "VENDOR") return downloadVendorDrawing(user, a, req);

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
  let servedPages: number[] | null = null;
  if (a.refType === "JOBCARD") {
    const pages = await pagesAllowedForDownload(user, id, access);
    const filtered = await extractAssignedPages(bytes, mimeType, pages);
    bytes = filtered.bytes;
    if (filtered.suffix) {
      servedPages = pages;
      const extension = extOf(downloadName);
      downloadName = `${downloadName.slice(0, downloadName.length - extension.length)}${filtered.suffix}${extension}`;
    }
  }

  return fileResponse(bytes, mimeType, downloadName, req, servedPages);
}

function fileResponse(
  bytes: Uint8Array,
  mimeType: string,
  downloadName: string,
  req: NextRequest,
  servedPages: number[] | null = null,
): Response {
  // A page-filtered PDF renumbers its pages 1..n; tell the page picker which
  // original pages those are ("3-5,9"). Omitted when it would bloat the header.
  const pageMap = servedPages ? formatPageRanges(servedPages).replace(/–/g, "-").replace(/\s+/g, "") : "";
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
      ...(pageMap && pageMap.length <= 2000 ? { "x-pdf-pages": pageMap } : {}),
    },
  });
}

export async function deleteAttachment(user: SessionUser, id: number): Promise<Response> {
  if (!id || id <= 0) return bad("Invalid attachment id");
  const a = await prisma.attachment.findUnique({ where: { id }, include: { assignments: true } });
  if (!a) return bad("Attachment not found", 404);

  const access = await checkAttachmentRefAccess(user, a.refType, a.refId, "write");
  if (access.denied) return access.denied;
  if (a.refType === "ASSIGNMENT" && access.lockedJobcard) {
    return bad(lockedJobcardMessage(access.lockedJobcard, "deleting"), 409);
  }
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

/**
 * Everything the visual page picker needs for one drawing, computed with the same
 * rules the server applies on submit: who the caller may assign to (per department),
 * which pages each department already holds (and who holds them), the caller's own
 * delegation sources, and which original pages the caller's download contains.
 */
export async function drawingAssignContext(user: SessionUser, attachmentId: number): Promise<Response> {
  if (!attachmentId || attachmentId <= 0) return bad("Invalid attachment id");
  const att = await prisma.attachment.findUnique({ where: { id: attachmentId } });
  if (!att) return bad("Drawing not found", 404);
  if (att.refType !== "JOBCARD") return bad("Only jobcard drawings can be assigned", 400);
  const access = await checkAttachmentRefAccess(user, "JOBCARD", att.refId, "read");
  if (access.denied) return access.denied;
  const departmentDenied = await departmentAttachmentAccessError(user, att.id);
  if (departmentDenied) return departmentDenied;
  const operatorDenied = await operatorAttachmentAccessError(user, att.id, { assignedOperatorId: access.jobcardAssignedOperatorId ?? null });
  if (operatorDenied) return operatorDenied;
  const ownerEngineer = user.role === "PROJECT_ENGINEER"
    && (access.jobcardProjectEngineerId === user.id || access.jobcardAssignedOperatorId === user.id);
  if (user.role === "PROJECT_ENGINEER" && !ownerEngineer) {
    const own = await prisma.assignment.count({ where: { attachmentId: att.id, assignedToId: user.id, status: { not: "CANCELLED" } } });
    if (!own) return bad("This drawing is not shared with you", 403);
  }

  const pageCount = await ensureAttachmentPageCount(att, prisma);
  let viewerPages: number[] | null = [];
  try {
    viewerPages = await pagesAllowedForDownload(user, att.id, access);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
  }

  const manager = user.role === "ADMIN" || user.role === "MANAGER";
  const projectOwner = user.role === "PROJECT_ENGINEER" && access.jobcardProjectEngineerId === user.id;
  const sources = !manager && !projectOwner && (user.role === "DEPARTMENT_HEAD" || user.role === "PROJECT_ENGINEER")
    ? await pickerSources(user, att.id)
    : [];
  let mode: "assign" | "delegate" | "none" = "none";
  let reason = "";
  if (access.lockedJobcard) {
    reason = access.lockedJobcard === "COMPLETED"
      ? "This jobcard is completed. Revert it before assigning more work."
      : "This jobcard is cancelled.";
  } else if (manager || projectOwner) {
    mode = "assign";
  } else if (user.role === "DEPARTMENT_HEAD" || user.role === "PROJECT_ENGINEER") {
    mode = sources.length ? "delegate" : "none";
    if (!sources.length) reason = "You have no open incoming assignment on this drawing to delegate from.";
  } else {
    reason = "Your role cannot assign drawings.";
  }

  let myDepartmentId: number | null = null;
  if (user.role === "DEPARTMENT_HEAD") {
    myDepartmentId = user.departmentId
      ?? (await prisma.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId
      ?? null;
  }
  const [users, departments, rawHolds] = await Promise.all([
    mode === "none" ? Promise.resolve([]) : pickerEligibleUsers(user, mode === "delegate"),
    prisma.department.findMany({
      where: { isActive: true, ...(user.role === "DEPARTMENT_HEAD" ? { id: myDepartmentId ?? -1 } : {}) },
      orderBy: { name: "asc" },
      select: { id: true, name: true, code: true, headUserId: true },
    }),
    pickerHolds(att.id),
  ]);
  const holds: PickerHold[] = rawHolds
    .filter((row) => user.role !== "DEPARTMENT_HEAD" || row.departmentId === myDepartmentId)
    .map(({ assignedToId, assignedById, ...row }) => {
      const visible = manager || projectOwner || user.role === "STAFF" || user.role === "DEPARTMENT_HEAD"
        || assignedToId === user.id || assignedById === user.id;
      return visible ? row : { ...row, holder: "another assignee" };
    });

  return ok({
    attachment: { id: att.id, filename: att.filename, mimeType: att.mimeType, pageCount, jobcardId: att.refId },
    viewerPages,
    mode,
    reason,
    sources,
    users,
    departments,
    holds,
  });
}
