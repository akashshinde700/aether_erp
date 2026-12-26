import type { NextRequest } from "next/server";
import { HttpError, bad, ok, posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { businessDay } from "@/lib/format";
import { isAllocRefType } from "@/lib/lots";
import type { ApiExtension } from "./types";
import {
  allocateLots, allocationView, deallocateLots, expireDueLots, isLotAction, listLots, listMovements, listSerials, lotAction,
  lotCandidates, lotDetail, lotOverview, lotReconciliation, openingLots, pendingLotWork, produceLots, receiveLots,
  serialDetail, traceLookup, trackingSettings, updateLot, updateTracking,
} from "../lots";

/*
 * Lot and serial traceability API (module "lots"):
 *   GET  /lots · /lots/:id · /lots/overview · /lots/pending · /lots/trace · /lots/allocation · /lots/candidates
 *        /lots/reconciliation · /lots/settings · /serials · /serials/:id · /lot-movements
 *   POST /lots/receive (GRN line) · /lots/produce (batch genealogy) · /lots/allocate · /lots/deallocate
 *        /lots/opening · /lots/expire-due · /lots/:id/{release|reject|hold|unhold|adjust|transfer|void}
 *   PUT  /lots/:id · /lots/settings/:itemId
 * Receive / produce / allocate / deallocate also need write access to the source document's module,
 * and settings need items write; the handlers check that (the route rule below is lots read/write).
 */

const read = { kind: "module", module: "lots", action: "read" } as const;
const write = { kind: "module", module: "lots", action: "write" } as const;
const GET_NAMED = new Set(["overview", "pending", "trace", "allocation", "candidates", "reconciliation", "settings"]);
const POST_NAMED = new Set(["receive", "produce", "allocate", "deallocate", "opening", "expire-due"]);

function param(req: NextRequest, key: string): string | null {
  const v = req.nextUrl.searchParams.get(key);
  return v && v.trim() ? v.trim().slice(0, 120) : null;
}
const paramId = (req: NextRequest, key: string) => posInt(param(req, key));

function dayParam(req: NextRequest, key: string): Date {
  const v = param(req, key);
  if (!v) return businessDay();
  const m = /^(\d{4}-\d{2}-\d{2})$/.exec(v);
  if (!m) throw new HttpError(`Invalid ${key}`, 422);
  return new Date(`${m[1]}T00:00:00.000Z`);
}

export const lotsExt: ApiExtension = {
  name: "lots",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a === "lots") {
      if (method === "GET") {
        if (!b) return read;
        if (!c && (GET_NAMED.has(b) || posInt(b))) return read;
        return undefined;
      }
      if (method === "POST") {
        if (b && !c && POST_NAMED.has(b)) return write;
        if (posInt(b) && c && !d && isLotAction(c)) return write;
        return undefined;
      }
      if (method === "PUT") {
        if (posInt(b) && !c) return write;
        if (b === "settings" && posInt(c) && !d) return write;
      }
      return undefined;
    }
    if (a === "serials" && method === "GET" && (!b || (posInt(b) && !c))) return read;
    if (a === "lot-movements" && method === "GET" && !b) return read;
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a === "serials") {
      if (!b) {
        return ok(await listSerials({
          status: param(req, "status"), itemId: paramId(req, "itemId"), lotId: paramId(req, "lotId"), q: param(req, "q"),
          warranty: param(req, "warranty"),
        }));
      }
      const id = posInt(b);
      if (!id || c) return null;
      const detail = await serialDetail(id);
      return detail ? ok(detail) : bad("Serial number not found", 404);
    }
    if (a === "lot-movements" && !b) {
      return ok(await listMovements({
        lotId: paramId(req, "lotId"), serialId: paramId(req, "serialId"), itemId: paramId(req, "itemId"),
        refType: param(req, "refType"), refId: paramId(req, "refId"), warehouseId: paramId(req, "warehouseId"),
        take: paramId(req, "take"),
      }));
    }
    if (a !== "lots" || c) return null;
    if (!b) {
      return ok(await listLots({
        status: param(req, "status"), itemId: paramId(req, "itemId"), warehouseId: paramId(req, "warehouseId"),
        expiry: param(req, "expiry"), q: param(req, "q"), source: param(req, "source"), withStock: param(req, "withStock") === "1",
      }));
    }
    switch (b) {
      case "overview": return ok(await lotOverview());
      case "pending": return ok(await pendingLotWork(user));
      case "reconciliation": return ok(await lotReconciliation());
      case "settings": return ok(await trackingSettings());
      case "trace":
        return ok(await traceLookup({
          q: param(req, "q"), lot: param(req, "lot"), serial: param(req, "serial"), item: param(req, "item"),
          lotId: paramId(req, "lotId"), serialId: paramId(req, "serialId"), role: user.role, user,
        }));
      case "allocation": {
        const refType = param(req, "refType");
        const refId = paramId(req, "refId");
        if (!isAllocRefType(refType) || !refId) return bad("Give refType (ISSUE_SLIP, DISPATCH, DLC or SERVICE) and refId", 422);
        return ok(await allocationView(refType, refId, user));
      }
      case "candidates": {
        const itemId = paramId(req, "itemId");
        const warehouseId = paramId(req, "warehouseId");
        if (!itemId || !warehouseId) return bad("Give itemId and warehouseId", 422);
        return ok(await lotCandidates(prisma, itemId, warehouseId, dayParam(req, "date")));
      }
      default: {
        const id = posInt(b);
        if (!id) return null;
        const detail = await lotDetail(id);
        if (!detail) return bad("Lot not found", 404);
        const { userName: _fn, ...rest } = detail;
        void _fn;
        return ok(rest);
      }
    }
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== "lots" || !b || d) return null;
    if (!c) {
      switch (b) {
        case "receive": return receiveLots(body, user);
        case "produce": return produceLots(body, user);
        case "allocate": return allocateLots(body, user);
        case "deallocate": return deallocateLots(body, user);
        case "opening": return openingLots(body, user);
        case "expire-due": return expireDueLots(user);
        default: return null;
      }
    }
    const id = posInt(b);
    if (!id || !isLotAction(c)) return null;
    return lotAction(id, c, body, user);
  },

  async put(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== "lots" || d) return null;
    if (b === "settings") {
      const itemId = posInt(c);
      return itemId ? updateTracking(itemId, body, user) : null;
    }
    const id = posInt(b);
    if (!id || c) return null;
    return updateLot(id, body, user);
  },
};
