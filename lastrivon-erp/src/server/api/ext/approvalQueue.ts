import { z } from "zod";
import { errorResponse, ok } from "@/lib/api";
import type { ApiExtension } from "./types";
import { approvalCounts, approvalQueue, parseApprovalKinds } from "../approvalQueue";

const RESOURCE = "approval-queue";
const read = { kind: "module", module: "approvals", action: "read" } as const;

/** Query of GET /approval-queue: optional ?kind= (kind names or tab slugs, comma separated) and ?take=. */
const querySchema = z.object({
  kind: z.string().max(400).optional(),
  take: z.coerce.number().int().min(1).max(500).optional(),
});

/**
 * Round 3 · C6 approvalsInbox: the approvals inbox. Read only — the decisions go to the endpoints of
 * the owning modules (each item carries them).
 *
 *   GET /approval-queue          approvals read — the items the caller can decide now, one section per
 *                                kind they hold the right for: { generatedAt, total, counts, rights,
 *                                poLimit?, sections[] } (?kind=purchase-orders,boms … ?take=1-500)
 *   GET /approval-queue/counts   approvals read — per-kind counts only (the action centre badge)
 */
export const approvalQueueExt: ApiExtension = {
  name: "approvalQueue",

  permission(method, segments) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || method !== "GET" || c !== undefined) return undefined;
    if (b === undefined || b === "counts") return read;
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || c !== undefined || (b !== undefined && b !== "counts")) return null;
    try {
      const params = Object.fromEntries(req.nextUrl.searchParams.entries());
      const parsed = querySchema.safeParse({ kind: params.kind || undefined, take: params.take || undefined });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return Response.json({ error: `${issue?.path.join(".") || "query"}: ${issue?.message ?? "invalid"}` }, { status: 422 });
      }
      const kinds = parseApprovalKinds(parsed.data.kind);
      if (b === "counts") return ok(await approvalCounts(user, undefined, { kinds }));
      return ok(await approvalQueue(user, undefined, { kinds, take: parsed.data.take }));
    } catch (error) {
      return errorResponse(error);
    }
  },
};
