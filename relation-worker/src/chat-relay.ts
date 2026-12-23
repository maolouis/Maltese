/**
 * T-70 路线 A：纯内存聊天中继（/v1/chat-relay/*）。
 *
 * 硬红线：
 * - 消息与回复正文只存在于本进程内存 Map；绝不写 SQLite（除 authenticate 只读校验与
 *   consumeRateLimit 写哈希桶计数外，不执行任何 SQL）、KV、文件或日志；
 * - 用户消息正文严格驻留 ≤60s：超过 expiresAtMs（created + 60s）立刻在 sweep 中把 session.text 置 ""，
 *   仅保留不含正文的 timeout 状态壳再供查询 60s 后彻底淘汰；回复正文产生后保留 ≤60s 供拉取，ack 立即删除；
 * - 所有错误文案与 issues 均为静态字符串；未知字段绝不回显键名；响应错误附带新生成的 request_id（非会话 id）。
 */

import { authenticate, sha256Hex } from "./auth.ts";
import { isPlainObject, UUID_PATTERN, utf8Bytes, type ErrorEnvelope } from "./core.ts";
import { consumeRateLimit, requestIp } from "./durable-rate-limit.ts";
import { errorResponse, json, readJsonBody, type RouteContext } from "./http.ts";

export const CHAT_MESSAGE_MAX_BYTES = 8192;
export const CHAT_REQUEST_BODY_MAX_BYTES = 16 * 1024;
export const CHAT_REQUEST_TTL_MS = 60_000;
export const CHAT_REPLY_TTL_MS = 60_000;
export const CHAT_TIMEOUT_RETAIN_MS = 60_000;
export const CHAT_QUEUE_MAX_UNREPLIED = 20;
export const PC_ONLINE_WINDOW_MS = 30_000;
export const CHAT_PROCESSING_REDELIVER_MS = 10_000;

const FORBIDDEN_CHAT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

type SessionState = "pending" | "processing" | "replied";

interface RelaySession {
  requestId: string;
  accountId: string;
  fromDeviceId: string;
  text: string;
  createdAtMs: number;
  expiresAtMs: number;
  state: SessionState;
  replyText: string | null;
  repliedAtMs: number | null;
  replyExpiresAtMs: number | null;
  deliveredToPcAtMs: number | null;
}

interface AccountRelayBucket {
  lastPcPollAtMs: number;
  sessions: Map<string, RelaySession>;
}

/** 纯内存态：模块级 Map（本进程重启即清空，符合路线 A 预期）。 */
const buckets = new Map<string, AccountRelayBucket>();

export function _resetChatRelayForTests(): void {
  buckets.clear();
}

/** 测试/自检只读快照：返回驻留内存的正文 UTF-8 字节数（不返回正文本身）。 */
export function _inspectChatRelayMemoryForTests(): {
  bucketCount: number;
  sessionCount: number;
  userTextBytes: number;
  replyTextBytes: number;
} {
  let sessionCount = 0;
  let userTextBytes = 0;
  let replyTextBytes = 0;
  for (const bucket of buckets.values()) {
    sessionCount += bucket.sessions.size;
    for (const session of bucket.sessions.values()) {
      userTextBytes += utf8Bytes(session.text);
      if (session.replyText !== null) replyTextBytes += utf8Bytes(session.replyText);
    }
  }
  return { bucketCount: buckets.size, sessionCount, userTextBytes, replyTextBytes };
}

function isPcOnline(bucket: AccountRelayBucket | undefined, nowMs: number): boolean {
  if (!bucket || bucket.lastPcPollAtMs <= 0) return false;
  return nowMs - bucket.lastPcPollAtMs < PC_ONLINE_WINDOW_MS;
}

