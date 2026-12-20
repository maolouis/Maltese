/**
 * T-56 双向配对撮合：配对码 claim → 互相 claim → 双端 confirm → active。
 *
 * 红线（与 docs/t56-relation-pairing.md 一致）：
 *  - 没有任何单方绑定路径：只有两端各持对方的码互相 claim，并各自 confirm，
 *    才在同一 SQLite 事务里写入 relations；
 *  - 每次状态变化都是单条条件 UPDATE/INSERT…SELECT（`WHERE state = …`），
 *    并发请求里只有一个能改到行，其余读到新状态或被 409 拒绝；
 *  - 关系写入与候选置 active 在同一 batch（BEGIN IMMEDIATE）里完成，
 *    触发器仍负责 active_partners 占用与拉黑检查，失败整批回滚；
 *  - 猜码保护：每次 claim 都记持久限流（账号 + IP），码空间 32^10 且 10 分钟过期；
 *  - 幂等：同一 Idempotency-Key（或同一请求体哈希）重放返回首次响应，不重复生效。
 */

import { authenticate, sha256Hex } from "./auth.ts";
import { LIMITS, UUID_PATTERN } from "./contracts.ts";
import { changedRows, nowSeconds, type D1DatabaseLike } from "./db.ts";
import { consumeRateLimit, rateLimited, requestIp } from "./durable-rate-limit.ts";
import { errorResponse, json, type RouteContext } from "./http.ts";
import { pairCodeHmac } from "./pair-code.ts";
import { peerPreview } from "./relations.ts";

/** 与 pair-code.ts 的 alphabet 一致：去掉 I/L/O/U 的 32 字符集。 */
const CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/;
const CANDIDATE_TTL_SECONDS = 15 * 60;
const CLAIM_WINDOW_SECONDS = 10 * 60;
const CLAIM_LIMIT_PER_ACCOUNT = 10;
const CLAIM_LIMIT_PER_IP = 30;
const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
const PENDING_STATES = "('waiting_reciprocal','awaiting_confirmations')";

interface CodeRow {
  code_id: string;
  account_id: string;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
  account_status: string;
}

interface CandidateRow {
  candidate_id: string;
  account_lo: string;
  account_hi: string;
  state: string;
  confirmed_lo: number;
  confirmed_hi: number;
  requested_lo: number;
  requested_hi: number;
  created_by: string;
  resolved_by: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  relation_id: string | null;
}

type BodyRead =
  | { ok: true; text: string }
  | { ok: false; response: Response };

async function readRawBody(request: Request): Promise<BodyRead> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > LIMITS.requestBytes) {
    return { ok: false, response: errorResponse(413, "payload_too_large", "请求体过大") };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > LIMITS.requestBytes) {
    return { ok: false, response: errorResponse(413, "payload_too_large", "请求体过大") };
  }
  return { ok: true, text };
}

function pairingConfigured(ctx: RouteContext): { ok: true; secret: string } | { ok: false; response: Response } {
  if (ctx.env.PAIRING_ENABLED !== "1") {
    return { ok: false, response: errorResponse(503, "pairing_disabled", "Pairing is not enabled.") };
  }
  const secret = ctx.env.PAIRING_HMAC_SECRET;
  if (!secret || new TextEncoder().encode(secret).byteLength < 32) {
    return { ok: false, response: errorResponse(503, "invalid_configuration", "Pairing is not configured.") };
  }
  return { ok: true, secret };
}

async function candidateView(db: D1DatabaseLike, viewer: string, row: CandidateRow) {
  const iAmLo = row.account_lo === viewer;
  const peerAccount = iAmLo ? row.account_hi : row.account_lo;
  return {
    candidate_id: row.candidate_id,
    state: row.state,
    peer: await peerPreview(db, peerAccount),
    self_requested: Boolean(iAmLo ? row.requested_lo : row.requested_hi),
    peer_requested: Boolean(iAmLo ? row.requested_hi : row.requested_lo),
    self_confirmed: Boolean(iAmLo ? row.confirmed_lo : row.confirmed_hi),
    peer_confirmed: Boolean(iAmLo ? row.confirmed_hi : row.confirmed_lo),
    relation_id: row.relation_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
  };
}

