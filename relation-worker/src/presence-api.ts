/**
 * M2 Presence 端点：
 *   PUT /v1/presence
 *   GET /v1/presence/:relation_id?since_seq=
 *
 * D1 以 account_id 为单行快照；客户端 seq 严格单调，旧 seq 不覆盖新状态。
 */

import { authenticate } from "./auth.ts";
import {
  PRESENCE_OFFLINE_SECONDS,
  RATE_LIMITS,
  UUID_PATTERN,
  validatePetPresence,
  type NetworkAction,
  type PetCharacter,
  type PetPresence,
  type SleepMode,
} from "./contracts.ts";
import { changedRows, nowSeconds, type D1DatabaseLike, type Env } from "./db.ts";
import { errorResponse, json, readJsonBody, validationError, type RouteContext } from "./http.ts";
import { getActiveRelationForAccount } from "./relation-access.ts";
import { checkInterval, checkWindow } from "./rate-limit.ts";

interface PresenceRow {
  account_id: string;
  character_id: string;
  online: number;
  action: string;
  energy: number;
  mood: number;
  bond: number;
  focus: number;
  sleep_mode: string | null;
  status_text: string | null;
  updated_at: number;
  seq: number;
}

interface AccountRow {
  display_name: string;
}

function requireDb(ctx: RouteContext): D1DatabaseLike | Response {
  if (!ctx.env.DB) {
    return errorResponse(500, "db_unavailable", "D1 未配置");
  }
  return ctx.env.DB;
}

function parseSinceSeq(value: string | null): number | null {
  if (value === null || value === "") return 0;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function rateLimited(retryAfter: number): Response {
  return errorResponse(429, "rate_limited", `请求过于频繁，请在 ${retryAfter}s 后重试`, {
    retry_after_seconds: retryAfter,
  });
}

export async function handlePresencePut(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = requireDb(ctx);
  if (db instanceof Response) return db;

  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const result = validatePetPresence(body.value, { mode: "put" });
  if (!result.ok) return validationError(400, result.issues, "PetPresence 校验失败");
  const presence = result.value;

  const relation = await getActiveRelationForAccount(
    db,
    presence.relation_id,
    auth.account_id,
  );
  if (!relation.ok) {
    return relation.kind === "revoked"
      ? errorResponse(403, "relation_revoked", "关系已解绑")
      : errorResponse(403, "forbidden", "无权访问该关系");
  }

  const interval = checkInterval(
    `presence-put:${auth.device_id}`,
    RATE_LIMITS.presencePutMinIntervalSeconds,
    Date.now(),
    ctx.env,
  );
  if (!interval.ok) return rateLimited(interval.retryAfter);

  const now = nowSeconds();
  const statusText = presence.status_text ?? null;
  const applied = await db
    .prepare(
      `INSERT INTO presence_snapshots (
         account_id, character_id, online, action, energy, mood, bond, focus,
         sleep_mode, status_text, updated_at, seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         character_id = excluded.character_id,
         online = excluded.online,
         action = excluded.action,
         energy = excluded.energy,
         mood = excluded.mood,
         bond = excluded.bond,
         focus = excluded.focus,
         sleep_mode = excluded.sleep_mode,
         status_text = excluded.status_text,
         updated_at = excluded.updated_at,
         seq = excluded.seq
       WHERE excluded.seq > presence_snapshots.seq`,
    )
    .bind(
      auth.account_id,
      presence.character_id,
      presence.online ? 1 : 0,
      presence.action,
      presence.vitals.energy,
      presence.vitals.mood,
      presence.vitals.bond,
      presence.vitals.focus,
      presence.sleep_mode,
      statusText,
      now,
      presence.seq,
    )
    .run();
  const wrote = changedRows(applied) > 0;
  if (wrote) {
    return json({ seq: presence.seq, updated_at: now, applied: true });
  }

  const current = await db
    .prepare(
      "SELECT seq, updated_at FROM presence_snapshots WHERE account_id = ? LIMIT 1",
    )
    .bind(auth.account_id)
    .first<{ seq: number; updated_at: number }>();
  return json({
    seq: current?.seq ?? presence.seq,
    updated_at: current?.updated_at ?? now,
    applied: false,
  });
}

export async function handlePresenceGet(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = requireDb(ctx);
  if (db instanceof Response) return db;

  const relationId = ctx.params["relation_id"] ?? "";
  if (!UUID_PATTERN.test(relationId)) {
    return errorResponse(400, "invalid_format", "relation_id 必须是 UUID");
  }
  const sinceSeq = parseSinceSeq(ctx.url.searchParams.get("since_seq"));
  if (sinceSeq === null) {
    return errorResponse(400, "invalid_format", "since_seq 必须是非负整数");
  }

  const relation = await getActiveRelationForAccount(db, relationId, auth.account_id);
  if (!relation.ok) {
    return relation.kind === "revoked"
      ? errorResponse(403, "relation_revoked", "关系已解绑")
      : errorResponse(403, "forbidden", "无权访问该关系");
  }

  const limit = checkWindow(
    `presence-get:${auth.device_id}`,
    RATE_LIMITS.getRequestsPerMinutePerDevice,
    60,
    Date.now(),
    ctx.env,
  );
  if (!limit.ok) return rateLimited(limit.retryAfter);

  const row = await db
    .prepare("SELECT * FROM presence_snapshots WHERE account_id = ? LIMIT 1")
    .bind(relation.relation.peer_account_id)
    .first<PresenceRow>();
  if (!row) return json({ peer: null });

  const account = await db
    .prepare("SELECT display_name FROM accounts WHERE account_id = ? LIMIT 1")
    .bind(relation.relation.peer_account_id)
    .first<AccountRow>();
  const now = nowSeconds();
  const online = row.online === 1 && now - row.updated_at <= PRESENCE_OFFLINE_SECONDS;
  const peer: PetPresence = {
    account_id: row.account_id,
    display_name: account?.display_name ?? "对方",
    character_id: row.character_id as PetCharacter,
    online,
    action: row.action as NetworkAction,
    vitals: {
      energy: row.energy,
      mood: row.mood,
      bond: row.bond,
      focus: row.focus,
    },
    sleep_mode: row.sleep_mode as SleepMode | null,
    updated_at: row.updated_at,
    seq: row.seq,
  };
  if (row.status_text !== null) peer.status_text = row.status_text;
  return json({ peer, since_seq: sinceSeq });
}
