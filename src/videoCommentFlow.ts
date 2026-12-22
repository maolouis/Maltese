// T-62 S3：视频内容情绪 → 桌宠表情联动 + 视频评论「提案 → 确认 → 才发送」状态机。
//
// 纯 TypeScript / 零 React / 零 Tauri：Node 26 可直接 import 跑单测，App 只负责把
// Tauri 事件与气泡按钮接到这里。红线：
// - `submit` 只会在用户明确 approve 之后调用一次；decline / expire / 页面切走 /
//   会话停止 / 撤销授权 / 超时 / 重复点击 / 原生关闭都不会触发 submit。
// - 这里不接触 chat/agent 工具权限，也不生成或改写评论文本；只消费 Rust 已生成并
//   清洗过的提案，确认命令仍由 Rust `decide_video_comment` 校验 pending 槽位。
// - 情绪只做确定性词典推断（S1 `inferPetMood`）与状态选择（`pickStateForMood`）；
//   没有可用帧 / 低置信度 / 未知 mood 一律回落 neutral（默认待机 idle），不弹也不提案。

import {
  inferPetMood,
  petMoodFromLabel,
  pickStateForMood,
  type MoodCharacterId,
  type MoodVitals,
  type PetMood,
} from "./petEmotion.ts";
import type { PetState } from "./petTypes.ts";

/** 视频情绪 overlay 展示时长范围（预研 4–8s，默认 5s）。 */
export const VIDEO_MOOD_OVERLAY_MIN_MS = 4_000;
export const VIDEO_MOOD_OVERLAY_MAX_MS = 8_000;
export const VIDEO_MOOD_OVERLAY_DEFAULT_MS = 5_000;

/** 视频情绪输入事件 payload（Rust `video-content-mood-input` / 提案事件共用）。 */
export type VideoMoodSignalPayload = {
  sessionId?: string;
  url?: string;
  itemKey?: string;
  title?: string;
  description?: string;
  tags?: readonly string[];
  category?: string;
  engagement?: number;
  /** 可选：上游已经确定的 PetMood 标签；未知值按 invalid-mood 降级 neutral。 */
  mood?: string;
  at?: number;
};

export type VideoProposalPayload = VideoMoodSignalPayload & {
  proposalId?: string;
  /** Rust 已生成并清洗好的评论文本（不是情绪信号，不参与语义推断）。 */
  text?: string;
  expiresAt?: number;
  previewOnly?: boolean;
  kind?: string;
};

export type VideoMoodOverlay = {
  mood: PetMood;
  state: PetState;
  startedAt: number;
  durationMs: number;
  source: "video" | "proposal";
  key: string;
};

export type VideoMoodOverlayOptions = {
  now?: number;
  durationMs?: number;
  character?: MoodCharacterId;
  hasFrames?: (state: PetState) => boolean;
  vitals?: MoodVitals;
  vitalsWeights?: Readonly<Record<string, number>>;
  recentStates?: readonly PetState[];
  preferredState?: PetState;
  source?: "video" | "proposal";
};

export type VideoMoodOverlayResolution =
  | {
      accepted: true;
      mood: PetMood;
      state: PetState;
      confidence: number;
      reason: string;
      matched: string[];
      overlay: VideoMoodOverlay;
    }
  | {
      accepted: false;
      mood: "neutral";
      state: "idle";
      confidence: number;
      reason: string;
      matched: string[];
      /** 显式传入的 mood 无法识别时标 true，调用方只记一次 invalid-mood。 */
      invalidMood?: boolean;
      /** 推断出的原始情绪（若因无帧/低置信度被降级）；未知 mood 时为 neutral。 */
      candidateMood?: PetMood;
    };

function clampOverlayDuration(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return VIDEO_MOOD_OVERLAY_DEFAULT_MS;
  return Math.min(VIDEO_MOOD_OVERLAY_MAX_MS, Math.max(VIDEO_MOOD_OVERLAY_MIN_MS, Math.round(value)));
}

function overlayKey(payload: VideoMoodSignalPayload): string {
  return (payload.itemKey ?? payload.url ?? payload.title ?? "").trim();
}

/**
 * 视频内容情绪 → overlay 决策（确定性）：
 * 1. payload.mood 可识别 → 直接采用（neutral 直接拒绝）；
 * 2. payload.mood 非空但无法识别 → neutral + invalid-mood（只降级，不抛错）；
 * 3. 未给 mood → 用 S1 `inferPetMood` 只看标题/简介/标签/分区/engagement，
 *    绝不看评论文本；低置信度/无关键词 → neutral 不弹；
 * 4. 用 `pickStateForMood` 在当前角色帧池里选 state；无可用帧 → 回落 idle 并拒绝
 *    覆盖（默认待机降级）。
 */
