/**
 * T-70 待办同步协议校验（RESEARCH §3.5.1 / §3.7.2 定稿）。
 *
 * 安全红线：
 * - 采用「白名单提取构造新对象」：只读取白名单键，未知键一律不读取、不存储、不回显、不进错误 issues；
 * - 所有错误 detail 与 envelope message 都是代码内静态字符串；issues.field 只由静态字段名与数字下标组成；
 * - 服务端权威计算 server_seq / last_op_id / updated_by_device_id / purge_after_ms，客户端同名键忽略；
 * - 墓碑（deleted=true）强制 summary/title = "" 且 purge_after_ms = now + 90 天。
 */

import { isPlainObject, UUID_PATTERN, utf8Bytes, type ValidationCode, type ValidationIssue } from "./core.ts";

export const MAX_TITLE_CODE_POINTS = 500;
export const MAX_TITLE_UTF8_BYTES = 4000;
export const MAX_ITEM_ID_LENGTH = 96;
export const MAX_PUSH_OPS = 20;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MIN_UPDATED_AT_MS = 1577836800000; // 2020-01-01T00:00:00Z
export const MAX_ELAPSED_MS = 365 * 24 * 60 * 60 * 1000;
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const OP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_MANIFEST_ENTRIES = 50;

export const MOBILE_MANIFEST_ALLOWLIST: Readonly<Record<string, { kind: "builtin"; name: string; route: string }>> = {
  todo: { kind: "builtin", name: "待办", route: "todo" },
};

const ITEM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const MANIFEST_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const DECIMAL_PATTERN = /^[0-9]{1,15}$/;

export interface ValidatedSyncOp {
  opId: string;
  item: {
    id: string;
    title: string;
    completed: boolean;
    createdAtMs: number;
    completedAtMs: number | null;
    startedAtMs: number | null;
    activeSinceMs: number | null;
    elapsedMs: number;
    updatedAtMs: number;
    deleted: boolean;
  };
}

export interface ManifestEntryWire {
  id: string;
  name: string;
  kind: "builtin";
  route: string;
}

export interface ManifestWire {
  seq: number;
  updated_at_ms: number;
  entries: ManifestEntryWire[];
}

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: ValidationIssue[] };

function makeIssue(field: string, code: ValidationCode, detail: string): ValidationIssue {
  return { field, code, detail };
}

function fail(field: string, code: ValidationCode, detail: string): ParseResult<never> {
  return { ok: false, issues: [makeIssue(field, code, detail)] };
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function validateTitle(value: unknown, field: string): { ok: true; title: string } | { ok: false; issue: ValidationIssue } {
  if (typeof value !== "string") {
    return { ok: false, issue: makeIssue(field, "invalid_type", "title must be a string") };
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return { ok: false, issue: makeIssue(field, "invalid_format", "title must not contain control characters") };
  }
  const trimmed = value.trim();
  const codePoints = Array.from(trimmed).length;
  if (codePoints < 1 || codePoints > MAX_TITLE_CODE_POINTS) {
    return { ok: false, issue: makeIssue(field, "out_of_range", "title length must be between 1 and 500 characters") };
  }
  if (utf8Bytes(trimmed) > MAX_TITLE_UTF8_BYTES) {
    return { ok: false, issue: makeIssue(field, "out_of_range", "title exceeds maximum UTF-8 byte length") };
  }
  return { ok: true, title: trimmed };
}

function parseNullableTime(value: unknown, nowMs: number, field: string): { ok: true; value: number | null } | { ok: false; issue: ValidationIssue } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isSafeInt(value) || value < 0) {
    return { ok: false, issue: makeIssue(field, "out_of_range", "timestamp must be a non-negative integer or null") };
  }
  const ceiling = nowMs + MAX_CLOCK_SKEW_MS;
  return { ok: true, value: value > ceiling ? ceiling : value };
}

/**
 * 校验单条 push 请求体（≤16KB 由 readJsonBody 在外层保证，这里校验结构与字段语义）。
 * 1..20 条；status 后续只会产出 applied / stale。
 */
