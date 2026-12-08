import test from "node:test";
import assert from "node:assert/strict";

import { IpGate } from "../server/ip-gate.ts";

test("单 IP 总请求 120 次/分钟：第 121 次 429 + Retry-After 60", () => {
  let now = 0;
  const gate = new IpGate({ now: () => now });
  for (let index = 0; index < 120; index += 1) {
    const decision = gate.checkRequest("1.2.3.4", "/v1/relations");
    assert.equal(decision.ok, true, `第 ${index + 1} 次`);
  }
  const rejected = gate.checkRequest("1.2.3.4", "/v1/relations");
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.equal(rejected.status, 429);
  assert.equal(rejected.reason, "ip_rate_limited");
  assert.equal(rejected.retryAfterSeconds, 60);

  now = 60_000;
  assert.equal(gate.checkRequest("1.2.3.4", "/v1/relations").ok, true);
});

test("认证失败 30 次/分钟：下一请求 429 + Retry-After 300", () => {
  let now = 0;
  const gate = new IpGate({ now: () => now });
  for (let index = 0; index < 30; index += 1) {
    assert.equal(gate.checkRequest("5.6.7.8", "/v1/relations").ok, true);
    gate.noteResponse("5.6.7.8", "/v1/relations", 401);
  }
  const rejected = gate.checkRequest("5.6.7.8", "/v1/relations");
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.equal(rejected.status, 429);
  assert.equal(rejected.reason, "ip_auth_failed");
  assert.equal(rejected.retryAfterSeconds, 300);
});

test("IP Map 有界：超过 maxTrackedIps 按 LRU 淘汰", () => {
  let now = 0;
  const gate = new IpGate({ now: () => now, maxTrackedIps: 3 });
  for (const ip of ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4"]) {
    gate.checkRequest(ip, "/v1/relations");
  }
  assert.equal(gate.size, 3);
  assert.equal(gate.evictedCount, 1);
});

test("全局注册失败 100 次/小时：注册入口熔断 10 分钟", () => {
  let now = 0;
  let opened = 0;
  const gate = new IpGate({
    now: () => now,
    registerFailureLimit: 100,
    registerBreakerMs: 600_000,
    onRegisterCircuitOpen: () => {
      opened += 1;
    },
  });
  for (let index = 0; index < 100; index += 1) {
    gate.checkRequest("9.9.9.9", "/v1/auth/register");
    gate.noteResponse("9.9.9.9", "/v1/auth/register", 403);
  }
  assert.equal(gate.registerCircuitOpen(), true);
  assert.equal(opened, 1);

  const rejected = gate.checkRequest("8.8.8.8", "/v1/auth/register");
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.equal(rejected.status, 503);
  assert.equal(rejected.reason, "register_circuit_open");
  assert.ok(rejected.retryAfterSeconds > 590);

  // 熔断只打注册入口，其它端点照常。
  assert.equal(gate.checkRequest("8.8.8.8", "/v1/relations").ok, true);

  now += 600_001;
  assert.equal(gate.registerCircuitOpen(), false);
  gate.sweep();
  assert.equal(gate.registerCircuitOpen(), false);

  // 一小时内第 101 次失败会再次熔断。
  gate.checkRequest("7.7.7.7", "/v1/auth/register");
  gate.noteResponse("7.7.7.7", "/v1/auth/register", 403);
  assert.equal(gate.registerCircuitOpen(), true);
  assert.equal(opened, 2);
});

test("sweep 清理 10 分钟无访问的 IP，避免公网扫描撑爆内存", () => {
  let now = 0;
  const gate = new IpGate({ now: () => now, maxTrackedIps: 100 });
  for (const ip of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) {
    gate.checkRequest(ip, "/v1/health");
  }
  assert.equal(gate.size, 3);
  now += 11 * 60_000;
  gate.sweep();
  assert.equal(gate.size, 0);
});
