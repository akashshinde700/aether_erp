import type { NextRequest } from "next/server";
import type { ApiExtension } from "./types";
import type { SessionUser } from "@/lib/auth";
import { bad, errorResponse, ok, posInt } from "@/lib/api";
import { operationEntriesView, recordOperationEntry, reverseOperationEntry } from "@/server/api/operationEntries";

/**
 * Round 3 · B7 opExecution: production entries on a jobcard operation.
 *
 * - POST /jobcard-operations/:id/entries {qtyGood, qtyRejected, qtyRework, reworkCleared?, hours
 *   (0-720), machineId?, operatorId?, date?, remarks?, overrideReason?, complete?}
 *   Route rule: jobcardFlow write (the same rule as the operation status and operator-task routes,
 *   so an assigned operator can book their own output); the handler applies the jobcard row scope
 *   and the round-1 operation scoping (Department Head: own department; Project Engineer: own
 *   jobcards; operator: assigned jobcard or own task).
 * - POST /jobcard-operations/:id/entries/:entryId/reverse {reason}: a reversing entry (negative
 *   quantities and hours) for a booking made by mistake. Route rule: jobcardFlow write; the handler
 *   allows Admin / Manager only, inside the jobcard row scope.
 * - GET /jobcard-operations/:id/entries: the operation summary (ref, qtyIn, cap, totals, sequence
 *   lock, inspection), its entries and the form options. Route rule: jobcards read + row scope.
 *
 * Every other route returns undefined / null so the central rules and the built-ins keep them.
 */
function isEntriesRoute(segments: string[]): boolean {
  const [a, b, c, d] = segments;
  return a === "jobcard-operations" && Boolean(b) && c === "entries" && d === undefined;
}

function isReverseRoute(segments: string[]): boolean {
  const [a, b, c, d, e, f] = segments;
  return a === "jobcard-operations" && Boolean(b) && c === "entries" && Boolean(d) && e === "reverse" && f === undefined;
}

export const operationEntriesExt: ApiExtension = {
  name: "operationEntries",

  permission(method, segments) {
    if (isReverseRoute(segments)) return method === "POST" ? { kind: "module", module: "jobcardFlow", action: "write" } : undefined;
    if (!isEntriesRoute(segments)) return undefined;
    if (method === "POST") return { kind: "module", module: "jobcardFlow", action: "write" };
    if (method === "GET") return { kind: "module", module: "jobcards", action: "read" };
    return undefined;
  },

  async get(_req: NextRequest, segments: string[], user: SessionUser) {
    if (!isEntriesRoute(segments)) return null;
    try {
      const id = posInt(segments[1]);
      if (!id) return bad("Invalid operation id");
      return ok(await operationEntriesView(id, user));
    } catch (error) {
      return errorResponse(error);
    }
  },

  async post(_req: NextRequest, segments: string[], body: Record<string, unknown>, user: SessionUser) {
    if (isReverseRoute(segments)) {
      try {
        const id = posInt(segments[1]);
        const entryId = posInt(segments[3]);
        if (!id || !entryId) return bad("Invalid operation or entry id");
        return await reverseOperationEntry(id, entryId, body, user);
      } catch (error) {
        return errorResponse(error);
      }
    }
    if (!isEntriesRoute(segments)) return null;
    try {
      const id = posInt(segments[1]);
      if (!id) return bad("Invalid operation id");
      return await recordOperationEntry(id, body, user);
    } catch (error) {
      return errorResponse(error);
    }
  },

  put: async () => null,
  del: async () => null,
};
