/**
 * Lightweight sliding-window rate limiter for login & abuse protection (NFR-014).
 */

export class RateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(maxRequests = 30, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  check(key: string, nowMs = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    const prev = this.buckets.get(key) ?? [];
    const active = prev.filter((t) => t > cutoff);

    if (active.length >= this.maxRequests) {
      const oldest = active[0] ?? nowMs;
      const retryAfterSeconds = Math.max(Math.ceil((oldest + this.windowMs - nowMs) / 1000), 1);
      this.buckets.set(key, active);
      return { allowed: false, retryAfterSeconds };
    }

    active.push(nowMs);
    this.buckets.set(key, active);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}
