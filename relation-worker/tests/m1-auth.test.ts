import test from "node:test";
import assert from "node:assert/strict";

import {
  BOOTSTRAP_CODE,
  assertStatus,
  call,
  countAccounts,
  errorBody,
  hashOfCode,
  invite,
  jsonHeaders,
  listRelations,
  register,
  setupEnv,
} from "./support/m1-harness.ts";

test("GET /health 进入 M3 并列出账号/关系/提醒端点", async () => {
  const { env } = setupEnv();
  const response = await call(env, "/health");
  await assertStatus(response, 200, "health");
  const body = (await response.json()) as {
    stage: string;
    auth: { registration: string; max_accounts: number };
    implemented: string[];
  };
  assert.equal(body.stage, "M3");
  assert.equal(body.auth.registration, "invite-only");
  assert.equal(body.auth.max_accounts, 20);
  for (const endpoint of [
    "POST /v1/auth/register",
    "POST /v1/auth/refresh",
    "POST /v1/relations/invite",
    "POST /v1/relations/accept",
    "GET /v1/relations",
    "DELETE /v1/relations/:id",
    "PUT /v1/presence",
    "GET /v1/presence/:relation_id",
    "POST /v1/rtc/sessions",
    "POST /v1/rtc/sessions/:id/signals",
    "GET /v1/rtc/sessions/:id/signals",
    "POST /v1/rtc/sessions/:id/close",
  ]) {
    assert.ok(body.implemented.includes(endpoint), `health 缺少 ${endpoint}`);
  }
});

test("CORS：/v1 支持 OPTIONS 预检，普通响应带 allow-origin", async () => {
  const { env } = setupEnv();
  const preflight = await call(env, "/v1/auth/register", { method: "OPTIONS" });
  await assertStatus(preflight, 204, "preflight");
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.ok((preflight.headers.get("access-control-allow-headers") ?? "").includes("authorization"));

  const health = await call(env, "/health");
  assert.equal(health.headers.get("access-control-allow-origin"), "*");
});

test("引导码注册首个账号：返回双 token，D1 只存 SHA-256", async () => {
  const { d1, env } = setupEnv();
  const account = await register(env, BOOTSTRAP_CODE, "开机设备");

  assert.match(account.account_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.match(account.device_token, /^[0-9a-f]{64}$/);
  assert.match(account.refresh_token, /^[0-9a-f]{64}$/);

  const row = d1.query<{
    device_token_hash: string;
    refresh_token_hash: string;
    device_name: string;
    platform: string;
    app_version: string;
  }>("SELECT device_token_hash, refresh_token_hash, device_name, platform, app_version FROM devices")[0];
  assert.ok(row, "devices 行应存在");
  assert.equal(row.device_token_hash.length, 64);
  assert.equal(row.refresh_token_hash.length, 64);
  assert.equal(row.device_token_hash, await hashOfCode(account.device_token));
  assert.equal(row.refresh_token_hash, await hashOfCode(account.refresh_token));
  assert.notEqual(row.device_token_hash, account.device_token);
  assert.equal(row.device_name, "开机设备");
  assert.equal(countAccounts(d1), 1);

  const accountRow = d1.query<{ display_name: string; invite_code_hash: string }>(
    "SELECT display_name, invite_code_hash FROM accounts",
  )[0];
  assert.equal(accountRow?.display_name, "开机设备");
  assert.equal(accountRow?.invite_code_hash.length, 64);
});

test("空库时错误引导码 403；已有账号后引导码失效", async () => {
  const { d1, env } = setupEnv();
  const wrong = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite_code: "00000001", device_name: "错码设备" }),
  });
  await assertStatus(wrong, 403, "wrong bootstrap");
  assert.equal((await errorBody(wrong)).error.code, "invite_invalid");
  assert.equal(countAccounts(d1), 0);

  const bootstrap = await register(env, BOOTSTRAP_CODE, "A");
  assert.equal(countAccounts(d1), 1);
  const secondBootstrap = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite_code: BOOTSTRAP_CODE, device_name: "B" }),
  });
  await assertStatus(secondBootstrap, 403, "bootstrap disabled after first account");
  assert.equal((await errorBody(secondBootstrap)).error.code, "invite_invalid");
  assert.ok(bootstrap.device_token);
});

test("注册请求白名单：缺字段/未知字段/敏感字段/格式错误均 400", async () => {
  const { d1, env } = setupEnv();
  const cases: Array<{ name: string; body?: string; code: string }> = [
    { name: "空请求体", body: undefined, code: "invalid_json" },
    { name: "空对象", body: "{}", code: "missing_field" },
    { name: "未知字段 display_name", body: JSON.stringify({ invite_code: BOOTSTRAP_CODE, device_name: "x", display_name: "y" }), code: "unknown_field" },
    { name: "敏感字段 token", body: JSON.stringify({ invite_code: BOOTSTRAP_CODE, device_name: "x", token: "abc" }), code: "sensitive_field" },
    { name: "邀请码非 8 位", body: JSON.stringify({ invite_code: "1234", device_name: "x" }), code: "invalid_format" },
    { name: "设备名含控制字符", body: JSON.stringify({ invite_code: BOOTSTRAP_CODE, device_name: "坏\u0007名字" }), code: "out_of_range" },
    { name: "恢复码哈希格式错误", body: JSON.stringify({ invite_code: BOOTSTRAP_CODE, device_name: "x", recovery_code_hash: "zz" }), code: "invalid_format" },
  ];
  for (const item of cases) {
    const response = await call(env, "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: item.body,
    });
    await assertStatus(response, 400, item.name);
    assert.equal((await errorBody(response)).error.code, item.code, item.name);
  }
  assert.equal(countAccounts(d1), 0);
});

