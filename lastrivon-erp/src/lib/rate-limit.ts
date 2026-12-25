/**
 * Lightweight in-memory fixed-window rate limiter for authentication endpoints.
 * Note: single-process store (adequate for single-node SQLite deployment; use a
 * shared store such as Redis if horizontally scaling).
 */
type Bucket = { count: number; resetAt: number };

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(opts: { max: number; windowMs: number; maxKeys?: number }) {
    this.max = opts.max;
    this.windowMs = opts.windowMs;
    this.maxKeys = opts.maxKeys ?? 10_000;
  }

  check(key: string, now = Date.now()): { allowed: boolean; remaining: number; retryAfterSec: number } {
    this.prune(now);
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      const resetAt = now + this.windowMs;
      this.buckets.set(key, { count: 1, resetAt });
      return { allowed: true, remaining: Math.max(0, this.max - 1), retryAfterSec: Math.ceil(this.windowMs / 1000) };
    }
    if (existing.count >= this.max) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }
    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, this.max - existing.count),
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  /** Give back one attempt (e.g. a successful login should not use up a shared office IP's budget). */
  refund(key: string): void {
    const b = this.buckets.get(key);
    if (b && b.count > 0) b.count -= 1;
  }

  private prune(now: number): void {
    if (this.buckets.size < this.maxKeys) return;
    for (const [k, b] of this.buckets) {
      if (b.resetAt <= now) this.buckets.delete(k);
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }
}

/**
 * Sign-in budgets (15-minute windows, failed attempts only — successes are refunded/reset):
 * - `loginEmailLimiter`: 10 per (client IP, account). Keyed by IP as well, so a single
 *   attacker cannot lock a colleague out of their account from somewhere else.
 * - `loginIpLimiter`: a coarse 100 per client IP. Generous because a whole shop floor
 *   (or every user of a port-forward/tunnel) can share one address; one bad actor
 *   should not exhaust it with a handful of guesses.
 * - `loginAccountLimiter`: 50 per account across all IPs — a ceiling on distributed
 *   guessing that is far above anything a single (ip, account) pair may reach.
 */
export const loginIpLimiter = new RateLimiter({ max: 100, windowMs: 15 * 60 * 1000 });
export const loginEmailLimiter = new RateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
export const loginAccountLimiter = new RateLimiter({ max: 50, windowMs: 15 * 60 * 1000 });

/** Key for the per-(client IP, account) login limiter. */
export function loginAttemptKey(ip: string, email: string): string {
  return `${ip}\n${email.trim().toLowerCase()}`;
}

/** Demo account listing is polled by the login screen; keep it off the login budget. */
export const demoAccountsIpLimiter = new RateLimiter({ max: 60, windowMs: 15 * 60 * 1000 });
