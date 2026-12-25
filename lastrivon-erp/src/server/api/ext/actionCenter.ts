import type { ApiExtension } from "./types";
import { getActionCenter } from "../actionCenter";

const RESOURCE = "action-center";

/**
 * Round 3 · C9 actionCenter: the prioritised "needs attention" list.
 *
 *   GET /action-center   any signed-in user. Returns only the sections whose module the caller can
 *                        read (row-scoped like their own lists): { generatedAt, asOf, total, counts,
 *                        sections[], items[], receivables, payables }.
 *                        ?section=<keys or slugs, comma separated> (422 on an unknown one)
 *                        ?take=1-50 items per section (default 10) · ?lists=0 skips the top lists
 *
 * Read only: no POST / PUT / DELETE routes (they stay undeclared, so the router answers 404).
 */
export const actionCenterExt: ApiExtension = {
  name: "actionCenter",

  permission(method, segments) {
    if (segments[0] !== RESOURCE || segments.length !== 1 || method !== "GET") return undefined;
    return { kind: "authenticated" };
  },

  async get(req, segments, user) {
    if (segments[0] !== RESOURCE || segments.length !== 1) return null;
    return getActionCenter(req.nextUrl.searchParams, user);
  },
};
