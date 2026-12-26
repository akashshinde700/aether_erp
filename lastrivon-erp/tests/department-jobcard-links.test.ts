/**
 * /department links operation tasks and drawings to /jobcards/<id> only when the viewer can open the
 * card (openableJobcardIds) and shows the rest as plain text. A Department Head opens a card with a
 * live drawing assignment in their department or an operation routed to it (jobcardWhereForUser /
 * jobcardAccessError); a skipped operation or a cancelled assignment does not count.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { SessionUser } from "../src/lib/auth";
import { AssignmentItem, type AssignmentRow } from "../src/components/AssignmentItem";
import { OperationTasksPanel, type OperationTaskRow } from "../src/components/OperationTasksPanel";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

const router = { back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, prefetch() {} } as unknown as AppRouterInstance;
const render = (node: ReactNode) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router }, node));

describe("department board jobcard links", () => {
  it("openableJobcardIds follows the jobcard read scope of each role", async () => {
    const db = await setupPrismaTestDb();
    const { prisma } = db;
    try {
      const { openableJobcardIds, jobcardAccessError } = await import("../src/lib/scoping");
      const deptA = await prisma.department.create({ data: { code: "LNK-A", name: "Machining" } });
      const deptB = await prisma.department.create({ data: { code: "LNK-B", name: "Assembly" } });
      const mk = (email: string, role: SessionUser["role"], departmentId: number | null = null) =>
        prisma.user.create({ data: { email, name: email.split("@")[0], role, departmentId, passwordHash: "unused" } });
      const adminRow = await mk("links-admin@test", "ADMIN");
      const headRow = await mk("links-head@test", "DEPARTMENT_HEAD", deptA.id);
      const opRow = await mk("links-op@test", "OPERATOR", deptA.id);
      const as = (u: { id: number; email: string; name: string; role: string; departmentId: number | null }): SessionUser =>
        ({ id: u.id, email: u.email, name: u.name, role: u.role as SessionUser["role"], departmentId: u.departmentId });
      const admin = as(adminRow), head = as(headRow), operator = as(opRow);

      const date = new Date("2026-12-01T00:00:00.000Z");
      const card = (number: string, extra: Record<string, unknown> = {}) =>
        prisma.jobcard.create({ data: { number, date, itemDescription: `Part ${number}`, qtyOrdered: 1, ...extra } });
      const drawing = async (jobcardId: number, departmentId: number, status?: "CANCELLED") => {
        const file = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: jobcardId, filename: `D-${jobcardId}.pdf`, storedName: `d-${jobcardId}.pdf`, mimeType: "application/pdf", size: 1 } });
        await prisma.assignment.create({ data: { attachmentId: file.id, assignedById: adminRow.id, assignedToId: headRow.id, departmentId, ...(status ? { status } : {}) } });
      };
      const live = await card("JC-LIVE");          // live drawing assignment in the head's department
      const routed = await card("JC-ROUTED");      // only an operation routed to the department
      const cancelled = await card("JC-CANCELLED"); // its department assignment was cancelled
      const skipped = await card("JC-SKIPPED");     // its only department operation was skipped
      const other = await card("JC-OTHER", { assignedOperatorId: opRow.id }); // another department's drawing
      await drawing(live.id, deptA.id);
      await drawing(cancelled.id, deptA.id, "CANCELLED");
      await drawing(other.id, deptB.id);
      const op = await prisma.jobcardOperation.create({ data: { jobcardId: routed.id, processName: "Turning", sequence: 1, departmentId: deptA.id } });
      await prisma.jobcardOperationAssignee.create({ data: { operationId: op.id, userId: opRow.id } });
      await prisma.jobcardOperation.create({ data: { jobcardId: skipped.id, processName: "Deburr", sequence: 1, departmentId: deptA.id, status: "SKIPPED" } });
      await prisma.jobcardOperation.create({ data: { jobcardId: other.id, processName: "Welding", sequence: 1, departmentId: deptB.id } });

      const all = [live.id, routed.id, cancelled.id, skipped.id, other.id, live.id];
      const sorted = async (u: SessionUser) => (await openableJobcardIds(u, all, prisma)).sort((x, y) => x - y);
      assert.deepEqual(await sorted(head), [live.id, routed.id]);
      assert.deepEqual(await sorted(admin), [live.id, routed.id, cancelled.id, skipped.id, other.id]);
      assert.deepEqual(await sorted(operator), [other.id], "an operator opens the cards assigned to them, not every task's card");
      assert.deepEqual(await openableJobcardIds({ ...admin, role: "VENDOR" }, all, prisma), []);
      assert.deepEqual(await openableJobcardIds(head, [], prisma), []);

      // Exactly the rule /jobcards/<id> applies (jobcardAccessError → notFound).
      for (const u of [head, admin, operator]) {
        const open = new Set(await openableJobcardIds(u, all, prisma));
        for (const jc of [live, routed, cancelled, skipped, other]) {
          assert.equal((await jobcardAccessError(u, jc, prisma)) === null, open.has(jc.id), `${u.role} ${jc.number}`);
        }
      }
    } finally {
      await db.cleanup();
    }
  });

  const task = (id: number, jobcardId: number, number: string): OperationTaskRow => ({
    id, status: "NOT_STARTED", userId: 9, instructions: null, submissionRemarks: null, reviewRemarks: null, reworkReason: null, revision: 1,
    user: { id: 9, name: "Ravi", email: "ravi@shreeforge.example.com" },
    operation: {
      id, processName: "Turning", status: "NOT_STARTED", instructions: null, departmentId: 1, jobcardId,
      jobcard: { id: jobcardId, number, itemDescription: "Flange", projectEngineerId: null, status: "IN_PROGRESS" },
      department: { id: 1, name: "Machining" },
    },
  });

  it("OperationTasksPanel links only the jobcards in openJobcardIds", () => {
    const tasks = [task(1, 11, "JC-11"), task(2, 22, "JC-22")];
    const scoped = render(createElement(OperationTasksPanel, { tasks, viewerId: 5, showJobcard: true, openJobcardIds: [11] }));
    assert.match(scoped, /<a[^>]*href="\/jobcards\/11"[^>]*>JC-11 — Flange<\/a>/);
    assert.doesNotMatch(scoped, /href="\/jobcards\/22"/);
    assert.match(scoped, /<span class="font-medium text-slate-700">JC-22 — Flange<\/span>/);
    // Without the list (the jobcard page's own panel) every card stays linked, as before.
    const unscoped = render(createElement(OperationTasksPanel, { tasks, viewerId: 5, showJobcard: true }));
    assert.match(unscoped, /href="\/jobcards\/11"/);
    assert.match(unscoped, /href="\/jobcards\/22"/);
  });

  it("AssignmentItem shows the drawing as text when its jobcard cannot be opened", () => {
    const a: AssignmentRow = {
      id: 3, status: "ASSIGNED", attachment: { id: 44, filename: "Bracket-A.pdf", category: "ASSEMBLY", refId: 33, pageCount: 2 }, attachmentId: 44,
      department: { id: 1, name: "Machining" }, assignedBy: { id: 1, name: "Admin" }, assignedTo: { id: 2, name: "Head", role: "DEPARTMENT_HEAD" },
      instructions: null, priority: "MEDIUM", dueDate: null, pageNumbers: null, assignedAt: "2026-12-01T00:00:00.000Z", startedAt: null,
      completedAt: null, completionRemarks: null,
    };
    const blocked = render(createElement(AssignmentItem, { a, viewerId: 2, showFile: true, linkToJobcard: true, canOpenJobcard: false }));
    assert.doesNotMatch(blocked, /href="\/jobcards\/33"/);
    assert.doesNotMatch(blocked, /\/api\/attachments\/file\/44/, "the PDF is served under the same jobcard rule");
    assert.match(blocked, /<span class="text-sm font-medium text-slate-800">Bracket-A\.pdf<\/span>/);
    const open = render(createElement(AssignmentItem, { a, viewerId: 2, showFile: true, linkToJobcard: true }));
    assert.match(open, /<a[^>]*href="\/jobcards\/33"[^>]*>Bracket-A\.pdf<\/a>/);
    assert.match(open, /href="\/api\/attachments\/file\/44"/);
  });

  it("the department page scopes every jobcard link", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "app", "(dashboard)", "department", "page.tsx"), "utf8");
    assert.match(src, /openableJobcardIds\(user, \[\.\.\.deptCardIds, \.\.\.deptTasks\.map\(\(t\) => t\.operation\.jobcardId\)\]\)/);
    const lines = src.split(/\r?\n/);
    const panels = lines.filter((line) => line.includes("<OperationTasksPanel "));
    assert.equal(panels.length, 2);
    for (const p of panels) assert.match(p, /openJobcardIds=\{openJobcards\} \/>/);
    const items = lines.filter((line) => line.includes("<AssignmentItem "));
    assert.equal(items.length, 2);
    for (const i of items) assert.match(i, /canOpenJobcard=\{opensJobcard\(a\)\} \/>/);
    // The two direct links (overdue list, projects on the floor) sit behind the same check.
    const direct = lines.filter((line) => line.includes("href={`/jobcards/"));
    assert.equal(direct.length, 2);
    for (const line of direct) assert.match(line, /^\s*(\? <Link|\? <Link key)/, line.trim());
  });

  it("the my-work page scopes every jobcard link the same way", () => {
    // An operator's operation task on someone else's card does not open that card (first test above).
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "app", "(dashboard)", "my-work", "page.tsx"), "utf8");
    assert.match(src, /openableJobcardIds\(user, \[\.\.\.cardIds, \.\.\.myTasks\.map\(\(task\) => task\.operation\.jobcardId\), \.\.\.myCards\.map\(\(jc\) => jc\.id\)\]\)/);
    const lines = src.split(/\r?\n/);
    const panels = lines.filter((line) => line.includes("<OperationTasksPanel "));
    assert.equal(panels.length, 1);
    for (const p of panels) assert.match(p, /showJobcard openJobcardIds=\{openJobcards\} \/>/);
    const items = lines.filter((line) => line.includes("<AssignmentItem "));
    assert.equal(items.length, 1);
    for (const i of items) assert.match(i, /linkToJobcard canOpenJobcard=\{opensJobcard\(a\)\} \/>/);
    // The two direct links (the drawing's card number, the My projects cards) sit behind the same check.
    const direct = lines.filter((line) => line.includes("href={`/jobcards/"));
    assert.equal(direct.length, 2);
    for (const line of direct) assert.match(line, /^\s*\? <Link/, line.trim());
  });
});
