/**
 * P1-6 回归：`/readyz` 写锁探针 3 秒 TTL 缓存 + 非回环限流 + 回环轻量放行。
 *
 * 覆盖：
 *   - `readyProbe()` 成功结果 3 秒内复用、失败结果立刻可见且不缓存；
 *   - 连续 `/readyz` 只触发一次真实写锁探针；
 *   - 回环请求保持完整字段、不写入 IpGate；
 *   - 非回环请求走 IpGate，超限 429 + Retry-After，响应只保留 `{ ok, db }`。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { isLoopbackClientIp } from "../server/http-bridge.ts";
import { READY_PROBE_TTL_MS, SqliteD1 } from "../server/sqlite-d1.ts";
import { MIGRATIONS_DIR, readJson, startTestServer } from "./support/server-harness.ts";

interface ReadyBody {
  ok: boolean;
  service: string;
  environment: string;
  db: string;
  user_version: number;
  uptime_seconds: number;
  server_time_utc: string;
}

test("readyProbe 成功结果缓存 3 秒；失败结果不缓存", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "maltese-readyz-"));
  let now = 1_000_000;
  const db = new SqliteD1(path.join(dir, "relation.sqlite"), {
    readyProbeTtlMs: READY_PROBE_TTL_MS,
    now: () => now,
  });
  db.migrate(MIGRATIONS_DIR);
  try {
    assert.equal(READY_PROBE_TTL_MS, 3_000);
    assert.deepEqual(db.readyProbeStats, { executions: 0, cacheHits: 0 });

    assert.equal(db.readyProbe().ok, true);
    assert.deepEqual(db.readyProbeStats, { executions: 1, cacheHits: 0 });

    now += 2_900;
    assert.equal(db.readyProbe().ok, true);
    assert.equal(db.readyProbe().ok, true);
    assert.deepEqual(db.readyProbeStats, { executions: 1, cacheHits: 2 });

    now += 200; // 累计 3_100ms，超过 3 秒 TTL
    assert.equal(db.readyProbe().ok, true);
    assert.deepEqual(db.readyProbeStats, { executions: 2, cacheHits: 2 });

    // 探针失败（连接已在事务里，BEGIN IMMEDIATE 必然失败）必须立刻可见且清缓存。
    now += 3_000; // 越过 TTL，确保不会先命中上面的成功缓存
    db.db.exec("BEGIN IMMEDIATE;");
    const failed = db.readyProbe();
    db.db.exec("ROLLBACK;");
    assert.equal(failed.ok, false);
    assert.deepEqual(db.readyProbeStats, { executions: 3, cacheHits: 2 });

    // 同一时钟点紧接着重试：失败已清缓存，必须真实再执行一次而不是复用旧结果。
    assert.equal(db.readyProbe().ok, true);
    assert.deepEqual(db.readyProbeStats, { executions: 4, cacheHits: 2 });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/readyz 连续请求命中 TTL：只触发一次写锁探针", async (t) => {
  const server = await startTestServer({ envOverrides: { DISABLE_RATE_LIMIT: "1" } });
  t.after(() => server.close());

  assert.deepEqual(server.db.readyProbeStats, { executions: 0, cacheHits: 0 });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await server.fetch("/readyz");
    assert.equal(response.status, 200);
    assert.equal((await readJson<ReadyBody>(response)).ok, true);
  }
  assert.deepEqual(
    server.db.readyProbeStats,
    { executions: 1, cacheHits: 4 },
    "3 秒窗口内 5 次 /readyz 只应运行 1 次 BEGIN IMMEDIATE 探针",
  );
});

test("回环 /readyz 保持完整字段，且不占用 IP 闸门额度", async (t) => {
  // 每 IP 每分钟只给 2 次：若回环探针被误纳入闸门，第 3 次就是 429。
  const server = await startTestServer({ gateOptions: { maxRequestsPerMinutePerIp: 2 } });
  t.after(() => server.close());

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await server.fetch("/readyz");
    assert.equal(response.status, 200);
    const body = await readJson<ReadyBody>(response);
    assert.equal(body.ok, true);
    assert.equal(body.db, "ok");
    assert.equal(body.service, "maltese-relation-worker");
    assert.equal(body.environment, "test");
    assert.equal(body.user_version, 1);
    assert.equal(typeof body.uptime_seconds, "number");
    assert.match(body.server_time_utc, /^\d{4}-\d{2}-\d{2}T/);
  }
  assert.equal(server.gate.size, 0, "回环探针不应写入 IP 闸门状态");
});

test("非回环 /readyz 走 IpGate：超限 429 + Retry-After，且只返回 { ok, db }", async (t) => {
  const server = await startTestServer({
    env: { TRUST_PROXY: "1" },
    envOverrides: { DISABLE_RATE_LIMIT: "1" },
    gateOptions: { maxRequestsPerMinutePerIp: 3 },
  });
  t.after(() => server.close());

  const external = { "x-forwarded-for": "203.0.113.9" };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await server.fetch("/readyz", { headers: external });
    assert.equal(response.status, 200);
    const body = await readJson<Record<string, unknown>>(response);
    assert.deepEqual(Object.keys(body).sort(), ["db", "ok"], "公网 /readyz 不应暴露内部字段");
    assert.equal(body["ok"], true);
    assert.equal(body["db"], "ok");
  }

  const blocked = await server.fetch("/readyz", { headers: external });
  assert.equal(blocked.status, 429);
  const retryAfter = blocked.headers.get("retry-after");
  assert.ok(retryAfter && Number(retryAfter) > 0, "429 必须带 Retry-After");
  const error = await readJson<{ error: { code: string; retry_after_seconds: number } }>(blocked);
  assert.equal(error.error.code, "rate_limited");
  assert.ok(error.error.retry_after_seconds > 0);

  // 限流按 IP 分桶：另一个公网来源不受影响。
  const other = await server.fetch("/readyz", {
    headers: { "x-forwarded-for": "203.0.113.10" },
  });
  assert.equal(other.status, 200);
  const otherBody = await readJson<Record<string, unknown>>(other);
  assert.deepEqual(Object.keys(otherBody).sort(), ["db", "ok"]);
  assert.ok(server.gate.size >= 2, "非回环探针应写入 IP 闸门状态");
});

test("isLoopbackClientIp：只把 127.0.0.0/8、::1 与 local 视为本机", () => {
  for (const ip of ["127.0.0.1", "127.0.0.2", "::1", "local"]) {
    assert.equal(isLoopbackClientIp(ip), true, `${ip} 应视为回环`);
  }
  for (const ip of ["203.0.113.9", "::ffff:203.0.113.9", "10.0.0.1", "192.168.1.5"]) {
    assert.equal(isLoopbackClientIp(ip), false, `${ip} 不应视为回环`);
  }
});
