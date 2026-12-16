/**
 * M1 Auth：邀请制注册、设备令牌、refresh 轮换。
 *
 * 红线：
 *  - device_token / refresh_token 只落 SHA-256 哈希，明文只在响应里出现一次；
 *  - 邀请码一次性、10 分钟过期、哈希入库；重放 409；
 *  - 最多 20 个账号，第 21 个在应用层拒绝；
 *  - 注册请求只认 invite_code / device_name / recovery_code_hash 三个字段。
 */

import { LIMITS, RATE_LIMITS, type AuthRefreshResponse, type AuthRegisterResponse } from "./contracts.ts";
import { changedRows, nowSeconds, type D1DatabaseLike, type D1PreparedStatementLike, type Env } from "./db.ts";
import { errorResponse, json, readJsonBody, validationError, type RouteContext } from "./http.ts";
import { validateRefreshBody, validateRegisterBody } from "./validation.ts";
import { consumeRateLimit, rateLimited, requestIp } from "./durable-rate-limit.ts";

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const RATE_WINDOW_SECONDS = 10 * 60;
const REGISTER_ATTEMPT_LIMIT = RATE_LIMITS.registerOrInviteAttemptsPer10MinutesPerIp;

interface DeviceRow {
  device_id: string;
  account_id: string;
  display_name: string;
  device_revoked_at: number | null;
  account_status: string;
}

interface InviteRow {
  invite_id: string;
  inviter_account_id: string;
  expires_at: number;
  used_at: number | null;
}

interface RefreshRow {
  device_id: string;
  account_id: string;
  device_revoked_at: number | null;
  account_status: string;
}

export interface AuthContext {
  account_id: string;
  device_id: string;
  display_name: string;
}

export type AuthOutcome = ({ ok: true } & AuthContext) | { ok: false; response: Response };

/* ------------------------------------------------------------------ */
/* 进程内注册限流（每 IP 5 次 / 10 分钟；M1 单 isolate 足够，M2 可换 KV） */
/* ------------------------------------------------------------------ */

interface RateEntry {
  count: number;
  resetAt: number;
}

const registerAttempts = new Map<string, RateEntry>();

/** 仅测试使用：清空进程内注册限流计数。 */
export function resetRegisterRateLimitForTests(): void {
  registerAttempts.clear();
}

function clientIp(request: Request): string {
  const direct = request.headers.get("cf-connecting-ip");
  if (direct) return direct.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0];
    if (first) return first.trim();
  }
  return request.headers.get("x-real-ip")?.trim() || "local";
}

export function checkRegisterRateLimit(
  request: Request,
  env: Env,
  now: number = Math.floor(Date.now() / 1000),
): { ok: true } | { ok: false; retryAfter: number } {
  if (env.DISABLE_RATE_LIMIT === "1") return { ok: true };
  const key = clientIp(request);
  const entry = registerAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    registerAttempts.set(key, { count: 1, resetAt: now + RATE_WINDOW_SECONDS });
    return { ok: true };
  }
  if (entry.count >= REGISTER_ATTEMPT_LIMIT) {
    return { ok: false, retryAfter: Math.max(1, entry.resetAt - now) };
  }
  entry.count += 1;
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Token 工具                                                          */
/* ------------------------------------------------------------------ */

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

export function randomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = (match[1] ?? "").trim();
  if (!TOKEN_PATTERN.test(token)) return null;
  return token;
}

export function detectPlatform(request: Request): "windows" | "macos" | "linux" | "android" | "ios" | "unknown" {
  const declared = request.headers.get("x-maltese-platform")?.toLowerCase();
  if (declared === "windows" || declared === "macos" || declared === "linux" || declared === "android" || declared === "ios") {
    return declared;
  }
  const ua = request.headers.get("user-agent")?.toLowerCase() ?? "";
  if (ua.includes("android")) return "android";
  if (ua.includes("iphone") || ua.includes("ipad")) return "ios";
  if (ua.includes("windows")) return "windows";
  if (ua.includes("macintosh") || ua.includes("mac os")) return "macos";
  if (ua.includes("linux")) return "linux";
  return "unknown";
}

