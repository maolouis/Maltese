/**
 * 桥接层安全与运维契约（真实 http.createServer）：
 *   - /health、/readyz、/robots.txt、404/405/OPTIONS；
 *   - 安全响应头、CORS（默认 * / 收紧反射）；
 *   - 16KB body → 413（声明长度与 chunked 两条路径）；
 *   - 伪造 X-Forwarded-For / cf-connecting-ip 仍触发注册限流 + Retry-After；
 *   - 日志脱敏：不出现 Authorization / token / invite code / query。
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  BOOTSTRAP_INVITE_CODE,
  jsonHeaders,
  readJson,
  startTestServer,
} from "./support/server-harness.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function assertSecurityHeaders(headers: Headers): void {
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  assert.match(headers.get("permissions-policy") ?? "", /camera=\(\)/);
  assert.match(headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(headers.get("x-robots-tag") ?? "", /noindex/);
  const expose = headers.get("access-control-expose-headers") ?? "";
  assert.match(expose, /retry-after/);
  assert.match(expose, /x-request-id/);
  assert.match(headers.get("x-request-id") ?? "", UUID_RE);
  assert.equal(headers.get("x-contract-version"), "1.0.0");
}

test("/health /readyz /robots.txt 与通用响应头", async (t) => {
  const server = await startTestServer({ envOverrides: { DISABLE_RATE_LIMIT: "1" } });
  t.after(() => server.close());

  const health = await server.fetch("/health");
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("access-control-allow-origin"), "*");
  assertSecurityHeaders(health.headers);
  const body = await readJson<{ ok: boolean; stage: string; environment: string }>(health);
  assert.equal(body.ok, true);
  assert.equal(body.stage, "M3");
  assert.equal(body.environment, "test");

  const ready = await server.fetch("/readyz");
  assert.equal(ready.status, 200);
  const readyBody = await readJson<{ ok: boolean; db: string; user_version: number }>(ready);
  assert.equal(readyBody.ok, true);
  assert.equal(readyBody.db, "ok");
  assert.equal(readyBody.user_version, 1);

  const robots = await server.fetch("/robots.txt");
  assert.equal(robots.status, 200);
  assert.equal(robots.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n");

  const unknown = await server.fetch("/v1/nope");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal((await readJson<{ error: { code: string } }>(unknown)).error.code, "not_found");

  const methodNotAllowed = await server.fetch("/health", { method: "PUT" });
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get("allow"), "GET");
  assert.equal(
    (await readJson<{ error: { code: string } }>(methodNotAllowed)).error.code,
    "method_not_allowed",
  );

  const preflight = await server.fetch("/v1/relations", {
    method: "OPTIONS",
    headers: {
      origin: "http://tauri.localhost",
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /GET/);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/);
});

test("ALLOWED_ORIGINS 收紧时反射命中 origin，并带 Vary", async (t) => {
  const server = await startTestServer({
    env: { ALLOWED_ORIGINS: "http://localhost:1420" },
    envOverrides: { DISABLE_RATE_LIMIT: "1" },
  });
  t.after(() => server.close());

  const allowed = await server.fetch("/health", { headers: { origin: "http://localhost:1420" } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:1420");
  assert.match(allowed.headers.get("vary") ?? "", /Origin/i);

  const denied = await server.fetch("/health", { headers: { origin: "http://evil.example" } });
  assert.equal(denied.status, 200);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

test("16KB body → 413（content-length 与 chunked 两条路径）", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());

  const bigJson = Buffer.from(
    JSON.stringify({ invite_code: "12345678", device_name: "x".repeat(17 * 1024) }),
  );
  assert.ok(bigJson.byteLength > 16 * 1024);

  const declared = await server.fetch("/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bigJson,
  });
  assert.equal(declared.status, 413);
  const declaredBody = await readJson<{ error: { code: string; limit_bytes: number } }>(declared);
  assert.equal(declaredBody.error.code, "payload_too_large");
  assert.equal(declaredBody.error.limit_bytes, 16 * 1024);

  const chunked = await chunkedPost(server.port, "/v1/auth/register", bigJson);
  assert.equal(chunked.status, 413);
  assert.match(chunked.body, /payload_too_large/);
});

test("伪造 X-Forwarded-For / cf-connecting-ip 仍触发注册限流 + Retry-After", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());

  const statuses: number[] = [];
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await server.fetch("/v1/auth/register", {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        // 每次伪造不同来源，试图绕过“每 IP 5 次/10 分钟”。
        "x-forwarded-for": `203.0.113.${attempt}`,
        "cf-connecting-ip": `198.51.100.${attempt}`,
        "x-real-ip": `192.0.2.${attempt}`,
      },
      body: JSON.stringify({ invite_code: "00000000", device_name: `伪造源 ${attempt}` }),
    });
    statuses.push(response.status);
    if (attempt < 6) {
      assert.equal(response.status, 403, `attempt ${attempt}`);
      assert.equal((await readJson<{ error: { code: string } }>(response)).error.code, "invite_invalid");
    } else {
      assert.equal(response.status, 429, "第 6 次必须被同一 socket IP 的限流拦住");
      const retryAfter = response.headers.get("retry-after");
      assert.ok(retryAfter, "429 必须带 Retry-After");
      assert.ok(Number(retryAfter) > 0);
      assert.match(response.headers.get("access-control-expose-headers") ?? "", /retry-after/);
      const body = await readJson<{ error: { code: string; retry_after_seconds: number } }>(response);
      assert.equal(body.error.code, "rate_limited");
      assert.ok(body.error.retry_after_seconds > 0);
    }
  }
  assert.deepEqual(statuses.slice(0, 5), [403, 403, 403, 403, 403]);
});

test("日志脱敏：无 Authorization / token / invite code / query / body", async (t) => {
  const server = await startTestServer({ logLevel: "debug", envOverrides: { DISABLE_RATE_LIMIT: "1" } });
  t.after(() => server.close());

  const token = "a".repeat(64);
  const authorization = `Bearer ${token}`;

  const denied = await server.fetch("/v1/relations?code=87654321", {
    headers: { ...jsonHeaders(token), authorization, "x-forwarded-for": "203.0.113.77" },
  });
  assert.equal(denied.status, 401);

  const registered = await server.fetch("/v1/auth/register", {
    method: "POST",
    headers: { ...jsonHeaders(), authorization, "x-maltese-platform": "windows" },
    body: JSON.stringify({ invite_code: BOOTSTRAP_INVITE_CODE, device_name: "日志测试设备" }),
  });
  assert.equal(registered.status, 200);
  const account = await readJson<{ device_token: string; refresh_token: string }>(registered);
  assert.match(account.device_token, /^[0-9a-f]{64}$/);

  const allLogs = server.logs.join("\n");
  for (const [label, secret] of Object.entries({
    token,
    deviceToken: account.device_token,
    refreshToken: account.refresh_token,
    bootstrapCode: BOOTSTRAP_INVITE_CODE,
    queryCode: "87654321",
  })) {
    assert.equal(allLogs.includes(secret), false, `日志泄漏 ${label}`);
  }
  assert.equal(allLogs.includes("Bearer"), false, "日志出现 Authorization 内容");
  assert.equal(allLogs.includes("?code="), false, "日志出现 query");
  assert.equal(allLogs.toLowerCase().includes("authorization"), false, "日志出现 authorization 字段");

  let requestLines = 0;
  for (const line of server.logs) {
    const entry = JSON.parse(line) as { msg?: string; status?: number; request_id?: string };
    if (entry.msg === "request") {
      requestLines += 1;
      assert.match(entry.request_id ?? "", UUID_RE);
      assert.equal(typeof entry.status, "number");
    }
  }
  assert.ok(requestLines >= 2, `request 日志数量 ${requestLines}`);
});

/* ------------------------------------------------------------------ */
/* chunked 上传：不声明 content-length，走桥接层累计超限分支             */
/* ------------------------------------------------------------------ */

interface ChunkedResult {
  status: number;
  body: string;
}

function chunkedPost(port: number, pathname: string, payload: Buffer): Promise<ChunkedResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (result: ChunkedResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          done({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    request.setTimeout(5000, () => {
      request.destroy();
      fail(new Error("chunked request timeout"));
    });
    request.on("error", (error) => {
      // 服务端返回 413 后会主动断开；只要响应已到就不再视为失败。
      if (!settled) fail(error);
    });

    for (let offset = 0; offset < payload.byteLength; offset += 1024) {
      request.write(payload.subarray(offset, offset + 1024));
    }
    request.end();
  });
}
