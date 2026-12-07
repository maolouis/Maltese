import assert from "node:assert/strict";
import test from "node:test";
import { createPetBubbleQueue } from "../src/petBubbleQueue.ts";
import { OrcaBubbleWatcher } from "../src/orcaBubbleNotifications.ts";
import {
  DEFAULT_ORCA_BUBBLE_SWITCHES,
  isOrcaBubbleEnabled,
  normalizeOrcaBubbleSwitches,
  orcaBubbleGroup,
  shouldShowOrcaBubble,
} from "../src/orcaBubbleSwitches.ts";

function notice(id, kind) {
  return {
    id,
    kind,
    title: "T-15 测试",
    body: `${kind} ${id}`,
    priority: kind === "approval" ? "high" : "normal",
    botName: "Maltese 研发副总监",
    chatId: "chat-1",
    chatTitle: "Home",
    orcaSessionId: null,
    worktreeId: null,
    state: kind === "approval" || kind === "question" ? "needs_you" : "done",
    updatedAt: 1,
  };
}

function feed(notices, overrides = {}) {
  return {
    health: { status: "ok", message: "Orca 运行正常" },
    notices,
    agentLoaded: false,
    fetchedAt: 1,
    errors: [],
    ...overrides,
  };
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
}

test("两类 kind 与开关矩阵：task_done/task_failed 跟「已完成」，approval/question 跟「Needs you」", () => {
  assert.equal(orcaBubbleGroup("task_done"), "task");
  assert.equal(orcaBubbleGroup("task_failed"), "task");
  assert.equal(orcaBubbleGroup("approval"), "needs-you");
  assert.equal(orcaBubbleGroup("question"), "needs-you");

  const cases = [
    { taskDone: true, needsYou: true, expected: ["task_done", "task_failed", "approval", "question"] },
    { taskDone: false, needsYou: true, expected: ["approval", "question"] },
    { taskDone: true, needsYou: false, expected: ["task_done", "task_failed"] },
    { taskDone: false, needsYou: false, expected: [] },
  ];
  for (const item of cases) {
    const switches = {
      orcaBubbleTaskDone: item.taskDone,
      orcaBubbleNeedsYou: item.needsYou,
    };
    for (const kind of ["task_done", "task_failed", "approval", "question"]) {
      assert.equal(
        shouldShowOrcaBubble(kind, switches),
        item.expected.includes(kind),
        `${kind} / taskDone=${item.taskDone} / needsYou=${item.needsYou}`,
      );
      assert.equal(isOrcaBubbleEnabled(kind, switches), shouldShowOrcaBubble(kind, switches));
    }
  }
});

test("默认全开；老设置缺字段按开，只有显式 false 才关；持久化值可还原", () => {
  assert.deepEqual(DEFAULT_ORCA_BUBBLE_SWITCHES, {
    orcaBubbleTaskDone: true,
    orcaBubbleNeedsYou: true,
  });
  assert.deepEqual(normalizeOrcaBubbleSwitches(null), DEFAULT_ORCA_BUBBLE_SWITCHES);
  assert.deepEqual(normalizeOrcaBubbleSwitches({}), DEFAULT_ORCA_BUBBLE_SWITCHES);
  assert.deepEqual(normalizeOrcaBubbleSwitches({ unrelated: true }), DEFAULT_ORCA_BUBBLE_SWITCHES);
  assert.deepEqual(
    normalizeOrcaBubbleSwitches({ orcaBubbleTaskDone: false }),
    { orcaBubbleTaskDone: false, orcaBubbleNeedsYou: true },
  );
  assert.deepEqual(
    normalizeOrcaBubbleSwitches({ orcaBubbleNeedsYou: false }),
    { orcaBubbleTaskDone: true, orcaBubbleNeedsYou: false },
  );

  const persisted = JSON.stringify({
    orcaBubbleTaskDone: false,
    orcaBubbleNeedsYou: true,
  });
  assert.deepEqual(
    normalizeOrcaBubbleSwitches(JSON.parse(persisted)),
    { orcaBubbleTaskDone: false, orcaBubbleNeedsYou: true },
  );
});

test("关闭时通知不弹，但仍记为 seen；重新打开不补播历史", async () => {
  let switches = { orcaBubbleTaskDone: false, orcaBubbleNeedsYou: false };
  const delivered = [];
  const storage = memoryStorage();
  const watcher = new OrcaBubbleWatcher({
    fetch: async () =>
      feed([
        notice("agent:s1:done", "task_done"),
        notice("agent:s1:failed", "task_failed"),
        notice("item:u1", "approval"),
        notice("item:u2:q", "question"),
      ]),
    enqueue: (item) => delivered.push(item.id),
    storage,
    filter: (item) => shouldShowOrcaBubble(item.kind, switches),
  });

  await watcher.tickOnce();
  assert.deepEqual(delivered, []);
  for (const id of ["agent:s1:done", "agent:s1:failed", "item:u1", "item:u2:q"]) {
    assert.equal(watcher.getTracker().hasSeen(id), true, `${id} 应记为 seen`);
  }

  switches = { orcaBubbleTaskDone: true, orcaBubbleNeedsYou: true };
  await watcher.tickOnce();
  assert.deepEqual(delivered, [], "已记为 seen 的历史通知不应补播");
});

test("只关「已完成」时，任务不弹但 Needs you 照常入队", async () => {
  const delivered = [];
  const watcher = new OrcaBubbleWatcher({
    fetch: async () =>
      feed([
        notice("agent:s1:done", "task_done"),
        notice("agent:s1:failed", "task_failed"),
        notice("item:u1", "approval"),
        notice("item:u2:q", "question"),
      ]),
    enqueue: (item) => delivered.push(item.id),
    storage: memoryStorage(),
    filter: (item) =>
      shouldShowOrcaBubble(item.kind, {
        orcaBubbleTaskDone: false,
        orcaBubbleNeedsYou: true,
      }),
  });

  await watcher.tickOnce();
  assert.deepEqual(delivered, ["item:u1", "item:u2:q"]);
});

test("过滤层不改 T-34 的 5 条气泡队列顺序", () => {
  const shown = [];
  const queue = createPetBubbleQueue({
    show: (item) => shown.push(item.body),
    hide: () => undefined,
    gapMs: 0,
    defaultTtlMs: () => 10_000,
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  for (let index = 1; index <= 5; index += 1) {
    queue.enqueue({
      body: `通知 ${index}`,
      source: "orca",
      trigger: "orca-task_done",
      priority: "normal",
    });
  }
  assert.deepEqual(shown, ["通知 1"]);
  for (let index = 0; index < 4; index += 1) queue.notifyClosed("advance");
  assert.deepEqual(shown, ["通知 1", "通知 2", "通知 3", "通知 4", "通知 5"]);
});
