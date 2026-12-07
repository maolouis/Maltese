import test from "node:test";
import assert from "node:assert/strict";

import {
  BOOTSTRAP_CODE,
  assertStatus,
  call,
  errorBody,
  invite,
  jsonHeaders,
  listRelations,
  register,
  setupEnv,
  type Account,
  type Harness,
} from "./support/m1-harness.ts";
import { resetRateLimitsForTests } from "../src/rate-limit.ts";

interface Pair extends Harness {
  a: Account;
  b: Account;
  relationId: string;
}

async function paired(overrides = {}): Promise<Pair> {
  resetRateLimitsForTests();
  const harness = setupEnv(overrides);
  const a = await register(harness.env, BOOTSTRAP_CODE, "甲设备");
  const invitation = await invite(harness.env, a);
  const b = await register(harness.env, invitation.code, "乙设备");
  const relations = await listRelations(harness.env, a);
  assert.ok(relations.length > 0, "配对后应有一条关系");
  return { ...harness, a, b, relationId: relations[0]!.relation_id };
}

function presenceBody(relationId: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    relation_id: relationId,
    seq: 1,
    character_id: "xiaobai",
    online: true,
    action: "working",
    vitals: { energy: 3, mood: 4, bond: 4, focus: 3 },
    sleep_mode: null,
    ...overrides,
  });
}

async function putPresence(
  env: Pair["env"],
  account: Account,
  relationId: string,
  overrides: Record<string, unknown> = {},
): Promise<Response> {
  return call(env, "/v1/presence", {
    method: "PUT",
    headers: jsonHeaders(account.device_token),
    body: presenceBody(relationId, overrides),
  });
}

async function createSession(env: Pair["env"], account: Account, relationId: string): Promise<Response> {
  return call(env, "/v1/rtc/sessions", {
    method: "POST",
    headers: jsonHeaders(account.device_token),
    body: JSON.stringify({ relation_id: relationId }),
  });
}

async function postSignal(
  env: Pair["env"],
  account: Account,
  sessionId: string,
  signal: Record<string, unknown>,
): Promise<Response> {
  return call(env, `/v1/rtc/sessions/${sessionId}/signals`, {
    method: "POST",
    headers: jsonHeaders(account.device_token),
    body: JSON.stringify(signal),
  });
}

async function getPresence(env: Pair["env"], account: Account, relationId: string): Promise<Response> {
  return call(env, `/v1/presence/${relationId}`, {
    method: "GET",
    headers: jsonHeaders(account.device_token),
  });
}

test("M2 presence：A 写 B 读，快照按关系隔离且 status_text 已清洗", async () => {
  const pair = await paired();
  const response = await putPresence(pair.env, pair.a, pair.relationId, {
    seq: 7,
    status_text: "<b>写代码</b> https://example.com\n今天",
  });
  await assertStatus(response, 200, "presence put");
  const ack = (await response.json()) as { seq: number; applied: boolean };
  assert.equal(ack.seq, 7);
  assert.equal(ack.applied, true);

  const peerResponse = await getPresence(pair.env, pair.b, pair.relationId);
  await assertStatus(peerResponse, 200, "presence get");
  const view = (await peerResponse.json()) as {
    peer: { account_id: string; action: string; status_text?: string; online: boolean; seq: number };
  };
  assert.equal(view.peer.account_id, pair.a.account_id);
  assert.equal(view.peer.action, "working");
  assert.equal(view.peer.online, true);
  assert.equal(view.peer.seq, 7);
  assert.equal(view.peer.status_text, "写代码 今天");
});

test("M2 presence：旧 seq 不覆盖新状态，返回 applied=false", async () => {
  const pair = await paired();
  await assertStatus(
    await putPresence(pair.env, pair.a, pair.relationId, { seq: 2, action: "working" }),
    200,
    "put seq 2",
  );
  const stale = await putPresence(pair.env, pair.a, pair.relationId, { seq: 1, action: "idle" });
  await assertStatus(stale, 200, "put stale");
  const ack = (await stale.json()) as { applied: boolean; seq: number };
  assert.equal(ack.applied, false);
  assert.equal(ack.seq, 2);

  const view = (await (await getPresence(pair.env, pair.b, pair.relationId)).json()) as {
    peer: { action: string; seq: number };
  };
  assert.equal(view.peer.action, "working");
  assert.equal(view.peer.seq, 2);
});

