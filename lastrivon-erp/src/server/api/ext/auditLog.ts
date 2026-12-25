import type { ApiExtension } from "./types";
import { ok } from "@/lib/api";
import { auditLogCsvResponse, entityHistory, listAuditLog, pageParam, parseAuditFilters } from "@/server/api/auditLog";

/**
 * Round 3 · A2 auditTrail.
 *  - GET /audit-log                 audit-log read (Admin, Manager): filters user, entity, entityId, action,
 *                                   from, to, q, page; `format=csv` downloads the filtered log.
 *  - GET /audit-log/:entity/:id     any signed-in user; the handler checks read access to the record's
 *                                   module (ENTITY_MODULE) and, for row-scoped documents, the record itself.
 * The log is append-only: no POST / PUT / DELETE routes are declared (they stay 404).
 */
const ROOT = "audit-log";

export const auditLogExt: ApiExtension = {
  name: "auditLog",
  permission: (method, segments) => {
    const [a, b, c, d] = segments;
    if (a !== ROOT || method !== "GET") return undefined;
    if (!b) return { kind: "module", module: "audit-log", action: "read" };
    if (b && c && !d) return { kind: "authenticated" };
    return undefined;
  },
  get: async (req, segments, user) => {
    const [a, b, c, d] = segments;
    if (a !== ROOT) return null;
    const sp = req.nextUrl.searchParams;
    if (!b) {
      const filters = parseAuditFilters(sp);
      if (sp.get("format") === "csv") return auditLogCsvResponse(filters, user);
      return ok(await listAuditLog(filters, user));
    }
    if (b && c && !d) return ok(await entityHistory(b, c, user, { page: pageParam(sp.get("page")) }));
    return null;
  },
  post: async () => null,
  put: async () => null,
  del: async () => null,
};