async function loadCandidate(db: D1DatabaseLike, candidateId: string): Promise<CandidateRow | null> {
  return db
    .prepare(
      `SELECT candidate_id, account_lo, account_hi, state, confirmed_lo, confirmed_hi,
              requested_lo, requested_hi, created_by, resolved_by, created_at, updated_at,
              expires_at, relation_id
         FROM pair_candidates WHERE candidate_id = ? LIMIT 1`,
    )
    .bind(candidateId)
    .first<CandidateRow>();
}

/** 惰性过期：只在读/写路径把已经超时的候选落成 expired，不依赖后台任务。 */
async function expireStale(db: D1DatabaseLike, now: number, candidateId?: string): Promise<void> {
  if (candidateId) {
    await db
      .prepare(
        `UPDATE pair_candidates SET state='expired', updated_at=?
          WHERE candidate_id=? AND state IN ${PENDING_STATES} AND expires_at <= ?`,
      )
      .bind(now, candidateId, now)
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE pair_candidates SET state='expired', updated_at=?
        WHERE state IN ${PENDING_STATES} AND expires_at <= ?`,
    )
    .bind(now, now)
    .run();
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (text.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* POST /v1/pairing/claims                                             */
/* ------------------------------------------------------------------ */

async function handleClaim(ctx: RouteContext, secret: string): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB!;

  const raw = await readRawBody(ctx.request);
  if (!raw.ok) return raw.response;
  const requestHash = await sha256Hex(raw.text);
  const headerKey = (ctx.request.headers.get("idempotency-key") ?? "").trim();
  const idempotencyKey = /^[A-Za-z0-9_-]{8,64}$/.test(headerKey) ? headerKey : `h:${requestHash}`;

  const stored = await db
    .prepare("SELECT request_hash, response_json FROM pair_idempotency WHERE account_id=? AND key=?")
    .bind(auth.account_id, idempotencyKey)
    .first<{ request_hash: string; response_json: string }>();
  if (stored) {
    if (stored.request_hash !== requestHash) {
      return errorResponse(409, "idempotency_mismatch", "同一 Idempotency-Key 的请求体不一致。");
    }
    return json(JSON.parse(stored.response_json) as unknown);
  }

  const body = parseJsonObject(raw.text);
  if (!body) return errorResponse(400, "invalid_json", "请求体不是合法 JSON 对象");
  const keys = Object.keys(body);
  if (keys.some((key) => key !== "code")) {
    return errorResponse(400, "unknown_field", "claim 只接受 code 字段");
  }
  if (!("code" in body)) return errorResponse(400, "missing_field", "claim 缺少 code 字段");
  if (typeof body["code"] !== "string") return errorResponse(400, "invalid_type", "code 必须是字符串");
  const code = body["code"].trim().toUpperCase();
  if (!CODE_PATTERN.test(code)) return errorResponse(400, "invalid_format", "配对码必须是 10 位大写字母数字");

  const now = nowSeconds();
  if (ctx.env.DISABLE_RATE_LIMIT !== "1") {
    const perAccount = await consumeRateLimit(
      db,
      `pair-claim:account:${auth.account_id}`,
      CLAIM_LIMIT_PER_ACCOUNT,
      CLAIM_WINDOW_SECONDS,
      now,
    );
    if (!perAccount.ok) return rateLimited(perAccount.retryAfter);
    const perIp = await consumeRateLimit(
      db,
      `pair-claim:ip:${await sha256Hex(requestIp(ctx.request))}`,
      CLAIM_LIMIT_PER_IP,
      CLAIM_WINDOW_SECONDS,
      now,
    );
    if (!perIp.ok) return rateLimited(perIp.retryAfter);
  }

  const hmac = await pairCodeHmac(secret, code);
  const codeRow = await db
    .prepare(
      `SELECT c.code_id, c.account_id, c.expires_at, c.used_at, c.revoked_at, a.status AS account_status
         FROM pair_codes c JOIN accounts a ON a.account_id = c.account_id
        WHERE c.code_hmac = ? LIMIT 1`,
    )
    .bind(hmac)
    .first<CodeRow>();
  if (!codeRow) return errorResponse(403, "pair_code_invalid", "配对码无效或已过期");
  if (codeRow.account_id === auth.account_id) return errorResponse(403, "self_claim", "不能使用自己生成的配对码");
  if (codeRow.used_at !== null) return errorResponse(409, "pair_code_replayed", "该配对码已被使用");
  if (codeRow.revoked_at !== null || codeRow.expires_at <= now) {
    return errorResponse(403, "pair_code_invalid", "配对码无效或已过期");
  }
  if (codeRow.account_status !== "active") return errorResponse(403, "pair_code_invalid", "配对码所属账号不可用");

  const peer = codeRow.account_id;
  const lo = auth.account_id < peer ? auth.account_id : peer;
  const hi = auth.account_id < peer ? peer : auth.account_id;
  const iAmLo = lo === auth.account_id;
  const expiresAt = now + CANDIDATE_TTL_SECONDS;

  const blocked = await db
    .prepare(
      `SELECT 1 AS found FROM blocks
        WHERE (blocker_account=? AND blocked_account=?) OR (blocker_account=? AND blocked_account=?) LIMIT 1`,
    )
    .bind(auth.account_id, peer, peer, auth.account_id)
    .first<{ found: number }>();
  if (blocked) return errorResponse(403, "blocked", "双方之间存在拉黑记录，无法配对");

  const relation = await db
    .prepare("SELECT status FROM relations WHERE account_lo=? AND account_hi=? LIMIT 1")
    .bind(lo, hi)
    .first<{ status: string }>();
  if (relation) {
    if (relation.status === "revoked") return errorResponse(403, "relation_revoked", "该关系已解绑，不能重新绑定");
    return errorResponse(409, "already_related", "两个账号已经存在关系");
  }
  const occupied = await db
    .prepare("SELECT 1 AS found FROM active_partners WHERE account_id IN (?, ?) LIMIT 1")
    .bind(auth.account_id, peer)
    .first<{ found: number }>();
  if (occupied) return errorResponse(409, "active_relation_exists", "其中一方已有生效中的关系");

  const candidateId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  let results: Awaited<ReturnType<D1DatabaseLike["batch"]>>;
  try {
    results = await db.batch([
      // 1. 码一次性：只有仍可用的码才写 claim 行（pair_requests.code_id 唯一）。
      db.prepare(
        `INSERT INTO pair_requests(request_id, from_account, to_account, code_id, created_at, expires_at)
         SELECT ?, ?, ?, c.code_id, ?, ? FROM pair_codes c
          WHERE c.code_hmac = ? AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at > ?`,
      ).bind(requestId, auth.account_id, peer, now, expiresAt, hmac, now),
      // 2. 标记已用（与上一条同事务；并发第二次 claim 只会看到 used_at 非空）。
      db.prepare(
        `UPDATE pair_codes SET used_at = ?
          WHERE code_hmac = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
      ).bind(now, hmac, now),
      // 3. 没有 pending 候选时新建（部分唯一索引之外再显式挡一层）。
      db.prepare(
        `INSERT INTO pair_candidates(candidate_id, account_lo, account_hi, state, created_by,
                                     requested_lo, requested_hi, created_at, updated_at, expires_at)
         SELECT ?, ?, ?, 'waiting_reciprocal', ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM pair_requests WHERE request_id = ?)
            AND NOT EXISTS (SELECT 1 FROM pair_candidates
                             WHERE account_lo = ? AND account_hi = ? AND state IN ${PENDING_STATES})`,
      ).bind(candidateId, lo, hi, auth.account_id, iAmLo ? 1 : 0, iAmLo ? 0 : 1, now, now, expiresAt, requestId, lo, hi),
      // 4. 对方先前已 claim 过我：补齐本次方向即进入双端确认。
      db.prepare(
        `UPDATE pair_candidates SET state='awaiting_confirmations', requested_lo=1, updated_at=?
          WHERE account_lo=? AND account_hi=? AND candidate_id <> ?
            AND state='waiting_reciprocal' AND requested_lo=0 AND requested_hi=1 AND expires_at > ?
            AND EXISTS (SELECT 1 FROM pair_requests WHERE request_id = ?)`,
      ).bind(now, lo, hi, candidateId, now, requestId),
      db.prepare(
        `UPDATE pair_candidates SET state='awaiting_confirmations', requested_hi=1, updated_at=?
          WHERE account_lo=? AND account_hi=? AND candidate_id <> ?
            AND state='waiting_reciprocal' AND requested_hi=0 AND requested_lo=1 AND expires_at > ?
            AND EXISTS (SELECT 1 FROM pair_requests WHERE request_id = ?)`,
      ).bind(now, lo, hi, candidateId, now, requestId),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unique constraint|constraint failed/i.test(message)) {
      return errorResponse(409, "pair_code_replayed", "该配对码已被使用");
    }
    return errorResponse(503, "pairing_unavailable", "配对暂时不可用，请重试");
  }
  if (changedRows(results[0]) === 0) {
    return errorResponse(409, "pair_code_replayed", "该配对码已被使用");
  }

  const createdCandidate = changedRows(results[2]) === 1;
  const row = createdCandidate
    ? await loadCandidate(db, candidateId)
    : await db
        .prepare(
          `SELECT * FROM pair_candidates
            WHERE account_lo=? AND account_hi=? AND state IN ${PENDING_STATES}
            ORDER BY updated_at DESC LIMIT 1`,
        )
        .bind(lo, hi)
        .first<CandidateRow>();
  if (!row) return errorResponse(503, "pairing_unavailable", "配对状态写入后不可读");

  const view = await candidateView(db, auth.account_id, row);
  const payload = JSON.stringify(view);
  await db
    .prepare("DELETE FROM pair_idempotency WHERE created_at <= ?")
    .bind(now - IDEMPOTENCY_TTL_SECONDS)
    .run();
  await db
    .prepare(
      `INSERT INTO pair_idempotency(account_id, key, request_hash, response_json, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id, key) DO UPDATE SET
         request_hash=excluded.request_hash, response_json=excluded.response_json, created_at=excluded.created_at`,
    )
    .bind(auth.account_id, idempotencyKey, requestHash, payload, now)
    .run();
  // 显式 Idempotency-Key 之外，同时登记请求体哈希别名：客户端丢了头也能安全重放。
  const bodyKey = `h:${requestHash}`;
  if (idempotencyKey !== bodyKey) {
    await db
      .prepare(
        `INSERT INTO pair_idempotency(account_id, key, request_hash, response_json, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account_id, key) DO NOTHING`,
      )
      .bind(auth.account_id, bodyKey, requestHash, payload, now)
      .run();
  }
  return json(view);
}

