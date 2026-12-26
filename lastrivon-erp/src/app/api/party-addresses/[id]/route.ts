import type { NextRequest } from "next/server";
import { bad, checkSameOrigin, guard, isRecord, posInt } from "@/lib/api";
import { deactivatePartyAddress, updatePartyAddress } from "@/server/api/partyAddresses";

// Round 6: PATCH edits an address (isDefault: true makes it the party's one default); DELETE deactivates it.

type Ctx = { params: Promise<{ id: string }> };

export async function PATCH(req: NextRequest, { params }: Ctx): Promise<Response> {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  const id = posInt((await params).id);
  if (!id) return bad("Invalid address id");
  const raw: unknown = await req.json().catch(() => ({}));
  return guard((user) => updatePartyAddress(id, isRecord(raw) ? raw : {}, user));
}

export async function DELETE(req: NextRequest, { params }: Ctx): Promise<Response> {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  const id = posInt((await params).id);
  if (!id) return bad("Invalid address id");
  return guard((user) => deactivatePartyAddress(id, user));
}
