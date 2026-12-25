/**
 * Audit-trail helpers shared by the API (audit() details) and the history UI.
 * Pure and client-safe: no Prisma, no server imports.
 *
 * - `diffFields(before, after, keys)` → `{ field: { from, to } }` for the keys whose value changed.
 * - `auditDetailsText(details)` → the JSON text audit() stores in AuditLog.details (at most
 *   AUDIT_DETAILS_MAX characters; longer payloads become a valid JSON preview wrapper).
 * - `parseAuditDetails(text)` → the stored text back as a value (tolerant of legacy plain text).
 */

/** Longest AuditLog.details text stored, in characters (UTF-16 code units). */
export const AUDIT_DETAILS_MAX = 8000;

export type FieldChange = { from: unknown; to: unknown };
export type FieldDiff = Record<string, FieldChange>;

/** Stored instead of the details when their JSON is longer than AUDIT_DETAILS_MAX. */
export type TruncatedAuditDetails = { truncated: true; length: number; preview: string };

function isDecimalLike(v: object): v is { toNumber(): number } {
  const d = v as { toNumber?: unknown; toFixed?: unknown };
  return typeof d.toNumber === "function" && typeof d.toFixed === "function";
}

/**
 * A JSON-friendly form of a column value: Date → ISO string (invalid → null), Prisma Decimal
 * (duck-typed, so this module stays client-safe) → number, bigint → number when safe else string,
 * undefined / functions / symbols → null. Arrays and plain objects are normalised recursively;
 * a reference back to an enclosing object becomes "[Circular]".
 */
export function normalizeAuditValue(v: unknown): unknown {
  return normalize(v, new Set<object>());
}

function normalize(v: unknown, path: Set<object>): unknown {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "function" || typeof v === "symbol") return null;
  if (typeof v === "object") {
    if (isDecimalLike(v)) {
      const n = v.toNumber();
      return Number.isFinite(n) ? n : null;
    }
    if (path.has(v)) return "[Circular]";
    path.add(v);
    try {
      if (Array.isArray(v)) return v.map((x) => normalize(x, path));
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = normalize(x, path);
      return out;
    } finally {
      path.delete(v);
    }
  }
  return v;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The changed fields between two versions of a record, limited to `keys`.
 * Values are normalised first (so a Decimal 5 equals the number 5 and two equal Dates are equal).
 * A key whose `after` value is `undefined` was not part of the update and is skipped; a missing
 * `before` (create) reads every key as `from: null`. Returns `{}` when nothing changed.
 */
export function diffFields(
  before: object | null | undefined,
  after: object | null | undefined,
  keys: readonly string[],
): FieldDiff {
  const b = (before ?? {}) as Record<string, unknown>;
  const a = (after ?? {}) as Record<string, unknown>;
  const out: FieldDiff = {};
  for (const key of keys) {
    if (a[key] === undefined) continue;
    const from = normalizeAuditValue(b[key]);
    const to = normalizeAuditValue(a[key]);
    if (!sameValue(from, to)) out[key] = { from, to };
  }
  return out;
}

/** True when the diff holds at least one changed field. */
export function hasChanges(diff: FieldDiff | null | undefined): boolean {
  return !!diff && Object.keys(diff).length > 0;
}

function safeStringify(value: unknown): string | null {
  try {
    const text = JSON.stringify(normalizeAuditValue(value));
    return text === undefined ? null : text;
  } catch {
    // Unserialisable details (a throwing getter, …) never break the audited action.
    let preview = "";
    try {
      preview = String(value).slice(0, 200);
    } catch {
      /* ignore */
    }
    return JSON.stringify({ unserializable: true, preview });
  }
}

/**
 * The text audit() stores in AuditLog.details: `JSON.stringify` of the normalised details, or null
 * when there are none. Text longer than `max` is replaced by the valid JSON wrapper
 * `{"truncated":true,"length":<original length>,"preview":"<leading text>"}`, itself at most `max`.
 */
export function auditDetailsText(details: unknown, max: number = AUDIT_DETAILS_MAX): string | null {
  if (details === undefined || details === null) return null;
  const text = safeStringify(details);
  if (text === null) return null;
  if (text.length <= max) return text;
  let n = Math.max(0, max - 64);
  for (;;) {
    // Never split a surrogate pair.
    if (n > 0 && /[\uD800-\uDBFF]/.test(text.charAt(n - 1))) n -= 1;
    const wrapped = JSON.stringify({ truncated: true, length: text.length, preview: text.slice(0, n) } satisfies TruncatedAuditDetails);
    if (wrapped.length <= max || n === 0) return wrapped;
    // Escaping can expand the preview (quotes, backslashes, control characters): shrink in
    // proportion, at least one character per round.
    n = Math.max(0, Math.min(n - 1, Math.floor((n * max) / wrapped.length)));
  }
}

/** Stored details back as a value: parsed JSON, the raw text when it is not JSON, null when empty. */
export function parseAuditDetails(text: string | null | undefined): unknown {
  if (text === null || text === undefined || text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** True for the wrapper auditDetailsText() stores when the details were too long. */
export function isTruncatedAuditDetails(v: unknown): v is TruncatedAuditDetails {
  if (!v || typeof v !== "object") return false;
  const t = v as Record<string, unknown>;
  return t.truncated === true && typeof t.preview === "string" && typeof t.length === "number";
}

/** True when a parsed details value looks like a diffFields() result (`{ field: { from, to } }`). */
export function isFieldDiff(v: unknown): v is FieldDiff {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const entries = Object.values(v as Record<string, unknown>);
  return entries.length > 0 && entries.every((e) => !!e && typeof e === "object" && "from" in (e as object) && "to" in (e as object));
}