export function sanitizeAppVersion(request: Request): string {
  const raw = request.headers.get("x-maltese-app-version") ?? "";
  const cleaned = raw.replace(/[^0-9A-Za-z._-]/g, "").slice(0, 32);
  return cleaned || "unknown";
}

/* ------------------------------------------------------------------ */
/* 鉴权                                                                */
/* ------------------------------------------------------------------ */

export async function authenticate(request: Request, env: Env): Promise<AuthOutcome> {
  const db = env.DB;
  if (!db) {
    return { ok: false, response: errorResponse(503, "database_unavailable", "D1 未绑定，无法鉴权") };
  }
  const token = readBearerToken(request);
  if (!token) {
    return { ok: false, response: errorResponse(401, "unauthorized", "缺少 Bearer 设备令牌") };
  }
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT d.device_id, d.account_id, d.revoked_at AS device_revoked_at,
              a.display_name, a.status AS account_status
         FROM devices d
         JOIN accounts a ON a.account_id = d.account_id
        WHERE d.device_token_hash = ?
        LIMIT 1`,
    )
    .bind(tokenHash)
    .first<DeviceRow>();
  if (!row || row.device_revoked_at !== null || row.account_status !== "active") {
    return { ok: false, response: errorResponse(401, "unauthorized", "设备令牌无效或已撤销") };
  }
  const now = nowSeconds();
  await db
    .prepare(
      "UPDATE devices SET last_seen_at = ? WHERE device_id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)",
    )
    .bind(now, row.device_id, now - 60)
    .run();
  return {
    ok: true,
    account_id: row.account_id,
    device_id: row.device_id,
    display_name: row.display_name,
  };
}

/* ------------------------------------------------------------------ */
/* POST /v1/auth/register                                              */
/* ------------------------------------------------------------------ */

interface RegistrationPlan {
  accountId: string;
  deviceId: string;
  deviceToken: string;
  refreshToken: string;
  deviceTokenHash: string;
  refreshTokenHash: string;
  relationId: string | null;
  inviterAccountId: string | null;
  inviteRow: InviteRow | null;
  inviteCodeHash: string;
}

async function reserveAccountSlot(
  db: D1DatabaseLike,
  plan: RegistrationPlan,
  input: { invite_code: string; device_name: string; display_name: string; recovery_code_hash?: string },
  now: number,
  maxAccounts: number,
): Promise<boolean> {
  // 关键：计数与插入必须在同一条写语句里完成，不能 count-then-insert。
  // SQLite/D1 的写事务会把并发注册串行化，第 21 个会因 WHERE 不成立而插入 0 行。
  const result = await db
    .prepare(
      `INSERT INTO accounts
         (account_id, display_name, invite_code_hash, recovery_code_hash, status, created_at, revoked_at)
       SELECT ?, ?, ?, ?, 'active', ?, NULL
        WHERE ? = 0 OR (SELECT COUNT(*) FROM accounts) < ?`,
    )
    .bind(
      plan.accountId,
      input.display_name,
      plan.inviteCodeHash,
      input.recovery_code_hash ?? null,
      now,
      maxAccounts,
      maxAccounts,
    )
    .run();
  return changedRows(result) === 1;
}

async function insertRegistration(
  db: D1DatabaseLike,
  plan: RegistrationPlan,
  input: { invite_code: string; device_name: string; display_name: string; recovery_code_hash?: string },
  request: Request,
  now: number,
): Promise<void> {
  const platform = detectPlatform(request);
  const appVersion = sanitizeAppVersion(request);
  const statements: D1PreparedStatementLike[] = [
    db
      .prepare(
        `INSERT INTO devices
           (device_id, account_id, device_name, platform, app_version,
            device_token_hash, refresh_token_hash, token_issued_at, revoked_at, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .bind(
        plan.deviceId,
        plan.accountId,
        input.device_name,
        platform,
        appVersion,
        plan.deviceTokenHash,
        plan.refreshTokenHash,
        now,
        now,
        now,
      ),
  ];

  if (plan.relationId && plan.inviterAccountId && plan.inviteRow) {
    const inviter = plan.inviterAccountId;
    const lo = plan.accountId < inviter ? plan.accountId : inviter;
    const hi = plan.accountId < inviter ? inviter : plan.accountId;
    statements.push(
      db
        .prepare(
          `INSERT INTO relations
             (relation_id, account_lo, account_hi, requested_by, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`,
        )
        .bind(plan.relationId, lo, hi, inviter, now, now),
    );
    statements.push(
      db
        .prepare("UPDATE relation_invites SET used_at = ? WHERE invite_id = ? AND used_at IS NULL")
        .bind(now, plan.inviteRow.invite_id),
    );
  }

  await db.batch(statements);
}

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique constraint|constraint failed|sqlite_constraint/i.test(message);
}

