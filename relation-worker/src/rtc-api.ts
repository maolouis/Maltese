/**
 * M2 RTC 信令端点：
 *   POST /v1/rtc/sessions
 *   POST /v1/rtc/sessions/:id/signals
 *   GET  /v1/rtc/sessions/:id/signals?since_seq=
 *   POST /v1/rtc/sessions/:id/close
 *
 * 只做信令中转，不创建 TURN、不保存聊天正文；session 每关系同时仅 1 个 active。
 */

import { authenticate } from "./auth.ts";
import {
  LIMITS,
  RATE_LIMITS,
  UUID_PATTERN,
  validateSignalEnvelope,
  type RtcSignalKind,
} from "./contracts.ts";
import { changedRows, nowSeconds, type D1DatabaseLike, type Env } from "./db.ts";
import { errorResponse, json, readJsonBody, validationError, type RouteContext } from "./http.ts";
import { getActiveRelationForAccount } from "./relation-access.ts";
import { clientIp, checkInterval, checkWindow } from "./rate-limit.ts";
import { STUN_SERVERS } from "./policy.ts";
import { validateEmptyBody, validateRtcSessionBody } from "./validation.ts";

/** RTC 会话有效期；信令本身固定 120s，会话可覆盖完整建连与重连窗口。 */
const RTC_SESSION_TTL_SECONDS = 600;

interface SessionRow {
  session_id: string;
  relation_id: string;
  initiator_account_id: string;
  peer_account_id: string;
  state: "offered" | "answered" | "connected" | "failed" | "closed";
  expires_at: number;
}

interface SignalRow {
  id: string;
  kind: RtcSignalKind;
  seq: number;
  payload: string;
  expires_at: number;
}

function requireDb(ctx: RouteContext): D1DatabaseLike | Response {
  if (!ctx.env.DB) {
    return errorResponse(500, "db_unavailable", "D1 未配置");
  }
  return ctx.env.DB;
}

function rateLimited(retryAfter: number): Response {
  return errorResponse(429, "rate_limited", `请求过于频繁，请在 ${retryAfter}s 后重试`, {
    retry_after_seconds: retryAfter,
  });
}