/** 惰性淘汰：未回复超过 60s 立即抹除用户正文；回复超过 60s 立即删除会话。 */
function sweepBucket(bucket: AccountRelayBucket, nowMs: number): void {
  for (const [requestId, session] of bucket.sessions) {
    if (session.state === "replied") {
      const deadline = session.replyExpiresAtMs ?? (session.repliedAtMs ?? session.createdAtMs) + CHAT_REPLY_TTL_MS;
      if (nowMs >= deadline) bucket.sessions.delete(requestId);
      continue;
    }
    if (nowMs > session.expiresAtMs) {
      session.text = "";
      session.state = "pending";
      session.deliveredToPcAtMs = null;
    }
    if (nowMs >= session.expiresAtMs + CHAT_TIMEOUT_RETAIN_MS) {
      bucket.sessions.delete(requestId);
    }
  }
}

function sweepAll(nowMs: number): void {
  for (const [accountId, bucket] of buckets) {
    sweepBucket(bucket, nowMs);
    if (bucket.sessions.size === 0 && nowMs - bucket.lastPcPollAtMs >= PC_ONLINE_WINDOW_MS) {
      buckets.delete(accountId);
    }
  }
}

function getBucket(accountId: string, create: boolean): AccountRelayBucket | undefined {
  let bucket = buckets.get(accountId);
  if (!bucket && create) {
    bucket = { lastPcPollAtMs: 0, sessions: new Map() };
    buckets.set(accountId, bucket);
  }
  return bucket;
}

type DerivedStatus = "pending" | "processing" | "replied" | "pc_offline" | "timeout";

function deriveStatus(session: RelaySession, nowMs: number, pcOnline: boolean): { status: DerivedStatus; replyText: string | null } {
  if (session.state === "replied") {
    return { status: "replied", replyText: session.replyText };
  }
  if (nowMs > session.expiresAtMs) {
    return { status: "timeout", replyText: null };
  }
  if (!pcOnline) {
    return { status: "pc_offline", replyText: null };
  }
  return { status: session.state === "processing" ? "processing" : "pending", replyText: null };
}

function chatError(
  status: number,
  code: string,
  message: string,
  extra: Partial<ErrorEnvelope["error"]> = {},
): Response {
  return errorResponse(status, code, message, { ...extra });
}

function rateLimited429(retryAfter: number, code = "rate_limited"): Response {
  const retry = Math.max(1, Math.floor(retryAfter));
  return json(
    { error: { code, message: "请求过于频繁，请稍后再试", retry_after_seconds: retry, retry_after: retry } },
    429,
    { "retry-after": String(retry) },
  );
}

async function guard(
  ctx: RouteContext,
  scope: "send" | "read" | "ack" | "poll" | "reply",
): Promise<{ ok: true; accountId: string; deviceId: string } | { ok: false; response: Response }> {
  if (ctx.env.CHAT_RELAY_ENABLED === "0") {
    return { ok: false, response: chatError(503, "chat_relay_disabled", "聊天中继未启用", { retry_after_seconds: 300, retry_after: 300 }) };
  }
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return { ok: false, response: auth.response };

  if (ctx.env.DISABLE_RATE_LIMIT !== "1" && ctx.env.DB) {
    const devHash = (await sha256Hex(auth.device_id)).slice(0, 32);
    const ipHash = (await sha256Hex(requestIp(ctx.request))).slice(0, 32);
    const ipLimit = await consumeRateLimit(ctx.env.DB, `chat:ip:${ipHash}`, 300, 60);
    if (!ipLimit.ok) return { ok: false, response: rateLimited429(ipLimit.retryAfter) };

    if (scope === "send") {
      const devLimit = await consumeRateLimit(ctx.env.DB, `chat:send:dev:${devHash}`, 30, 60);
      if (!devLimit.ok) return { ok: false, response: rateLimited429(devLimit.retryAfter) };
      const acctHash = (await sha256Hex(auth.account_id)).slice(0, 32);
      const acctLimit = await consumeRateLimit(ctx.env.DB, `chat:send:acct:${acctHash}`, 60, 60);
      if (!acctLimit.ok) return { ok: false, response: rateLimited429(acctLimit.retryAfter) };
    } else if (scope === "read" || scope === "ack") {
      const limit = await consumeRateLimit(ctx.env.DB, `chat:read:dev:${devHash}`, 180, 60);
      if (!limit.ok) return { ok: false, response: rateLimited429(limit.retryAfter) };
    } else {
      const limit = await consumeRateLimit(ctx.env.DB, `chat:pc:dev:${devHash}`, 120, 60);
      if (!limit.ok) return { ok: false, response: rateLimited429(limit.retryAfter) };
    }
  }
  return { ok: true, accountId: auth.account_id, deviceId: auth.device_id };
}