export async function handleRegister(ctx: RouteContext): Promise<Response> {
  const db = ctx.env.DB;
  if (!db) return errorResponse(503, "database_unavailable", "D1 未绑定，无法注册");
  if (ctx.env.DISABLE_RATE_LIMIT !== "1") {
    const globalRate = await consumeRateLimit(db, "register:global", 10000, 600);
    if (!globalRate.ok) return rateLimited(globalRate.retryAfter);
    const rate = await consumeRateLimit(db, `register:ip:${await sha256Hex(requestIp(ctx.request))}`, REGISTER_ATTEMPT_LIMIT, RATE_WINDOW_SECONDS);
    if (!rate.ok) return rateLimited(rate.retryAfter);
  }
  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const parsed = validateRegisterBody(body.value);
  if (!parsed.ok) return validationError(400, parsed.issues, "注册请求校验失败");

  const now = nowSeconds();
  const rawMaxAccounts = ctx.env.MAX_ACCOUNTS ?? "0";
  if (!/^\d+$/.test(rawMaxAccounts) || Number(rawMaxAccounts) > 1_000_000) {
    return errorResponse(503, "invalid_configuration", "Invalid account limit configuration.");
  }
  const maxAccounts = Number(rawMaxAccounts);
  const codeHash = await sha256Hex(parsed.value.invite_code);
  // 只用于判断是否为库中首个账号（bootstrap 引导码）；上限闸门不在这里做，
  // 避免 count-then-insert 的竞态。
  const existingAccount = await db
    .prepare("SELECT 1 AS found FROM accounts LIMIT 1")
    .first<{ found: number }>();
  const isFirstAccount = !existingAccount;

  // Legacy registration attaches the account to the inviter without consent.
  // Keep the bootstrap path for an empty database, but fail closed otherwise
  // until the new independent account registration protocol is available.
  if (!isFirstAccount) {
    return errorResponse(426, "upgrade_required", "Please upgrade to use the new pairing protocol.");
  }

  const invite = await db
    .prepare(
      "SELECT invite_id, inviter_account_id, expires_at, used_at FROM relation_invites WHERE code_hash = ? LIMIT 1",
    )
    .bind(codeHash)
    .first<InviteRow>();

  let inviterAccountId: string | null = null;
  let isBootstrap = false;

  if (invite) {
    if (invite.used_at !== null) {
      return errorResponse(409, "invite_replayed", "该邀请码已被使用");
    }
    if (invite.expires_at <= now) {
      return errorResponse(403, "invite_expired", "邀请码已过期");
    }
    const inviter = await db
      .prepare("SELECT account_id, status FROM accounts WHERE account_id = ? LIMIT 1")
      .bind(invite.inviter_account_id)
      .first<{ account_id: string; status: string }>();
    if (!inviter || inviter.status !== "active") {
      return errorResponse(403, "invite_invalid", "邀请码所属账号不可用");
    }
    inviterAccountId = invite.inviter_account_id;
  } else {
    const bootstrap = ctx.env.BOOTSTRAP_INVITE_CODE?.trim();
    if (isFirstAccount && bootstrap) {
      const bootstrapHash = await sha256Hex(bootstrap);
      if (bootstrapHash === codeHash) {
        isBootstrap = true;
      }
    }
    if (!isBootstrap) {
      return errorResponse(403, "invite_invalid", "邀请码无效或已过期");
    }
  }

  const deviceToken = randomHex(32);
  const refreshToken = randomHex(32);
  const plan: RegistrationPlan = {
    accountId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    deviceToken,
    refreshToken,
    deviceTokenHash: await sha256Hex(deviceToken),
    refreshTokenHash: await sha256Hex(refreshToken),
    relationId: inviterAccountId ? crypto.randomUUID() : null,
    inviterAccountId,
    inviteRow: invite,
    inviteCodeHash: codeHash,
  };

  try {
    const reserved = await reserveAccountSlot(db, plan, parsed.value, now, maxAccounts);
    if (!reserved) {
      // 满额时如果同一邀请码已被并发请求用掉，优先按重放返回 409。
      const used = await db
        .prepare("SELECT used_at FROM relation_invites WHERE code_hash = ? LIMIT 1")
        .bind(codeHash)
        .first<{ used_at: number | null }>();
      if (used && used.used_at !== null) {
        return errorResponse(409, "invite_replayed", "该邀请码已被使用");
      }
      return errorResponse(403, "account_limit_reached", `Account limit reached (${maxAccounts}).`);
    }
  } catch (error) {
    if (isUniqueViolation(error)) {
      return errorResponse(409, "invite_replayed", "该邀请码已被使用");
    }
    return errorResponse(500, "internal_error", "账号预留失败");
  }

  try {
    await insertRegistration(db, plan, parsed.value, ctx.request, now);
  } catch (error) {
    // 预留成功但后续设备/关系写入失败：回滚账号槽位，避免占位。
    await db
      .prepare("DELETE FROM accounts WHERE account_id = ?")
      .bind(plan.accountId)
      .run()
      .catch(() => undefined);
    if (isUniqueViolation(error)) {
      return errorResponse(409, "invite_replayed", "该邀请码已被使用");
    }
    return errorResponse(500, "internal_error", "注册写入失败");
  }

  const response: AuthRegisterResponse = {
    account_id: plan.accountId,
    device_token: plan.deviceToken,
    refresh_token: plan.refreshToken,
  };
  return json(response);
}

