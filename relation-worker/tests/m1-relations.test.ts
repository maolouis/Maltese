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
  type Account,
} from "./support/m1-harness.ts";

interface Triangle {
  env: ReturnType<typeof setupEnv>["env"];
  d1: ReturnType<typeof setupEnv>["d1"];
  a: Account;
  b: Account;
  c: Account;
  relationAC: { relation_id: string };
  inviteAC: { code: string; expires_at: number };
}

async function setupTriangle(): Promise<Triangle> {
  const { d1, env } = setupEnv();
  const a = await register(env, BOOTSTRAP_CODE, "A 的电脑");
  const inviteAB = await invite(env, a);
  const b = await register(env, inviteAB.code, "B 的电脑");
  const inviteBC = await invite(env, b);
  const c = await register(env, inviteBC.code, "C 的电脑");
  const inviteAC = await invite(env, a);
  const accepted = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(c.device_token),
    body: JSON.stringify({ code: inviteAC.code }),
  });
  await assertStatus(accepted, 200, "C 接受 A 的邀请");
  const relationAC = (await accepted.json()) as { relation_id: string };
  return { d1, env, a, b, c, relationAC, inviteAC };
}

test("接受邀请：建立 active 关系，双方列表都能看到最小 peer 预览", async () => {
  const { env, a, c, relationAC } = await setupTriangle();
  const listA = await listRelations(env, a);
  const entry = listA.find((item) => item.relation_id === relationAC.relation_id);
  assert.ok(entry, "A 的关系列表应有 C");
  assert.equal(entry.status, "active");
  assert.deepEqual(Object.keys(entry.peer).sort(), ["account_id", "character_id", "display_name"]);
  assert.equal(entry.peer["display_name"], "C 的电脑");

  const listC = await listRelations(env, c);
  assert.ok(listC.some((item) => item.relation_id === relationAC.relation_id && item.status === "active"));
});

test("邀请码 10 分钟过期：expires_at - created_at = 600", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, BOOTSTRAP_CODE, "A");
  const inviteInfo = await invite(env, a);
  const row = d1.query<{ created_at: number; expires_at: number }>(
    "SELECT created_at, expires_at FROM relation_invites WHERE code_hash = ?",
    await hashOfCode(inviteInfo.code),
  )[0];
  assert.ok(row, "邀请码应落库");
  assert.equal(row.expires_at - row.created_at, 600);
  assert.equal(inviteInfo.expires_at, row.expires_at);
});

test("接受重放 409；过期 403；自己接受自己 403", async () => {
  const { d1, env, a, c, inviteAC } = await setupTriangle();

  const replay = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(c.device_token),
    body: JSON.stringify({ code: inviteAC.code }),
  });
  await assertStatus(replay, 409, "replay accept");
  assert.equal((await errorBody(replay)).error.code, "invite_replayed");

  const expiredInvite = await invite(env, a);
  const now = Math.floor(Date.now() / 1000);
  d1.query("UPDATE relation_invites SET created_at = ?, expires_at = ? WHERE code_hash = ?", now - 700, now - 100, await hashOfCode(expiredInvite.code));
  const expired = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(c.device_token),
    body: JSON.stringify({ code: expiredInvite.code }),
  });
  await assertStatus(expired, 403, "expired accept");
  assert.equal((await errorBody(expired)).error.code, "invite_expired");

  const selfInvite = await invite(env, a);
  const self = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ code: selfInvite.code }),
  });
  await assertStatus(self, 403, "self accept");
  assert.equal((await errorBody(self)).error.code, "self_invite");
});

test("已存在关系时再接受邀请 403 already_related", async () => {
  const { env, a, c } = await setupTriangle();
  const another = await invite(env, a);
  const response = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(c.device_token),
    body: JSON.stringify({ code: another.code }),
  });
  await assertStatus(response, 403, "already related");
  assert.equal((await errorBody(response)).error.code, "already_related");
});

test("解绑：本人 200 revoke，重复解绑与跨关系均 403", async () => {
  const { env, a, b, c, relationAC } = await setupTriangle();

  const cross = await call(env, `/v1/relations/${relationAC.relation_id}`, {
    method: "DELETE",
    headers: jsonHeaders(b.device_token),
  });
  await assertStatus(cross, 403, "B 不是 A-C 成员");
  assert.equal((await errorBody(cross)).error.code, "forbidden");

  const revoked = await call(env, `/v1/relations/${relationAC.relation_id}`, {
    method: "DELETE",
    headers: jsonHeaders(c.device_token),
  });
  await assertStatus(revoked, 200, "C 解绑 A-C");
  const body = (await revoked.json()) as { relation_id: string; status: string };
  assert.equal(body.status, "revoked");
  assert.equal(body.relation_id, relationAC.relation_id);

  const again = await call(env, `/v1/relations/${relationAC.relation_id}`, {
    method: "DELETE",
    headers: jsonHeaders(c.device_token),
  });
  await assertStatus(again, 403, "重复解绑");
  assert.equal((await errorBody(again)).error.code, "relation_revoked");

  const listC = await listRelations(env, c);
  const entry = listC.find((item) => item.relation_id === relationAC.relation_id);
  assert.equal(entry?.status, "revoked", "解绑后仍保留审计行");

  const aList = await listRelations(env, a);
  assert.equal(aList.find((item) => item.relation_id === relationAC.relation_id)?.status, "revoked");
  assert.ok(b.device_token);
});

