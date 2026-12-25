import type { SeedCtx } from "../types";

/**
 * Round 3 · A6 bomLifecycle: BOM lifecycle demo rows. Idempotent (skips rows that already exist) and
 * demo-only (fictional notes; no flag is switched on here).
 *
 * 1. A DRAFT revision r2 of the approved shaft BOM: "BOM-SH-40/R2" supersedes BOM-SH-40, starts
 *    inactive with the r1 lines and a slightly higher scrap allowance on the bar. BOM-SH-40 stays the
 *    active BOM until the revision is submitted and approved.
 * 2. When the pm seed created the pipe-spool project, a PROJECT BOM for the spool on that project,
 *    UNDER_REVIEW (submitted by the staff user, so the manager / a BOM approver can approve it) and
 *    inactive, so production and MRP keep using the standard spool BOM until it is approved.
 */
const EMAIL = (local: string) => `${local}@shreeforge.example.com`;

type LineRow = {
  itemId: number; qty: unknown; size: string | null; uomId: number | null; make: string | null;
  vendorId: number | null; rate: unknown; scrapPct: unknown; remarks: string | null;
};

function copyLines<T extends LineRow>(lines: T[], tweak: (l: T, index: number) => Partial<{ qty: number; scrapPct: number; remarks: string }>) {
  return lines.map((l, i) => {
    const t = tweak(l, i);
    return {
      itemId: l.itemId,
      qty: t.qty ?? Number(l.qty),
      sequence: i + 1,
      size: l.size,
      uomId: l.uomId,
      make: l.make,
      vendorId: l.vendorId,
      rate: l.rate === null || l.rate === undefined ? null : Number(l.rate),
      scrapPct: t.scrapPct ?? Number(l.scrapPct ?? 0),
      remarks: t.remarks ?? l.remarks,
    };
  });
}

export async function seedR3Boms(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  const staffId = ctx.users[EMAIL("staff")] ?? null;
  const managerId = ctx.users[EMAIL("manager")] ?? null;
  const actor = staffId ? EMAIL("staff") : null;
  const lineOrder = [{ sequence: "asc" as const }, { id: "asc" as const }];

  /* ── 1. Draft revision R2 of the shaft BOM ── */
  const shaft = await prisma.bom.findUnique({
    where: { code: "BOM-SH-40" },
    include: { items: { orderBy: lineOrder }, supersededBy: { select: { id: true } } },
  });
  if (shaft && shaft.status === "APPROVED" && !shaft.supersededBy && shaft.items.length) {
    const revision = shaft.revision + 1;
    const code = `BOM-SH-40/R${revision}`;
    if (!(await prisma.bom.findUnique({ where: { code }, select: { id: true } }))) {
      const draft = await prisma.bom.create({
        data: {
          code,
          name: shaft.name,
          finishedItemId: shaft.finishedItemId,
          bomType: shaft.bomType,
          isActive: false,
          notes: "Draft revision: a little more machining allowance on the bar after the first-article check.",
          revision,
          status: "DRAFT",
          kind: shaft.kind,
          projectId: shaft.projectId,
          supersedesId: shaft.id,
          createdAt: ctx.daysAgo(2),
          items: {
            create: copyLines(shaft.items, (l, i) => (i === 0
              ? { scrapPct: Math.min(50, Number(l.scrapPct ?? 0) + 2), remarks: "Scrap allowance raised after the first-article check" }
              : {})),
          },
        },
      });
      await prisma.auditLog.createMany({
        data: [
          {
            userEmail: actor, userId: staffId, entity: "Bom", entityId: draft.id, createdAt: ctx.daysAgo(2),
            action: `NEW REVISION r${revision} (draft) from ${shaft.code} r${shaft.revision}`,
            details: JSON.stringify({ status: "DRAFT", supersedes: shaft.code, revision }),
          },
          {
            userEmail: actor, userId: staffId, entity: "Bom", entityId: shaft.id, createdAt: ctx.daysAgo(2),
            action: `REVISION STARTED → ${code} (draft r${revision})`,
            details: JSON.stringify({ revisionId: draft.id, revisionCode: code }),
          },
        ],
      });
    }
  }

  /* ── 2. Project BOM for the pipe-spool project (when the pm seed has it) ── */
  const spoolId = ctx.itemIds["FG-PIPE-SPOOL-SS304"];
  const standardSpool = spoolId
    ? await prisma.bom.findFirst({
        where: { finishedItemId: spoolId, projectId: null, status: "APPROVED" },
        include: { items: { orderBy: lineOrder, include: { item: { select: { code: true } } } } },
        orderBy: [{ isActive: "desc" }, { id: "asc" }],
      })
    : null;
  const project = spoolId
    ? await prisma.project.findFirst({
        where: {
          status: { in: ["PLANNING", "ACTIVE"] },
          closedAt: null,
          salesOrder: { lines: { some: { itemId: spoolId } } },
        },
        select: { id: true, code: true, name: true },
        orderBy: { id: "asc" },
      })
    : null;
  if (spoolId && standardSpool?.items.length && project) {
    const code = `BOM-PIPE-SPOOL-${project.code}`.slice(0, 40);
    const exists = await prisma.bom.findFirst({ where: { OR: [{ code }, { finishedItemId: spoolId, projectId: project.id }] }, select: { id: true } });
    if (!exists) {
      const submittedAt = ctx.daysAgo(1);
      const bom = await prisma.bom.create({
        data: {
          code,
          name: `${standardSpool.name} — ${project.code}`.slice(0, 200),
          finishedItemId: spoolId,
          bomType: standardSpool.bomType,
          isActive: false,
          notes: "Project BOM: the customer drawing for this project asks for extra bolting per spool.",
          revision: 1,
          status: "UNDER_REVIEW",
          kind: "PROJECT",
          projectId: project.id,
          submittedAt,
          submittedById: staffId,
          createdAt: ctx.daysAgo(3),
          items: {
            create: copyLines(standardSpool.items, (l) => (l.item.code === "HW-BOLT-M16"
              ? { qty: Number(l.qty) + 4, remarks: "Extra bolting per the project drawing" }
              : {})),
          },
        },
      });
      await prisma.auditLog.createMany({
        data: [
          {
            userEmail: actor, userId: staffId, entity: "Bom", entityId: bom.id, createdAt: ctx.daysAgo(3),
            action: `CREATE r1 · ${standardSpool.items.length} lines`,
            details: JSON.stringify({ status: "DRAFT", kind: "PROJECT", projectId: project.id, isActive: false, copiedFrom: standardSpool.code }),
          },
          {
            userEmail: actor, userId: staffId, entity: "Bom", entityId: bom.id, createdAt: submittedAt,
            action: "SUBMIT r1 for approval",
            details: JSON.stringify({ from: "DRAFT", to: "UNDER_REVIEW", revision: 1, supersedes: null }),
          },
        ],
      });
      if (managerId) {
        await prisma.notification.create({
          data: {
            userId: managerId,
            type: "APPROVAL",
            title: `BOM ${code} awaits approval`,
            body: `FG-PIPE-SPOOL-SS304 · project BOM for ${project.code} (r1)`,
            link: `/boms/${bom.id}`,
            createdAt: submittedAt,
          },
        });
      }
    }
  }
}
