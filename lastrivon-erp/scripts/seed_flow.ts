/**
 * Incremental seed for the UTech assignment flow on top of the existing
 * ShreeForge demo DB: departments, project-engineer / department-head /
 * operator users, jobcard assignment fields, drawing attachments (pre-made
 * PDFs in uploads/) and the PE → Department Head → Operator chain.
 *
 * Idempotent: safe to re-run (skips users that already exist, resets the
 * assignment/attachment tables for the flow jobcards).
 */
import { PrismaClient } from "@prisma/client";
import * as bcrypt from "bcryptjs";
import { readFileSync } from "fs";

const prisma = new PrismaClient();
const manifest: { storedName: string; filename: string; pages: number; size: number }[] =
  JSON.parse(readFileSync("/home/z/my-project/scripts/pdf_manifest.json", "utf8"));

const CHECK = [
  { key: "material", label: "Material Ready" },
  { key: "drawing", label: "Drawing Approved" },
  { key: "production", label: "Production Started" },
  { key: "quality", label: "Quality Check Done" },
  { key: "packing", label: "Packing Done" },
  { key: "dispatch", label: "Dispatched" },
];
const cl = (done: number) => CHECK.map((c, i) => ({ ...c, done: i < done }));

const d = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400000);
const inDays = (n: number) => new Date(Date.now() + n * 86400000);

