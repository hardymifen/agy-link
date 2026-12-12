/** Fixed-window counter keyed by an arbitrary string (usually the client IP). */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number
  ) {}

  /** Returns false when the key has used up its budget for the current window. */
  take(key: string, now = Date.now()): boolean {
    if (this.hits.size > 20_000) this.prune(now);
    const cur = this.hits.get(key);
    if (!cur || cur.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (cur.count >= this.max) return false;
    cur.count++;
    return true;
  }

  private prune(now: number): void {
    for (const [k, v] of this.hits) {
      if (v.resetAt <= now) this.hits.delete(k);
    }
    // Still full of live entries: drop everything rather than grow without bound.
    if (this.hits.size > 20_000) this.hits.clear();
  }
}
