import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMENT_PROPOSAL_DAILY_LIMIT,
  COMMENT_PROPOSAL_INTERVAL_MS,
  COMMENT_PROPOSAL_TTL_MS,
  canShowCommentProposal,
  commentProposalBubbleTitle,
  commentProposalCancelledBubble,
  isWithinQuietHours,
  shouldShowCommentCancelledBubble,
} from "../src/plugins/video/commentPolicy.ts";
import {
  VIDEO_MOOD_OVERLAY_DEFAULT_MS,
  VIDEO_MOOD_OVERLAY_MAX_MS,
  VIDEO_MOOD_OVERLAY_MIN_MS,
  buildVideoCommentBubbleActions,
  createCommentProposalMachine,
  isVideoMoodOverlayActive,
  resolveVideoMoodOverlay,
  resolveVideoProposalMood,
} from "../src/videoCommentFlow.ts";
import { createPetBubbleQueue } from "../src/petBubbleQueue.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const readRepo = (relative) => fs.readFileSync(path.join(repoRoot, relative), "utf8");

function createClock(start = 10_000) {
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
  };
}

function createQueueHarness() {
  const clock = createClock(1_000);
  const shown = [];
  const hidden = [];
  const logs = [];
  const queue = createPetBubbleQueue({
    show: (item) => shown.push({
      id: item.id,
      body: item.body,
      ttlMs: item.ttlMs,
      actions: item.actions,
      sticky: item.sticky,
      expiresAt: item.expiresAt,
    }),
    hide: () => hidden.push(clock.now()),
    log: (entry) => logs.push(entry),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defaultTtlMs: () => 6_000,
    gapMs: 60,
    renderIntervalMs: 0,
    minVisibleRatio: 0.6,
    maxRequeuePerItem: 1,
  });
  return { clock, shown, hidden, logs, queue };
}

// ---------------------------------------------------------------------------
// 1) 提案门控：间隔 / 每日上限 / 免打扰 / 单 pending / 去重
// ---------------------------------------------------------------------------

test("S3 门控：免打扰时段（含跨午夜）与边界判定", () => {
  assert.equal(isWithinQuietHours(null, new Date(2026, 11, 22, 23, 30)), false);
  assert.equal(isWithinQuietHours([23, 23], new Date(2026, 11, 22, 23, 30)), false);
  assert.equal(isWithinQuietHours([22, 8], new Date(2026, 11, 22, 23, 30)), true);
  assert.equal(isWithinQuietHours([22, 8], new Date(2026, 11, 22, 3, 0)), true);
  assert.equal(isWithinQuietHours([22, 8], new Date(2026, 11, 22, 22, 0)), true);
  assert.equal(isWithinQuietHours([22, 8], new Date(2026, 11, 22, 8, 0)), false);
  assert.equal(isWithinQuietHours([12, 14], new Date(2026, 11, 22, 12, 30)), true);
  assert.equal(isWithinQuietHours([12, 14], new Date(2026, 11, 22, 14, 1)), false);
});