function findKeyViolation(obj: Record<string, unknown>, allowed: readonly string[]): Response | null {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    return chatError(400, "unknown_field", "请求包含未允许的字段", {
      issues: [{ field: "body", code: "unknown_field", detail: "仅允许契约声明的字段" }],
    });
  }
  return null;
}

function validateChatText(text: unknown): { ok: true; text: string } | { ok: false; response: Response } {
  if (typeof text !== "string") {
    return { ok: false, response: chatError(400, "invalid_body", "text 必须是字符串") };
  }
  const bytes = utf8Bytes(text);
  if (bytes > CHAT_MESSAGE_MAX_BYTES) {
    return { ok: false, response: chatError(413, "payload_too_large", "消息正文超过 8192 字节上限") };
  }
  if (text.trim().length === 0 || FORBIDDEN_CHAT_CONTROL.test(text)) {
    return { ok: false, response: chatError(400, "invalid_body", "消息正文为空或包含非法控制字符") };
  }
  return { ok: true, text };
}

type OwnershipResult =
  | { ok: true; bucket: AccountRelayBucket; session: RelaySession; nowMs: number }
  | { ok: false; response: Response };

function resolveSessionForOwner(
  accountId: string,
  deviceId: string,
  requestIdParam: string,
): OwnershipResult {
  const nowMs = Date.now();
  sweepAll(nowMs);
  if (!UUID_PATTERN.test(requestIdParam)) {
    return { ok: false, response: chatError(400, "invalid_body", "request_id 必须是 UUID") };
  }
  const uuid = requestIdParam.toLowerCase();
  const bucket = buckets.get(accountId);
  const session = bucket?.sessions.get(uuid);
  if (!bucket || !session) {
    return { ok: false, response: chatError(404, "not_found", "会话不存在或已从内存淘汰") };
  }
  if (session.fromDeviceId !== deviceId) {
    return { ok: false, response: chatError(404, "not_found", "会话不存在或已从内存淘汰") };
  }
  return { ok: true, bucket, session, nowMs };
}

function publicSessionPayload(session: RelaySession, nowMs: number, pcOnline: boolean) {
  const derived = deriveStatus(session, nowMs, pcOnline);
  return {
    request_id: session.requestId,
    status: derived.status,
    pc_online: pcOnline,
    reply_text: derived.replyText,
    created_at_ms: session.createdAtMs,
    replied_at_ms: session.repliedAtMs,
    expires_at_ms: session.expiresAtMs,
    reply_expires_at_ms: session.replyExpiresAtMs,
  };
}

