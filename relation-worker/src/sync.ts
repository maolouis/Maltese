/**
 * T-70 云端待办双向同步引擎（RESEARCH §3.5 三表方案定稿）。
 *
 * 表：sync_items / sync_ops / sync_state（迁移文件 0005_sync.sql，物理列 summary ↔ 线上 JSON title）。
 *
 * 一致性：
 * - 单批 ≤20 ops 原子 batch：先条件 upsert sync_items 再插入 sync_ops 占坑，最后推进 sync_state.sync_seq；
 * - LWW 比较键 (updated_at_ms, op_id)：仅当更新键字典序更大且 op_id 未见过才写入，否则 stale 返回服务端规范行；
 * - 幂等：sync_ops PK(account_id, op_id) 去重窗口 7 天（batch 内逐对「upsert → insert ops」保证同批重复 op_id 第二次为 stale）；
 * - 分页：keyset（server_seq > cursor）无 OFFSET，next_seq 为本页最后一条 server_seq（空页回显请求游标）；
 *   snapshot 同时返回全局 todo_seq 与 manifest，客户端只能用 next_seq 续拉；
 * - reset_required：仅对非 0 游标判断（游标 0 永远允许全量重建，防客户端 rebuildFromServer 死循环）；
 *   tombstone_floor_seq 无空洞推进（永不超过未过期墓碑最小 seq - 1），墓碑保留 90 天、墓碑正文立即擦除为 ''。
 *
 * 安全：所有错误 message/detail 静态；SQL 全部参数绑定（IN 子句只展开 ? 占位符，绝不拼接 item_id）；日志零正文。
 */

import { authenticate } from "./auth.ts";
import { isPlainObject, utf8Bytes } from "./core.ts";
import { consumeRateLimit } from "./durable-rate-limit.ts";
import { errorResponse, json, readJsonBody, type RouteContext } from "./http.ts";
import type { D1DatabaseLike } from "./db.ts";
import {
  OP_RETENTION_MS,
  parseManifestPutBody,
  parsePullQuery,
  parsePushRequest,
  parseSnapshotQuery,
  TOMBSTONE_RETENTION_MS,
  type ManifestEntryWire,
  type ValidatedSyncOp,
} from "./sync-validation.ts";

export const PAGE_BYTE_BUDGET = 48 * 1024;
export const SYNC_REQUEST_BODY_MAX_BYTES = 16 * 1024;
export const GC_INTERVAL_MS = 10 * 60 * 1000;

const DEFAULT_MANIFEST_JSON = '{"seq":0,"updated_at_ms":0,"entries":[]}';

interface SyncStateRow {
  account_id: string;
  sync_seq: number;
  tombstone_floor_seq: number;
  manifest_seq: number;
  manifest_updated_at_ms: number;
  manifest_json: string;
  last_cleanup_ms: number;
}

interface SyncItemRow {
  account_id: string;
  item_id: string;
  summary: string;
  completed: number;
  created_at_ms: number;
  completed_at_ms: number | null;
  started_at_ms: number | null;
  active_since_ms: number | null;
  elapsed_ms: number;
  updated_at_ms: number;
  server_seq: number;
  last_op_id: string;
  deleted: number;
  purge_after_ms: number | null;
  updated_by_device_id: string | null;
}

export interface WireTodoItem {
  id: string;
  title: string;
  completed: boolean;
  created_at: number;
  completed_at: number | null;
  started_at: number | null;
  active_since: number | null;
  elapsed_ms: number;
  updated_at_ms: number;
  deleted: boolean;
  server_seq: number;
  updated_by_device_id: string | null;
}

export function rowToWireTodoItem(row: SyncItemRow): WireTodoItem {
  const deleted = Number(row.deleted) === 1;
  return {
    id: String(row.item_id),
    title: deleted ? "" : String(row.summary),
    completed: Number(row.completed) === 1,
    created_at: Number(row.created_at_ms),
    completed_at: row.completed_at_ms === null || row.completed_at_ms === undefined ? null : Number(row.completed_at_ms),
    started_at: row.started_at_ms === null || row.started_at_ms === undefined ? null : Number(row.started_at_ms),
    active_since: row.active_since_ms === null || row.active_since_ms === undefined ? null : Number(row.active_since_ms),
    elapsed_ms: Number(row.elapsed_ms ?? 0),
    updated_at_ms: Number(row.updated_at_ms),
    deleted,
    server_seq: Number(row.server_seq),
    updated_by_device_id: row.updated_by_device_id === null || row.updated_by_device_id === undefined ? null : String(row.updated_by_device_id),
  };
}

