import type { Queryable } from './db/client.ts';
import { HttpError } from './http.ts';

export type Limit = {
  /** Identifies what is being limited and for whom, e.g. `chat-ip:<business>:<ip hash>`. */
  bucket: string;
  windowSeconds: number;
  max: number;
  message: string;
};

/**
 * Fixed-window counter stored in Postgres (works on every hosting plan and in tests).
 * Counts this request, then throws 429 if the window's limit is exceeded.
 */
export async function enforceLimit(db: Queryable, limit: Limit, now: Date): Promise<void> {
  const windowMs = limit.windowSeconds * 1000;
  const windowStart = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
  const result = await db.query<{ hits: number }>(
    `INSERT INTO rate_limits (bucket, window_start, hits) VALUES ($1, $2, 1)
     ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_limits.hits + 1
     RETURNING hits`,
    [limit.bucket, windowStart],
  );
  // Occasionally clear out windows that ended long ago.
  if (Math.random() < 0.02) {
    await db.query(`DELETE FROM rate_limits WHERE window_start < $1`, [new Date(now.getTime() - 2 * 86_400_000)]);
  }
  if (result.rows[0].hits > limit.max) {
    const retryAfter = Math.max(1, Math.ceil((windowStart.getTime() + windowMs - now.getTime()) / 1000));
    throw new HttpError(429, 'rate_limited', limit.message, { headers: { 'Retry-After': String(retryAfter) } });
  }
}