/* ------------------------------------------------------------------ */
/* POST /v1/auth/refresh                                               */
/* ------------------------------------------------------------------ */

export async function handleRefresh(ctx: RouteContext): Promise<Response> {
  const db = ctx.env.DB;
  if (!db) return errorResponse(503, "database_unavailable", "D1 未绑定，无法刷新令牌");
  if (ctx.env.DISABLE_RATE_LIMIT !== "1") {
    const globalRate = await consumeRateLimit(db, "refresh:global", 10000, 600);
    if (!globalRate.ok) return rateLimited(globalRate.retryAfter);
    const rate = await consumeRateLimit(db, `refresh:ip:${await sha256Hex(requestIp(ctx.request))}`, 30, 600);
    if (!rate.ok) return rateLimited(rate.retryAfter);
  }
  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const parsed = validateRefreshBody(body.value);
  if (!parsed.ok) return validationError(400, parsed.issues, "refresh 请求校验失败");

  const refreshHash = await sha256Hex(parsed.value.refresh_token);
  const row = await db
    .prepare(
      `SELECT d.device_id, d.account_id, d.revoked_at AS device_revoked_at,
              a.status AS account_status
         FROM devices d
         JOIN accounts a ON a.account_id = d.account_id
        WHERE d.refresh_token_hash = ?
        LIMIT 1`,
    )
    .bind(refreshHash)
    .first<RefreshRow>();
  if (!row || row.device_revoked_at !== null || row.account_status !== "active") {
    return errorResponse(401, "unauthorized", "refresh_token 无效或已撤销");
  }

  const deviceToken = randomHex(32);
  const deviceTokenHash = await sha256Hex(deviceToken);
  const now = nowSeconds();
  const result = await db
    .prepare("UPDATE devices SET device_token_hash = ?, token_issued_at = ?, last_seen_at = ? WHERE device_id = ? AND revoked_at IS NULL AND refresh_token_hash = ?")
    .bind(deviceTokenHash, now, now, row.device_id, refreshHash)
    .run();
  if (changedRows(result) === 0) {
    return errorResponse(401, "unauthorized", "设备已撤销");
  }

  const response: AuthRefreshResponse = { device_token: deviceToken };
  return json(response);
}

/** 请求体上限（与其他端点共用契约常量）。 */
export const REGISTER_BODY_LIMIT = LIMITS.requestBytes;