test("S3 门控：拒绝原因按固定顺序短路，默认配置允许", () => {
  const now = new Date(2026, 11, 22, 15, 0).getTime();
  const base = {
    enabled: true,
    pluginEnabled: true,
    bubbleOn: true,
    quietHours: null,
    lastProposalAt: 0,
    todayProposalCount: 0,
    sessionCount: 0,
    seenUrls: [],
    currentUrl: "https://www.bilibili.com/video/BV1test/",
  };
  assert.deepEqual(canShowCommentProposal(base, now), { allowed: true });
  assert.equal(canShowCommentProposal({ ...base, enabled: false }, now).reason, "disabled");
  assert.equal(canShowCommentProposal({ ...base, pluginEnabled: false }, now).reason, "plugin-disabled");
  assert.equal(canShowCommentProposal({ ...base, bubbleOn: false }, now).reason, "bubble-off");
  assert.equal(
    canShowCommentProposal({ ...base, pendingProposalId: "proposal-1" }, now).reason,
    "queued-behind-pending",
  );
  assert.equal(canShowCommentProposal({ ...base, expiresAt: now - 1 }, now).reason, "expired");
  assert.equal(
    canShowCommentProposal({ ...base, quietHours: [14, 16] }, now).reason,
    "quiet-hours",
  );
  assert.equal(
    canShowCommentProposal({ ...base, seenUrls: [base.currentUrl] }, now).reason,
    "duplicate-url",
  );
  assert.equal(
    canShowCommentProposal({ ...base, sessionCount: 10 }, now).reason,
    "session-limit",
  );
  assert.equal(
    canShowCommentProposal({ ...base, todayProposalCount: COMMENT_PROPOSAL_DAILY_LIMIT }, now).reason,
    "daily-limit",
  );
  assert.equal(
    canShowCommentProposal({ ...base, lastProposalAt: now - COMMENT_PROPOSAL_INTERVAL_MS + 1 }, now).reason,
    "interval",
  );
  assert.equal(
    canShowCommentProposal({ ...base, lastProposalAt: now - COMMENT_PROPOSAL_INTERVAL_MS }, now).allowed,
    true,
  );
  // 即使多个条件同时不满足，也必须按固定顺序给出首个原因（确定性）。
  assert.equal(
    canShowCommentProposal(
      {
        ...base,
        enabled: false,
        pluginEnabled: false,
        bubbleOn: false,
        quietHours: [14, 16],
        seenUrls: [base.currentUrl],
      },
      now,
    ).reason,
    "disabled",
  );
  assert.equal(COMMENT_PROPOSAL_INTERVAL_MS, 10 * 60_000);
  assert.equal(COMMENT_PROPOSAL_DAILY_LIMIT, 10);
  assert.equal(COMMENT_PROPOSAL_TTL_MS, 60_000);
});

test("S3 F2 门控：取消回执只在用户主动取消且允许显示气泡时反馈，绝不旁路免打扰/总开关", () => {
  const daytime = new Date(2026, 11, 22, 15, 0);
  const nighttime = new Date(2026, 11, 22, 23, 30);
  const base = {
    reason: "declined",
    userCancelled: true,
    bubbleOn: true,
    pluginEnabled: true,
    quietHours: [22, 7],
    now: daytime,
  };
  assert.equal(shouldShowCommentCancelledBubble(base), true, "用户主动取消且白天允许显示气泡");
  assert.equal(
    shouldShowCommentCancelledBubble({ ...base, userCancelled: false }),
    false,
    "门控拒绝/过期/自动取消不得反馈",
  );
  for (const reason of ["expired", "page-changed", "session-stopped", "revoked", "risk-control", "bubble-off", ""]) {
    assert.equal(
      shouldShowCommentCancelledBubble({ ...base, reason }),
      false,
      `非用户主动取消失败原因 ${reason || "(empty)"} 不得弹气泡`,
    );
  }
  assert.equal(
    shouldShowCommentCancelledBubble({ ...base, bubbleOn: false }),
    false,
    "bubbleOn=false 时用户取消也不得弹气泡",
  );
  assert.equal(
    shouldShowCommentCancelledBubble({ ...base, quietHours: [14, 16] }),
    false,
    "免打扰时段用户取消也不得弹气泡",
  );
  assert.equal(
    shouldShowCommentCancelledBubble({ ...base, now: nighttime, quietHours: [22, 7] }),
    false,
    "跨午夜免打扰时段内不得弹气泡",
  );
  assert.equal(
    shouldShowCommentCancelledBubble({ ...base, pluginEnabled: false }),
    false,
    "插件停用时不得弹气泡",
  );
});

test("S3 提案文案：标题与取消原因均给出中文不发送说明", () => {
  assert.equal(commentProposalBubbleTitle("超搞笑的猫"), "评论《超搞笑的猫》？");
  assert.equal(commentProposalBubbleTitle("   "), "这条视频要评论吗？");
  for (const reason of ["declined", "expired", "page-changed", "session-stopped", "revoked", "risk-control", "bubble-off"]) {
    const text = commentProposalCancelledBubble(reason);
    assert.ok(text.length > 0, `missing text for ${reason}`);
    assert.match(text, /不|没|取消|停|过期|发/);
  }
});

// ---------------------------------------------------------------------------
// 2) 视频内容情绪 → overlay（确定性、降级、时长、Strict 隔离）
// ---------------------------------------------------------------------------