async function main() {
  // ── 1. departments ─────────────────────────────────────────
  const mch = await prisma.department.upsert({
    where: { code: "MCH" },
    update: {},
    create: { code: "MCH", name: "Machining", description: "Turning, milling, drilling" },
  });
  const fab = await prisma.department.upsert({
    where: { code: "FAB" },
    update: {},
    create: { code: "FAB", name: "Fabrication & Welding", description: "Cutting, forming, welding" },
  });

  // ── 2. flow users ──────────────────────────────────────────
  const mk = async (email: string, name: string, role: any, password: string, deptId?: number) => {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) return existing;
    return prisma.user.create({
      data: { email, name, role, departmentId: deptId ?? null, passwordHash: await bcrypt.hash(password, 10) },
    });
  };
  const rahul = await mk("pe.rahul@shreeforge.example.com", "Rahul Deshmukh", "PROJECT_ENGINEER", "engineer123");
  const suresh = await mk("dh.suresh@shreeforge.example.com", "Suresh Mane", "DEPARTMENT_HEAD", "dept123", mch.id);
  const prakash = await mk("dh.prakash@shreeforge.example.com", "Prakash Jadhav", "DEPARTMENT_HEAD", "dept123", fab.id);
  const ganesh = await mk("op.ganesh@shreeforge.example.com", "Ganesh Patil", "OPERATOR", "operator123", mch.id);
  const kiran = await mk("op.kiran@shreeforge.example.com", "Kiran Shinde", "OPERATOR", "operator123", mch.id);
  const mahesh = await mk("op.mahesh@shreeforge.example.com", "Mahesh Raut", "OPERATOR", "operator123", fab.id);

  await prisma.department.update({ where: { id: mch.id }, data: { headUserId: suresh.id } });
  await prisma.department.update({ where: { id: fab.id }, data: { headUserId: prakash.id } });

  // ── 3. jobcard assignment fields ─────────────────────────
  await prisma.jobcard.update({
    where: { id: 7 },
    data: {
      projectEngineerId: rahul.id, assignedOperatorId: ganesh.id,
      projectNumber: "PRJ-2026-014", drawingNumber: "DRG-GB-114", assemblyNumber: "ASM-03",
      startDate: d(18), endDate: inDays(4), workStatus: "IN_PROGRESS",
      checklist: JSON.stringify(cl(3)), // material + drawing + production done
    },
  });
  await prisma.jobcard.update({
    where: { id: 8 },
    data: {
      projectEngineerId: rahul.id, assignedOperatorId: mahesh.id,
      projectNumber: "PRJ-2026-015", drawingNumber: "DRG-FL-450", assemblyNumber: "ASM-11",
      startDate: d(9), endDate: inDays(9), workStatus: "IN_PROGRESS",
      checklist: JSON.stringify(cl(1)),
    },
  });
  await prisma.jobcard.update({
    where: { id: 9 },
    data: { projectEngineerId: rahul.id, projectNumber: "PRJ-2026-016", drawingNumber: "DRG-FL-455", endDate: inDays(20) },
  });
  await prisma.jobcard.update({
    where: { id: 1 },
    data: {
      projectEngineerId: rahul.id, assignedOperatorId: ganesh.id,
      projectNumber: "PRJ-2026-001", drawingNumber: "DRG-FL-450",
      startDate: d(70), endDate: d(58), workStatus: "COMPLETED", checklist: JSON.stringify(cl(6)),
    },
  });

  // ── 4. attachments (pre-generated PDFs) ───────────────────
  await prisma.attachment.deleteMany({}); // flow seed owns these rows
  const att = async (filename: string, refId: number, category: any) => {
    const m = manifest.find((x) => x.filename === filename)!;
    return prisma.attachment.create({
      data: {
        refType: "JOBCARD", refId, category, filename: m.filename,
        storedName: m.storedName, mimeType: "application/pdf", size: m.size,
        uploadedById: rahul.id, createdAt: d(refId === 1 ? 70 : refId === 7 ? 20 : 9),
      },
    });
  };

  const jc7_asm = await att("gear-blank-EN19-assembly-rev-C.pdf", 7, "ASSEMBLY");
  const jc7_sub = await att("gear-blank-hub-subassembly.pdf", 7, "SUBASSEMBLY");
  const jc7_spt = await att("gear-blank-keyway-subpart.pdf", 7, "SUBPART");
  const jc7_gen = await att("inspection-plan-GB114.pdf", 7, "GENERAL");
  const jc8_asm = await att("flange-DN50-assembly-rev-B.pdf", 8, "ASSEMBLY");
  const jc8_spt = await att("flange-DN50-gasket-subpart.pdf", 8, "SUBPART");
  const jc1_asm = await att("flange-DN50-assembly-rev-A.pdf", 1, "ASSEMBLY");

  // ── 5. assignment chain: PE → Department Head → Operator ──
  await prisma.assignment.deleteMany({});
  const A = prisma.assignment.create;

  // history (jobcard 1, completed)
  await A({
    data: {
      attachmentId: jc1_asm.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id,
      instructions: "Plan machining of the DN50 assembly on VTL-02.", priority: "HIGH",
      status: "COMPLETED", assignedAt: d(70), startedAt: d(69), completedAt: d(66),
      completionRemarks: "Machining plan set — operations 1-4 sequenced on VTL-02.", createdAt: d(70),
    },
  });
  await A({
    data: {
      attachmentId: jc1_asm.id, departmentId: mch.id, assignedById: suresh.id, assignedToId: ganesh.id,
      pageNumbers: JSON.stringify([2]), instructions: "Sheet 2: raised-face turning per QAP.", priority: "HIGH",
      status: "COMPLETED", assignedAt: d(69), startedAt: d(69), completedAt: d(60),
      completionRemarks: "120 pcs turned, QAP hold points cleared.", createdAt: d(69),
    },
  });

  // live chain on jobcard 7 (gear blanks) — PE → DH
  await A({
    data: {
      attachmentId: jc7_asm.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id,
      instructions: "OD 220mm turning + bore ops — schedule on LATHE-01 and confirm tooling.", priority: "URGENT",
      dueDate: inDays(3), status: "IN_PROGRESS", assignedAt: d(17), startedAt: d(16), createdAt: d(17),
    },
  });
  // DH → operators on the subassembly drawing
  await A({
    data: {
      attachmentId: jc7_sub.id, departmentId: mch.id, assignedById: suresh.id, assignedToId: ganesh.id,
      pageNumbers: JSON.stringify([1, 2]), instructions: "Hub press-fit per sheet 2 — check H7/k6 gauges.", priority: "MEDIUM",
      dueDate: inDays(6), status: "IN_PROGRESS", assignedAt: d(15), startedAt: d(14), createdAt: d(15),
    },
  });
  // overdue subpart for Kiran
  await A({
    data: {
      attachmentId: jc7_spt.id, departmentId: mch.id, assignedById: suresh.id, assignedToId: kiran.id,
      instructions: "Keyway slot 12x8 — width tolerance +0.0/-0.1.", priority: "MEDIUM",
      dueDate: d(2), status: "ASSIGNED", assignedAt: d(5), createdAt: d(5),
    },
  });
  // PE waiting: subassembly handed to DH, not started yet
  await A({
    data: {
      attachmentId: jc7_sub.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id,
      instructions: "Delegate hub subassembly to the floor — 15 pcs.", priority: "MEDIUM",
      dueDate: inDays(8), status: "ASSIGNED", assignedAt: d(3), createdAt: d(3),
    },
  });
  // general doc for the DH
  await A({
    data: {
      attachmentId: jc7_gen.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id,
      instructions: "Plan inspection hold points with QC.", priority: "LOW",
      status: "COMPLETED", assignedAt: d(18), startedAt: d(18), completedAt: d(17),
      completionRemarks: "Hold points H1-H3 scheduled with QC.", createdAt: d(18),
    },
  });

  // jobcard 8 (fabrication dept)
  await A({
    data: {
      attachmentId: jc8_asm.id, departmentId: fab.id, assignedById: rahul.id, assignedToId: prakash.id,
      instructions: "Setup for 80 pcs DN50 — check plate stock first.", priority: "HIGH",
      dueDate: inDays(5), status: "ASSIGNED", assignedAt: d(8), createdAt: d(8),
    },
  });
  await A({
    data: {
      attachmentId: jc8_spt.id, departmentId: fab.id, assignedById: prakash.id, assignedToId: mahesh.id,
      instructions: "Gasket subpart cutting — spiral wound SS316L.", priority: "MEDIUM",
      status: "REOPENED", assignedAt: d(7), startedAt: d(7), completedAt: d(3), createdAt: d(7),
      completionRemarks: "40 pcs cut.",
    },
  });

  // ── 6. notes ──────────────────────────────────────────────
  await prisma.jobcardNote.deleteMany({ where: { jobcardId: { in: [1, 7] } } });
  const N = prisma.jobcardNote.create;
  await N({ data: { jobcardId: 7, kind: "WORK_UPDATE", body: "OD roughing done on 6 blanks — boring next.", authorId: ganesh.id, createdAt: d(2) } });
  await N({ data: { jobcardId: 7, kind: "COMMENT", body: "Keep bore gauge 60H7 calibrated before the finishing pass.", authorId: rahul.id, createdAt: d(1) } });
  await N({ data: { jobcardId: 1, kind: "WORK_UPDATE", body: "All 120 pcs dispatched with challan DC-26-00011.", authorId: ganesh.id, createdAt: d(58) } });

  console.log("flow seed complete:");
  console.log("  departments:", await prisma.department.count(), "| users:", await prisma.user.count(),
    "| attachments:", await prisma.attachment.count(), "| assignments:", await prisma.assignment.count());
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
