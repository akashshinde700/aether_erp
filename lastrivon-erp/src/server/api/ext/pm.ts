import type { Prisma } from "@prisma/client";
import type { ApiExtension } from "./types";
import type { RoutePermission } from "@/server/api/rbac";
import type { SessionUser } from "@/lib/auth";
import { HttpError, errorResponse, ok, posInt } from "@/lib/api";
import { OPEN_TASK_STATUSES, PROJECT_STATUSES, TASK_STATUSES, isProjectAction, isPhaseAction } from "@/lib/pm";
import {
  addMember, approvalQueue, approveTimesheets, createPhase, createProject, createTask, createTimesheet, deletePhase, deleteTask,
  deleteTimesheet, expenseCandidates, getProjectDetail, jobcardCandidates, linkExpenses, linkJobcards, listMembers, listPhases,
  listProjectRows, listTaskRows, loadWeek, phaseAction, projectAction, projectClosure, projectDocuments, projectFromSalesOrder,
  recallWeek, rejectTimesheets, removeMember, saveWeek,
  setTaskStatus, submitWeek, taskFormOptions, timesheetOptions, unlinkExpenses, unlinkJobcards, updateMember, updatePhase,
  updateProject, updateTask, updateTimesheet,
} from "@/server/api/pm";

const PM_READ: RoutePermission = { kind: "module", module: "pm", action: "read" };
const PM_WRITE: RoutePermission = { kind: "module", module: "pm", action: "write" };
const TS_READ: RoutePermission = { kind: "module", module: "timesheets", action: "read" };
const TS_WRITE: RoutePermission = { kind: "module", module: "timesheets", action: "write" };

const PROJECT_LINKS = ["link-jobcards", "unlink-jobcards", "link-expenses", "unlink-expenses"];
const PROJECT_LOOKUPS = ["jobcard-candidates", "expense-candidates"];
/** Read-only project views (round 3): the closure checklist and the linked documents. */
const PROJECT_VIEWS = ["closure", "documents"];
/** Deciding an approval needs only pm read on the route; the handler checks the APPROVE_PROJECT grant DB-fresh. */
const PROJECT_DECISIONS = ["approve", "reject"];
const TIMESHEET_ACTIONS = ["week", "submit", "recall", "approve", "reject"];

const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;

function idOf(v: string | undefined, label: string): number {
  const id = posInt(v);
  if (!id) throw new HttpError(`Invalid ${label} id`, 400);
  return id;
}

function requiredId(sp: URLSearchParams, key: string, label: string): number {
  const id = posInt(sp.get(key));
  if (!id) throw new HttpError(`Pass ?${key}= (the ${label})`, 400);
  return id;
}

function listOf<T extends string>(raw: string | null, allowed: readonly T[]): T[] {
  return (raw ?? "").split(",").map((s) => s.trim().toUpperCase()).filter((s): s is T => (allowed as readonly string[]).includes(s));
}

/** ?status=ACTIVE,ON_HOLD &q= &managerId= &partyId= &mine=1 */
function projectWhere(sp: URLSearchParams, user: SessionUser): Prisma.ProjectWhereInput {
  const and: Prisma.ProjectWhereInput[] = [];
  const statuses = listOf(sp.get("status"), PROJECT_STATUSES);
  if (statuses.length) and.push({ status: { in: statuses } });
  const q = (sp.get("q") ?? "").trim().slice(0, 80);
  if (q) and.push({ OR: [{ code: { contains: q } }, { name: { contains: q } }, { location: { contains: q } }, { party: { name: { contains: q } } }] });
  const managerId = posInt(sp.get("managerId"));
  if (managerId) and.push({ managerId });
  const partyId = posInt(sp.get("partyId"));
  if (partyId) and.push({ partyId });
  if (sp.get("mine") === "1") and.push({ OR: [{ managerId: user.id }, { members: { some: { userId: user.id } } }] });
  return and.length ? { AND: and } : {};
}