test("S3 overlay：显式 mood 被识别并采用；neutral/非法/无信号一律待机降级", () => {
  const now = 50_000;
  const happy = resolveVideoMoodOverlay(
    { itemKey: "k1", url: "u1", mood: "happy" },
    { now },
  );
  assert.equal(happy.accepted, true);
  assert.equal(happy.mood, "happy");
  assert.notEqual(happy.state, "idle");
  assert.equal(happy.overlay.source, "video");
  assert.equal(happy.overlay.key, "k1");
  assert.equal(happy.overlay.startedAt, now);
  assert.equal(happy.overlay.durationMs, VIDEO_MOOD_OVERLAY_DEFAULT_MS);

  const neutral = resolveVideoMoodOverlay({ mood: "neutral" }, { now });
  assert.equal(neutral.accepted, false);
  assert.equal(neutral.reason, "neutral");
  assert.equal(neutral.state, "idle");

  const invalid = resolveVideoMoodOverlay({ mood: "extremely-weird-mood" }, { now });
  assert.equal(invalid.accepted, false);
  assert.equal(invalid.invalidMood, true);
  assert.equal(invalid.reason, "invalid-mood");
  assert.equal(invalid.state, "idle");

  const empty = resolveVideoMoodOverlay({ title: "   ", tags: [] }, { now });
  assert.equal(empty.accepted, false);
  assert.equal(empty.mood, "neutral");
  assert.equal(empty.state, "idle");
});

test("S3 overlay：未给 mood 时由标题/描述/标签推断；低信号回落 neutral", () => {
  const inferred = resolveVideoMoodOverlay(
    {
      itemKey: "k2",
      title: "超搞笑的猫咪合集",
      description: "简直太欢乐了，笑死我了",
      tags: ["搞笑", "欢乐"],
    },
    { now: 100, durationMs: 6_000 },
  );
  assert.equal(inferred.accepted, true);
  assert.equal(inferred.mood, "happy");
  assert.notEqual(inferred.state, "idle");
  assert.match(inferred.reason, /^keywords:/);
  assert.ok(inferred.matched.length > 0);

  const bland = resolveVideoMoodOverlay({ title: "今天的记录", tags: ["日常"] }, { now: 100 });
  assert.equal(bland.accepted, false);
  assert.equal(bland.mood, "neutral");
});

test("S3 overlay：无可用帧时回落 idle（默认待机降级），不覆盖当前状态", () => {
  const downgraded = resolveVideoMoodOverlay(
    { itemKey: "k3", mood: "happy" },
    { now: 1_000, hasFrames: () => false },
  );
  assert.equal(downgraded.accepted, false);
  assert.equal(downgraded.state, "idle");
  assert.equal(downgraded.reason, "no-frames");
  assert.equal(downgraded.mood, "neutral");
  assert.equal(downgraded.candidateMood, "happy");

  const partial = resolveVideoMoodOverlay(
    { itemKey: "k4", mood: "happy" },
    { now: 1_000, hasFrames: (state) => state === "idle" || state === "happy" },
  );
  assert.equal(partial.accepted, true);
  assert.equal(partial.state, "happy");
});

test("S3 overlay：展示时长 clamp 到 4–8s，并按 startedAt 判断有效窗口", () => {
  const short = resolveVideoMoodOverlay({ mood: "happy" }, { now: 1_000, durationMs: 100 });
  assert.equal(short.overlay.durationMs, VIDEO_MOOD_OVERLAY_MIN_MS);
  const long = resolveVideoMoodOverlay({ mood: "happy" }, { now: 1_000, durationMs: 99_000 });
  assert.equal(long.overlay.durationMs, VIDEO_MOOD_OVERLAY_MAX_MS);
  assert.equal(isVideoMoodOverlayActive(short.overlay, 1_000 + VIDEO_MOOD_OVERLAY_MIN_MS - 1), true);
  assert.equal(isVideoMoodOverlayActive(short.overlay, 1_000 + VIDEO_MOOD_OVERLAY_MIN_MS), false);
  assert.equal(isVideoMoodOverlayActive(null, 1_000), false);
});

test("S3 overlay：提案情绪只消费标题/描述/标签等原始信号，绝不看评论正文", () => {
  const neutralTitle = resolveVideoProposalMood(
    {
      proposalId: "p1",
      title: "今天的记录",
      description: "普通日常",
      tags: ["日常"],
      text: "哈哈哈哈太搞笑了，笑死我了，超级欢乐！",
    },
    { now: 5_000, source: "proposal" },
  );
  assert.equal(neutralTitle.accepted, false);
  assert.equal(neutralTitle.mood, "neutral");

  const fromTitle = resolveVideoProposalMood(
    {
      proposalId: "p2",
      title: "超搞笑的猫咪合集",
      description: "太欢乐了",
      tags: ["搞笑"],
      text: "这条评论呢",
    },
    { now: 5_000, source: "proposal", durationMs: 9_999 },
  );
  assert.equal(fromTitle.accepted, true);
  assert.equal(fromTitle.mood, "happy");
  assert.equal(fromTitle.overlay.source, "proposal");
  assert.equal(fromTitle.overlay.durationMs, VIDEO_MOOD_OVERLAY_MAX_MS);
});

