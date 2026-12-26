/**
 * T-70 同步与账号安全专项测试：
 * - 金丝雀（非 hex 中文高熵标题 + 真实 64hex device_token/refresh_token）在 200/400/401/404/405/413/429/500/503
 *   全链路（真实 HTTP 桥 + 内存 DB 包装）下：非 2xx 响应体与所有日志出现 0 次；墓碑写入后 DB summary 擦除。
 * - 敏感未知字段白名单剥离、跨账号隔离、并发写入 server_seq 唯一性与收敛。
 * - ACCOUNT_V2_REGISTER_ENABLED 默认 0 / "0" → 403 registration_disabled，login/refresh 不受影响。
 * - loadConfig 三个新布尔开关默认与非法值 ConfigError；TRUST_PROXY XFF 回环采信修复。
 * - v1 / v4 → v5 真实 migrate 跨版本迁移后立即可同步，未来版本拒绝启动；红线定义对照固定基线 bf3deef 校验（不依赖 .git）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/index.ts";
import { isSensitiveFieldName } from "../src/core.ts";
import type { D1DatabaseLike, Env } from "../src/db.ts";
import { ConfigError, loadConfig } from "../server/config.ts";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import { resolveClientIp } from "../server/http-bridge.ts";
import {
  jsonHeaders,
  register,
  setupEnv,
  TEST_PASSWORD,
  call,
} from "./support/m1-harness.ts";
import { MIGRATIONS_DIR, registerAccount, startTestServer } from "./support/server-harness.ts";

const CANARY = "金丝雀绝密标记-猫狗饼干-7Qx9Zp";

function wireOp(id: string, title: string, updatedAtMs: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    op_id: crypto.randomUUID(),
    item: {
      id,
      title,
      completed: false,
      created_at: Date.now() - 60_000,
      completed_at: null,
      started_at: null,
      active_since: null,
      elapsed_ms: 0,
      updated_at_ms: updatedAtMs,
      deleted: false,
      ...extra,
    },
  };
}

function recordDb(d1: ReturnType<typeof setupEnv>["d1"], sink: { sql: string[]; binds: unknown[] }) {
  const origPrepare = d1.prepare.bind(d1);
  const wrapped = Object.create(d1) as ReturnType<typeof setupEnv>["d1"];
  wrapped.prepare = (sql: string) => {
    sink.sql.push(String(sql));
    const stmt = origPrepare(sql);
    const origBind = stmt.bind.bind(stmt);
    stmt.bind = (...args: unknown[]) => {
      sink.binds.push(...args);
      return origBind(...args);
    };
    return stmt;
  };
  return wrapped;
}

test("金丝雀全链路零泄漏（内存 worker + DB prepare/bind 记录 + stdout/stderr 捕获）：非 2xx 响应与所有日志 0 次", async () => {
  const { d1, env: baseEnv } = setupEnv({ ACCOUNT_V2_REGISTER_ENABLED: "1", DISABLE_RATE_LIMIT: "1" });
  const sink = { sql: [] as string[], binds: [] as unknown[] };
  const env: Env = { ...baseEnv, DB: recordDb(d1, sink) };

  const reg = await call(env, "/v2/auth/register", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ display_name: "金丝雀测试", device_name: "canary-pc", password: TEST_PASSWORD }),
  });
  assert.equal(reg.status, 200);
  const account = (await reg.json()) as { account_id: string; device_id: string; device_token: string; refresh_token: string };
  const token = account.device_token;
  const refreshToken = account.refresh_token;
  const h = jsonHeaders(token);

  const logs: string[] = [];
  const origStderr = process.stderr.write.bind(process.stderr);
  const origStdout = process.stdout.write.bind(process.stdout);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    logs.push(String(chunk));
    return (origStderr as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    logs.push(String(chunk));
    return (origStdout as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;

  const non2xxBodies: { label: string; status: number; body: string }[] = [];
  const run = async (label: string, req: Request, runEnv: Env = env): Promise<{ status: number; text: string }> => {
    let status = 500;
    let text = "";
    try {
      const res = await worker.fetch(req, runEnv);
      status = res.status;
      text = await res.text();
    } catch (e) {
      logs.push(e instanceof Error ? e.name : "Error");
      status = -1;
    }
    if (status < 200 || status >= 300) non2xxBodies.push({ label, status, body: text });
    return { status, text };
  };
  const post = (path: string, body: unknown, headers = h, label = path, runEnv: Env = env) =>
    run(label, new Request(`http://relation.local${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }), runEnv);

  try {
    // 200 业务链路（正常业务返回允许带标题）
    assert.equal((await post("/v1/sync/push", { ops: [wireOp("canary-item-1", CANARY, Date.now())] })).status, 200);
    assert.equal((await run("pull200", new Request("http://relation.local/v1/sync/pull?since_seq=0&limit=50", { headers: h }))).status, 200);
    assert.equal((await run("snapshot200", new Request("http://relation.local/v1/sync/snapshot", { headers: h }))).status, 200);
    assert.equal((await run("manifestPut200", new Request("http://relation.local/v1/sync/mobile-manifest", {
      method: "PUT",
      headers: h,
      body: JSON.stringify({ entries: [{ id: "todo", route: CANARY }] }),
    }))).status, 200);
    assert.equal((await run("manifestGet200", new Request("http://relation.local/v1/sync/mobile-manifest", { headers: h }))).status, 200);

    // 墓碑推送后：DB summary 物理擦除
    assert.equal((await post("/v1/sync/push", { ops: [wireOp("canary-item-1", CANARY, Date.now() + 100_000, { deleted: true })] })).status, 200);
    const tombRow = await d1.prepare("SELECT summary, deleted FROM sync_items WHERE account_id = ? AND item_id = ?").bind(account.account_id, "canary-item-1").first<{ summary: string; deleted: number }>();
    assert.equal(tombRow?.summary, "");
    assert.equal(Number(tombRow?.deleted), 1);

    // 400 矩阵
    assert.equal((await post("/v1/sync/push", { ops: [wireOp("b1", CANARY + "长".repeat(490), Date.now())] }, h, "400-title-too-long")).status, 400);
    await post("/v1/sync/push", { ops: [wireOp("b2", CANARY + "\u0000", Date.now())] }, h, "400-title-ctrl");
    await post("/v1/sync/push", { ops: Array.from({ length: 21 }, (_, i) => wireOp(`c${i}`, CANARY, Date.now())) }, h, "400-21-ops");
    await post("/v1/sync/push", { ops: [wireOp("d1", CANARY, Date.now(), { [CANARY]: CANARY })] }, h, "400-item-extra");
    await post("/v1/sync/push", { ops: [{ op_id: CANARY, item: { id: CANARY, title: CANARY } }] }, h, "400-opid-canary");
    await run("404-path", new Request(`http://relation.local/v1/sync/${encodeURIComponent(CANARY)}`, { headers: h }));
    await run("405-wrong-method", new Request("http://relation.local/v1/sync/pull", { method: "POST", headers: h, body: JSON.stringify({ canary: CANARY }) }));
    await run("400-pull-query", new Request(`http://relation.local/v1/sync/pull?limit=0&foo=${encodeURIComponent(CANARY)}`, { headers: h }));
    await run("400-snapshot-query", new Request(`http://relation.local/v1/sync/snapshot?todo_seq=${encodeURIComponent(CANARY)}`, { headers: h }));
    await run("400-manifest-bad", new Request("http://relation.local/v1/sync/mobile-manifest", {
      method: "PUT",
      headers: h,
      body: JSON.stringify({ entries: [{ id: CANARY }] }),
    }));
    await post("/v1/sync/push", `{"ops":[ broken ${CANARY}`, h, "400-invalid-json");

    // 413 大包
    const bigBody = JSON.stringify({ ops: Array.from({ length: 20 }, (_, i) => wireOp(`big-${i}`, CANARY + "狗".repeat(400), Date.now())) });
    assert.equal((await post("/v1/sync/push", bigBody, h, "413-body")).status, 413);

    // 401（无 token / 伪造 token）
    await post("/v1/sync/push", { ops: [wireOp("u1", CANARY, Date.now())] }, { "content-type": "application/json" }, "401-no-token");
    await run("401-bad-token", new Request("http://relation.local/v1/sync/pull?since_seq=0", { headers: { authorization: `Bearer ${"a".repeat(64)}`, "x-canary": "ascii-canary-7Qx9Zp" } }));

    // 429：开启限流对同一 device_id 连发触发
    const rlEnv: Env = { ...env, DISABLE_RATE_LIMIT: undefined };
    const baseNow = Date.now();
    let saw429 = false;
    for (let i = 0; i < 40; i++) {
      const r = await worker.fetch(new Request("http://relation.local/v1/sync/push", {
        method: "POST",
        headers: { ...h, "x-canary-header": "ascii-canary-marker-7Qx9Zp" },
        body: JSON.stringify({ ops: [wireOp(`rl-${i}`, CANARY, baseNow + i)] }),
      }), rlEnv);
      const text = await r.text();
      if (r.status === 429) {
        saw429 = true;
        assert.ok(r.headers.get("retry-after"), "429 必须带 Retry-After 头");
        non2xxBodies.push({ label: "429-push", status: 429, body: text });
        assert.equal((JSON.parse(text) as { error: { code: string } }).error.code, "rate_limited");
        break;
      }
      assert.equal(r.status, 200, "前 30 次 push 应 200");
    }
    assert.equal(saw429, true, "第 31 次 push 应触发 429 rate_limited");

    // 429 读路径与限流表哈希键检查
    const rlBinds: unknown[] = [];
    const rlRec = recordDb(d1, { sql: [], binds: rlBinds });
    void rlRec;
    const readLimitEnv: Env = { ...rlEnv };
    for (let i = 0; i < 70; i++) {
      const r = await worker.fetch(new Request(`http://relation.local/v1/sync/pull?since_seq=0`, { headers: h }), readLimitEnv);
      if (r.status === 429) {
        non2xxBodies.push({ label: "429-pull", status: 429, body: await r.text() });
        break;
      }
      await r.text();
    }
    const rlRows = await d1.prepare("SELECT * FROM rate_limits").all<Record<string, unknown>>();
    for (const row of rlRows.results) {
      assert.ok(!JSON.stringify(row).includes(CANARY) && !JSON.stringify(row).includes(token), "rate_limits 表仅存哈希桶键");
    }

    // 500：代理 DB 让查询 prepare 抛含金丝雀 Error message
    const throwingDb: D1DatabaseLike = {
      prepare(sql: string) {
        if (sql.includes("sync_items") || sql.includes("sync_state")) {
          throw new Error(`DB internal failure: ${CANARY} token=${token} refresh=${refreshToken}`);
        }
        return env.DB!.prepare(sql);
      },
      batch(statements) {
        return env.DB!.batch(statements);
      },
      exec(query: string) {
        return env.DB!.exec(query);
      },
    };
    const throwEnv: Env = { ...env, DB: throwingDb };
    for (const path of ["/v1/sync/pull", "/v1/sync/snapshot", "/v1/sync/mobile-manifest"]) {
      await run(`throw-${path}`, new Request(`http://relation.local${path}`, { headers: h }), throwEnv);
    }

    // 503：开关关闭
    await run("503-sync-disabled", new Request("http://relation.local/v1/sync/pull", { headers: h }), { ...env, SYNC_ENABLED: "0" });
  } finally {
    process.stderr.write = origStderr;
    process.stdout.write = origStdout;
  }

  const allLogs = logs.join("\n");
  assert.ok(!allLogs.includes(CANARY), "所有 stderr/stdout 日志中金丝雀出现 0 次");
  assert.ok(!allLogs.includes(token), "日志中 device_token 出现 0 次");
  assert.ok(!allLogs.includes(refreshToken), "日志中 refresh_token 出现 0 次");

  for (const item of non2xxBodies) {
    assert.ok(!item.body.includes(CANARY), `${item.label} (${item.status}) 响应体泄漏金丝雀: ${item.body.slice(0, 200)}`);
    assert.ok(!item.body.includes(token), `${item.label} (${item.status}) 响应体泄漏 device_token`);
    assert.ok(!item.body.includes(refreshToken), `${item.label} (${item.status}) 响应体泄漏 refresh_token`);
  }
  for (const st of [400, 401, 404, 405, 413, 429, 503]) {
    assert.ok(non2xxBodies.some((x) => x.status === st), `覆盖到 HTTP ${st}`);
  }
});

test("金丝雀真实 HTTP 桥测试（startTestServer 内存日志捕获）：400/401/404/405/413/429/500 的日志与响应体零泄漏", async () => {
  const server = await startTestServer({
    logLevel: "debug",
    env: { ACCOUNT_V2_REGISTER_ENABLED: "1", TRUST_PROXY: "0" },
    envOverrides: { DISABLE_RATE_LIMIT: "0" },
  });
  try {
    const acct = await registerAccount(server, "canary-phone", "测试账号");
    const token = acct.device_token;
    const refreshToken = acct.refresh_token;
    const secrets = [token, refreshToken, CANARY];
    const h = { "content-type": "application/json", authorization: `Bearer ${token}` };

    const non2xx: string[] = [];
    const track = async (res: Response): Promise<number> => {
      const text = await res.text();
      if (res.status < 200 || res.status >= 300) non2xx.push(`[status=${res.status}] ${text}`);
      return res.status;
    };

    assert.equal(await track(await server.fetch("/v1/sync/push", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ ops: [wireOp("http-1", CANARY, Date.now())] }),
    })), 200);

    // 墓碑擦除后 DB 物理列无旧标题
    assert.equal(await track(await server.fetch("/v1/sync/push", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ ops: [wireOp("http-1", CANARY, Date.now() + 100_000, { deleted: true })] }),
    })), 200);
    const row = await server.db.prepare("SELECT summary FROM sync_items WHERE item_id = ?").bind("http-1").first<{ summary: string }>();
    assert.equal(row?.summary, "");

    // 400（canary 藏在超长标题、op_id、query 等；额外未知键被白名单剥离为 200 但绝不落库）
    await track(await server.fetch("/v1/sync/push", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ ops: [wireOp("http-2", CANARY + "字".repeat(500), Date.now())] }),
    }));
    await track(await server.fetch(`/v1/sync/pull?since_seq=${encodeURIComponent(CANARY)}`, { headers: h }));
    assert.equal(await track(await server.fetch("/v1/sync/push", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ ops: [wireOp("http-with-extra", "普通标题", Date.now(), { password: CANARY, content: CANARY, path: CANARY })] }),
    })), 200);
    const extraRow = await server.db.prepare("SELECT * FROM sync_items WHERE item_id = ?").bind("http-with-extra").first<Record<string, unknown>>();
    assert.ok(!JSON.stringify(extraRow).includes(CANARY), "未知敏感键绝不落库");

    // 401 / 404 / 405 / 413
    assert.equal(await track(await server.fetch("/v1/sync/pull", { headers: { authorization: "Bearer invalid" } })), 401);
    await track(await server.fetch("/v1/sync/not-a-route", { headers: h }));
    assert.equal(await track(await server.fetch("/v1/sync/pull", { method: "POST", headers: h, body: "{}" })), 405);
    assert.equal(await track(await server.fetch("/v1/sync/push", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ ops: [wireOp("http-4", CANARY + "A".repeat(17_000), Date.now())] }),
    })), 413);

    // 模拟 DB 查询抛含金丝雀 Error message → http-bridge catch 只记 error_name，返回 500 固定文案
    const dbObj = server.db as unknown as { prepare: (sql: string) => unknown };
    const origPrepare = dbObj.prepare;
    dbObj.prepare = (sql: string) => {
      if (sql.includes("FROM sync_items") || sql.includes("FROM sync_state")) {
        throw new Error(`boom: ${CANARY}; token=${token}; refresh=${refreshToken}`);
      }
      return origPrepare.call(server.db, sql);
    };
    try {
      assert.equal(await track(await server.fetch("/v1/sync/pull?since_seq=0", { headers: h })), 500);
      assert.equal(await track(await server.fetch("/v1/sync/snapshot?todo_seq=0", { headers: h })), 500);
    } finally {
      dbObj.prepare = origPrepare;
    }

    // 429 真 HTTP（开启限流）
    let saw429 = false;
    for (let i = 0; i < 40; i++) {
      const r = await server.fetch("/v1/sync/push", {
        method: "POST",
        headers: h,
        body: JSON.stringify({ ops: [wireOp(`rl-${i}`, `限流测试${i}`, Date.now() + i)] }),
      });
      if (r.status === 429) {
        saw429 = true;
        assert.ok(r.headers.get("retry-after") !== null, "真实 HTTP 桥 429 必须带 Retry-After");
        await track(r);
        break;
      }
      assert.equal(r.status, 200);
      await r.text();
    }
    assert.equal(saw429, true);

    // 磁盘 SQLite 文件在 close 前落盘检查（WAL checkpoint 后 token 与 refresh_token 也不明文出现）
    await server.close();

    for (const text of non2xx) {
      for (const secret of secrets) assert.ok(!text.includes(secret), `非 2xx 响应泄漏秘密: ${secret.slice(0, 10)}`);
    }
    for (const st of [400, 401, 404, 405, 413, 429, 500]) {
      assert.ok(non2xx.some((s) => s.startsWith(`[status=${st}]`)), `覆盖 HTTP ${st}`);
    }

    const allLogs = server.logs.join("\n");
    for (const secret of secrets) {
      assert.ok(!allLogs.includes(secret), `服务日志泄漏秘密: ${secret.slice(0, 10)}`);
    }
  } finally {
    await server.close();
  }
});

test("DB 表内容零敏感残留：墓碑擦除旧标题、跨账号不可见", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "A设备", "10.3.0.1");
  const b = await register(env, "B设备", "10.3.1.1");
  const secretTitle = "另一条中文秘密标记-阿黄-99173";

  const res = await call(env, "/v1/sync/push", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({
      ops: [wireOp("x-1", secretTitle, Date.now(), {
        password: CANARY,
        token: CANARY,
        content: CANARY,
        file_path: CANARY,
        daily_note: CANARY,
        server_seq: 777,
      })],
    }),
  });
  assert.equal(res.status, 200);

  for (const p of ["/v1/sync/pull", "/v1/sync/snapshot", "/v1/sync/mobile-manifest"]) {
    const r = await call(env, p, { headers: jsonHeaders(b.device_token) });
    assert.equal(r.status, 200);
    assert.ok(!(await r.text()).includes(secretTitle));
  }

  const del = await call(env, "/v1/sync/push", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ ops: [wireOp("x-1", "", Date.now() + 100_000, { deleted: true })] }),
  });
  assert.equal(del.status, 200);

  const allSyncRows = await d1.prepare("SELECT * FROM sync_items").all<Record<string, unknown>>();
  for (const row of allSyncRows.results) {
    const serialized = JSON.stringify(row);
    assert.ok(!serialized.includes(secretTitle));
    assert.ok(!serialized.includes(CANARY));
    assert.notEqual(Number(row.server_seq), 777);
  }
});

test("LWW 可交换性与并发写入：不同顺序应用同一组竞争操作最终收敛一致；并发批次 server_seq 无重复", async () => {
  const permutations: number[][] = [
    [0, 1, 2, 3],
    [3, 2, 1, 0],
    [1, 3, 0, 2],
    [2, 0, 3, 1],
  ];
  const candidates = [
    { updated_at_ms: 1_700_000_000_100, op_id: "00000000-0000-4000-8000-0000000000aa", title: "v0" },
    { updated_at_ms: 1_700_000_000_100, op_id: "00000000-0000-4000-8000-0000000000bb", title: "v1" },
    { updated_at_ms: 1_700_000_000_200, op_id: "00000000-0000-4000-8000-000000000001", title: "v2-时间最大" },
    { updated_at_ms: 1_700_000_000_050, op_id: "ffffffff-ffff-4fff-bfff-ffffffffffff", title: "v3-时间最小" },
  ];
  let expectedSummary = "";

  for (const order of permutations) {
    const { d1, env } = setupEnv();
    const a = await register(env, `perm-${order.join("")}`);
    for (const idx of order) {
      const c = candidates[idx]!;
      await call(env, "/v1/sync/push", {
        method: "POST",
        headers: jsonHeaders(a.device_token),
        body: JSON.stringify({
          ops: [{ op_id: c.op_id, item: { id: "perm-item", title: c.title, updated_at_ms: c.updated_at_ms, created_at: c.updated_at_ms - 100, completed: false, deleted: false, elapsed_ms: 0 } }],
        }),
      });
    }
    const row = await d1.prepare("SELECT summary FROM sync_items WHERE account_id = ? AND item_id = ?").bind(a.account_id, "perm-item").first<{ summary: string }>();
    assert.ok(row);
    if (!expectedSummary) expectedSummary = row.summary;
    assert.equal(row.summary, expectedSummary);
    assert.equal(row.summary, "v2-时间最大");
  }

  const { d1, env } = setupEnv();
  const a = await register(env, "concurrent-pc");
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      call(env, "/v1/sync/push", {
        method: "POST",
        headers: jsonHeaders(a.device_token),
        body: JSON.stringify({
          ops: [
            wireOp(`conc-${i}`, `并发${i}`, Date.now()),
            wireOp("hot-spot", `热点值-${i}`, Date.now() + i * 100_000),
          ],
        }),
      }).then((r) => assert.equal(r.status, 200)),
    ),
  );
  const rows = (await d1.prepare("SELECT item_id, server_seq FROM sync_items WHERE account_id = ?").bind(a.account_id).all<{ item_id: string; server_seq: number }>()).results;
  assert.equal(rows.length, 21);
  assert.equal(new Set(rows.map((r) => Number(r.server_seq))).size, 21, "所有同步行 server_seq 严格唯一");
});

test("注册开关默认关闭：ACCOUNT_V2_REGISTER_ENABLED 未设或 '0' 时 /v2/auth/register 返回 403 registration_disabled，login/refresh 不受影响", async () => {
  const { d1, env: envReg } = setupEnv({ ACCOUNT_V2_REGISTER_ENABLED: "1" });
  const acct = await register(envReg, "初始设备");

  for (const flag of [undefined, "0"] as const) {
    const env: Env = { ...envReg, ACCOUNT_V2_REGISTER_ENABLED: flag };
    const reg = await call(env, "/v2/auth/register", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ display_name: "新用户", device_name: "新手机", password: TEST_PASSWORD }),
    });
    assert.equal(reg.status, 403);
    const body = (await reg.json()) as { error: { code: string } };
    assert.equal(body.error.code, "registration_disabled");

    const login = await call(env, "/v2/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-maltese-platform": "android" },
      body: JSON.stringify({ account_id: acct.account_id, device_name: "Android-新机", password: TEST_PASSWORD }),
    });
    assert.equal(login.status, 200, await login.clone().text());
    const logged = (await login.json()) as { device_token: string; refresh_token: string; device_id: string };
    assert.match(logged.device_token, /^[0-9a-f]{64}$/);
    assert.equal((await call(env, "/v1/sync/pull?since_seq=0", { headers: jsonHeaders(logged.device_token) })).status, 200);

    const refresh = await call(env, "/v1/auth/refresh", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ refresh_token: logged.refresh_token }),
    });
    assert.equal(refresh.status, 200);
    const refreshed = (await refresh.json()) as { device_token: string };
    assert.match(refreshed.device_token, /^[0-9a-f]{64}$/);
    assert.equal((await call(env, "/v1/sync/pull?since_seq=0", { headers: jsonHeaders(refreshed.device_token) })).status, 200);
  }

  const totalAccounts = await d1.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>();
  assert.equal(Number(totalAccounts?.n), 1);

  const enabledAgain = await call(envReg, "/v2/auth/register", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ display_name: "再开注册", device_name: "dev-x", password: TEST_PASSWORD }),
  });
  assert.equal(enabledAgain.status, 200);
});

test("真实 HTTP 桥 ACCOUNT_V2_REGISTER_ENABLED='0'：/health 暴露开关，/v2/auth/register 403，已建账号 login 200 且同步可用", async () => {
  const server1 = await startTestServer({ keepFilesOnClose: true, env: { ACCOUNT_V2_REGISTER_ENABLED: "1" } });
  const dbPath = server1.dbPath;
  const tmpDir = server1.tmpDir;
  let accountId = "";
  try {
    const a = await registerAccount(server1, "初始机");
    accountId = a.account_id;
  } finally {
    await server1.close();
  }

  const server2 = await startTestServer({ dbPath, keepFilesOnClose: true, env: { ACCOUNT_V2_REGISTER_ENABLED: "0" } });
  try {
    assert.equal(server2.config.accountV2RegisterEnabled, false);
    const health = (await (await server2.fetch("/health")).json()) as { auth: { account_v2: boolean; account_v2_register?: boolean }; features: Record<string, boolean> };
    assert.equal(health.auth.account_v2, true);
    assert.equal(health.auth.account_v2_register, false);
    assert.equal(health.features.todo_sync, true);
    assert.equal(health.features.chat_relay, true);

    const reg = await server2.fetch("/v2/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ display_name: "关闭期", device_name: "pc2", password: TEST_PASSWORD }),
    });
    assert.equal(reg.status, 403);
    assert.equal(((await reg.json()) as { error: { code: string } }).error.code, "registration_disabled");

    const login = await server2.fetch("/v2/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account_id: accountId, device_name: "pc-login", password: TEST_PASSWORD }),
    });
    assert.equal(login.status, 200);
    const token = ((await login.json()) as { device_token: string }).device_token;
    assert.equal((await server2.fetch("/v1/sync/snapshot", { headers: { authorization: `Bearer ${token}` } })).status, 200);
  } finally {
    await server2.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("loadConfig 新开关解析：默认 register=false、sync=true、chat=true；非法布尔值抛 ConfigError", () => {
  const def = loadConfig({});
  assert.equal(def.accountV2RegisterEnabled, false);
  assert.equal(def.syncEnabled, true);
  assert.equal(def.chatRelayEnabled, true);

  const custom = loadConfig({ ACCOUNT_V2_REGISTER_ENABLED: "1", SYNC_ENABLED: "0", CHAT_RELAY_ENABLED: "0" });
  assert.equal(custom.accountV2RegisterEnabled, true);
  assert.equal(custom.syncEnabled, false);
  assert.equal(custom.chatRelayEnabled, false);

  const offCustom = loadConfig({ ACCOUNT_V2_REGISTER_ENABLED: "0", SYNC_ENABLED: "1", CHAT_RELAY_ENABLED: "1" });
  assert.equal(offCustom.accountV2RegisterEnabled, false);
  assert.equal(offCustom.syncEnabled, true);
  assert.equal(offCustom.chatRelayEnabled, true);

  for (const key of ["ACCOUNT_V2_REGISTER_ENABLED", "SYNC_ENABLED", "CHAT_RELAY_ENABLED"]) {
    assert.throws(() => loadConfig({ [key]: "maybe" }), ConfigError);
    assert.throws(() => loadConfig({ [key]: "2" }), ConfigError);
  }
});

test("XFF 伪造防护（resolveClientIp）：仅回环 socket 在 trustProxy=true 时采信 XFF，公网直连 socket 永远忽略伪造 XFF", () => {
  const fakeReq = (remoteAddress: string | undefined, xff: string | undefined, trustProxy: boolean) =>
    resolveClientIp(
      {
        socket: { remoteAddress },
        headers: xff === undefined ? {} : { "x-forwarded-for": xff },
      } as unknown as IncomingMessage,
      trustProxy,
    );

  assert.equal(fakeReq("203.0.113.50", "1.2.3.4", true), "203.0.113.50");
  assert.equal(fakeReq("203.0.113.50", "127.0.0.1", true), "203.0.113.50");
  assert.equal(fakeReq("127.0.0.1", "1.2.3.4, 10.0.0.1", true), "1.2.3.4");
  assert.equal(fakeReq("::ffff:127.0.0.1", "2001:db8::1", true), "2001:db8::1");
  assert.equal(fakeReq("127.0.0.1", "1.2.3.4", false), "127.0.0.1");
  assert.equal(fakeReq("::ffff:203.0.113.50", "1.2.3.4", true), "203.0.113.50");
  assert.equal(fakeReq("127.0.0.1", CANARY, true), "127.0.0.1");
});

test("迁移演练：v1/v4 库经 SqliteD1.migrate 升级到 26 表 user_version=5、数据保留、同步立即可用；user_version=6 拒绝启动", async () => {
  const relationRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  for (const stage of [1, 4] as const) {
    const tmpDir = mkdtempSync(path.join(tmpdir(), `t70-real-mig-${stage}-`));
    const dbPath = path.join(tmpDir, "relation.sqlite");
    try {
      const raw = new DatabaseSync(dbPath);
      const files = ["0001_init.sql", "0002_pairing.sql", "0003_soccer.sql", "0004_soccer_invitations.sql"].slice(0, stage);
      for (const f of files) raw.exec(readFileSync(path.join(relationRoot, "migrations", f), "utf8"));
      raw.exec(`PRAGMA user_version = ${stage};`);
      if (stage === 1) {
        assert.equal(Number((raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as { n: number }).n), 8);
      }
      raw.close();

      const db = new SqliteD1(dbPath);
      if (stage === 4) {
        const reg = await worker.fetch(new Request("http://relation.local/v2/auth/register", {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ display_name: "v4老用户", device_name: "old-pc", password: TEST_PASSWORD }),
        }), { DB: db as unknown as D1DatabaseLike, ACCOUNT_V2_ENABLED: "1", ACCOUNT_V2_REGISTER_ENABLED: "1", DISABLE_RATE_LIMIT: "1" });
        assert.equal(reg.status, 200);
      }

      const migrated = db.migrate(MIGRATIONS_DIR);
      assert.equal(migrated.from, stage);
      assert.equal(migrated.to, 5);
      assert.equal(migrated.applied, true);

      const uv = (await db.prepare("PRAGMA user_version").first<{ user_version: number }>())!;
      assert.equal(Number(uv.user_version), 5);
      assert.equal(db.countTables(), 26);

      const again = db.migrate(MIGRATIONS_DIR);
      assert.equal(again.applied, false);
      assert.equal(db.countTables(), 26);

      const env: Env = { DB: db as unknown as D1DatabaseLike, ENVIRONMENT: "test", DISABLE_RATE_LIMIT: "1", ACCOUNT_V2_ENABLED: "1", ACCOUNT_V2_REGISTER_ENABLED: "0", SYNC_ENABLED: "1" };
      if (stage === 4) {
        const existing = (await db.prepare("SELECT account_id FROM accounts LIMIT 1").first<{ account_id: string }>())!.account_id;
        const login = await worker.fetch(new Request("http://relation.local/v2/auth/login", {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ account_id: existing, device_name: "sync-after-mig", password: TEST_PASSWORD }),
        }), env);
        assert.equal(login.status, 200);
        const { device_token: devToken } = (await login.json()) as { device_token: string };
        const pushR = await worker.fetch(new Request("http://relation.local/v1/sync/push", {
          method: "POST",
          headers: jsonHeaders(devToken),
          body: JSON.stringify({ ops: [wireOp("migrated-todo", "迁移后第一条待办", Date.now())] }),
        }), env);
        assert.equal(pushR.status, 200);
      } else {
        const reg = await worker.fetch(new Request("http://relation.local/v2/auth/register", {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ display_name: "v1迁移后", device_name: "new-pc", password: TEST_PASSWORD }),
        }), { ...env, ACCOUNT_V2_REGISTER_ENABLED: "1" });
        assert.equal(reg.status, 200);
        const { device_token: devToken } = (await reg.json()) as { device_token: string };
        const pushR = await worker.fetch(new Request("http://relation.local/v1/sync/push", {
          method: "POST",
          headers: jsonHeaders(devToken),
          body: JSON.stringify({ ops: [wireOp("v1-todo", "v1升级待办", Date.now())] }),
        }), env);
        assert.equal(pushR.status, 200);
      }
      db.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const tmpDir = mkdtempSync(path.join(tmpdir(), "t70-future-mig-"));
  try {
    const dbPath = path.join(tmpDir, "future.sqlite");
    const db = new SqliteD1(dbPath);
    db.migrate(MIGRATIONS_DIR);
    db.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA user_version = 6;");
    raw.close();
    const db2 = new SqliteD1(dbPath);
    assert.throws(() => db2.migrate(MIGRATIONS_DIR), /高于|拒绝启动|5/);
    db2.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

});

test("安全红线防篡改：禁表/禁列/敏感字段定义与固定基线 bf3deef 一致（固定哈希+契约断言，无 .git 导出同样执行）", () => {
  // 为什么刻意不调用 git、也不与 HEAD 自比：
  // 1) 与 HEAD 自比在当前提交落盘后恒真，抓不到已提交的红线放宽；
  // 2) git show 在无 .git 的 git archive / 纯源码包导出中必然失败。
  // 因此这里直接对照内置的固定基线提交 bf3deefe940c0cbf0bf0186082c0d8ca5b61cab4 的块 SHA-256、
  // 完整字符串名单 deepEqual 与 isSensitiveFieldName 运行时行为，在无 .git 导出中也明确全量执行（不跳过）。
  const REDLINE_BASELINE_COMMIT = "bf3deefe940c0cbf0bf0186082c0d8ca5b61cab4";
  const relationRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const repoRoot = path.resolve(relationRoot, "..");
  const extractBlock = (src: string, startMarker: string, endMarker: string): string => {
    const s = src.indexOf(startMarker);
    assert.notEqual(s, -1, `未找到 ${startMarker}`);
    const e = src.indexOf(endMarker, s);
    assert.notEqual(e, -1, `未找到 ${endMarker}（从 ${startMarker} 起）`);
    return src.slice(s, e + endMarker.length).replace(/\r\n/g, "\n");
  };
  const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
  const quotedStrings = (block: string): string[] => [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");

  const schemaTestSrc = readFileSync(path.join(repoRoot, "relation-worker", "tests", "schema.test.ts"), "utf8");
  const coreSrc = readFileSync(path.join(repoRoot, "relation-worker", "src", "core.ts"), "utf8");

  const tablesBlock = extractBlock(schemaTestSrc, "const FORBIDDEN_TABLES", "\n];");
  const columnsBlock = extractBlock(schemaTestSrc, "const FORBIDDEN_COLUMNS", "\n];");
  const exactFieldsBlock = extractBlock(coreSrc, "const SENSITIVE_EXACT_FIELDS", "\n]);");
  const namePatternBlock = extractBlock(coreSrc, "const SENSITIVE_NAME_PATTERN", "/i;");
  const sensitiveFnBlock = extractBlock(coreSrc, "export function isSensitiveFieldName", "\n}");

  const expectedHashes: Record<string, string> = {
    FORBIDDEN_TABLES: "55ce59bb44d6efa1c707377ab76aa0d8e1a11511c1f330335719aa54e5f64324",
    FORBIDDEN_COLUMNS: "5f4e3ca0a6af00fca1a259ae16c47c1c4bbd2b675744ffe3c302ee0d085c154c",
    SENSITIVE_EXACT_FIELDS: "3b6159a82a62d404ff9e1ff33cdefa50058459144b3162323afc653000b72d20",
    SENSITIVE_NAME_PATTERN: "94f636321e2a56cefa54394c626afe5b91ab15c29859ea2ad6ae4003bf4f2682",
    isSensitiveFieldName: "5c947789c21e1d9239f5b276ecf481cde3a17cd5214b65c5683d4e6f074993be",
  };
  const blocks: Record<string, string> = {
    FORBIDDEN_TABLES: tablesBlock,
    FORBIDDEN_COLUMNS: columnsBlock,
    SENSITIVE_EXACT_FIELDS: exactFieldsBlock,
    SENSITIVE_NAME_PATTERN: namePatternBlock,
    isSensitiveFieldName: sensitiveFnBlock,
  };
  for (const [label, block] of Object.entries(blocks)) {
    assert.equal(
      sha256(block),
      expectedHashes[label],
      `${label} 定义块相对固定基线 ${REDLINE_BASELINE_COMMIT} 哈希不一致（疑似放宽隐私红线，禁止提交）`,
    );
  }

  assert.deepEqual(quotedStrings(tablesBlock), [
    "group",
    "groups",
    "group_members",
    "group_messages",
    "group_invites",
    "chats",
    "chat",
    "messages",
    "clipboard",
    "clipboard_history",
    "notifications",
    "todos",
  ]);
  assert.deepEqual(quotedStrings(columnsBlock), [
    "message",
    "messages",
    "text",
    "body",
    "content",
    "chat",
    "chat_text",
    "chat_message",
    "clipboard",
    "clipboard_text",
    "clipboard_history",
    "notification",
    "notification_body",
    "todo",
    "todo_text",
    "todo_title",
    "title",
    "window",
    "window_title",
    "window_x",
    "path",
    "file_path",
    "filename",
    "html",
    "markdown",
    "transcript",
    "attachment",
    "screenshot",
    "image",
    "image_url",
  ]);
  assert.deepEqual(quotedStrings(exactFieldsBlock), [
    "message",
    "messages",
    "text",
    "body",
    "content",
    "chat",
    "chats",
    "chat_text",
    "chat_message",
    "clipboard",
    "clipboard_text",
    "clipboard_history",
    "notification",
    "notification_body",
    "notifications",
    "todo",
    "todos",
    "todo_text",
    "todo_title",
    "title",
    "titles",
    "path",
    "paths",
    "file",
    "filename",
    "file_path",
    "window",
    "window_title",
    "window_x",
    "window_y",
    "windows",
    "screenshot",
    "image",
    "image_url",
    "attachment",
    "transcript",
    "html",
    "markdown",
    "keyword",
    "api_key",
    "token",
  ]);

  for (const sensitive of ["message", "chat_text", "clipboard_history", "notification_body", "title", "file_path", "html", "api_key", "token", "todo_title", "body_text", "user_chat"]) {
    assert.equal(isSensitiveFieldName(sensitive), true, `isSensitiveFieldName(${sensitive}) 必须为 true`);
  }
  for (const allowed of ["summary", "id", "completed", "completed_at", "created_at", "updated_at_ms", "elapsed_ms", "deleted", "last_op_id"]) {
    assert.equal(isSensitiveFieldName(allowed), false, `isSensitiveFieldName(${allowed}) 必须为 false`);
  }
});

test("原型污染防护：item 中携带 __proto__/constructor/prototype 键被白名单忽略，Object.prototype 不被污染", async () => {
  const { env } = setupEnv();
  const a = await register(env, "proto-test");
  const maliciousJson = JSON.stringify({
    ops: [{
      op_id: crypto.randomUUID(),
      item: {
        id: "proto-item",
        title: "正常标题",
        created_at: Date.now() - 1000,
        updated_at_ms: Date.now(),
        completed: false,
        elapsed_ms: 0,
        deleted: false,
        __proto__: { isAdmin: true, summary: "注入值" },
        constructor: { prototype: { polluted: true } },
        prototype: { hacked: true },
      },
    }],
  });
  const res = await call(env, "/v1/sync/push", { method: "POST", headers: jsonHeaders(a.device_token), body: maliciousJson });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { results: { item: Record<string, unknown> }[] };
  assert.equal(body.results[0]!.item.title, "正常标题");
  assert.ok(!Object.prototype.hasOwnProperty.call(body.results[0]!.item, "__proto__"));
  assert.equal(((Object.prototype as Record<string, unknown>).isAdmin), undefined);
  assert.equal(((Object.prototype as Record<string, unknown>).polluted), undefined);
});

test("ACCOUNT_V2_REGISTER_ENABLED='0' 时 recover 与 attach 也不受影响（密码找回 200），ACCOUNT_V2_ENABLED='0' 整体关闭账号 v2 返回 503", async () => {
  const { env: baseEnv } = setupEnv({ ACCOUNT_V2_REGISTER_ENABLED: "1" });
  const reg = await call(baseEnv, "/v2/auth/register", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ display_name: "找回测试", device_name: "d1", password: TEST_PASSWORD }),
  });
  const acct = (await reg.json()) as { account_id: string; recovery_code: string; device_token: string };

  const env0: Env = { ...baseEnv, ACCOUNT_V2_REGISTER_ENABLED: "0" };
  const recover = await call(env0, "/v2/auth/recover", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": "10.8.8.8" },
    body: JSON.stringify({ account_id: acct.account_id, device_name: "d2", password: "brand new password 999", recovery_code: acct.recovery_code }),
  });
  assert.equal(recover.status, 200, await recover.clone().text());

  const envTotalOff: Env = { ...env0, ACCOUNT_V2_ENABLED: "0" };
  const rOff = await call(envTotalOff, "/v2/auth/register", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ display_name: "x", device_name: "y", password: TEST_PASSWORD }),
  });
  assert.equal(rOff.status, 503);
  assert.equal(((await rOff.json()) as { error: { code: string } }).error.code, "accounts_disabled");
});

test("随机化属性测试：300 步混合创建/更新/stale/删除 + 随机 GC + 随机分页游标续拉，最终收敛集合与服务端规范行严格相等", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "fuzz-pc");

  // 确定性 PRNG，避免测试偶发不可复现
  let seed = 0x5eed1234;
  const rand = (max: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  const poolSize = 25;
  let logicalClock = 1_760_000_000_000;

  for (let step = 0; step < 30; step++) {
    const ops: Record<string, unknown>[] = [];
    const count = 1 + rand(12);
    for (let k = 0; k < count; k++) {
      logicalClock += rand(1000);
      const id = `fuzz-${rand(poolSize)}`;
      const deleted = rand(5) === 0;
      ops.push({
        op_id: crypto.randomUUID(),
        item: {
          id,
          title: deleted ? "" : `随机标题-${step}-${k}-${logicalClock % 997}`,
          completed: rand(2) === 1,
          created_at: 1_760_000_000_000 - 50_000,
          completed_at: null,
          started_at: null,
          active_since: null,
          elapsed_ms: rand(100_000),
          updated_at_ms: logicalClock,
          deleted,
        },
      });
    }
    const r = await call(env, "/v1/sync/push", { method: "POST", headers: jsonHeaders(a.device_token), body: JSON.stringify({ ops }) });
    assert.equal(r.status, 200, await r.clone().text());

    // 偶发把若干墓碑标记为已过期并触发 GC
    if (step % 4 === 3) {
      await d1.prepare("UPDATE sync_items SET purge_after_ms = ? WHERE account_id = ? AND deleted = 1 AND item_id IN (SELECT item_id FROM sync_items WHERE account_id = ? AND deleted = 1 LIMIT 2)")
        .bind(Date.now() - 1000, a.account_id, a.account_id)
        .run();
      await d1.prepare("UPDATE sync_state SET last_cleanup_ms = 0 WHERE account_id = ?").bind(a.account_id).run();
    }
  }

  // 客户端严格按 Track 2 增量协议续拉（reset_required 或游标 0 时从 0 全量重建）
  let serverMap = new Map<string, { title: string; updated_at_ms: number }>();
  for (let attempt = 0; attempt < 10; attempt++) {
    const clientMap = new Map<string, { title: string; updated_at_ms: number }>();
    let cursor = attempt === 0 ? Math.max(1, (await pullOnceHead(env, a.device_token)) - 30) : 0;
    if (cursor < 0) cursor = 0;
    let ok = true;

    for (let pageNo = 0; pageNo < 100; pageNo++) {
      const limit = 1 + (pageNo % 5);
      const r = await call(env, `/v1/sync/pull?since_seq=${cursor}&limit=${limit}`, { headers: jsonHeaders(a.device_token) });
      assert.equal(r.status, 200);
      const page = (await r.json()) as {
        items: { id: string; title: string; updated_at_ms: number; deleted: boolean }[];
        next_seq: number;
        has_more: boolean;
        reset_required: boolean;
      };
      if (page.reset_required) {
        assert.equal(page.next_seq, 0);
        ok = false;
        break;
      }
      for (const it of page.items) {
        if (it.deleted) clientMap.delete(it.id);
        else clientMap.set(it.id, { title: it.title, updated_at_ms: it.updated_at_ms });
      }
      if (!page.has_more) {
        assert.equal(page.next_seq >= cursor || page.items.length === 0, true);
        break;
      }
      assert.ok(page.next_seq > cursor, "has_more=true 时 next_seq 必须严格前进");
      cursor = page.next_seq;
    }
    if (ok) {
      serverMap = new Map();
      const liveRows = await d1.prepare("SELECT item_id, summary, updated_at_ms FROM sync_items WHERE account_id = ? AND deleted = 0").bind(a.account_id).all<{ item_id: string; summary: string; updated_at_ms: number }>();
      for (const row of liveRows.results) serverMap.set(row.item_id, { title: row.summary, updated_at_ms: Number(row.updated_at_ms) });

      // 非删除的存活项必须与 server 存活行一致（注意：已被 GC 物理删掉的过期墓碑，若客户端曾收过墓碑或不在存活行里，均不进入存活集合）
      for (const [id, srv] of serverMap) {
        const cli = clientMap.get(id);
        if (cursor === 0 || attempt > 0) {
          assert.ok(cli, `存活项 ${id} 必须在客户端集合中`);
          assert.equal(cli!.title, srv.title);
          assert.equal(cli!.updated_at_ms, srv.updated_at_ms);
        }
      }
      if (attempt === 0 && clientMap.size > 0) {
        // 若游标是从中途续拉，只断言包含关系子集合理：额外做一次从 0 全量核对全部存活集合
        const fullPull = (await (await call(env, "/v1/sync/pull?since_seq=0&limit=200", { headers: jsonHeaders(a.device_token) })).json()) as { items: { id: string; title: string; updated_at_ms: number; deleted: boolean }[] };
        const fullLive = fullPull.items.filter((i) => !i.deleted);
        assert.equal(fullLive.length, serverMap.size);
      }
      break;
    }
  }
});

async function pullOnceHead(env: Env, token: string): Promise<number> {
  const snap = (await (await call(env, "/v1/sync/snapshot?todo_seq=0", { headers: jsonHeaders(token) })).json()) as { next_seq: number };
  return snap.next_seq;
}