export function resolveVideoMoodOverlay(
  payload: VideoMoodSignalPayload,
  options: VideoMoodOverlayOptions = {},
): VideoMoodOverlayResolution {
  const safePayload: VideoMoodSignalPayload = payload && typeof payload === "object" ? payload : {};
  const rawMood = safePayload.mood;
  let explicitMood: PetMood | null = null;
  if (rawMood !== undefined && rawMood !== null && String(rawMood).trim() !== "") {
    explicitMood = petMoodFromLabel(rawMood);
    if (!explicitMood) {
      return {
        accepted: false,
        mood: "neutral",
        state: "idle",
        confidence: 0,
        reason: "invalid-mood",
        matched: [],
        invalidMood: true,
      };
    }
  }

  let mood: PetMood;
  let confidence: number;
  let reason: string;
  let matched: string[];

  if (explicitMood) {
    mood = explicitMood;
    confidence = 1;
    reason = "explicit-mood";
    matched = [];
    if (mood === "neutral") {
      return { accepted: false, mood: "neutral", state: "idle", confidence: 0, reason: "neutral", matched: [] };
    }
  } else {
    const decision = inferPetMood({
      source: "video",
      title: typeof safePayload.title === "string" ? safePayload.title : undefined,
      description: typeof safePayload.description === "string" ? safePayload.description : undefined,
      tags: Array.isArray(safePayload.tags) ? safePayload.tags : undefined,
      category: typeof safePayload.category === "string" ? safePayload.category : undefined,
      engagement: typeof safePayload.engagement === "number" ? safePayload.engagement : undefined,
      at: safePayload.at,
    });
    mood = decision.mood;
    confidence = decision.confidence;
    reason = decision.reason;
    matched = decision.matched;
    if (mood === "neutral") {
      return { accepted: false, mood: "neutral", state: "idle", confidence, reason, matched };
    }
  }

  const state = pickStateForMood(mood, {
    character: options.character,
    hasFrames: options.hasFrames,
    vitals: options.vitals,
    vitalsWeights: options.vitalsWeights,
    recentStates: options.recentStates,
    preferredState: options.preferredState,
  });
  if (state === "idle") {
    return {
      accepted: false,
      mood: "neutral",
      state: "idle",
      confidence,
      reason: "no-frames",
      matched,
      candidateMood: mood,
    };
  }

  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const durationMs = clampOverlayDuration(options.durationMs);
  const overlay: VideoMoodOverlay = {
    mood,
    state,
    startedAt: now,
    durationMs,
    source: options.source ?? "video",
    key: overlayKey(safePayload),
  };
  return { accepted: true, mood, state, confidence, reason, matched, overlay };
}

/** 提案事件的 mood 解析：只消费标题/描述/标签等原始信号，不看评论文本。 */
export function resolveVideoProposalMood(
  payload: VideoProposalPayload,
  options: VideoMoodOverlayOptions = {},
): VideoMoodOverlayResolution {
  const signal: VideoMoodSignalPayload = {
    sessionId: payload.sessionId,
    url: payload.url,
    itemKey: payload.itemKey,
    title: payload.title,
    description: payload.description,
    tags: payload.tags,
    category: payload.category,
    engagement: payload.engagement,
    mood: payload.mood,
    at: payload.at,
  };
  return resolveVideoMoodOverlay(signal, { ...options, source: options.source ?? "proposal" });
}

/** overlay 是否仍在有效期内（App 渲染前也可用它兜底，不依赖 React 定时器）。 */
export function isVideoMoodOverlayActive(
  overlay: VideoMoodOverlay | null | undefined,
  now: number = Date.now(),
): overlay is VideoMoodOverlay {
  if (!overlay) return false;
  return now < overlay.startedAt + overlay.durationMs;
}

// ---------------------------------------------------------------------------
// 评论提案状态机（提案 → 确认 → 才发送 / 取消、过期、切走、停止一律不发送）
// ---------------------------------------------------------------------------

export type CommentProposalMood = PetMood;

export type CommentProposal = {
  proposalId: string;
  sessionId?: string;
  url: string;
  title: string;
  /** Rust 已生成、清洗、禁词过滤后的待发评论文本。 */
  text: string;
  mood?: CommentProposalMood;
  expiresAt: number;
  previewOnly?: boolean;
  receivedAt?: number;
};

