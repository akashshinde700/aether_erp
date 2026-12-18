import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import { prisma, type DbClient } from "./db";
import { businessDay } from "./format";
import type { SessionUser } from "./auth";

export class HttpError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function ok(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status });
}

export function bad(error: string, status = 400): NextResponse {
  return NextResponse.json({ error }, { status });
}

/** Map an unexpected/domain error to a sanitized JSON response without leaking internals. */
export function errorResponse(err: unknown): Response {
  if (err instanceof Response) return err;
  if (err instanceof HttpError) return bad(err.message, err.status);
  if (err instanceof ZodError) {
    const first = err.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    return bad(first ? `${where}${first.message}` : "Invalid request payload", 400);
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError || isPrismaKnownLike(err)) {
    const code = (err as { code?: string }).code;
    if (code === "P2002") return bad("A record with that unique value already exists", 409);
    if (code === "P2003") return bad("Referenced record does not exist or is still in use", 409);
    if (code === "P2025") return bad("Record not found", 404);
    if (code === "P2000") return bad("Provided value is too long", 400);
    return bad("Database constraint error", 409);
  }
  if (err instanceof Prisma.PrismaClientValidationError) {
    return bad("Invalid field value in request", 400);
  }
  console.error("[api] unhandled error:", err);
  return bad("Request failed", 500);
}

function isPrismaKnownLike(err: unknown): err is { name: string; code?: string } {
  return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "PrismaClientKnownRequestError";
}

/** Wrap a handler: authenticates via requireUser(), maps domain/DB errors to safe JSON. */
export async function guard(fn: (user: SessionUser) => Promise<Response>): Promise<Response> {
  const { requireUser } = await import("./auth");
  try {
    const user = await requireUser();
    return await fn(user);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function audit(
  userEmail: string,
  action: string,
  entity: string,
  entityId?: number,
  db: DbClient = prisma,
): Promise<void> {
  await db.auditLog.create({ data: { userEmail, action, entity, entityId } });
}

export function num(v: unknown): number {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function posInt(v: unknown): number | null {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function dateOf(v: unknown): Date {
  if (v === null || v === undefined || v === "") return businessDay();
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new HttpError("Invalid date value", 400);
    return v;
  }
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new HttpError("Invalid date value", 400);
  return d;
}

export function optionalDate(v: unknown): Date | null {
  if (v === null || v === undefined || v === "") return null;
  return dateOf(v);
}

export function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function optionalStr(v: unknown): string | null {
  const s = str(v);
  return s ? s : null;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Defense-in-depth CSRF check for state-changing API requests (POST/PUT/DELETE/PATCH).
 * Rejects `Sec-Fetch-Site: cross-site` and cross-origin/null `Origin` headers.
 * Requests without `Origin` (non-browser API/CLI callers) remain allowed because
 * browsers always attach `Origin` on cross-site and same-origin state-changing requests
 * and the session cookie is `SameSite=Lax`.
 */
export function checkSameOrigin(req: Request): Response | null {
  const fetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return bad("Cross-site request rejected", 403);
  }
  const originHeader = req.headers.get("origin")?.trim();
  if (!originHeader) return null;
  if (originHeader === "null") {
    return bad("Cross-site request rejected", 403);
  }
  let origin: string;
  try {
    origin = new URL(originHeader).origin;
  } catch {
    return bad("Invalid Origin header", 403);
  }

  const allowed = new Set<string>();
  const configured = process.env.APP_ORIGIN?.trim();
  if (configured) {
    try {
      allowed.add(new URL(configured).origin);
    } catch {
      /* ignore malformed APP_ORIGIN */
    }
  }
  try {
    const reqUrl = new URL(req.url);
    allowed.add(reqUrl.origin);
    const fwdHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
    const host = fwdHost || req.headers.get("host")?.trim();
    const fwdProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    const proto = fwdProto === "http" || fwdProto === "https" ? fwdProto : reqUrl.protocol.replace(":", "");
    if (host && (proto === "http" || proto === "https")) {
      allowed.add(new URL(`${proto}://${host}`).origin);
    }
  } catch {
    /* ignore malformed URL/Host */
  }

  if (!allowed.has(origin)) {
    return bad("Cross-site request rejected", 403);
  }
  return null;
}
