#!/usr/bin/env python3
"""Patch the catch-all API dispatcher with the UTech assignment/attachment flow."""
import re

path = "/home/z/my-project/lastrivon-erp/src/app/api/[...path]/route.ts"
src = open(path, encoding="utf-8").read()

# ── 1. imports ──────────────────────────────────────────────
old = '''import { isManager } from "@/lib/auth";'''
new = '''import { isManager } from "@/lib/auth";
import { validateChecklistPayload } from "@/lib/checklist";
import {
  ALLOWED_REF_TYPES, MAX_PER_RECORD, MAX_UPLOAD_MB, MIME_BY_EXT,
  assertAllowed, extOf, readStored, removeStored, safeDownloadName, saveUpload,
} from "@/lib/attachments";'''
assert old in src; src = src.replace(old, new, 1)

# ── 2. LISTS: departments + users with departmentId ─────────
old = '''  users: () => P.user.findMany({ orderBy: { id: "asc" }, select: { id: true, email: true, name: true, role: true, isActive: true } }),'''
new = '''  users: () => P.user.findMany({ orderBy: { id: "asc" }, select: { id: true, email: true, name: true, role: true, isActive: true, departmentId: true, department: { select: { id: true, name: true } } } }),
  departments: () => P.department.findMany({ orderBy: { id: "asc" }, include: { headUser: { select: { id: true, name: true, email: true } } } }),'''
assert old in src; src = src.replace(old, new, 1)

# ── 3. GET handler: route attachments / assignments ─────────
old = '''  const { path } = await params;
  return guard(async (user) => {
    const [a, b] = path;
    if (a === "reports" && b === "general-ledger") return generalLedger(req);
    const lister = LISTS[a ?? ""];
    if (!b && lister) return ok(await lister());
    return bad(`Unknown resource: /${path.join("/")}`, 404);
  });'''
new = '''  const { path } = await params;
  return guard(async (user) => {
    const [a, b, c] = path;
    if (a === "reports" && b === "general-ledger") return generalLedger(req);
    if (a === "attachments" && b && b !== "file" && c) return listAttachments(user, b, num(c));
    if (a === "attachments" && b === "file" && c) return downloadAttachment(user, num(c), req);
    if (a === "assignments" && !b) return listAssignments(req, user);
    const lister = LISTS[a ?? ""];
    if (!b && lister) return ok(await lister());
    return bad(`Unknown resource: /${path.join("/")}`, 404);
  });'''
assert old in src; src = src.replace(old, new, 1)

# ── 4. POST: multipart restructure + new action cases ────────
old = '''export async function POST(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const body = await req.json().catch(() => ({}));
  return guard(async (user) => {
    const [a, b, c, d] = path;
'''
new = '''export async function POST(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const [a, b, c, d] = path;
  // multipart upload: POST /attachments/:refType/:refId (files + category)
  if (a === "attachments" && b && b !== "file" && c && !d) {
    return guard((user) => uploadAttachments(req, user, b, num(c)));
  }
  const body = await req.json().catch(() => ({}));
  return guard(async (user) => {
'''
assert old in src; src = src.replace(old, new, 1)

# ── 4b. POST !b switch: departments + assignments create ────
old = '''        case "users": {'''
new = '''        case "departments": {
          if (!isManager(user)) return bad("Only Admin/Manager can create departments", 403);
          const code = body.code || `DEP-${Date.now().toString().slice(-5)}`;
          const row = await P.department.create({ data: { code, name: body.name, description: body.description || null, headUserId: body.headUserId ? num(body.headUserId) : null } });
          await audit(user.email, "CREATE", "Department", row.id);
          return ok({ id: row.id });
        }
        case "assignments": {
          return createAssignment(body, user);
        }
        case "users": {'''
assert old in src; src = src.replace(old, new, 1)

