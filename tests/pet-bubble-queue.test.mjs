import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createPetBubbleQueue, nativeBubbleTtl } from "../src/petBubbleQueue.ts";

// T-34 单测：串行、流式原地更新、高优不吞低优、门控策略、诊断日志。
// 用可控的假时钟驱动 TTL / 过渡间隔，不依赖真实等待。

function createClock(start = 0) {
  let now = start;
  let seq = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(callback, ms) {
      const id = seq++;
      timers.set(id, { at: now + Math.max(0, ms), callback });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!due || timer.at < due.timer.at)) due = { id, timer };
        }
        if (!due) break;
        timers.delete(due.id);
        now = due.timer.at;
        due.timer.callback();
      }
      now = target;
    },
    pendingTimers: () => timers.size,
  };
}

function createHarness(options = {}) {
  const clock = createClock();
  const shown = [];
  const hidden = [];
  const logs = [];
  const queue = createPetBubbleQueue({
    show: (item) => shown.push({ id: item.id, body: item.body, ttlMs: item.ttlMs, action: item.action }),
    hide: () => hidden.push(clock.now()),
    log: (entry) => logs.push(entry),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defaultTtlMs: () => 1_000,
    gapMs: 60,
    renderIntervalMs: 0,
    minVisibleRatio: 0.6,
    maxRequeuePerItem: 1,
    ...options,
  });
  return { clock, shown, hidden, logs, queue };
}

const bodies = (shown) => shown.map((item) => item.body);

// ① 连续触发 5 条：严格串行、按序完整展示，不覆盖不丢失。
test("连续 5 条气泡严格串行，顺序完整且只显示一条", () => {
  const { clock, shown, hidden, queue } = createHarness();
  const wanted = ["一", "二", "三", "四", "五"];
  for (const body of wanted) {
    queue.enqueue({ body, ttlMs: 1_000, source: "notification" });
    // 每一条入队后都只能看到当前这一条，新来的绝不覆盖。
    assert.equal(queue.snapshot().currentBody, wanted[shown.length - 1]);
  }
  assert.deepEqual(bodies(shown), ["一"]);
  assert.equal(queue.snapshot().pending.length, 4);

  for (let index = 1; index < wanted.length; index += 1) {
    clock.advance(1_000); // TTL 到期 → 收起
    assert.equal(shown.length, index);
    clock.advance(60); // 过渡间隔后播下一条
    assert.deepEqual(bodies(shown), wanted.slice(0, index + 1));
  }
  clock.advance(1_000);
  assert.equal(hidden.length, 5);
  clock.advance(60);
  assert.equal(queue.snapshot().currentId, null);
  assert.equal(queue.snapshot().pending.length, 0);
});

// ② 聊天流式：多个 delta 原地更新同一条，最终文本落回同一条并刷新 TTL。
test("聊天流式 delta 原地更新同一条气泡，最终文本不新建气泡", () => {
  const { clock, shown, queue, logs } = createHarness();
  const streamId = "proactive-test-1";
  const firstId = queue.enqueue({
    body: "早",
    streamId,
    ttlMs: 1_000,
    source: "proactive-chat",
    trigger: "chat-stream-first",
  });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].id, firstId);

  clock.advance(500);
  queue.streamDelta(streamId, "早上好", { trigger: "chat-stream-delta", source: "proactive-chat" });
  queue.streamDelta(streamId, "早上好呀", { trigger: "chat-stream-delta", source: "proactive-chat" });
  assert.equal(shown.at(-1).id, firstId);
  assert.equal(shown.at(-1).body, "早上好呀");
  assert.equal(queue.snapshot().pending.length, 0);
  assert.equal(queue.snapshot().currentId, firstId);

  // 最后一次 delta 在 t=500 重置了 TTL：到 t=1400 之前不能消失。
  clock.advance(900);
  assert.equal(queue.snapshot().currentId, firstId);
  queue.streamEnd(streamId, "早上好呀，今天也慢慢来", { trigger: "chat-stream-final", source: "proactive-chat" });
  assert.equal(shown.at(-1).id, firstId);
  assert.equal(shown.at(-1).body, "早上好呀，今天也慢慢来");

  clock.advance(500); // t=1900，若没重置 TTL 早该收起
  assert.equal(queue.snapshot().currentId, firstId);
  clock.advance(500); // t=2400，最终 TTL 到期
  assert.equal(queue.snapshot().currentId, null);

  const streamDeltas = logs.filter((entry) => entry.event === "stream-delta");
  assert.equal(streamDeltas.length, 2);
  for (const entry of streamDeltas) {
    assert.equal(entry.id, firstId);
    assert.equal(entry.source, "proactive-chat");
  }
  assert.equal(logs.filter((entry) => entry.event === "enqueue").length, 1);
});

