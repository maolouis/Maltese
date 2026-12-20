/** Persistent, SQLite-atomic fixed-window rate limiting shared by worker instances. */
import { type D1DatabaseLike } from "./db.ts";
import { json } from "./http.ts";

/**
 * 客户端 IP 归一化（限流桶维度）。
 *
 * 取值顺序：`cf-connecting-ip`（Cloudflare 直接注入，外部无法伪造）→
 * `x-real-ip`（Node 自托管 `server/http-bridge.ts` 用真实 `socket.remoteAddress`
 * 覆盖写入；伪造的同名头在桥接层就被丢弃）。
 *
 * 兜底返回 `"local"` 而不是原先的 `"unknown"`：两者都只能落在同一个桶，
 * 但 `"local"` 与服务端既有的本机口径一致，也不会被误当成「真实 IP 解析失败」。
 * 非 IP 形状的值（外部塞进来的垃圾头）同样降级为 `"local"`，避免攻击者用
 * 任意字符串刷出互不相干的桶来绕过限流。
 */
const IP_SHAPE = /^[0-9A-Fa-f:.]{2,64}$/;

export function normalizeClientIp(raw: string | null | undefined): string {
  if (!raw) return "local";
  let value = raw.trim();
  if (!value) return "local";
  // XFF 首段可能带端口：`198.51.100.7:51234`。
  const portMatch = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
  if (portMatch?.[1]) value = portMatch[1];
  // `[2001:db8::1]` / `[2001:db8::1]:443`。
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end > 0) value = value.slice(1, end);
  }
  // IPv4-mapped IPv6 与服务端 `normalizeRemoteAddress()` 同口径。
  if (value.toLowerCase().startsWith("::ffff:")) value = value.slice(7);
  if (value === "::1") value = "127.0.0.1";
  if (!IP_SHAPE.test(value)) return "local";
  return value.slice(0, 64);
}

export function requestIp(request: Request): string {
  return normalizeClientIp(request.headers.get("cf-connecting-ip") ?? request.headers.get("x-real-ip"));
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