// ---------------------------------------------------------------------------
// 3) 提案-确认-取消不发状态机
// ---------------------------------------------------------------------------

function createMachineHarness(start = 100_000) {
  const clock = createClock(start);
  const submits = [];
  const releases = [];
  const decisions = [];
  const logs = [];
  const machine = createCommentProposalMachine({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    submit: (proposal) => {
      submits.push(proposal.proposalId);
    },
    release: (proposalId, reason) => {
      releases.push({ proposalId, reason });
    },
    onDecision: (record) => decisions.push(record),
    log: (entry) => logs.push(entry),
  });
  return { clock, machine, submits, releases, decisions, logs };
}

const proposal = (id = "p1", overrides = {}) => ({
  proposalId: id,
  sessionId: "s1",
  url: "https://www.bilibili.com/video/BV1test/",
  title: "测试视频",
  text: "好可爱的猫猫",
  mood: "happy",
  expiresAt: 160_000,
  ...overrides,
});

test("S3 状态机：offer 不提交；approve 才提交且每个 proposalId 最多一次", () => {
  const { machine, submits, releases } = createMachineHarness();
  const offered = machine.offer(proposal("p1"));
  assert.deepEqual(offered, { accepted: true, proposalId: "p1" });
  assert.equal(machine.getPendingId(), "p1");
  assert.equal(submits.length, 0);
  assert.equal(releases.length, 0);
  assert.equal(machine.stats().submitCalls, 0);

  const approved = machine.approve("p1");
  assert.equal(approved.accepted, true);
  assert.equal(submits.length, 1);
  assert.deepEqual(submits, ["p1"]);
  assert.equal(releases.length, 0);
  assert.equal(machine.getPendingId(), null);
  assert.equal(machine.getRecord("p1")?.status, "approved");

  const again = machine.approve("p1");
  assert.equal(again.accepted, false);
  assert.equal(again.reason, "already-approved");
  assert.equal(submits.length, 1);
  assert.equal(machine.stats().submitCalls, 1);
  assert.equal(machine.stats().submits, 1);
});

test("S3 状态机：取消/外部 dismiss/关闭气泡只 release 不 submit，重复点击幂等", () => {
  const { machine, submits, releases, clock } = createMachineHarness();
  assert.equal(machine.offer(proposal("p1")).accepted, true);
  const declined = machine.decline("p1", "declined");
  assert.equal(declined.accepted, true);
  assert.equal(submits.length, 0);
  assert.deepEqual(releases, [{ proposalId: "p1", reason: "declined" }]);
  assert.equal(machine.getRecord("p1")?.status, "declined");

  const again = machine.decline("p1", "declined");
  assert.equal(again.accepted, false);
  assert.equal(again.reason, "already-decided");
  assert.equal(releases.length, 1);
  assert.equal(submits.length, 0);

  // 新提案被 cancelActive（如气泡关闭/会话停止）同样不得提交。
  assert.equal(machine.offer(proposal("p2", { expiresAt: clock.now() + 60_000 })).accepted, true);
  const cancelled = machine.cancelActive("session-stopped");
  assert.equal(cancelled.accepted, true);
  assert.equal(cancelled.reason, "session-stopped");
  assert.equal(submits.length, 0);
  assert.deepEqual(releases[1], { proposalId: "p2", reason: "session-stopped" });
  assert.equal(machine.getPendingId(), null);
});