/** ?projectId= &assigneeId= &status=TODO,BLOCKED &mine=1 &open=1 &overdue=1 */
function taskWhere(sp: URLSearchParams, user: SessionUser): { where: Prisma.ProjectTaskWhereInput; overdue: boolean } {
  const and: Prisma.ProjectTaskWhereInput[] = [];
  const projectId = posInt(sp.get("projectId"));
  if (projectId) and.push({ projectId });
  const assigneeId = posInt(sp.get("assigneeId"));
  if (assigneeId) and.push({ assigneeId });
  if (sp.get("mine") === "1") and.push({ assigneeId: user.id });
  const statuses = listOf(sp.get("status"), TASK_STATUSES);
  if (statuses.length) and.push({ status: { in: statuses } });
  if (sp.get("open") === "1") and.push({ status: { in: OPEN_TASK_STATUSES } });
  const q = (sp.get("q") ?? "").trim().slice(0, 80);
  if (q) and.push({ OR: [{ title: { contains: q } }, { project: { code: { contains: q } } }, { project: { name: { contains: q } } }] });
  return { where: and.length ? { AND: and } : {}, overdue: sp.get("overdue") === "1" };
}

/**
 * Project management for job costing (module "pm") and project timesheets (module "timesheets").
 * Pages /pm, /pm/projects, /pm/tasks, /pm/timesheets. Models Project, ProjectPhase, ProjectTask,
 * ProjectMember, Timesheet (+ Jobcard.projectId and Expense.projectId for actual cost).
 *
 *   GET    /pm-projects?status=&q=&managerId=&partyId=&mine=1   projects with progress, budget vs actual, health
 *   POST   /pm-projects                                        create (code PRJ-YY-#####)
 *   GET    /pm-projects/:id                                    full detail (phases, tasks, team, time, jobcards, costs)
 *   PUT    /pm-projects/:id                                    update header / budgets (project manager or Admin / Manager)
 *   POST   /pm-projects/:id/start|hold|resume|complete|cancel|reopen   status actions ({ reason } for hold / cancel)
 *   POST   /pm-projects/:id/submit|close                       round 3 lifecycle ({ reason? } for close; pm write + project manager)
 *   POST   /pm-projects/:id/approve|reject                     { reason } for reject — pm read + the APPROVE_PROJECT grant
 *   POST   /pm-projects/from-sales-order/:soId                 create prefilled from a confirmed / processing / dispatched order
 *   GET    /pm-projects/:id/closure | documents                closure checklist · documents linked to the project
 *   POST   /pm-projects/:id/link-jobcards                      { jobcardIds?, matchLegacy? }
 *   POST   /pm-projects/:id/unlink-jobcards                    { jobcardIds }
 *   POST   /pm-projects/:id/link-expenses | unlink-expenses    { expenseIds } (also needs expenses read)
 *   GET    /pm-projects/:id/jobcard-candidates | expense-candidates
 *   GET    /pm-phases?projectId=                               phases with derived progress
 *   POST   /pm-phases · PUT /pm-phases/:id · DELETE /pm-phases/:id
 *   POST   /pm-phases/:id/start|complete|reopen
 *   GET    /pm-tasks?projectId=&assigneeId=&status=&mine=1&open=1&overdue=1&q=
 *   GET    /pm-tasks/options                                   projects the caller can add tasks to (phases, team, tasks)
 *   POST   /pm-tasks · GET|PUT|DELETE /pm-tasks/:id
 *   POST   /pm-tasks/:id/status                                { status } — task editors or the assignee (pm read + row check)
 *   GET    /pm-members?projectId= · POST /pm-members · PUT|DELETE /pm-members/:id
 *   GET    /timesheets?week=YYYY-MM-DD&userId=                 one person's week (Mon–Sun)
 *   GET    /timesheets/options?userId=                         open projects the person is on, with phases / tasks
 *   GET    /timesheets/approvals                               submitted hours the caller may decide on
 *   POST   /timesheets                                         one entry { projectId, phaseId?, taskId?, date, hours, billable?, notes? }
 *   PUT    /timesheets/:id · DELETE /timesheets/:id            draft / rejected entries only
 *   POST   /timesheets/week                                    save the week grid { weekStart, userId?, rows: [{ projectId, phaseId?, taskId?, billable, notes, hours[7] }] }
 *   POST   /timesheets/submit | recall                         { weekStart, userId? }
 *   POST   /timesheets/approve | reject                        { ids, reason? } — project manager or Admin / Manager
 *   POST   /timesheets/:id/approve | reject                    single entry
 */
