/**
 * T-56 双向配对撮合：waiting_reciprocal → awaiting_confirmations → active
 * 以及 cancelled / rejected / expired / blocked 终态。
 *
 * 关键不变量：
 *  - 单向 claim 不能建立关系；单端 confirm 也不能；
 *  - 每次 claim 只能消费一个码，重放 409，绝不重复建候选；
 *  - 同一 Idempotency-Key 重放返回首次响应（请求体哈希必须一致）；
 *  - 过期码 / 过期候选 / 拉黑 / 对方已有伴侣都各自有稳定错误码。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  assertStatus,
  call,
  claim,
  confirm,
  errorBody,
  jsonHeaders,
  listRelations,
  pairAccounts,
  pairCode,
  register,
  setupEnv,
} from "./support/m1-harness.ts";

async function twoAccounts() {
  const harness = setupEnv();
  const a = await register(harness.env, "甲设备", "10.1.0.1", "甲");
  const b = await register(harness.env, "乙设备", "10.1.0.2", "乙");
  return { ...harness, a, b };
}

test("双向配对：单向 claim 不建关系，双端 confirm 后才 active", async () => {
  const { d1, env, a, b } = await twoAccounts();

  const codeA = await pairCode(env, a);
  assert.match(codeA.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/);
  const first = await claim(env, b, codeA.code);
  assert.equal(first.state, "waiting_reciprocal");
  assert.equal(first.peer.account_id, a.account_id);
  assert.equal(first.self_requested, true);
  assert.equal(first.peer_requested, false);
  assert.equal(first.relation_id, null);
  assert.equal((await listRelations(env, a)).length, 0, "单向 claim 不能建关系");

  // 对方还没出码时不能确认。
  const premature = await call(env, `/v1/pairing/candidates/${first.candidate_id}/confirm`, {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: "{}",
  });
  await assertStatus(premature, 409, "premature confirm");
  assert.equal((await errorBody(premature)).error.code, "candidate_state_conflict");

  const codeB = await pairCode(env, b);
  const second = await claim(env, a, codeB.code);
  assert.equal(second.candidate_id, first.candidate_id, "双向 claim 复用同一候选");
  assert.equal(second.state, "awaiting_confirmations");
  assert.equal(second.self_requested, true);
  assert.equal(second.peer_requested, true);

  const onlyA = await confirm(env, a, second.candidate_id);
  assert.equal(onlyA.state, "awaiting_confirmations");
  assert.equal(onlyA.self_confirmed, true);
  assert.equal(onlyA.peer_confirmed, false);
  assert.equal((await listRelations(env, a)).length, 0, "单端确认不能建关系");

  const finalB = await confirm(env, b, second.candidate_id);
  assert.equal(finalB.state, "active");
  assert.ok(finalB.relation_id);

  const relationsA = await listRelations(env, a);
  const relationsB = await listRelations(env, b);
  assert.equal(relationsA.length, 1);
  assert.equal(relationsB.length, 1);
  assert.equal(relationsA[0]?.relation_id, finalB.relation_id);
  assert.equal(relationsA[0]?.status, "active");
  assert.equal(relationsA[0]?.peer["account_id"], b.account_id);
  assert.equal(relationsB[0]?.peer["account_id"], a.account_id);

  // 幂等：重复 confirm 已 active 的候选返回同一状态，不建第二条关系。
  const replayConfirm = await confirm(env, a, second.candidate_id);
  assert.equal(replayConfirm.state, "active");
  assert.equal(replayConfirm.relation_id, finalB.relation_id);
  assert.equal(d1.scalar("SELECT count(*) FROM relations"), 1);

  // 候选与关系在同一事务里落库，占用表也同步。
  assert.equal(d1.scalar("SELECT state FROM pair_candidates WHERE candidate_id=?", second.candidate_id), "active");
  assert.equal(d1.scalar("SELECT count(*) FROM active_partners"), 2);
});

test("claim 幂等：同一 Idempotency-Key + 同一请求体返回首次响应且不重复生效", async () => {
  const { d1, env, a, b } = await twoAccounts();
  const codeA = await pairCode(env, a);

  const first = await claim(env, b, codeA.code, "idem-key-0001");
  const replay = await claim(env, b, codeA.code, "idem-key-0001");
  assert.deepEqual(replay, first, "重放必须返回首次响应");
  assert.equal(d1.scalar("SELECT count(*) FROM pair_requests"), 1);

  // 同一 key 换成另一个请求体 → 409，避免把幂等键当万能重放。
  const mismatched = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: { ...jsonHeaders(b.device_token), "idempotency-key": "idem-key-0001" },
    body: JSON.stringify({ code: "BBBBBBBBBB" }),
  });
  await assertStatus(mismatched, 409, "idempotency mismatch");
  assert.equal((await errorBody(mismatched)).error.code, "idempotency_mismatch");

  // 不带 key 时用请求体哈希兜底：同体重放同样返回首次响应。
  const second = await claim(env, b, codeA.code);
  assert.deepEqual(second, first, "请求体哈希幂等");
});

test("配对码一次性：第二个账号再 claim 同一码返回 409", async () => {
  const { env, a, b } = await twoAccounts();
  const c = await register(env, "丙设备", "10.1.0.3", "丙");
  const codeA = await pairCode(env, a);
  await claim(env, b, codeA.code);
  const replay = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(c.device_token),
    body: JSON.stringify({ code: codeA.code }),
  });
  await assertStatus(replay, 409, "code replay");
  assert.equal((await errorBody(replay)).error.code, "pair_code_replayed");
});

test("配对码格式/自领/未知码：400 与 403", async () => {
  const { env, a, b } = await twoAccounts();
  const codeA = await pairCode(env, a);

  const self = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ code: codeA.code }),
  });
  await assertStatus(self, 403, "self claim");
  assert.equal((await errorBody(self)).error.code, "self_claim");

  const badFormat = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: "12345" }),
  });
  await assertStatus(badFormat, 400, "bad code format");
  assert.equal((await errorBody(badFormat)).error.code, "invalid_format");

  const unknownField = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: codeA.code, message: "hi" }),
  });
  await assertStatus(unknownField, 400, "unknown field");
  assert.equal((await errorBody(unknownField)).error.code, "unknown_field");

  const unknown = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: "ZZZZZZZZZZ" }),
  });
  await assertStatus(unknown, 403, "unknown code");
  assert.equal((await errorBody(unknown)).error.code, "pair_code_invalid");
});

test("过期码与过期候选：expired 终态且不能再确认", async () => {
  const { d1, env, a, b } = await twoAccounts();
  const now = Math.floor(Date.now() / 1000);
  const codeA = await pairCode(env, a);
  d1.query("UPDATE pair_codes SET created_at=?, expires_at=? WHERE revoked_at IS NULL", now - 1200, now - 600);
  const expired = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: codeA.code }),
  });
  await assertStatus(expired, 403, "expired code");
  assert.equal((await errorBody(expired)).error.code, "pair_code_invalid");

  const freshCode = await pairCode(env, a);
  const candidate = await claim(env, b, freshCode.code);
  d1.query("UPDATE pair_candidates SET expires_at=? WHERE candidate_id=?", now - 1, candidate.candidate_id);
  const list = await call(env, "/v1/pairing/candidates", {
    headers: jsonHeaders(b.device_token),
  });
  await assertStatus(list, 200, "candidates list");
  const body = (await list.json()) as { candidates: Array<{ candidate_id: string; state: string }> };
  const row = body.candidates.find((item) => item.candidate_id === candidate.candidate_id);
  assert.equal(row?.state, "expired");
  const late = await call(env, `/v1/pairing/candidates/${candidate.candidate_id}/confirm`, {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: "{}",
  });
  await assertStatus(late, 409, "confirm expired candidate");
  const lateBody = await errorBody(late);
  assert.equal(lateBody.error.code, "candidate_state_conflict");
  assert.equal(lateBody.error.state, "expired");
});

test("取消与拒绝：任一方向都能终止待确认候选", async () => {
  const { d1, env, a, b } = await twoAccounts();
  const codeA = await pairCode(env, a);
  const candidate = await claim(env, b, codeA.code);
  const cancelled = await call(env, `/v1/pairing/candidates/${candidate.candidate_id}/cancel`, {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: "{}",
  });
  await assertStatus(cancelled, 200, "cancel by peer");
  assert.equal(((await cancelled.json()) as { state: string }).state, "cancelled");
  assert.equal(d1.scalar("SELECT count(*) FROM relations"), 0);

  const codeA2 = await pairCode(env, a);
  const candidate2 = await claim(env, b, codeA2.code);
  const rejected = await call(env, `/v1/pairing/candidates/${candidate2.candidate_id}/reject`, {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: "{}",
  });
  await assertStatus(rejected, 200, "reject by claimer");
  assert.equal(((await rejected.json()) as { state: string }).state, "rejected");

  // 终态后不能再确认。
  const late = await call(env, `/v1/pairing/candidates/${candidate2.candidate_id}/confirm`, {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: "{}",
  });
  await assertStatus(late, 409, "confirm after reject");
  assert.equal(d1.scalar("SELECT count(*) FROM relations"), 0);
});

test("拉黑后不能再配对；已有伴侣也不能再配对", async () => {
  const { env, a, b } = await twoAccounts();
  const codeA = await pairCode(env, a);
  await claim(env, b, codeA.code);
  const block = await call(env, `/v1/blocks/${b.account_id}`, {
    method: "POST",
    headers: jsonHeaders(a.device_token),
  });
  await assertStatus(block, 200, "block");
  const codeA2 = await pairCode(env, a);
  const blocked = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: codeA2.code }),
  });
  await assertStatus(blocked, 403, "blocked pair");
  assert.equal((await errorBody(blocked)).error.code, "blocked");

  // A 与 C 建立关系后，D 再想和 A 配对必须 409。
  const c = await register(env, "丙设备", "10.1.0.3", "丙");
  await pairAccounts(env, a, c);
  const d = await register(env, "丁设备", "10.1.0.4", "丁");
  const codeA3 = await pairCode(env, a);
  const occupied = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(d.device_token),
    body: JSON.stringify({ code: codeA3.code }),
  });
  await assertStatus(occupied, 409, "peer already paired");
  assert.equal((await errorBody(occupied)).error.code, "active_relation_exists");
});

test("猜码限流：同一账号 10 分钟 10 次后 429 并带 Retry-After", async () => {
  const { env, a, b } = await twoAccounts();
  const limited = { ...env, DISABLE_RATE_LIMIT: undefined };
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const response = await call(limited, "/v1/pairing/claims", {
      method: "POST",
      headers: jsonHeaders(b.device_token),
      body: JSON.stringify({ code: `ZZZZZZZZZ${(attempt % 8) + 2}` }),
    });
    await assertStatus(response, 403, `guess ${attempt}`);
  }
  const blocked = await call(limited, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: "ZZZZZZZZZZ" }),
  });
  await assertStatus(blocked, 429, "guess rate limited");
  const body = await errorBody(blocked);
  assert.equal(body.error.code, "rate_limited");
  assert.ok((body.error.retry_after_seconds ?? 0) > 0);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.ok(a.account_id);
});

test("配对路由：未登录 401、关闭开关 503、只接受对应方法", async () => {
  const { env, b } = await twoAccounts();
  const noAuth = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "ZZZZZZZZZZ" }),
  });
  await assertStatus(noAuth, 401, "claims without token");

  const disabled = { ...env, PAIRING_ENABLED: "0" };
  const off = await call(disabled, "/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({ code: "ZZZZZZZZZZ" }),
  });
  await assertStatus(off, 503, "pairing disabled");
  assert.equal((await errorBody(off)).error.code, "pairing_disabled");

  const wrongMethod = await call(env, "/v1/pairing/candidates", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
  });
  await assertStatus(wrongMethod, 405, "candidates POST");

  const badCandidate = await call(env, "/v1/pairing/candidates/not-a-uuid/confirm", {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: "{}",
  });
  await assertStatus(badCandidate, 400, "bad candidate id");
  assert.equal((await errorBody(badCandidate)).error.code, "invalid_format");
});

test("旧账号接入 v2 凭证：设备令牌可设置密码并拿到一次性恢复码", async () => {
  const { d1, env } = setupEnv();
  // 模拟旧库账号：有账号和设备令牌，但没有 account_credentials。
  const legacy = await register(env, "老设备", "10.9.0.1", "老账号");
  d1.query("DELETE FROM account_credentials WHERE account_id=?", legacy.account_id);

  const attach = await call(env, "/v2/auth/attach", {
    method: "POST",
    headers: jsonHeaders(legacy.device_token),
    body: JSON.stringify({ password: "brand new secure pass" }),
  });
  await assertStatus(attach, 200, "attach credentials");
  const attached = (await attach.json()) as { account_id: string; recovery_code: string };
  assert.equal(attached.account_id, legacy.account_id);
  assert.match(attached.recovery_code, /^[a-f0-9]{64}$/);
  assert.notEqual(d1.scalar("SELECT recovery_hash FROM account_credentials WHERE account_id=?", legacy.account_id), attached.recovery_code);

  // 新密码可在新设备登录；旧密码不行。
  const login = await call(env, "/v2/auth/login", {
    method: "POST",
    body: JSON.stringify({ account_id: legacy.account_id, device_name: "新设备", password: "brand new secure pass" }),
  });
  await assertStatus(login, 200, "login with attached password");
  const wrong = await call(env, "/v2/auth/login", {
    method: "POST",
    body: JSON.stringify({ account_id: legacy.account_id, device_name: "新设备", password: "brand new pass!!" }),
  });
  await assertStatus(wrong, 401, "wrong password");

  // 已有凭证必须带 current_password 才能改密。
  const withoutCurrent = await call(env, "/v2/auth/attach", {
    method: "POST",
    headers: jsonHeaders(legacy.device_token),
    body: JSON.stringify({ password: "another secure pass" }),
  });
  await assertStatus(withoutCurrent, 401, "change without current password");
  const withCurrent = await call(env, "/v2/auth/attach", {
    method: "POST",
    headers: jsonHeaders(legacy.device_token),
    body: JSON.stringify({ password: "another secure pass", current_password: "brand new secure pass" }),
  });
  await assertStatus(withCurrent, 200, "change with current password");
});