/* ------------------------------------------------------------------ */
/* GET /v1/pairing/candidates                                          */
/* ------------------------------------------------------------------ */

async function handleList(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB!;
  const now = nowSeconds();
  await expireStale(db, now);
  const rows = await db
    .prepare(
      `SELECT * FROM pair_candidates WHERE account_lo=? OR account_hi=?
        ORDER BY updated_at DESC LIMIT 20`,
    )
    .bind(auth.account_id, auth.account_id)
    .all<CandidateRow>();
  const candidates = [];
  for (const row of rows.results) candidates.push(await candidateView(db, auth.account_id, row));
  return json({ candidates });
}

/* ------------------------------------------------------------------ */
/* POST /v1/pairing/candidates/:id/{confirm,cancel,reject}             */
/* ------------------------------------------------------------------ */

async function handleConfirm(ctx: RouteContext, candidateId: string): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB!;
  const now = nowSeconds();
  await expireStale(db, now, candidateId);

  const row = await loadCandidate(db, candidateId);
  if (!row) return errorResponse(404, "candidate_not_found", "配对请求不存在");
  if (row.account_lo !== auth.account_id && row.account_hi !== auth.account_id) {
    return errorResponse(403, "forbidden", "无权操作该配对请求");
  }
  if (row.state === "active") return json(await candidateView(db, auth.account_id, row));
  if (row.state !== "awaiting_confirmations") {
    return errorResponse(409, "candidate_state_conflict", "当前配对状态不能确认", { state: row.state });
  }

  const relationId = crypto.randomUUID();
  try {
    await db.batch([
      db.prepare(
        `UPDATE pair_candidates SET confirmed_lo=1, updated_at=?
          WHERE candidate_id=? AND account_lo=? AND state='awaiting_confirmations'
            AND confirmed_lo=0 AND expires_at > ?`,
      ).bind(now, candidateId, auth.account_id, now),
      db.prepare(
        `UPDATE pair_candidates SET confirmed_hi=1, updated_at=?
          WHERE candidate_id=? AND account_hi=? AND state='awaiting_confirmations'
            AND confirmed_hi=0 AND expires_at > ?`,
      ).bind(now, candidateId, auth.account_id, now),
      // 双端都确认后才落 active；单端确认停在上一条 UPDATE。
      // relation_id 指向 relations，必须等关系行写进去之后才能落（外键立即生效）。
      db.prepare(
        `UPDATE pair_candidates SET state='active', updated_at=?
          WHERE candidate_id=? AND state='awaiting_confirmations'
            AND confirmed_lo=1 AND confirmed_hi=1 AND expires_at > ? AND relation_id IS NULL`,
      ).bind(now, candidateId, now),
      db.prepare(
        `INSERT INTO relations(relation_id, account_lo, account_hi, requested_by, status, created_at, updated_at)
         SELECT ?, account_lo, account_hi, created_by, 'active', ?, ?
           FROM pair_candidates WHERE candidate_id=? AND state='active' AND relation_id IS NULL`,
      ).bind(relationId, now, now, candidateId),
      db.prepare(
        `UPDATE pair_candidates SET relation_id=?
          WHERE candidate_id=? AND state='active' AND relation_id IS NULL`,
      ).bind(relationId, candidateId),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/blocked_partner/.test(message)) return errorResponse(409, "blocked", "双方之间存在拉黑记录，无法配对");
    if (/active_partner_conflict/.test(message)) {
      return errorResponse(409, "active_relation_exists", "其中一方已有生效中的关系");
    }
    if (/unique constraint|constraint failed/i.test(message)) {
      return errorResponse(409, "already_related", "两个账号已经存在关系");
    }
    return errorResponse(503, "pairing_unavailable", "配对暂时不可用，请重试");
  }

  const fresh = await loadCandidate(db, candidateId);
  if (!fresh) return errorResponse(503, "pairing_unavailable", "配对状态不可读");
  return json(await candidateView(db, auth.account_id, fresh));
}

