// 视频「自动评论」策略层（纯函数，node --test 可直接跑）。
//
// 触发/去重/安全阀都在这里定义，Rust 侧只需要按契约调用：
// - 一条视频只在「采完且停留 ≥8s」后评论一次（同 canonicalUrl 去重）；
// - 两次评论最小间隔 3 分钟、单次会话最多 10 条；
// - 只评论视频页（首页/搜索页不评）；
// - 未登录/风控 → 本会话停止自动评论；
// - 生成失败返回空文本，调用方必须记录失败并跳过发送，不使用模板冒充模型结果。

export const COMMENT_MAX_CHARS = 40;
export const COMMENT_MIN_INTERVAL_MS = 3 * 60_000;
export const COMMENT_SESSION_LIMIT = 10;
export const COMMENT_MIN_WATCH_MS = 8_000;
export const COMMENT_TITLE_MAX_CHARS = 12;
export const COMMENT_RECENT_HISTORY = 5;

/** 禁词/话术：命中就重写或跳过。 */
export const COMMENT_BANNED = [
  "三连",
  "求关注",
  "互关",
  "关注我",
  "点个赞",
  "投币",
  "私信",
  "加微信",
  "http://",
  "https://",
  "@",
] as const;

export type CommentBlockReason =
  | "disabled"
  | "not_video_page"
  | "login_or_risk"
  | "not_watched_enough"
  | "duplicate"
  | "interval"
  | "session_limit";

export type CommentDecision =
  | { allowed: true }
  | { allowed: false; reason: CommentBlockReason };

export type CommentState = {
  /** 自动评论开关（设置项，默认关闭）。 */
  enabled: boolean;
  /** 当前页面是不是视频详情页。 */
  onVideoPage: boolean;
  /** 页面是不是登录/风控页。 */
  loginOrRisk: boolean;
  /** 本会话已评论过的 canonicalUrl。 */
  commentedUrls: ReadonlyArray<string>;
  /** 本会话已发评论数。 */
  sessionCount: number;
  /** 上一次评论时间（毫秒时间戳，0 表示还没有）。 */
  lastAt: number;
  /** 当前视频累计观看毫秒数。 */
  watchedMs: number;
  /** 当前视频 canonicalUrl（去重键）。 */
  currentUrl?: string;
};

/** 是否允许给当前视频发评论（触发条件 + 安全阀）。 */
export function canCommentNow(state: CommentState, now: number = Date.now()): CommentDecision {
  if (!state.enabled) return { allowed: false, reason: "disabled" };
  if (state.loginOrRisk) return { allowed: false, reason: "login_or_risk" };
  if (!state.onVideoPage) return { allowed: false, reason: "not_video_page" };
  if (state.sessionCount >= COMMENT_SESSION_LIMIT) return { allowed: false, reason: "session_limit" };
  if (state.watchedMs < COMMENT_MIN_WATCH_MS) return { allowed: false, reason: "not_watched_enough" };
  if (state.commentedUrls.includes(state.currentUrl ?? "")) {
    return { allowed: false, reason: "duplicate" };
  }
  if (state.lastAt > 0 && now - state.lastAt < COMMENT_MIN_INTERVAL_MS) {
    return { allowed: false, reason: "interval" };
  }
  return { allowed: true };
}