export async function chatCreateMessage(ctx: RouteContext): Promise<Response> {
  try {
    const g = await guard(ctx, "send");
    if (!g.ok) return g.response;

    const bodyResult = await readJsonBody(ctx.request, { maxBytes: CHAT_REQUEST_BODY_MAX_BYTES, allowEmpty: false });
    if (!bodyResult.ok) {
      if (bodyResult.response.status === 413) {
        return chatError(413, "payload_too_large", "消息正文超过 8192 字节上限");
      }
      return bodyResult.response;
    }
    if (!isPlainObject(bodyResult.value)) {
      return chatError(400, "invalid_body", "请求体必须是 JSON 对象");
    }
    const keyViolation = findKeyViolation(bodyResult.value, ["text", "request_id"]);
    if (keyViolation) return keyViolation;

    const textCheck = validateChatText(bodyResult.value["text"]);
    if (!textCheck.ok) return textCheck.response;

    let requestId: string = crypto.randomUUID();
    if (bodyResult.value["request_id"] !== undefined) {
      const rawId = bodyResult.value["request_id"];
      if (typeof rawId !== "string" || !UUID_PATTERN.test(rawId)) {
        return chatError(400, "invalid_body", "request_id 必须是 UUID");
      }
      requestId = rawId.toLowerCase();
    }

    const nowMs = Date.now();
    const existingBucket = getBucket(g.accountId, false);
    if (existingBucket) sweepBucket(existingBucket, nowMs);
    const existing = existingBucket?.sessions.get(requestId);
    if (existing) {
      if (
        existing.state !== "replied" &&
        nowMs <= existing.expiresAtMs &&
        existing.fromDeviceId === g.deviceId &&
        existing.text !== "" &&
        existing.text === textCheck.text
      ) {
        return json({ ok: true, deduplicated: true, ...publicSessionPayload(existing, nowMs, isPcOnline(existingBucket, nowMs)) });
      }
      return chatError(409, "request_conflict", "相同 request_id 的会话已存在且不能覆盖");
    }

    let activeUnreplied = 0;
    if (existingBucket) {
      for (const s of existingBucket.sessions.values()) {
        if (s.state !== "replied" && nowMs <= s.expiresAtMs) activeUnreplied += 1;
      }
    }
    if (activeUnreplied >= CHAT_QUEUE_MAX_UNREPLIED) {
      return rateLimited429(5, "queue_full");
    }

    const session: RelaySession = {
      requestId,
      accountId: g.accountId,
      fromDeviceId: g.deviceId,
      text: textCheck.text,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + CHAT_REQUEST_TTL_MS,
      state: "pending",
      replyText: null,
      repliedAtMs: null,
      replyExpiresAtMs: null,
      deliveredToPcAtMs: null,
    };
    const bucket = getBucket(g.accountId, true)!;
    bucket.sessions.set(requestId, session);
    return json({ ok: true, ...publicSessionPayload(session, nowMs, isPcOnline(bucket, nowMs)) });
  } catch {
    return chatError(500, "internal_error", "聊天中继内部错误");
  }
}

export async function chatGetMessage(ctx: RouteContext): Promise<Response> {
  try {
    const g = await guard(ctx, "read");
    if (!g.ok) return g.response;
    const found = resolveSessionForOwner(g.accountId, g.deviceId, String(ctx.params.request_id ?? ""));
    if (!found.ok) return found.response;
    return json({ ok: true, ...publicSessionPayload(found.session, found.nowMs, isPcOnline(found.bucket, found.nowMs)) });
  } catch {
    return chatError(500, "internal_error", "聊天中继内部错误");
  }
}

export async function chatAckMessage(ctx: RouteContext): Promise<Response> {
  try {
    const g = await guard(ctx, "ack");
    if (!g.ok) return g.response;
    const bodyResult = await readJsonBody(ctx.request, { maxBytes: 2048, allowEmpty: true });
    if (!bodyResult.ok) return bodyResult.response;
    if (bodyResult.value !== undefined) {
      if (!isPlainObject(bodyResult.value)) return chatError(400, "invalid_body", "请求体必须是 JSON 对象");
      const keyViolation = findKeyViolation(bodyResult.value, []);
      if (keyViolation) return keyViolation;
    }

    const found = resolveSessionForOwner(g.accountId, g.deviceId, String(ctx.params.request_id ?? ""));
    if (!found.ok) return found.response;
    found.session.text = "";
    found.session.replyText = null;
    found.bucket.sessions.delete(found.session.requestId);
    if (found.bucket.sessions.size === 0 && !isPcOnline(found.bucket, found.nowMs)) {
      buckets.delete(g.accountId);
    }
    return json({ ok: true, deleted: true, request_id: found.session.requestId });
  } catch {
    return chatError(500, "internal_error", "聊天中继内部错误");
  }
}

