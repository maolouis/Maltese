/**
 * M2 轻量进程内限流。
 *
 * 约束：Cloudflare Workers 可能跨 isolate，本实现只能做到单 isolate 内的
 * 近似限流；跨 isolate 的严格配额属于已知 P2，写入 docs 与交付说明。
 * 测试通过 Env.DISABLE_RATE_LIMIT=1 关闭。
 */

import type { Env } from "./db.ts";
import { normalizeClientIp } from "./durable-rate-limit.ts";

interface WindowEntry {
  count: number;
  resetAt: number;
}

const windows = new Map<string, WindowEntry>();
const lastSeen = new Map<string, number>();

export function clientIp(request: Request): string {
  // 与 `durable-rate-limit.ts` 同一套口径：只认 bridge / Cloudflare 注入的两个 IP 头。
  return normalizeClientIp(request.headers.get("cf-connecting-ip") ?? request.headers.get("x-real-ip"));
}

export function checkWindow(
  key: string,
  limit: number,
  windowSeconds: number,
  nowMs: number = Date.now(),
  env: Env = {},
): { ok: true } | { ok: false; retryAfter: number } {
  if (env.DISABLE_RATE_LIMIT === "1") return { ok: true };
  const now = Math.floor(nowMs / 1000);
  const entry = windows.get(key);
  if (!entry || entry.resetAt <= now) {
    windows.set(key, { count: 1, resetAt: now + windowSeconds });
    return { ok: true };
  }
  if (entry.count >= limit) {
    return { ok: false, retryAfter: Math.max(1, entry.resetAt - now) };
  }
  entry.count += 1;
  return { ok: true };
}

export function checkInterval(
  key: string,
  minIntervalSeconds: number,
  nowMs: number = Date.now(),
  env: Env = {},
): { ok: true } | { ok: false; retryAfter: number } {
  if (env.DISABLE_RATE_LIMIT === "1") return { ok: true };
  const now = Math.floor(nowMs / 1000);
  const previous = lastSeen.get(key);
  if (previous !== undefined && now - previous < minIntervalSeconds) {
    return {
      ok: false,
      retryAfter: Math.max(1, minIntervalSeconds - (now - previous)),
    };
  }
  lastSeen.set(key, now);
  return { ok: true };
}

/** 测试专用：清空所有进程内计数，避免用例互相污染。 */
export function resetRateLimitsForTests(): void {
  windows.clear();
  lastSeen.clear();
}
