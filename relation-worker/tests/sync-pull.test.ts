/**
 * T-70 待办云同步 pull / snapshot / reset / GC / 清除云端数据测试。
 * 覆盖：keyset 分页不丢不漏、游标游隙（server_seq 空洞）、48KB 页字节预算、
 * reset_required 三种 reset_reason（cursor 0 永不重置）、无空洞 GC 墓碑推进、
 * DELETE /v1/sync/data 防回填。
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { Env } from "../src/db.ts";
import { runSyncGcIfDue } from "../src/sync.ts";
import { call, jsonHeaders, register, setupEnv } from "./support/m1-harness.ts";
import type { SqliteD1 } from "./support/sqlite-d1.ts";

interface WireItem {
  id: string;
  title: string;
  deleted: boolean;
  server_seq: number;
  updated_at_ms: number;
}

interface PullBody {
  server_time_ms: number;
  items: WireItem[];
  next_seq: number;
  has_more: boolean;
  reset_required: boolean;
  reset_reason: string | null;
}

interface SnapshotBody {
  server_time_ms: number;
  todo_seq: number;
  next_seq: number;
  todo_has_more: boolean;
  reset_required: boolean;
  reset_reason: string | null;
  todos: WireItem[];
  mobile_manifest: { seq: number; updated_at_ms: number; entries: unknown[] };
}

const T0 = 1_700_000_000_000;

async function pushOps(env: Env, token: string, ops: Record<string, unknown>[]): Promise<void> {
  const res = await call(env, "/v1/sync/push", {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ ops }),
  });
  assert.equal(res.status, 200, await res.clone().text());
}

function itemOp(id: string, title: string, updatedAtMs: number, deleted = false): Record<string, unknown> {
  return {
    op_id: crypto.randomUUID(),
    item: {
      id,
      title: deleted ? "" : title,
      completed: false,
      created_at: T0,
      completed_at: null,
      started_at: null,
      active_since: null,
      elapsed_ms: 0,
      updated_at_ms: updatedAtMs,
      deleted,
    },
  };
}

async function pullOnce(env: Env, token: string, query: string, path = "/v1/sync/pull"): Promise<PullBody> {
  const res = await call(env, `${path}${query}`, { headers: jsonHeaders(token) });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as PullBody;
}

test("空库 pull：默认游标 0、limit 默认 50、reset_required=false、next_seq 回显 0", async () => {
  const { env } = setupEnv();
  const a = await register(env, "pc");
  const body = await pullOnce(env, a.device_token, "");
  assert.deepEqual(body.items, []);
  assert.equal(body.next_seq, 0);
  assert.equal(body.has_more, false);
  assert.equal(body.reset_required, false);
  assert.equal(body.reset_reason, null);
});

test("keyset 分页与游标游隙：更新旧行导致 server_seq 空洞时 next_seq 是唯一正确游标，不丢不重", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");

  await pushOps(env, a.device_token, [
    itemOp("A", "A1", T0 + 1),
    itemOp("B", "B1", T0 + 2),
    itemOp("C", "C1", T0 + 3),
  ]);
  // A 被更新：sync_items 中 A 的 server_seq 变为 4，1 位置变成空洞
  await pushOps(env, a.device_token, [itemOp("A", "A2", T0 + 100)]);
  await pushOps(env, a.device_token, [itemOp("D", "D1", T0 + 101)]);

  // 游标 3（B/C 之后，A 更新前的旧游标）拉到 A2（server_seq=4）与 D（server_seq=5）
  const tail = await pullOnce(env, a.device_token, "?since_seq=3&limit=10");
  assert.deepEqual(tail.items.map((i) => i.id), ["A", "D"]);
  assert.deepEqual(tail.items.map((i) => i.title), ["A2", "D1"]);
  assert.equal(tail.next_seq, tail.items[tail.items.length - 1]!.server_seq);
  assert.equal(tail.has_more, false);

  // 完整翻页收集：每页 limit=2
  const collected: WireItem[] = [];
  let cursor = 0;
  for (let guard = 0; guard < 20; guard++) {
    const page = await pullOnce(env, a.device_token, `?since_seq=${cursor}&limit=2`);
    for (const it of page.items) {
      assert.ok(it.server_seq > cursor, "本页每条 server_seq 必须严格大于请求游标");
      cursor = it.server_seq;
    }
    assert.equal(page.next_seq, page.items.length > 0 ? page.items[page.items.length - 1]!.server_seq : cursor);
    collected.push(...page.items);
    if (!page.has_more) break;
    assert.ok(page.next_seq > 0);
  }
  assert.deepEqual(collected.map((i) => i.id).sort(), ["A", "B", "C", "D"]);
  assert.equal(new Set(collected.map((i) => i.id)).size, 4);

  // 空页回显请求游标（保持游标不后退）
  const head = await d1.prepare("SELECT sync_seq FROM sync_state WHERE account_id = ?").bind(a.account_id).first<{ sync_seq: number }>();
  const emptyPage = await pullOnce(env, a.device_token, `?since_seq=${Number(head?.sync_seq) + 0}`);
  assert.equal(emptyPage.items.length, 0);
  assert.equal(emptyPage.has_more, false);
  assert.equal(emptyPage.next_seq, Number(head?.sync_seq));
  assert.equal(emptyPage.reset_required, false);

  // 空页且游标合法但小于 head 且中间有行的情况由分页保证；游标恰等于 head 时 next_seq 原样回显
  const exactHead = Number(head?.sync_seq);
  const echo = await pullOnce(env, a.device_token, `?since_seq=${exactHead}`);
  assert.equal(echo.next_seq, exactHead);
});

test("pull 查询参数严格校验：limit 边界 1..200 越界 400、非整数 400、重复参数与未知参数 400、负数游标 400", async () => {
  const { env } = setupEnv();
  const a = await register(env, "pc");
  const h = jsonHeaders(a.device_token);

  for (const q of [
    "?limit=0",
    "?limit=201",
    "?limit=-1",
    "?limit=1.5",
    "?limit=abc",
    "?limit=",
    "?limit=10&limit=10",
    "?since_seq=1&since_seq=2",
    "?since_seq=-1",
    "?since_seq=abc",
    "?foo=1",
    "?limit=99999999999999999999",
  ]) {
    const res = await call(env, `/v1/sync/pull${q}`, { headers: h });
    assert.equal(res.status, 400, `query ${q} 应返回 400`);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "invalid_body");
  }

  for (const q of ["", "?limit=1", "?limit=200", `?since_seq=${"9".repeat(15)}`]) {
    const res = await call(env, `/v1/sync/pull${q}`, { headers: h });
    assert.equal(res.status, 200, `合法 query ${q} 应 200`);
  }
  for (const q of ["?todo_seq=-1", "?todo_seq=abc", "?manifest_seq=-3", "?extra=1"]) {
    const res = await call(env, `/v1/sync/snapshot${q}`, { headers: h });
    assert.equal(res.status, 400, `snapshot query ${q} 应 400`);
  }
});

test("snapshot 契约：返回全局 todo_seq（仅诊断）、next_seq（游标）与完整 mobile_manifest，与 GET manifest 一致", async () => {
  const { env } = setupEnv();
  const a = await register(env, "pc");
  await pushOps(env, a.device_token, Array.from({ length: 5 }, (_, i) => itemOp(`s-${i}`, `事项${i}`, T0 + i)));

  const putM = await call(env, "/v1/sync/mobile-manifest", {
    method: "PUT",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ entries: [{ id: "todo", name: "客户端乱写", kind: "x", route: "https://bad" }] }),
  });
  assert.equal(putM.status, 200);

  const snapRes = await call(env, "/v1/sync/snapshot?todo_seq=0&manifest_seq=0", { headers: jsonHeaders(a.device_token) });
  assert.equal(snapRes.status, 200);
  const snap = (await snapRes.json()) as SnapshotBody;
  assert.equal(snap.todo_seq, 5);
  assert.equal(snap.next_seq, snap.todos[snap.todos.length - 1]!.server_seq);
  assert.equal(snap.todos.length, 5);
  assert.equal(snap.todo_has_more, false);
  assert.equal(snap.reset_required, false);
  assert.equal(snap.reset_reason, null);
  assert.equal(snap.mobile_manifest.seq, 1);
  assert.deepEqual(snap.mobile_manifest.entries, [{ id: "todo", kind: "builtin", name: "待办", route: "todo" }]);

  const mGet = await (await call(env, "/v1/sync/mobile-manifest", { headers: jsonHeaders(a.device_token) })).json();
  assert.deepEqual(snap.mobile_manifest, mGet);
});

test("48KB 响应预算：100 条 500 字中文长标题分页返回，单响应严格 <64KB 且跨页合并不丢一行", async () => {
  const { env } = setupEnv();
  const a = await register(env, "pc");

  const baseTitle = "狗".repeat(490) + "-金丝尾-";
  for (let start = 0; start < 100; start += 8) {
    const count = Math.min(8, 100 - start);
    await pushOps(
      env,
      a.device_token,
      Array.from({ length: count }, (_, k) => {
        const idx = start + k;
        const id = `long-${String(idx).padStart(3, "0")}`;
        return itemOp(id, baseTitle + String(idx), T0 + idx);
      }),
    );
  }

  const ids: string[] = [];
  let cursor = 0;
  let firstSnapshotSeq = 0;
  for (let pages = 0; pages < 50; pages++) {
    const res = await call(env, `/v1/sync/snapshot?todo_seq=${cursor}&manifest_seq=0`, { headers: jsonHeaders(a.device_token) });
    assert.equal(res.status, 200);
    const rawText = await res.text();
    const byteLen = Buffer.byteLength(rawText, "utf8");
    assert.ok(byteLen < 64 * 1024, `snapshot 响应 ${byteLen}B 必须 < 64KB（桌面桥响应上限）`);
    const snap = JSON.parse(rawText) as SnapshotBody;
    assert.equal(snap.reset_required, false);
    for (const t of snap.todos) {
      const expectedSuffix = String(Number(t.id.slice(5)));
      assert.equal(t.title, baseTitle + expectedSuffix);
      assert.ok(!t.title.endsWith("…"), "长标题绝不能被服务端截断");
    }
    ids.push(...snap.todos.map((t) => t.id));
    if (pages === 0) {
      firstSnapshotSeq = snap.todo_seq;
      assert.ok(snap.todos.length < 100, "长标题应触发字节预算分页");
      assert.equal(snap.todo_has_more, true);
    }
    cursor = snap.next_seq;
    if (!snap.todo_has_more) break;
  }
  assert.equal(firstSnapshotSeq, 100);
  assert.equal(ids.length, 100);
  assert.equal(new Set(ids).size, 100);

  // 同时验证 pull 字节预算（长标题下 pull 响应同样 <64KB）
  const pullRes = await call(env, "/v1/sync/pull?since_seq=0&limit=200", { headers: jsonHeaders(a.device_token) });
  assert.equal(pullRes.status, 200);
  const pullText = await pullRes.text();
  assert.ok(Buffer.byteLength(pullText, "utf8") < 64 * 1024);
  const pullBody = JSON.parse(pullText) as PullBody;
  assert.equal(pullBody.has_more, true);
  assert.ok(pullBody.items.length > 0 && pullBody.items.length < 100);
});

test("reset_required：游标超前 sync_seq 返回 cursor_ahead（HTTP 200 空集 next_seq=0），从 0 全量重建绝不重置", async () => {
  const { env } = setupEnv();
  const a = await register(env, "pc");
  await pushOps(env, a.device_token, [itemOp("x1", "一", T0), itemOp("x2", "二", T0 + 1)]);

  const ahead = await pullOnce(env, a.device_token, "?since_seq=99999");
  assert.equal(ahead.reset_required, true);
  assert.equal(ahead.reset_reason, "cursor_ahead");
  assert.deepEqual(ahead.items, []);
  assert.equal(ahead.next_seq, 0);
  assert.equal(ahead.has_more, false);

  // Track 2 rebuildFromServer 从 since_seq=0 循环拉取且不检查 resetRequired——所以 0 必须永不 reset
  const rebuild: WireItem[] = [];
  let nextCursor = 0;
  for (let guard = 0; guard < 10; guard++) {
    const page = await pullOnce(env, a.device_token, `?since_seq=${nextCursor}&limit=1`);
    assert.equal(page.reset_required, false);
    rebuild.push(...page.items);
    if (page.items.length === 0 && !page.has_more) break;
    nextCursor = page.next_seq;
  }
  assert.deepEqual(rebuild.map((i) => i.id).sort(), ["x1", "x2"]);

  // snapshot 对 cursor_ahead 同样 200 + reset_required
  const snapAhead = await (await call(env, "/v1/sync/snapshot?todo_seq=777", { headers: jsonHeaders(a.device_token) })).json() as SnapshotBody;
  assert.equal(snapAhead.reset_required, true);
  assert.equal(snapAhead.reset_reason, "cursor_ahead");
  assert.deepEqual(snapAhead.todos, []);
  assert.equal(snapAhead.next_seq, 0);
});

test("无空洞 GC：仅物理清理到期墓碑（90d）与 7 天前 sync_ops，未到期墓碑不挡 floor 推进，过期游标收到 retention_expired", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");

  // t1..t5：t1(墓碑过期)、t2(存活非墓碑)、t3(墓碑未过期)、t4(存活非墓碑)、t5(最新更新游标)
  await pushOps(env, a.device_token, [
    itemOp("exp-del", "将被清理的墓碑", T0 + 1),
    itemOp("alive-1", "活着的1", T0 + 2),
    itemOp("fresh-del", "未到期墓碑", T0 + 3),
    itemOp("alive-2", "活着的2", T0 + 4),
    itemOp("exp-del", "", T0 + 5, true),
    itemOp("fresh-del", "", T0 + 6, true),
  ]);
  // 上面同批 6 个 ops：exp-del 先创建(seq1)后被墓碑(seq5)覆盖；fresh-del 先创建(seq3)后被墓碑(seq6)覆盖。
  // 把 exp-del 墓碑的 purge_after_ms 改成过去（已过期），fresh-del 保持未来（未到期）。
  await d1.prepare("UPDATE sync_items SET purge_after_ms = ? WHERE account_id = ? AND item_id = ?")
    .bind(Date.now() - 10_000, a.account_id, "exp-del")
    .run();
  await d1.prepare("UPDATE sync_ops SET created_at_ms = ? WHERE account_id = ? AND op_id IN (SELECT op_id FROM sync_ops WHERE account_id = ? LIMIT 2)")
    .bind(Date.now() - 8 * 86_400_000, a.account_id, a.account_id)
    .run();
  const opsBefore = await d1.prepare("SELECT COUNT(*) AS n FROM sync_ops WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(opsBefore?.n), 6);

  // 允许立刻触发 GC（默认 10 分钟节流）
  await d1.prepare("UPDATE sync_state SET last_cleanup_ms = 0 WHERE account_id = ?").bind(a.account_id).run();

  // 直接显式运行 GC（不受 pull 先后顺序影响），floor 精确推进到被清墓碑 exp-del 的 server_seq = 5
  const ranGc = await runSyncGcIfDue(d1, a.account_id, Date.now());
  assert.equal(ranGc, true);

  const tombstones = await d1
    .prepare("SELECT item_id, summary, server_seq, purge_after_ms FROM sync_items WHERE account_id = ? AND deleted = 1 ORDER BY server_seq")
    .bind(a.account_id)
    .all<{ item_id: string; summary: string; server_seq: number }>();
  assert.deepEqual(tombstones.results.map((r) => r.item_id), ["fresh-del"], "只删到期墓碑，未到期墓碑必须保留");
  assert.equal(tombstones.results[0]!.summary, "");

  const state = await d1.prepare("SELECT sync_seq, tombstone_floor_seq FROM sync_state WHERE account_id = ?").bind(a.account_id).first<{ sync_seq: number; tombstone_floor_seq: number }>();
  assert.ok(state);
  const floor = Number(state.tombstone_floor_seq);
  assert.equal(floor, 5, "floor 必须精确等于本次清理墓碑的最大 server_seq = 5（绝不被推到 sync_seq 造成假空洞）");
  assert.ok(floor <= Number(tombstones.results[0]!.server_seq) - 1, "floor 小于最老未过期墓碑 server_seq");

  const opsAfter = await d1.prepare("SELECT COUNT(*) AS n FROM sync_ops WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  assert.ok(Number(opsAfter?.n) < 6, "超过 7 天的 sync_ops 已被清理");

  // 游标 >= floor（如 since_seq=5）正常拉取未过期墓碑；0 < 游标 < floor（如 since_seq=2 或 4）收到 retention_expired
  const normalPull = await pullOnce(env, a.device_token, `?since_seq=${floor}&limit=50`);
  assert.equal(normalPull.reset_required, false);
  assert.equal(normalPull.items.some((i) => i.id === "exp-del"), false, "已物理清理的过期墓碑不再下发（其删除须由 floor 内客户端保证已收）");
  const affectedOld = await pullOnce(env, a.device_token, "?since_seq=4&limit=50");
  assert.equal(affectedOld.reset_required, true);
  assert.equal(affectedOld.reset_reason, "retention_expired");
  assert.deepEqual(affectedOld.items, []);

  // 再验证：只有未过期墓碑时运行 GC，floor 绝不前移（保持 5 不变）
  await d1.prepare("UPDATE sync_state SET last_cleanup_ms = 0 WHERE account_id = ?").bind(a.account_id).run();
  await runSyncGcIfDue(d1, a.account_id, Date.now());
  const stateAfterNoopGc = await d1.prepare("SELECT tombstone_floor_seq FROM sync_state WHERE account_id = ?").bind(a.account_id).first<{ tombstone_floor_seq: number }>();
  assert.equal(Number(stateAfterNoopGc?.tombstone_floor_seq), 5, "未清理任何墓碑时 tombstone_floor_seq 绝不推进");

  const oldCursorPull = await pullOnce(env, a.device_token, `?since_seq=${floor - 1}`);
  assert.equal(oldCursorPull.reset_required, true);
  assert.equal(oldCursorPull.reset_reason, "retention_expired");
  assert.deepEqual(oldCursorPull.items, []);
  assert.equal(oldCursorPull.next_seq, 0);

  // 游标 >= floor 正常拉取：拿到存活项与未过期墓碑，客户端收敛到与服务端一致
  const recover = await pullOnce(env, a.device_token, `?since_seq=${floor}&limit=200`);
  assert.equal(recover.reset_required, false);
  const tombItem = recover.items.find((i) => i.id === "fresh-del");
  assert.ok(tombItem && tombItem.deleted === true && tombItem.title === "");
  const rebuildFromZero = await pullOnce(env, a.device_token, "?since_seq=0&limit=200");
  assert.equal(rebuildFromZero.reset_required, false);
});

test("回归：stale 被拒 op 推进 sync_seq 造成序号空洞时，无墓碑账号 GC 不推进 floor，分页拉取中途绝不误报 reset_required", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");

  await pushOps(env, a.device_token, Array.from({ length: 8 }, (_, i) => itemOp(`hole-${i}`, `事项${i}`, T0 + i)));
  // 15 条全部 stale 的旧 op：sync_state.sync_seq 每次 push 都 +1（15 → 23），但 sync_items 最大 server_seq 仍为 8
  await pushOps(env, a.device_token, Array.from({ length: 15 }, (_, i) => itemOp(`hole-${i % 8}`, `旧值${i}`, T0 - 10_000)));

  // 立即触发 GC：没有任何墓碑，绝不允许把 tombstone_floor_seq 推到 sync_seq=23
  await runSyncGcIfDue(d1, a.account_id, Date.now());
  const st = await d1.prepare("SELECT sync_seq, tombstone_floor_seq FROM sync_state WHERE account_id = ?").bind(a.account_id).first<{ sync_seq: number; tombstone_floor_seq: number }>();
  assert.equal(Number(st?.sync_seq), 23);
  assert.equal(Number(st?.tombstone_floor_seq), 0, "无墓碑删除时 floor 必须为 0");

  // 模拟 Track 2 rebuildFromServer / 增量同步从 0 按 limit=2 翻页，中途再触发几次 GC
  const seen = new Map<string, string>();
  let cursor = 0;
  for (let pageNo = 0; pageNo < 20; pageNo++) {
    if (pageNo % 2 === 1) {
      await d1.prepare("UPDATE sync_state SET last_cleanup_ms = 0 WHERE account_id = ?").bind(a.account_id).run();
      await runSyncGcIfDue(d1, a.account_id, Date.now());
    }
    const page = await pullOnce(env, a.device_token, `?since_seq=${cursor}&limit=2`);
    assert.equal(page.reset_required, false, `第 ${pageNo} 页游标 ${cursor} 不得误报 reset_required`);
    for (const it of page.items) seen.set(it.id, it.title);
    if (!page.has_more) break;
    assert.ok(page.next_seq > cursor);
    cursor = page.next_seq;
  }
  assert.equal(seen.size, 8, "跨页拉取 8 个存活项一个不少");
});

test("tombstone 在 pull/snapshot 中下发：客户端据此删除本地已不存在的待办", async () => {
  const { env } = setupEnv();
  const a = await register(env, "pc");
  await pushOps(env, a.device_token, [itemOp("keep", "保留", T0), itemOp("gone", "待删除", T0 + 1)]);
  await pushOps(env, a.device_token, [itemOp("gone", "", T0 + 50, true)]);

  const pull = await pullOnce(env, a.device_token, "?since_seq=0&limit=50");
  const gone = pull.items.find((i) => i.id === "gone");
  assert.ok(gone);
  assert.equal(gone.deleted, true);
  assert.equal(gone.title, "");

  const snap = await (await call(env, "/v1/sync/snapshot?todo_seq=0", { headers: jsonHeaders(a.device_token) })).json() as SnapshotBody;
  assert.equal(snap.todos.find((i) => i.id === "gone")?.deleted, true);
});

test("DELETE /v1/sync/data：无 body（含带 Content-Type 空 body）200、清空条目与清单并推进 floor，其它设备游标收到 cloud_cleared 防回填", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "手机A");
  const b = await register(env, "另一账号B", "10.1.1.1");

  await pushOps(env, a.device_token, [itemOp("mine-1", "要清掉的", T0), itemOp("mine-2", "也清掉", T0 + 1)]);
  await call(env, "/v1/sync/mobile-manifest", {
    method: "PUT",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ entries: [{ id: "todo" }] }),
  });
  await pushOps(env, b.device_token, [itemOp("b-item", "B的数据不动", T0 + 2)]);

  // 错误 confirm 参数拒绝且不删数据
  const badConfirm = await call(env, "/v1/sync/data?confirm=WRONG", {
    method: "DELETE",
    headers: jsonHeaders(a.device_token),
  });
  assert.equal(badConfirm.status, 400);
  const remain = await d1.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(remain?.n), 2);

  // 真实客户端（Track 2 SyncApi.deleteData）：DELETE 无 body、带 application/json 头也不应被 readJsonBody 卡 400
  const delRes = await call(env, "/v1/sync/data", {
    method: "DELETE",
    headers: jsonHeaders(a.device_token),
  });
  assert.equal(delRes.status, 200, await delRes.clone().text());
  const delBody = (await delRes.json()) as { ok: boolean; head_seq: number };
  assert.equal(delBody.ok, true);
  assert.equal(typeof delBody.head_seq, "number");

  const itemsA = await d1.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  const opsA = await d1.prepare("SELECT COUNT(*) AS n FROM sync_ops WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(itemsA?.n), 0);
  assert.equal(Number(opsA?.n), 0);
  assert.equal(delBody.head_seq, 3); // 原 sync_seq=2（两次 push 各 1 条，PUT manifest 不推进 sync_seq），清除 +1 → 3

  const itemsB = await d1.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ?").bind(b.account_id).first<{ n: number }>();
  assert.equal(Number(itemsB?.n), 1);

  const mAfter = (await (await call(env, "/v1/sync/mobile-manifest", { headers: jsonHeaders(a.device_token) })).json()) as { entries: unknown[] };
  assert.deepEqual(mAfter.entries, []);

  // 其它设备旧游标 2 小于新 tombstone_floor_seq → cloud_cleared（客户端据此暂停自动 push 防回填）
  const staleDevicePull = await pullOnce(env, a.device_token, "?since_seq=2");
  assert.equal(staleDevicePull.reset_required, true);
  assert.equal(staleDevicePull.reset_reason, "cloud_cleared");
  assert.deepEqual(staleDevicePull.items, []);

  // 方法校验与空库幂等
  assert.equal((await call(env, "/v1/sync/data", { method: "GET", headers: jsonHeaders(a.device_token) })).status, 405);
  const delAgain = await call(env, "/v1/sync/data?confirm=DELETE_CLOUD_SYNC_DATA", {
    method: "DELETE",
    headers: jsonHeaders(a.device_token),
  });
  assert.equal(delAgain.status, 200);
  assert.equal((await delAgain.json() as { ok: boolean }).ok, true);
});

test("10 分钟 GC 节流：同一 last_cleanup_ms 窗口内重复 pull 不重复执行 DELETE，手动置 0 后立即执行", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "pc");
  await pushOps(env, a.device_token, [itemOp("tmp", "临时", T0), itemOp("tmp", "", T0 + 1, true)]);
  await d1.prepare("UPDATE sync_items SET purge_after_ms = ? WHERE account_id = ? AND item_id = ?")
    .bind(Date.now() - 1, a.account_id, "tmp")
    .run();
  await d1.prepare("UPDATE sync_state SET last_cleanup_ms = ? WHERE account_id = ?").bind(Date.now(), a.account_id).run();

  await pullOnce(env, a.device_token, "?since_seq=0");
  const stillThere = await d1.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ? AND deleted = 1").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(stillThere?.n), 1, "节流窗口内不清理");

  await d1.prepare("UPDATE sync_state SET last_cleanup_ms = 0 WHERE account_id = ?").bind(a.account_id).run();
  await pullOnce(env, a.device_token, "?since_seq=0");
  const gone = await d1.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE account_id = ? AND deleted = 1").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(gone?.n), 0, "超过节流窗口立即清理");
});