test("M2 presence：90s 无心跳派生 offline，online=false 也立即离线", async () => {
  const pair = await paired();
  await assertStatus(await putPresence(pair.env, pair.a, pair.relationId), 200, "put online");
  const now = Math.floor(Date.now() / 1000);
  pair.d1.query(
    "UPDATE presence_snapshots SET updated_at = ? WHERE account_id = ?",
    now - 100,
    pair.a.account_id,
  );
  const staleView = (await (await getPresence(pair.env, pair.b, pair.relationId)).json()) as {
    peer: { online: boolean };
  };
  assert.equal(staleView.peer.online, false);

  await assertStatus(
    await putPresence(pair.env, pair.a, pair.relationId, { seq: 2, online: false }),
    200,
    "put offline",
  );
  const explicitView = (await (await getPresence(pair.env, pair.b, pair.relationId)).json()) as {
    peer: { online: boolean };
  };
  assert.equal(explicitView.peer.online, false);
});

test("M2 presence：无 peer 快照返回 peer=null", async () => {
  const pair = await paired();
  const response = await getPresence(pair.env, pair.b, pair.relationId);
  await assertStatus(response, 200, "empty presence");
  const body = (await response.json()) as { peer: null };
  assert.equal(body.peer, null);
});

test("M2 presence：status_text 清洗后为空 400；敏感字段 400", async () => {
  const pair = await paired();
  const empty = await putPresence(pair.env, pair.a, pair.relationId, {
    status_text: "<b></b> https://example.com",
  });
  await assertStatus(empty, 400, "empty status_text");
  assert.equal((await errorBody(empty)).error.code, "invalid_format");

  const sensitive = await putPresence(pair.env, pair.a, pair.relationId, {
    message: "聊天正文不能进 presence",
  });
  await assertStatus(sensitive, 400, "sensitive presence");
  assert.equal((await errorBody(sensitive)).error.code, "sensitive_field");
});

test("M2 presence：sleep_mode / vitals / action 边界均 400", async () => {
  const pair = await paired();
  const sleep = await putPresence(pair.env, pair.a, pair.relationId, { sleep_mode: "auto" });
  await assertStatus(sleep, 400, "sleep mode");
  const vitals = await putPresence(pair.env, pair.a, pair.relationId, {
    vitals: { energy: 6, mood: 4, bond: 4, focus: 3 },
  });
  await assertStatus(vitals, 400, "vitals");
  const action = await putPresence(pair.env, pair.a, pair.relationId, { action: "chatting" });
  await assertStatus(action, 400, "action");
});

test("M2 presence：非成员与已解绑关系均 403", async () => {
  const pair = await paired();
  const unknownRelation = "11111111-1111-4111-8111-111111111111";
  const response = await getPresence(pair.env, pair.b, unknownRelation);
  await assertStatus(response, 403, "outsider presence");

  const revoke = await call(pair.env, `/v1/relations/${pair.relationId}`, {
    method: "DELETE",
    headers: jsonHeaders(pair.a.device_token),
  });
  await assertStatus(revoke, 200, "revoke");
  const revoked = await getPresence(pair.env, pair.b, pair.relationId);
  await assertStatus(revoked, 403, "revoked presence");
  assert.equal((await errorBody(revoked)).error.code, "relation_revoked");
});