export type CommentProposalStatus = "pending" | "approved" | "declined" | "expired" | "submitted";

export type CommentProposalRecord = {
  proposal: CommentProposal;
  status: CommentProposalStatus;
  reason?: string;
  decidedAt?: number;
  /** 仅在提交回执后写入：Rust 回读验证是否成功。 */
  verified?: boolean;
};

export type CommentProposalOfferResult =
  | { accepted: true; proposalId: string }
  | { accepted: false; reason: string };

export type CommentProposalDecisionOutcome = {
  accepted: boolean;
  reason?: string;
};

export type CommentProposalLogEvent =
  | "offer"
  | "approve"
  | "decline"
  | "expire"
  | "submitted"
  | "external-decision"
  | "dismissed";

export type CommentProposalLogEntry = {
  event: CommentProposalLogEvent;
  at: number;
  proposalId?: string;
  reason?: string;
  url?: string;
};

export type CommentProposalMachineDeps = {
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
  /**
   * 唯一提交出口：只允许由 approve() 触发，每个 proposalId 最多调用一次。
   * App 注入 `decide_video_comment({ proposalId, approve: true })`；测试注入 mock。
   */
  submit: (proposal: CommentProposal) => unknown;
  /** 取消/过期/丢弃时通知后端释放 pending 槽位；绝不触发提交。 */
  release?: (proposalId: string, reason: string) => unknown;
  onDecision?: (record: CommentProposalRecord) => void;
  log?: (entry: CommentProposalLogEntry) => void;
};

const DEFAULT_PROPOSAL_TTL_MS = 60_000;

/**
 * 单 pending 槽位状态机（确定性、可单测）：
 * - 同一时间只允许 1 条 pending；新提案记 `queued-behind-pending`（不并发弹窗）；
 * - approve 前 submit 调用次数恒为 0；approve 后 submit 恰好 1 次；
 * - decline / expire / cancelActive / noteExternalDecision(false) 只调用 release，
 *   绝不调用 submit；重复点击幂等返回 already-decided；
 * - approve 超时（now >= expiresAt）按 expired 处理，不提交；
 * - noteExternalDecision 用于 PetBubble 直接调用 decide_video_comment 后回传结果，
 *   由这里同步状态，避免原生关闭/队列推进再次释放或误提交。
 */
export class CommentProposalMachine {
  private readonly nowFn: () => number;
  private readonly setTimerFn: (callback: () => void, ms: number) => number;
  private readonly clearTimerFn: (handle: number) => void;
  private readonly submitFn: (proposal: CommentProposal) => unknown;
  private readonly releaseFn?: (proposalId: string, reason: string) => unknown;
  private readonly onDecisionFn?: (record: CommentProposalRecord) => void;
  private readonly logFn: (entry: CommentProposalLogEntry) => void;

  private readonly records = new Map<string, CommentProposalRecord>();
  private readonly submittedIds = new Set<string>();
  private readonly releasedIds = new Set<string>();
  private pendingId: string | null = null;
  private expiryTimer: number | null = null;
  private disposed = false;
  private submitCount = 0;
  private releaseCount = 0;

  constructor(deps: CommentProposalMachineDeps) {
    this.nowFn = deps.now ?? (() => Date.now());
    this.setTimerFn = deps.setTimer ?? ((callback, ms) => Number(setTimeout(callback, ms)));
    this.clearTimerFn = deps.clearTimer ?? ((handle) => clearTimeout(handle));
    this.submitFn = deps.submit;
    this.releaseFn = deps.release;
    this.onDecisionFn = deps.onDecision;
    this.logFn = deps.log ?? (() => undefined);
  }

  /** 当前 pending 提案（无则 null）。 */
  getPending(): CommentProposalRecord | null {
    if (!this.pendingId) return null;
    return this.records.get(this.pendingId) ?? null;
  }

  getPendingId(): string | null {
    return this.pendingId;
  }

  getRecord(proposalId: string): CommentProposalRecord | null {
    return this.records.get(proposalId) ?? null;
  }

  /** 诊断/测试：真实 submit/release 调用次数（不包含外部 PetBubble 直接决定）。 */
  stats(): { submitCalls: number; releaseCalls: number; submits: number; releases: number } {
    return {
      submitCalls: this.submitCount,
      releaseCalls: this.releaseCount,
      submits: this.submittedIds.size,
      releases: this.releasedIds.size,
    };
  }

