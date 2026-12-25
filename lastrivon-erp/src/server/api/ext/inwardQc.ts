import type { ApiExtension } from "./types";
import type { RoutePermission } from "@/server/api/rbac";
import { HttpError, posInt } from "@/lib/api";
import { cancelGrn, grnQcStatusApi, pendingQcApi, rejectionsApi, startInspectionApi } from "@/server/api/grnFlow";

const GRN_READ: RoutePermission = { kind: "module", module: "grn", action: "read" };
const GRN_WRITE: RoutePermission = { kind: "module", module: "grn", action: "write" };
const QUALITY_WRITE: RoutePermission = { kind: "module", module: "quality", action: "write" };

const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;
function requireId(v: string | undefined, label: string): number {
  const id = posInt(v);
  if (!id) throw new HttpError(`Invalid ${label} id`, 400);
  return id;
}

/**
 * Round 3 · B2 inwardQc. GRN create / accept / reject and POST /quality/:id/result stay on their
 * built-in routes (createDoc "grn", runAction) and delegate to src/server/api/grnFlow.ts.
 *
 *  GET  /grn/pending-qc              lines of pending GRNs held by inward QC (grn read)
 *  GET  /grn/rejections              rejection register; ?from&to&partyId (grn read)
 *  GET  /grn/:id/qc-status           per-line QC state, default / maximum accepted qty (grn read)
 *  POST /grn/:id/cancel {reason}     reversal-only cancel of an accepted GRN (grn write; Admin / Manager in the handler)
 *  POST /quality/:id/start-inspection  mark a pending QC as under inspection (quality write + row access)
 */
export const inwardQcExt: ApiExtension = {
  name: "inwardQc",

  permission(method, s) {
    const [a, b, c] = s;
    if (a === "grn") {
      if (method === "GET" && s.length === 2 && (b === "pending-qc" || b === "rejections")) return GRN_READ;
      if (method === "GET" && s.length === 3 && isId(b) && c === "qc-status") return GRN_READ;
      if (method === "POST" && s.length === 3 && isId(b) && c === "cancel") return GRN_WRITE;
      return undefined;
    }
    if (a === "quality" && method === "POST" && s.length === 3 && isId(b) && c === "start-inspection") return QUALITY_WRITE;
    return undefined;
  },

  async get(req, s) {
    const [a, b, c] = s;
    if (a !== "grn") return null;
    if (s.length === 2 && b === "pending-qc") return pendingQcApi();
    if (s.length === 2 && b === "rejections") return rejectionsApi(req.nextUrl.searchParams);
    if (s.length === 3 && isId(b) && c === "qc-status") return grnQcStatusApi(requireId(b, "GRN"));
    return null;
  },

  async post(_req, s, body, user) {
    const [a, b, c] = s;
    if (a === "grn" && s.length === 3 && isId(b) && c === "cancel") return cancelGrn(requireId(b, "GRN"), body, user);
    if (a === "quality" && s.length === 3 && isId(b) && c === "start-inspection") return startInspectionApi(requireId(b, "quality check"), user);
    return null;
  },

  put: async () => null,
  del: async () => null,
};
