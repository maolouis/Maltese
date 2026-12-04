import assert from "node:assert/strict";
import test from "node:test";
import { createPetBubbleQueue } from "../src/petBubbleQueue.ts";
import {
  OrcaBubbleTracker,
  OrcaBubbleWatcher,
  normalizeOrcaNotifications,
} from "../src/orcaBubbleNotifications.ts";

function memoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    dump() {
      return [...map.entries()];
    },
  };
}

function notice(overrides = {}) {
  return {
    id: "item:u1",
    kind: "approval",
    title: "Maltese 研发副总监 · T-15",
    body: "是否按这个排版方向实现？",
    priority: "high",
    botName: "Maltese 研发副总监",
    chatId: "chat-1",
    chatTitle: "Home",
    orcaSessionId: null,
    worktreeId: null,
    state: "needs_you",
    updatedAt: 1,
    ...overrides,
  };
}

function feed(notices, overrides = {}) {
  return {
    health: { status: "ok", message: "Orca 运行正常" },
    notices,
    agentLoaded: true,
    fetchedAt: 1,
    errors: [],
    ...overrides,
  };
}

test("normalize 只保留有 id 与合法 kind 的通知", () => {
  const normalized = normalizeOrcaNotifications({
    health: { status: "ok" },
    agentLoaded: true,
    notices: [
      notice(),
      { id: "bad", kind: "heartbeat", title: "x", body: "y" },
      { title: "缺 id", kind: "approval" },
    ],
  });
  assert.equal(normalized.health.status, "ok");
  assert.equal(normalized.agentLoaded, true);
  assert.equal(normalized.notices.length, 1);
  assert.equal(normalized.notices[0].id, "item:u1");
  assert.equal(normalized.notices[0].priority, "high");
});

test("第一次成功读取只把历史任务记基线，待审批/提问照常提醒", () => {
  const storage = memoryStorage();
  const tracker = new OrcaBubbleTracker(storage);
  const first = tracker.takeNew(
    [
      notice({ id: "agent:s1:done", kind: "task_done", priority: "normal" }),
      notice({ id: "item:u1", kind: "approval" }),
      notice({ id: "item:u2:q:e2", kind: "question", priority: "normal" }),
    ],
    { taskDataLoaded: true },
  );
  assert.deepEqual(
    first.map((item) => item.id),
    ["item:u1", "item:u2:q:e2"],
  );

  // 同一批再读：一条都不应重复。
  assert.deepEqual(tracker.takeNew([
    notice({ id: "agent:s1:done", kind: "task_done", priority: "normal" }),
    notice({ id: "item:u1", kind: "approval" }),
  ]), []);

  // 基线之后新完成的任务要提醒一次。
  assert.deepEqual(
    tracker.takeNew([notice({ id: "agent:s2:done", kind: "task_done", priority: "normal" })])
      .map((item) => item.id),
    ["agent:s2:done"],
  );

  // 模拟重启：同一份 localStorage 不能再补播。
  const restarted = new OrcaBubbleTracker(storage);
  assert.deepEqual(restarted.takeNew([
    notice({ id: "item:u1", kind: "approval" }),
    notice({ id: "agent:s2:done", kind: "task_done", priority: "normal" }),
  ]), []);
});

test("agent list 没成功时不下任务基线，避免把缺数据当成历史为空", () => {
  const tracker = new OrcaBubbleTracker(memoryStorage());
  const first = tracker.takeNew(
    [notice({ id: "agent:s1:done", kind: "task_done", priority: "normal" })],
    { taskDataLoaded: false },
  );
  assert.deepEqual(first.map((item) => item.id), ["agent:s1:done"]);
  assert.equal(tracker.isTaskBaselineDone(), false);
});

test("同一条消息只提醒一次；同文本不同 id 仍算两条", () => {
  const tracker = new OrcaBubbleTracker(memoryStorage());
  const first = tracker.takeNew([
    notice({ id: "item:a", body: "同一句话" }),
    notice({ id: "item:b", body: "同一句话" }),
  ]);
  assert.equal(first.length, 2);
  const sameBodyChanged = tracker.takeNew([
    notice({ id: "item:a", body: "同一句话，改了标点。" }),
  ]);
  assert.deepEqual(sameBodyChanged, []);
});

test("点击已读后重启不再弹", () => {
  const storage = memoryStorage();
  const tracker = new OrcaBubbleTracker(storage);
  const [item] = tracker.takeNew([notice()]);
  tracker.markRead(item.id);
  assert.equal(tracker.hasSeen(item.id), true);
  const restarted = new OrcaBubbleTracker(storage);
  assert.deepEqual(restarted.takeNew([notice()]), []);
});

test("连续 5 条按入队顺序展示，高优审批插队但不吞普通气泡", () => {
  const shown = [];
  const queue = createPetBubbleQueue({
    show: (item) => shown.push(item.body),
    hide: () => undefined,
    gapMs: 0,
    defaultTtlMs: () => 10_000,
    setTimer: () => 1,
    clearTimer: () => undefined,
  });

  queue.enqueue({ body: "普通 1", source: "orca", trigger: "orca-question", priority: "normal" });
  queue.enqueue({ body: "普通 2", source: "orca", trigger: "orca-question", priority: "normal" });
  queue.enqueue({ body: "审批 1", source: "orca", trigger: "orca-approval", priority: "high" });
  queue.enqueue({ body: "普通 3", source: "orca", trigger: "orca-question", priority: "normal" });
  queue.enqueue({ body: "任务完成", source: "orca", trigger: "orca-task_done", priority: "normal" });

  assert.deepEqual(shown, ["普通 1"]);
  for (let index = 0; index < 4; index += 1) queue.notifyClosed("test-advance");
  // 高优只插到待播队头：当前普通 1 播完后先审批，再按原顺序播普通 2/3 和任务。
  assert.deepEqual(shown, ["普通 1", "审批 1", "普通 2", "普通 3", "任务完成"]);
});

test("watcher 一轮最多投递一次，重复 tick 不重复；健康非 ok 静默跳过", async () => {
  const delivered = [];
  const storage = memoryStorage();
  const watcher = new OrcaBubbleWatcher({
    fetch: async () => feed([
      notice({ id: "item:u1", kind: "approval" }),
      notice({ id: "item:u2:q:e2", kind: "question", priority: "normal" }),
      notice({ id: "agent:s1:done", kind: "task_done", priority: "normal" }),
    ]),
    enqueue: (item) => delivered.push(item.id),
    storage,
  });

  await watcher.tickOnce();
  assert.deepEqual(delivered, ["item:u1", "item:u2:q:e2"]);
  await watcher.tickOnce();
  assert.deepEqual(delivered, ["item:u1", "item:u2:q:e2"]);

  const degraded = new OrcaBubbleWatcher({
    fetch: async () => feed([notice()], { health: { status: "not_running" } }),
    enqueue: (item) => delivered.push(item.id),
    storage: memoryStorage(),
  });
  await degraded.tickOnce();
  assert.deepEqual(delivered, ["item:u1", "item:u2:q:e2"]);
});

test("watcher 遇到读取异常不抛错、不弹气泡", async () => {
  let delivered = 0;
  const watcher = new OrcaBubbleWatcher({
    fetch: async () => {
      throw new Error("Orca CLI 不可用");
    },
    enqueue: () => {
      delivered += 1;
    },
    storage: memoryStorage(),
  });
  await watcher.tickOnce();
  assert.equal(delivered, 0);
});