test("关系邀请注册：新账号直接与邀请人建立 active 关系", async () => {
  const { env } = setupEnv();
  const inviter = await register(env, BOOTSTRAP_CODE, "A 的电脑");
  const inviteInfo = await invite(env, inviter);
  assert.equal(inviteInfo.code.length, 8);
  const invitee = await register(env, inviteInfo.code, "B 的电脑");

  const relations = await listRelations(env, invitee);
  assert.equal(relations.length, 1);
  assert.equal(relations[0]?.status, "active");
  assert.equal(relations[0]?.peer["account_id"], inviter.account_id);
  assert.equal(relations[0]?.peer["display_name"], "A 的电脑");
  assert.deepEqual(Object.keys(relations[0]?.peer ?? {}).sort(), ["account_id", "character_id", "display_name"]);

  const inviterRelations = await listRelations(env, inviter);
  assert.equal(inviterRelations.length, 1);
  assert.equal(inviterRelations[0]?.peer["display_name"], "B 的电脑");
});

test("邀请码一次性：注册使用后再次注册返回 409", async () => {
  const { env } = setupEnv();
  const inviter = await register(env, BOOTSTRAP_CODE, "A");
  const inviteInfo = await invite(env, inviter);

  const replay = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite_code: inviteInfo.code, device_name: "B" }),
  });
  await assertStatus(replay, 200, "first use");
  const replayAgain = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite_code: inviteInfo.code, device_name: "C" }),
  });
  await assertStatus(replayAgain, 409, "replayed register");
  assert.equal((await errorBody(replayAgain)).error.code, "invite_replayed");
});

test("refresh 轮换 device_token：旧 token 401，新 token 可用", async () => {
  const { env } = setupEnv();
  const account = await register(env, BOOTSTRAP_CODE, "A");

  const refreshed = await call(env, "/v1/auth/refresh", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: account.refresh_token }),
  });
  await assertStatus(refreshed, 200, "refresh");
  const next = (await refreshed.json()) as { device_token: string };
  assert.match(next.device_token, /^[0-9a-f]{64}$/);
  assert.notEqual(next.device_token, account.device_token);

  const oldToken = await call(env, "/v1/relations", {
    method: "GET",
    headers: jsonHeaders(account.device_token),
  });
  await assertStatus(oldToken, 401, "old token");

  const newToken = await call(env, "/v1/relations", {
    method: "GET",
    headers: jsonHeaders(next.device_token),
  });
  await assertStatus(newToken, 200, "new token");

  const badRefresh = await call(env, "/v1/auth/refresh", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: "0".repeat(64) }),
  });
  await assertStatus(badRefresh, 401, "bad refresh");
});

test("关系接口必须带 Bearer；refresh_token 不能当 device_token", async () => {
  const { env } = setupEnv();
  const account = await register(env, BOOTSTRAP_CODE, "A");

  const noAuth = await call(env, "/v1/relations", { method: "GET" });
  await assertStatus(noAuth, 401, "no auth");
  assert.equal((await errorBody(noAuth)).error.code, "unauthorized");

  const badAuth = await call(env, "/v1/relations", {
    method: "GET",
    headers: jsonHeaders("not-a-token"),
  });
  await assertStatus(badAuth, 401, "bad auth");

  const refreshAsDevice = await call(env, "/v1/relations", {
    method: "GET",
    headers: jsonHeaders(account.refresh_token),
  });
  await assertStatus(refreshAsDevice, 401, "refresh as bearer");
});

test("同一 IP 每 10 分钟最多 5 次注册尝试，第 6 次 429", async () => {
  const { env } = setupEnv({ DISABLE_RATE_LIMIT: undefined });
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await call(env, "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
      body: JSON.stringify({ invite_code: "00000000", device_name: `尝试 ${attempt}` }),
    });
    await assertStatus(response, 403, `attempt ${attempt}`);
  }
  const blocked = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
    body: JSON.stringify({ invite_code: "00000000", device_name: "第 6 次" }),
  });
  await assertStatus(blocked, 429, "rate limited");
  const body = await errorBody(blocked);
  assert.equal(body.error.code, "rate_limited");
  assert.ok((body.error.retry_after_seconds ?? 0) > 0);

  const otherIp = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ invite_code: "00000000", device_name: "另一个 IP" }),
  });
  await assertStatus(otherIp, 403, "other ip");
});
