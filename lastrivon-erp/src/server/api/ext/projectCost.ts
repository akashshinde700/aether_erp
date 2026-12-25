import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import { costSheetResponse, listProjectCostsResponse } from "../projectCost";

/**
 * Round 3 · C2 projectCosting (read-only). Only these exact routes are claimed:
 *
 *   GET /project-costing?q=&status=   project-costing read: profitability rows of the projects the caller may cost
 *   GET /project-costing/:id          project-costing read + row scope (a Project Engineer: projects they
 *                                     manage, created or are a member of): the full cost sheet
 *
 * Every other method or path is undeclared here (404 unless another rule claims it).
 */
const RESOURCE = "project-costing";
const read = { kind: "module", module: RESOURCE, action: "read" } as const;

const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;

export const projectCostExt: ApiExtension = {
  name: "projectCost",

  permission(method, segments) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || method !== "GET") return undefined;
    if (segments.length === 1) return read;
    if (segments.length === 2 && isId(b) && c === undefined) return read;
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b] = segments;
    if (a !== RESOURCE) return null;
    if (segments.length === 1) return listProjectCostsResponse(req.nextUrl.searchParams, user);
    if (segments.length === 2) {
      const id = isId(b) ? posInt(b) : null;
      if (!id) return bad("Invalid project id");
      return costSheetResponse(id, user);
    }
    return null;
  },

  post: async () => null,
  put: async () => null,
  del: async () => null,
};