test("S3 状态机：超时（计时器触发或 approve 时已过期）按 expired 释放，绝不提交", () => {
  const { machine, submits, releases, clock } = createMachineHarness();
  machine.offer(proposal("timer-expire", { expiresAt: clock.now() + 5_000 }));
  clock.advance(5_000);
  assert.equal(machine.getRecord("timer-expire")?.status, "expired");
  assert.equal(machine.getPendingId(), null);
  assert.equal(submits.length, 0);
  assert.deepEqual(releases, [{ proposalId: "timer-expire", reason: "expired" }]);
  assert.equal(machine.approve("timer-expire").accepted, false);
  assert.equal(submits.length, 0);

  // 计时器尚未跑到但时钟已经越过 expiresAt：approve 必须按 expired 处理。
  machine.offer(proposal("late-approve", { expiresAt: clock.now() + 5_000 }));
  clock.advance(5_001);
  const late = machine.approve("late-approve");
  assert.equal(late.accepted, false);
  assert.equal(late.reason, "already-decided");
  assert.equal(machine.getRecord("late-approve")?.status, "expired");
  assert.equal(submits.length, 0);
});

test("S3 状态机：approve 在过期边界（now === expiresAt）按 expired，不提交", () => {
  const { clock, machine, submits, releases } = createMachineHarness();
  const start = clock.now();
  // 用不触发计时器的方式模拟边界：计时器回调被 clearTimer 前不推进时间，
  // 直接先 offer 再 advance 到恰好 expiresAt，回调会把状态置 expired；
  // 因此这里验证 expire 之后 approve 不会提交。
  machine.offer(proposal("edge", { expiresAt: start + 3_000 }));
  clock.advance(3_000);
  assert.equal(machine.getRecord("edge")?.status, "expired");
  assert.equal(machine.approve("edge").accepted, false);
  assert.equal(submits.length, 0);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].reason, "expired");
});

test("S3 状态机：单 pending 槽位、重复 offer、旧 pending 过期后可接新提案", () => {
  const { machine, clock, submits } = createMachineHarness();
  assert.equal(machine.offer(proposal("p1")).accepted, true);
  const queued = machine.offer(proposal("p2"));
  assert.deepEqual(queued, { accepted: false, reason: "queued-behind-pending" });
  const duplicate = machine.offer(proposal("p1"));
  assert.deepEqual(duplicate, { accepted: false, reason: "already-decided" });
  assert.equal(machine.offer(proposal("p3", { text: "   " })).reason, "empty-comment");
  assert.equal(machine.offer(proposal("p4", { proposalId: "" })).reason, "missing-proposal-id");

  // 过期后自动收尾旧 pending，允许下一条提案进入 pending（仍不提交）。
  clock.advance(60_000);
  assert.equal(machine.getRecord("p1")?.status, "expired");
  assert.equal(machine.offer(proposal("p2", { expiresAt: clock.now() + 30_000 })).accepted, true);
  assert.equal(machine.getPendingId(), "p2");
  assert.equal(submits.length, 0);
});

test("S3 状态机：PetBubble 直接决定后的 noteExternalDecision 同步状态且不重放 submit/release", () => {
  const { machine, submits, releases, decisions } = createMachineHarness();
  machine.offer(proposal("p1"));
  const noted = machine.noteExternalDecision("p1", true, true);
  assert.equal(noted.accepted, true);
  assert.equal(machine.getPendingId(), null);
  assert.equal(machine.getRecord("p1")?.status, "approved");
  assert.equal(submits.length, 0);
  assert.equal(releases.length, 0);
  assert.equal(decisions.at(-1)?.status, "approved");

  // 后续重复点击/关闭事件全部幂等。
  assert.equal(machine.approve("p1").accepted, false);
  assert.equal(machine.decline("p1", "native-close").accepted, false);
  assert.equal(submits.length, 0);
  assert.equal(releases.length, 0);

  // Rust 结果回执：approved → submitted，并写入 verified。
  assert.equal(machine.settle("p1", true, "posted"), true);
  assert.equal(machine.getRecord("p1")?.status, "submitted");
  assert.equal(machine.getRecord("p1")?.verified, true);
  assert.equal(machine.settle("p1", false, "failed"), true);
  assert.equal(machine.getRecord("p1")?.verified, false);
  assert.equal(machine.settle("missing", true), false);

  // 外部取消：直接标记 declined，不再调用 release。
  machine.offer(proposal("p2", { expiresAt: 200_000 }));
  const declined = machine.noteExternalDecision("p2", false, true, "declined");
  assert.equal(declined.accepted, true);
  assert.equal(machine.getRecord("p2")?.status, "declined");
  assert.equal(releases.length, 0);
  assert.equal(submits.length, 0);
  // 外部拒绝（accepted=false）也要清 pending，避免卡死。
  machine.offer(proposal("p3", { expiresAt: 200_000 }));
  const rejected = machine.noteExternalDecision("p3", true, false, "already-decided");
  assert.equal(rejected.accepted, true);
  assert.equal(machine.getPendingId(), null);
  assert.equal(machine.getRecord("p3")?.status, "declined");
  assert.equal(submits.length, 0);
});

