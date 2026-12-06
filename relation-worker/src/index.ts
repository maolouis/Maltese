/**
 * Maltese relation-worker —— 入口（M1）。
 *
 * 已实现：
 *   GET  /health                        —— 契约/预算/传输策略/DataChannel 协议探针
 *   POST /v1/auth/register              —— 邀请制注册，签发 device_token + refresh_token
 *   POST /v1/auth/refresh               —— 轮换 device_token
 *   POST /v1/relations/invite           —— 8 位一次性邀请码（10 分钟）
 *   POST /v1/relations/accept           —— 接受邀请，建立 1:1 active 关系
 *   GET  /v1/relations                  —— 列出本人关系（peer 只含展示名/形象）
 *   DELETE /v1/relations/:id            —— 解绑（revoke，保留审计行）
 *   PUT  /v1/presence                   —— M0 白名单校验真实运行，合法后 501（M2 落库）
 *   POST /v1/rtc/sessions/:id/signals   —— M0 包体/TTL 校验真实运行，合法后 501（M2 落库）
 * 其余冻结端点（presence GET / RTC sessions / reminders）返回 501 + stage。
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
  validatePetPresence,
  validateSignalEnvelope,
  type ErrorEnvelope,
  type FrozenEndpoint,
  type HttpMethod,
} from "./contracts.ts";
import {
  CONNECTION_POLICY,
  STUN_SERVERS,
  TRANSPORT_POLICY,
  TRANSPORT_STATES,
  stunIceServers,
} from "./policy.ts";
import { errorResponse, json, preflightResponse, readJsonBody, validationError, type RouteContext } from "./http.ts";
import type { Env } from "./db.ts";
import { handleRefresh, handleRegister } from "./auth.ts";
import {
  handleRelationAccept,
  handleRelationDelete,
  handleRelationInvite,
  handleRelationList,
} from "./relations.ts";
import {
  handleReminderDelete,
  handleReminderList,
  handleReminderPut,
} from "./reminders.ts";

export type { D1DatabaseLike, D1PreparedStatementLike, Env } from "./db.ts";

/* ------------------------------------------------------------------ */
/* /health                                                             */
/* ------------------------------------------------------------------ */

export function healthPayload(env: Env, now: Date = new Date()) {
  const budget = estimateDailyBudget(MAX_ACCOUNTS);
  return {
    ok: true,
    service: SERVICE_NAME,
    contract: CONTRACT_VERSION,
    stage: "M3",
    server_time_utc: now.toISOString(),
    environment: env.ENVIRONMENT ?? "local",
    features: {
      group_chat: false,
      server_side_reminders: false,
      paid_turn: false,
      presence_relay: true,
      webrtc_p2p: true,
    },
    auth: {
      registration: "invite-only",
      max_accounts: MAX_ACCOUNTS,
      bootstrap_invite_code: Boolean(env.BOOTSTRAP_INVITE_CODE),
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
      "POST /v1/auth/register",
      "POST /v1/auth/refresh",
      "POST /v1/relations/invite",
      "POST /v1/relations/accept",
      "GET /v1/relations",
      "DELETE /v1/relations/:id",
      "PUT /v1/presence (validate-only)",
      "POST /v1/rtc/sessions/:id/signals (validate-only)",
      "GET /v1/reminders",
      "PUT /v1/reminders",
      "DELETE /v1/reminders/:id",
    ],
  };
}

/* ------------------------------------------------------------------ */
/* M0 校验入口（M2 落库前保持 501）                                      */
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
  if (endpoint.method === "POST" && endpoint.path === "/v1/auth/register") {
    return handleRegister(ctx);
  }
  if (endpoint.method === "POST" && endpoint.path === "/v1/auth/refresh") {
    return handleRefresh(ctx);
  }
  if (endpoint.method === "POST" && endpoint.path === "/v1/relations/invite") {
    return handleRelationInvite(ctx);
  }
  if (endpoint.method === "POST" && endpoint.path === "/v1/relations/accept") {
    return handleRelationAccept(ctx);
  }
  if (endpoint.method === "GET" && endpoint.path === "/v1/relations") {
    return handleRelationList(ctx);
  }
  if (endpoint.method === "DELETE" && endpoint.path === "/v1/relations/:id") {
    return handleRelationDelete(ctx);
  }
  if (endpoint.method === "GET" && endpoint.path === "/v1/reminders") {
    return handleReminderList(ctx);
  }
  if (endpoint.method === "PUT" && endpoint.path === "/v1/reminders") {
    return handleReminderPut(ctx);
  }
  if (endpoint.method === "DELETE" && endpoint.path === "/v1/reminders/:id") {
    return handleReminderDelete(ctx);
  }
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
    const rawMethod = request.method.toUpperCase();
    const method = rawMethod as HttpMethod;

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

    // 桌面端 WebView 与 Workers 不同源：所有 /v1 接口支持 CORS 预检。
    if (rawMethod === "OPTIONS" && url.pathname.startsWith("/v1/")) {
      return preflightResponse();
    }

    const exactMatches = EXACT_ROUTES.filter((endpoint) => endpoint.path === url.pathname);
    if (exactMatches.length > 0) {
      const matched = exactMatches.find((endpoint) => endpoint.method === method);
      if (matched) return dispatch(matched, { request, env, url, params: {} });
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
