/**
 * M1 Relations：8 位一次性邀请码、接受、列表、解绑。
 *
 * 契约要点：
 *  - 邀请码 8 位数字、10 分钟过期、哈希入库、一次性；重放 409；
 *  - 每账号每 10 分钟最多 5 次邀请；
 *  - 接受失败统一 403（不区分不存在/过期），重放单独 409；
 *  - 关系按 account_lo/account_hi 字典序唯一；解绑保留审计行，再访问 403。
 */

import {
  MAX_ACCOUNTS,
  RATE_LIMITS,
  UUID_PATTERN,
  type PetCharacter,
  type RelationAcceptResponse,
  type RelationInviteResponse,
  type RelationPeerPreview,
  type RelationSummary,
} from "./contracts.ts";
import { nowSeconds, changedRows, type D1DatabaseLike } from "./db.ts";
import { errorResponse, json, readJsonBody, validationError, type RouteContext } from "./http.ts";
import { authenticate, sha256Hex } from "./auth.ts";
import { validateAcceptBody, validateEmptyBody } from "./validation.ts";

const INVITE_TTL_SECONDS = 10 * 60;
const INVITE_WINDOW_SECONDS = 10 * 60;
const INVITE_WINDOW_LIMIT = RATE_LIMITS.relationInvitePer10MinutesPerAccount;
const INVITE_CODE_PATTERN = /^\d{8}$/;

interface RelationRow {
  relation_id: string;
  account_lo: string;
  account_hi: string;
  status: string;
  updated_at: number;
}

interface RelationInviteRow {
  invite_id: string;
  inviter_account_id: string;
  expires_at: number;
  used_at: number | null;
}

function isDbPresent(db: D1DatabaseLike | undefined): db is D1DatabaseLike {
  return Boolean(db);
}

function unauthorized(response: Response): Response {
  return response;
}

function generateInviteCode(): string {
  const value = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
  return String(value % 100_000_000).padStart(8, "0");
}

async function findRelation(
  db: D1DatabaseLike,
  accountLo: string,
  accountHi: string,
): Promise<{ relation_id: string; status: string } | null> {
  return db
    .prepare("SELECT relation_id, status FROM relations WHERE account_lo = ? AND account_hi = ? LIMIT 1")
    .bind(accountLo, accountHi)
    .first<{ relation_id: string; status: string }>();
}

export async function peerPreview(db: D1DatabaseLike, peerAccountId: string): Promise<RelationPeerPreview> {
  const account = await db
    .prepare("SELECT display_name FROM accounts WHERE account_id = ? LIMIT 1")
    .bind(peerAccountId)
    .first<{ display_name: string }>();
  const presence = await db
    .prepare("SELECT character_id FROM presence_snapshots WHERE account_id = ? LIMIT 1")
    .bind(peerAccountId)
    .first<{ character_id: string }>();
  const character = presence?.character_id;
  const characterId: PetCharacter =
    character === "xiaobai" || character === "xiaojimao" || character === "duo" ? character : "unknown";
  return {
    account_id: peerAccountId,
    display_name: account?.display_name ?? "对方",
    character_id: characterId,
  };
}

/* ------------------------------------------------------------------ */
/* POST /v1/relations/invite                                           */
/* ------------------------------------------------------------------ */

