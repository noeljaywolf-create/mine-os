import type { Pool } from 'pg';

/**
 * Fixed-window rate limiting behind a shared-store seam.
 * - InMemoryRateLimiter: single-process development/tests/single-instance sites.
 * - PostgresRateLimiter: production shared counter (`rate_windows`), atomic
 *   upsert so limits hold across API instances.
 * - ResilientRateLimiter: wraps a primary limiter with a bounded in-memory
 *   fallback. If the shared store fails (e.g. database storage exhausted),
 *   requests are still limited per instance instead of becoming unavailable.
 *   The result is flagged `degraded` so the caller can apply an
 *   endpoint-sensitivity policy (reads may continue; state-changing operations
 *   fail closed). This is fail-SAFE with visible degradation, never silent
 *   fail-open.
 */

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
  /** True when the shared store failed and the per-instance fallback decided. */
  degraded?: boolean;
}

export interface RateLimiterHealth {
  degraded: boolean;
  lastErrorAtMs: number | null;
  failuresSinceRecovery: number;
}

export interface RateLimiter {
  readonly kind: string;
  consume(key: string, limitPerWindow: number, windowMs: number): Promise<RateLimitResult>;
  health?(): RateLimiterHealth;
}

export class InMemoryRateLimiter implements RateLimiter {
  readonly kind = 'memory' as const;
  private buckets = new Map<string, { windowStartMs: number; count: number }>();

  async consume(key: string, limitPerWindow: number, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStartMs >= windowMs) {
      this.buckets.set(key, { windowStartMs: now, count: 1 });
      return { allowed: limitPerWindow >= 1, retryAfterMs: 0 };
    }
    bucket.count += 1;
    if (bucket.count > limitPerWindow) {
      return { allowed: false, retryAfterMs: Math.max(1, bucket.windowStartMs + windowMs - now) };
    }
    return { allowed: true, retryAfterMs: 0 };
  }
}

export class PostgresRateLimiter implements RateLimiter {
  readonly kind = 'postgres' as const;
  constructor(private readonly pool: Pool) {}

  async consume(key: string, limitPerWindow: number, windowMs: number): Promise<RateLimitResult> {
    const now = new Date();
    const res = await this.pool.query<{ window_start: Date; count: number }>(
      `INSERT INTO rate_windows (key, window_start, count) VALUES ($1, $2, 1)
       ON CONFLICT (key) DO UPDATE SET
         window_start = CASE WHEN $2 - rate_windows.window_start >= ($3::int * interval '1 millisecond')
                             THEN $2 ELSE rate_windows.window_start END,
         count = CASE WHEN $2 - rate_windows.window_start >= ($3::int * interval '1 millisecond')
                      THEN 1 ELSE rate_windows.count + 1 END
       RETURNING window_start, count`,
      [key, now, windowMs],
    );
    const row = res.rows[0]!;
    const windowStartMs = new Date(row.window_start).getTime();
    if (Number(row.count) > limitPerWindow) {
      return { allowed: false, retryAfterMs: Math.max(1, windowStartMs + windowMs - now.getTime()) };
    }
    return { allowed: true, retryAfterMs: 0 };
  }
}

export class ResilientRateLimiter implements RateLimiter {
  readonly kind: string;
  private readonly fallback = new InMemoryRateLimiter();
  private degraded = false;
  private lastErrorAtMs: number | null = null;
  private lastLogAtMs = 0;
  private failures = 0;

  constructor(private readonly primary: RateLimiter, private readonly log: (message: string) => void = (m) => console.warn(m)) {
    this.kind = `resilient(${primary.kind})`;
  }

  health(): RateLimiterHealth {
    return { degraded: this.degraded, lastErrorAtMs: this.lastErrorAtMs, failuresSinceRecovery: this.failures };
  }

  async consume(key: string, limitPerWindow: number, windowMs: number): Promise<RateLimitResult> {
    try {
      const result = await this.primary.consume(key, limitPerWindow, windowMs);
      if (this.degraded) {
        this.degraded = false;
        this.failures = 0;
        this.log('[ratelimit] shared store recovered; back to distributed limiting.');
      }
      return result;
    } catch (err) {
      this.degraded = true;
      this.failures += 1;
      this.lastErrorAtMs = Date.now();
      // Throttle the log to once per minute: an outage must not become a log flood.
      if (Date.now() - this.lastLogAtMs > 60_000) {
        this.lastLogAtMs = Date.now();
        this.log(`[ratelimit] shared store unavailable (${err instanceof Error ? err.message : String(err)}); using per-instance in-memory limiting (degraded, failures=${this.failures}).`);
      }
      const local = await this.fallback.consume(key, limitPerWindow, windowMs);
      return { ...local, degraded: true };
    }
  }
}
