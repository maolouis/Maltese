import test from "node:test";
import assert from "node:assert/strict";

import {
  FREE_TIER,
  MAX_ACCOUNTS,
  PRESENCE_POLL_SECONDS,
  estimateDailyBudget,
} from "../src/contracts.ts";
import {
  CONNECTION_POLICY,
  STUN_SERVERS,
  TRANSPORT_POLICY,
  decideTransport,
  reduceTransportState,
  stunIceServers,
} from "../src/policy.ts";

test("2.0.9 配额：20 账号 / 60s ≈ 2.88 万次轮询、5.76 万请求、2.88 万 D1 写，且落在免费层", () => {
  const budget = estimateDailyBudget(20);
  assert.equal(MAX_ACCOUNTS, 20);
  assert.equal(PRESENCE_POLL_SECONDS, 60);
  assert.equal(budget.pollsPerDay, 28_800);
  assert.equal(budget.requestsPerDay, 57_600);
  assert.equal(budget.d1WritesPerDay, 28_800);
  assert.equal(budget.requestsRatioOfFreeTier, 0.576);
  assert.equal(budget.writesRatioOfFreeTier, 0.288);
  assert.equal(budget.fitsFreeTier, true);
});

test("免费层上限：40 账号会击穿 10 万 req/天，预算函数必须报警", () => {
  const budget = estimateDailyBudget(40);
  assert.equal(budget.requestsPerDay, 115_200);
  assert.ok(budget.requestsPerDay > FREE_TIER.requestsPerDay);
  assert.equal(budget.fitsFreeTier, false);
});

test("默认参数等于 MAX_ACCOUNTS", () => {
  assert.deepEqual(estimateDailyBudget(), estimateDailyBudget(MAX_ACCOUNTS));
});

test("传输策略常量：P2P 优先、8s 回退、不买 TURN、保留仅中转开关", () => {
  assert.equal(TRANSPORT_POLICY.mode, "p2p-first");
  assert.equal(TRANSPORT_POLICY.relayFallbackMs, 8_000);
  assert.equal(TRANSPORT_POLICY.paidTurn, false);
  assert.equal(TRANSPORT_POLICY.relayOnlyToggle, true);
  assert.equal(TRANSPORT_POLICY.ipDisclosureOnFirstEnable, true);
  assert.equal(TRANSPORT_POLICY.relayTransport, "workers-http-relay");
  assert.equal(TRANSPORT_POLICY.presencePollSeconds, 60);
});

test("连接时序常量与文档 §3.3 一致", () => {
  assert.deepEqual({ ...CONNECTION_POLICY }, {
    iceTimeoutMs: 8_000,
    signalPollMs: 1_000,
    p2pHeartbeatMs: 10_000,
    missedHeartbeatsBeforeReconnect: 3,
    relayPollSeconds: 60,
    relayRetryP2pMs: 300_000,
    offlineAfterSeconds: 90,
  });
});

test("公共 STUN 恰好 3 组，与拍板清单一致", () => {
  assert.deepEqual([...STUN_SERVERS], [
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
    "stun:global.stun.twilio.com:3478",
  ]);
  assert.deepEqual(stunIceServers(), [{ urls: [...STUN_SERVERS] }]);
});

test("回退判定：7999ms 仍等待，8000ms 整点回退 relay", () => {
  const base = { webrtcAvailable: true, relayOnly: false, p2pConnected: false, startedAtMs: 1_000 };
  const before = decideTransport({ ...base, nowMs: 1_000 + 7_999 });
  assert.equal(before.transport, "pending");
  assert.equal(before.reason, "gathering");

  const at = decideTransport({ ...base, nowMs: 1_000 + 8_000 });
  assert.equal(at.transport, "relay");
  assert.equal(at.reason, "stun_timeout_8s");
  assert.equal(at.elapsedMs, 8_000);

  const after = decideTransport({ ...base, nowMs: 1_000 + 8_001 });
  assert.equal(after.transport, "relay");
});

test("回退判定：P2P 已连优先于超时", () => {
  const decision = decideTransport({
    webrtcAvailable: true,
    relayOnly: false,
    p2pConnected: true,
    startedAtMs: 0,
    nowMs: 20_000,
  });
  assert.equal(decision.transport, "p2p");
  assert.equal(decision.reason, "p2p_connected");
});

test("回退判定：WebRTC 不可用立即 relay（0ms）", () => {
  const decision = decideTransport({
    webrtcAvailable: false,
    relayOnly: false,
    p2pConnected: false,
    startedAtMs: 5_000,
    nowMs: 5_000,
  });
  assert.equal(decision.transport, "relay");
  assert.equal(decision.reason, "webrtc_unavailable");
  assert.equal(decision.elapsedMs, 0);
});