// ③ 高优先级审批/系统气泡插队但不吞普通气泡；打断时普通气泡回队重播。
test("高优先级插到队头但不吞普通气泡", () => {
  const { clock, shown, queue } = createHarness();
  queue.enqueue({ body: "普通 A", ttlMs: 1_000, source: "notification" });
  queue.enqueue({ body: "普通 B", ttlMs: 1_000, source: "notification" });
  queue.enqueue({
    body: "审批：需要你确认",
    priority: "high",
    ttlMs: 1_000,
    source: "orca-approval",
    action: { kind: "approval", payload: { id: "ap-1" } },
  });
  assert.deepEqual(bodies(shown), ["普通 A"]);
  clock.advance(1_000 + 60);
  assert.deepEqual(bodies(shown), ["普通 A", "审批：需要你确认"]);
  assert.deepEqual(shown.at(-1).action, { kind: "approval", payload: { id: "ap-1" } });
  clock.advance(1_000 + 60);
  assert.deepEqual(bodies(shown), ["普通 A", "审批：需要你确认", "普通 B"]);
  clock.advance(1_000 + 60);
  assert.equal(queue.snapshot().pending.length, 0);
});

test("高优先级 interrupt 打断普通气泡后，普通气泡回队完整重播", () => {
  const { clock, shown, queue } = createHarness();
  queue.enqueue({ body: "普通 A", ttlMs: 1_000, source: "notification" });
  clock.advance(200);
  queue.enqueue({
    body: "系统提示",
    priority: "high",
    interrupt: true,
    ttlMs: 1_000,
    source: "system",
  });
  clock.advance(60); // 过渡间隔后展示高优先级
  assert.deepEqual(bodies(shown), ["普通 A", "系统提示"]);
  clock.advance(1_000 + 60);
  // 被打断的普通气泡按剩余 TTL 回队重播，而不是被吞掉。
  assert.deepEqual(bodies(shown), ["普通 A", "系统提示", "普通 A"]);
  clock.advance(800 + 60);
  assert.equal(queue.snapshot().pending.length, 0);
});

// ④ 门控：面板打开、缩边、bubbleOn、TTL 内二次触发。
test("面板打开时气泡延后，未看完的回队，收起后继续播", () => {
  const { clock, shown, hidden, queue } = createHarness();
  queue.setContext({ mode: "expanded" });
  queue.enqueue({ body: "面板期间的消息", ttlMs: 1_000, source: "qq-mail" });
  assert.deepEqual(bodies(shown), []);
  assert.equal(queue.snapshot().waitReason, "mode-expanded");
  queue.setContext({ mode: "collapsed" });
  assert.deepEqual(bodies(shown), ["面板期间的消息"]);

  clock.advance(200);
  queue.setContext({ mode: "expanded" }); // 面板打开：只看了 20%，回队
  assert.equal(hidden.length, 1);
  assert.equal(queue.snapshot().pending.length, 1);
  queue.setContext({ mode: "collapsed" });
  clock.advance(60);
  assert.deepEqual(bodies(shown), ["面板期间的消息", "面板期间的消息"]);
  clock.advance(800);
  assert.equal(queue.snapshot().currentId, null);
  assert.equal(queue.snapshot().pending.length, 0);
});