async function handleResolve(ctx: RouteContext, candidateId: string, target: "cancelled" | "rejected"): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB!;
  const now = nowSeconds();
  await expireStale(db, now, candidateId);
  const row = await loadCandidate(db, candidateId);
  if (!row) return errorResponse(404, "candidate_not_found", "配对请求不存在");
  if (row.account_lo !== auth.account_id && row.account_hi !== auth.account_id) {
    return errorResponse(403, "forbidden", "无权操作该配对请求");
  }
  if (row.state === target) return json(await candidateView(db, auth.account_id, row));
  if (!row.state.startsWith("waiting_") && row.state !== "awaiting_confirmations") {
    return errorResponse(409, "candidate_state_conflict", "当前配对状态不能变更", { state: row.state });
  }
  const result = await db
    .prepare(
      `UPDATE pair_candidates SET state=?, resolved_by=?, updated_at=?
        WHERE candidate_id=? AND (account_lo=? OR account_hi=?)
          AND state IN ${PENDING_STATES}`,
    )
    .bind(target, auth.account_id, now, candidateId, auth.account_id, auth.account_id)
    .run();
  if (changedRows(result) !== 1) {
    return errorResponse(409, "candidate_state_conflict", "配对状态已被其他请求改变");
  }
  const fresh = await loadCandidate(db, candidateId);
  if (!fresh) return errorResponse(503, "pairing_unavailable", "配对状态不可读");
  return json(await candidateView(db, auth.account_id, fresh));
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

