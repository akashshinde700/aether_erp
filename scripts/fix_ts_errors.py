#!/usr/bin/env python3
"""Fix TS errors: assignment-relation where clauses + pageNumbers sort typing."""

# ── my-work/page.tsx ──────────────────────────────────────────
p1 = "/home/z/my-project/lastrivon-erp/src/app/(dashboard)/my-work/page.tsx"
src = open(p1, encoding="utf-8").read()
old = '''  const [myCards, myAssignments] = await Promise.all([
    prisma.jobcard.findMany({
      where: {
        OR: [
          { assignedOperatorId: uid },
          { assignments: { some: { assignedToId: uid, attachment: { refType: "JOBCARD" } } } },
        ],
      },
      orderBy: { id: "desc" },
      include: {
        party: { select: { name: true } },
        operations: { select: { status: true } },
      },
    }),
    prisma.assignment.findMany({
      where: { assignedToId: uid },
      orderBy: { createdAt: "desc" },
      include: {
        attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true } },
        department: { select: { id: true, name: true } },
        assignedBy: { select: { id: true, name: true } },
        assignedTo: { select: { id: true, name: true, role: true } },
      },
    }),
  ]);'''
new = '''  const myAssignments = await prisma.assignment.findMany({
    where: { assignedToId: uid },
    orderBy: { createdAt: "desc" },
    include: {
      attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true } },
      department: { select: { id: true, name: true } },
      assignedBy: { select: { id: true, name: true } },
      assignedTo: { select: { id: true, name: true, role: true } },
    },
  });
  // jobcards reachable through my drawing assignments
  const assignedCardIds = [...new Set(
    myAssignments.filter((a) => a.attachment?.refType === "JOBCARD").map((a) => a.attachment.refId),
  )];
  const myCards = await prisma.jobcard.findMany({
    where: {
      OR: [
        { assignedOperatorId: uid },
        { id: { in: assignedCardIds.length ? assignedCardIds : [-1] } },
      ],
    },
    orderBy: { id: "desc" },
    include: {
      party: { select: { name: true } },
      operations: { select: { status: true } },
    },
  });'''
assert old in src, "my-work anchor missing"
src = src.replace(old, new, 1)
open(p1, "w", encoding="utf-8").write(src)
print("my-work fixed")

# ── my-projects/page.tsx ──────────────────────────────────────
p2 = "/home/z/my-project/lastrivon-erp/src/app/(dashboard)/my-projects/page.tsx"
src = open(p2, encoding="utf-8").read()
old = '''  const [myCards, chains, deptLoad] = await Promise.all([
    prisma.jobcard.findMany({
      where: {
        OR: [
          { projectEngineerId: uid },
          { assignedOperatorId: uid },
          { assignments: { some: { assignedToId: uid, attachment: { refType: "JOBCARD" } } } },
        ],
      },
      orderBy: { id: "desc" },
      include: { party: { select: { name: true } }, operations: { select: { status: true } }, assignedOperator: { select: { id: true, name: true } } },
    }),
    prisma.assignment.findMany({
      where: { assignedById: uid },
      orderBy: { createdAt: "desc" },
      include: {
        attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true } },
        department: { select: { id: true, name: true } },
        assignedBy: { select: { id: true, name: true } },
        assignedTo: { select: { id: true, name: true, role: true } },
      },
    }),
    prisma.assignment.groupBy({
      by: ["status"],
      where: { assignedById: uid },
      _count: { _all: true },
    }),
  ]);'''
new = '''  const [chains, deptLoad] = await Promise.all([
    prisma.assignment.findMany({
      where: { assignedById: uid },
      orderBy: { createdAt: "desc" },
      include: {
        attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true } },
        department: { select: { id: true, name: true } },
        assignedBy: { select: { id: true, name: true } },
        assignedTo: { select: { id: true, name: true, role: true } },
      },
    }),
    prisma.assignment.groupBy({
      by: ["status"],
      where: { assignedById: uid },
      _count: { _all: true },
    }),
  ]);
  // cards I engineer, operate, or reach through drawing assignments
  const assignedCardIds = [...new Set(
    chains.filter((a) => a.assignedToId === uid && a.attachment?.refType === "JOBCARD").map((a) => a.attachment.refId),
  )];
  const myCards = await prisma.jobcard.findMany({
    where: {
      OR: [
        { projectEngineerId: uid },
        { assignedOperatorId: uid },
        { id: { in: assignedCardIds.length ? assignedCardIds : [-1] } },
      ],
    },
    orderBy: { id: "desc" },
    include: { party: { select: { name: true } }, operations: { select: { status: true } }, assignedOperator: { select: { id: true, name: true } } },
  });'''
assert old in src, "my-projects anchor missing"
src = src.replace(old, new, 1)
open(p2, "w", encoding="utf-8").write(src)
print("my-projects fixed")

# ── route.ts pageNumbers typing ──────────────────────────────
p3 = "/home/z/my-project/lastrivon-erp/src/app/api/[...path]/route.ts"
src = open(p3, encoding="utf-8").read()
old = '''  let pageNumbers: string | null = null;
  if (Array.isArray(body.pageNumbers) && body.pageNumbers.length) {
    const pages = [...new Set(body.pageNumbers.map((p: any) => num(p)))].sort((x, y) => x - y);
    if (pages.some((p) => p < 1)) return bad("Page numbers must be 1-based");
    pageNumbers = JSON.stringify(pages);
  }'''
new = '''  let pageNumbers: string | null = null;
  if (Array.isArray(body.pageNumbers) && body.pageNumbers.length) {
    const raw: number[] = body.pageNumbers.map((p: any) => num(p));
    const pages = Array.from(new Set(raw)).sort((x: number, y: number) => x - y);
    if (pages.some((p) => p < 1)) return bad("Page numbers must be 1-based");
    pageNumbers = JSON.stringify(pages);
  }'''
assert old in src, "route anchor missing"
src = src.replace(old, new, 1)
open(p3, "w", encoding="utf-8").write(src)
print("route.ts fixed")