test("M2 RTC：建会话返回 3 组 STUN、120s 信令 TTL，同一关系复用 1 个 active", async () => {
  const pair = await paired();
  const first = await createSession(pair.env, pair.a, pair.relationId);
  await assertStatus(first, 200, "first session");
  const firstBody = (await first.json()) as {
    session_id: string;
    initiator_account_id: string;
    ice_servers: Array<{ urls: string[] }>;
    signal_ttl_seconds: number;
    expires_at: number;
    reused: boolean;
  };
  assert.equal(firstBody.ice_servers.length, 3);
  assert.deepEqual(
    firstBody.ice_servers.map((server) => server.urls[0]),
    [
      "stun:stun.cloudflare.com:3478",
      "stun:stun.l.google.com:19302",
      "stun:global.stun.twilio.com:3478",
    ],
  );
  assert.equal(firstBody.signal_ttl_seconds, 120);
  assert.equal(firstBody.initiator_account_id, pair.a.account_id);
  assert.equal(firstBody.reused, false);
  assert.ok(firstBody.expires_at > Math.floor(Date.now() / 1000));

  const second = await createSession(pair.env, pair.b, pair.relationId);
  await assertStatus(second, 200, "second session");
  const secondBody = (await second.json()) as { session_id: string; reused: boolean; initiator_account_id: string };
  assert.equal(secondBody.session_id, firstBody.session_id);
  assert.equal(secondBody.reused, true);
  assert.equal(secondBody.initiator_account_id, pair.a.account_id);

  const active = pair.d1.scalar<number>(
    "SELECT COUNT(*) FROM rtc_sessions WHERE relation_id = ? AND state <> 'closed'",
    pair.relationId,
  );
  assert.equal(active, 1);
});

test("M2 RTC：offer/answer/ICE 只由 peer 拉取，消费后不重复返回", async () => {
  const pair = await paired();
  const created = await createSession(pair.env, pair.a, pair.relationId);
  await assertStatus(created, 200, "create session");
  const { session_id } = (await created.json()) as { session_id: string };

  const offer = await postSignal(pair.env, pair.a, session_id, {
    kind: "offer",
    seq: 0,
    payload: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
  });
  await assertStatus(offer, 200, "offer");
  const offerAck = (await offer.json()) as { signal_id: string; expires_at: number };
  assert.ok(offerAck.signal_id);
  assert.ok(offerAck.expires_at > Math.floor(Date.now() / 1000));

  const peerList = await call(pair.env, `/v1/rtc/sessions/${session_id}/signals`, {
    method: "GET",
    headers: jsonHeaders(pair.b.device_token),
  });
  await assertStatus(peerList, 200, "peer list");
  const peerBody = (await peerList.json()) as {
    signals: Array<{ kind: string; seq: number; payload: string; ttl_seconds: number }>;
  };
  assert.equal(peerBody.signals.length, 1);
  assert.equal(peerBody.signals[0]!.kind, "offer");
  assert.equal(peerBody.signals[0]!.seq, 0);
  assert.equal(peerBody.signals[0]!.ttl_seconds, 120);

  const again = await call(pair.env, `/v1/rtc/sessions/${session_id}/signals`, {
    method: "GET",
    headers: jsonHeaders(pair.b.device_token),
  });
  const againBody = (await again.json()) as { signals: unknown[] };
  assert.equal(againBody.signals.length, 0);

  const answer = await postSignal(pair.env, pair.b, session_id, {
    kind: "answer",
    seq: 1,
    payload: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n",
  });
  await assertStatus(answer, 200, "answer");
  const initiatorList = await call(pair.env, `/v1/rtc/sessions/${session_id}/signals`, {
    method: "GET",
    headers: jsonHeaders(pair.a.device_token),
  });
  const initiatorBody = (await initiatorList.json()) as { signals: Array<{ kind: string }> };
  assert.equal(initiatorBody.signals[0]?.kind, "answer");
});