function parseManifestJson(raw: string): { seq: number; updated_at_ms: number; entries: ManifestEntryWire[] } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed) && typeof parsed.seq === "number" && typeof parsed.updated_at_ms === "number" && Array.isArray(parsed.entries)) {
      return {
        seq: Number(parsed.seq),
        updated_at_ms: Number(parsed.updated_at_ms),
        entries: parsed.entries as ManifestEntryWire[],
      };
    }
  } catch {
    // 回退默认空清单（静态常量，不含任何异常消息）
  }
  return { seq: 0, updated_at_ms: 0, entries: [] };
}

async function readSyncState(db: D1DatabaseLike, accountId: string): Promise<SyncStateRow> {
  const row = await db
    .prepare("SELECT account_id, sync_seq, tombstone_floor_seq, manifest_seq, manifest_updated_at_ms, manifest_json, last_cleanup_ms FROM sync_state WHERE account_id = ?")
    .bind(accountId)
    .first<SyncStateRow>();
  return row ?? {
    account_id: accountId,
    sync_seq: 0,
    tombstone_floor_seq: 0,
    manifest_seq: 0,
    manifest_updated_at_ms: 0,
    manifest_json: DEFAULT_MANIFEST_JSON,
    last_cleanup_ms: 0,
  };
}

function rateLimitResponse(retryAfter: number): Response {
  const seconds = Math.max(1, Math.floor(retryAfter));
  return json(
    { error: { code: "rate_limited", message: "Too many requests.", retry_after_seconds: seconds, retry_after: seconds } },
    429,
    { "retry-after": String(seconds) },
  );
}

async function enforceLimit(
  db: D1DatabaseLike,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<Response | null> {
  const result = await consumeRateLimit(db, key, limit, windowSeconds);
  return result.ok ? null : rateLimitResponse(result.retryAfter);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: { code: "method_not_allowed", message: `Allowed method: ${allow}` } }, 405, { allow });
}

function syncDisabled(): Response {
  return json(
    { error: { code: "sync_disabled", message: "Todo sync is temporarily disabled.", retry_after_seconds: 1800, retry_after: 1800 } },
    503,
    { "retry-after": "1800" },
  );
}

function invalidRequest(issues: { field: string; code: string; detail: string }[]): Response {
  return json({ error: { code: "invalid_body", message: "Invalid sync request.", issues } }, 400);
}

type SyncRouteKind = "snapshot" | "pull" | "push" | "manifest" | "clear";

function resolveSyncRoute(pathname: string): SyncRouteKind | null {
  switch (pathname) {
    case "/v1/sync/snapshot":
      return "snapshot";
    case "/v1/sync/pull":
    case "/v1/sync/todos":
      return "pull";
    case "/v1/sync/push":
    case "/v1/sync/todos/push":
      return "push";
    case "/v1/sync/mobile-manifest":
    case "/v1/sync/manifest":
      return "manifest";
    case "/v1/sync/data":
      return "clear";
    default:
      return null;
  }
}

/**
 * 惰性 GC（主请求成功后才调用；任何失败都吞掉不影响同步结果）：
 * 按 RESEARCH §3.5.4 无空洞水位算法：
 * 1. 安全水位 H = 未过期墓碑最小 server_seq - 1（无未过期墓碑则为当前 sync_seq）；
 * 2. 仅当本次确有合格过期墓碑（purge_after_ms < now AND server_seq <= H）时才删除，并取所选最大 server_seq 记为 S；
 *    以 server_seq <= S 一次删净（保证 (-∞, S] 内绝无任何残留墓碑——凡未过期墓碑 server_seq 必 > H >= S），
 *    并原子执行 tombstone_floor_seq = MAX(tombstone_floor_seq, S)；若本次无合格墓碑则不碰 floor；
 * 3. 清理 7 天前的 sync_ops；4. 记录 last_cleanup_ms（节流间隔 10 分钟）。
 * 数学保证：历史上所有被物理清除的墓碑 server_seq 均 <= tombstone_floor_seq；
 * 故游标 c >= floor 的客户端绝不会漏收任何已删墓碑（cursor=0 全量重建另由 checkReset 豁免）。
 */