# ── 4c. POST action switch: assignment transitions + jobcard flow ──
old = '''      case "jobcards/status": {'''
new = '''      case "assignments/start": {
        return assignmentTransition(user, id, "start", ["ASSIGNED", "REOPENED"], "IN_PROGRESS", "startedAt");
      }
      case "assignments/complete": {
        return assignmentTransition(user, id, "complete", ["IN_PROGRESS"], "COMPLETED", "completedAt");
      }
      case "assignments/reopen": {
        return assignmentReopen(user, id);
      }
      case "assignments/cancel": {
        return assignmentTransition(user, id, "cancel", ["ASSIGNED"], "CANCELLED", null, true);
      }
      case "jobcards/assign": {
        const jc = await P.jobcard.findUnique({ where: { id } });
        if (!jc) return bad("Jobcard not found", 404);
        if (!["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role)) {
          return bad("Only Admin, Manager, Project Engineer or Department Head can assign jobcards", 403);
        }
        const data: any = {};
        if (body.assignedOperatorId !== undefined) data.assignedOperatorId = body.assignedOperatorId ? num(body.assignedOperatorId) : null;
        if (body.projectEngineerId !== undefined) data.projectEngineerId = body.projectEngineerId ? num(body.projectEngineerId) : null;
        if (!Object.keys(data).length) return bad("Nothing to assign");
        await P.jobcard.update({ where: { id }, data });
        await audit(user.email, "ASSIGN", "Jobcard", id);
        return ok({ id });
      }
      case "jobcards/progress": {
        const jc = await P.jobcard.findUnique({ where: { id } });
        if (!jc) return bad("Jobcard not found", 404);
        const denied = await jobcardAccessError(user, jc);
        if (denied) return denied;
        const data: any = {};
        if (body.workStatus && ["NOT_STARTED", "IN_PROGRESS", "TESTING", "COMPLETED"].includes(body.workStatus)) data.workStatus = body.workStatus;
        if (body.checklist !== undefined) {
          if (!validateChecklistPayload(body.checklist)) return bad("Invalid checklist payload");
          data.checklist = JSON.stringify(body.checklist);
        }
        if (!Object.keys(data).length) return bad("Nothing to update");
        await P.jobcard.update({ where: { id }, data });
        await audit(user.email, "PROGRESS", "Jobcard", id);
        return ok({ id });
      }
      case "jobcards/complete": {
        const jc = await P.jobcard.findUnique({ where: { id } });
        if (!jc) return bad("Jobcard not found", 404);
        const denied = await jobcardAccessError(user, jc);
        if (denied) return denied;
        if (["CANCELLED", "COMPLETED"].includes(jc.status)) return bad(`Jobcard is already ${jc.status}`, 409);
        if (!(Number(jc.qtyProduced) > 0)) {
          return bad("No production recorded yet — complete at least one production batch for this project before closing it");
        }
        const open = await P.assignment.findMany({
          where: { attachment: { refType: "JOBCARD", refId: id }, status: { notIn: ["COMPLETED", "CANCELLED"] } },
          include: { department: { select: { name: true } } },
        });
        if (open.length) {
          const byDept: Record<string, number> = {};
          for (const o of open) {
            const name = o.department?.name || "Unassigned department";
            byDept[name] = (byDept[name] || 0) + 1;
          }
          const detail = Object.entries(byDept).map(([n, c]) => `${n} (${c})`).join(", ");
          return bad(`${open.length} assignment(s) are still open — ${detail}. Every department must finish its pages before the project can be completed.`);
        }
        await P.jobcard.update({ where: { id }, data: { status: "COMPLETED", workStatus: "COMPLETED" } });
        await audit(user.email, "COMPLETE", "Jobcard", id);
        return ok({ id });
      }
      case "jobcards/notes": {
        const jc = await P.jobcard.findUnique({ where: { id } });
        if (!jc) return bad("Jobcard not found", 404);
        const denied = await jobcardAccessError(user, jc);
        if (denied) return denied;
        const text = String(body.body || "").trim();
        if (!text) return bad("Note body is required");
        const note = await P.jobcardNote.create({
          data: { jobcardId: id, kind: body.kind === "WORK_UPDATE" ? "WORK_UPDATE" : "COMMENT", body: text, authorId: user.id },
        });
        await audit(user.email, "NOTE", "Jobcard", id);
        return ok({ id: note.id }, 201);
      }
      case "jobcards/status": {'''