test("M2 RTC：kind/字节/TTL/body session_id 校验与 413", async () => {
  const pair = await paired();
  const created = await createSession(pair.env, pair.a, pair.relationId);
  const { session_id } = (await created.json()) as { session_id: string };

  const badKind = await postSignal(pair.env, pair.a, session_id, {
    kind: "chat",
    seq: 0,
    payload: "x",
  });
  await assertStatus(badKind, 400, "bad kind");

  const badTtl = await postSignal(pair.env, pair.a, session_id, {
    kind: "offer",
    seq: 0,
    payload: "v=0",
    ttl_seconds: 60,
  });
  await assertStatus(badTtl, 400, "bad ttl");

  const bodySession = await postSignal(pair.env, pair.a, session_id, {
    kind: "offer",
    seq: 0,
    payload: "v=0",
    session_id,
  });
  await assertStatus(bodySession, 400, "body session id");

  const tooBig = await postSignal(pair.env, pair.a, session_id, {
    kind: "offer",
    seq: 0,
    payload: "v".repeat(8_193),
  });
  await assertStatus(tooBig, 413, "sdp too big");
  assert.equal((await errorBody(tooBig)).error.code, "payload_too_large");
});

test("M2 RTC：close 幂等并写一条 bye", async () => {
  const pair = await paired();
  const created = await createSession(pair.env, pair.a, pair.relationId);
  const { session_id } = (await created.json()) as { session_id: string };

  const close = await call(pair.env, `/v1/rtc/sessions/${session_id}/close`, {
    method: "POST",
    headers: jsonHeaders(pair.a.device_token),
    body: "{}",
  });
  await assertStatus(close, 200, "close");
  const closeBody = (await close.json()) as { status: string; idempotent: boolean };
  assert.equal(closeBody.status, "closed");
  assert.equal(closeBody.idempotent, false);

  const second = await call(pair.env, `/v1/rtc/sessions/${session_id}/close`, {
    method: "POST",
    headers: jsonHeaders(pair.a.device_token),
    body: "{}",
  });
  await assertStatus(second, 200, "second close");
  assert.equal(((await second.json()) as { idempotent: boolean }).idempotent, true);

  const byeCount = pair.d1.scalar<number>(
    "SELECT COUNT(*) FROM rtc_signals WHERE session_id = ? AND kind = 'bye'",
    session_id,
  );
  assert.equal(byeCount, 1);
  const state = pair.d1.scalar<string>(
    "SELECT state FROM rtc_sessions WHERE session_id = ?",
    session_id,
  );
  assert.equal(state, "closed");
});

test("M2 RTC：非成员不能建会话或读信令", async () => {
  const pair = await paired();
  const unknownRelation = "11111111-1111-4111-8111-111111111111";
  const create = await createSession(pair.env, pair.b, unknownRelation);
  await assertStatus(create, 403, "outsider create");

  const created = await createSession(pair.env, pair.a, pair.relationId);
  const { session_id } = (await created.json()) as { session_id: string };
  const unknownSession = "22222222-2222-4222-8222-222222222222";
  const list = await call(pair.env, `/v1/rtc/sessions/${unknownSession}/signals`, {
    method: "GET",
    headers: jsonHeaders(pair.b.device_token),
  });
  await assertStatus(list, 403, "outsider list");
});

test("M2 限流：同一 IP 建会话 10 次/分钟，第 11 次 429", async () => {
  const pair = await paired({ DISABLE_RATE_LIMIT: undefined });
  for (let index = 0; index < 10; index += 1) {
    await assertStatus(await createSession(pair.env, pair.a, pair.relationId), 200, `session ${index}`);
  }
  const blocked = await createSession(pair.env, pair.a, pair.relationId);
  await assertStatus(blocked, 429, "session rate limit");
  assert.ok((await errorBody(blocked)).error.retry_after_seconds! > 0);
});

test("M2 限流：同一设备 presence GET 10 次/分钟，第 11 次 429", async () => {
  const pair = await paired({ DISABLE_RATE_LIMIT: undefined });
  await assertStatus(await putPresence(pair.env, pair.a, pair.relationId), 200, "seed presence");
  for (let index = 0; index < 10; index += 1) {
    await assertStatus(await getPresence(pair.env, pair.b, pair.relationId), 200, `get ${index}`);
  }
  const blocked = await getPresence(pair.env, pair.b, pair.relationId);
  await assertStatus(blocked, 429, "presence rate limit");
});