export async function handleRelationInvite(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return unauthorized(auth.response);

  const body = await readJsonBody(ctx.request, { allowEmpty: true });
  if (!body.ok) return body.response;
  const parsed = validateEmptyBody(body.value);
  if (!parsed.ok) return validationError(400, parsed.issues, "邀请请求不接受任何字段");

  const db = ctx.env.DB;
  if (!isDbPresent(db)) return errorResponse(503, "database_unavailable", "D1 未绑定，无法生成邀请码");

  const now = nowSeconds();
  const windowStart = now - INVITE_WINDOW_SECONDS;
  const expiresAt = now + INVITE_TTL_SECONDS;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = generateInviteCode();
    const codeHash = await sha256Hex(code);
    const exists = await db
      .prepare("SELECT 1 AS found FROM relation_invites WHERE code_hash = ? LIMIT 1")
      .bind(codeHash)
      .first<{ found: number }>();
    if (exists) continue;
    try {
      // 关键：配额计数与插入在同一条写语句里，10 个并发只会成功 5 个；
      // 先 count 再 insert 会让并发请求都看到旧计数。
      const inserted = await db
        .prepare(
          `INSERT INTO relation_invites
             (invite_id, inviter_account_id, code_hash, expires_at, used_at, created_at)
           SELECT ?, ?, ?, ?, NULL, ?
            WHERE (
              SELECT COUNT(*) FROM relation_invites
               WHERE inviter_account_id = ? AND created_at > ?
            ) < ?`,
        )
        .bind(
          crypto.randomUUID(),
          auth.account_id,
          codeHash,
          expiresAt,
          now,
          auth.account_id,
          windowStart,
          INVITE_WINDOW_LIMIT,
        )
        .run();
      if (changedRows(inserted) === 0) {
        return errorResponse(429, "rate_limited", "邀请码生成过于频繁", {
          retry_after_seconds: INVITE_WINDOW_SECONDS,
        });
      }
      const payload: RelationInviteResponse = { code, expires_at: expiresAt };
      return json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/unique constraint|constraint failed/i.test(message)) {
        return errorResponse(500, "internal_error", "邀请码写入失败");
      }
    }
  }
  return errorResponse(500, "internal_error", "邀请码生成冲突，请重试");
}

/* ------------------------------------------------------------------ */
/* POST /v1/relations/accept                                           */
/* ------------------------------------------------------------------ */

