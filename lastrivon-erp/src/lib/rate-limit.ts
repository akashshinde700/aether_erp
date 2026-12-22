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

/** 20 attempts per 15 minutes per client IP, 10 per 15 minutes per account. */
export const loginIpLimiter = new RateLimiter({ max: 20, windowMs: 15 * 60 * 1000 });
export const loginEmailLimiter = new RateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
/** Demo account listing is polled by the login screen; keep it off the login budget. */
export const demoAccountsIpLimiter = new RateLimiter({ max: 60, windowMs: 15 * 60 * 1000 });