test("手动缩边延后普通气泡，force 提示仍展示", () => {
  const { clock, shown, queue } = createHarness();
  queue.setContext({ mode: "collapsed", tucked: true, manualTucked: true });
  queue.enqueue({ body: "睡觉时的普通气泡", ttlMs: 1_000, source: "proactive-chat" });
  assert.equal(queue.snapshot().waitReason, "tucked-manual");
  assert.deepEqual(bodies(shown), []);
  queue.enqueue({ body: "强制提示", priority: "high", force: true, ttlMs: 1_000, source: "video-comment" });
  assert.deepEqual(bodies(shown), ["强制提示"]);
  queue.setContext({ tucked: false, manualTucked: false });
  clock.advance(1_000 + 60);
  assert.deepEqual(bodies(shown), ["强制提示", "睡觉时的普通气泡"]);
});

test("bubbleOn=false 丢弃普通气泡但不丢 force 提示", () => {
  const { shown, logs, queue } = createHarness();
  queue.setContext({ bubbleOn: false });
  const droppedId = queue.enqueue({ body: "普通气泡", ttlMs: 1_000, source: "notification" });
  assert.equal(droppedId, -1);
  assert.deepEqual(bodies(shown), []);
  assert.ok(logs.some((entry) => entry.event === "dropped" && entry.detail === "bubble-on-off"));
  queue.enqueue({ body: "功能反馈", priority: "high", force: true, ttlMs: 1_000, source: "video-comment" });
  assert.deepEqual(bodies(shown), ["功能反馈"]);
});

test("bubbleOn 关闭时正在展示的普通气泡立即丢弃，重开也不补播", () => {
  const { clock, shown, hidden, queue } = createHarness();
  queue.enqueue({ body: "正在展示", ttlMs: 1_000, source: "notification" });
  clock.advance(100);
  queue.setContext({ bubbleOn: false });
  assert.equal(hidden.length, 1);
  assert.equal(queue.snapshot().currentId, null);
  assert.equal(queue.snapshot().pending.length, 0);
  queue.setContext({ bubbleOn: true });
  clock.advance(60);
  assert.deepEqual(bodies(shown), ["正在展示"]);
});

test("TTL 内二次触发只排队，不覆盖正在展示的气泡", () => {
  const { clock, shown, queue } = createHarness();
  queue.enqueue({ body: "第一条", ttlMs: 1_000, source: "notification" });
  queue.enqueue({ body: "第二条", ttlMs: 1_000, source: "notification" });
  assert.deepEqual(bodies(shown), ["第一条"]);
  clock.advance(500);
  queue.enqueue({ body: "第三条", ttlMs: 1_000, source: "notification" });
  assert.deepEqual(bodies(shown), ["第一条"]);
  assert.equal(queue.snapshot().pending.length, 2);
  clock.advance(500 + 60);
  assert.deepEqual(bodies(shown), ["第一条", "第二条"]);
});

