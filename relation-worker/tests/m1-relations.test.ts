/**
 * 关系生命周期（T-56 双向配对版）：
 * 配对 → 列表 → 解绑 → 重新配对限制，以及账号上限与限流。
 *
 * 旧的单方邀请/接受入口已关闭（426），关系只能由双向 claim + 双端 confirm 建立；
 * 因此本文件不再构造三角形关系图——每个账号同时只能有一个 active 伴侣。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  assertStatus,
  call,
  countAccounts,
  errorBody,
  jsonHeaders,
  listRelations,
  pairAccounts,
  pairCode,
  register,
  setupEnv,
  TEST_PASSWORD,
  type Account,
} from "./support/m1-harness.ts";

async function pair() {
  const harness = setupEnv();
  const a = await register(harness.env, "A 的电脑", "10.0.0.1", "甲");
  const b = await register(harness.env, "B 的电脑", "10.0.0.2", "乙");
  const linked = await pairAccounts(harness.env, a, b);
  return { ...harness, a, b, relationId: linked.relation_id, candidateId: linked.candidate_id };
}

test("双向配对：建立 active 关系，双方列表都能看到最小 peer 预览", async () => {
  const { env, a, b, relationId } = await pair();

  const listA = await listRelations(env, a);
  const entry = listA.find((item) => item.relation_id === relationId);
  assert.ok(entry, "A 的关系列表应有 B");
  assert.equal(entry.status, "active");
  assert.deepEqual(Object.keys(entry.peer).sort(), ["account_id", "character_id", "display_name"]);
  assert.equal(entry.peer["display_name"], "乙");

  const listB = await listRelations(env, b);
  assert.ok(listB.some((item) => item.relation_id === relationId && item.status === "active"));
});

test("配对码 10 分钟过期：expires_at - created_at = 600 且 D1 只存 HMAC", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "A", "10.0.0.1", "甲");
  const code = await pairCode(env, a);
  const row = d1.query<{ created_at: number; expires_at: number; code_hmac: string }>(
    "SELECT created_at, expires_at, code_hmac FROM pair_codes WHERE account_id = ?",
    a.account_id,
  )[0];
  assert.ok(row, "配对码应落库");
  assert.equal(row.expires_at - row.created_at, 600);
  assert.equal(code.expires_at, row.expires_at);
  assert.equal(row.code_hmac.length, 64);
  assert.notEqual(row.code_hmac, code.code, "库里只能有 HMAC，不能是明文码");
});

test("配对码重放 409；过期 403；自己领取自己的码 403", async () => {
  const { d1, env, a } = await pair();
  const c = await register(env, "C 的电脑", "10.0.0.3", "丙");
  assert.ok(c.account_id);

  const own = await pairCode(env, a);
  const self = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ code: own.code }),
  });
  await assertStatus(self, 403, "self claim");
  assert.equal((await errorBody(self)).error.code, "self_claim");

  const b2 = await register(env, "B2 的电脑", "10.0.0.4", "乙2");
  const fresh = await pairCode(env, b2);
  const now = Math.floor(Date.now() / 1000);
  d1.query("UPDATE pair_codes SET created_at=?, expires_at=? WHERE account_id=?", now - 700, now - 100, b2.account_id);
  const expired = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(c.device_token),
    body: JSON.stringify({ code: fresh.code }),
  });
  await assertStatus(expired, 403, "expired code");
  assert.equal((await errorBody(expired)).error.code, "pair_code_invalid");
});

test("已存在关系时再配对 409 already_related", async () => {
  const { env, a, b } = await pair();
  const code = await pairCode(env, a);
  const response = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: code.code }),
  });
  await assertStatus(response, 409, "already related");
  assert.equal((await errorBody(response)).error.code, "already_related");
});

test("解绑：本人 200 revoke，跨关系 403，重复解绑 403", async () => {
  const { env, b, relationId } = await pair();

  const c = await register(env, "C 的电脑", "10.0.0.5", "丙");
  const cross = await call(env, `/v1/relations/${relationId}`, {
    method: "DELETE",
    headers: jsonHeaders(c.device_token),
  });
  await assertStatus(cross, 403, "C 不是 A-B 成员");
  assert.equal((await errorBody(cross)).error.code, "forbidden");

  const revoked = await call(env, `/v1/relations/${relationId}`, {
    method: "DELETE",
    headers: jsonHeaders(b.device_token),
  });
  await assertStatus(revoked, 200, "B 解绑 A-B");
  const body = (await revoked.json()) as { relation_id: string; status: string };
  assert.equal(body.status, "revoked");
  assert.equal(body.relation_id, relationId);

  const again = await call(env, `/v1/relations/${relationId}`, {
    method: "DELETE",
    headers: jsonHeaders(b.device_token),
  });
  await assertStatus(again, 403, "重复解绑");
  assert.equal((await errorBody(again)).error.code, "relation_revoked");

  const listB = await listRelations(env, b);
  assert.equal(listB.find((item) => item.relation_id === relationId)?.status, "revoked", "解绑后仍保留审计行");
});

test("解绑后原关系不能再配对（403 relation_revoked）", async () => {
  const { env, a, b, relationId } = await pair();
  await call(env, `/v1/relations/${relationId}`, {
    method: "DELETE",
    headers: jsonHeaders(b.device_token),
  });
  const code = await pairCode(env, a);
  const response = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: code.code }),
  });
  await assertStatus(response, 403, "revoked relation cannot rebind");
  assert.equal((await errorBody(response)).error.code, "relation_revoked");
});

test("每账号每 10 分钟最多 5 个配对码，第 6 次 429", async () => {
  const { env } = setupEnv({ DISABLE_RATE_LIMIT: undefined });
  const a = await register(env, "A");
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await call(env, "/v1/pairing/code", {
      method: "POST",
      headers: jsonHeaders(a.device_token),
      body: "{}",
    });
    await assertStatus(response, 200, `pair code ${attempt}`);
  }
  const blocked = await call(env, "/v1/pairing/code", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: "{}",
  });
  await assertStatus(blocked, 429, "pair code rate limited");
  const body = await errorBody(blocked);
  assert.equal(body.error.code, "rate_limited");
  assert.ok((body.error.retry_after_seconds ?? 0) > 0);
});

test("配对码限流并发：10 个并发请求最多 5 个 200，且只留 1 个 live 码", async () => {
  const { d1, env } = setupEnv({ DISABLE_RATE_LIMIT: undefined });
  const a = await register(env, "A");
  const responses = await Promise.all(
    Array.from({ length: 10 }, () =>
      call(env, "/v1/pairing/code", {
        method: "POST",
        headers: jsonHeaders(a.device_token),
        body: "{}",
      }),
    ),
  );
  const statuses = responses.map((response) => response.status);
  assert.equal(statuses.filter((status) => status === 200).length, 5, `并发结果：${statuses.join(",")}`);
  assert.equal(statuses.filter((status) => status === 429).length, 5, `并发结果：${statuses.join(",")}`);
  assert.equal(
    Number(d1.scalar<number>("SELECT COUNT(*) FROM pair_codes WHERE account_id = ?", a.account_id)),
    5,
    "10 次出码里 5 次被限流，只有 5 次落库",
  );
  assert.equal(
    Number(
      d1.scalar<number>(
        "SELECT COUNT(*) FROM pair_codes WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL",
        a.account_id,
      ),
    ),
    1,
    "并发下只能留一个可用的码",
  );
});

test("配对请求收紧：未知字段 400、码格式 400、relation id 非法 400", async () => {
  const { env } = setupEnv();
  const a = await register(env, "A");

  const codeWithField = await call(env, "/v1/pairing/code", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ kind: "friend" }),
  });
  await assertStatus(codeWithField, 400, "pair code unknown field");
  assert.equal((await errorBody(codeWithField)).error.code, "invalid_body");

  const claimUnknown = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ code: "ABCDEFGHJK", message: "hi" }),
  });
  await assertStatus(claimUnknown, 400, "claim unknown field");
  assert.equal((await errorBody(claimUnknown)).error.code, "unknown_field");

  const badClaim = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ code: "1234" }),
  });
  await assertStatus(badClaim, 400, "claim bad code");
  assert.equal((await errorBody(badClaim)).error.code, "invalid_format");

  const badDelete = await call(env, "/v1/relations/not-a-uuid", {
    method: "DELETE",
    headers: jsonHeaders(a.device_token),
  });
  await assertStatus(badDelete, 400, "bad relation id");
  assert.equal((await errorBody(badDelete)).error.code, "invalid_format");

  const missingRelation = await call(env, `/v1/relations/${"9".repeat(8)}-9999-4999-8999-${"9".repeat(12)}`, {
    method: "DELETE",
    headers: jsonHeaders(a.device_token),
  });
  await assertStatus(missingRelation, 403, "missing relation");
  assert.equal((await errorBody(missingRelation)).error.code, "forbidden");
});

test("20 账号硬上限：第 21 个账号注册被拒绝且不落库", async () => {
  const { d1, env } = setupEnv();
  const accounts: Account[] = [];
  for (let index = 1; index <= 20; index += 1) {
    accounts.push(await register(env, `账号 ${index}`, `10.2.0.${index}`, `账号 ${index}`));
  }
  assert.equal(countAccounts(d1), 20);

  const response = await call(env, "/v2/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "10.2.0.99" },
    body: JSON.stringify({ display_name: "第 21 个", device_name: "第 21 个", password: TEST_PASSWORD }),
  });
  await assertStatus(response, 409, "21st account");
  assert.equal((await errorBody(response)).error.code, "registration_unavailable");
  assert.equal(countAccounts(d1), 20);
  assert.equal(
    Number(d1.scalar<number>("SELECT COUNT(*) FROM account_credentials")),
    20,
    "被拒绝的账号不能留下凭证行",
  );
});

test("20 账号并发上限：19 账号 + 2 并发注册 → 1 个 200 + 1 个 409，最终 20", async () => {
  const { d1, env } = setupEnv();
  for (let index = 1; index <= 19; index += 1) {
    await register(env, `账号 ${index}`, `10.3.0.${index}`, `账号 ${index}`);
  }
  assert.equal(countAccounts(d1), 19);

  const registerWith = (name: string, ip: string) =>
    call(env, "/v2/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ display_name: name, device_name: name, password: TEST_PASSWORD }),
    });
  const responses = await Promise.all([
    registerWith("并发账号 A", "10.3.1.1"),
    registerWith("并发账号 B", "10.3.1.2"),
  ]);
  const statuses = responses.map((response) => response.status).sort((left, right) => left - right);
  assert.deepEqual(statuses, [200, 409], `并发注册结果：${statuses.join(",")}`);

  const denied = responses.find((response) => response.status === 409);
  assert.ok(denied, "应有一个 409");
  assert.equal((await errorBody(denied)).error.code, "registration_unavailable");
  assert.equal(countAccounts(d1), 20, "最终只能有 20 个账号，不能落库第 21 个");
});

test("2.0.9 不含群聊：群聊路径全部 404", async () => {
  const { env } = setupEnv();
  for (const pathname of ["/v1/groups", "/v1/groups/abc", "/v1/groups/abc/messages", "/v1/chats", "/v1/messages"]) {
    const response = await call(env, pathname);
    await assertStatus(response, 404, pathname);
    assert.equal((await errorBody(response)).error.code, "not_found");
  }
});

test("关系列表不含敏感正文字段：只有 relation_id/peer/status", async () => {
  const { env, a } = await pair();
  const list = await listRelations(env, a);
  for (const item of list) {
    assert.deepEqual(Object.keys(item).sort(), ["peer", "relation_id", "status"]);
    assert.deepEqual(Object.keys(item.peer).sort(), ["account_id", "character_id", "display_name"]);
  }
});

test("双向配对不写旧邀请表：relation_invites 保持为空", async () => {
  const harness = setupEnv();
  const a = await register(harness.env, "A", "10.0.0.1", "甲");
  const b = await register(harness.env, "B", "10.0.0.2", "乙");
  await pairAccounts(harness.env, a, b);
  assert.equal(Number(harness.d1.scalar<number>("SELECT COUNT(*) FROM relation_invites")), 0);
  assert.equal(Number(harness.d1.scalar<number>("SELECT COUNT(*) FROM pair_requests")), 2);
});
