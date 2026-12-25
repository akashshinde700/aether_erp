import type { ApiExtension } from "./types";
import type { RoutePermission } from "@/server/api/rbac";
import { HttpError, posInt } from "@/lib/api";
import {
  aqlPlanApi, applyTemplate, copyTemplate, createNcr, createTemplate, deleteNcr, deleteTemplate, evaluateInspection, getInspection,
  getNcr, getTemplate, listNcrs, listTemplates, matchTemplatesApi, ncrAction, saveMeasurements, setTemplateActive, startInspection,
  templateResultOrNull, updateNcr, updateTemplate,
} from "@/server/api/qualityTemplates";

const T_READ: RoutePermission = { kind: "module", module: "quality-templates", action: "read" };
const T_WRITE: RoutePermission = { kind: "module", module: "quality-templates", action: "write" };
const Q_READ: RoutePermission = { kind: "module", module: "quality", action: "read" };
const Q_WRITE: RoutePermission = { kind: "module", module: "quality", action: "write" };
const NCR_MANAGE: RoutePermission = { kind: "roles", roles: ["ADMIN", "MANAGER"], label: "reopen or delete NCRs" };

const TEMPLATE_ACTIONS = new Set(["copy", "activate", "deactivate"]);
const QC_ACTIONS = new Set(["template", "measurements", "evaluate"]);
const NCR_ACTIONS = new Set(["start", "close", "reopen"]);
const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;

function requireId(v: string | undefined, label: string): number {
  const id = posInt(v);
  if (!id) throw new HttpError(`Invalid ${label} id`, 400);
  return id;
}

/**
 * Quality templates (module "quality-templates"): CRUD with a revision bump on every edit, copy,
 * activate / deactivate, template matching and AQL plans. Template-driven inspections on quality
 * checks and NCRs use module "quality": POST /quality/inspections (template-aware create),
 * GET /quality/:id/inspection, POST /quality/:id/template | measurements | evaluate, and
 * /quality-ncrs CRUD with start / close / reopen. POST /quality/:id/result is intercepted only for
 * template-driven checks (route permission stays with rbac.ts); free-form checks keep the
 * built-in handler.
 */
export const qualityTemplatesExt: ApiExtension = {
  name: "quality-templates",

  permission(method, s) {
    const [a, b, c] = s;
    if (a === "quality-templates") {
      if (method === "GET") {
        if (s.length === 1) return T_READ;
        if (s.length === 2 && (b === "match" || b === "aql" || isId(b))) return T_READ;
        return undefined;
      }
      if (method === "POST") {
        if (s.length === 1) return T_WRITE;
        if (s.length === 3 && isId(b) && TEMPLATE_ACTIONS.has(c ?? "")) return T_WRITE;
        return undefined;
      }
      if ((method === "PUT" || method === "DELETE") && s.length === 2 && isId(b)) return T_WRITE;
      return undefined;
    }
    if (a === "quality") {
      if (method === "POST" && s.length === 2 && b === "inspections") return Q_WRITE;
      if (method === "POST" && s.length === 3 && isId(b) && QC_ACTIONS.has(c ?? "")) return Q_WRITE;
      if (method === "GET" && s.length === 3 && isId(b) && c === "inspection") return Q_READ;
      return undefined;
    }
    if (a === "quality-ncrs") {
      if (method === "GET" && (s.length === 1 || (s.length === 2 && isId(b)))) return Q_READ;
      if (method === "POST" && s.length === 1) return Q_WRITE;
      if (method === "POST" && s.length === 3 && isId(b) && NCR_ACTIONS.has(c ?? "")) return c === "reopen" ? NCR_MANAGE : Q_WRITE;
      if (method === "PUT" && s.length === 2 && isId(b)) return Q_WRITE;
      if (method === "DELETE" && s.length === 2 && isId(b)) return NCR_MANAGE;
    }
    return undefined;
  },

  async get(req, s, user) {
    const [a, b, c] = s;
    const params = req.nextUrl.searchParams;
    if (a === "quality-templates") {
      if (s.length === 1) return listTemplates(params);
      if (s.length === 2 && b === "match") return matchTemplatesApi(params);
      if (s.length === 2 && b === "aql") return aqlPlanApi(params);
      if (s.length === 2 && isId(b)) return getTemplate(requireId(b, "template"));
      return null;
    }
    if (a === "quality" && s.length === 3 && isId(b) && c === "inspection") return getInspection(requireId(b, "quality check"), user);
    if (a === "quality-ncrs") {
      if (s.length === 1) return listNcrs(user, params);
      if (s.length === 2 && isId(b)) return getNcr(requireId(b, "NCR"), user);
    }
    return null;
  },

  async post(_req, s, body, user) {
    const [a, b, c] = s;
    if (a === "quality-templates") {
      if (s.length === 1) return createTemplate(body, user);
      if (s.length === 3 && isId(b) && c === "copy") return copyTemplate(requireId(b, "template"), body, user);
      if (s.length === 3 && isId(b) && (c === "activate" || c === "deactivate")) return setTemplateActive(requireId(b, "template"), c === "activate", user);
      return null;
    }
    if (a === "quality") {
      if (s.length === 2 && b === "inspections") return startInspection(body, user);
      if (s.length === 3 && isId(b)) {
        const id = requireId(b, "quality check");
        if (c === "template") return applyTemplate(id, body, user);
        if (c === "measurements") return saveMeasurements(id, body, user);
        if (c === "evaluate") return evaluateInspection(id, body, user);
        if (c === "result") return templateResultOrNull(id, body, user);
      }
      return null;
    }
    if (a === "quality-ncrs") {
      if (s.length === 1) return createNcr(body, user);
      if (s.length === 3 && isId(b) && NCR_ACTIONS.has(c ?? "")) return ncrAction(requireId(b, "NCR"), c!, body, user);
    }
    return null;
  },

  async put(_req, s, body, user) {
    const [a, b] = s;
    if (s.length !== 2 || !isId(b)) return null;
    if (a === "quality-templates") return updateTemplate(requireId(b, "template"), body, user);
    if (a === "quality-ncrs") return updateNcr(requireId(b, "NCR"), body, user);
    return null;
  },

  async del(_req, s, user) {
    const [a, b] = s;
    if (s.length !== 2 || !isId(b)) return null;
    if (a === "quality-templates") return deleteTemplate(requireId(b, "template"), user);
    if (a === "quality-ncrs") return deleteNcr(requireId(b, "NCR"), user);
    return null;
  },
};
