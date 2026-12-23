/**
 * Node ⇄ Web Request/Response 桥（T-31 / S2 + S4）。
 *
 * 职责边界：
 *   - 把 node:http 的 IncomingMessage 转成标准 `Request`，交给现有的
 *     `relation-worker/src/index.ts` 的 `fetch(request, env)`，业务代码 0 改动；
 *   - 把 `Response` 写回 node:http，补安全头、request id、Retry-After；
 *   - 桥接层硬上限 16KB body → 413；429 补 `Retry-After`；
 *   - `/readyz` 与 `/robots.txt` 在本层处理，其余全部走 Worker；
 *   - `/readyz`：本机回环请求轻量放行、返回完整探针；非回环请求纳入 IpGate
 *     限流，且响应只保留 `{ ok, db }`，不暴露 environment / user_version / uptime；
 *   - 日志只记 method / 脱敏路径 / status / request_id / 耗时，不记 query、header、body。
 *
 * IP 口径：默认只信 `socket.remoteAddress`，客户端传来的 `x-forwarded-for` /
 * `cf-connecting-ip` / `x-real-ip` 一律丢弃；只有显式 TRUST_PROXY=1 才读 XFF（用于可信反代）。
 * 转发给 Worker 时用真实来源**同时**覆盖 `x-real-ip` 与 `cf-connecting-ip`，
 * 因此 `requestIp()` 在自托管与 Cloudflare 两种部署下都拿到同一个真实客户端 IP。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { CONTRACT_VERSION, LIMITS } from "../src/contracts.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/db.ts";
import {
  buildReadyzPayload,
  type ReadyPayload,
  type ServerConfig,
} from "./config.ts";
import { IpGate, type GateDecision, type GateReject, type IpGateOptions } from "./ip-gate.ts";
import type { Logger } from "./logger.ts";
import {
  FORWARDED_REQUEST_HEADERS,
  SECURITY_HEADERS,
  applyCorsHeaders,
  applySecurityHeaders,
  maskIp,
  redactPath,
} from "./security.ts";
import type { SqliteD1 } from "./sqlite-d1.ts";

export interface WorkerLike {
  fetch(request: Request, env?: Env): Promise<Response>;
}

export interface RelationServerOptions {
  config: ServerConfig;
  db: SqliteD1;
  logger: Logger;
  gate?: IpGate;
  gateOptions?: IpGateOptions;
  worker?: WorkerLike;
  /** 测试注入 DISABLE_RATE_LIMIT 等；生产不传。 */
  envOverrides?: Partial<Env>;
  startedAtMs?: number;
}

export interface RelationServer {
  server: Server;
  gate: IpGate;
  handler: (req: IncomingMessage, res: ServerResponse) => void;
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

/* ------------------------------------------------------------------ */
/* IP / header 工具                                                     */
/* ------------------------------------------------------------------ */

export function normalizeRemoteAddress(address: string | undefined): string {
  if (!address) return "local";
  const trimmed = address.trim();
  if (trimmed.startsWith("::ffff:")) {
    const mapped = trimmed.slice("::ffff:".length);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(mapped)) return mapped;
  }
  if (trimmed === "::1") return "127.0.0.1";
  return trimmed.slice(0, 64) || "local";
}

export function resolveClientIp(req: IncomingMessage, trustProxy: boolean): string {
  const socketIp = normalizeRemoteAddress(req.socket.remoteAddress);
  // 双保险：即使配置了 TRUST_PROXY=1，也只有直连 socket 是本机回环（本机可信反代）
  // 时才采信 XFF；非回环直连永远只信 socket IP，外部无法伪造来源 IP。
  if (!trustProxy || !isLoopbackClientIp(socketIp)) return socketIp;
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (!raw) return socketIp;
  const first = raw.split(",")[0]?.trim() ?? "";
  if (!/^[0-9A-Fa-f:.]{2,64}$/.test(first)) return socketIp;
  return first;
}

const IPV4_LOOPBACK_RE = /^127(?:\.\d{1,3}){3}$/;

