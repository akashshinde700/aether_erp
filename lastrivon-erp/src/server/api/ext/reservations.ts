import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import { createReservation, getReservation, listReservations, releaseReservation, stockAvailability } from "../reservations";

/**
 * Round 3 · A3 reservationsAndMr: stock reservations (/stock-reservations) and the
 * availability-to-promise screen (/stock/availability). Only these exact routes are claimed;
 * everything else under /stock stays with the built-in rules.
 */
const RESOURCE = "stock-reservations";
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;
const stockRead = { kind: "module", module: "stock", action: "read" } as const;

export const reservationsExt: ApiExtension = {
  name: "reservations",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a === "stock" && b === "availability" && !c) return method === "GET" ? stockRead : undefined;
    if (a !== RESOURCE) return undefined;
    if (method === "GET") {
      if (!b) return read;
      if (posInt(b) && !c) return read;
      return undefined;
    }
    if (method === "POST") {
      if (!b) return write;
      if (posInt(b) && c === "release" && !d) return write;
      return undefined;
    }
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a === "stock" && b === "availability" && !c) return stockAvailability(req.nextUrl.searchParams, user);
    if (a !== RESOURCE) return null;
    if (!b) return listReservations(req.nextUrl.searchParams, user);
    const id = posInt(b);
    if (id && !c) return getReservation(id, user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return createReservation(body, user);
    if (c === "release" && !d) {
      const id = posInt(b);
      if (!id) return bad("Invalid reservation id");
      return releaseReservation(id, body, user);
    }
    return null;
  },

  put: async () => null,
  del: async () => null,
};
