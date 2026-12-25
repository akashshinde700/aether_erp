import type { ApiExtension } from "./types";
import { errorResponse, posInt } from "@/lib/api";
import { applyRoutingPlansDates, guardCommittedSchedule } from "@/server/api/planner";

const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;

/**
 * Round 3 · A7 productionPlanner: protects a committed finite schedule from the round-2 infinite-
 * capacity re-plan. Registered immediately before routingExt; it declares no route (permission()
 * stays undefined, so routingExt's rule applies) and only answers when it refuses:
 *
 *   POST /jobcards/:id/plan-operations                 409 while the jobcard's schedule is committed
 *   POST /jobcards/:id/apply-routing (dates planned)   409 likewise (schedule false is let through)
 *
 * { force: true, reason } from an Admin or Manager releases the commitment (note + audit) and returns
 * null, so round-2 routing runs as before. When round 2 is going to refuse the call anyway (nothing
 * open to plan, a routing that cannot be applied) the commitment is kept and round 2 answers.
 */
export const plannerGuardExt: ApiExtension = {
  name: "plannerGuard",
  permission: () => undefined,
  get: async () => null,

  async post(_req, s, body, user) {
    const [a, b, c] = s;
    if (a !== "jobcards" || s.length !== 3 || !isId(b) || (c !== "plan-operations" && c !== "apply-routing")) return null;
    if (c === "apply-routing" && !applyRoutingPlansDates(body)) return null;
    try {
      return await guardCommittedSchedule(posInt(b)!, c, body, user);
    } catch (error) {
      return errorResponse(error);
    }
  },

  put: async () => null,
  del: async () => null,
};