function parseSinceSeq(value: string | null): number | null {
  if (value === null || value === "") return 0;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

async function findSession(
  db: D1DatabaseLike,
  sessionId: string,
  accountId: string,
): Promise<{ ok: true; session: SessionRow } | { ok: false; response: Response }> {
  const session = await db
    .prepare(
      "SELECT session_id, relation_id, initiator_account_id, peer_account_id, state, expires_at FROM rtc_sessions WHERE session_id = ? LIMIT 1",
    )
    .bind(sessionId)
    .first<SessionRow>();
  if (
    !session ||
    session.initiator_account_id !== accountId && session.peer_account_id !== accountId
  ) {
    return { ok: false, response: errorResponse(403, "forbidden", "无权访问该 RTC 会话") };
  }
  const relation = await getActiveRelationForAccount(db, session.relation_id, accountId);
  if (!relation.ok) {
    return {
      ok: false,
      response: relation.kind === "revoked"
        ? errorResponse(403, "relation_revoked", "关系已解绑")
        : errorResponse(403, "forbidden", "无权访问该关系"),
    };
  }
  return { ok: true, session };
}

function signalPayload(row: SignalRow, sessionId: string) {
  return {
    session_id: sessionId,
    signal_id: row.id,
    kind: row.kind,
    seq: row.seq,
    payload: row.payload,
    ttl_seconds: LIMITS.signalTtlSeconds,
    expires_at: row.expires_at,
  };
}

export async function handleRtcSessionCreate(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = requireDb(ctx);
  if (db instanceof Response) return db;

  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const parsed = validateRtcSessionBody(body.value);
  if (!parsed.ok) return validationError(400, parsed.issues, "RTC 建会话请求校验失败");

  const limit = checkWindow(
    `rtc-session:${clientIp(ctx.request)}`,
    RATE_LIMITS.rtcSessionCreatePerMinutePerIp,
    60,
    Date.now(),
    ctx.env,
  );
  if (!limit.ok) return rateLimited(limit.retryAfter);

  const relation = await getActiveRelationForAccount(
    db,
    parsed.value.relation_id,
    auth.account_id,
  );
  if (!relation.ok) {
    return relation.kind === "revoked"
      ? errorResponse(403, "relation_revoked", "关系已解绑")
      : errorResponse(403, "forbidden", "无权访问该关系");
  }

  const now = nowSeconds();
  const sessionId = crypto.randomUUID();
  // 过期会话先关闭；同一关系已有 active 时直接复用，避免双方各自建会话互相踢掉。
  await db
    .prepare(
      "UPDATE rtc_sessions SET state = 'closed', closed_at = ? WHERE relation_id = ? AND state <> 'closed' AND expires_at <= ?",
    )
    .bind(now, relation.relation.relation_id, now)
    .run();
  const inserted = await db
    .prepare(
      `INSERT INTO rtc_sessions (session_id, relation_id, initiator_account_id, peer_account_id, transport, state, created_at, expires_at, closed_at)
       SELECT ?, ?, ?, ?, 'p2p', 'offered', ?, ?, NULL
       WHERE NOT EXISTS (
         SELECT 1 FROM rtc_sessions
         WHERE relation_id = ? AND state <> 'closed' AND expires_at > ?
       )`,
    )
    .bind(
      sessionId,
      relation.relation.relation_id,
      auth.account_id,
      relation.relation.peer_account_id,
      now,
      now + RTC_SESSION_TTL_SECONDS,
      relation.relation.relation_id,
      now,
    )
    .run();
  const active = await db
    .prepare(
      "SELECT session_id, initiator_account_id, expires_at FROM rtc_sessions WHERE relation_id = ? AND state <> 'closed' AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(relation.relation.relation_id, now)
    .first<{ session_id: string; initiator_account_id: string; expires_at: number }>();
  if (!active) {
    return errorResponse(503, "session_unavailable", "无法创建或复用 RTC 会话，请重试");
  }

  return json({
    session_id: active.session_id,
    initiator_account_id: active.initiator_account_id,
    ice_servers: STUN_SERVERS.map((url) => ({ urls: [url] })),
    expires_at: active.expires_at,
    signal_ttl_seconds: LIMITS.signalTtlSeconds,
    reused: changedRows(inserted) === 0,
  });
}

export async function handleRtcSignalPost(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = requireDb(ctx);
  if (db instanceof Response) return db;

  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const sessionId = ctx.params["id"] ?? "";
  const parsed = validateSignalEnvelope(body.value, body.bytes, { sessionId });
  if (!parsed.ok) return validationError(parsed.status, parsed.issues, "信令包体校验失败");

  const interval = checkInterval(
    `rtc-signal:${auth.device_id}`,
    RATE_LIMITS.signalPostMinIntervalSeconds,
    Date.now(),
    ctx.env,
  );
  if (!interval.ok) return rateLimited(interval.retryAfter);

  const found = await findSession(db, sessionId, auth.account_id);
  if (!found.ok) return found.response;
  const now = nowSeconds();
  if (found.session.state === "closed" || found.session.expires_at <= now) {
    return errorResponse(403, "session_closed", "RTC 会话已关闭或过期");
  }

  const signalId = crypto.randomUUID();
  const signal = parsed.value;
  const expiresAt = now + LIMITS.signalTtlSeconds;
  await db
    .prepare(
      "INSERT INTO rtc_signals (id, session_id, from_account, kind, payload, payload_bytes, seq, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    )
    .bind(
      signalId,
      sessionId,
      auth.account_id,
      signal.kind,
      signal.payload,
      parsed.payloadBytes,
      signal.seq,
      now,
      expiresAt,
    )
    .run();

  return json({
    signal_id: signalId,
    seq: signal.seq,
    ttl_seconds: LIMITS.signalTtlSeconds,
    expires_at: expiresAt,
  });
}

export async function handleRtcSignalList(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = requireDb(ctx);
  if (db instanceof Response) return db;

  const sessionId = ctx.params["id"] ?? "";
  if (!UUID_PATTERN.test(sessionId)) {
    return errorResponse(400, "invalid_format", "路径 session id 必须是 UUID");
  }
  const sinceSeq = parseSinceSeq(ctx.url.searchParams.get("since_seq"));
  if (sinceSeq === null) {
    return errorResponse(400, "invalid_format", "since_seq 必须是非负整数");
  }
  const found = await findSession(db, sessionId, auth.account_id);
  if (!found.ok) return found.response;

  const now = nowSeconds();
  const rows = await db
    .prepare(
      "SELECT id, kind, seq, payload, expires_at FROM rtc_signals WHERE session_id = ? AND from_account <> ? AND consumed_at IS NULL AND expires_at > ? AND seq >= ? ORDER BY seq ASC, id ASC",
    )
    .bind(sessionId, auth.account_id, now, sinceSeq)
    .all<SignalRow>();

  if (rows.results.length > 0) {
    const placeholders = rows.results.map(() => "?").join(", ");
    await db
      .prepare(`UPDATE rtc_signals SET consumed_at = ? WHERE id IN (${placeholders}) AND consumed_at IS NULL`)
      .bind(now, ...rows.results.map((row) => row.id))
      .run();
  }

  return json({ signals: rows.results.map((row) => signalPayload(row, sessionId)), since_seq: sinceSeq });
}

export async function handleRtcClose(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = requireDb(ctx);
  if (db instanceof Response) return db;

  const body = await readJsonBody(ctx.request, { allowEmpty: true });
  if (!body.ok) return body.response;
  const empty = validateEmptyBody(body.value);
  if (!empty.ok) return validationError(400, empty.issues, "close 不接受任何字段");

  const sessionId = ctx.params["id"] ?? "";
  if (!UUID_PATTERN.test(sessionId)) {
    return errorResponse(400, "invalid_format", "路径 session id 必须是 UUID");
  }
  const found = await findSession(db, sessionId, auth.account_id);
  if (!found.ok) return found.response;

  if (found.session.state === "closed") {
    return json({ session_id: sessionId, status: "closed", idempotent: true });
  }

  const now = nowSeconds();
  const closed = await db
    .prepare("UPDATE rtc_sessions SET state = 'closed', closed_at = ? WHERE session_id = ? AND state <> 'closed'")
    .bind(now, sessionId)
    .run();
  if (changedRows(closed) > 0) {
    const max = await db
      .prepare("SELECT COALESCE(MAX(seq), -1) AS seq FROM rtc_signals WHERE session_id = ?")
      .bind(sessionId)
      .first<{ seq: number }>();
    const byeSeq = Number(max?.seq ?? -1) + 1;
    await db
      .prepare(
        "INSERT INTO rtc_signals (id, session_id, from_account, kind, payload, payload_bytes, seq, created_at, expires_at, consumed_at) VALUES (?, ?, ?, 'bye', '', 0, ?, ?, ?, NULL)",
      )
      .bind(crypto.randomUUID(), sessionId, auth.account_id, byeSeq, now, now + LIMITS.signalTtlSeconds)
      .run();
  }

  return json({ session_id: sessionId, status: "closed", idempotent: false, closed_at: now });
}