/** 标题截断（气泡文案用，按字符数截断并加省略号）。 */
export function truncateTitle(title: string, max = COMMENT_TITLE_MAX_CHARS): string {
  const trimmed = (title ?? "").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}…`;
}

/** 口径统一：折叠空白、去掉 @ 与 URL、限制 40 字；空文本表示模型没有生成评论。 */
export function sanitizeComment(raw: string): string {
  let text = (raw ?? "").replace(/\s+/g, " ").trim();
  text = text.replace(/https?:\/\/\S+/gi, "").replace(/@\S+/g, "");
  for (const word of COMMENT_BANNED) {
    if (word === "@") continue;
    text = text.split(word).join("");
  }
  text = text.trim();
  if (text.length > COMMENT_MAX_CHARS) text = `${text.slice(0, COMMENT_MAX_CHARS - 1)}…`;
  return text;
}

/** 是否命中禁词（单测/调试用）。 */
export function hasBannedWords(text: string): boolean {
  const value = (text ?? "").toLowerCase();
  return COMMENT_BANNED.some((word) => word !== "@" && value.includes(word.toLowerCase()));
}

/** 最近 N 条是否重复（复读检查，比较规范化后的文本）。 */
export function isRepeatComment(text: string, recent: ReadonlyArray<string>, limit = COMMENT_RECENT_HISTORY): boolean {
  const normalize = (value: string) => value.replace(/\s+/g, "").trim();
  const target = normalize(text);
  return recent.slice(-limit).some((item) => normalize(item) === target);
}

/** 气泡文案：成功/失败两种。 */
export function commentBubbleText(title: string, comment: string): string {
  return `刚给《${truncateTitle(title)}》评论了一句：${comment}`;
}

export function commentFailureBubble(reason: string): string {
  switch (reason) {
    case "no-input":
      return "评论框没找到，先不发了。";
    case "no-button":
      return "评论按钮没找到，先不发了。";
    case "comment-cdp":
      return "评论发送没成功，先不发了。";
    case "login_or_risk":
      return "现在像是登录/风控页，本轮先不评论啦。";
    default:
      return "这条评论没能发出去，先不发了。";
  }
}

// ---------------------------------------------------------------------------
// T-62：视频评论「提案 → 确认 → 才发送」气泡门控（纯函数，Node 可直接测）。
//
// 红线：这里只决定「要不要把提案气泡弹给用户看」，不发送任何内容，也不接触
// chat/agent 工具权限。用户点确认后由 `decide_video_comment` 命令交给 Rust
// 已验证的 pending proposal 槽位执行；取消/过期/被顶掉一律不提交。
// ---------------------------------------------------------------------------

/** 两次提案气泡之间的最小间隔：默认 10 分钟（在原有 3 分钟评论间隔之上再保护）。 */
export const COMMENT_PROPOSAL_INTERVAL_MS = 10 * 60_000;
/** 单个自然日最多展示的提案气泡数。 */
export const COMMENT_PROPOSAL_DAILY_LIMIT = 10;
/** 提案气泡有效期：60 秒内不确认即过期并按未发送取消。 */
export const COMMENT_PROPOSAL_TTL_MS = 60_000;

export type CommentProposalBlockReason =
  | "disabled"
  | "plugin-disabled"
  | "bubble-off"
  | "queued-behind-pending"
  | "quiet-hours"
  | "duplicate-url"
  | "session-limit"
  | "daily-limit"
  | "interval"
  | "expired";

export type CommentProposalGateDecision =
  | { allowed: true }
  | { allowed: false; reason: CommentProposalBlockReason };

export type CommentProposalGateState = {
  /** 确认式自动评论是否启用（commentConfirm；默认关，未启用时不应生成提案）。 */
  enabled: boolean;
  /** 视频插件是否处于启用状态；false 时记 plugin-disabled，不弹窗。 */
  pluginEnabled?: boolean;
  /** 桌宠气泡总开关。 */
  bubbleOn: boolean;
  /** 复用主动聊天免打扰时段 [startHour, endHour)；null 表示不限制。 */
  quietHours: readonly [number, number] | null;
  /** 上一次实际展示提案气泡的时间（毫秒时间戳，0 表示还没有）。 */
  lastProposalAt: number;
  /** 当天已展示的提案气泡数。 */
  todayProposalCount: number;
  /** 本轮会话已展示的提案气泡数。 */
  sessionCount: number;
  /** 本会话已经弹过提案的 URL（同视频只弹一次）。 */
  seenUrls: ReadonlyArray<string>;
  /** 当前提案对应的视频 URL。 */
  currentUrl: string;
  /** 当前仍有未决提案时传它的 id；新提案记 queued-behind-pending，不并发弹两个。 */
  pendingProposalId?: string | null;
  /** 默认仍保留 3 分钟评论间隔上限，可与 10 分钟提案间隔取更严格者。 */
  lastCommentAt?: number;
  intervalMs?: number;
  dailyLimit?: number;
  sessionLimit?: number;
  /** 提案过期时间（epoch ms）；仅用于调用方传入已过期提案时判定 expired。 */
  expiresAt?: number;
};

/** 是否处于免打扰时段（支持跨午夜，例如 [23, 7)。 */
export function isWithinQuietHours(
  quietHours: readonly [number, number] | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!quietHours) return false;
  const [start, end] = quietHours;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
  const hour = now.getHours();
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/** 提案气泡门控：确定是否允许展示并进入「待确认」状态。 */
export function canShowCommentProposal(
  state: CommentProposalGateState,
  now: number = Date.now(),
): CommentProposalGateDecision {
  if (!state.enabled) return { allowed: false, reason: "disabled" };
  if (state.pluginEnabled === false) return { allowed: false, reason: "plugin-disabled" };
  if (!state.bubbleOn) return { allowed: false, reason: "bubble-off" };
  if (state.pendingProposalId) return { allowed: false, reason: "queued-behind-pending" };
  if (state.expiresAt !== undefined && state.expiresAt <= now) {
    return { allowed: false, reason: "expired" };
  }
  if (state.quietHours && isWithinQuietHours(state.quietHours, new Date(now))) {
    return { allowed: false, reason: "quiet-hours" };
  }
  const url = (state.currentUrl ?? "").trim();
  if (url && state.seenUrls.includes(url)) {
    return { allowed: false, reason: "duplicate-url" };
  }
  const sessionLimit = state.sessionLimit ?? COMMENT_SESSION_LIMIT;
  if (state.sessionCount >= sessionLimit) return { allowed: false, reason: "session-limit" };
  const dailyLimit = state.dailyLimit ?? COMMENT_PROPOSAL_DAILY_LIMIT;
  if (state.todayProposalCount >= dailyLimit) return { allowed: false, reason: "daily-limit" };
  const intervalMs = state.intervalMs ?? COMMENT_PROPOSAL_INTERVAL_MS;
  if (state.lastProposalAt > 0 && now - state.lastProposalAt < intervalMs) {
    return { allowed: false, reason: "interval" };
  }
  return { allowed: true };
}

/** 提案气泡标题：评论前先让用户确认，默认不自动发送。 */
export function commentProposalBubbleTitle(title: string): string {
  const trimmed = (title ?? "").trim();
  return trimmed ? `评论《${truncateTitle(trimmed)}》？` : "这条视频要评论吗？";
}

/** 提案已取消/过期/未发送时的统一气泡文案（结果由 Rust/App 回执，不触发提交）。 */
export function commentProposalCancelledBubble(reason: string): string {
  switch (reason) {
    case "declined":
      return "好，这条不发了。";
    case "expired":
      return "那条评论等太久，已经取消啦，没有发送。";
    case "page-changed":
      return "页面切走了，那条评论没有发送。";
    case "session-stopped":
      return "本轮观看已停止，那条评论没有发送。";
    case "revoked":
      return "自动评论权限已撤销，那条评论没有发送。";
    case "risk-control":
    case "login-required":
      return "现在像是登录/风控页，那条评论没有发送。";
    case "disabled":
    case "bubble-off":
    case "plugin-disabled":
    case "quiet-hours":
    case "interval":
    case "daily-limit":
    case "session-limit":
    case "duplicate-url":
    case "queued-behind-pending":
      return "这条评论先不弹确认了，没有发送。";
    case "submit-failed":
    case "attempted-unverified":
      return "评论发送没有验证成功，先不发了。";
    default:
      return "那条评论没有发送。";
  }
}

/**
 * T-62 S3 F2：评论取消回执是否允许显示气泡。
 * 只有用户主动点「不发了」且当前允许显示气泡（bubbleOn、非免打扰、插件启用）才反馈；
 * 门控拒绝、自动过期、关闭气泡、切走、会话停止等一律静默，绝不 force 绕过免打扰/总开关。
 */
export function shouldShowCommentCancelledBubble(input: {
  reason?: string;
  userCancelled?: boolean;
  bubbleOn: boolean;
  pluginEnabled?: boolean;
  quietHours: readonly [number, number] | null | undefined;
  now?: Date;
}): boolean {
  if (!input.userCancelled) return false;
  if ((input.reason ?? "") !== "declined") return false;
  if (!input.bubbleOn) return false;
  if (input.pluginEnabled === false) return false;
  if (isWithinQuietHours(input.quietHours, input.now ?? new Date())) return false;
  return true;
}