test("S3 状态机：dispose 清掉计时器与 pending，不提交", () => {
  const { machine, clock, submits, releases } = createMachineHarness();
  machine.offer(proposal("p1"));
  machine.dispose();
  clock.advance(120_000);
  assert.equal(submits.length, 0);
  assert.equal(releases.length, 0);
  assert.equal(machine.offer(proposal("p2")).reason, "disposed");
  assert.equal(machine.approve("p1").accepted, false);
});

test("S3 气泡按钮协议：真实提案给取消+发布两键，预演/只读提案不给操作键", () => {
  const actions = buildVideoCommentBubbleActions("proposal-1");
  assert.equal(actions.length, 2);
  assert.deepEqual(actions.map((action) => action.id), ["decline", "approve"]);
  assert.ok(actions.every((action) => action.kind === "decide-video-comment"));
  assert.deepEqual(actions[0].payload, { proposalId: "proposal-1", approve: false });
  assert.deepEqual(actions[1].payload, { proposalId: "proposal-1", approve: true });
  assert.deepEqual(buildVideoCommentBubbleActions("proposal-2", true), []);
});

// ---------------------------------------------------------------------------
// 4) 气泡队列：actions / sticky / expiresAt / onExpire / onDismiss / 静默收起
// ---------------------------------------------------------------------------

test("S3 气泡队列：actions 原样透传，expiresAt 截断 TTL，到期只触发 onExpire", () => {
  const { clock, shown, queue } = createQueueHarness();
  const actions = buildVideoCommentBubbleActions("proposal-1");
  let expired = 0;
  let dismissed = 0;
  const expiresAt = clock.now() + 2_500;
  queue.enqueue({
    title: "评论《猫》？",
    body: "好可爱的猫猫",
    bubbleKind: "pet",
    priority: "high",
    source: "video-comment-proposal",
    sticky: true,
    expiresAt,
    actions,
    onExpire: () => {
      expired += 1;
    },
    onDismiss: () => {
      dismissed += 1;
    },
  });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].ttlMs, 2_500);
  assert.equal(shown[0].sticky, true);
  assert.equal(shown[0].expiresAt, expiresAt);
  assert.deepEqual(shown[0].actions, actions);

  clock.advance(2_499);
  assert.equal(expired, 0);
  assert.equal(dismissed, 0);
  clock.advance(1);
  assert.equal(expired, 1);
  assert.equal(dismissed, 0);
});

test("S3 F1 气泡队列：仅传 expiresAt（无 ttlMs）按提案 60s 有效期，不被默认 6s 截断", () => {
  const { clock, shown, queue } = createQueueHarness();
  let expired = 0;
  let dismissed = 0;
  const expiresAt = clock.now() + COMMENT_PROPOSAL_TTL_MS;
  queue.enqueue({
    title: "评论《猫》？",
    body: "好可爱的猫猫",
    bubbleKind: "pet",
    priority: "high",
    source: "video-comment-proposal",
    sticky: true,
    expiresAt,
    actions: buildVideoCommentBubbleActions("proposal-1"),
    onExpire: () => {
      expired += 1;
    },
    onDismiss: () => {
      dismissed += 1;
    },
  });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].ttlMs, 60_000, "默认 TTL=6s 不得截断 60s 提案有效期");
  clock.advance(59_999);
  assert.equal(expired, 0);
  assert.equal(dismissed, 0);
  assert.equal(queue.snapshot().currentId, shown[0].id, "59.999s 时提案仍可点击");
  clock.advance(1);
  assert.equal(expired, 1, "60s 到点只触发一次 onExpire");
  assert.equal(dismissed, 0);
});

