import { todayISO } from "@/lib/format";

/** Tiny JSON fetch helper for CRM client islands (same-origin API, JSON in / JSON out). */

export class CrmRequestError extends Error {
  status: number;
  data: Record<string, unknown>;
  constructor(message: string, status: number, data: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function crmRequest<T = Record<string, unknown>>(
  url: string,
  method: "GET" | "POST" | "PUT" | "DELETE" = "POST",
  body?: unknown,
): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new CrmRequestError(String(data.error || `Request failed (${res.status})`), res.status, data);
  return data as T;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : "Request failed";
}

/**
 * YYYY-MM-DD for "today + n days" in the business timezone (IST), so the server render
 * and the browser agree on form defaults.
 */
export function isoDatePlus(days: number): string {
  return todayISO(new Date(Date.now() + days * 86_400_000));
}