export async function runSyncGcIfDue(db: D1DatabaseLike, accountId: string, nowMs: number): Promise<boolean> {
  const state = await readSyncState(db, accountId);
  if (Number(state.last_cleanup_ms) > 0 && nowMs - Number(state.last_cleanup_ms) < GC_INTERVAL_MS) return false;

  const hRow = await db
    .prepare(
      `SELECT COALESCE(
                (SELECT MIN(server_seq) - 1 FROM sync_items WHERE account_id = ? AND deleted = 1 AND purge_after_ms >= ?),
                (SELECT sync_seq FROM sync_state WHERE account_id = ?)
              ) AS h`,
    )
    .bind(accountId, nowMs, accountId)
    .first<{ h: number | null }>();
  const h = Number(hRow?.h ?? 0);

  const candidates = await db
    .prepare(
      `SELECT server_seq FROM sync_items
        WHERE account_id = ? AND deleted = 1 AND purge_after_ms < ? AND server_seq <= ?
        ORDER BY server_seq ASC LIMIT 500`,
    )
    .bind(accountId, nowMs, h)
    .all<{ server_seq: number }>();
  const picked = candidates.results ?? [];
  const lastRow = picked[picked.length - 1];
  const targetSeq = lastRow ? Number(lastRow.server_seq) : null;

  const statements: ReturnType<D1DatabaseLike["prepare"]>[] = [];
  if (targetSeq !== null && targetSeq > 0) {
    statements.push(
      db
        .prepare("DELETE FROM sync_items WHERE account_id = ? AND deleted = 1 AND purge_after_ms < ? AND server_seq <= ?")
        .bind(accountId, nowMs, targetSeq),
      db
        .prepare("UPDATE sync_state SET tombstone_floor_seq = MAX(tombstone_floor_seq, ?) WHERE account_id = ?")
        .bind(targetSeq, accountId),
    );
  }
  statements.push(
    db
      .prepare("DELETE FROM sync_ops WHERE account_id = ? AND created_at_ms < ?")
      .bind(accountId, nowMs - OP_RETENTION_MS),
    db
      .prepare("UPDATE sync_state SET last_cleanup_ms = ? WHERE account_id = ?")
      .bind(nowMs, accountId),
  );
  await db.batch(statements);
  return true;
}

/**
 * Keyset 分页（带 48KB 字节预算，返回 <= limit 条且 JSON 不超过预算，至少装 1 条）。
 */
async function queryItemPage(
  db: D1DatabaseLike,
  accountId: string,
  cursor: number,
  limit: number,
  byteBudget: number,
): Promise<{ page: WireTodoItem[]; nextSeq: number; hasMore: boolean }> {
  const rows = await db
    .prepare("SELECT * FROM sync_items WHERE account_id = ? AND server_seq > ? ORDER BY server_seq ASC LIMIT ?")
    .bind(accountId, cursor, limit + 1)
    .all<SyncItemRow>();

  const candidates = rows.results ?? [];
  const page: WireTodoItem[] = [];
  let bytes = 2; // JSON 数组 [] 开闭括号
  for (const row of candidates) {
    if (page.length >= limit) break;
    const wire = rowToWireTodoItem(row);
    const itemBytes = utf8Bytes(JSON.stringify(wire)) + (page.length > 0 ? 1 : 0);
    if (page.length >= 1 && bytes + itemBytes > byteBudget) break;
    page.push(wire);
    bytes += itemBytes;
  }

  const nextSeq = page.length > 0 ? page[page.length - 1]!.server_seq : cursor;
  const moreRow = await db
    .prepare("SELECT server_seq FROM sync_items WHERE account_id = ? AND server_seq > ? ORDER BY server_seq ASC LIMIT 1")
    .bind(accountId, nextSeq)
    .first<{ server_seq: number }>();
  const hasMore = moreRow !== null;
  return { page, nextSeq, hasMore };
}

function checkReset(cursor: number, state: SyncStateRow, liveRowCount: number | null): { reset: true; reason: string } | { reset: false } {
  if (cursor <= 0) return { reset: false };
  if (cursor < Number(state.tombstone_floor_seq)) {
    const cleared =
      Number(state.tombstone_floor_seq) === Number(state.sync_seq) &&
      (liveRowCount === null || liveRowCount === 0);
    return { reset: true, reason: cleared ? "cloud_cleared" : "retention_expired" };
  }
  if (cursor > Number(state.sync_seq)) {
    return { reset: true, reason: "cursor_ahead" };
  }
  return { reset: false };
}