export async function chatDeleteMessage(ctx: RouteContext): Promise<Response> {
  try {
    const g = await guard(ctx, "ack");
    if (!g.ok) return g.response;
    const found = resolveSessionForOwner(g.accountId, g.deviceId, String(ctx.params.request_id ?? ""));
    if (!found.ok) return found.response;
    found.session.text = "";
    found.session.replyText = null;
    found.bucket.sessions.delete(found.session.requestId);
    if (found.bucket.sessions.size === 0 && !isPcOnline(found.bucket, found.nowMs)) {
      buckets.delete(g.accountId);
    }
    return json({ ok: true, deleted: true, request_id: found.session.requestId });
  } catch {
    return chatError(500, "internal_error", "聊天中继内部错误");
  }
}

export async function chatPoll(ctx: RouteContext): Promise<Response> {
  try {
    const g = await guard(ctx, "poll");
    if (!g.ok) return g.response;
    const bodyResult = await readJsonBody(ctx.request, { maxBytes: 4096, allowEmpty: true });
    if (!bodyResult.ok) return bodyResult.response;
    let limit = 5;
    if (bodyResult.value !== undefined) {
      if (!isPlainObject(bodyResult.value)) return chatError(400, "invalid_body", "请求体必须是 JSON 对象");
      const keyViolation = findKeyViolation(bodyResult.value, ["limit"]);
      if (keyViolation) return keyViolation;
      if (bodyResult.value["limit"] !== undefined) {
        const rawLimit = bodyResult.value["limit"];
        if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 20) {
          return chatError(400, "invalid_body", "limit 必须是 1-20 的整数");
        }
        limit = rawLimit;
      }
    }

    const nowMs = Date.now();
    const bucket = getBucket(g.accountId, true)!;
    sweepBucket(bucket, nowMs);
    bucket.lastPcPollAtMs = nowMs;

    const candidates: RelaySession[] = [];
    for (const session of bucket.sessions.values()) {
      if (session.state === "replied" || nowMs > session.expiresAtMs || session.text === "") continue;
      if (session.state === "pending") candidates.push(session);
      else if (
        session.state === "processing" &&
        session.deliveredToPcAtMs !== null &&
        nowMs - session.deliveredToPcAtMs >= CHAT_PROCESSING_REDELIVER_MS
      ) {
        candidates.push(session);
      }
    }
    candidates.sort((a, b) => a.createdAtMs - b.createdAtMs || a.requestId.localeCompare(b.requestId));
    const picked = candidates.slice(0, limit);
    for (const session of picked) {
      session.state = "processing";
      session.deliveredToPcAtMs = nowMs;
    }
    return json({
      ok: true,
      server_time_ms: nowMs,
      pc_online: true,
      messages: picked.map((session) => ({
        request_id: session.requestId,
        text: session.text,
        from_device_id: session.fromDeviceId,
        created_at_ms: session.createdAtMs,
        expires_at_ms: session.expiresAtMs,
      })),
    });
  } catch {
    return chatError(500, "internal_error", "聊天中继内部错误");
  }
}

