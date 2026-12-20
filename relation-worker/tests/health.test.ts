import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.ts";
import { CONTRACT_VERSION, estimateDailyBudget } from "../src/contracts.ts";
import type { Env } from "../src/db.ts";
import { jsonHeaders, register, setupEnv } from "./support/m1-harness.ts";

const BASE = "http://relation.local";
const RELATION = "33333333-3333-4333-8333-333333333333";
const SESSION = "22222222-2222-4222-8222-222222222222";

function call(path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`${BASE}${path}`, init), {});
}

function callEnv(env: Env, path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`${BASE}${path}`, init), env);
}

async function authedEnv(): Promise<{ env: Env; token: string }> {
  const harness = setupEnv();
  const account = await register(harness.env, "测试设备");
  return { env: harness.env, token: account.device_token };
}

function validPresenceBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    relation_id: RELATION,
    seq: 7,
    character_id: "xiaobai",
    online: true,
    action: "working",
    vitals: { energy: 3, mood: 4, bond: 4, focus: 3 },
    sleep_mode: null,
    status_text: "写代码中",
    ...overrides,
  });
}

test("GET /health 返回 200 与冻结常量", async () => {
  const response = await call("/health");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-contract-version"), CONTRACT_VERSION);

  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body["ok"], true);
  assert.equal(body["contract"], CONTRACT_VERSION);
  assert.equal(body["stage"], "M3");

  const quota = body["quota"] as Record<string, unknown>;
  // 未配置 MAX_ACCOUNTS 时不承诺硬上限；预算仍按 20 账号的参考值展示。
  assert.equal(quota["max_accounts"], null);
  assert.equal(quota["presence_poll_seconds"], 60);
  assert.equal(quota["polls_per_day"], 28_800);
  assert.equal(quota["requests_per_day"], 57_600);
  assert.equal(quota["d1_writes_per_day"], 28_800);
  assert.equal(quota["fits_free_tier"], true);

  const limits = body["limits"] as Record<string, unknown>;
  assert.equal(limits["sdp_bytes"], 8192);
  assert.equal(limits["ice_bytes"], 2048);
  assert.equal(limits["request_bytes"], 16384);
  assert.equal(limits["datachannel_message_bytes"], 2048);
  assert.equal(limits["status_text_chars"], 40);
  assert.equal(limits["signal_ttl_seconds"], 120);
  assert.equal(limits["presence_offline_seconds"], 90);

  const features = body["features"] as Record<string, unknown>;
  assert.equal(features["group_chat"], false);
  assert.equal(features["server_side_reminders"], false);
  assert.equal(features["paid_turn"], false);

  const transport = body["transport"] as Record<string, unknown>;
  assert.equal(transport["mode"], "p2p-first");
  assert.equal(transport["relay_fallback_ms"], 8_000);
  assert.deepEqual(transport["stun_servers"], [
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
    "stun:global.stun.twilio.com:3478",
  ]);
  assert.equal(transport["paid_turn"], false);

  const connection = body["connection"] as Record<string, unknown>;
  assert.deepEqual(connection["states"], [
    "idle",
    "signaling",
    "connecting",
    "p2p",
    "relay",
    "reconnecting",
    "offline",
  ]);
  assert.equal(connection["ice_timeout_ms"], 8_000);
  assert.equal(connection["signal_poll_ms"], 1_000);
  assert.equal(connection["p2p_heartbeat_ms"], 10_000);
  assert.equal(connection["missed_heartbeats_before_reconnect"], 3);
  assert.equal(connection["relay_retry_p2p_ms"], 300_000);

  const datachannel = body["datachannel"] as Record<string, unknown>;
  assert.deepEqual(datachannel["types"], ["presence", "ping", "pong", "bye"]);

  const endpoints = body["endpoints"] as string[];
  assert.ok(endpoints.includes("PUT /v1/presence"));
  assert.ok(endpoints.includes("POST /v1/rtc/sessions/:id/signals"));
  assert.ok(endpoints.includes("POST /v1/auth/register"));
  assert.ok(endpoints.includes("GET /v1/reminders"));
  assert.ok(endpoints.includes("PUT /v1/reminders"));
  assert.ok(endpoints.includes("DELETE /v1/reminders/:id"));
  assert.equal(
    endpoints.some((endpoint) => endpoint.toLowerCase().includes("group")),
    false,
    "2.0.9 契约不允许出现群聊端点",
  );
});