// ⑤ 诊断日志：每条都带 trigger/source/mode/tucked/bubbleOn。
test("诊断日志在所有路径都携带五个关键字段", () => {
  const { clock, logs, queue } = createHarness();
  // 先制造一次「面板展开 → 延后」和一次「bubbleOn 关闭 → 丢弃」。
  queue.setContext({ mode: "expanded", tucked: true, manualTucked: true, bubbleOn: true });
  queue.enqueue({ body: "延后", source: "qq-mail", trigger: "message-preview" });
  queue.setContext({ mode: "expanded", tucked: true, manualTucked: true, bubbleOn: false });
  queue.setContext({ mode: "collapsed", tucked: false, manualTucked: false, bubbleOn: true });
  queue.enqueue({ body: "正常", source: "notification", trigger: "todo-reminder" });
  queue.enqueue({ body: "流式开头", streamId: "s-log", source: "proactive-chat", trigger: "chat-stream-first" });
  queue.streamDelta("s-log", "流式增量", { trigger: "chat-stream-delta", source: "proactive-chat" });
  queue.streamEnd("s-log", "流式完成", { trigger: "chat-stream-final", source: "proactive-chat" });
  clock.advance(1_000 + 60);
  clock.advance(1_000 + 60);

  assert.ok(logs.length >= 6);
  for (const entry of logs) {
    assert.equal(typeof entry.trigger, "string");
    assert.equal(typeof entry.source, "string");
    assert.equal(typeof entry.mode, "string");
    assert.equal(typeof entry.tucked, "boolean");
    assert.equal(typeof entry.bubbleOn, "boolean");
  }
  assert.ok(logs.some((entry) => entry.event === "dropped" && entry.source === "qq-mail"));
  assert.ok(logs.some((entry) => entry.event === "deferred"));
  assert.ok(logs.some((entry) => entry.event === "show" && entry.trigger === "todo-reminder"));
  assert.ok(logs.some((entry) => entry.event === "hide" && entry.trigger === "ttl-expire"));
  assert.ok(logs.some((entry) => entry.event === "stream-end" && entry.source === "proactive-chat"));
});

test("原生窗口自行关闭会让队列推进到下一条", () => {
  const { clock, shown, queue } = createHarness();
  queue.enqueue({ body: "第一条", ttlMs: 1_000, source: "notification" });
  queue.enqueue({ body: "第二条", ttlMs: 1_000, source: "notification" });
  queue.notifyClosed("native-close");
  clock.advance(60);
  assert.deepEqual(bodies(shown), ["第一条", "第二条"]);
});

test("外部 dismiss 先收起原生窗口，再消费当前并推进下一条", () => {
  const { clock, shown, hidden, queue } = createHarness();
  queue.enqueue({ body: "第一条", ttlMs: 1_000, source: "notification" });
  queue.enqueue({ body: "第二条", ttlMs: 1_000, source: "notification" });
  queue.dismiss("overlay-hide");
  assert.equal(hidden.length, 1);
  clock.advance(60);
  assert.deepEqual(bodies(shown), ["第一条", "第二条"]);
});

test("原生气泡 TTL 使用队列 item.ttlMs，9s 不被 6s 默认覆盖", () => {
  assert.equal(nativeBubbleTtl("cloud", 9_000, 6_000), 9_000);
  assert.equal(nativeBubbleTtl("cloud", undefined, 6_000), 6_000);
  assert.equal(nativeBubbleTtl("hover", 9_000, 6_000), null);

  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /nativeBubbleTtl\(next\.mode, ttlMs, meta\.bubbleDurationMs\)/);
  assert.match(app, /applyPetOverlay\(\{[^;]*?\}, item\.remainingMs \?\? item\.ttlMs\)/);
  assert.doesNotMatch(app, /ttlMs: next\.mode === "cloud" \? meta\.bubbleDurationMs : null/);
});

// ⑥ T-34 P1 返工：视频评论展开态/收起态连续 5 条都必须按到达顺序完整展示。
test("展开态连续 5 条视频评论全部入队，收起后按到达顺序完整弹出", () => {
  const { clock, shown, hidden, queue } = createHarness();
  const wanted = ["评论一", "评论二", "评论三", "评论四", "评论五"];
  queue.setContext({ mode: "expanded" });
  const ids = wanted.map((body) =>
    queue.enqueue({
      body,
      priority: "high",
      force: true,
      ttlMs: 9_000,
      source: "video-comment",
      trigger: "showCloudBubble",
    }),
  );
  assert.equal(new Set(ids).size, 5, "5 条评论必须各自入队，不能共用/覆盖同一个槽位");
  assert.deepEqual(bodies(shown), [], "展开态不抢面板，只排队");
  assert.equal(queue.snapshot().currentId, null);
  assert.equal(queue.snapshot().pending.length, 5);
  assert.deepEqual(
    queue.snapshot().pending.map((item) => item.body),
    wanted,
    "展开态队列必须保持到达顺序",
  );
  assert.equal(queue.snapshot().waitReason, "mode-expanded");

  queue.setContext({ mode: "collapsed" });
  assert.deepEqual(bodies(shown), ["评论一"], "收起后先弹第一条");
  for (let index = 1; index < wanted.length; index += 1) {
    clock.advance(9_000);
    assert.equal(shown.length, index, `第 ${index} 条 TTL 结束时不能提前弹下一条`);
    clock.advance(60);
    assert.deepEqual(bodies(shown), wanted.slice(0, index + 1), `第 ${index + 1} 条必须按序出现`);
  }
  clock.advance(9_000);
  assert.equal(hidden.length, 5, "5 条都必须完整展示并收起");
  assert.equal(queue.snapshot().currentId, null);
  assert.equal(queue.snapshot().pending.length, 0, "5 条播完后队列必须清空");
});