assert old in src; src = src.replace(old, new, 1)

# ── 5. append helper functions + DELETE export at end ────────
src += '''
/* ─────────────── attachments & assignments (UTech flow) ─────────────── */

async function hasAssignmentAccess(userId: number, jobcardId: number): Promise<boolean> {
  const c = await P.assignment.count({
    where: { assignedToId: userId, attachment: { refType: "JOBCARD", refId: jobcardId } },
  });
  return c > 0;
}

/** One access rule for every read/write on a jobcard (UTech jobcardAccess.js):
 *  Project Engineers pass as assigned operator, recorded engineer or drawing
 *  assignee; Operators as assigned operator or drawing assignee; others open. */
async function jobcardAccessError(user: any, jc: any): Promise<Response | null> {
  if (!user) return null;
  if (user.role === "OPERATOR") {
    if (jc.assignedOperatorId === user.id) return null;
    if (await hasAssignmentAccess(user.id, jc.id)) return null;
    return bad("This project is not assigned to you", 403);
  }
  if (user.role === "PROJECT_ENGINEER") {
    if (jc.assignedOperatorId === user.id || jc.projectEngineerId === user.id) return null;
    if (await hasAssignmentAccess(user.id, jc.id)) return null;
    return bad("This project is not assigned to you", 403);
  }
  return null;
}

async function uploadAttachments(req: NextRequest, user: any, refType: string, refId: number): Promise<Response> {
  if (!ALLOWED_REF_TYPES.has(refType)) return bad("Invalid refType");
  if (refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
    if (jc.status === "COMPLETED") return bad("Revert the job card before uploading more files", 409);
  }
  const form = await req.formData();
  const category = String(form.get("category") || "GENERAL");
  if (!["ASSEMBLY", "SUBASSEMBLY", "SUBPART", "GENERAL"].includes(category)) return bad("Invalid category");
  const files = (form.getAll("files") || []).filter((f: any) => typeof f === "object" && f?.name) as File[];
  if (!files.length) return bad("No files uploaded");
  const existing = await P.attachment.count({ where: { refType, refId } });
  if (existing + files.length > MAX_PER_RECORD) return bad(`Per-record attachment limit (${MAX_PER_RECORD}) exceeded`);

  const created: any[] = [];
  try {
    for (const f of files) {
      if (f.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(`File too large (max ${MAX_UPLOAD_MB} MB): ${f.name}`);
      assertAllowed(f.name, f.type);
      const bytes = new Uint8Array(await f.arrayBuffer());
      const stored = await saveUpload(f.name, f.type, bytes);
      created.push(await P.attachment.create({
        data: { refType, refId, category, filename: f.name, storedName: stored.storedName, mimeType: stored.mimeType, size: stored.size, uploadedById: user.id },
      }));
    }
  } catch (e: any) {
    // best-effort rollback of partial writes (DB rows + disk files)
    for (const row of created) {
      await P.attachment.delete({ where: { id: row.id } }).catch(() => {});
      await removeStored(row.storedName);
    }
    return bad(e?.message || "Upload failed");
  }
  await audit(user.email, "UPLOAD", `Attachment:${refType}`, refId);
  return ok(created, 201);
}

const ASSIGNMENT_INCLUDE = {
  attachment: true,
  department: { select: { id: true, name: true, code: true } },
  assignedBy: { select: { id: true, name: true } },
  assignedTo: { select: { id: true, name: true, role: true } },
};

async function listAttachments(user: any, refType: string, refId: number): Promise<Response> {
  if (!ALLOWED_REF_TYPES.has(refType)) return bad("Invalid refType");
  if (refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
  }
  const items = await P.attachment.findMany({
    where: { refType, refId },
    orderBy: { createdAt: "desc" },
    include: { assignments: { include: ASSIGNMENT_INCLUDE } },
  });
  return ok(items);
}

async function downloadAttachment(user: any, id: number, req: NextRequest): Promise<Response> {
  const a = await P.attachment.findUnique({ where: { id } });
  if (!a) return bad("Attachment not found", 404);
  if (a.refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: a.refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
  }
  let bytes: Buffer;
  try {
    bytes = await readStored(a.storedName);
  } catch {
    return bad("File missing on disk", 404);
  }
  const disposition = req.nextUrl.searchParams.get("dl") ? "attachment" : "inline";
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": MIME_BY_EXT[extOf(a.storedName)] || "application/octet-stream",
      "content-disposition": `${disposition}; filename="${safeDownloadName(a.filename)}"`,
      "content-length": String(bytes.length),
      "cache-control": "private, max-age=3600",
    },
  });
}

async function deleteAttachment(user: any, id: number): Promise<Response> {
  const a = await P.attachment.findUnique({ where: { id }, include: { assignments: true } });
  if (!a) return bad("Attachment not found", 404);
  if (a.refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: a.refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
  }
  const open = a.assignments.filter((x: any) => !["COMPLETED", "CANCELLED"].includes(x.status));
  if (open.length) {
    return bad(`${open.length} assignment(s) on this file are still open — finish or cancel them before deleting it`);
  }
  await P.assignment.deleteMany({ where: { attachmentId: id } });
  await P.attachment.delete({ where: { id } });
  await removeStored(a.storedName);
  await audit(user.email, "DELETE", `Attachment:${a.refType}`, a.refId);
  return ok({ ok: true });
}

async function listAssignments(req: NextRequest, user: any): Promise<Response> {
  const sp = req.nextUrl.searchParams;
  const status = sp.get("status");
  const scope = sp.get("scope"); // "to" | "by"
  // oversight tier sees everything; the Project Engineer initiates every chain,
  // so they see it all the way through (UTech isElevated)
  const elevated = ["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user.role);
  const where: any = {};
  if (status) where.status = status;
  if (!elevated) {
    where.OR = [{ assignedToId: user.id }, { assignedById: user.id }];
  } else if (scope === "to") {
    where.assignedToId = user.id;
  } else if (scope === "by") {
    where.assignedById = user.id;
  }
  const items = await P.assignment.findMany({
    where, orderBy: { createdAt: "desc" }, include: ASSIGNMENT_INCLUDE,
  });
  return ok(items);
}

async function createAssignment(body: any, user: any): Promise<Response> {
  const attachmentId = num(body.attachmentId);
  const att = await P.attachment.findUnique({ where: { id: attachmentId } });
  if (!att) return bad("Attachment not found", 404);
  if (att.refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: att.refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
    if (jc.status === "COMPLETED") return bad("Revert the job card before assigning or reopening work", 409);
    if (jc.status === "CANCELLED") return bad("Cannot assign or reopen work on a cancelled job card", 409);
  }
  const assignee = await P.user.findUnique({ where: { id: num(body.assignedToId) } });
  if (!assignee || !assignee.isActive) return bad("Assignee not found or inactive");

  const me = await P.user.findUnique({ where: { id: user.id } });
  let departmentId: number | null = body.departmentId ? num(body.departmentId) : null;
  if (user.role === "PROJECT_ENGINEER") {
    // the engineer hands work to the Department Head — the Head delegates down
    if (assignee.role !== "DEPARTMENT_HEAD") return bad("Project Engineers may hand work only to a Department Head", 403);
  } else if (user.role === "DEPARTMENT_HEAD") {
    if (me?.departmentId == null) return bad("Your account is not assigned to a department", 403);
    if (assignee.departmentId !== me.departmentId) return bad("You can only assign work within your department", 403);
    if (assignee.role === "DEPARTMENT_HEAD" || assignee.role === "PROJECT_ENGINEER") {
      return bad("You can only assign work to employees, not another management role", 403);
    }
    departmentId = me.departmentId;
  }
  if (departmentId == null && assignee.departmentId != null) departmentId = assignee.departmentId;

  const dup = await P.assignment.findFirst({
    where: { attachmentId: att.id, assignedToId: assignee.id, status: { not: "CANCELLED" } },
  });
  if (dup) return bad("This drawing is already assigned to this user", 409);

  let pageNumbers: string | null = null;
  if (Array.isArray(body.pageNumbers) && body.pageNumbers.length) {
    const pages = [...new Set(body.pageNumbers.map((p: any) => num(p)))].sort((x, y) => x - y);
    if (pages.some((p) => p < 1)) return bad("Page numbers must be 1-based");
    pageNumbers = JSON.stringify(pages);
  }

  const row = await P.assignment.create({
    data: {
      attachmentId: att.id, assignedToId: assignee.id, assignedById: user.id,
      instructions: body.instructions || null, priority: body.priority || "MEDIUM",
      dueDate: body.dueDate ? new Date(body.dueDate) : null,
      pageNumbers, departmentId, status: "ASSIGNED",
    },
    include: ASSIGNMENT_INCLUDE,
  });
  await audit(user.email, "ASSIGN", "Assignment", row.id);
  return ok({ id: row.id, assignment: row }, 201);
}

async function assignmentTransition(
  user: any, id: number, action: "start" | "complete" | "cancel",
  fromStatuses: string[], toStatus: string, timestampField: string | null,
  byAssigner = false,
): Promise<Response> {
  const a = await P.assignment.findUnique({ where: { id } });
  if (!a) return bad("Assignment not found", 404);
  const owner = byAssigner ? a.assignedById : a.assignedToId;
  if (owner !== user.id) {
    return bad(byAssigner ? "Only the person who assigned this can act on it" : "This assignment is not assigned to you", 403);
  }
  if (!fromStatuses.includes(a.status)) {
    return bad(`Cannot ${action} an assignment in ${a.status} status`, 409);
  }
  const data: any = { status: toStatus };
  if (timestampField) data[timestampField] = new Date();
  if (action === "complete") data.completionRemarks = a.completionRemarks ?? null;
  const claim = await P.assignment.updateMany({
    where: { id, [byAssigner ? "assignedById" : "assignedToId"]: user.id, status: { in: fromStatuses } },
    data,
  });
  if (claim.count !== 1) return bad("Assignment changed before this action completed; refresh and try again", 409);
  await audit(user.email, action.toUpperCase(), "Assignment", id);
  return ok({ id });
}

async function assignmentReopen(user: any, id: number): Promise<Response> {
  const a = await P.assignment.findUnique({ where: { id }, include: { attachment: true } });
  if (!a) return bad("Assignment not found", 404);
  if (a.assignedById !== user.id) return bad("Only the person who assigned this can reopen it", 403);
  if (a.status !== "COMPLETED") return bad(`Cannot reopen an assignment in ${a.status} status`, 409);
  if (a.attachment.refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: a.attachment.refId } });
    if (jc && jc.status === "COMPLETED") return bad("Revert the job card before reopening work on it", 409);
  }
  const claim = await P.assignment.updateMany({
    where: { id, assignedById: user.id, status: "COMPLETED" },
    data: { status: "REOPENED", completedAt: null },
  });
  if (claim.count !== 1) return bad("Assignment changed before it could be reopened; refresh and try again", 409);
  await audit(user.email, "REOPEN", "Assignment", id);
  return ok({ id });
}

/* ─────────────── DELETE (attachments) ─────────────── */

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  return guard(async (user) => {
    const [a, b, c] = path;
    if (a === "attachments" && b === "file" && c) return deleteAttachment(user, num(c));
    return bad(`Unknown delete: /${path.join("/")}`, 404);
  });
}
'''
src = src.rstrip() + "\n\n"

open(path, "w", encoding="utf-8").write(src)
print("route.ts patched OK")
