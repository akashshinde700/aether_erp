import type { ApiExtension } from "./types";
import { bad, ok, posInt } from "@/lib/api";
import { IFSC_REGEX, checkGstin } from "@/lib/partyMaster";
import { partiesUsingGstin } from "@/server/api/parties";
import { createItem, updateItem } from "@/server/api/items";

/** Public bank-branch details for an IFSC code (RBI directory via ifsc.razorpay.com). */
export type IfscInfo = {
  ifsc: string;
  bank: string;
  branch: string;
  city: string;
  district: string;
  state: string;
  address: string;
  micr: string;
};

const IFSC_TTL_MS = 24 * 60 * 60 * 1000;
const IFSC_MISS_TTL_MS = 60 * 60 * 1000;
const IFSC_TIMEOUT_MS = 6000;
const IFSC_CACHE_MAX = 500;
const ifscCache = new Map<string, { at: number; data: IfscInfo | null }>();

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function remember(ifsc: string, data: IfscInfo | null) {
  if (ifscCache.size >= IFSC_CACHE_MAX) {
    const oldest = ifscCache.keys().next().value;
    if (oldest !== undefined) ifscCache.delete(oldest);
  }
  ifscCache.set(ifsc, { at: Date.now(), data });
}

/** Test hook: forget cached lookups. */
export function clearIfscCache(): void {
  ifscCache.clear();
}

/**
 * Look up an IFSC code. Only the IFSC itself (public bank-branch information) leaves the
 * server; no party, user or account data is sent. Results are cached in memory.
 */
export async function lookupIfsc(rawCode: string): Promise<Response> {
  const ifsc = rawCode.trim().toUpperCase();
  if (!IFSC_REGEX.test(ifsc)) {
    return bad("IFSC must be 11 characters: 4 letters, 0, then 6 letters/digits (e.g. SNHG0001234)", 422);
  }
  const cached = ifscCache.get(ifsc);
  if (cached && Date.now() - cached.at < (cached.data ? IFSC_TTL_MS : IFSC_MISS_TTL_MS)) {
    return cached.data ? ok(cached.data) : bad(`IFSC ${ifsc} was not found in the bank directory`, 404);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IFSC_TIMEOUT_MS);
  try {
    const res = await fetch(`https://ifsc.razorpay.com/${encodeURIComponent(ifsc)}`, {
      signal: controller.signal,
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (res.status === 404) {
      remember(ifsc, null);
      return bad(`IFSC ${ifsc} was not found in the bank directory`, 404);
    }
    if (!res.ok) return bad("The bank lookup service is unavailable right now — enter the bank name and branch yourself", 502);
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || !text(raw.BANK)) return bad("The bank lookup service returned an unexpected answer — enter the bank name and branch yourself", 502);
    const data: IfscInfo = {
      ifsc,
      bank: text(raw.BANK),
      branch: text(raw.BRANCH),
      city: text(raw.CITY),
      district: text(raw.DISTRICT),
      state: text(raw.STATE),
      address: text(raw.ADDRESS),
      micr: text(raw.MICR),
    };
    remember(ifsc, data);
    return ok(data);
  } catch {
    return bad("The bank lookup timed out — enter the bank name and branch yourself", 502);
  } finally {
    clearTimeout(timer);
  }
}

/** Party and item master endpoints (IFSC lookup, duplicate-GSTIN check, extended item master). */
export const mastersExt: ApiExtension = {
  name: "masters",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (method === "GET" && a === "parties" && b === "check-gstin" && !c) {
      return { kind: "module", module: "parties", action: "write" };
    }
    if (method === "GET" && a === "lookup" && b === "ifsc" && c && !d) {
      return { kind: "module", module: "parties", action: "write" };
    }
    if (method === "POST" && a === "items" && !b) return { kind: "module", module: "items", action: "write" };
    if (method === "PUT" && a === "items" && b && !c) return { kind: "module", module: "items", action: "write" };
    return undefined;
  },

  async get(req, segments) {
    const [a, b, c, d] = segments;
    if (a === "parties" && b === "check-gstin" && !c) {
      const gstin = (req.nextUrl.searchParams.get("gstin") ?? "").trim().toUpperCase();
      const excludeId = posInt(req.nextUrl.searchParams.get("excludeId"));
      const format = gstin ? checkGstin(gstin, true) : null;
      const parties = gstin ? await partiesUsingGstin(gstin, excludeId) : [];
      return ok({
        gstin,
        valid: format?.ok ?? false,
        error: format && !format.ok ? format.error : null,
        stateCode: format?.ok ? format.stateCode : null,
        pan: format?.ok ? format.pan : null,
        parties,
      });
    }
    if (a === "lookup" && b === "ifsc" && c && !d) return lookupIfsc(c);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b] = segments;
    if (a === "items" && !b) return createItem(body, user);
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a === "items" && b && !c) return updateItem(b, body, user);
    return null;
  },
};