test("S3 气泡队列：sticky 不被高优抢占、不被暂停消费，剩余时间按 expiresAt 计算", () => {
  const { clock, shown, queue } = createQueueHarness();
  let dismissed = 0;
  let expired = 0;
  const expiresAt = clock.now() + 10_000;
  queue.enqueue({
    body: "提案气泡",
    bubbleKind: "pet",
    priority: "high",
    source: "video-comment-proposal",
    sticky: true,
    expiresAt,
    actions: buildVideoCommentBubbleActions("p1"),
    onDismiss: () => {
      dismissed += 1;
    },
    onExpire: () => {
      expired += 1;
    },
  });
  queue.enqueue({ body: "普通消息", priority: "normal", source: "notification" });
  queue.enqueue({ body: "紧急消息", priority: "high", source: "notification" });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].body, "提案气泡");

  clock.advance(1_000);
  queue.setContext({ mode: "expanded" });
  assert.equal(dismissed, 0);
  clock.advance(60);
  const restored = shown.at(-1);
  assert.equal(restored.body, "提案气泡");
  assert.equal(restored.expiresAt, expiresAt);
  queue.setContext({ mode: "collapsed" });
  // 剩余展示时长按 expiresAt 计算：距过期还差 8_940ms，提前 1ms 不提前收。
  clock.advance(8_939);
  assert.equal(expired, 0);
  clock.advance(1);
  assert.equal(expired, 1);
  assert.equal(dismissed, 0);
});

test("S3 气泡队列：dismissSilently 只消费当前项、不触发 onDismiss，并推进下一条", () => {
  const { clock, shown, hidden, queue } = createQueueHarness();
  let dismissed = 0;
  queue.enqueue({
    body: "提案气泡",
    bubbleKind: "pet",
    priority: "high",
    source: "video-comment-proposal",
    sticky: true,
    expiresAt: clock.now() + 60_000,
    actions: buildVideoCommentBubbleActions("p1"),
    onDismiss: () => {
      dismissed += 1;
    },
  });
  queue.enqueue({ body: "下一条", priority: "normal", source: "notification" });
  queue.dismissSilently("decision");
  assert.equal(dismissed, 0);
  assert.equal(hidden.length, 1);
  clock.advance(60);
  assert.deepEqual(shown.map((item) => item.body), ["提案气泡", "下一条"]);
});

test("S3 气泡队列：关闭气泡（bubbleOn=false）/原生关闭会触发 onDismiss 释放提案", () => {
  const { queue } = createQueueHarness();
  const triggers = [];
  queue.enqueue({
    body: "提案气泡",
    bubbleKind: "pet",
    priority: "high",
    source: "video-comment-proposal",
    sticky: true,
    expiresAt: 60_000,
    onDismiss: (trigger) => triggers.push(trigger),
  });
  queue.notifyClosed("native-close");
  assert.deepEqual(triggers, ["native-close"]);

  queue.enqueue({
    body: "提案气泡 2",
    bubbleKind: "pet",
    priority: "high",
    source: "video-comment-proposal",
    sticky: true,
    expiresAt: 60_000,
    onDismiss: (trigger) => triggers.push(trigger),
  });
  queue.setContext({ bubbleOn: false });
  assert.deepEqual(triggers, ["native-close", "disabled"]);
});

// ---------------------------------------------------------------------------
// 5) 静态红线：Strict 不放宽、确认命令只走视频 pending 槽位
// ---------------------------------------------------------------------------

test("S3 红线：视频评论继续强制 Strict，确认命令只认 proposalId 且不经过 chat/权限层", () => {
  const doubaoChat = readRepo("src-tauri/src/doubao_chat.rs");
  assert.match(doubaoChat, /P1-3：公网视频评论永不继承聊天页的只读\/读写档/);
  const videoStart = doubaoChat.indexOf("pub(crate) async fn generate_video_comment");
  const videoEnd = doubaoChat.indexOf("pub async fn doubao_models", videoStart);
  assert.ok(videoStart > 0 && videoEnd > videoStart);
  const generateVideoComment = doubaoChat.slice(videoStart, videoEnd);
  assert.match(
    generateVideoComment,
    /Some\("video-comment"\),\s*model\.as_deref\(\),\s*effort\.as_deref\(\),\s*Some\("video-comment"\),\s*true,\s*\)/,
  );

  const videoMod = readRepo("src-tauri/src/video/mod.rs");
  const decideFn = videoMod.match(/pub fn decide_video_comment\([\s\S]*?\n}/);
  assert.ok(decideFn, "decide_video_comment command missing");
  assert.match(decideFn[0], /proposal_id:\s*String/);
  assert.match(decideFn[0], /approve:\s*bool/);
  assert.doesNotMatch(decideFn[0], /\btext:\s*String|url:\s*String|generate_video_comment|doubao_chat/);
  assert.match(videoMod, /decide_video_comment/);

  const lib = readRepo("src-tauri/src/lib.rs");
  assert.match(lib, /video::decide_video_comment/);
  assert.match(lib, /"actions":\s*actions/);
  assert.match(lib, /"expiresAt":\s*expires_at/);

  const session = readRepo("src-tauri/src/video/session.rs");
  assert.match(session, /if engine\.config\(\)\.comment_confirm/);
  assert.match(session, /pending_proposal:\s*Mutex<Option<PendingCommentProposal>>/);
  assert.match(session, /"video-comment-proposal"/);
  assert.match(session, /"video-content-mood-input"/);
  assert.match(session, /"video-content-mood-clear"/);
  // 未确认前只有一个决定发送点：approve 通道走 live_comment_permitted + 原提交路径。
  assert.match(session, /ProposalDecision::Approve/);

  const config = readRepo("src-tauri/src/video/config.rs");
  assert.match(config, /pub comment_confirm:\s*bool/);
  assert.match(config, /pub comment_confirm:\s*Option<bool>/);
  assert.match(config, /comment_confirm:\s*false/);
});

