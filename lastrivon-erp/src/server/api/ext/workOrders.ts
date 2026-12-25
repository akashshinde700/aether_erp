import type { NextRequest } from "next/server";
import type { ApiExtension } from "./types";
import type { SessionUser } from "@/lib/auth";
import { bad, errorResponse, ok, posInt } from "@/lib/api";
import { releaseWorkOrder, unreleaseWorkOrder, workOrderReleaseView } from "@/server/api/workOrders";

/**
 * Round 3 · B6 workOrders: work-order release / unrelease.
 *
 * - POST /jobcards/:id/release {warehouseId?, notes?}
 * - POST /jobcards/:id/unrelease {reason}
 *   Route rule: jobcards read; the handler checks the RELEASE_WO grant DB-fresh (ADMIN and MANAGER
 *   hold it implicitly; STAFF, PROJECT_ENGINEER and DEPARTMENT_HEAD through a UserGrant row) and the
 *   jobcard row scope.
 * - GET /jobcards/:id/release-preview: the release panel's read model (jobcards read + row scope).
 */
export const workOrdersExt: ApiExtension = {
  name: "workOrders",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a !== "jobcards" || !b || !c || d !== undefined) return undefined;
    if (method === "POST" && (c === "release" || c === "unrelease")) return { kind: "module", module: "jobcards", action: "read" };
    if (method === "GET" && c === "release-preview") return { kind: "module", module: "jobcards", action: "read" };
    return undefined;
  },

  async get(_req: NextRequest, segments: string[], user: SessionUser) {
    const [a, b, c, d] = segments;
    if (a !== "jobcards" || !b || c !== "release-preview" || d !== undefined) return null;
    try {
      const id = posInt(b);
      if (!id) return bad("Invalid jobcard id");
      return ok(await workOrderReleaseView(user, id));
    } catch (error) {
      return errorResponse(error);
    }
  },

  async post(_req: NextRequest, segments: string[], body: Record<string, unknown>, user: SessionUser) {
    const [a, b, c, d] = segments;
    if (a !== "jobcards" || !b || (c !== "release" && c !== "unrelease") || d !== undefined) return null;
    try {
      const id = posInt(b);
      if (!id) return bad("Invalid jobcard id");
      return c === "release" ? await releaseWorkOrder(id, body, user) : await unreleaseWorkOrder(id, body, user);
    } catch (error) {
      return errorResponse(error);
    }
  },

  put: async () => null,
  del: async () => null,
};
