import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import { createRequirement, getRequirement, listRequirements, previewRequirement, requirementAction } from "../materialRequirements";

/** Round 3 · A3 reservationsAndMr: material requirements (/material-requirements). */
const RESOURCE = "material-requirements";
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;
const ACTIONS = new Set(["reserve", "raise-indent", "cancel"]);

export const materialRequirementsExt: ApiExtension = {
  name: "materialRequirements",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return undefined;
    if (method === "GET") {
      if (!b) return read;
      if (b === "preview" && !c) return write;
      if (posInt(b) && !c) return read;
      return undefined;
    }
    if (method === "POST") {
      if (!b) return write;
      if (posInt(b) && c && ACTIONS.has(c) && !d) return write;
      return undefined;
    }
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return listRequirements(req.nextUrl.searchParams, user);
    if (b === "preview" && !c) return previewRequirement(req.nextUrl.searchParams, user);
    const id = posInt(b);
    if (id && !c) return getRequirement(id, user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return createRequirement(body, user);
    if (c && ACTIONS.has(c) && !d) {
      const id = posInt(b);
      if (!id) return bad("Invalid material requirement id");
      return requirementAction(id, c, body, user);
    }
    return null;
  },

  put: async () => null,
  del: async () => null,
};