test("GET /health 的预算与 estimateDailyBudget 一致", async () => {
  const response = await call("/health");
  const body = (await response.json()) as { quota: Record<string, number> };
  const budget = estimateDailyBudget(20);
  assert.equal(body.quota["max_accounts"], null);
  assert.equal(body.quota["requests_per_day"], budget.requestsPerDay);
  assert.equal(body.quota["d1_writes_per_day"], budget.d1WritesPerDay);

  // 配置上限后按配置值出预算。
  const capped = await worker.fetch(new Request(`${BASE}/health`), { MAX_ACCOUNTS: "5" });
  const cappedBody = (await capped.json()) as { quota: Record<string, number>; auth: Record<string, unknown> };
  const cappedBudget = estimateDailyBudget(5);
  assert.equal(cappedBody.quota["max_accounts"], 5);
  assert.equal(cappedBody.quota["polls_per_day"], cappedBudget.pollsPerDay);
  assert.equal(cappedBody.quota["fits_free_tier"], true);
  assert.equal(cappedBody.auth["max_accounts"], 5);
});

test("405：/health 只接受 GET", async () => {
  const response = await call("/health", { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "method_not_allowed");
});

test("未知路由返回 404，且不暴露群聊路径", async () => {
  const response = await call("/v1/groups");
  assert.equal(response.status, 404);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "not_found");
});

test("M2 的 rtc/sessions 必须带 Bearer，未认证返回 401", async () => {
  const { env } = setupEnv();
  const response = await worker.fetch(
    new Request(`${BASE}/v1/rtc/sessions`, {
      method: "POST",
      body: JSON.stringify({ relation_id: RELATION }),
    }),
    env,
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "unauthorized");
});

test("冻结端点方法不符返回 405 与 allow", async () => {
  const response = await call("/v1/auth/register");
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});

test("PUT /v1/presence：合法载荷但无 active 关系返回 403", async () => {
  const { env, token } = await authedEnv();
  const response = await callEnv(env, "/v1/presence", {
    method: "PUT",
    headers: jsonHeaders(token),
    body: validPresenceBody(),
  });
  assert.equal(response.status, 403);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "forbidden");
});

test("PUT /v1/presence：未知字段 400 unknown_field", async () => {
  const { env, token } = await authedEnv();
  const response = await callEnv(env, "/v1/presence", {
    method: "PUT",
    headers: jsonHeaders(token),
    body: validPresenceBody({ mood_level: 4 }),
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as {
    error: { code: string; issues: Array<{ field: string; code: string }> };
  };
  assert.equal(body.error.code, "unknown_field");
  assert.ok(body.error.issues.some((issue) => issue.field === "mood_level"));
});

test("PUT /v1/presence：敏感字段 message 被 400 拦截", async () => {
  const { env, token } = await authedEnv();
  const response = await callEnv(env, "/v1/presence", {
    method: "PUT",
    headers: jsonHeaders(token),
    body: validPresenceBody({ message: "今晚 8 点见" }),
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "sensitive_field");
});

test("PUT /v1/presence：请求体超过 16KB 返回 413", async () => {
  const { env, token } = await authedEnv();
  const padding = "a".repeat(20_000);
  const response = await callEnv(env, "/v1/presence", {
    method: "PUT",
    headers: jsonHeaders(token),
    body: validPresenceBody({ status_text: padding }),
  });
  assert.equal(response.status, 413);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "payload_too_large");
});

test("PUT /v1/presence：非法 JSON 返回 400", async () => {
  const { env, token } = await authedEnv();
  const response = await callEnv(env, "/v1/presence", {
    method: "PUT",
    headers: jsonHeaders(token),
    body: "{not-json",
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "invalid_json");
});

test("POST /v1/rtc/sessions/:id/signals：SDP 超过 8KB 返回 413", async () => {
  const { env, token } = await authedEnv();
  const response = await callEnv(env, `/v1/rtc/sessions/${SESSION}/signals`, {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ kind: "offer", payload: "v".repeat(8_193), seq: 0 }),
  });
  assert.equal(response.status, 413);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "payload_too_large");
});

test("POST /v1/rtc/sessions/:id/signals：非法 session id 返回 400", async () => {
  const { env, token } = await authedEnv();
  const response = await callEnv(env, `/v1/rtc/sessions/not-a-uuid/signals`, {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ kind: "ice", payload: "x", seq: 1 }),
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: { issues: Array<{ field: string }> } };
  assert.ok(body.error.issues.some((issue) => issue.field === "session_id"));
});

test("POST /v1/rtc/sessions/:id/signals：合法 bye 但会话不存在返回 403", async () => {
  const { env, token } = await authedEnv();
  const response = await callEnv(env, `/v1/rtc/sessions/${SESSION}/signals`, {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ kind: "bye", seq: 9 }),
  });
  assert.equal(response.status, 403);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "forbidden");
});