/**
 * 本机回环判定：127.0.0.0/8 与 ::1（`normalizeRemoteAddress` 已把 `::1` /
 * `::ffff:127.0.0.1` 归一成 `127.0.0.1`）。`"local"` 表示 socket 没有远端地址
 * （进程内 / Unix socket），同样视为本机。
 */
export function isLoopbackClientIp(ip: string): boolean {
  if (ip === "local" || ip === "::1") return true;
  return IPV4_LOOPBACK_RE.test(ip);
}

/** 非回环调用只保留存活语义：不返回 environment / user_version / uptime / server_time。 */
function publicReadyzBody(body: ReadyPayload["body"]): { ok: boolean; db: "ok" | "error" } {
  return { ok: body.ok, db: body.db };
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = Array.isArray(value) ? value[0] : value;
  if (typeof text !== "string") return undefined;
  return text.replace(/[\r\n]/g, "").slice(0, 1024);
}

/* ------------------------------------------------------------------ */
/* 请求体读取                                                           */
/* ------------------------------------------------------------------ */

export type BodyReadResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; reason: "too_large" | "aborted" };

export function readRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<BodyReadResult> {
  const declared = singleHeader(req.headers["content-length"]);
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return Promise.resolve({ ok: false, reason: "too_large" });
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const settle = (result: BodyReadResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.pause();
        settle({ ok: false, reason: "too_large" });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => settle({ ok: true, buffer: Buffer.concat(chunks) });
    const onError = (): void => settle({ ok: false, reason: "aborted" });
    const onAborted = (): void => settle({ ok: false, reason: "aborted" });

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

/* ------------------------------------------------------------------ */
/* 响应写出                                                             */
/* ------------------------------------------------------------------ */

function outgoingHeaders(headers: Headers): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  headers.forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

function baseResponseHeaders(config: ServerConfig, requestId: string, origin: string | null): Headers {
  const headers = new Headers();
  headers.set("x-request-id", requestId);
  headers.set("x-contract-version", CONTRACT_VERSION);
  applySecurityHeaders(headers);
  applyCorsHeaders(headers, config.allowedOrigins, origin);
  // Worker 已给 /v1 预检带 methods/headers；桥接层生成的错误响应也补齐，保持一致。
  if (!headers.has("access-control-allow-methods")) {
    headers.set("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
  }
  if (!headers.has("access-control-allow-headers")) {
    headers.set(
      "access-control-allow-headers",
      "authorization, content-type, x-maltese-platform, x-maltese-app-version",
    );
  }
  return headers;
}

export function writeJsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Headers,
  closeAfter: boolean,
): void {
  const payload = Buffer.from(JSON.stringify(body));
  headers.set("content-type", JSON_CONTENT_TYPE);
  headers.set("cache-control", "no-store");
  if (status !== 204 && status !== 304) headers.set("content-length", String(payload.byteLength));
  if (closeAfter) headers.set("connection", "close");
  res.writeHead(status, outgoingHeaders(headers));
  res.end(status === 204 || status === 304 ? undefined : payload);
}

function sendBridgeError(
  req: IncomingMessage,
  res: ServerResponse,
  config: ServerConfig,
  requestId: string,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
  closeAfter = false,
): void {
  const headers = baseResponseHeaders(config, requestId, singleHeader(req.headers.origin) ?? null);
  if (extra["retry_after_seconds"] !== undefined) {
    headers.set("retry-after", String(extra["retry_after_seconds"]));
    if (extra["retry_after"] === undefined) {
      extra = { ...extra, retry_after: extra["retry_after_seconds"] };
    }
  }
  writeJsonResponse(
    res,
    status,
    { error: { code, message, ...extra } },
    headers,
    closeAfter,
  );
}

function extractRetryAfter(body: Buffer): string | null {
  if (body.byteLength === 0 || body.byteLength > 64 * 1024) return null;
  try {
    const parsed = JSON.parse(body.toString("utf8")) as {
      error?: { retry_after_seconds?: unknown };
    };
    const seconds = parsed.error?.retry_after_seconds;
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
      return String(Math.min(Math.ceil(seconds), 86_400));
    }
  } catch {
    return null;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 主处理器                                                             */
/* ------------------------------------------------------------------ */

export function createRelationServer(options: RelationServerOptions): RelationServer {
  const { config, db, logger } = options;
  const workerImpl: WorkerLike = options.worker ?? (worker as WorkerLike);
  const startedAtMs = options.startedAtMs ?? Date.now();
  const gate =
    options.gate ??
    new IpGate({
      ...options.gateOptions,
      onRegisterCircuitOpen: (failures) => {
        logger.warn("register circuit breaker opened", {
          failures,
          breaker_seconds: options.gateOptions?.registerBreakerMs
            ? Math.round(options.gateOptions.registerBreakerMs / 1000)
            : 600,
        });
        options.gateOptions?.onRegisterCircuitOpen?.(failures);
      },
    });

  const workerEnv = (): Env => ({
    DB: db,
    ENVIRONMENT: config.environment,
    ...(config.bootstrapInviteCode ? { BOOTSTRAP_INVITE_CODE: config.bootstrapInviteCode } : {}),
    MAX_ACCOUNTS: String(config.maxAccounts ?? 0),
    PAIRING_ENABLED: config.pairingEnabled ? "1" : "0",
    ...(config.pairingHmacSecret ? { PAIRING_HMAC_SECRET: config.pairingHmacSecret } : {}),
    ...(config.reportAdminToken ? { REPORT_ADMIN_TOKEN: config.reportAdminToken } : {}),
    ACCOUNT_V2_ENABLED: config.accountV2Enabled ? "1" : "0",
    ACCOUNT_V2_REGISTER_ENABLED: config.accountV2RegisterEnabled ? "1" : "0",
    SYNC_ENABLED: config.syncEnabled ? "1" : "0",
    CHAT_RELAY_ENABLED: config.chatRelayEnabled ? "1" : "0",
    ...options.envOverrides,
  });

  /** 统一 429/503 拒绝响应：业务路径与公网 `/readyz` 共用同一套 Retry-After 语义。 */
  function sendGateRejection(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    decision: GateReject,
    log: (status: number, extra?: Record<string, unknown>) => void,
  ): void {
    const code =
      decision.reason === "register_circuit_open" ? "service_unavailable" : "rate_limited";
    const message =
      decision.reason === "register_circuit_open"
        ? "注册入口临时熔断，请稍后再试"
        : decision.reason === "ip_auth_failed"
          ? "认证失败过于频繁，请稍后再试"
          : "请求过于频繁，请稍后再试";
    sendBridgeError(req, res, config, requestId, decision.status, code, message, {
      retry_after_seconds: decision.retryAfterSeconds,
    });
    log(decision.status, { gate: decision.reason });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = randomUUID();
    const started = performance.now();
    const method = (req.method ?? "GET").toUpperCase();
    const socketIp = normalizeRemoteAddress(req.socket.remoteAddress);
    const clientIp = resolveClientIp(req, config.trustProxy);
    const origin = singleHeader(req.headers.origin) ?? null;

    let pathname: string;
    try {
      const rawUrl = req.url ?? "/";
      if (!rawUrl.startsWith("/")) throw new Error("absolute-form request target rejected");
      pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
    } catch {
      sendBridgeError(req, res, config, requestId, 400, "invalid_request", "请求路径不合法");
      logger.warn("request rejected", {
        request_id: requestId,
        method,
        path: ":invalid",
        status: 400,
        duration_ms: Math.round(performance.now() - started),
      });
      return;
    }

    const log = (status: number, extra: Record<string, unknown> = {}): void => {
      logger.info("request", {
        request_id: requestId,
        method,
        path: redactPath(pathname),
        status,
        duration_ms: Math.round(performance.now() - started),
        ...(config.logLevel === "debug" ? { ip: maskIp(clientIp) } : {}),
        ...extra,
      });
    };

    /* ---- /readyz：回环轻量放行；非回环纳入 IP 闸门并脱敏 ---- */
    if (pathname === "/readyz") {
      // 只有 socket 与解析后的客户端 IP 同时是回环才走轻量分支：
      // TRUST_PROXY=1 时伪造 `X-Forwarded-For: 127.0.0.1` 无法绕过限流。
      const localProbe = isLoopbackClientIp(socketIp) && isLoopbackClientIp(clientIp);
      if (!localProbe) {
        const probeGate = gate.checkRequest(clientIp, pathname);
        if (!probeGate.ok) {
          sendGateRejection(req, res, requestId, probeGate, log);
          return;
        }
      }
      if (method !== "GET" && method !== "HEAD") {
        sendBridgeError(req, res, config, requestId, 405, "method_not_allowed", "GET /readyz only", {
          allow: "GET",
        });
        log(405);
        return;
      }
      const ready = buildReadyzPayload(db, config, startedAtMs);
      const headers = baseResponseHeaders(config, requestId, origin);
      writeJsonResponse(
        res,
        ready.status,
        localProbe ? ready.body : publicReadyzBody(ready.body),
        headers,
        false,
      );
      if (!localProbe) gate.noteResponse(clientIp, pathname, ready.status);
      if (!ready.body.ok) {
        logger.error("readiness probe failed", {
          request_id: requestId,
          db_error: ready.body.db,
        });
      }
      log(ready.status);
      return;
    }

    /* ---- /robots.txt ---- */
    if (pathname === "/robots.txt") {
      if (method !== "GET" && method !== "HEAD") {
        sendBridgeError(req, res, config, requestId, 405, "method_not_allowed", "GET /robots.txt only");
        log(405);
        return;
      }
      const headers = baseResponseHeaders(config, requestId, origin);
      const robots = "User-agent: *\nDisallow: /\n";
      headers.set("content-type", "text/plain; charset=utf-8");
      headers.set("cache-control", "no-store");
      headers.set("content-length", String(Buffer.byteLength(robots)));
      res.writeHead(200, outgoingHeaders(headers));
      res.end(method === "HEAD" ? undefined : robots);
      log(200);
      return;
    }

    /* ---- IP 闸门（真实 socket IP；伪造 XFF 无效） ---- */
    const decision: GateDecision = gate.checkRequest(clientIp, pathname);
    if (!decision.ok) {
      sendGateRejection(req, res, requestId, decision, log);
      return;
    }

    /* ---- 请求体：硬上限 16KB ---- */
    let body: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const read = await readRequestBody(req, config.maxBodyBytes);
      if (!read.ok) {
        const tooLarge = read.reason === "too_large";
        sendBridgeError(
          req,
          res,
          config,
          requestId,
          tooLarge ? 413 : 400,
          tooLarge ? "payload_too_large" : "invalid_request",
          tooLarge
            ? `请求体超过 ${config.maxBodyBytes}B 上限`
            : "请求体读取失败或被中断",
          tooLarge ? { limit_bytes: config.maxBodyBytes } : {},
          true,
        );
        log(tooLarge ? 413 : 400);
        return;
      }
      body = read.buffer;
    }

    /* ---- 构造 Web Request 并交给 Worker ---- */
    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = singleHeader(req.headers[name]);
      if (value !== undefined) headers.set(name, value);
    }
    // 关键：只信 socket IP（或 TRUST_PROXY=1 时可信反代给的 XFF 首段）。
    // 两个 IP 头都用真实来源覆盖，客户端伪造的同名头在 FORWARDED_REQUEST_HEADERS 白名单外，
    // 根本进不了 Web Request；Worker 侧 `requestIp()` 读到的永远是真实来源。
    headers.set("x-real-ip", clientIp);
    headers.set("cf-connecting-ip", clientIp);
    if (body !== undefined && body.byteLength > 0) {
      headers.set("content-length", String(body.byteLength));
    }

    let webRequest: Request;
    try {
      const rawUrl = req.url ?? "/";
      const url = new URL(rawUrl, "http://127.0.0.1");
      webRequest = new Request(url.toString(), {
        method,
        headers,
        ...(body !== undefined && body.byteLength > 0 ? { body } : {}),
      });
    } catch (error) {
      sendBridgeError(req, res, config, requestId, 400, "invalid_request", "请求构造失败");
      logger.warn("request construct failed", {
        request_id: requestId,
        error_name: error instanceof Error ? error.name : "Error",
      });
      log(400);
      return;
    }

    let response: Response;
    try {
      response = await workerImpl.fetch(webRequest, workerEnv());
    } catch (error) {
      sendBridgeError(req, res, config, requestId, 500, "internal_error", "服务内部错误");
      // 红线：异常 message / stack 可能拼接了请求 URL、SQL 片段或标题正文，绝不写日志。
      logger.error("worker fetch failed", {
        request_id: requestId,
        method,
        path: redactPath(pathname),
        error_name: error instanceof Error ? error.name : "Error",
      });
      gate.noteResponse(clientIp, pathname, 500);
      log(500);
      return;
    }

    let responseBody: Buffer;
    try {
      const raw = Buffer.from(await response.arrayBuffer());
      if (raw.byteLength > MAX_RESPONSE_BYTES) {
        throw new Error("response_too_large");
      }
      responseBody = raw;
    } catch (error) {
      sendBridgeError(req, res, config, requestId, 500, "internal_error", "响应序列化失败");
      logger.error("response body failed", {
        request_id: requestId,
        error_name: error instanceof Error ? error.name : "Error",
      });
      gate.noteResponse(clientIp, pathname, 500);
      log(500);
      return;
    }

    const responseHeaders = new Headers(response.headers);
    responseHeaders.delete("transfer-encoding");
    responseHeaders.delete("connection");
    responseHeaders.delete("keep-alive");
    responseHeaders.delete("content-length");
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      responseHeaders.set(name, value);
    }
    responseHeaders.set("x-request-id", requestId);
    responseHeaders.set("x-contract-version", CONTRACT_VERSION);
    applyCorsHeaders(responseHeaders, config.allowedOrigins, origin);

    if (
      response.status === 429 &&
      !responseHeaders.has("retry-after")
    ) {
      const retryAfter = extractRetryAfter(responseBody);
      if (retryAfter !== null) {
        responseHeaders.set("retry-after", retryAfter);
        logger.warn("429 missing Retry-After; bridge supplied", {
          request_id: requestId,
          retry_after_seconds: Number(retryAfter),
        });
      }
    }

    if (response.status !== 204 && response.status !== 304) {
      responseHeaders.set("content-length", String(responseBody.byteLength));
    }

    res.writeHead(response.status, outgoingHeaders(responseHeaders));
    res.end(method === "HEAD" ? undefined : responseBody);

    gate.noteResponse(clientIp, pathname, response.status);
    log(response.status);
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        try {
          sendBridgeError(req, res, config, randomUUID(), 500, "internal_error", "服务内部错误");
        } catch {
          res.destroy();
        }
      } else {
        res.destroy();
      }
      logger.error("unhandled bridge error", {
        error_name: error instanceof Error ? error.name : "Error",
      });
    });
  };

  const server = config.tlsCertPath && config.tlsKeyPath
    ? createHttpsServer({ cert: readFileSync(config.tlsCertPath), key: readFileSync(config.tlsKeyPath), minVersion: "TLSv1.2" }, handler)
    : createServer(handler);
  server.keepAliveTimeout = 5000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.maxConnections = 200;

  server.on("clientError", (error, socket) => {
    const code = (error as { code?: string }).code ?? "client_error";
    logger.warn("client error", { code });
    if (!socket.writable || socket.destroyed) {
      socket.destroy();
      return;
    }
    const body = '{"error":{"code":"invalid_request","message":"Bad Request"}}';
    socket.end(
      "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\n" +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  });

  return { server, gate, handler };
}

/** 与 Worker 契约保持一致的 16KB 业务上限，供启动校验与文档引用。 */
export const BRIDGE_BODY_LIMIT_BYTES = LIMITS.requestBytes;
