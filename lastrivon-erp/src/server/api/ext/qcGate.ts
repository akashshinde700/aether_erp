import type { ApiExtension } from "./types";
import { posInt } from "@/lib/api";
import { templateGateDecisionOrNull } from "@/server/api/grnFlow";

/**
 * Round 3 · B2 inwardQc: QC gate rules on POST /quality/:id/result and /quality/:id/evaluate for
 * gate checks (auto-created or staged) that carry a template. Registered before
 * qualityTemplatesExt; permission() stays undefined so the existing route rules apply
 * (rbac.ts for /result, qualityTemplatesExt for /evaluate). Sign-off (QC_SIGNOFF + operator
 * independence) runs first, the round-2 evaluation records the result, then the decision is
 * stamped and the disposition posted. Every other request returns null and falls through
 * unchanged: legacy checks, template-less gate checks (built-in handler), previews, decided checks.
 * One exception: a legacy template check that decides a gated line of a pending GRN (enforceQcGate
 * on, item qcRequired) needs the same sign-off first (403 without QC_SIGNOFF), then falls through.
 */
export const qcGateExt: ApiExtension = {
  name: "qcGate",
  permission: () => undefined,
  get: async () => null,
  async post(_req, s, body, user) {
    const [a, b, c] = s;
    if (a !== "quality" || s.length !== 3 || (c !== "result" && c !== "evaluate")) return null;
    const id = b && /^\d+$/.test(b) ? posInt(b) : null;
    if (!id) return null;
    return templateGateDecisionOrNull(id, c, body, user);
  },
  put: async () => null,
  del: async () => null,
};
