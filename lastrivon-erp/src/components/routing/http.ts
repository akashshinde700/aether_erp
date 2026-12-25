/** JSON fetch for the routing screens: returns the parsed body or throws Error(message from the API). */
export async function sendJson<T = Record<string, unknown>>(
  url: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  body?: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg = typeof data.error === "string" && data.error ? data.error : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

/** Warnings array of an API result, if any. */
export function warningsOf(data: unknown): string[] {
  if (!data || typeof data !== "object") return [];
  const w = (data as { warnings?: unknown }).warnings;
  return Array.isArray(w) ? w.filter((x): x is string => typeof x === "string") : [];
}
