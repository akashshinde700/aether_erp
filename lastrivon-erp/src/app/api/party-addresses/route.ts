import type { NextRequest } from "next/server";
import { checkSameOrigin, guard, isRecord } from "@/lib/api";
import { createPartyAddress, listPartyAddresses } from "@/server/api/partyAddresses";

// Round 6: party ship-to addresses. GET ?partyId=[&all=1] → { addresses }, POST creates one.
// Same-origin check, session and the parties permission (read / write) on every call.

export async function GET(req: NextRequest): Promise<Response> {
  return guard((user) => listPartyAddresses(req.nextUrl.searchParams, user));
}

export async function POST(req: NextRequest): Promise<Response> {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  const raw: unknown = await req.json().catch(() => ({}));
  return guard((user) => createPartyAddress(isRecord(raw) ? raw : {}, user));
}