  /** 接受一条提案进入 pending；不调用 submit，只启动过期计时器。 */
  offer(input: CommentProposal): CommentProposalOfferResult {
    if (this.disposed) return { accepted: false, reason: "disposed" };
    const proposalId = (input?.proposalId ?? "").trim();
    const text = (input?.text ?? "").trim();
    if (!proposalId) return { accepted: false, reason: "missing-proposal-id" };
    if (!text) return { accepted: false, reason: "empty-comment" };
    if (this.records.has(proposalId)) {
      return { accepted: false, reason: "already-decided" };
    }
    // 旧 pending 已过期时先按 expired 收尾，再允许新提案。
    if (this.pendingId) {
      const pendingRecord = this.records.get(this.pendingId);
      if (pendingRecord && this.nowFn() >= pendingRecord.proposal.expiresAt) {
        this.expire();
      } else {
        return { accepted: false, reason: "queued-behind-pending" };
      }
    }
    const now = this.nowFn();
    const receivedAt = typeof input.receivedAt === "number" && Number.isFinite(input.receivedAt)
      ? input.receivedAt
      : now;
    const expiresAt = Number.isFinite(input.expiresAt)
      ? input.expiresAt
      : now + DEFAULT_PROPOSAL_TTL_MS;
    const proposal: CommentProposal = {
      ...input,
      proposalId,
      text,
      expiresAt,
      receivedAt,
    };
    const record: CommentProposalRecord = { proposal, status: "pending" };
    this.records.set(proposalId, record);
    this.pendingId = proposalId;
    this.log({ event: "offer", at: now, proposalId, url: proposal.url });
    const delay = Math.max(1, expiresAt - now);
    this.expiryTimer = this.setTimerFn(() => {
      this.expiryTimer = null;
      if (this.pendingId === proposalId) {
        this.expire(proposalId);
      }
    }, delay);
    return { accepted: true, proposalId };
  }

  /** 用户确认：唯一允许调用 submit 的入口，且每个 proposalId 最多一次。 */
  approve(proposalId: string): CommentProposalDecisionOutcome {
    if (this.disposed) return { accepted: false, reason: "disposed" };
    const record = this.records.get(proposalId);
    if (!record) return { accepted: false, reason: "not-found" };
    if (record.status !== "pending" || this.pendingId !== proposalId) {
      return {
        accepted: false,
        reason: record.status === "approved" || record.status === "submitted" ? "already-approved" : "already-decided",
      };
    }
    const now = this.nowFn();
    if (now >= record.proposal.expiresAt) {
      this.declineInternal(proposalId, "expired");
      return { accepted: false, reason: "expired" };
    }
    this.clearExpiryTimer();
    this.pendingId = null;
    record.status = "approved";
    record.decidedAt = now;
    this.log({ event: "approve", at: now, proposalId, url: record.proposal.url });
    this.onDecisionFn?.(record);
    if (!this.submittedIds.has(proposalId)) {
      this.submittedIds.add(proposalId);
      this.submitCount += 1;
      try {
        const result = this.submitFn(record.proposal);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // 提交出口异常也不能重试提交；结果由 Rust/宿主回执处理。
      }
    }
    return { accepted: true };
  }

  /** 用户取消 / 原生关闭 / 气泡被丢弃：只释放后端 pending，绝不调用 submit。 */
  decline(proposalId: string, reason: string = "declined"): CommentProposalDecisionOutcome {
    if (this.disposed) return { accepted: false, reason: "disposed" };
    const record = this.records.get(proposalId);
    if (!record) return { accepted: false, reason: "not-found" };
    if (record.status !== "pending" || this.pendingId !== proposalId) {
      return { accepted: false, reason: "already-decided" };
    }
    return this.declineInternal(proposalId, reason);
  }

  /** 过期：当前 pending 到点未确认，按 expired 释放（不提交）。 */
  expire(proposalId?: string): CommentProposalDecisionOutcome {
    if (this.disposed) return { accepted: false, reason: "disposed" };
    const target = proposalId ?? this.pendingId ?? "";
    if (!target) return { accepted: false, reason: "not-found" };
    const record = this.records.get(target);
    if (!record) return { accepted: false, reason: "not-found" };
    if (record.status !== "pending" || this.pendingId !== target) {
      return { accepted: false, reason: "already-decided" };
    }
    return this.declineInternal(target, "expired");
  }