export async function handleRelationAccept(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return unauthorized(auth.response);

  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const parsed = validateAcceptBody(body.value);
  if (!parsed.ok) return validationError(400, parsed.issues, "接受邀请请求校验失败");

  const code = parsed.value.code;
  if (!INVITE_CODE_PATTERN.test(code)) {
    return errorResponse(400, "invalid_format", "邀请码必须是 8 位数字");
  }

  const db = ctx.env.DB;
  if (!isDbPresent(db)) return errorResponse(503, "database_unavailable", "D1 未绑定，无法接受邀请");

  const now = nowSeconds();
  const codeHash = await sha256Hex(code);
  const invite = await db
    .prepare(
      "SELECT invite_id, inviter_account_id, expires_at, used_at FROM relation_invites WHERE code_hash = ? LIMIT 1",
    )
    .bind(codeHash)
    .first<RelationInviteRow>();
  if (!invite) return errorResponse(403, "invite_invalid", "邀请码无效或已过期");
  if (invite.used_at !== null) return errorResponse(409, "invite_replayed", "该邀请码已被使用");
  if (invite.expires_at <= now) return errorResponse(403, "invite_expired", "邀请码已过期");
  if (invite.inviter_account_id === auth.account_id) {
    return errorResponse(403, "self_invite", "不能接受自己生成的邀请码");
  }

  const inviter = await db
    .prepare("SELECT account_id, status FROM accounts WHERE account_id = ? LIMIT 1")
    .bind(invite.inviter_account_id)
    .first<{ account_id: string; status: string }>();
  if (!inviter || inviter.status !== "active") {
    return errorResponse(403, "invite_invalid", "邀请码所属账号不可用");
  }

  const inviterId = invite.inviter_account_id;
  const lo = auth.account_id < inviterId ? auth.account_id : inviterId;
  const hi = auth.account_id < inviterId ? inviterId : auth.account_id;
  const existing = await findRelation(db, lo, hi);
  if (existing) {
    if (existing.status === "revoked") {
      return errorResponse(403, "relation_revoked", "该关系已解绑，不能重新绑定");
    }
    return errorResponse(403, "already_related", "两个账号已经存在关系");
  }

  const claimed = await db
    .prepare("UPDATE relation_invites SET used_at = ? WHERE invite_id = ? AND used_at IS NULL")
    .bind(now, invite.invite_id)
    .run();
  const changed = changedRows(claimed);
  if (changed !== 1) return errorResponse(409, "invite_replayed", "该邀请码已被使用");

  const relationId = crypto.randomUUID();
  try {
    await db
      .prepare(
        `INSERT INTO relations
           (relation_id, account_lo, account_hi, requested_by, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .bind(relationId, lo, hi, inviterId, now, now)
      .run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unique constraint|constraint failed/i.test(message)) {
      return errorResponse(403, "already_related", "两个账号已经存在关系");
    }
    return errorResponse(500, "internal_error", "关系写入失败");
  }

  const payload: RelationAcceptResponse = {
    relation_id: relationId,
    peer: await peerPreview(db, inviterId),
  };
  return json(payload);
}

/* ------------------------------------------------------------------ */
/* GET /v1/relations                                                   */
/* ------------------------------------------------------------------ */

export async function handleRelationList(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return unauthorized(auth.response);

  const db = ctx.env.DB;
  if (!isDbPresent(db)) return errorResponse(503, "database_unavailable", "D1 未绑定，无法读取关系");

  const rows = await db
    .prepare(
      `SELECT relation_id, account_lo, account_hi, status, updated_at
         FROM relations
        WHERE account_lo = ? OR account_hi = ?
        ORDER BY updated_at DESC`,
    )
    .bind(auth.account_id, auth.account_id)
    .all<RelationRow>();

  const items: RelationSummary[] = [];
  for (const row of rows.results) {
    const peerAccountId = row.account_lo === auth.account_id ? row.account_hi : row.account_lo;
    items.push({
      relation_id: row.relation_id,
      peer: await peerPreview(db, peerAccountId),
      status: row.status as RelationSummary["status"],
    });
  }
  return json(items);
}

/* ------------------------------------------------------------------ */
/* DELETE /v1/relations/:id                                            */
/* ------------------------------------------------------------------ */

export async function handleRelationDelete(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return unauthorized(auth.response);

  const relationId = ctx.params["id"] ?? "";
  if (!UUID_PATTERN.test(relationId)) {
    return errorResponse(400, "invalid_format", "relation_id 必须是 UUID");
  }

  const db = ctx.env.DB;
  if (!isDbPresent(db)) return errorResponse(503, "database_unavailable", "D1 未绑定，无法解绑");

  const row = await db
    .prepare("SELECT relation_id, account_lo, account_hi, status FROM relations WHERE relation_id = ? LIMIT 1")
    .bind(relationId)
    .first<RelationRow>();
  if (!row || (row.account_lo !== auth.account_id && row.account_hi !== auth.account_id)) {
    return errorResponse(403, "forbidden", "无权操作该关系");
  }
  if (row.status === "revoked") {
    return errorResponse(403, "relation_revoked", "该关系已解绑");
  }

  const now = nowSeconds();
  const results = await db.batch([
    db.prepare("UPDATE relations SET status = 'revoked', updated_at = ? WHERE relation_id = ? AND status <> 'revoked'").bind(now, relationId),
    db.prepare("UPDATE soccer_matches SET status='aborted', end_reason='revoked', updated_at=? WHERE relation_id=? AND status='playing'").bind(now, relationId),
    db.prepare("UPDATE soccer_invitations SET state='aborted', version=version+1, updated_at=? WHERE relation_id=? AND state='pending'").bind(now, relationId),
    db.prepare("UPDATE pair_candidates SET state='cancelled', updated_at=? WHERE account_lo=? AND account_hi=? AND state IN ('waiting_reciprocal','awaiting_confirmations')").bind(now, row.account_lo, row.account_hi),
    // 已 active 的历史候选随关系一起落终态，避免配对列表继续显示「已配对」。
    db.prepare("UPDATE pair_candidates SET state='cancelled', updated_at=? WHERE account_lo=? AND account_hi=? AND state='active'").bind(now, row.account_lo, row.account_hi),
    db.prepare("UPDATE rtc_signals SET consumed_at=? WHERE consumed_at IS NULL AND session_id IN (SELECT session_id FROM rtc_sessions WHERE relation_id=?)").bind(now, relationId),
    db.prepare("UPDATE rtc_sessions SET state='closed', closed_at=? WHERE relation_id=? AND closed_at IS NULL").bind(now, relationId),
  ]);
  const result = results[0];
  if (changedRows(result) === 0) {
    return errorResponse(403, "relation_revoked", "该关系已解绑");
  }

  return json({ relation_id: relationId, status: "revoked" });
}

/** M1 的账号上限常量随响应暴露，便于客户端提前提示。 */
export const RELATION_MAX_ACCOUNTS = MAX_ACCOUNTS;
