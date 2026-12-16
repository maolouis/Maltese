/** Persistent, SQLite-atomic fixed-window rate limiting shared by worker instances. */
import { type D1DatabaseLike } from "./db.ts";
import { json } from "./http.ts";

export function requestIp(request: Request): string {
  return (request.headers.get("cf-connecting-ip") ?? request.headers.get("x-real-ip") ?? "unknown").trim().slice(0, 128);
}

export async function consumeRateLimit(
  db: D1DatabaseLike, key: string, limit: number, windowSeconds: number, now = Math.floor(Date.now() / 1000),
): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
  await db.prepare("DELETE FROM rate_limits WHERE reset_at <= ?").bind(now).run();
  const row = await db.prepare(`INSERT INTO rate_limits(bucket_key, count, reset_at) VALUES (?, 1, ?)
    ON CONFLICT(bucket_key) DO UPDATE SET
      count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
      reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    RETURNING count, reset_at`).bind(key, now + windowSeconds, now, now).first<{ count: number; reset_at: number }>();
  if (!row) throw new Error("rate limit update failed");
  return row.count <= limit ? { ok: true } : { ok: false, retryAfter: Math.max(1, row.reset_at - now) };
}

export function rateLimited(retryAfter: number): Response {
  return json({ error: { code: "rate_limited", message: "Too many requests.", retry_after_seconds: retryAfter } }, 429, { "retry-after": String(retryAfter) });
}
