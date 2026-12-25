import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import {
  createRequisition, getRequisition, listRequisitions, requisitionAction, updateRequisition,
} from "../requisitions";

const RESOURCE = "requisitions";
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;

/** Purchase requisitions (indents): submit, approve, reject, convert to PO, cancel. */
export const requisitionsExt: ApiExtension = {
  name: "requisitions",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return undefined;
    if (method === "GET") {
      if (!b) return read;
      if (posInt(b) && !c) return read;
      return undefined;
    }
    if (method === "POST") {
      if (!b) return write;
      if (posInt(b) && c && !d) {
        if (c === "submit" || c === "cancel") return write;
        // Round 3 · B1: the handler checks the APPROVE_INDENT grant (DB-fresh) and the self-review guard.
        if (c === "approve" || c === "reject") return read;
        if (c === "convert") return { kind: "module", module: "purchase-orders", action: "write" };
      }
      return undefined;
    }
    if (method === "PUT" && posInt(b) && !c) return write;
    return undefined;
  },

  async get(_req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return listRequisitions(user);
    const id = posInt(b);
    if (id && !c) return getRequisition(id, user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return createRequisition(body, user);
    if (c && !d) {
      const id = posInt(b);
      if (!id) return bad("Invalid requisition id");
      return requisitionAction(id, c, body, user);
    }
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid requisition id");
    return updateRequisition(id, body, user);
  },
};
