/** Client fetch helper for the service-call pages: JSON in, JSON out, the API's error message on failure. */
export async function callApi<T = Record<string, unknown>>(
  url: string,
  method: "GET" | "POST" | "PUT" | "DELETE" = "POST",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof data.error === "string" && data.error ? data.error : `Request failed (${res.status})`);
  return data as T;
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong — try again");

/** Same rule as the party master: 10-digit mobile or landline with STD code; spaces, dashes and +91 allowed. */
export function looksLikePhone(raw: string): boolean {
  const digits = raw.replace(/[\s\-()]/g, "").replace(/^\+?91/, "").replace(/^0/, "");
  return /^\d{10,11}$/.test(digits);
}