export function parsePushRequest(body: unknown, nowMs: number): ParseResult<ValidatedSyncOp[]> {
  if (!isPlainObject(body)) {
    return fail("body", "invalid_type", "request body must be a JSON object");
  }
  const rawOps = body.ops;
  if (!Array.isArray(rawOps)) {
    return fail("ops", "invalid_type", "ops must be an array");
  }
  if (rawOps.length < 1) {
    return fail("ops", "out_of_range", "ops must contain at least 1 item");
  }
  if (rawOps.length > MAX_PUSH_OPS) {
    return fail("ops", "out_of_range", "ops must contain at most 20 items");
  }

  const out: ValidatedSyncOp[] = [];

  for (let i = 0; i < rawOps.length; i += 1) {
    const base = `ops[${i}]`;
    const rawOp = rawOps[i];
    if (!isPlainObject(rawOp)) {
      return fail(base, "invalid_type", "op must be an object");
    }
    if (typeof rawOp.op_id !== "string" || !UUID_PATTERN.test(rawOp.op_id)) {
      return fail(`${base}.op_id`, "invalid_format", "op_id must be a UUID");
    }
    const opId = rawOp.op_id.toLowerCase();
    const itemField = `${base}.item`;
    const rawItem = rawOp.item;
    if (!isPlainObject(rawItem)) {
      return fail(itemField, "invalid_type", "item must be an object");
    }
    if (typeof rawItem.id !== "string" || !ITEM_ID_PATTERN.test(rawItem.id) || rawItem.id.length > MAX_ITEM_ID_LENGTH) {
      return fail(`${itemField}.id`, "invalid_format", "item.id must be 1-96 ASCII letters, digits, underscores or hyphens");
    }
    // item.id 去重防御：同一批重复 op_id 或重复 item.id 允许（幂等/LWW 处理），只规范 op_id。

    const deletedRaw = rawItem.deleted;
    if (deletedRaw !== undefined && typeof deletedRaw !== "boolean") {
      return fail(`${itemField}.deleted`, "invalid_type", "deleted must be a boolean");
    }
    const deleted = deletedRaw === true;

    let completed = false;
    if (rawItem.completed !== undefined) {
      if (typeof rawItem.completed !== "boolean") {
        return fail(`${itemField}.completed`, "invalid_type", "completed must be a boolean");
      }
      completed = rawItem.completed;
    } else if (!deleted) {
      return fail(`${itemField}.completed`, "missing_field", "completed is required");
    }

    let title = "";
    if (!deleted) {
      const titleResult = validateTitle(rawItem.title, `${itemField}.title`);
      if (!titleResult.ok) return { ok: false, issues: [titleResult.issue] };
      title = titleResult.title;
    }

    let createdAtMs: number;
    if (rawItem.created_at === undefined) {
      createdAtMs = nowMs;
    } else {
      if (!isSafeInt(rawItem.created_at) || rawItem.created_at < 0) {
        return fail(`${itemField}.created_at`, "out_of_range", "created_at must be a non-negative integer");
      }
      createdAtMs = Math.min(rawItem.created_at, nowMs + MAX_CLOCK_SKEW_MS);
    }

    if (!isSafeInt(rawItem.updated_at_ms)) {
      return fail(`${itemField}.updated_at_ms`, "invalid_type", "updated_at_ms must be an integer");
    }
    if (rawItem.updated_at_ms < MIN_UPDATED_AT_MS) {
      return fail(`${itemField}.updated_at_ms`, "out_of_range", "updated_at_ms is too far in the past");
    }
    let updatedAtMs = Math.min(rawItem.updated_at_ms, nowMs + MAX_CLOCK_SKEW_MS);
    if (updatedAtMs < createdAtMs) updatedAtMs = createdAtMs;

    const completedAt = parseNullableTime(rawItem.completed_at, nowMs, `${itemField}.completed_at`);
    if (!completedAt.ok) return { ok: false, issues: [completedAt.issue] };
    const startedAt = parseNullableTime(rawItem.started_at, nowMs, `${itemField}.started_at`);
    if (!startedAt.ok) return { ok: false, issues: [startedAt.issue] };
    const activeSince = parseNullableTime(rawItem.active_since, nowMs, `${itemField}.active_since`);
    if (!activeSince.ok) return { ok: false, issues: [activeSince.issue] };

    let elapsedMs = 0;
    if (rawItem.elapsed_ms !== undefined) {
      if (!isSafeInt(rawItem.elapsed_ms) || rawItem.elapsed_ms < 0 || rawItem.elapsed_ms > MAX_ELAPSED_MS) {
        return fail(`${itemField}.elapsed_ms`, "out_of_range", "elapsed_ms must be between 0 and 31536000000");
      }
      elapsedMs = rawItem.elapsed_ms;
    }

    out.push({
      opId,
      item: {
        id: rawItem.id,
        title,
        completed,
        createdAtMs,
        completedAtMs: completedAt.value,
        startedAtMs: startedAt.value,
        activeSinceMs: activeSince.value,
        elapsedMs,
        updatedAtMs,
        deleted,
      },
    });
  }

  return { ok: true, value: out };
}