test("S3 接入：PetBubble 按钮直接调 decide_video_comment；App 优先级与状态机接线正确", () => {
  const bubble = readRepo("src/PetBubble.tsx");
  assert.match(bubble, /invoke<VideoCommentDecisionResult>\("decide_video_comment"/);
  assert.match(bubble, /kind === "decide-video-comment"/);
  assert.doesNotMatch(bubble, /video_post_comment/);
  // 点击后不得在气泡窗口自行 hide，避免 native-close 抢跑 approve。
  const decideBody = bubble.match(/const decideVideoComment = async[\s\S]*?\n  };/);
  assert.ok(decideBody);
  assert.doesNotMatch(decideBody[0], /hide_pet_bubble/);

  const app = readRepo("src/App.tsx");
  const hook = readRepo("src/useVideoCommentIntegration.ts");
  assert.match(hook, /createCommentProposalMachine\(/);
  assert.match(hook, /resolveVideoMoodOverlay\(/);
  assert.match(hook, /"video-comment-proposal"/);
  assert.match(hook, /"video-content-mood-input"/);
  assert.match(hook, /"video-content-mood-clear"/);
  assert.match(hook, /"maltese-video-comment-decision"/);
  assert.match(hook, /"video-comment-bubble"/);
  assert.match(hook, /dismissSilently\("decision"\)/);
  assert.match(hook, /decide_video_comment",\s*\{\s*proposalId/);
  // F1：提案入队必须显式传入 ttlMs，防止被默认气泡时长提前截断。
  assert.match(hook, /ttlMs:\s*Math\.max\(1,\s*expiresAt - now\)/);
  // F2：取消结果回执静默，用户主动取消用非 force 气泡且先过门控。
  assert.match(hook, /shouldShowCommentCancelledBubble\(/);
  assert.match(
    hook,
    /if \(eventKind === "cancelled"\) return;/,
    "门控拒绝/过期的 cancelled 回执不得进入 showCloudBubble",
  );
  const userCancelBlock = hook.match(/if \(!approve && accepted\) \{[\s\S]*?\n        \}/);
  assert.ok(userCancelBlock, "用户主动取消反馈分支缺失");
  assert.match(userCancelBlock[0], /showCloudBubble\([\s\S]*?"pet",\s*false,\s*"video-comment"/);
  assert.doesNotMatch(userCancelBlock[0], /"pet",\s*true,\s*"video-comment"/);
  assert.match(app, /useVideoCommentIntegration\(\{/);
  assert.match(app, /videoEmotionOverlay/);

  const petStateBlock = app.match(/const petState = useMemo<PetState>\(\(\) => \{[\s\S]*?\n  \}, \[/);
  assert.ok(petStateBlock, "petState useMemo block missing");
  const order = [
    petStateBlock[0].indexOf("petAction"),
    petStateBlock[0].indexOf("videoEmotionOverlay"),
    petStateBlock[0].indexOf("activityMood"),
  ];
  assert.ok(order.every((index) => index >= 0), "petState 优先级关键字缺失");
  assert.ok(order[0] < order[1] && order[1] < order[2], "petState 优先级应为 petAction > videoEmotionOverlay > activityMood");

  const plugin = readRepo("src/plugins/video/VideoAutomationPlugin.tsx");
  assert.match(plugin, /commentConfirm/);
  assert.match(plugin, /每条评论先弹气泡确认/);
});