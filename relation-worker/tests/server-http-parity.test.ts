/**
 * 15 条端点 parity（真实 http.createServer + 临时文件 SQLite）。
 * 与 relation-worker/src/index.ts 的 Worker 行为逐条对照；业务代码未改动。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  BOOTSTRAP_INVITE_CODE,
  acceptInvite,
  createInvite,
  jsonHeaders,
  readJson,
  registerAccount,
  startTestServer,
} from "./support/server-harness.ts";
import { sha256Hex } from "../src/auth.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;

test("15 条端点 parity：auth → relations → presence → rtc → reminders", async (t) => {
  const server = await startTestServer({ envOverrides: { DISABLE_RATE_LIMIT: "1" } });
  t.after(() => server.close());

  /* 1. POST /v1/auth/register（bootstrap 首账号） */
  const a = await registerAccount(server, BOOTSTRAP_INVITE_CODE, "甲设备");
  assert.match(a.account_id, UUID_RE);
  assert.match(a.device_token, TOKEN_RE);
  assert.match(a.refresh_token, TOKEN_RE);

  const health = await server.fetch("/health");
  assert.equal(health.status, 200);
  const healthBody = await readJson<{
    ok: boolean;
    stage: string;
    contract: string;
    auth: { bootstrap_invite_code: boolean; max_accounts: number };
    endpoints: unknown[];
    implemented: unknown[];
  }>(health);
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.stage, "M3");
  assert.equal(healthBody.contract, "1.0.0");
  assert.equal(healthBody.auth.bootstrap_invite_code, true);
  assert.equal(healthBody.auth.max_accounts, 20);
  assert.equal(healthBody.endpoints.length, 15);
  assert.equal(healthBody.implemented.length, 16);

  /* 2. POST /v1/auth/refresh（轮换后旧 token 立即 401） */
  const refreshResponse = await server.fetch("/v1/auth/refresh", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ refresh_token: a.refresh_token }),
  });
  assert.equal(refreshResponse.status, 200);
  const refreshed = await readJson<{ device_token: string }>(refreshResponse);
  assert.match(refreshed.device_token, TOKEN_RE);
  assert.notEqual(refreshed.device_token, a.device_token);

  const oldToken = await server.fetch("/v1/relations", {
    headers: jsonHeaders(a.device_token),
  });
  assert.equal(oldToken.status, 401);
  assert.equal((await readJson<{ error: { code: string } }>(oldToken)).error.code, "unauthorized");
  a.device_token = refreshed.device_token;

  /* 3. POST /v1/relations/invite */
  const invite = await createInvite(server, a);
  assert.match(invite.code, /^\d{8}$/);
  assert.ok(invite.expires_at > Math.floor(Date.now() / 1000));

  /* 4. POST /v1/auth/register（用邀请码注册第二账号） */
  const b = await registerAccount(server, invite.code, "乙设备");
  assert.notEqual(b.account_id, a.account_id);

  /* 5. POST /v1/relations/accept
   *    先造一个“已注册但尚无关系”的第三账号（仅测试夹具直接入库），
   *    再用 A 的第二张邀请码走真实 accept 端点。 */
  const cToken = "cd".repeat(32);
  const cDeviceTokenHash = await sha256Hex(cToken);
  const cAccountId = crypto.randomUUID();
  const cDeviceId = crypto.randomUUID();
  const nowSeconds = Math.floor(Date.now() / 1000);
  server.db
    .prepare(
      `INSERT INTO accounts (account_id, display_name, invite_code_hash, recovery_code_hash, status, created_at, revoked_at)
       VALUES (?, '丙设备', ?, NULL, 'active', ?, NULL)`,
    )
    .bind(cAccountId, "f".repeat(64), nowSeconds)
    .run();
  server.db
    .prepare(
      `INSERT INTO devices (device_id, account_id, device_name, platform, app_version,
         device_token_hash, refresh_token_hash, token_issued_at, revoked_at, created_at, last_seen_at)
       VALUES (?, ?, '丙设备', 'windows', '2.0.9', ?, ?, ?, NULL, ?, ?)`,
    )
    .bind(
      cDeviceId,
      cAccountId,
      cDeviceTokenHash,
      "d".repeat(64),
      nowSeconds,
      nowSeconds,
      nowSeconds,
    )
    .run();

  const inviteForC = await createInvite(server, a);
  const accepted = await acceptInvite(
    server,
    { account_id: cAccountId, device_token: cToken, refresh_token: "" },
    inviteForC.code,
  );
  assert.match(accepted.relation_id, UUID_RE);
  assert.equal(accepted.peer.account_id, a.account_id);

  const replay = await server.fetch("/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(cToken),
    body: JSON.stringify({ code: inviteForC.code }),
  });
  assert.equal(replay.status, 409);
  assert.equal((await readJson<{ error: { code: string } }>(replay)).error.code, "invite_replayed");

  /* 6. GET /v1/relations（只返回本人关系；注册用邀请码会自动建立 A-B 关系） */
  const listResponse = await server.fetch("/v1/relations", {
    headers: jsonHeaders(a.device_token),
  });
  assert.equal(listResponse.status, 200);
  const relations = await readJson<Array<{ relation_id: string; status: string; peer: { account_id: string } }>>(
    listResponse,
  );
  assert.equal(relations.length, 2);
  const relationAB = relations.find((item) => item.peer.account_id === b.account_id);
  assert.ok(relationAB, "注册第二账号后应自动建立 A-B 关系");
  assert.equal(relationAB.status, "active");
  const relationAC = relations.find((item) => item.peer.account_id === cAccountId);
  assert.ok(relationAC, "accept 后应建立 A-C 关系");
  assert.equal(relationAC.relation_id, accepted.relation_id);
  const activeRelationId = relationAB.relation_id;

  /* 7. PUT /v1/presence */
  const presencePut = await server.fetch("/v1/presence", {
    method: "PUT",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({
      relation_id: activeRelationId,
      seq: 1,
      character_id: "xiaobai",
      online: true,
      action: "idle",
      vitals: { energy: 3, mood: 4, bond: 5, focus: 3 },
      sleep_mode: null,
      status_text: "在写 T-31",
    }),
  });
  assert.equal(presencePut.status, 200);
  const presenceAck = await readJson<{ seq: number; updated_at: number; applied: boolean }>(presencePut);
  assert.equal(presenceAck.seq, 1);
  assert.equal(presenceAck.applied, true);
  assert.ok(presenceAck.updated_at > 0);

  /* 8. GET /v1/presence/:relation_id */
  const presenceGet = await server.fetch(
    `/v1/presence/${activeRelationId}?since_seq=0`,
    { headers: jsonHeaders(b.device_token) },
  );
  assert.equal(presenceGet.status, 200);
  const presenceBody = await readJson<{
    peer: { account_id: string; online: boolean; action: string; status_text?: string };
  }>(presenceGet);
  assert.equal(presenceBody.peer.account_id, a.account_id);
  assert.equal(presenceBody.peer.online, true);
  assert.equal(presenceBody.peer.action, "idle");
  assert.equal(presenceBody.peer.status_text, "在写 T-31");

  /* 9. POST /v1/rtc/sessions */
  const sessionResponse = await server.fetch("/v1/rtc/sessions", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ relation_id: activeRelationId }),
  });
  assert.equal(sessionResponse.status, 200);
  const session = await readJson<{
    session_id: string;
    ice_servers: Array<{ urls: string[] }>;
    expires_at: number;
    signal_ttl_seconds: number;
    reused: boolean;
  }>(sessionResponse);
  assert.match(session.session_id, UUID_RE);
  assert.equal(session.ice_servers.length, 3);
  assert.equal(session.signal_ttl_seconds, 120);
  assert.equal(session.reused, false);

  /* 10. POST /v1/rtc/sessions/:id/signals */
  const signalResponse = await server.fetch(`/v1/rtc/sessions/${session.session_id}/signals`, {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({
      kind: "offer",
      seq: 1,
      payload: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n",
    }),
  });
  assert.equal(signalResponse.status, 200);
  const signalAck = await readJson<{ signal_id: string; seq: number; ttl_seconds: number }>(signalResponse);
  assert.match(signalAck.signal_id, UUID_RE);
  assert.equal(signalAck.seq, 1);
  assert.equal(signalAck.ttl_seconds, 120);

  /* 11. GET /v1/rtc/sessions/:id/signals（peer 只拿到未消费信令） */
  const signalListResponse = await server.fetch(
    `/v1/rtc/sessions/${session.session_id}/signals?since_seq=0`,
    { headers: jsonHeaders(b.device_token) },
  );
  assert.equal(signalListResponse.status, 200);
  const signalList = await readJson<{
    signals: Array<{ kind: string; seq: number; signal_id: string }>;
  }>(signalListResponse);
  assert.equal(signalList.signals.length, 1);
  assert.equal(signalList.signals[0]?.kind, "offer");
  assert.equal(signalList.signals[0]?.seq, 1);

  /* 12. POST /v1/rtc/sessions/:id/close（幂等） */
  const closeResponse = await server.fetch(`/v1/rtc/sessions/${session.session_id}/close`, {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: "{}",
  });
  assert.equal(closeResponse.status, 200);
  const closed = await readJson<{ status: string; idempotent: boolean }>(closeResponse);
  assert.equal(closed.status, "closed");
  assert.equal(closed.idempotent, false);

  const closeAgain = await server.fetch(`/v1/rtc/sessions/${session.session_id}/close`, {
    method: "POST",
    headers: jsonHeaders(b.device_token),
    body: "{}",
  });
  assert.equal(closeAgain.status, 200);
  assert.equal((await readJson<{ idempotent: boolean }>(closeAgain)).idempotent, true);

  /* 13. GET /v1/reminders（空列表） */
  const remindersEmpty = await server.fetch("/v1/reminders", {
    headers: jsonHeaders(b.device_token),
  });
  assert.equal(remindersEmpty.status, 200);
  assert.deepEqual(await readJson<unknown[]>(remindersEmpty), []);

  /* 14. PUT /v1/reminders */
  const reminderId = crypto.randomUUID();
  const reminderPut = await server.fetch("/v1/reminders", {
    method: "PUT",
    headers: jsonHeaders(b.device_token),
    body: JSON.stringify({
      reminder_id: reminderId,
      kind: "water",
      local_time: "09:30",
      repeat_rule: "daily",
      enabled: true,
      snooze_minutes: 10,
      snooze_max: 3,
    }),
  });
  assert.equal(reminderPut.status, 200);
  const reminder = await readJson<{ reminder_id: string; kind: string }>(reminderPut);
  assert.equal(reminder.reminder_id, reminderId);
  assert.equal(reminder.kind, "water");

  const remindersList = await server.fetch("/v1/reminders", {
    headers: jsonHeaders(b.device_token),
  });
  assert.equal(remindersList.status, 200);
  const configs = await readJson<Array<{ reminder_id: string }>>(remindersList);
  assert.equal(configs.length, 1);
  assert.equal(configs[0]?.reminder_id, reminderId);

  /* 15. DELETE /v1/reminders/:id */
  const reminderDelete = await server.fetch(`/v1/reminders/${reminderId}`, {
    method: "DELETE",
    headers: jsonHeaders(b.device_token),
  });
  assert.equal(reminderDelete.status, 200);
  assert.equal((await readJson<{ deleted: boolean }>(reminderDelete)).deleted, true);

  const remindersAfterDelete = await server.fetch("/v1/reminders", {
    headers: jsonHeaders(b.device_token),
  });
  assert.deepEqual(await readJson<unknown[]>(remindersAfterDelete), []);

  /* 收尾：DELETE /v1/relations/:id 后，关系立即 403。 */
  const revokeResponse = await server.fetch(`/v1/relations/${activeRelationId}`, {
    method: "DELETE",
    headers: jsonHeaders(a.device_token),
  });
  assert.equal(revokeResponse.status, 200);
  assert.equal((await readJson<{ status: string }>(revokeResponse)).status, "revoked");

  const revokedPresence = await server.fetch(
    `/v1/presence/${activeRelationId}`,
    { headers: jsonHeaders(b.device_token) },
  );
  assert.equal(revokedPresence.status, 403);
  assert.equal(
    (await readJson<{ error: { code: string } }>(revokedPresence)).error.code,
    "relation_revoked",
  );
});