function parseQueryNumber(raw: string, min: number, max: number): number | null {
  if (!DECIMAL_PATTERN.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

function collectQuery(url: URL, allowed: readonly string[]): Map<string, string> | null {
  const map = new Map<string, string>();
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowed.includes(key)) return null;
    if (map.has(key)) return null;
    map.set(key, value);
  }
  return map;
}

export function parsePullQuery(url: URL): ParseResult<{ sinceSeq: number; limit: number }> {
  const q = collectQuery(url, ["since_seq", "limit"]);
  if (!q) return fail("query", "unknown_field", "only since_seq and limit query parameters are allowed");
  let sinceSeq = 0;
  if (q.has("since_seq")) {
    const parsed = parseQueryNumber(q.get("since_seq") ?? "", 0, Number.MAX_SAFE_INTEGER);
    if (parsed === null) return fail("since_seq", "invalid_format", "since_seq must be a non-negative integer");
    sinceSeq = parsed;
  }
  let limit = 50;
  if (q.has("limit")) {
    const parsed = parseQueryNumber(q.get("limit") ?? "", 1, 200);
    if (parsed === null) return fail("limit", "out_of_range", "limit must be an integer between 1 and 200");
    limit = parsed;
  }
  return { ok: true, value: { sinceSeq, limit } };
}

export function parseSnapshotQuery(url: URL): ParseResult<{ todoSeq: number; manifestSeq: number }> {
  const q = collectQuery(url, ["todo_seq", "manifest_seq"]);
  if (!q) return fail("query", "unknown_field", "only todo_seq and manifest_seq query parameters are allowed");
  let todoSeq = 0;
  if (q.has("todo_seq")) {
    const parsed = parseQueryNumber(q.get("todo_seq") ?? "", 0, Number.MAX_SAFE_INTEGER);
    if (parsed === null) return fail("todo_seq", "invalid_format", "todo_seq must be a non-negative integer");
    todoSeq = parsed;
  }
  let manifestSeq = 0;
  if (q.has("manifest_seq")) {
    const parsed = parseQueryNumber(q.get("manifest_seq") ?? "", 0, Number.MAX_SAFE_INTEGER);
    if (parsed === null) return fail("manifest_seq", "invalid_format", "manifest_seq must be a non-negative integer");
    manifestSeq = parsed;
  }
  return { ok: true, value: { todoSeq, manifestSeq } };
}

/**
 * PUT mobile-manifest 校验：
 * - entries 必须数组且 ≤50 条；
 * - 未知顶层字段（seq / updated_at_ms / 其他）按白名单忽略，不入库不回显；
 * - 非对象条目或缺少字符串 id → 400；id 不在 MOBILE_MANIFEST_ALLOWLIST → 直接过滤丢弃；
 * - 命中白名单的条目强制用服务端常量 kind/name/route 覆盖，客户端 route/kind/name 绝不可注入。
 */
export function parseManifestPutBody(body: unknown): ParseResult<ManifestEntryWire[]> {
  if (!isPlainObject(body)) {
    return fail("body", "invalid_type", "request body must be a JSON object");
  }
  if (!Array.isArray(body.entries)) {
    return fail("entries", "invalid_type", "entries must be an array");
  }
  if (body.entries.length > MAX_MANIFEST_ENTRIES) {
    return fail("entries", "out_of_range", "entries must contain at most 50 items");
  }

  const entries: ManifestEntryWire[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < body.entries.length; i += 1) {
    const raw = body.entries[i];
    if (!isPlainObject(raw) || typeof raw.id !== "string") {
      return fail(`entries[${i}].id`, "invalid_type", "each manifest entry must be an object with a string id");
    }
    const id = raw.id;
    if (!MANIFEST_ID_PATTERN.test(id)) {
      // 非法 id 格式绝不回显 id 原文，只报下标。
      return fail(`entries[${i}].id`, "invalid_format", "manifest entry id format is invalid");
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const allowed = Object.prototype.hasOwnProperty.call(MOBILE_MANIFEST_ALLOWLIST, id)
      ? MOBILE_MANIFEST_ALLOWLIST[id]
      : undefined;
    if (!allowed) continue;
    entries.push({ id, kind: allowed.kind, name: allowed.name, route: allowed.route });
  }
  return { ok: true, value: entries };
}