test("收起态连续 5 条视频评论也按序展示，同文本重复触发不丢条", () => {
  const { clock, shown, queue } = createHarness();
  const wanted = ["同一句", "同一句", "同一句", "同一句", "同一句"];
  const ids = wanted.map((body) =>
    queue.enqueue({
      body,
      priority: "high",
      force: true,
      ttlMs: 9_000,
      source: "video-comment",
      trigger: "showCloudBubble",
    }),
  );
  assert.equal(new Set(ids).size, 5, "重复文本也必须当作 5 条新评论，不能去重");
  assert.deepEqual(bodies(shown), ["同一句"]);
  for (let index = 1; index < wanted.length; index += 1) {
    clock.advance(9_000 + 60);
    assert.equal(shown.length, index + 1);
  }
  clock.advance(9_000);
  assert.equal(queue.snapshot().currentId, null);
  assert.equal(queue.snapshot().pending.length, 0);
  clock.advance(60); // 走完 hide→show 过渡间隔

  // 队列清空后再次触发：必须重新完整播放，不能残留旧项或卡住。
  queue.enqueue({
    body: "清空后再来",
    priority: "high",
    force: true,
    ttlMs: 9_000,
    source: "video-comment",
    trigger: "showCloudBubble",
  });
  assert.deepEqual(bodies(shown).slice(-1), ["清空后再来"]);
  clock.advance(9_000);
  assert.equal(queue.snapshot().currentId, null);
  assert.equal(queue.snapshot().pending.length, 0);
});

test("视频评论 9s TTL 原样透传，不被默认 TTL 提前收掉", () => {
  const { clock, shown, queue } = createHarness({ defaultTtlMs: () => 1_000 });
  queue.enqueue({
    body: "9 秒评论",
    priority: "high",
    force: true,
    ttlMs: 9_000,
    source: "video-comment",
    trigger: "showCloudBubble",
  });
  assert.equal(shown[0].ttlMs, 9_000);
  clock.advance(8_999);
  assert.equal(queue.snapshot().currentId, shown[0].id, "8.999s 时仍在展示");
  clock.advance(1);
  assert.equal(queue.snapshot().currentId, null, "9s 到点才收起");
});

test("视频评论入口直接复用 petBubbleQueue，不再保留单槽覆盖逻辑", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  // T-62 S3：视频评论气泡监听已抽到独立 hook，App 只挂载 hook。
  const hook = readFileSync(new URL("../src/useVideoCommentIntegration.ts", import.meta.url), "utf8");
  const combined = `${app}\n${hook}`;
  assert.doesNotMatch(combined, /pendingCommentBubbleRef/, "旧单槽必须删除，否则下一条会覆盖上一条");
  assert.match(
    hook,
    /showCloudBubble\(title, text, undefined, "pet", true, "video-comment"\)/,
    "评论事件必须统一进入串行队列",
  );
  assert.doesNotMatch(
    combined,
    /if \(mode === "expanded"\) \{\s*pendingCommentBubbleRef/,
    "展开态不能走单槽暂存分支",
  );
});

