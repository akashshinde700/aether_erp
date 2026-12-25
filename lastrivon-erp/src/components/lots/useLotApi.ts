"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";

/**
 * JSON POST / PUT to the lots API with busy + error state. On success the server components are
 * refreshed so balances, statuses and panels show the new state; the parsed body is returned.
 */
export function useLotApi() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const send = useCallback(async <T = Record<string, unknown>>(url: string, body: unknown, method: "POST" | "PUT" = "POST"): Promise<T | null> => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(url, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: unknown };
      if (!res.ok) {
        setError(typeof data.error === "string" && data.error ? data.error : `Request failed (${res.status})`);
        return null;
      }
      router.refresh();
      return data as T;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed");
      return null;
    } finally {
      setBusy(false);
    }
  }, [router]);

  return { busy, error, setError, send };
}
