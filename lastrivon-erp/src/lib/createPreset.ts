/**
 * One-shot "create with these values" hand-off between screens (client only).
 *
 * The source screen calls `setCreatePreset("/purchase-orders/new", {...})` and navigates; the create
 * form calls `takeCreatePreset("/purchase-orders/new")` once on mount, which returns the data and
 * clears it, so a reload or a later visit starts blank. Stored in sessionStorage under
 * `erp:create-preset` (one preset at a time, per browser tab); presets older than `maxAgeMs`
 * (default 10 minutes) are discarded. Every call is a safe no-op on the server or when storage is
 * unavailable.
 */

export const CREATE_PRESET_KEY = "erp:create-preset";

const DEFAULT_MAX_AGE_MS = 10 * 60_000;

type StoredPreset = { path: string; data: unknown; at: number };

/** "/purchase-orders/new/?x=1#y" → "/purchase-orders/new". */
function normalizePath(path: string): string {
  const bare = String(path ?? "").split(/[?#]/)[0].trim();
  const trimmed = bare.length > 1 ? bare.replace(/\/+$/, "") : bare;
  return trimmed || "/";
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/** Remember `data` for the next `takeCreatePreset(path)` (replaces any earlier preset). */
export function setCreatePreset(path: string, data: Record<string, unknown>): void {
  const s = storage();
  if (!s) return;
  try {
    const value: StoredPreset = { path: normalizePath(path), data, at: Date.now() };
    s.setItem(CREATE_PRESET_KEY, JSON.stringify(value));
  } catch {
    /* quota / serialisation problems: the form simply opens blank */
  }
}

/**
 * The preset left for `path`, removed on read; null when there is none, it is for another path
 * (left in place), or it is older than `maxAgeMs` (discarded).
 */
export function takeCreatePreset<T extends Record<string, unknown> = Record<string, unknown>>(
  path: string,
  maxAgeMs: number = DEFAULT_MAX_AGE_MS,
): T | null {
  const s = storage();
  if (!s) return null;
  try {
    const raw = s.getItem(CREATE_PRESET_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as Partial<StoredPreset> | null;
    if (!stored || typeof stored !== "object" || typeof stored.path !== "string" || typeof stored.at !== "number") {
      s.removeItem(CREATE_PRESET_KEY);
      return null;
    }
    if (Date.now() - stored.at > maxAgeMs) {
      s.removeItem(CREATE_PRESET_KEY);
      return null;
    }
    if (stored.path !== normalizePath(path)) return null;
    s.removeItem(CREATE_PRESET_KEY);
    return stored.data && typeof stored.data === "object" ? (stored.data as T) : null;
  } catch {
    return null;
  }
}

/** Drop any pending preset (e.g. when the user cancels the hand-off). */
export function clearCreatePreset(): void {
  try {
    storage()?.removeItem(CREATE_PRESET_KEY);
  } catch {
    /* ignore */
  }
}
