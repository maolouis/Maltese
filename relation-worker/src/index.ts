/**
 * Maltese relation-worker —— M0 入口。
 *
 * M0 只实现：
 *   GET /health                        —— 契约/预算/传输策略/DataChannel 协议探针
 *   PUT /v1/presence                   —— PetPresence(put) 白名单校验真实运行，合法后 501（落库属 M2）
 *   POST /v1/rtc/sessions/:id/signals  —— 包体/TTL/kind 校验真实运行，合法后 501（属 M2）
 * 其余冻结端点一律返回 501 + stage，证明路径已冻结但实现留给 M1/M2/M3。
 */

import {
  CONTRACT_VERSION,
  FROZEN_ENDPOINTS,
  LIMITS,
  MAX_ACCOUNTS,
  PRESENCE_OFFLINE_SECONDS,
  PRESENCE_POLL_SECONDS,
  RATE_LIMITS,
  SERVICE_NAME,
  DATACHANNEL_TYPES,
  endpointLabel,
  estimateDailyBudget,
  primaryErrorCode,
  validatePetPresence,
  validateSignalEnvelope,
  type ErrorEnvelope,
  type FrozenEndpoint,
  type HttpMethod,
  type ValidationIssue,
} from "./contracts.ts";
import {
  CONNECTION_POLICY,
  STUN_SERVERS,
  TRANSPORT_POLICY,
  TRANSPORT_STATES,
  stunIceServers,
} from "./policy.ts";

/** D1 的结构化最小子集：M0 不碰库，M1 可换成 @cloudflare/workers-types 的 D1Database。 */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch(statements: D1PreparedStatementLike[]): Promise<unknown>;
  exec(query: string): Promise<unknown>;
}

export interface Env {
  DB?: D1DatabaseLike;
  ENVIRONMENT?: string;
}

interface RouteContext {
  request: Request;
  env: Env;
  url: URL;
  params: Record<string, string>;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-contract-version": CONTRACT_VERSION,
} as const;

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extra: Partial<ErrorEnvelope["error"]> = {},
): Response {
  const envelope: ErrorEnvelope = { error: { code, message, ...extra } };
  return json(envelope, status);
}

function validationError(status: 400 | 413, issues: ValidationIssue[], message: string): Response {
  return errorResponse(status, primaryErrorCode(issues), message, { issues });
}

/* ------------------------------------------------------------------ */
/* /health                                                             */
/* ------------------------------------------------------------------ */

export function healthPayload(env: Env, now: Date = new Date()) {
  const budget = estimateDailyBudget(MAX_ACCOUNTS);
  return {
    ok: true,
    service: SERVICE_NAME,
    contract: CONTRACT_VERSION,
    stage: "M0",
    server_time_utc: now.toISOString(),
    environment: env.ENVIRONMENT ?? "local",
    features: {
      group_chat: false,
      server_side_reminders: false,
      paid_turn: false,
      presence_relay: true,
      webrtc_p2p: true,
    },
    limits: {
      sdp_bytes: LIMITS.sdpBytes,
      ice_bytes: LIMITS.iceBytes,
      request_bytes: LIMITS.requestBytes,
      datachannel_message_bytes: LIMITS.datachannelMessageBytes,
      status_text_chars: LIMITS.statusTextChars,
      signal_ttl_seconds: LIMITS.signalTtlSeconds,
      presence_offline_seconds: PRESENCE_OFFLINE_SECONDS,
    },
    quota: {
      max_accounts: MAX_ACCOUNTS,
      presence_poll_seconds: PRESENCE_POLL_SECONDS,
      polls_per_day: budget.pollsPerDay,
      requests_per_day: budget.requestsPerDay,
      d1_writes_per_day: budget.d1WritesPerDay,
      free_tier_requests_per_day: 100_000,
      fits_free_tier: budget.fitsFreeTier,
    },
    rate_limits: RATE_LIMITS,
    transport: {
      mode: TRANSPORT_POLICY.mode,
      relay_fallback_ms: TRANSPORT_POLICY.relayFallbackMs,
      stun_servers: [...STUN_SERVERS],
      ice_servers: stunIceServers(),
      paid_turn: TRANSPORT_POLICY.paidTurn,
      relay_only_toggle: TRANSPORT_POLICY.relayOnlyToggle,
      ip_disclosure_on_first_enable: TRANSPORT_POLICY.ipDisclosureOnFirstEnable,
    },
    connection: {
      states: [...TRANSPORT_STATES],
      ice_timeout_ms: CONNECTION_POLICY.iceTimeoutMs,
      signal_poll_ms: CONNECTION_POLICY.signalPollMs,
      p2p_heartbeat_ms: CONNECTION_POLICY.p2pHeartbeatMs,
      missed_heartbeats_before_reconnect: CONNECTION_POLICY.missedHeartbeatsBeforeReconnect,
      relay_poll_seconds: CONNECTION_POLICY.relayPollSeconds,
      relay_retry_p2p_ms: CONNECTION_POLICY.relayRetryP2pMs,
      offline_after_seconds: CONNECTION_POLICY.offlineAfterSeconds,
    },
    datachannel: {
      max_bytes: LIMITS.datachannelMessageBytes,
      types: [...DATACHANNEL_TYPES],
    },
    endpoints: FROZEN_ENDPOINTS.map(endpointLabel),
    implemented: [
      "GET /health",
      "PUT /v1/presence (validate-only)",
      "POST /v1/rtc/sessions/:id/signals (validate-only)",
    ],
  };
}

/* ------------------------------------------------------------------ */
/* 请求体读取（16KB 硬上限）                                            */
/* ------------------------------------------------------------------ */

