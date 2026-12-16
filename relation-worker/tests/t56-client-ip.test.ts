/**
 * T-56 修复轮：IP 维度限流的来源口径（QA P2）。
 *
 * 覆盖：
 *   1. `normalizeClientIp` / `requestIp` 的归一化与兜底（不再产生 `unknown` 共享桶）；
 *   2. Node 自托管默认口径：客户端伪造 `cf-connecting-ip` / `x-real-ip` / `x-forwarded-for`
 *      无法拆出新桶，全部按真实 socket IP 计数；
 *   3. `TRUST_PROXY=1`（可信反代）下两个不同真实 IP 各自独立计数，互不干扰。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { normalizeClientIp, requestIp } from "../src/durable-rate-limit.ts";
import { startTestServer, type TestServer } from "./support/server-harness.ts";

const sha = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function requestWith(headers: Record<string, string>): Request {
  return new Request("http://local/v2/auth/register", { method: "POST", headers });
}

async function badRegister(
  server: TestServer,
  headers: Record<string, string> = {},
): Promise<Response> {
  return server.fetch("/v2/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ display_name: "甲" }),
  });
}

async function buckets(server: TestServer): Promise<Map<string, number>> {
  const rows = await server.db
    .prepare("SELECT bucket_key, count FROM rate_limits")
    .all<{ bucket_key: string; count: number }>();
  return new Map(rows.results.map((row) => [row.bucket_key, row.count]));
}

test("normalizeClientIp：端口/映射地址归一，垃圾值与空值降级为 local（不再是 unknown）", () => {
  assert.equal(normalizeClientIp("203.0.113.9"), "203.0.113.9");
  assert.equal(normalizeClientIp(" 203.0.113.9 "), "203.0.113.9");
  assert.equal(normalizeClientIp("203.0.113.9:51234"), "203.0.113.9");
  assert.equal(normalizeClientIp("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(normalizeClientIp("::1"), "127.0.0.1");
  assert.equal(normalizeClientIp("[2001:db8::1]:443"), "2001:db8::1");
  assert.equal(normalizeClientIp("2001:db8::1"), "2001:db8::1");
  assert.equal(normalizeClientIp("not-an-ip"), "local");
  assert.equal(normalizeClientIp("<script>"), "local");
  assert.equal(normalizeClientIp(""), "local");
  assert.equal(normalizeClientIp(null), "local");
  assert.equal(normalizeClientIp(undefined), "local");
  assert.notEqual(normalizeClientIp(null), "unknown");
});

test("requestIp：cf-connecting-ip 优先于 x-real-ip，两者都缺时回落到 local", () => {
  assert.equal(requestIp(requestWith({ "cf-connecting-ip": "203.0.113.1", "x-real-ip": "198.51.100.2" })), "203.0.113.1");
  assert.equal(requestIp(requestWith({ "x-real-ip": "198.51.100.2" })), "198.51.100.2");
  assert.equal(requestIp(requestWith({})), "local");
  assert.equal(requestIp(requestWith({ "x-forwarded-for": "203.0.113.1" })), "local", "Worker 侧不再认 XFF");
});

test("默认口径：伪造 IP 头无法拆桶，全部按真实 socket IP 计数", async () => {
  const server = await startTestServer({ envOverrides: {} });
  try {
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const response = await badRegister(server, {
        "cf-connecting-ip": `198.51.100.${attempt}`,
        "x-real-ip": `192.0.2.${attempt}`,
        "x-forwarded-for": `203.0.113.${attempt}`,
        "x-maltese-client-ip": `10.9.9.${attempt}`,
      });
      assert.equal(response.status, 400, `第 ${attempt} 次应是参数错误而不是被伪造头绕开`);
    }
    const blocked = await badRegister(server, { "cf-connecting-ip": "198.51.100.99" });
    assert.equal(blocked.status, 429, "伪造头不能重置真实 socket IP 的额度");
    const body = (await blocked.json()) as { error?: { code?: string; retry_after_seconds?: number } };
    assert.equal(body.error?.code, "rate_limited");
    assert.ok((body.error?.retry_after_seconds ?? 0) > 0);

    const map = await buckets(server);
    const ipKeys = [...map.keys()].filter((key) => key.startsWith("account:register:ip:"));
    assert.deepEqual(ipKeys, [`account:register:ip:${sha("127.0.0.1")}`], "只应存在真实 socket IP 的桶");
    assert.equal(map.has(`account:register:ip:${sha("unknown")}`), false, "不得再出现 unknown 共享桶");
    assert.equal(map.get(`account:register:ip:${sha("127.0.0.1")}`), 11);
    assert.equal(map.get("account:register:global"), 11, "总闸桶与 IP 桶并存");
  } finally {
    await server.close();
  }
});

test("TRUST_PROXY=1：两个不同真实 IP 各自计数，互不干扰", async () => {
  const server = await startTestServer({ env: { TRUST_PROXY: "1" } });
  try {
    const first = "198.51.100.7";
    const second = "198.51.100.8";
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const response = await badRegister(server, { "x-forwarded-for": first });
      assert.equal(response.status, 400);
    }
    const blockedFirst = await badRegister(server, { "x-forwarded-for": first });
    assert.equal(blockedFirst.status, 429, "第一个 IP 用满 10 次");
    // 第二个 IP 仍然应该有自己的额度（全局总闸是 1000，不受影响）。
    const secondFirst = await badRegister(server, { "x-forwarded-for": second });
    assert.equal(secondFirst.status, 400, "不同真实 IP 不得共用同一个桶");

    const map = await buckets(server);
    assert.equal(map.get(`account:register:ip:${sha(first)}`), 11);
    assert.equal(map.get(`account:register:ip:${sha(second)}`), 1);
  } finally {
    await server.close();
  }
});
