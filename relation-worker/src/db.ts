/**
 * D1 的最小结构化子集。
 *
 * 生产环境由 Cloudflare 注入真实的 D1Database；本机 workerd 不可用时，
 * `tests/support/sqlite-d1.ts` 用标准 SQLite（node:sqlite）实现同一接口，
 * 让 M1 的 CRUD、事务与约束在真实 SQLite 引擎上跑集成测试。
 */

export interface D1ResultLike {
  success?: boolean;
  meta?: {
    changes?: number;
    rows_read?: number;
    rows_written?: number;
  };
  changes?: number;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<D1ResultLike>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch(statements: D1PreparedStatementLike[]): Promise<D1ResultLike[]>;
  exec(query: string): Promise<unknown>;
}

export interface Env {
  DB?: D1DatabaseLike;
  ENVIRONMENT?: string;
  /** 仅用于首个账号的引导码（8 位）；库中已有账号后自动失效。 */
  BOOTSTRAP_INVITE_CODE?: string;
  /** Optional rollout cap; zero or unset means no application-level cap. */
  MAX_ACCOUNTS?: string;
  PAIRING_ENABLED?: string;
  PAIRING_HMAC_SECRET?: string;
  REPORT_ADMIN_TOKEN?: string;
  ACCOUNT_V2_ENABLED?: string;
  /** 公网开放密码注册开关（默认 "0" 关闭；设为 "1" 才允许 /v2/auth/register 免邀请建号）。 */
  ACCOUNT_V2_REGISTER_ENABLED?: string;
  /** 双向同步接口开关（默认开启；设为 "0" 时 /v1/sync/* 返回 503 sync_disabled）。 */
  SYNC_ENABLED?: string;
  /** 路线 A 纯内存聊天中继开关（默认开启；设为 "0" 时 /v1/chat-relay/* 返回 503 chat_relay_disabled）。 */
  CHAT_RELAY_ENABLED?: string;
  /** 测试专用：设为 "1" 时关闭进程内注册限流（不影响邀请码的 D1 限流）。 */
  DISABLE_RATE_LIMIT?: string;
}

/** D1 的 batch 结果在不同运行时里可能是 meta.changes 或顶层 changes。 */
export function changedRows(result: D1ResultLike | undefined): number {
  if (!result) return 0;
  if (typeof result.changes === "number") return result.changes;
  const meta = result.meta;
  if (meta && typeof meta.changes === "number") return meta.changes;
  if (meta && typeof meta.rows_written === "number") return meta.rows_written;
  return 0;
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