type BodyResult =
  | { ok: true; value: unknown; bytes: number }
  | { ok: false; response: Response };

async function readJsonBody(
  request: Request,
  maxBytes: number = LIMITS.requestBytes,
): Promise<BodyResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    return {
      ok: false,
      response: errorResponse(413, "payload_too_large", `请求体超过 ${maxBytes}B 上限`),
    };
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    return {
      ok: false,
      response: errorResponse(
        413,
        "payload_too_large",
        `请求体 ${buffer.byteLength}B 超过 ${maxBytes}B 上限`,
      ),
    };
  }
  if (buffer.byteLength === 0) {
    return { ok: false, response: errorResponse(400, "invalid_json", "请求体为空") };
  }
  try {
    return {
      ok: true,
      value: JSON.parse(new TextDecoder().decode(buffer)) as unknown,
      bytes: buffer.byteLength,
    };
  } catch {
    return { ok: false, response: errorResponse(400, "invalid_json", "请求体不是合法 JSON") };
  }
}

/* ------------------------------------------------------------------ */
/* M0 校验入口                                                         */
/* ------------------------------------------------------------------ */

async function handlePresencePut(ctx: RouteContext): Promise<Response> {
  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const result = validatePetPresence(body.value, { mode: "put" });
  if (!result.ok) {
    return validationError(400, result.issues, "PetPresence 校验失败");
  }
  return errorResponse(
    501,
    "not_implemented",
    "PetPresence 已通过白名单校验；D1 落库与 90s 离线判定属 M2",
    { stage: "M2", issues: [] },
  );
}

async function handleSignalPost(ctx: RouteContext): Promise<Response> {
  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const sessionId = ctx.params["id"] ?? "";
  const result = validateSignalEnvelope(body.value, body.bytes, { sessionId });
  if (!result.ok) {
    return validationError(result.status, result.issues, "信令包体校验失败");
  }
  return errorResponse(
    501,
    "not_implemented",
    "信令已通过包体/TTL/kind 校验；120s 落库与 since_seq 拉取属 M2",
    { stage: "M2" },
  );
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

function compileTemplatePath(template: string): { regex: RegExp; names: string[] } {
  const names: string[] = [];
  const segments = template.split("/").map((segment) => {
    if (segment.startsWith(":")) {
      names.push(segment.slice(1));
      return "([^/]+)";
    }
    return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return { regex: new RegExp(`^${segments.join("/")}$`), names };
}

interface ParamRoute {
  endpoint: FrozenEndpoint;
  regex: RegExp;
  names: string[];
}

const EXACT_ROUTES: FrozenEndpoint[] = FROZEN_ENDPOINTS.filter(
  (endpoint) => !endpoint.path.includes(":"),
);
const PARAM_ROUTES: ParamRoute[] = FROZEN_ENDPOINTS.filter((endpoint) =>
  endpoint.path.includes(":"),
).map((endpoint) => ({ endpoint, ...compileTemplatePath(endpoint.path) }));

function allowedMethodsForPath(pathname: string): string[] {
  const methods = FROZEN_ENDPOINTS.filter((endpoint) => {
    if (!endpoint.path.includes(":")) return endpoint.path === pathname;
    return compileTemplatePath(endpoint.path).regex.test(pathname);
  }).map((endpoint) => endpoint.method);
  return [...new Set(methods)].sort();
}

async function dispatch(endpoint: FrozenEndpoint, ctx: RouteContext): Promise<Response> {
  if (endpoint.method === "PUT" && endpoint.path === "/v1/presence") {
    return handlePresencePut(ctx);
  }
  if (endpoint.method === "POST" && endpoint.path.endsWith("/signals")) {
    return handleSignalPost(ctx);
  }
  return errorResponse(501, "not_implemented", `${endpointLabel(endpoint)} 属 ${endpoint.stage}`, {
    stage: endpoint.stage,
    issues: [],
  });
}

export default {
  async fetch(request: Request, env: Env = {}): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase() as HttpMethod;

    if (url.pathname === "/health") {
      if (method !== "GET") {
        return json(
          { error: { code: "method_not_allowed", message: "GET /health only" } } satisfies ErrorEnvelope,
          405,
          { allow: "GET" },
        );
      }
      return json(healthPayload(env));
    }

    for (const endpoint of EXACT_ROUTES) {
      if (endpoint.path !== url.pathname) continue;
      if (endpoint.method !== method) {
        const allow = allowedMethodsForPath(url.pathname).join(", ");
        return json(
          {
            error: {
              code: "method_not_allowed",
              message: `${url.pathname} 只接受 ${allow}`,
            },
          } satisfies ErrorEnvelope,
          405,
          { allow },
        );
      }
      return dispatch(endpoint, { request, env, url, params: {} });
    }

    for (const route of PARAM_ROUTES) {
      const match = route.regex.exec(url.pathname);
      if (!match) continue;
      const params: Record<string, string> = {};
      for (let index = 0; index < route.names.length; index += 1) {
        const name = route.names[index];
        const value = match[index + 1];
        if (name !== undefined && value !== undefined) params[name] = decodeURIComponent(value);
      }
      if (route.endpoint.method !== method) {
        const allow = allowedMethodsForPath(url.pathname).join(", ");
        return json(
          {
            error: { code: "method_not_allowed", message: `${url.pathname} 只接受 ${allow}` },
          } satisfies ErrorEnvelope,
          405,
          { allow },
        );
      }
      return dispatch(route.endpoint, { request, env, url, params });
    }

    return errorResponse(404, "not_found", "未知路由（2.0.9 契约不含群聊等其它路径）");
  },
};
