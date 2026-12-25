import { bad, ok, posInt } from "@/lib/api";
import { cancelProductionBatch, productionCancelCheck } from "../productionCancel";
import { productionCompletionInfo, productionQcStatus, recordQcDisposition } from "../productionFlow";
import type { ApiExtension } from "./types";

/**
 * Round 3 · B8a issueGates + B8b fgReceiptQc (chain-shared): production cancel (B8a); FG receipt
 * into QC hold and its disposition (B8b adds its routes here).
 *
 * Routes (everything else returns undefined / null so the built-in handlers keep their routes):
 * - POST /production/:id/cancel {reason}  — production write; COMPLETED batches need Admin / Manager
 *   (checked in the handler) and are reversed.
 * - GET  /production/:id/cancel-check     — production read; what a cancel would post and why it
 *   can't happen now (for the detail page's Cancel action).
 * B8b fgReceiptQc:
 * - GET  /production/:id/completion-info  — production read; QC gate, over-production cap, open
 *   operations and bay stock for the completion form.
 * - GET  /production/:id/qc-status        — production read; FG split (QC pending / accepted /
 *   rework / scrap), final QCs and rework room; production writers also post decided-but-unposted
 *   dispositions (pull-based).
 * - POST /quality/:id/disposition {rejectDisposition, reworkQty, scrapQty, reason} — quality write;
 *   QC_SIGNOFF and the QC's row access are checked in the handler.
 */
function batchRoute(segments: string[], action: string): boolean {
  return segments.length === 3 && segments[0] === "production" && segments[2] === action;
}
function dispositionRoute(segments: string[]): boolean {
  return segments.length === 3 && segments[0] === "quality" && segments[2] === "disposition";
}

export const productionExt: ApiExtension = {
  name: "production",
  permission: (method, segments) => {
    if (method === "POST" && batchRoute(segments, "cancel")) return { kind: "module", module: "production", action: "write" };
    if (method === "GET" && batchRoute(segments, "cancel-check")) return { kind: "module", module: "production", action: "read" };
    if (method === "GET" && (batchRoute(segments, "completion-info") || batchRoute(segments, "qc-status"))) {
      return { kind: "module", module: "production", action: "read" };
    }
    if (method === "POST" && dispositionRoute(segments)) return { kind: "module", module: "quality", action: "write" };
    return undefined;
  },
  get: async (_req, segments, user) => {
    if (batchRoute(segments, "completion-info") || batchRoute(segments, "qc-status")) {
      const batchId = posInt(segments[1]);
      if (!batchId) return bad("Production batch not found", 404);
      return ok(segments[2] === "qc-status" ? await productionQcStatus(batchId, user, { settle: true }) : await productionCompletionInfo(batchId, user));
    }
    if (!batchRoute(segments, "cancel-check")) return null;
    const id = posInt(segments[1]);
    if (!id) return bad("Production batch not found", 404);
    return ok(await productionCancelCheck(id, user));
  },
  post: async (_req, segments, body, user) => {
    if (dispositionRoute(segments)) {
      const qcId = posInt(segments[1]);
      if (!qcId) return bad("Quality check not found", 404);
      return recordQcDisposition(qcId, body, user);
    }
    if (!batchRoute(segments, "cancel")) return null;
    const id = posInt(segments[1]);
    if (!id) return bad("Production batch not found", 404);
    return cancelProductionBatch(id, body, user);
  },
  put: async () => null,
  del: async () => null,
};