export async function handleSyncSnapshot(ctx: RouteContext, db: D1DatabaseLike, accountId: string, nowMs: number): Promise<Response> {
  const parsed = parseSnapshotQuery(ctx.url);
  if (!parsed.ok) return invalidRequest(parsed.issues);
  const { todoSeq, manifestSeq } = parsed.value;
  void manifestSeq; // manifest 每次返回最新规范 JSON，客户端可用 manifest.seq 判断变化

  const state = await readSyncState(db, accountId);
  const manifest = parseManifestJson(state.manifest_json);
  const manifestBytes = utf8Bytes(JSON.stringify(manifest));
  const budget = Math.max(4096, PAGE_BYTE_BUDGET - manifestBytes - 1024);

  let reset = checkReset(todoSeq, state, null);
  if (reset.reset && reset.reason === "retention_expired") {
    const countRow = await db
      .prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ?")
      .bind(accountId)
      .first<{ n: number }>();
    const count = Number(countRow?.n ?? 0);
    reset = checkReset(todoSeq, state, count);
  }
  if (reset.reset) {
    return json({
      server_time_ms: nowMs,
      todo_seq: Number(state.sync_seq),
      next_seq: 0,
      todo_has_more: false,
      reset_required: true,
      reset_reason: reset.reason,
      todos: [],
      mobile_manifest: manifest,
    });
  }

  const { page, nextSeq, hasMore } = await queryItemPage(db, accountId, todoSeq, 200, budget);
  return json({
    server_time_ms: nowMs,
    todo_seq: Number(state.sync_seq),
    next_seq: nextSeq,
    todo_has_more: hasMore,
    reset_required: false,
    reset_reason: null,
    todos: page,
    mobile_manifest: manifest,
  });
}

export async function handleSyncPull(ctx: RouteContext, db: D1DatabaseLike, accountId: string, nowMs: number): Promise<Response> {
  const parsed = parsePullQuery(ctx.url);
  if (!parsed.ok) return invalidRequest(parsed.issues);
  const { sinceSeq, limit } = parsed.value;

  const state = await readSyncState(db, accountId);
  let reset = checkReset(sinceSeq, state, null);
  if (reset.reset && reset.reason === "retention_expired") {
    const countRow = await db
      .prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ?")
      .bind(accountId)
      .first<{ n: number }>();
    reset = checkReset(sinceSeq, state, Number(countRow?.n ?? 0));
  }
  if (reset.reset) {
    return json({
      server_time_ms: nowMs,
      items: [],
      next_seq: 0,
      has_more: false,
      reset_required: true,
      reset_reason: reset.reason,
    });
  }

  const budget = PAGE_BYTE_BUDGET - 1024;
  const { page, nextSeq, hasMore } = await queryItemPage(db, accountId, sinceSeq, limit, budget);
  return json({
    server_time_ms: nowMs,
    items: page,
    next_seq: nextSeq,
    has_more: hasMore,
    reset_required: false,
    reset_reason: null,
  });
}

