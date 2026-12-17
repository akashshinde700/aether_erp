import { NextResponse } from "next/server";
import { prisma } from "./db";
import { getSessionUser, SessionUser } from "./auth";

export function ok(data: any, status = 200) {
  return NextResponse.json(data, { status });
}
export function bad(error: string, status = 400) {
  return NextResponse.json({ error }, { status });
}

/** Wrap a handler: 401 via requireUser(), errors → 400/500 JSON. */
export async function guard(fn: (user: SessionUser) => Promise<Response>): Promise<Response> {
  const { requireUser } = await import("./auth");
  try {
    const user = await requireUser();
    return await fn(user);
  } catch (e: any) {
    if (e instanceof Response) return e as unknown as Response;
    if (e?.name === "PrismaClientKnownRequestError") return bad(e.message, 409);
    return bad(e?.message || "Request failed", 500);
  }
}

export async function audit(userEmail: string, action: string, entity: string, entityId?: number) {
  await prisma.auditLog.create({ data: { userEmail, action, entity, entityId } });
}

export function num(v: any): number {
  const n = Number(v);
  return isNaN(n) ? 0 : n;
}

export function dateOf(v: any): Date {
  return v ? new Date(v) : new Date();
}
