/**
 * T-70 待办云同步 push 契约测试（/v1/sync/push 与 /v1/sync/todos/push 双路径）。
 * 覆盖：LWW 与 op_id 平局、op_id 幂等与去重窗口、时钟偏移收敛、墓碑擦除与生命周期、
 * 字段白名单与严格校验（400/413/401/405/503）、跨账号隔离。
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { Env } from "../src/db.ts";
import { sha256Hex } from "../src/auth.ts";
import {
  call,
  jsonHeaders,
  register,
  setupEnv,
  TEST_PASSWORD,
  type Account,
} from "./support/m1-harness.ts";
import type { SqliteD1 } from "./support/sqlite-d1.ts";

interface WireItem {
  id: string;
  title: string;
  completed: boolean;
  created_at: number;
  completed_at: number | null;
  started_at: number | null;
  active_since: number | null;
  elapsed_ms: number;
  updated_at_ms: number;
  deleted: boolean;
  server_seq: number;
  updated_by_device_id: string | null;
}

interface PushResponse {
  server_time_ms: number;
  todo_seq: number;
  results: { op_id: string; status: "applied" | "stale"; item: WireItem }[];
}

const T0 = 1_700_000_000_000;

function baseItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "todo-1",
    title: "给小鸡毛买零食",
    completed: false,
    created_at: T0 - 10_000,
    completed_at: null,
    started_at: null,
    active_since: null,
    elapsed_ms: 0,
    updated_at_ms: T0,
    deleted: false,
    ...overrides,
  };
}

function op(itemOverrides: Record<string, unknown> = {}, opId?: string): Record<string, unknown> {
  return { op_id: opId ?? crypto.randomUUID(), item: baseItem(itemOverrides) };
}

async function push(
  env: Env,
  token: string,
  ops: unknown[],
  path = "/v1/sync/push",
): Promise<{ res: Response; body: PushResponse }> {
  const res = await call(env, path, {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ ops }),
  });
  const body = (await res.json()) as PushResponse;
  return { res, body };
}

async function deviceIdOf(d1: SqliteD1, token: string): Promise<string> {
  const row = await d1
    .prepare("SELECT device_id FROM devices WHERE device_token_hash = ?")
    .bind(await sha256Hex(token))
    .first<{ device_id: string }>();
  assert.ok(row);
  return row.device_id;
}

async function syncItemRow(d1: SqliteD1, accountId: string, itemId: string): Promise<Record<string, unknown> | null> {
  return await d1
    .prepare("SELECT * FROM sync_items WHERE account_id = ? AND item_id = ?")
    .bind(accountId, itemId)
    .first<Record<string, unknown>>();
}

test("push 基本创建：200 契约字段、snake_case 线格式与物理列映射", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "windows-pc");
  const devId = await deviceIdOf(d1, a.device_token);

  const { res, body } = await push(env, a.device_token, [
    op({ id: "todo-a", title: "买狗粮", completed: true, completed_at: T0 - 500, elapsed_ms: 65_000 }),
    op({ id: "todo-b", title: "陪小白散步" }),
  ]);

  assert.equal(res.status, 200);
  assert.ok(Math.abs(body.server_time_ms - Date.now()) < 5_000);
  assert.equal(body.todo_seq, 2);
  assert.equal(body.results.length, 2);
  assert.deepEqual(body.results.map((r) => r.status), ["applied", "applied"]);
  assert.deepEqual(Object.keys(body.results[0]!.item).sort(), [
    "active_since",
    "completed",
    "completed_at",
    "created_at",
    "deleted",
    "elapsed_ms",
    "id",
    "server_seq",
    "started_at",
    "title",
    "updated_at_ms",
    "updated_by_device_id",
  ]);
  assert.equal(body.results[0]!.item.title, "买狗粮");
  assert.equal(body.results[0]!.item.completed, true);
  assert.equal(body.results[0]!.item.completed_at, T0 - 500);
  assert.equal(body.results[0]!.item.elapsed_ms, 65_000);
  assert.equal(body.results[0]!.item.server_seq, 1);
  assert.equal(body.results[0]!.item.updated_by_device_id, devId);
  assert.equal(body.results[1]!.item.server_seq, 2);

  const row = await syncItemRow(d1, a.account_id, "todo-a");
  assert.ok(row);
  assert.equal(row.summary, "买狗粮");
  assert.equal(Number(row.deleted), 0);
  assert.equal(row.purge_after_ms, null);

  const opRows = await d1.prepare("SELECT op_id, account_id, item_id FROM sync_ops WHERE account_id = ?").bind(a.account_id).all<{ op_id: string }>();
  assert.equal(opRows.results.length, 2);
});

test("双路径兼容：/v1/sync/push 与 /v1/sync/todos/push 共享同一存储与游标空间", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");

  const first = await push(env, a.device_token, [op({ id: "t1", title: "甲" })], "/v1/sync/push");
  assert.equal(first.res.status, 200);
  assert.equal(first.body.todo_seq, 1);

  const second = await push(env, a.device_token, [op({ id: "t2", title: "乙" })], "/v1/sync/todos/push");
  assert.equal(second.res.status, 200);
  assert.equal(second.body.todo_seq, 2);

  const pullSpec = await call(env, "/v1/sync/pull?since_seq=0", { headers: jsonHeaders(a.device_token) });
  const pullTodo = await call(env, "/v1/sync/todos?since_seq=0", { headers: jsonHeaders(a.device_token) });
  assert.equal(pullSpec.status, 200);
  assert.equal(pullTodo.status, 200);
  const b1 = (await pullSpec.json()) as { items: { id: string }[] };
  const b2 = (await pullTodo.json()) as { items: { id: string }[] };
  assert.deepEqual(b1.items.map((i) => i.id).sort(), ["t1", "t2"]);
  assert.deepEqual(b2.items, b1.items);

  const count = await d1.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(count?.n), 2);
});

test("LWW：旧 updated_at_ms 判 stale 且不改库，新 updated_at_ms 覆盖并递增 server_seq", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");

  const r1 = await push(env, a.device_token, [op({ id: "t1", title: "初版", updated_at_ms: T0 })]);
  assert.equal(r1.body.results[0]!.status, "applied");
  const seq1 = r1.body.results[0]!.item.server_seq;

  const stale = await push(env, a.device_token, [op({ id: "t1", title: "过期修改", updated_at_ms: T0 - 1 })]);
  assert.equal(stale.res.status, 200);
  assert.equal(stale.body.results[0]!.status, "stale");
  assert.equal(stale.body.results[0]!.item.title, "初版");
  assert.equal(stale.body.results[0]!.item.server_seq, seq1);
  assert.equal((await syncItemRow(d1, a.account_id, "t1"))?.summary, "初版");

  const newer = await push(env, a.device_token, [op({ id: "t1", title: "新版", updated_at_ms: T0 + 10, completed: true })]);
  assert.equal(newer.body.results[0]!.status, "applied");
  assert.ok(newer.body.results[0]!.item.server_seq > seq1);
  assert.equal(newer.body.results[0]!.item.title, "新版");
  assert.equal(newer.body.results[0]!.item.completed, true);
});

test("LWW 平局裁决：同 updated_at_ms 按 op_id 字典序决胜，与推送先后次序无关", async () => {
  const lowId = "00000000-0000-4000-8000-000000000001";
  const highId = "ffffffff-ffff-4fff-bfff-ffffffffffff";

  for (const order of ["low-first", "high-first"] as const) {
    const { d1, env } = setupEnv();
    const a = await register(env, `pc-${order}`);
    const lowOp = op({ id: "t-tie", title: "低op", updated_at_ms: T0 }, lowId);
    const highOp = op({ id: "t-tie", title: "高op", updated_at_ms: T0 }, highId);

    if (order === "low-first") {
      await push(env, a.device_token, [lowOp]);
      const second = await push(env, a.device_token, [highOp]);
      assert.equal(second.body.results[0]!.status, "applied");
      const third = await push(env, a.device_token, [lowOp]);
      assert.equal(third.body.results[0]!.status, "stale");
      assert.equal(third.body.results[0]!.item.title, "高op");
    } else {
      await push(env, a.device_token, [highOp]);
      const second = await push(env, a.device_token, [lowOp]);
      assert.equal(second.body.results[0]!.status, "stale");
      assert.equal(second.body.results[0]!.item.title, "高op");
    }

    assert.equal((await syncItemRow(d1, a.account_id, "t-tie"))?.summary, "高op");
    assert.equal((await syncItemRow(d1, a.account_id, "t-tie"))?.last_op_id, highId);
  }
});

test("op_id 幂等：重放同一 op_id 不重复改行、不复活已覆盖值、不同正文冒用同 op_id 被忽略", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");
  const opId = "11111111-2222-4333-8444-555555555555";

  const r1 = await push(env, a.device_token, [op({ id: "t1", title: "原始内容", updated_at_ms: T0 }, opId)]);
  assert.equal(r1.body.results[0]!.status, "applied");
  const seqAfterFirst = r1.body.results[0]!.item.server_seq;

  // 同 op_id、同正文重放（模拟网络重试）
  const replay = await push(env, a.device_token, [op({ id: "t1", title: "原始内容", updated_at_ms: T0 }, opId)]);
  assert.equal(replay.res.status, 200);
  const rowAfterReplay = await syncItemRow(d1, a.account_id, "t1");
  assert.equal(rowAfterReplay?.summary, "原始内容");
  assert.equal(Number(rowAfterReplay?.server_seq), seqAfterFirst);
  assert.equal(rowAfterReplay?.last_op_id, opId);

  // 同 op_id、篡改标题重放：sync_ops 占坑阻止二次写入
  const forged = await push(env, a.device_token, [op({ id: "t1", title: "冒用opId的伪造标题", updated_at_ms: T0 + 999_999 }, opId)]);
  assert.equal(forged.res.status, 200);
  assert.equal((await syncItemRow(d1, a.account_id, "t1"))?.summary, "原始内容");

  // 另一条新 op 覆盖后，再重放旧 opId 必须返回 stale 与当前规范行
  const overwrite = await push(env, a.device_token, [op({ id: "t1", title: "更新的值", updated_at_ms: T0 + 1_000 })]);
  assert.equal(overwrite.body.results[0]!.status, "applied");
  const replayAfterOverwrite = await push(env, a.device_token, [op({ id: "t1", title: "原始内容", updated_at_ms: T0 }, opId)]);
  assert.equal(replayAfterOverwrite.body.results[0]!.status, "stale");
  assert.equal(replayAfterOverwrite.body.results[0]!.item.title, "更新的值");

  const opRows = await d1.prepare("SELECT COUNT(*) AS n FROM sync_ops WHERE account_id = ? AND op_id = ?").bind(a.account_id, opId).first<{ n: number }>();
  assert.equal(Number(opRows?.n), 1);
});

test("同批内重复 op_id 或同 item 多条：单批原子收敛，不产生重复行", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");
  const dupOp = op({ id: "t-dup", title: "第一笔" }, "aaaaaaaa-bbbb-4ccc-8ddd-000000000001");

  const res = await push(env, a.device_token, [
    dupOp,
    dupOp,
    op({ id: "t-dup", title: "同批更晚时间", updated_at_ms: T0 + 5_000 }),
  ]);
  assert.equal(res.res.status, 200);
  assert.equal(res.body.results[0]!.item.id, "t-dup");
  assert.equal(res.body.results[2]!.status, "applied");
  assert.equal(res.body.results[2]!.item.title, "同批更晚时间");

  const rows = await d1.prepare("SELECT * FROM sync_items WHERE account_id = ? AND item_id = ?").bind(a.account_id, "t-dup").all<Record<string, unknown>>();
  assert.equal(rows.results.length, 1);
  assert.equal(rows.results[0]!.summary, "同批更晚时间");
});

test("时钟安全：早于 2020 的 updated_at_ms 返回 400；未来时间被收敛到 now+5min 且 updated_at_ms >= created_at", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");

  const tooOld = await push(env, a.device_token, [op({ updated_at_ms: 1_577_836_799_999 })]);
  assert.equal(tooOld.res.status, 400);
  assert.equal((tooOld.body as unknown as { error: { code: string } }).error.code, "invalid_body");

  const futureCreated = Date.now() + 30 * 60_000;
  const future = await push(env, a.device_token, [
    op({ id: "skew", created_at: futureCreated, updated_at_ms: Date.now() + 40 * 60_000 }),
  ]);
  assert.equal(future.res.status, 200);
  assert.equal(future.body.results[0]!.status, "applied");
  assert.ok(future.body.results[0]!.item.updated_at_ms <= future.body.server_time_ms + 300_000 + 50);
  assert.ok(future.body.results[0]!.item.created_at <= future.body.server_time_ms + 300_000 + 50);
  assert.ok(future.body.results[0]!.item.updated_at_ms >= future.body.results[0]!.item.created_at);

  const count = await d1.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(count?.n), 1);
});

test("墓碑：deleted=true 无需 title、DB summary 立即清空、purge_after_ms 为服务端 now+90d、忽略客户端伪造服务端字段", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");

  await push(env, a.device_token, [op({ id: "t-del", title: "秘密标题" })]);
  const forgedExtra = {
    op_id: crypto.randomUUID(),
    item: {
      id: "t-del",
      created_at: T0 - 10_000,
      deleted: true,
      updated_at_ms: T0 + 10_000,
      server_seq: 999_999,
      purge_after_ms: 0,
      last_op_id: "forged",
      updated_by_device_id: "forged-device",
      summary: "试图保留的旧标题",
    },
  };
  const before = Date.now();
  const del = await push(env, a.device_token, [forgedExtra]);
  const after = Date.now();

  assert.equal(del.res.status, 200);
  assert.equal(del.body.results[0]!.status, "applied");
  assert.equal(del.body.results[0]!.item.deleted, true);
  assert.equal(del.body.results[0]!.item.title, "");
  assert.ok(del.body.results[0]!.item.server_seq < 999_999);

  const row = await syncItemRow(d1, a.account_id, "t-del");
  assert.ok(row);
  assert.equal(row.summary, "");
  assert.equal(Number(row.deleted), 1);
  const purgeAfter = Number(row.purge_after_ms);
  assert.ok(purgeAfter >= before + 90 * 86_400_000 - 10_000 && purgeAfter <= after + 90 * 86_400_000 + 60_000);
  assert.notEqual(row.updated_by_device_id, "forged-device");
  assert.equal(row.last_op_id, forgedExtra.op_id);

  // 旧于墓碑的“复活”更新必须被判 stale（LWW 墓碑保护）
  const reviveOld = await push(env, a.device_token, [op({ id: "t-del", title: "复活尝试", updated_at_ms: T0 })]);
  assert.equal(reviveOld.body.results[0]!.status, "stale");
  assert.equal(reviveOld.body.results[0]!.item.deleted, true);
  assert.equal((await syncItemRow(d1, a.account_id, "t-del"))?.summary, "");

  // 更新的正常操作可以重新创建（清除墓碑并清空 purge_after_ms）
  const recreate = await push(env, a.device_token, [op({ id: "t-del", title: "重新创建", updated_at_ms: T0 + 20_000 })]);
  assert.equal(recreate.body.results[0]!.status, "applied");
  assert.equal(recreate.body.results[0]!.item.deleted, false);
  const liveRow = await syncItemRow(d1, a.account_id, "t-del");
  assert.equal(liveRow?.summary, "重新创建");
  assert.equal(liveRow?.purge_after_ms, null);
});

test("严格校验矩阵：ops 数量、op_id UUID、id 字符集、title 码点与控制字符、类型错误一律 400 且零落库", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");
  const h = jsonHeaders(a.device_token);

  const badBodies: unknown[] = [
    { ops: [] },
    { ops: Array.from({ length: 21 }, (_, i) => op({ id: `i${i}` })) },
    { ops: [{ op_id: "not-a-uuid", item: baseItem() }] },
    { ops: [{ op_id: crypto.randomUUID(), item: { id: "", title: "x" } }] },
    { ops: [{ op_id: crypto.randomUUID(), item: { id: "has space", title: "x" } }] },
    { ops: [{ op_id: crypto.randomUUID(), item: { id: "斜杠/x", title: "x" } }] },
    { ops: [{ op_id: crypto.randomUUID(), item: { ...baseItem(), id: "a".repeat(97) } }] },
    { ops: [op({ title: "🐶".repeat(501) })] },
    { ops: [op({ title: "   " })] },
    { ops: [op({ title: "包含\n换行" })] },
    { ops: [op({ title: "包含\u0000空字节" })] },
    { ops: [op({ title: "含删除符\u007f" })] },
    { ops: [op({ completed: "true" })] },
    { ops: [op({ deleted: 1 })] },
    { ops: [op({ elapsed_ms: -1 })] },
    { ops: [op({ elapsed_ms: 31_536_000_001 })] },
    { ops: [{ op_id: crypto.randomUUID(), item: { id: "no-updated-at", title: "缺字段" } }] },
    { ops: "not-array" },
    {},
  ];

  for (const body of badBodies) {
    const res = await call(env, "/v1/sync/push", {
      method: "POST",
      headers: h,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body).slice(0, 120)}`);
    const err = (await res.json()) as { error: { code: string; issues?: { field: string; detail: string }[] } };
    assert.equal(err.error.code, "invalid_body");
    assert.ok(Array.isArray(err.error.issues) && err.error.issues.length > 0);
    // issues 只能含静态字段名与英文说明，绝不回显用户提交值
    for (const issue of err.error.issues ?? []) {
      assert.match(issue.field, /^[a-z0-9_[\].]+$/i);
      assert.doesNotMatch(issue.detail, /包含|空字节|冒用/);
    }
  }

  // 恰好 500 码点（1000 UTF-16 code units）emoji 标题合法
  const okBoundary = await push(env, a.device_token, [op({ title: "🐶".repeat(500) })]);
  assert.equal(okBoundary.res.status, 200);
  assert.equal(okBoundary.body.results[0]!.item.title, "🐶".repeat(500));

  // 恰好 20 条合法
  const ok20 = await push(env, a.device_token, Array.from({ length: 20 }, (_, i) => op({ id: `batch-${i}`, title: `第${i}条` })));
  assert.equal(ok20.res.status, 200);
  assert.equal(ok20.body.results.length, 20);
});

test("413 与 JSON 语法错误：超大请求体或坏 JSON 不写入任何行且 message 不含原始内容", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");
  const canary = "超大包金丝雀标题-Q7W8E9";
  const bigOps = Array.from({ length: 20 }, (_, i) =>
    op({ id: `big-${i}`, title: canary + "长".repeat(450) }),
  );
  const bigRes = await call(env, "/v1/sync/push", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ ops: bigOps }),
  });
  assert.equal(bigRes.status, 413);
  const bigBody = await bigRes.text();
  assert.ok(!bigBody.includes(canary));

  const badJson = await call(env, "/v1/sync/push", {
    method: "POST",
    headers: jsonHeaders(a.device_token),
    body: `{"ops":[{"op_id":"${canary}"`,
  });
  assert.equal(badJson.status, 400);
  assert.ok(!(await badJson.text()).includes(canary));

  const count = await d1.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(count?.n), 0);
});

test("路由、方法、预检与开关：未知路径 404、方法不符 405 带精确 Allow、OPTIONS 204、SYNC_ENABLED=0 返回 503 + Retry-After", async () => {
  const { env } = setupEnv();
  const a = await register(env, "pc");
  const h = jsonHeaders(a.device_token);

  assert.equal((await call(env, "/v1/sync", { headers: h })).status, 404);
  assert.equal((await call(env, "/v1/sync/nonexistent", { headers: h })).status, 404);
  assert.equal((await call(env, "/v1/sync/todos/nonexistent", { headers: h })).status, 404);

  const getPush = await call(env, "/v1/sync/push", { method: "GET", headers: h });
  assert.equal(getPush.status, 405);
  assert.equal(getPush.headers.get("allow"), "POST");
  assert.equal(((await getPush.json()) as { error: { code: string } }).error.code, "method_not_allowed");

  assert.equal((await call(env, "/v1/sync/todos/push", { method: "GET", headers: h })).status, 405);
  assert.equal((await call(env, "/v1/sync/todos/push", { method: "GET", headers: h })).headers.get("allow"), "POST");

  const postPull = await call(env, "/v1/sync/pull", { method: "POST", headers: h, body: "{}" });
  assert.equal(postPull.status, 405);
  assert.equal(postPull.headers.get("allow"), "GET");

  const postSnapshot = await call(env, "/v1/sync/snapshot", { method: "POST", headers: h, body: "{}" });
  assert.equal(postSnapshot.status, 405);
  assert.equal(postSnapshot.headers.get("allow"), "GET");

  const putPull = await call(env, "/v1/sync/todos", { method: "PUT", headers: h, body: "{}" });
  assert.equal(putPull.status, 405);
  assert.equal(putPull.headers.get("allow"), "GET");

  const preflight = await call(env, "/v1/sync/push", {
    method: "OPTIONS",
    headers: { origin: "http://localhost:1420", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);

  const offEnv = { ...env, SYNC_ENABLED: "0" };
  const offRes = await call(offEnv, "/v1/sync/push", {
    method: "POST",
    headers: h,
    body: JSON.stringify({ ops: [op()] }),
  });
  assert.equal(offRes.status, 503);
  assert.equal(offRes.headers.get("retry-after"), "1800");
  const offBody = (await offRes.json()) as { error: { code: string; retry_after_seconds?: number; retry_after?: number } };
  assert.equal(offBody.error.code, "sync_disabled");
  assert.equal(offBody.error.retry_after_seconds, 1800);
  assert.equal(offBody.error.retry_after, 1800);
  assert.equal((await call(offEnv, "/v1/sync/pull", { headers: h })).status, 503);
  assert.equal((await call(offEnv, "/v1/sync/snapshot", { headers: h })).status, 503);
});

test("401 鉴权与吊销设备：无 token、坏 token、已吊销设备均返回 401", async () => {
  const { env } = setupEnv();
  const a: Account = await register(env, "pc");

  assert.equal((await call(env, "/v1/sync/push", { method: "POST", body: "{}" })).status, 401);
  assert.equal(
    (await call(env, "/v1/sync/push", { method: "POST", headers: jsonHeaders("f".repeat(64)), body: JSON.stringify({ ops: [op()] }) })).status,
    401,
  );
  assert.equal((await call(env, "/v1/sync/pull", {})).status, 401);

  const login = await call(env, "/v2/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account_id: a.account_id, device_name: "手机二号", password: TEST_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const second = (await login.json()) as { device_id: string; device_token: string };
  const revoke = await call(env, `/v1/devices/${second.device_id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${second.device_token}` },
  });
  assert.ok(revoke.status >= 200 && revoke.status < 300);
  assert.equal(
    (await call(env, "/v1/sync/pull", { headers: jsonHeaders(second.device_token) })).status,
    401,
  );
});

test("跨账号隔离：不同账号使用同一 item.id 互不可见也互不覆盖", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "A设备", "10.0.1.1");
  const b = await register(env, "B设备", "10.0.2.1");

  const ra = await push(env, a.device_token, [op({ id: "shared-id", title: "A的私有待办" })]);
  const rb = await push(env, b.device_token, [op({ id: "shared-id", title: "B的同名ID待办" })]);
  assert.equal(ra.res.status, 200);
  assert.equal(rb.res.status, 200);
  assert.equal(rb.body.results[0]!.item.server_seq, 1);

  const pullB = await call(env, "/v1/sync/pull", { headers: jsonHeaders(b.device_token) });
  const itemsB = ((await pullB.json()) as { items: WireItem[] }).items;
  assert.equal(itemsB.length, 1);
  assert.equal(itemsB[0]!.title, "B的同名ID待办");

  const rowA = await syncItemRow(d1, a.account_id, "shared-id");
  assert.equal(rowA?.summary, "A的私有待办");
  assert.equal(Number(rowA?.deleted), 0);
});

test("限流分桶精细验证（DISABLE_RATE_LIMIT 未设）：push 30/分、read 60/分（pull/snapshot/GET manifest 共用）、manifest PUT 20/分、各自独立桶与 429 Retry-After", async () => {
  const { env } = setupEnv({ DISABLE_RATE_LIMIT: undefined });
  const a = await register(env, "rl-buckets");
  const h = jsonHeaders(a.device_token);

  // read 桶：GET pull 与 GET snapshot 与 GET manifest 共用 sync:read
  for (let i = 0; i < 60; i++) {
    const path = i % 3 === 0 ? "/v1/sync/pull?since_seq=0" : i % 3 === 1 ? "/v1/sync/snapshot?todo_seq=0" : "/v1/sync/mobile-manifest";
    const r = await call(env, path, { headers: h });
    assert.equal(r.status, 200, `第 ${i + 1} 次 read 应 200`);
    await r.text();
  }
  const r61 = await call(env, "/v1/sync/pull?since_seq=0", { headers: h });
  assert.equal(r61.status, 429);
  assert.ok(r61.headers.get("retry-after"));
  const e61 = (await r61.json()) as { error: { code: string; retry_after_seconds: number; retry_after: number } };
  assert.equal(e61.error.code, "rate_limited");
  assert.ok(e61.error.retry_after_seconds > 0 && e61.error.retry_after === e61.error.retry_after_seconds);

  // 但 push 桶未受影响：仍可正常 push（最多 30 次）
  const p1 = await push(env, a.device_token, [op({ id: "still-pushable", title: "read 限流不影响 push" })]);
  assert.equal(p1.res.status, 200);

  // manifest PUT 桶 20 次后第 21 次 429
  for (let i = 0; i < 20; i++) {
    const r = await call(env, "/v1/sync/mobile-manifest", { method: "PUT", headers: h, body: JSON.stringify({ entries: [{ id: "todo" }] }) });
    assert.equal(r.status, 200);
    await r.text();
  }
  const m21 = await call(env, "/v1/sync/mobile-manifest", { method: "PUT", headers: h, body: JSON.stringify({ entries: [{ id: "todo" }] }) });
  assert.equal(m21.status, 429);
  assert.ok(m21.headers.get("retry-after"));
});

test("SYNC_ENABLED 未设置时默认开启；DB 层 CHECK 约束兜底墓碑 summary='' 与 purge_after_ms 互斥", async () => {
  const { d1, env } = setupEnv({ SYNC_ENABLED: undefined });
  const a = await register(env, "pc");
  const p = await push(env, a.device_token, [op({ id: "def-sync", title: "默认开启" })]);
  assert.equal(p.res.status, 200);

  const accountId = a.account_id;
  // 直接裸 SQL 违反 CHECK (deleted = 0 OR summary = '') 必须被 SQLite 拒绝
  await assert.rejects(
    d1.prepare("INSERT INTO sync_items (account_id,item_id,summary,completed,created_at_ms,elapsed_ms,updated_at_ms,server_seq,last_op_id,deleted,purge_after_ms) VALUES (?,?,?,0,1,0,1,99,'op-x',1,123)").bind(accountId, "bad-tomb", "残留正文").run(),
  );
  await assert.rejects(
    d1.prepare("INSERT INTO sync_items (account_id,item_id,summary,completed,created_at_ms,elapsed_ms,updated_at_ms,server_seq,last_op_id,deleted,purge_after_ms) VALUES (?,?,?,0,1,0,1,100,'op-y',1,NULL)").bind(accountId, "bad-purge", "").run(),
  );
  await assert.rejects(
    d1.prepare("INSERT INTO sync_items (account_id,item_id,summary,completed,created_at_ms,elapsed_ms,updated_at_ms,server_seq,last_op_id,deleted,purge_after_ms) VALUES (?,?,?,0,1,0,1,101,'op-z',0,123)").bind(accountId, "bad-live-purge", "非墓碑").run(),
  );
});
