import type { ApiExtension } from "./types";

/**
 * Round 3 · B9a dispatchFulfilment routes:
 *   GET  /sales-orders/:id/fulfilment   per-line fulfilment          sales-orders read
 *   GET  /dispatch/:id/inspection       inspection split + QC        dispatch read
 *   POST /dispatch/:id/inspection       record the inspection        dispatch write (+ QC_SIGNOFF grant, DB-fresh)
 * Every other route is left to the built-in handlers (permission undefined, handlers null).
 * The handlers module is imported lazily (it pulls in the stock / journal / lots stack).
 * Every loader gets the session user (the fulfilment one through salesRowScope, for row scoping).
 */
const idOf = (s: string | undefined): number | null => {
  const v = Number(s);
  return Number.isSafeInteger(v) && v > 0 ? v : null;
};

const isFulfilment = (segments: string[]) => segments.length === 3 && segments[0] === "sales-orders" && segments[2] === "fulfilment";
const isInspection = (segments: string[]) => segments.length === 3 && segments[0] === "dispatch" && segments[2] === "inspection";

export const fulfilmentExt: ApiExtension = {
  name: "fulfilment",
  permission: (method, segments) => {
    if (method === "GET" && isFulfilment(segments)) return { kind: "module", module: "sales-orders", action: "read" };
    if (isInspection(segments)) {
      if (method === "GET") return { kind: "module", module: "dispatch", action: "read" };
      if (method === "POST") return { kind: "module", module: "dispatch", action: "write" };
    }
    return undefined;
  },
  get: async (_req, segments, user) => {
    if (isFulfilment(segments)) {
      const id = idOf(segments[1]);
      if (!id) return null;
      const { getSalesOrderFulfilmentFor } = await import("../salesRowScope");
      return getSalesOrderFulfilmentFor(id, user);
    }
    if (isInspection(segments)) {
      const id = idOf(segments[1]);
      if (!id) return null;
      const { getDispatchInspection } = await import("../fulfilment");
      return getDispatchInspection(id, user);
    }
    return null;
  },
  post: async (_req, segments, body, user) => {
    if (!isInspection(segments)) return null;
    const id = idOf(segments[1]);
    if (!id) return null;
    const { recordDispatchInspection } = await import("../fulfilment");
    return recordDispatchInspection(id, body, user);
  },
  put: async () => null,
  del: async () => null,
};