export async function chatReply(ctx: RouteContext): Promise<Response> {
  try {
    const g = await guard(ctx, "reply");
    if (!g.ok) return g.response;
    const bodyResult = await readJsonBody(ctx.request, { maxBytes: CHAT_REQUEST_BODY_MAX_BYTES, allowEmpty: false });
    if (!bodyResult.ok) {
      if (bodyResult.response.status === 413) {
        return chatError(413, "payload_too_large", "回复正文超过 8192 字节上限");
      }
      return bodyResult.response;
    }
    if (!isPlainObject(bodyResult.value)) return chatError(400, "invalid_body", "请求体必须是 JSON 对象");
    const keyViolation = findKeyViolation(bodyResult.value, ["request_id", "text"]);
    if (keyViolation) return keyViolation;

    const rawId = bodyResult.value["request_id"];
    if (typeof rawId !== "string" || !UUID_PATTERN.test(rawId)) {
      return chatError(400, "invalid_body", "request_id 必须是 UUID");
    }
    const textCheck = validateChatText(bodyResult.value["text"]);
    if (!textCheck.ok) return textCheck.response;

    const nowMs = Date.now();
    const bucket = getBucket(g.accountId, true)!;
    bucket.lastPcPollAtMs = nowMs;
    sweepBucket(bucket, nowMs);

    const session = bucket.sessions.get(rawId.toLowerCase());
    if (!session) {
      return chatError(404, "not_found", "会话不存在或已从内存淘汰");
    }
    if (session.state === "replied") {
      return json({
        ok: true,
        deduplicated: true,
        request_id: session.requestId,
        status: "replied",
        reply_expires_at_ms: session.replyExpiresAtMs,
      });
    }
    if (nowMs > session.expiresAtMs || session.text === "") {
      return json({
        ok: false,
        request_id: session.requestId,
        status: "timeout",
        reason: "reply_expired",
      });
    }

    session.state = "replied";
    session.replyText = textCheck.text;
    session.repliedAtMs = nowMs;
    session.replyExpiresAtMs = Math.min(nowMs + CHAT_REPLY_TTL_MS, session.expiresAtMs + CHAT_REPLY_TTL_MS);
    session.text = ""; // 回复产生后用户原文立即释放，内存只保留回复正文
    return json({
      ok: true,
      request_id: session.requestId,
      status: "replied",
      reply_expires_at_ms: session.replyExpiresAtMs,
    });
  } catch {
    return chatError(500, "internal_error", "聊天中继内部错误");
  }
}

function methodNotAllowed(allow: string): Response {
  return json({ error: { code: "method_not_allowed", message: `Allowed method: ${allow}` } }, 405, { allow });
}

/** /v1/chat-relay/* 统一路由分发（由 src/index.ts 在 FROZEN_ENDPOINTS 之外挂载）。 */
export async function chatRelayRoute(ctx: RouteContext): Promise<Response> {
  const p = ctx.url.pathname;
  const method = ctx.request.method.toUpperCase();

  if (p === "/v1/chat-relay/messages") {
    if (method !== "POST") return methodNotAllowed("POST");
    return chatCreateMessage(ctx);
  }
  if (p === "/v1/chat-relay/poll") {
    if (method !== "POST") return methodNotAllowed("POST");
    return chatPoll(ctx);
  }
  if (p === "/v1/chat-relay/replies") {
    if (method !== "POST") return methodNotAllowed("POST");
    return chatReply(ctx);
  }
  const ackMatch = /^\/v1\/chat-relay\/messages\/([^/]+)\/ack$/.exec(p);
  if (ackMatch) {
    if (method !== "POST") return methodNotAllowed("POST");
    return chatAckMessage({ ...ctx, params: { request_id: decodeURIComponent(ackMatch[1] ?? "") } });
  }
  const itemMatch = /^\/v1\/chat-relay\/messages\/([^/]+)$/.exec(p);
  if (itemMatch) {
    if (method !== "GET" && method !== "DELETE") return methodNotAllowed("GET, DELETE");
    const nextCtx: RouteContext = { ...ctx, params: { request_id: decodeURIComponent(itemMatch[1] ?? "") } };
    return method === "GET" ? chatGetMessage(nextCtx) : chatDeleteMessage(nextCtx);
  }
  return chatError(404, "not_found", "未知聊天中继路由");
}
