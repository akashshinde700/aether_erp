import { bad, ok, posInt } from "@/lib/api";
import type { RoleName } from "@/lib/permissions";
import {
  applyPersona,
  controlsView,
  createWarehouse,
  deleteUserGrant,
  listUserGrants,
  updateControls,
  updateWarehouse,
  upsertUserGrant,
} from "@/server/api/controls";
import type { ApiExtension } from "./types";

/**
 * Internal logins. GET /controls is "every signed-in user" in the plan, but vendor-portal logins are
 * external suppliers: the three-way-match tolerance, the PO approval limit and the books-lock reason
 * are not theirs to read, and no vendor screen needs the controls.
 */
const INTERNAL_ROLES: RoleName[] = ["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR"];

/**
 * Round 3 · A1 controlsAdmin.
 *
 *  GET    /controls               every internal user (not vendor logins); bank account number only for ADMIN
 *  PUT    /controls               ADMIN
 *  GET    /user-grants            ADMIN, MANAGER
 *  POST   /user-grants            ADMIN   {userId, grant, limitAmount?}
 *  POST   /user-grants/persona    ADMIN   {userId, persona, limitAmount?}
 *  DELETE /user-grants/:id        ADMIN
 *  POST   /warehouses             warehouses write (served here ahead of the built-in create)
 *  PUT    /warehouses/:id         warehouses write (served here; masters.ts has no warehouse update)
 */
export const controlsExt: ApiExtension = {
  name: "controls",

  permission(method, segments) {
    const [a, b, c] = segments;
    if (a === "controls" && !b) {
      if (method === "GET") return { kind: "roles", roles: INTERNAL_ROLES, label: "read the workflow controls" };
      if (method === "PUT") return { kind: "roles", roles: ["ADMIN"], label: "change the workflow controls" };
      return undefined;
    }
    if (a === "user-grants") {
      if (!b && method === "GET") return { kind: "roles", roles: ["ADMIN", "MANAGER"], label: "view approval rights" };
      if (!b && method === "POST") return { kind: "roles", roles: ["ADMIN"], label: "grant approval rights" };
      if (b === "persona" && !c && method === "POST") return { kind: "roles", roles: ["ADMIN"], label: "apply approval personas" };
      if (b && b !== "persona" && !c && method === "DELETE") return { kind: "roles", roles: ["ADMIN"], label: "revoke approval rights" };
      return undefined;
    }
    if (a === "warehouses") {
      if (method === "POST" && !b) return { kind: "module", module: "warehouses", action: "write" };
      if (method === "PUT" && b && !c) return { kind: "module", module: "warehouses", action: "write" };
    }
    return undefined;
  },

  async get(_req, segments, user) {
    const [a, b] = segments;
    if (a === "controls" && !b) {
      if (!INTERNAL_ROLES.includes(user.role)) return bad("Vendor logins cannot read the workflow controls", 403);
      return ok(await controlsView(user));
    }
    if (a === "user-grants" && !b) return listUserGrants(user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a === "user-grants" && !b) return upsertUserGrant(body, user);
    if (a === "user-grants" && b === "persona" && !c) return applyPersona(body, user);
    if (a === "warehouses" && !b) return createWarehouse(body, user);
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a === "controls" && !b) return updateControls(body, user);
    if (a === "warehouses" && b && !c) {
      const id = posInt(b);
      if (!id) return bad("Invalid warehouse id");
      return updateWarehouse(id, body, user);
    }
    return null;
  },

  async del(_req, segments, user) {
    const [a, b, c] = segments;
    if (a === "user-grants" && b && b !== "persona" && !c) {
      const id = posInt(b);
      if (!id) return bad("Invalid approval right id");
      return deleteUserGrant(id, user);
    }
    return null;
  },
};
