import type { Pool } from 'pg';

/**
 * Fixed-window rate limiting behind a shared-store seam.
 * - InMemoryRateLimiter: single-process development/tests.
 * - PostgresRateLimiter: production. The counter lives in the `rate_windows`
 *   table and is incremented with a single atomic upsert, so the limit holds
 *   across API instances (multi-instance safe). Rows older than the window
 *   are reset in place by the same statement; a periodic DELETE is left to
 *   operations/retention jobs.
 */

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
}

export interface RateLimiter {
  readonly kind: 'memory' | 'postgres';
  consume(key: string, limitPerWindow: number, windowMs: number): Promise<RateLimitResult>;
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
