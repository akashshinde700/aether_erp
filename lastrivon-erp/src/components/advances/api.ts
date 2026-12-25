/** Browser helpers for the advance screens: JSON in, JSON out, the API's error message on failure. */

export async function sendJson<T = Record<string, unknown>>(url: string, body: unknown, method: "POST" | "PUT" = "POST"): Promise<T> {
  const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || "The request failed — try again");
  return data as T;
}

export async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || "Could not load the data");
  return data as T;
}

export const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

/** Parse a typed rupee amount ("1,250.5" → 1250.5); NaN when not a number. */
export function parseAmount(v: string): number {
  const s = String(v ?? "").replace(/,/g, "").trim();
  if (!s) return 0;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : Number.NaN;
}