export async function pairingRoute(ctx: RouteContext): Promise<Response> {
  const configured = pairingConfigured(ctx);
  if (!configured.ok) return configured.response;
  const pathname = ctx.url.pathname;

  if (pathname === "/v1/pairing/claims") {
    if (ctx.request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "POST only");
    }
    return handleClaim(ctx, configured.secret);
  }
  if (pathname === "/v1/pairing/candidates") {
    if (ctx.request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "GET only");
    }
    return handleList(ctx);
  }
  const match = /^\/v1\/pairing\/candidates\/([^/]+)\/(confirm|cancel|reject)$/.exec(pathname);
  if (match) {
    if (ctx.request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "POST only");
    }
    const candidateId = match[1] ?? "";
    if (!UUID_PATTERN.test(candidateId)) {
      return errorResponse(400, "invalid_format", "candidate_id 必须是 UUID");
    }
    if (match[2] === "confirm") return handleConfirm(ctx, candidateId);
    return handleResolve(ctx, candidateId, match[2] === "cancel" ? "cancelled" : "rejected");
  }
  return errorResponse(404, "not_found", "未知配对路由");
}

/** 供 /health 与文档引用，避免常量散落。 */
export const PAIRING_LIMITS = {
  candidate_ttl_seconds: CANDIDATE_TTL_SECONDS,
  claim_attempts_per_10_minutes_per_account: CLAIM_LIMIT_PER_ACCOUNT,
  claim_attempts_per_10_minutes_per_ip: CLAIM_LIMIT_PER_IP,
} as const;