  /** 页面切走 / 会话停止 / 授权撤销 / 气泡关闭等统一取消当前 pending。 */
  cancelActive(reason: string): CommentProposalDecisionOutcome {
    if (this.disposed) return { accepted: false, reason: "disposed" };
    if (!this.pendingId) return { accepted: false, reason: "idle" };
    return this.decline(this.pendingId, reason);
  }

  /**
   * PetBubble 直接调用 `decide_video_comment` 后的状态同步：
   * - 不再调用 submit/release（命令已经下发到 Rust）；
   * - accepted=false 时也清掉本地 pending，避免卡死或二次释放。
   */
  noteExternalDecision(
    proposalId: string,
    approve: boolean,
    accepted: boolean,
    reason?: string,
  ): CommentProposalDecisionOutcome {
    if (this.disposed) return { accepted: false, reason: "disposed" };
    const record = this.records.get(proposalId);
    if (!record) return { accepted: false, reason: "not-found" };
    if (record.status !== "pending" || this.pendingId !== proposalId) {
      return { accepted: false, reason: "already-decided" };
    }
    const now = this.nowFn();
    this.clearExpiryTimer();
    this.pendingId = null;
    record.decidedAt = now;
    if (accepted) {
      record.status = approve ? "approved" : "declined";
      if (!approve) record.reason = reason ?? "declined";
    } else {
      record.status = reason === "expired" ? "expired" : "declined";
      record.reason = reason ?? "rejected";
    }
    this.log({
      event: "external-decision",
      at: now,
      proposalId,
      reason: accepted ? (approve ? "approved" : (reason ?? "declined")) : (reason ?? "rejected"),
      url: record.proposal.url,
    });
    this.onDecisionFn?.(record);
    return { accepted: true };
  }

  /** Rust 结果气泡回执：approved → submitted（verified 标记回读结果）。 */
  settle(proposalId: string, verified: boolean, reason?: string): boolean {
    const record = this.records.get(proposalId);
    if (!record) return false;
    if (record.status === "submitted") {
      record.verified = verified;
      return true;
    }
    if (record.status !== "approved") return false;
    record.status = "submitted";
    record.verified = verified;
    if (reason) record.reason = reason;
    record.decidedAt = this.nowFn();
    this.log({
      event: "submitted",
      at: record.decidedAt,
      proposalId,
      reason: verified ? "verified" : (reason ?? "unverified"),
      url: record.proposal.url,
    });
    this.onDecisionFn?.(record);
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.clearExpiryTimer();
    this.pendingId = null;
  }

  private declineInternal(proposalId: string, reason: string): CommentProposalDecisionOutcome {
    const record = this.records.get(proposalId);
    if (!record) return { accepted: false, reason: "not-found" };
    const now = this.nowFn();
    this.clearExpiryTimer();
    this.pendingId = null;
    record.status = reason === "expired" ? "expired" : "declined";
    record.reason = reason;
    record.decidedAt = now;
    this.log({
      event: reason === "expired" ? "expire" : "decline",
      at: now,
      proposalId,
      reason,
      url: record.proposal.url,
    });
    this.onDecisionFn?.(record);
    if (!this.releasedIds.has(proposalId)) {
      this.releasedIds.add(proposalId);
      this.releaseCount += 1;
      try {
        this.releaseFn?.(proposalId, reason);
      } catch {
        // 释放失败不影响本地状态；Rust 侧 TTL 到期同样不会提交。
      }
    }
    return { accepted: true, reason };
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== null) {
      this.clearTimerFn(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  private log(entry: CommentProposalLogEntry): void {
    this.logFn(entry);
  }
}

export function createCommentProposalMachine(deps: CommentProposalMachineDeps): CommentProposalMachine {
  return new CommentProposalMachine(deps);
}

/** 气泡按钮的稳定动作协议：PetBubble 只认 kind + payload，不直接碰业务状态。 */
export type VideoCommentActionKind = "decide-video-comment";

export type VideoCommentBubbleAction = {
  id: "approve" | "decline";
  label: string;
  kind: VideoCommentActionKind;
  style: "primary" | "secondary";
  payload: { proposalId: string; approve: boolean };
};

export function buildVideoCommentBubbleActions(
  proposalId: string,
  previewOnly = false,
): VideoCommentBubbleAction[] {
  if (previewOnly) return [];
  return [
    {
      id: "decline",
      label: "不发了",
      kind: "decide-video-comment",
      style: "secondary",
      payload: { proposalId, approve: false },
    },
    {
      id: "approve",
      label: "发布",
      kind: "decide-video-comment",
      style: "primary",
      payload: { proposalId, approve: true },
    },
  ];
}