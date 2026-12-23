/**
 * Maltese relation-worker —— 入口（T-56 / 契约 2.1.0）。
 *
 * 已实现：
 *   GET  /health                                —— 契约/预算/传输策略/端点清单
 *   POST /v2/auth/register|login|recover|attach  —— 独立账号（密码 + 一次性恢复码）
 *   POST /v1/auth/register                       —— 仅引导首账号（BOOTSTRAP_INVITE_CODE）
 *   POST /v1/auth/refresh                        —— 轮换 device_token
 *   POST /v1/pairing/code、DELETE 同路径          —— 10 位一次性配对码（HMAC 入库）
 *   POST /v1/pairing/claims                      —— 用对方码登记配对意向
 *   GET  /v1/pairing/candidates                  —— 双向候选列表
 *   POST /v1/pairing/candidates/:id/{confirm,cancel,reject}
 *                                                —— 两端各自确认后同事务建关系
 *   GET  /v1/relations                           —— 列出本人关系（peer 只含展示名/形象）
 *   DELETE /v1/relations/:id                     —— 解绑（revoke，保留审计行）
 *   POST /v1/blocks/:id                          —— 拉黑（同事务撤销关系/待配对/RTC 投递）
 *   POST /v1/reports                             —— 举报（预设类别 + 服务端证据）
 *   GET/POST /v1/admin/reports[/:id]             —— 运维审核（REPORT_ADMIN_TOKEN）
 *   DELETE /v1/devices/:id                       —— 撤销自己账号的设备
 *   PUT  /v1/presence、GET /v1/presence/:relation_id
 *   POST /v1/rtc/sessions、:id/signals、:id/close —— 1:1 RTC 信令
 *   GET/PUT/DELETE /v1/reminders                 —— 只存配置
 * 旧单方入口 /v1/relations/invite|accept 返回 426 upgrade_required。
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
import { errorResponse, json, preflightResponse, type RouteContext } from "./http.ts";
import type { Env } from "./db.ts";
import { handleRefresh, handleRegister } from "./auth.ts";
import { pairCodeRoute } from "./pair-code.ts";
import { pairingRoute, PAIRING_LIMITS } from "./pairing.ts";
import { revokeDevice } from "./device-revoke.ts";
import { blockAccount } from "./blocks.ts";
import { submitReport } from "./reports.ts";
import { reviewReports } from "./report-admin.ts";
import { accountRoute } from "./account-v2.ts";
import { syncRoute } from "./sync.ts";
import { chatRelayRoute } from "./chat-relay.ts";
import { soccerRoute } from "./soccer.ts";
import {
  handleRelationDelete,
  handleRelationList,
} from "./relations.ts";
import { handlePresenceGet, handlePresencePut } from "./presence-api.ts";
import {
  handleRtcClose,
  handleRtcSessionCreate,
  handleRtcSignalList,
  handleRtcSignalPost,
} from "./rtc-api.ts";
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
  const configuredCap = /^\d+$/.test(env.MAX_ACCOUNTS ?? "0") ? Number(env.MAX_ACCOUNTS ?? "0") : 0;
  const maxAccounts = configuredCap > 0 ? configuredCap : null;
  const budget = estimateDailyBudget(maxAccounts ?? MAX_ACCOUNTS);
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
      todo_sync: env.SYNC_ENABLED !== "0",
      chat_relay: env.CHAT_RELAY_ENABLED !== "0",
      soccer: true,
    },
    auth: {
      registration: "bootstrap-only",
      account_v2: env.ACCOUNT_V2_ENABLED === "1",
      account_v2_register: env.ACCOUNT_V2_REGISTER_ENABLED === "1",
      pairing_enabled: env.PAIRING_ENABLED === "1",
      max_accounts: maxAccounts,
      bootstrap_invite_code: Boolean(env.BOOTSTRAP_INVITE_CODE),
    },
    pairing: {
      enabled: env.PAIRING_ENABLED === "1",
      code_length: 10,
      code_ttl_seconds: 600,
      ...PAIRING_LIMITS,
    },
    soccer: { poll_seconds: 2, reconnect_seconds: 30, rounds: 6 },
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
      max_accounts: maxAccounts,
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
      "POST /v2/auth/register",
      "POST /v2/auth/login",
      "POST /v2/auth/recover",
      "POST /v2/auth/attach",
      "POST /v1/pairing/code",
      "DELETE /v1/pairing/code",
      "POST /v1/pairing/claims",
      "GET /v1/pairing/candidates",
      "POST /v1/pairing/candidates/:id/confirm",
      "POST /v1/pairing/candidates/:id/cancel",
      "POST /v1/pairing/candidates/:id/reject",
      "GET /v1/relations",
      "DELETE /v1/relations/:id",
      "POST /v1/blocks/:id",
      "POST /v1/reports",
      "GET /v1/admin/reports",
      "POST /v1/admin/reports/:id",
      "DELETE /v1/devices/:id",
      "PUT /v1/presence",
      "GET /v1/presence/:relation_id",
      "POST /v1/rtc/sessions",
      "POST /v1/rtc/sessions/:id/signals",
      "GET /v1/rtc/sessions/:id/signals",
      "POST /v1/rtc/sessions/:id/close",
      "GET /v1/reminders",
      "PUT /v1/reminders",
      "DELETE /v1/reminders/:id",
      "GET /v1/sync/snapshot",
      "GET /v1/sync/pull",
      "GET /v1/sync/todos",
      "POST /v1/sync/push",
      "POST /v1/sync/todos/push",
      "GET /v1/sync/mobile-manifest",
      "PUT /v1/sync/mobile-manifest",
      "DELETE /v1/sync/data",
      "POST /v1/chat-relay/messages",
      "GET /v1/chat-relay/messages/:request_id",
      "POST /v1/chat-relay/messages/:request_id/ack",
      "POST /v1/chat-relay/poll",
      "POST /v1/chat-relay/replies",
    ],
  };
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
    return errorResponse(426, "upgrade_required", "Please upgrade to use the new pairing protocol.");
  }
  if (endpoint.method === "POST" && endpoint.path === "/v1/relations/accept") {
    return errorResponse(426, "upgrade_required", "Please upgrade to use the new pairing protocol.");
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
  if (endpoint.method === "GET" && endpoint.path === "/v1/presence/:relation_id") {
    return handlePresenceGet(ctx);
  }
  if (endpoint.method === "POST" && endpoint.path === "/v1/rtc/sessions") {
    return handleRtcSessionCreate(ctx);
  }
  if (endpoint.method === "POST" && endpoint.path.endsWith("/signals")) {
    return handleRtcSignalPost(ctx);
  }
  if (endpoint.method === "GET" && endpoint.path.endsWith("/signals")) {
    return handleRtcSignalList(ctx);
  }
  if (endpoint.method === "POST" && endpoint.path.endsWith("/close")) {
    return handleRtcClose(ctx);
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
    if (rawMethod === "OPTIONS" && (url.pathname.startsWith("/v1/") || url.pathname.startsWith("/v2/"))) {
      return preflightResponse();
    }

    if (url.pathname === "/v1/soccer/matches") {
      if (method !== "POST") return errorResponse(405, "method_not_allowed", "POST only");
      return soccerRoute({ request, env, url, params: {} }, "", "create");
    }
    if (url.pathname === "/v1/soccer/matches/active") {
      if (method !== "GET") return errorResponse(405, "method_not_allowed", "GET only");
      return soccerRoute({ request, env, url, params: {} }, "", "active");
    }
    const soccerMatch = /^\/v1\/soccer\/matches\/([0-9a-f-]+)(\/act|\/resign|\/accept|\/reject|\/cancel)?$/i.exec(url.pathname);
    if (soccerMatch) {
      const action = !!soccerMatch[2];
      if (method !== (action ? "POST" : "GET")) return errorResponse(405, "method_not_allowed", action ? "POST only" : "GET only");
      const operation = soccerMatch[2]?.slice(1) as "act" | "resign" | "accept" | "reject" | "cancel" | undefined;
      return soccerRoute({ request, env, url, params: {} }, soccerMatch[1] ?? "", operation ?? "get");
    }

    if (url.pathname === "/v1/pairing/code") {
      if (method !== "POST" && method !== "DELETE") return json({ error: { code: "method_not_allowed", message: "POST or DELETE only" } }, 405, { allow: "POST, DELETE" });
      return pairCodeRoute({ request, env, url, params: {} });
    }
    if (url.pathname === "/v1/pairing/claims" || url.pathname === "/v1/pairing/candidates" || /^\/v1\/pairing\/candidates\/[^/]+\/(confirm|cancel|reject)$/.test(url.pathname)) {
      return pairingRoute({ request, env, url, params: {} });
    }
    const accountV2Route = /^\/v2\/auth\/(register|login|recover|attach)$/.exec(url.pathname);
    if (accountV2Route) {
      if (method !== "POST") return json({ error: { code: "method_not_allowed", message: "POST only" } }, 405, { allow: "POST" });
      return accountRoute({ request, env, url, params: { action: accountV2Route[1] ?? "" } });
    }
    if (url.pathname === "/v1/sync" || url.pathname.startsWith("/v1/sync/")) {
      return syncRoute({ request, env, url, params: {} });
    }
    if (url.pathname === "/v1/chat-relay" || url.pathname.startsWith("/v1/chat-relay/")) {
      return chatRelayRoute({ request, env, url, params: {} });
    }
    if (url.pathname === "/v1/reports") {
      if (method !== "POST") return json({ error: { code: "method_not_allowed", message: "POST only" } }, 405, { allow: "POST" });
      return submitReport({ request, env, url, params: {} });
    }
    if (url.pathname === "/v1/admin/reports") {
      if (method !== "GET") return json({ error: { code: "method_not_allowed", message: "GET only" } }, 405, { allow: "GET" });
      return reviewReports({ request, env, url, params: {} });
    }
    const reviewRoute = /^\/v1\/admin\/reports\/([^/]+)$/.exec(url.pathname);
    if (reviewRoute) {
      if (method !== "POST") return json({ error: { code: "method_not_allowed", message: "POST only" } }, 405, { allow: "POST" });
      return reviewReports({ request, env, url, params: { id: reviewRoute[1] ?? "" } });
    }
    const deviceRoute = /^\/v1\/devices\/([^/]+)$/.exec(url.pathname);
    if (deviceRoute) {
      if (method !== "DELETE") return json({ error: { code: "method_not_allowed", message: "DELETE only" } }, 405, { allow: "DELETE" });
      return revokeDevice({ request, env, url, params: { id: deviceRoute[1] ?? "" } });
    }
    const blockRoute = /^\/v1\/blocks\/([^/]+)$/.exec(url.pathname);
    if (blockRoute) {
      if (method !== "POST") return json({ error: { code: "method_not_allowed", message: "POST only" } }, 405, { allow: "POST" });
      return blockAccount({ request, env, url, params: { id: blockRoute[1] ?? "" } });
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

    let matchedParamPath = false;
    for (const route of PARAM_ROUTES) {
      const match = route.regex.exec(url.pathname);
      if (!match) continue;
      matchedParamPath = true;
      if (route.endpoint.method !== method) continue;
      const params: Record<string, string> = {};
      for (let index = 0; index < route.names.length; index += 1) {
        const name = route.names[index];
        const value = match[index + 1];
        if (name !== undefined && value !== undefined) params[name] = decodeURIComponent(value);
      }
      return dispatch(route.endpoint, { request, env, url, params });
    }
    if (matchedParamPath) {
      const allow = allowedMethodsForPath(url.pathname).join(", ");
      return json(
        {
          error: { code: "method_not_allowed", message: `${url.pathname} 只接受 ${allow}` },
        } satisfies ErrorEnvelope,
        405,
        { allow },
      );
    }

    return errorResponse(404, "not_found", "未知路由（2.0.9 契约不含群聊等其它路径）");
  },
};