test("解绑后原关系不能再接受新邀请（403 relation_revoked）", async () => {
  const { env, a, c, relationAC } = await setupTriangle();
  await call(env, `/v1/relations/${relationAC.relation_id}`, {
    method: "DELETE",
    headers: jsonHeaders(c.device_token),
  });
  const newInvite = await invite(env, a);
  const response = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(c.device_token),
    body: JSON.stringify({ code: newInvite.code }),
  });
  await assertStatus(response, 403, "revoked relation cannot rebind");
  assert.equal((await errorBody(response)).error.code, "relation_revoked");
});

test("每账号每 10 分钟最多 5 次邀请，第 6 次 429", async () => {
  const { env } = setupEnv();
  const a = await register(env, BOOTSTRAP_CODE, "A");
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await call(env, "/v1/relations/invite", {
      method: "POST",
      headers: jsonHeaders(a.device_token),
      body: "{}",
    });
    await assertStatus(response, 200, `invite ${attempt}`);
  }
  const blocked = await call(env, "/v1/relations/invite", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: "{}",
  });
  await assertStatus(blocked, 429, "invite rate limited");
  const body = await errorBody(blocked);
  assert.equal(body.error.code, "rate_limited");
  assert.ok((body.error.retry_after_seconds ?? 0) > 0);
});

test("邀请码限流并发：10 个并发请求最多 5 个 200", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, BOOTSTRAP_CODE, "A");
  const responses = await Promise.all(
    Array.from({ length: 10 }, () =>
      call(env, "/v1/relations/invite", {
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
    Number(d1.scalar<number>("SELECT COUNT(*) FROM relation_invites WHERE inviter_account_id = ?", a.account_id)),
    5,
    "并发下只能落库 5 个邀请码",
  );
});

test("邀请/接受请求收紧：未知字段 400、邀请码格式 400、relation id 非法 400", async () => {
  const { env } = setupEnv();
  const a = await register(env, BOOTSTRAP_CODE, "A");

  const inviteWithField = await call(env, "/v1/relations/invite", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ kind: "friend" }),
  });
  await assertStatus(inviteWithField, 400, "invite unknown field");
  assert.equal((await errorBody(inviteWithField)).error.code, "unknown_field");

  const acceptUnknown = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ code: "12345678", message: "hi" }),
  });
  await assertStatus(acceptUnknown, 400, "accept sensitive field");
  assert.equal((await errorBody(acceptUnknown)).error.code, "sensitive_field");

  const badAccept = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ code: "1234" }),
  });
  await assertStatus(badAccept, 400, "accept bad code");
  assert.equal((await errorBody(badAccept)).error.code, "invalid_format");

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
  const accounts: Account[] = [await register(env, BOOTSTRAP_CODE, "账号 1")];
  for (let index = 2; index <= 20; index += 1) {
    const previous = accounts[index - 2];
    assert.ok(previous, "previous account");
    const code = await invite(env, previous);
    accounts.push(await register(env, code.code, `账号 ${index}`, `10.2.0.${index}`));
  }
  assert.equal(countAccounts(d1), 20);

  const last = accounts[19];
  assert.ok(last);
  const code21 = await invite(env, last);
  const response = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "10.2.0.99" },
    body: JSON.stringify({ invite_code: code21.code, device_name: "第 21 个" }),
  });
  await assertStatus(response, 403, "21st account");
  assert.equal((await errorBody(response)).error.code, "account_limit_reached");
  assert.equal(countAccounts(d1), 20);
});

test("20 账号并发上限：19 账号 + 2 并发注册 → 1 个 200 + 1 个 403，最终 20", async () => {
  const { d1, env } = setupEnv();
  const accounts: Account[] = [await register(env, BOOTSTRAP_CODE, "账号 1", "10.3.0.1")];
  for (let index = 2; index <= 19; index += 1) {
    const previous = accounts[index - 2];
    assert.ok(previous, "previous account");
    const code = await invite(env, previous);
    accounts.push(await register(env, code.code, `账号 ${index}`, `10.3.0.${index}`));
  }
  assert.equal(countAccounts(d1), 19);

  const inviteA = await invite(env, accounts[17]!);
  const inviteB = await invite(env, accounts[18]!);
  const registerWith = (code: string, ip: string, name: string) =>
    call(env, "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ invite_code: code, device_name: name }),
    });
  const responses = await Promise.all([
    registerWith(inviteA.code, "10.3.1.1", "并发账号 A"),
    registerWith(inviteB.code, "10.3.1.2", "并发账号 B"),
  ]);
  const statuses = responses.map((response) => response.status).sort((left, right) => left - right);
  assert.deepEqual(statuses, [200, 403], `并发注册结果：${statuses.join(",")}`);

  const denied = responses.find((response) => response.status === 403);
  assert.ok(denied, "应有一个 403");
  assert.equal((await errorBody(denied)).error.code, "account_limit_reached");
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
  const { env, a } = await setupTriangle();
  const list = await listRelations(env, a);
  for (const item of list) {
    assert.deepEqual(Object.keys(item).sort(), ["peer", "relation_id", "status"]);
    assert.deepEqual(Object.keys(item.peer).sort(), ["account_id", "character_id", "display_name"]);
  }
});