export async function handleSyncPush(ctx: RouteContext, db: D1DatabaseLike, accountId: string, deviceId: string, nowMs: number): Promise<Response> {
  const body = await readJsonBody(ctx.request, { maxBytes: SYNC_REQUEST_BODY_MAX_BYTES });
  if (!body.ok) return body.response;

  const parsed = parsePushRequest(body.value, nowMs);
  if (!parsed.ok) return invalidRequest(parsed.issues);
  const ops: ValidatedSyncOp[] = parsed.value;
  const purgeAfterByIndex = ops.map((op) => (op.item.deleted ? nowMs + TOMBSTONE_RETENTION_MS : null));

  const statements = [
    db.prepare("INSERT INTO sync_state (account_id) VALUES (?) ON CONFLICT(account_id) DO NOTHING").bind(accountId),
  ];

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!;
    const it = op.item;
    const slot = i + 1;
    const purgeAfterMs = purgeAfterByIndex[i] ?? null;
    // 槽位占位：server_seq = 当前 sync_seq + slot（空洞无害，保证同批不同行 server_seq 唯一且严格单调）
    statements.push(
      db
        .prepare(
          `INSERT INTO sync_items (
              account_id, item_id, summary, completed, created_at_ms, completed_at_ms,
              started_at_ms, active_since_ms, elapsed_ms, updated_at_ms, server_seq,
              last_op_id, deleted, purge_after_ms, updated_by_device_id
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              (SELECT sync_seq FROM sync_state WHERE account_id = ?) + ?,
              ?, ?, ?, ?
            )
            ON CONFLICT(account_id, item_id) DO UPDATE SET
              summary = CASE WHEN excluded.deleted = 1 THEN '' ELSE excluded.summary END,
              completed = excluded.completed,
              created_at_ms = MIN(sync_items.created_at_ms, excluded.created_at_ms),
              completed_at_ms = excluded.completed_at_ms,
              started_at_ms = excluded.started_at_ms,
              active_since_ms = excluded.active_since_ms,
              elapsed_ms = excluded.elapsed_ms,
              updated_at_ms = excluded.updated_at_ms,
              server_seq = excluded.server_seq,
              last_op_id = excluded.last_op_id,
              deleted = excluded.deleted,
              purge_after_ms = excluded.purge_after_ms,
              updated_by_device_id = excluded.updated_by_device_id
            WHERE NOT EXISTS (SELECT 1 FROM sync_ops WHERE account_id = ? AND op_id = ?)
              AND (
                excluded.updated_at_ms > sync_items.updated_at_ms
                OR (excluded.updated_at_ms = sync_items.updated_at_ms AND excluded.last_op_id > sync_items.last_op_id)
              )`,
        )
        .bind(
          accountId,
          it.id,
          it.deleted ? "" : it.title,
          it.completed ? 1 : 0,
          it.createdAtMs,
          it.completedAtMs,
          it.startedAtMs,
          it.activeSinceMs,
          it.elapsedMs,
          it.updatedAtMs,
          accountId,
          slot,
          op.opId,
          it.deleted ? 1 : 0,
          purgeAfterMs,
          deviceId,
          accountId,
          op.opId,
        ),
    );
    statements.push(
      db
        .prepare(
          "INSERT INTO sync_ops (account_id, op_id, item_id, created_at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(account_id, op_id) DO NOTHING",
        )
        .bind(accountId, op.opId, it.id, nowMs),
    );
  }
  statements.push(db.prepare("UPDATE sync_state SET sync_seq = sync_seq + ? WHERE account_id = ?").bind(ops.length, accountId));
  await db.batch(statements);

  const state = await readSyncState(db, accountId);
  const placeholders = ops.map(() => "?").join(", ");
  const rows = await db
    .prepare(`SELECT * FROM sync_items WHERE account_id = ? AND item_id IN (${placeholders})`)
    .bind(accountId, ...ops.map((op) => op.item.id))
    .all<SyncItemRow>();
  const byId = new Map<string, SyncItemRow>();
  for (const row of rows.results ?? []) byId.set(String(row.item_id), row);

  const results = ops.map((op) => {
    const row = byId.get(op.item.id);
    const status = row && String(row.last_op_id) === op.opId ? "applied" : "stale";
    return {
      op_id: op.opId,
      status,
      item: row ? rowToWireTodoItem(row) : null,
    };
  });

  try {
    await runSyncGcIfDue(db, accountId, nowMs);
  } catch {
    // GC 为惰性后台维护，失败不影响主请求且不输出可能含绑定值的异常
  }

  return json({ server_time_ms: nowMs, todo_seq: Number(state.sync_seq), results });
}

export async function handleManifestGet(db: D1DatabaseLike, accountId: string): Promise<Response> {
  const state = await readSyncState(db, accountId);
  return json(parseManifestJson(state.manifest_json));
}

export async function handleManifestPut(ctx: RouteContext, db: D1DatabaseLike, accountId: string, nowMs: number): Promise<Response> {
  const body = await readJsonBody(ctx.request, { maxBytes: SYNC_REQUEST_BODY_MAX_BYTES });
  if (!body.ok) return body.response;
  const parsed = parseManifestPutBody(body.value);
  if (!parsed.ok) return invalidRequest(parsed.issues);

  const entriesJson = JSON.stringify(parsed.value);
  await db.batch([
    db.prepare("INSERT INTO sync_state (account_id) VALUES (?) ON CONFLICT(account_id) DO NOTHING").bind(accountId),
    db
      .prepare(
        `UPDATE sync_state
            SET manifest_seq = manifest_seq + 1,
                manifest_updated_at_ms = ?,
                manifest_json = '{"seq":' || (manifest_seq + 1) || ',"updated_at_ms":' || ? || ',"entries":' || ? || '}'
          WHERE account_id = ?`,
      )
      .bind(nowMs, nowMs, entriesJson, accountId),
  ]);
  const state = await readSyncState(db, accountId);
  return json(parseManifestJson(state.manifest_json));
}

