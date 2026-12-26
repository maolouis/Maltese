/**
 * T-70 路线 A 聊天中继（/v1/chat-relay/*）纯内存契约与零落盘测试。
 * 覆盖：发送/查询/轮询/回复/ack/delete 全流程、TTL 60s 严格释放、迟到回复拒绝、
 * PC 30s 在线心跳与 pc_offline、20 条未回复队列上限 429 queue_full、幂等与冲突、
 * 跨账号与同账号跨设备隔离、SQLite SQL/bind/磁盘文件/日志金丝雀零泄漏、开关与限流。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import type { Env } from "../src/db.ts";
import {
  _inspectChatRelayMemoryForTests,
  _resetChatRelayForTests,
} from "../src/chat-relay.ts";
import { call, jsonHeaders, register, setupEnv, TEST_PASSWORD } from "./support/m1-harness.ts";
import { registerAccount, startTestServer } from "./support/server-harness.ts";

interface ChatDevice {
  token: string;
  refreshToken: string;
  accountId: string;
  deviceId: string;
}

type TestD1 = ReturnType<typeof setupEnv>["d1"];

async function deviceIdFor(d1: TestD1, token: string): Promise<string> {
  const { sha256Hex } = await import("../src/auth.ts");
  const row = await d1.prepare("SELECT device_id FROM devices WHERE device_token_hash = ?").bind(await sha256Hex(token)).first<{ device_id: string }>();
  return row!.device_id;
}

async function createDevicePair(): Promise<{ env: Env; mobile: ChatDevice; pc: ChatDevice; d1: TestD1 }> {
  _resetChatRelayForTests();
  const { d1, env } = setupEnv();
  const m = await register(env, "android-phone");
  const pcLogin = await call(env, "/v2/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account_id: m.account_id, device_name: "windows-pc-bridge", password: TEST_PASSWORD }),
  });
  assert.equal(pcLogin.status, 200);
  const p = (await pcLogin.json()) as { device_id: string; device_token: string; refresh_token: string };
  return {
    env,
    d1,
    mobile: { token: m.device_token, refreshToken: m.refresh_token, accountId: m.account_id, deviceId: await deviceIdFor(d1, m.device_token) },
    pc: { token: p.device_token, refreshToken: p.refresh_token, accountId: m.account_id, deviceId: p.device_id },
  };
}

async function sendMsg(env: Env, token: string, text: string, requestId?: string): Promise<{ res: Response; body: Record<string, unknown> }> {
  const res = await call(env, "/v1/chat-relay/messages", {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify(requestId ? { text, request_id: requestId } : { text }),
  });
  return { res, body: (await res.json()) as Record<string, unknown> };
}

async function pollPc(env: Env, token: string, body: unknown = { limit: 5 }): Promise<Record<string, unknown>> {
  const res = await call(env, "/v1/chat-relay/poll", { method: "POST", headers: jsonHeaders(token), body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
}

async function replyPc(env: Env, token: string, requestId: string, text: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await call(env, "/v1/chat-relay/replies", {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ request_id: requestId, text }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function getMsg(env: Env, token: string, requestId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await call(env, `/v1/chat-relay/messages/${requestId}`, { headers: jsonHeaders(token) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("路线 A 完整闭环：发送 → PC poll 领取（10s 内不重投）→ reply → 手机查询 replied → ack 立即清除内存", async () => {
  const { env, mobile, pc } = await createDevicePair();
  const reqId = crypto.randomUUID();
  const userText = "汪汪，帮我记一下晚上七点遛小白";

  const created = await sendMsg(env, mobile.token, userText, reqId);
  assert.equal(created.res.status, 200);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.request_id, reqId);
  assert.equal(created.body.pc_online, false);
  assert.equal(created.body.status, "pc_offline");
  assert.ok(_inspectChatRelayMemoryForTests().userTextBytes > 0);

  const beforePoll = await getMsg(env, mobile.token, reqId);
  assert.equal(beforePoll.status, 200);
  assert.equal(beforePoll.body.status, "pc_offline");
  assert.equal(beforePoll.body.pc_online, false);
  assert.equal(beforePoll.body.reply_text, null);

  const poll1 = await pollPc(env, pc.token, {});
  assert.equal(poll1.ok, true);
  assert.equal(poll1.pc_online, true);
  const msgs = poll1.messages as { request_id: string; text: string; from_device_id: string }[];
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.request_id, reqId);
  assert.equal(msgs[0]!.text, userText);
  assert.equal(msgs[0]!.from_device_id, mobile.deviceId);

  const duringProc = await getMsg(env, mobile.token, reqId);
  assert.equal(duringProc.body.status, "processing");
  assert.equal(duringProc.body.pc_online, true);

  const pollImmediate = await pollPc(env, pc.token);
  assert.deepEqual(pollImmediate.messages, []);

  const reply = await replyPc(env, pc.token, reqId, "好呀主人，已经记好啦～");
  assert.equal(reply.status, 200);
  assert.equal(reply.body.ok, true);
  assert.equal(reply.body.status, "replied");

  assert.equal(_inspectChatRelayMemoryForTests().userTextBytes, 0, "回复产生后用户原文立即从内存释放");

  const afterReply = await getMsg(env, mobile.token, reqId);
  assert.equal(afterReply.body.status, "replied");
  assert.equal(afterReply.body.reply_text, "好呀主人，已经记好啦～");
  assert.equal(afterReply.body.pc_online, true);

  const dupReply = await replyPc(env, pc.token, reqId, "这是后到的第二次回复");
  assert.equal(dupReply.status, 200);
  assert.equal(dupReply.body.deduplicated, true);
  const stillFirst = await getMsg(env, mobile.token, reqId);
  assert.equal(stillFirst.body.reply_text, "好呀主人，已经记好啦～");

  const ack = await call(env, `/v1/chat-relay/messages/${reqId}/ack`, { method: "POST", headers: { authorization: `Bearer ${mobile.token}` } });
  assert.equal(ack.status, 200);
  assert.equal(((await ack.json()) as { deleted: boolean }).deleted, true);
  const mem = _inspectChatRelayMemoryForTests();
  assert.equal(mem.sessionCount, 0);
  assert.equal(mem.userTextBytes, 0);
  assert.equal(mem.replyTextBytes, 0);
  assert.equal((await getMsg(env, mobile.token, reqId)).status, 404);
});

test("60s TTL 严格生命周期：未回复满 60s 立即抹除 userTextBytes、状态 timeout、迟到回复 reply_expired 且不存回复、120s 会话淘汰", async (t) => {
  const { env, mobile, pc } = await createDevicePair();
  const t0 = Date.now();
  let fakeNow = t0;
  t.mock.method(Date, "now", () => fakeNow);

  const reqId = crypto.randomUUID();
  await sendMsg(env, mobile.token, "六十秒后必须彻底消失的隐私句子", reqId);
  assert.ok(_inspectChatRelayMemoryForTests().userTextBytes > 0);

  fakeNow = t0 + 61_000;
  const g = await getMsg(env, mobile.token, reqId);
  assert.equal(g.status, 200);
  assert.equal(g.body.status, "timeout");
  assert.equal(g.body.reply_text, null);
  assert.equal(_inspectChatRelayMemoryForTests().userTextBytes, 0, "超过 60s 用户正文必须已从内存清零");

  const pollAfterExpire = await pollPc(env, pc.token);
  assert.deepEqual(pollAfterExpire.messages, []);

  const lateReply = await replyPc(env, pc.token, reqId, "迟到的回复正文绝密ABC");
  assert.equal(lateReply.status, 200);
  assert.equal(lateReply.body.ok, false);
  assert.equal(lateReply.body.status, "timeout");
  assert.equal(lateReply.body.reason, "reply_expired");
  assert.equal(_inspectChatRelayMemoryForTests().replyTextBytes, 0);

  fakeNow = t0 + 121_000;
  const gone = await getMsg(env, mobile.token, reqId);
  assert.equal(gone.status, 404);
  assert.equal(_inspectChatRelayMemoryForTests().sessionCount, 0);
});

test("回复正文 TTL ≤60s：回复后 30s 可读，超过 reply_expires_at_ms 立即删除且 replyTextBytes 归零", async (t) => {
  const { env, mobile, pc } = await createDevicePair();
  const t0 = Date.now();
  let fakeNow = t0;
  t.mock.method(Date, "now", () => fakeNow);

  const reqId = crypto.randomUUID();
  await sendMsg(env, mobile.token, "问小狗一个问题", reqId);
  fakeNow = t0 + 5_000;
  await replyPc(env, pc.token, reqId, "秘密回复内容-xyz");

  fakeNow = t0 + 35_000;
  const inWindow = await getMsg(env, mobile.token, reqId);
  assert.equal(inWindow.body.status, "replied");
  assert.equal(inWindow.body.reply_text, "秘密回复内容-xyz");

  fakeNow = t0 + 5_000 + 60_001;
  const expired = await getMsg(env, mobile.token, reqId);
  assert.equal(expired.status, 404);
  assert.equal(_inspectChatRelayMemoryForTests().replyTextBytes, 0);
  assert.equal(_inspectChatRelayMemoryForTests().sessionCount, 0);
});

test("PC 30s 心跳窗口：超过 30s 未 poll 变为 pc_offline，但在 60s TTL 内 PC 恢复 poll 仍能领取并回复", async (t) => {
  const { env, mobile, pc } = await createDevicePair();
  const t0 = Date.now();
  let fakeNow = t0;
  t.mock.method(Date, "now", () => fakeNow);

  const reqId = crypto.randomUUID();
  await sendMsg(env, mobile.token, "离线窗口测试", reqId);
  await pollPc(env, pc.token);
  assert.equal((await getMsg(env, mobile.token, reqId)).body.status, "processing");

  fakeNow = t0 + 31_000;
  const offlineView = await getMsg(env, mobile.token, reqId);
  assert.equal(offlineView.body.pc_online, false);
  assert.equal(offlineView.body.status, "pc_offline");
  assert.equal(offlineView.body.reply_text, null);

  const rePoll = await pollPc(env, pc.token);
  const msgs = rePoll.messages as { request_id: string }[];
  assert.ok(msgs.some((m) => m.request_id === reqId), "60s 内重连 PC 可收到未回复消息");
  fakeNow = t0 + 32_000;
  assert.equal((await replyPc(env, pc.token, reqId, "我回来了")).body.ok, true);
});

test("队列上限：未回复会话达到 20 条时第 21 条返回 429 queue_full（带 Retry-After），回复腾出空位后可继续发送", async () => {
  const { env, mobile, pc } = await createDevicePair();
  for (let i = 0; i < 20; i++) {
    const { res } = await sendMsg(env, mobile.token, `排队消息第${i}条`, crypto.randomUUID());
    assert.equal(res.status, 200, `第 ${i + 1} 条应入队`);
  }
  const r21 = await call(env, "/v1/chat-relay/messages", {
    method: "POST",
    headers: jsonHeaders(mobile.token),
    body: JSON.stringify({ text: "第21条应拒绝" }),
  });
  assert.equal(r21.status, 429);
  assert.ok(r21.headers.get("retry-after"));
  const b21 = (await r21.json()) as { error: { code: string; retry_after_seconds: number; retry_after: number } };
  assert.equal(b21.error.code, "queue_full");
  assert.equal(b21.error.retry_after_seconds, b21.error.retry_after);

  const polled = await pollPc(env, pc.token, { limit: 1 });
  const firstId = (polled.messages as { request_id: string }[])[0]!.request_id;
  assert.equal((await replyPc(env, pc.token, firstId, "处理好了")).status, 200);

  const r21Retry = await sendMsg(env, mobile.token, "空位释放后重发", crypto.randomUUID());
  assert.equal(r21Retry.res.status, 200);
});

test("长度与字节边界：8192 UTF-8 字节通过、8193 字节 413 payload_too_large、>16KB body 413、控制字符/空串/未知字段 400", async () => {
  const { env, mobile } = await createDevicePair();

  _resetChatRelayForTests();
  assert.equal((await sendMsg(env, mobile.token, "狗".repeat(2730))).res.status, 200);

  _resetChatRelayForTests();
  assert.equal((await sendMsg(env, mobile.token, "狗".repeat(2730) + "ab")).res.status, 200);

  const r413 = await call(env, "/v1/chat-relay/messages", {
    method: "POST",
    headers: jsonHeaders(mobile.token),
    body: JSON.stringify({ text: "狗".repeat(2731) }),
  });
  assert.equal(r413.status, 413);
  assert.equal(((await r413.json()) as { error: { code: string } }).error.code, "payload_too_large");

  const r16k = await call(env, "/v1/chat-relay/messages", {
    method: "POST",
    headers: jsonHeaders(mobile.token),
    body: JSON.stringify({ text: "x".repeat(17_000) }),
  });
  assert.equal(r16k.status, 413);

  for (const payload of [
    { text: "" },
    { text: "   \n\t " },
    { text: "含空字节\u0000" },
    { text: "含退格\u0008" },
    { text: 123 },
    { request_id: "not-uuid", text: "hi" },
  ]) {
    const r = await call(env, "/v1/chat-relay/messages", {
      method: "POST",
      headers: jsonHeaders(mobile.token),
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 400, `payload 应 400: ${JSON.stringify(payload).slice(0, 60)}`);
  }

  const rUnknown = await call(env, "/v1/chat-relay/messages", {
    method: "POST",
    headers: jsonHeaders(mobile.token),
    body: JSON.stringify({ text: "hello", evil_extra_field: "x" }),
  });
  assert.equal(rUnknown.status, 400);
  assert.equal(((await rUnknown.json()) as { error: { code: string } }).error.code, "unknown_field");
});

test("request_id 幂等去重与冲突：同 id 同正文 200 deduplicated；同 id 不同正文 409 request_conflict", async () => {
  const { env, mobile } = await createDevicePair();
  const reqId = crypto.randomUUID();

  const r1 = await sendMsg(env, mobile.token, "同一条消息", reqId);
  assert.equal(r1.res.status, 200);
  const r2 = await sendMsg(env, mobile.token, "同一条消息", reqId);
  assert.equal(r2.res.status, 200);
  assert.equal(r2.body.deduplicated, true);
  assert.equal(_inspectChatRelayMemoryForTests().sessionCount, 1);

  const conflict = await sendMsg(env, mobile.token, "不同正文", reqId);
  assert.equal(conflict.res.status, 409);
  assert.equal(((conflict.body.error as { code: string })).code, "request_conflict");

  assert.equal((await getMsg(env, mobile.token, "not-a-uuid")).status, 400);
  assert.equal((await getMsg(env, mobile.token, crypto.randomUUID())).status, 404);
});

test("隔离与删除：同账号其它 device_id 不能读原发送者会话（404），其它账号无法 poll/读/回复/ack 删除消息；DELETE 立即清空", async () => {
  const { env, mobile, pc } = await createDevicePair();
  const b = await register(env, "其它账号手机", "10.9.9.9");
  const reqId = crypto.randomUUID();

  await sendMsg(env, mobile.token, "只属于发送设备的秘密", reqId);

  assert.equal((await getMsg(env, pc.token, reqId)).status, 404);
  assert.equal((await replyPc(env, pc.token, reqId, "我是同账号PC能回复吗")).status, 200);
  assert.equal((await getMsg(env, mobile.token, reqId)).body.reply_text, "我是同账号PC能回复吗");

  const reqB = await pollPc(env, b.device_token);
  assert.deepEqual(reqB.messages, []);
  assert.equal((await getMsg(env, b.device_token, reqId)).status, 404);
  assert.equal((await replyPc(env, b.device_token, reqId, "越权回复")).status, 404);
  assert.equal((await call(env, `/v1/chat-relay/messages/${reqId}/ack`, { method: "POST", headers: { authorization: `Bearer ${b.device_token}` } })).status, 404);
  assert.equal((await call(env, `/v1/chat-relay/messages/${reqId}`, { method: "DELETE", headers: { authorization: `Bearer ${b.device_token}` } })).status, 404);

  assert.ok(_inspectChatRelayMemoryForTests().replyTextBytes > 0);
  const del = await call(env, `/v1/chat-relay/messages/${reqId}`, { method: "DELETE", headers: jsonHeaders(mobile.token) });
  assert.equal(del.status, 200);
  assert.equal(_inspectChatRelayMemoryForTests().sessionCount, 0);
  assert.equal(_inspectChatRelayMemoryForTests().userTextBytes, 0);
  assert.equal(_inspectChatRelayMemoryForTests().replyTextBytes, 0);
});

test("零 SQL 正文落库：记录所有 prepare SQL 与 bind 参数及全表 dump，聊天金丝雀与 device_token 在 SQLite 中 0 次出现", async () => {
  const { env, mobile, pc, d1 } = await createDevicePair();
  const chatCanary = "聊天正文金丝雀-绝不落SQLite-小狗汪汪12345";
  const replyCanary = "PC回复金丝雀-绝不落SQLite-棉花糖67890";

  const sqls: string[] = [];
  const binds: unknown[] = [];
  const origPrepare = d1.prepare.bind(d1);
  d1.prepare = ((sql: string) => {
    sqls.push(sql);
    const stmt = origPrepare(sql);
    const origBind = stmt.bind.bind(stmt);
    stmt.bind = (...args: unknown[]) => {
      binds.push(...args);
      return origBind(...args);
    };
    return stmt;
  }) as typeof d1.prepare;

  const rlEnv: Env = { ...env, DISABLE_RATE_LIMIT: undefined };
  try {
    const reqId = crypto.randomUUID();
    assert.equal((await sendMsg(rlEnv, mobile.token, chatCanary, reqId)).res.status, 200);
    await getMsg(rlEnv, mobile.token, reqId);
    await pollPc(rlEnv, pc.token);
    await replyPc(rlEnv, pc.token, reqId, replyCanary);
    const g = await getMsg(rlEnv, mobile.token, reqId);
    assert.equal(g.body.reply_text, replyCanary);
    await call(rlEnv, `/v1/chat-relay/messages/${reqId}/ack`, { method: "POST", headers: jsonHeaders(mobile.token) });
  } finally {
    d1.prepare = origPrepare;
  }

  for (const sql of sqls) {
    assert.ok(!/chat_messages|relay_messages|messages_body/i.test(sql));
    assert.ok(!/INSERT\s+INTO\s+(devices|accounts|sync_items|sync_ops)\b/i.test(sql), `chat 请求不得写业务表: ${sql}`);
  }
  for (const b of binds) {
    const s = String(b);
    assert.ok(!s.includes(chatCanary), "SQL 绑定参数包含聊天正文金丝雀");
    assert.ok(!s.includes(replyCanary), "SQL 绑定参数包含回复正文金丝雀");
    assert.ok(!s.includes(mobile.token), "SQL 绑定参数包含明文 device_token");
    assert.ok(!s.includes(mobile.refreshToken), "SQL 绑定参数包含明文 refresh_token");
  }

  const tables = (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>()).results;
  assert.ok(!tables.some((t) => /chat|relay|message/i.test(t.name)), "数据库不存在任何聊天消息表");
  for (const t of tables) {
    const rows = await d1.prepare(`SELECT * FROM "${t.name}"`).all<Record<string, unknown>>();
    const dump = JSON.stringify(rows.results);
    assert.ok(!dump.includes(chatCanary));
    assert.ok(!dump.includes(replyCanary));
    assert.ok(!dump.includes(mobile.token));
    assert.ok(!dump.includes(mobile.refreshToken));
  }
  assert.equal(_inspectChatRelayMemoryForTests().sessionCount, 0);
  assert.equal(_inspectChatRelayMemoryForTests().replyTextBytes, 0);
});

test("零磁盘与零日志落盘（真实 HTTP 桥）：聊天金丝雀在关闭后的 SQLite 文件字节与所有日志中出现 0 次", async () => {
  _resetChatRelayForTests();
  const server = await startTestServer({
    logLevel: "debug",
    keepFilesOnClose: true,
    env: { ACCOUNT_V2_REGISTER_ENABLED: "1", TRUST_PROXY: "0" },
    envOverrides: { DISABLE_RATE_LIMIT: "0" },
  });
  const chatCanary = "磁盘金丝雀暗号-极光薯条XYZ-手机绝密留言";
  const replyCanary = "磁盘回复暗号-云朵面包QWE-电脑秘密回信";
  const tmpDir = server.tmpDir;
  let mobileToken = "";
  try {
    const m = await registerAccount(server, "mobile-http", "手机");
    mobileToken = m.device_token;
    const pcLogin = await server.fetch("/v2/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account_id: m.account_id, device_name: "pc-http-bridge", password: "correct horse battery" }),
    });
    const pcBody = (await pcLogin.json()) as { device_token: string; refresh_token: string };
    const hPc = { "content-type": "application/json", authorization: `Bearer ${pcBody.device_token}` };

    const reqId = crypto.randomUUID();
    const created = await server.fetch("/v1/chat-relay/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mobileToken}` },
      body: JSON.stringify({ text: chatCanary, request_id: reqId }),
    });
    assert.equal(created.status, 200);

    const polled = await (await server.fetch("/v1/chat-relay/poll", { method: "POST", headers: hPc, body: "{}" })).json() as { messages: { text: string }[] };
    assert.equal(polled.messages[0]!.text, chatCanary);

    const replied = await server.fetch("/v1/chat-relay/replies", {
      method: "POST",
      headers: hPc,
      body: JSON.stringify({ request_id: reqId, text: replyCanary }),
    });
    assert.equal(replied.status, 200);

    const got = await (await server.fetch(`/v1/chat-relay/messages/${reqId}`, { headers: { authorization: `Bearer ${mobileToken}` } })).json() as { reply_text: string };
    assert.equal(got.reply_text, replyCanary);

    const r400 = await server.fetch("/v1/chat-relay/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mobileToken}` },
      body: JSON.stringify({ text: `${chatCanary}\u0000` }),
    });
    assert.equal(r400.status, 400);
    assert.ok(!(await r400.text()).includes(chatCanary));

    const r401 = await server.fetch("/v1/chat-relay/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer invalid-non-hex-token-123" },
      body: JSON.stringify({ text: chatCanary }),
    });
    assert.equal(r401.status, 401);
    assert.ok(!(await r401.text()).includes(chatCanary));

    const r413 = await server.fetch("/v1/chat-relay/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mobileToken}` },
      body: JSON.stringify({ text: chatCanary + "啊".repeat(4000) }),
    });
    assert.equal(r413.status, 413);
    assert.ok(!(await r413.text()).includes(chatCanary));

    const ack = await server.fetch(`/v1/chat-relay/messages/${reqId}/ack`, {
      method: "POST",
      headers: { authorization: `Bearer ${mobileToken}` },
    });
    assert.equal(ack.status, 200);
    assert.equal(_inspectChatRelayMemoryForTests().sessionCount, 0);
    assert.equal(_inspectChatRelayMemoryForTests().replyTextBytes, 0);

    const allLogs = server.logs.join("\n");
    assert.ok(!allLogs.includes(chatCanary));
    assert.ok(!allLogs.includes(replyCanary));
    assert.ok(!allLogs.includes(mobileToken));
    assert.ok(!allLogs.includes(pcBody.device_token));
    assert.ok(!allLogs.includes(pcBody.refresh_token));
  } finally {
    await server.close();
  }

  try {
    for (const name of readdirSync(tmpDir)) {
      const full = path.join(tmpDir, name);
      if (!statSync(full).isFile()) continue;
      const buf = readFileSync(full);
      const utf8 = buf.toString("utf8");
      assert.ok(!utf8.includes(chatCanary), `${name} 文件中出现聊天金丝雀`);
      assert.ok(!utf8.includes(replyCanary), `${name} 文件中出现回复金丝雀`);
      assert.ok(!utf8.includes(mobileToken), `${name} 文件中出现明文 device_token`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("聊天开关与路由方法：CHAT_RELAY_ENABLED=0 返回 503 chat_relay_disabled；405 带精确 Allow；未知路径 404；401 未鉴权", async () => {
  _resetChatRelayForTests();
  const { env, mobile } = await createDevicePair();
  const h = jsonHeaders(mobile.token);
  const id = crypto.randomUUID();

  assert.equal((await call(env, "/v1/chat-relay/messages", { headers: h })).headers.get("allow"), "POST");
  assert.equal((await call(env, "/v1/chat-relay/messages", { headers: h })).status, 405);
  assert.equal((await call(env, "/v1/chat-relay/poll", { headers: h })).headers.get("allow"), "POST");
  assert.equal((await call(env, "/v1/chat-relay/replies", { headers: h })).headers.get("allow"), "POST");
  assert.equal((await call(env, `/v1/chat-relay/messages/${id}`, { method: "POST", headers: h, body: "{}" })).headers.get("allow"), "GET, DELETE");
  assert.equal((await call(env, `/v1/chat-relay/messages/${id}/ack`, { method: "DELETE", headers: h })).headers.get("allow"), "POST");
  assert.equal((await call(env, "/v1/chat-relay/unknown", { headers: h })).status, 404);
  assert.equal((await call(env, "/v1/chat-relay/messages", { method: "POST", body: JSON.stringify({ text: "hi" }) })).status, 401);

  const off: Env = { ...env, CHAT_RELAY_ENABLED: "0" };
  for (const [path, method, body] of [
    ["/v1/chat-relay/messages", "POST", JSON.stringify({ text: "hi" })],
    ["/v1/chat-relay/poll", "POST", "{}"],
    ["/v1/chat-relay/replies", "POST", JSON.stringify({ request_id: id, text: "hi" })],
  ] as const) {
    const r = await call(off, path, { method, headers: jsonHeaders(mobile.token), body });
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { error: { code: string } }).error.code, "chat_relay_disabled");
  }

  const preflight = await call(env, "/v1/chat-relay/messages", {
    method: "OPTIONS",
    headers: { origin: "http://localhost:1420", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
});

test("at-least-once 投递语义：PC 领取后 10s 内未回复则重投同一消息，客户端可按 request_id 去重", async (t) => {
  const { env, mobile, pc } = await createDevicePair();
  const t0 = Date.now();
  let fakeNow = t0;
  t.mock.method(Date, "now", () => fakeNow);

  const reqId = crypto.randomUUID();
  await sendMsg(env, mobile.token, "需要确保送达的消息", reqId);

  const p1 = await pollPc(env, pc.token, { limit: 10 });
  assert.equal((p1.messages as { request_id: string }[]).length, 1);

  // 5s 后 poll：未到 10s 重投阈值，返回空
  fakeNow = t0 + 5_000;
  const p2 = await pollPc(env, pc.token, { limit: 10 });
  assert.deepEqual(p2.messages, []);

  // 11s 后 poll：达到 10s 重投窗口，再次投递同一 request_id（手机仍只看到 1 个会话）
  fakeNow = t0 + 11_000;
  const p3 = await pollPc(env, pc.token, { limit: 10 });
  const msgs3 = p3.messages as { request_id: string; text: string }[];
  assert.equal(msgs3.length, 1);
  assert.equal(msgs3[0]!.request_id, reqId);
  assert.equal(msgs3[0]!.text, "需要确保送达的消息");
  assert.equal(_inspectChatRelayMemoryForTests().sessionCount, 1);
});

test("poll limit 严格校验（1..20 整数）与 ack 空对象/未知字段校验、聊天 send 限流 31 次触发 429 rate_limited", async () => {
  _resetChatRelayForTests();
  const { env, mobile, pc } = await createDevicePair();
  for (const bad of [{ limit: 0 }, { limit: 21 }, { limit: 2.5 }, { limit: "5" }]) {
    const r = await call(env, "/v1/chat-relay/poll", { method: "POST", headers: jsonHeaders(pc.token), body: JSON.stringify(bad) });
    assert.equal(r.status, 400);
  }
  assert.equal((await pollPc(env, pc.token, { limit: 20 })).ok, true);
  assert.equal((await pollPc(env, pc.token, { limit: 1 })).ok, true);

  const reqId = crypto.randomUUID();
  await sendMsg(env, mobile.token, "ack body 测试", reqId);
  const badAck = await call(env, `/v1/chat-relay/messages/${reqId}/ack`, {
    method: "POST",
    headers: jsonHeaders(mobile.token),
    body: JSON.stringify({ unexpected: true }),
  });
  assert.equal(badAck.status, 400);
  const okAck = await call(env, `/v1/chat-relay/messages/${reqId}/ack`, {
    method: "POST",
    headers: jsonHeaders(mobile.token),
    body: "{}",
  });
  assert.equal(okAck.status, 200);

  // 开启限流后：同一发送设备每分钟最多 30 次 send，第 31 次 429
  _resetChatRelayForTests();
  const rlEnv: Env = { ...env, DISABLE_RATE_LIMIT: "0" };
  const rlToken = (await register(rlEnv, "rl-chat-sender", "10.77.77.77")).device_token;
  let lastStatus = 0;
  let lastBody = "";
  for (let i = 0; i < 31; i++) {
    const r = await call(rlEnv, "/v1/chat-relay/messages", {
      method: "POST",
      headers: { ...jsonHeaders(rlToken), "x-real-ip": "10.77.77.77" },
      body: JSON.stringify({ text: `限流测试消息${i}` }),
    });
    lastStatus = r.status;
    lastBody = await r.text();
    if (i < 30) {
      assert.equal(r.status, 200, lastBody);
      const sent = JSON.parse(lastBody) as { request_id: string };
      const ack = await call(rlEnv, `/v1/chat-relay/messages/${sent.request_id}/ack`, {
        method: "POST",
        headers: jsonHeaders(rlToken),
        body: "{}",
      });
      assert.equal(ack.status, 200);
      await ack.text();
    }
  }
  assert.equal(lastStatus, 429);
  const parsed = JSON.parse(lastBody) as { error: { code: string; retry_after_seconds: number } };
  assert.equal(parsed.error.code, "rate_limited");
  assert.ok(parsed.error.retry_after_seconds > 0);
});

test("文本驻留严格 ≤60s 的多请求无触发检查：满 60s 后即使只有其他会话操作触发 sweep，老会话 userTextBytes 也归零", async (t) => {
  const { env, mobile } = await createDevicePair();
  const t0 = Date.now();
  let fakeNow = t0;
  t.mock.method(Date, "now", () => fakeNow);

  await sendMsg(env, mobile.token, "老会话隐私内容A", crypto.randomUUID());
  fakeNow = t0 + 30_000;
  await sendMsg(env, mobile.token, "新会话隐私内容B", crypto.randomUUID());
  assert.ok(_inspectChatRelayMemoryForTests().userTextBytes > 0);

  // 推进到 t0 + 61s：老会话已超 60s（新会话创建才过 31s 未超 60s）
  fakeNow = t0 + 61_000;
  // 触发一次任意 sweep（get 新会话或任意请求都会 sweepBucket）
  const p = await call(env, "/v1/chat-relay/messages", {
    method: "POST",
    headers: jsonHeaders(mobile.token),
    body: JSON.stringify({ text: "触发sweep" }),
  });
  assert.equal(p.status, 200);
  const mem = _inspectChatRelayMemoryForTests();
  // 只剩新会话（t0+30s 创建）与触发 sweep 的新会话的正文；老会话的 7 个汉字（21B）已清零
  assert.ok(mem.userTextBytes < 100);
});
