import test from "node:test";
import assert from "node:assert/strict";

import {
  BOOTSTRAP_CODE,
  assertStatus,
  call,
  countAccounts,
  errorBody,
  hashOfCode,
  jsonHeaders,
  register,
  setupEnv,
} from "./support/m1-harness.ts";

/** 旧引导码注册只在空库可用，用于保留“首个账号”的冷启动路径。 */
async function bootstrapRegister(env: ReturnType<typeof setupEnv>["env"], deviceName: string): Promise<Response> {
  return call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite_code: BOOTSTRAP_CODE, device_name: deviceName }),
  });
}

test("GET /health 进入 M3 并列出账号/配对/关系/提醒端点", async () => {
  const { env } = setupEnv();
  const response = await call(env, "/health");
  await assertStatus(response, 200, "health");
  const body = (await response.json()) as {
    stage: string;
    auth: { registration: string; account_v2: boolean; pairing_enabled: boolean; max_accounts: number };
    pairing: { enabled: boolean; code_ttl_seconds: number };
    implemented: string[];
  };
  assert.equal(body.stage, "M3");
  assert.equal(body.auth.registration, "bootstrap-only");
  assert.equal(body.auth.account_v2, true);
  assert.equal(body.auth.pairing_enabled, true);
  assert.equal(body.auth.max_accounts, 20);
  assert.equal(body.pairing.enabled, true);
  assert.equal(body.pairing.code_ttl_seconds, 600);
  for (const endpoint of [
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
    "PUT /v1/presence",
    "GET /v1/presence/:relation_id",
    "POST /v1/rtc/sessions",
    "POST /v1/rtc/sessions/:id/signals",
    "GET /v1/rtc/sessions/:id/signals",
    "POST /v1/rtc/sessions/:id/close",
    "GET /v1/reminders",
  ]) {
    assert.ok(body.implemented.includes(endpoint), `health 缺少 ${endpoint}`);
  }
  assert.ok(!body.implemented.includes("POST /v1/relations/invite"), "旧邀请入口不应再出现在 implemented 里");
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

test("空库引导码注册首个账号：返回双 token，D1 只存 SHA-256", async () => {
  const { d1, env } = setupEnv();
  const response = await bootstrapRegister(env, "开机设备");
  await assertStatus(response, 200, "bootstrap register");
  const account = (await response.json()) as {
    account_id: string;
    device_token: string;
    refresh_token: string;
  };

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

test("空库时错误引导码 403；已有账号后旧注册入口 426", async () => {
  const { d1, env } = setupEnv();
  const wrong = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite_code: "00000001", device_name: "错码设备" }),
  });
  await assertStatus(wrong, 403, "wrong bootstrap");
  assert.equal((await errorBody(wrong)).error.code, "invite_invalid");
  assert.equal(countAccounts(d1), 0);

  const first = await bootstrapRegister(env, "A");
  await assertStatus(first, 200, "bootstrap first");
  assert.equal(countAccounts(d1), 1);

  const secondBootstrap = await bootstrapRegister(env, "B");
  await assertStatus(secondBootstrap, 426, "legacy register closed");
  assert.equal((await errorBody(secondBootstrap)).error.code, "upgrade_required");
  assert.equal(countAccounts(d1), 1);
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

test("v2 独立注册：新账号不自动建立任何关系", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "A 的电脑", "10.0.0.1", "甲");
  const b = await register(env, "B 的电脑", "10.0.0.2", "乙");
  assert.notEqual(a.account_id, b.account_id);
  assert.equal(countAccounts(d1), 2);
  const relations = await call(env, "/v1/relations", {
    method: "GET",
    headers: jsonHeaders(a.device_token),
  });
  await assertStatus(relations, 200, "relations");
  assert.deepEqual((await relations.json()) as unknown[], [], "独立注册不应自动配对");
});

test("旧单方入口关闭：/v1/relations/invite 与 /v1/relations/accept 均 426", async () => {
  const { env } = setupEnv();
  const a = await register(env, "A", "10.0.0.1", "甲");
  const invite = await call(env, "/v1/relations/invite", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: "{}",
  });
  await assertStatus(invite, 426, "legacy invite");
  assert.equal((await errorBody(invite)).error.code, "upgrade_required");

  const accept = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ code: "12345678" }),
  });
  await assertStatus(accept, 426, "legacy accept");
  assert.equal((await errorBody(accept)).error.code, "upgrade_required");
});

test("refresh 轮换 device_token：旧 token 401，新 token 可用", async () => {
  const { env } = setupEnv();
  const account = await register(env, "A");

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
  const account = await register(env, "A");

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