test("回退判定：仅中转设置优先于一切", () => {
  const decision = decideTransport({
    webrtcAvailable: true,
    relayOnly: true,
    p2pConnected: true,
    startedAtMs: 0,
    nowMs: 10,
  });
  assert.equal(decision.transport, "relay");
  assert.equal(decision.reason, "relay_only_setting");
});

test("回退判定：可注入阈值（测试专用）", () => {
  const decision = decideTransport({
    webrtcAvailable: true,
    relayOnly: false,
    p2pConnected: false,
    startedAtMs: 0,
    nowMs: 100,
    relayFallbackMs: 100,
  });
  assert.equal(decision.transport, "relay");
});

test("状态机：idle → signaling → connecting → p2p", () => {
  const opened = reduceTransportState("idle", { type: "open_panel" });
  assert.deepEqual(opened, { state: "signaling", reason: "open_panel" });

  const session = reduceTransportState(opened.state, { type: "session_created" });
  assert.equal(session.state, "signaling");

  const answered = reduceTransportState(session.state, { type: "answer_received" });
  assert.deepEqual(answered, { state: "connecting", reason: "answer_received" });

  const open = reduceTransportState(answered.state, { type: "p2p_open" });
  assert.deepEqual(open, { state: "p2p", reason: "p2p_open" });
});

test("状态机：8 秒 ICE 超时从 signaling / connecting 都落到 relay", () => {
  const fromSignaling = reduceTransportState("signaling", { type: "ice_timeout" });
  assert.deepEqual(fromSignaling, { state: "relay", reason: "ice_timeout_8s" });

  const fromConnecting = reduceTransportState("connecting", { type: "ice_timeout" });
  assert.deepEqual(fromConnecting, { state: "relay", reason: "ice_timeout_8s" });
});

test("状态机：p2p 连续 3 次心跳丢失 → reconnecting，重试失败 → relay，5 分钟后 relay_retry 回 signaling", () => {
  const below = reduceTransportState("p2p", { type: "heartbeat_missed", consecutive: 2 });
  assert.equal(below.state, "p2p");
  assert.equal(below.reason, "heartbeat_missed_below_threshold");

  const lost = reduceTransportState("p2p", { type: "heartbeat_missed", consecutive: 3 });
  assert.deepEqual(lost, { state: "reconnecting", reason: "heartbeat_lost_3" });

  const restartOk = reduceTransportState("reconnecting", { type: "p2p_open" });
  assert.deepEqual(restartOk, { state: "p2p", reason: "restart_ice_succeeded" });

  const restartFail = reduceTransportState("reconnecting", { type: "restart_ice_failed" });
  assert.deepEqual(restartFail, { state: "relay", reason: "restart_ice_failed" });

  const retry = reduceTransportState("relay", { type: "relay_retry" });
  assert.deepEqual(retry, { state: "signaling", reason: "relay_retry_5m" });
});

test("状态机：bye 任意状态回 idle；网络离线优先于一切", () => {
  for (const state of ["signaling", "connecting", "p2p", "relay", "reconnecting", "offline"] as const) {
    assert.deepEqual(reduceTransportState(state, { type: "bye" }), { state: "idle", reason: "bye" });
  }
  assert.deepEqual(reduceTransportState("p2p", { type: "network_offline" }), {
    state: "offline",
    reason: "network_offline",
  });
  assert.deepEqual(reduceTransportState("relay", { type: "network_offline" }), {
    state: "offline",
    reason: "network_offline",
  });
  assert.deepEqual(reduceTransportState("offline", { type: "network_online" }), {
    state: "signaling",
    reason: "network_online",
  });
});

test("状态机：仅中转开关从非离线态切 relay，离线态不得被它唤醒", () => {
  assert.deepEqual(reduceTransportState("p2p", { type: "relay_only" }), {
    state: "relay",
    reason: "relay_only_setting",
  });
  assert.deepEqual(reduceTransportState("signaling", { type: "relay_only" }), {
    state: "relay",
    reason: "relay_only_setting",
  });
  assert.deepEqual(reduceTransportState("offline", { type: "relay_only" }), {
    state: "offline",
    reason: "relay_only_but_offline",
  });
});

test("状态机：未定义迁移保持原状态（不抛错、不误跳）", () => {
  assert.deepEqual(reduceTransportState("idle", { type: "p2p_open" }), {
    state: "idle",
    reason: "no_transition:p2p_open",
  });
  assert.deepEqual(reduceTransportState("offline", { type: "open_panel" }), {
    state: "offline",
    reason: "offline_until_network",
  });
});