export const pmExt: ApiExtension = {
  name: "pm",

  permission(method, s) {
    const [a, b, c] = s;
    if (a === "pm-projects") {
      if (s.length === 1) return method === "GET" ? PM_READ : method === "POST" ? PM_WRITE : undefined;
      if (s.length === 3 && b === "from-sales-order") return method === "POST" && isId(c) ? PM_WRITE : undefined;
      if (!isId(b)) return undefined;
      if (s.length === 2) return method === "GET" ? PM_READ : method === "PUT" ? PM_WRITE : undefined;
      if (s.length === 3 && method === "POST" && PROJECT_DECISIONS.includes(c)) return PM_READ;
      if (s.length === 3 && method === "POST" && (isProjectAction(c) || PROJECT_LINKS.includes(c))) return PM_WRITE;
      if (s.length === 3 && method === "GET" && PROJECT_LOOKUPS.includes(c)) return PM_WRITE;
      if (s.length === 3 && method === "GET" && PROJECT_VIEWS.includes(c)) return PM_READ;
      return undefined;
    }
    if (a === "pm-phases") {
      if (s.length === 1) return method === "GET" ? PM_READ : method === "POST" ? PM_WRITE : undefined;
      if (!isId(b)) return undefined;
      if (s.length === 2) return method === "PUT" || method === "DELETE" ? PM_WRITE : undefined;
      if (s.length === 3 && method === "POST" && isPhaseAction(c)) return PM_WRITE;
      return undefined;
    }
    if (a === "pm-tasks") {
      if (s.length === 1) return method === "GET" ? PM_READ : method === "POST" ? PM_WRITE : undefined;
      if (s.length === 2 && b === "options") return method === "GET" ? PM_READ : undefined;
      if (!isId(b)) return undefined;
      if (s.length === 2) return method === "GET" ? PM_READ : method === "PUT" || method === "DELETE" ? PM_WRITE : undefined;
      // The assignee may move their own task with read access; the handler checks the row.
      if (s.length === 3 && c === "status" && method === "POST") return PM_READ;
      return undefined;
    }
    if (a === "pm-members") {
      if (s.length === 1) return method === "GET" ? PM_READ : method === "POST" ? PM_WRITE : undefined;
      if (s.length === 2 && isId(b)) return method === "PUT" || method === "DELETE" ? PM_WRITE : undefined;
      return undefined;
    }
    if (a === "timesheets") {
      if (s.length === 1) return method === "GET" ? TS_READ : method === "POST" ? TS_WRITE : undefined;
      if (s.length === 2 && (b === "options" || b === "approvals")) return method === "GET" ? TS_READ : undefined;
      if (s.length === 2 && TIMESHEET_ACTIONS.includes(b)) return method === "POST" ? TS_WRITE : undefined;
      if (s.length === 2 && isId(b)) return method === "PUT" || method === "DELETE" ? TS_WRITE : undefined;
      if (s.length === 3 && isId(b) && (c === "approve" || c === "reject")) return method === "POST" ? TS_WRITE : undefined;
      return undefined;
    }
    return undefined;
  },

  async get(req, s, user) {
    const [a, b, c] = s;
    const sp = req.nextUrl.searchParams;
    try {
      if (a === "pm-projects") {
        if (s.length === 1) return ok(await listProjectRows(user, projectWhere(sp, user)));
        if (s.length === 2 && isId(b)) {
          const detail = await getProjectDetail(idOf(b, "project"), user);
          if (!detail) throw new HttpError("Project not found", 404);
          return ok(detail);
        }
        if (s.length === 3 && isId(b) && c === "jobcard-candidates") return ok(await jobcardCandidates(idOf(b, "project"), user));
        if (s.length === 3 && isId(b) && c === "expense-candidates") return ok(await expenseCandidates(idOf(b, "project"), user));
        if (s.length === 3 && isId(b) && c === "closure") return ok(await projectClosure(idOf(b, "project")));
        if (s.length === 3 && isId(b) && c === "documents") return ok(await projectDocuments(idOf(b, "project"), user));
        return null;
      }
      if (a === "pm-phases" && s.length === 1) return ok(await listPhases(requiredId(sp, "projectId", "project"), user));
      if (a === "pm-members" && s.length === 1) return ok(await listMembers(requiredId(sp, "projectId", "project"), user));
      if (a === "pm-tasks") {
        if (s.length === 1) {
          const { where, overdue } = taskWhere(sp, user);
          const rows = await listTaskRows(user, where);
          return ok(overdue ? rows.filter((r) => r.overdue) : rows);
        }
        if (s.length === 2 && b === "options") {
          const projectId = posInt(sp.get("projectId"));
          return ok(await taskFormOptions(user, projectId ? [projectId] : undefined));
        }
        if (s.length === 2 && isId(b)) {
          const [row] = await listTaskRows(user, { id: idOf(b, "task") });
          if (!row) throw new HttpError("Task not found", 404);
          return ok(row);
        }
        return null;
      }
      if (a === "timesheets") {
        const userId = posInt(sp.get("userId"));
        if (s.length === 1) return ok(await loadWeek(user, sp.get("week"), userId));
        if (s.length === 2 && b === "options") return ok(await timesheetOptions(user, userId));
        if (s.length === 2 && b === "approvals") return ok(await approvalQueue(user));
        return null;
      }
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async post(_req, s, body, user) {
    const [a, b, c] = s;
    try {
      if (a === "pm-projects") {
        if (s.length === 1) return await createProject(body, user);
        if (s.length === 3 && b === "from-sales-order" && isId(c)) return await projectFromSalesOrder(idOf(c, "sales order"), body, user);
        if (s.length === 3 && isId(b)) {
          const id = idOf(b, "project");
          if (isProjectAction(c)) return await projectAction(id, c, body, user);
          if (c === "link-jobcards") return await linkJobcards(id, body, user);
          if (c === "unlink-jobcards") return await unlinkJobcards(id, body, user);
          if (c === "link-expenses") return await linkExpenses(id, body, user);
          if (c === "unlink-expenses") return await unlinkExpenses(id, body, user);
        }
        return null;
      }
      if (a === "pm-phases") {
        if (s.length === 1) return await createPhase(body, user);
        if (s.length === 3 && isId(b) && isPhaseAction(c)) return await phaseAction(idOf(b, "phase"), c, user);
        return null;
      }
      if (a === "pm-tasks") {
        if (s.length === 1) return await createTask(body, user);
        if (s.length === 3 && isId(b) && c === "status") return await setTaskStatus(idOf(b, "task"), body, user);
        return null;
      }
      if (a === "pm-members" && s.length === 1) return await addMember(body, user);
      if (a === "timesheets") {
        if (s.length === 1) return await createTimesheet(body, user);
        if (s.length === 2) {
          if (b === "week") return await saveWeek(body, user);
          if (b === "submit") return await submitWeek(body, user);
          if (b === "recall") return await recallWeek(body, user);
          if (b === "approve") return await approveTimesheets(body, user);
          if (b === "reject") return await rejectTimesheets(body, user);
        }
        if (s.length === 3 && isId(b)) {
          if (c === "approve") return await approveTimesheets(body, user, idOf(b, "timesheet"));
          if (c === "reject") return await rejectTimesheets(body, user, idOf(b, "timesheet"));
        }
        return null;
      }
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async put(_req, s, body, user) {
    const [a, b] = s;
    if (s.length !== 2 || !isId(b)) return null;
    try {
      if (a === "pm-projects") return await updateProject(idOf(b, "project"), body, user);
      if (a === "pm-phases") return await updatePhase(idOf(b, "phase"), body, user);
      if (a === "pm-tasks") return await updateTask(idOf(b, "task"), body, user);
      if (a === "pm-members") return await updateMember(idOf(b, "member"), body, user);
      if (a === "timesheets") return await updateTimesheet(idOf(b, "timesheet"), body, user);
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async del(_req, s, user) {
    const [a, b] = s;
    if (s.length !== 2 || !isId(b)) return null;
    try {
      if (a === "pm-phases") return await deletePhase(idOf(b, "phase"), user);
      if (a === "pm-tasks") return await deleteTask(idOf(b, "task"), user);
      if (a === "pm-members") return await removeMember(idOf(b, "member"), user);
      if (a === "timesheets") return await deleteTimesheet(idOf(b, "timesheet"), user);
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },
};
