#!/usr/bin/env python3
"""Apply remaining schema edits for the UTech flow (departments, attachments, assignments)."""
import re

path = "/home/z/my-project/lastrivon-erp/prisma/schema.prisma"
src = open(path, encoding="utf-8").read()

# 1. Fix the corrupted headUser line (missing "[h")
src = src.replace(
    '@relation("DepartmentHead", fields: eadUserId], references: [id])',
    '@relation("DepartmentHead", fields: [headUserId], references: [id])',
)

# 2. Extend the Jobcard model with assignment/oversight fields + JobcardNote
old_jc = """  remarks         String?
  operations      JobcardOperation[]
  batches         ProductionBatch[]
}
enum OperationStatus {"""
new_jc = """  remarks         String?

  // ── UTech-style assignment & oversight flow ──
  projectNumber   String?
  assemblyNumber  String?
  drawingNumber   String?
  startDate       DateTime?
  endDate         DateTime?
  workStatus      WorkStatus     @default(NOT_STARTED)
  // JSON text: [{ key, label, done }] — fixed 6-item manufacturing checklist;
  // app supplies the default list when null (see lib/checklist.ts)
  checklist       String?

  assignedOperatorId Int?
  assignedOperator   User?     @relation("JobcardOperator", fields: [assignedOperatorId], references: [id])
  projectEngineerId Int?
  projectEngineer    User?     @relation("JobcardEngineer", fields: [projectEngineerId], references: [id])

  operations      JobcardOperation[]
  batches        ProductionBatch[]
  notes          JobcardNote[]
}
model JobcardNote {
  id        Int      @id @default(autoincrement())
  jobcardId Int
  jobcard   Jobcard  @relation(fields: [jobcardId], references: [id], onDelete: Cascade)
  kind      String   @default("COMMENT") // WORK_UPDATE | COMMENT
  body      String
  authorId  Int?
  author    User?    @relation(fields: [authorId], references: [id])
  createdAt DateTime @default(now())
  @@index([jobcardId])
}
enum OperationStatus {"""
assert old_jc in src, "Jobcard anchor not found"
src = src.replace(old_jc, new_jc, 1)

# 3. Attachment + Assignment models before HR & CRM
old_hr = "// ─────────── HR & CRM ───────────"
new_models = """// ─────────── Project documents & drawing assignments (UTech flow) ───────────
enum AttachmentCategory {
  ASSEMBLY
  SUBASSEMBLY
  SUBPART
  GENERAL
}
model Attachment {
  id           Int                @id @default(autoincrement())
  refType      String // "JOBCARD" (extensible: INVOICE, GRN, ...)
  refId        Int
  category     AttachmentCategory @default(GENERAL)
  filename     String
  storedName   String // uuid + ext — actual name on disk under uploads/
  mimeType     String
  size         Int
  uploadedById Int?
  createdAt    DateTime           @default(now())
  assignments  Assignment[]
  @@index([refType, refId])
}
enum AssignmentStatus {
  ASSIGNED
  IN_PROGRESS
  COMPLETED
  REOPENED
  CANCELLED
}
/// Drawing/page-level delegation on top of an uploaded Attachment — the
/// Project Engineer → Department Head → Operator chain. Whole document is
/// assigned when pageNumbers is null.
model Assignment {
  id           Int              @id @default(autoincrement())
  attachmentId Int
  attachment   Attachment       @relation(fields: [attachmentId], references: [id])
  // JSON array text of page numbers e.g. "[3,4,5]"; null = whole document
  pageNumbers  String?
  departmentId Int?
  department   Department?      @relation(fields: [departmentId], references: [id])
  assignedById Int
  assignedBy   User             @relation("AssignmentBy", fields: [assignedById], references: [id])
  assignedToId Int
  assignedTo   User             @relation("AssignmentTo", fields: [assignedToId], references: [id])
  instructions String?
  priority     Priority         @default(MEDIUM)
  dueDate      DateTime?
  status       AssignmentStatus @default(ASSIGNED)
  assignedAt   DateTime         @default(now())
  startedAt    DateTime?
  completedAt  DateTime?
  completionRemarks String?
  createdAt    DateTime         @default(now())
  updatedAt    DateTime         @updatedAt
  @@index([attachmentId])
  @@index([assignedToId])
  @@index([assignedById])
  @@index([departmentId])
  @@index([status])
}

// ─────────── HR & CRM ───────────"""
assert old_hr in src, "HR anchor not found"
src = src.replace(old_hr, new_models, 1)

open(path, "w", encoding="utf-8").write(src)
print("schema edits applied OK")