export async function handleClearData(ctx: RouteContext, db: D1DatabaseLike, accountId: string, nowMs: number): Promise<Response> {
  // 严禁调用 readJsonBody：客户端 OkHttp .delete() / reqwest .send() 均无请求体。
  // 二次确认由桌面 / Android UI 弹窗承担；若调用方显式携带 confirm query 参数则严格校验字面值。
  for (const [key, value] of ctx.url.searchParams.entries()) {
    if (key !== "confirm") return invalidRequest([]);
    if (value !== "DELETE_CLOUD_SYNC_DATA") {
      return invalidRequest([{ field: "confirm", code: "invalid_format", detail: "confirm value is invalid" }]);
    }
  }

  await db.batch([
    db.prepare("INSERT INTO sync_state (account_id) VALUES (?) ON CONFLICT(account_id) DO NOTHING").bind(accountId),
    db.prepare("DELETE FROM sync_items WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM sync_ops WHERE account_id = ?").bind(accountId),
    db
      .prepare(
        `UPDATE sync_state
            SET sync_seq = sync_seq + 1,
                tombstone_floor_seq = sync_seq + 1,
                last_cleanup_ms = ?,
                manifest_seq = manifest_seq + 1,
                manifest_updated_at_ms = ?,
                manifest_json = '{"seq":' || (manifest_seq + 1) || ',"updated_at_ms":' || ? || ',"entries":[]}'
          WHERE account_id = ?`,
      )
      .bind(nowMs, nowMs, nowMs, accountId),
  ]);
  const state = await readSyncState(db, accountId);
  return json({ ok: true, head_seq: Number(state.sync_seq) });
}

/**
 * /v1/sync/* 总入口（在 src/index.ts 独立分支挂载，不进 FROZEN_ENDPOINTS）。
 * 顺序：精确路径白名单(404) → 方法白名单(405+Allow) → SYNC_ENABLED 开关(503 sync_disabled)
 *       → Bearer 鉴权(401) → 按设备分桶限流(429) → 各处理器(参数校验 400 / 413 / 200)。
 */
export async function syncRoute(ctx: RouteContext): Promise<Response> {
  const kind = resolveSyncRoute(ctx.url.pathname);
  if (!kind) return errorResponse(404, "not_found", "Not found.");

  const allowedMethods = kind === "manifest" ? ["GET", "PUT"] : kind === "pull" || kind === "snapshot" ? ["GET"] : kind === "push" ? ["POST"] : ["DELETE"];
  const method = ctx.request.method.toUpperCase();
  if (!allowedMethods.includes(method)) {
    return methodNotAllowed(allowedMethods.join(", "));
  }

  if (ctx.env.SYNC_ENABLED === "0") return syncDisabled();

  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB;
  if (!db) return errorResponse(503, "database_unavailable", "Database unavailable.");

  const rateOn = ctx.env.DISABLE_RATE_LIMIT !== "1";
  if (rateOn) {
    const dev = auth.device_id;
    let blocked: Response | null = null;
    if (kind === "push") {
      blocked = await enforceLimit(db, `sync:push:${dev}`, 30, 60);
    } else if (kind === "pull" || kind === "snapshot") {
      blocked = await enforceLimit(db, `sync:read:${dev}`, 60, 60);
    } else if (kind === "manifest") {
      blocked =
        method === "PUT"
          ? await enforceLimit(db, `sync:manifest:${dev}`, 20, 60)
          : await enforceLimit(db, `sync:read:${dev}`, 60, 60);
    } else {
      blocked = await enforceLimit(db, `sync:clear:${dev}`, 5, 300);
    }
    if (blocked) return blocked;
  }

  const nowMs = Date.now();
  if (kind === "snapshot") return handleSyncSnapshot(ctx, db, auth.account_id, nowMs);
  if (kind === "pull") {
    const response = await handleSyncPull(ctx, db, auth.account_id, nowMs);
    try {
      await runSyncGcIfDue(db, auth.account_id, nowMs);
    } catch {
      // best-effort GC
    }
    return response;
  }
  if (kind === "push") return handleSyncPush(ctx, db, auth.account_id, auth.device_id, nowMs);
  if (kind === "manifest") {
    if (method === "GET") return handleManifestGet(db, auth.account_id);
    return handleManifestPut(ctx, db, auth.account_id, nowMs);
  }
  return handleClearData(ctx, db, auth.account_id, nowMs);
}
