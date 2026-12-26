/**
 * Maltese relation-worker —— 2.0.9 冻结契约 v1（M0 产物，纯函数模块，无 I/O / 无 D1）。
 *
 * 权威参考：E:\Maltese\docs\research-t31-cf-workers-webrtc-delta.md（2026-12-04）
 * 与 docs/research-relationship-plugin.md 的 PetPresence allowlist / 动作映射。
 *
 * 老板 2026-12-03 拍板的 4 项冻结前提：
 *  1. 默认 WebRTC P2P 直连 + 首次开启弹窗披露公网 IP + 设置「仅中转」开关；不买付费 TURN，
 *     只用 3 组公共 STUN，NAT/UDP 失败 8s 内回退 Workers 中转。
 *  2. 内部邀请制最多 20 账号，状态 60s 轮询（5.76 万 req/天、2.88 万 D1 写/天）；
 *     2.0.9 明确不含群聊，不建群聊表 / 接口 / UI。
 *  3. 个人定时提醒走托盘常驻 + 应用内提醒，服务端不建 cron、不发推送。
 *  4. 基线 origin/release e8d3eac 的隔离工作树。
 *
 * 本文件是契约的单一事实来源：Worker 路由、单元测试、spike 镜像都从它取值。
 */

export const CONTRACT_VERSION = "1.0.0" as const;
export const SERVICE_NAME = "maltese-relation-worker" as const;
export const API_PREFIX = "/v1" as const;

/* ------------------------------------------------------------------ */
/* 免费层预算与配额（Cloudflare Workers Free + D1 Free）                */
/* ------------------------------------------------------------------ */

export const FREE_TIER = Object.freeze({
  requestsPerDay: 100_000,
  d1RowsReadPerDay: 5_000_000,
  d1RowsWrittenPerDay: 100_000,
  d1StorageBytes: 5 * 1024 * 1024 * 1024,
  cpuMsPerInvocation: 10,
});

/** 2.0.9 内部邀请制硬上限：20 个账号。 */
export const MAX_ACCOUNTS = 20 as const;
/** 状态中转轮询间隔（秒）：60s。 */
export const PRESENCE_POLL_SECONDS = 60 as const;
/** 无心跳判离线：90 秒（docs/research-relationship-plugin.md §3.1）。 */
export const PRESENCE_OFFLINE_SECONDS = 90 as const;
export const SECONDS_PER_DAY = 86_400 as const;

export interface DailyBudget {
  accounts: number;
  pollsPerDay: number;
  requestsPerDay: number;
  d1WritesPerDay: number;
  requestsRatioOfFreeTier: number;
  writesRatioOfFreeTier: number;
  fitsFreeTier: boolean;
}

function ratio4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** 20 账号 × 每分钟 1 次「读 + 写」= 57,600 req/天、28,800 D1 写/天。 */
export function estimateDailyBudget(accounts: number = MAX_ACCOUNTS): DailyBudget {
  const pollsPerDay = accounts * Math.floor(SECONDS_PER_DAY / PRESENCE_POLL_SECONDS);
  const requestsPerDay = pollsPerDay * 2;
  const d1WritesPerDay = pollsPerDay;
  return {
    accounts,
    pollsPerDay,
    requestsPerDay,
    d1WritesPerDay,
    requestsRatioOfFreeTier: ratio4(requestsPerDay / FREE_TIER.requestsPerDay),
    writesRatioOfFreeTier: ratio4(d1WritesPerDay / FREE_TIER.d1RowsWrittenPerDay),
    fitsFreeTier:
      requestsPerDay <= FREE_TIER.requestsPerDay &&
      d1WritesPerDay <= FREE_TIER.d1RowsWrittenPerDay,
  };
}

/* ------------------------------------------------------------------ */
/* 包体 / TTL 上限                                                     */
/* ------------------------------------------------------------------ */

export const LIMITS = Object.freeze({
  /** SDP（offer/answer）上限 8KB。 */
  sdpBytes: 8 * 1024,
  /** 单条 ICE candidate 上限 2KB。 */
  iceBytes: 2 * 1024,
  /** 单个 HTTP 请求体上限 16KB。 */
  requestBytes: 16 * 1024,
  /** DataChannel 单条消息上限 2KB。 */
  datachannelMessageBytes: 2 * 1024,
  /** 非 SDP/ICE 信令（bye）沿用 2KB 上限。 */
  controlSignalBytes: 2 * 1024,
  /** status_text 清洗后最多 40 个字符（按 Unicode code point 计）。 */
  statusTextChars: 40,
  /** 信令 TTL：120 秒。 */
  signalTtlSeconds: 120,
  /** M0 建议值：access token 30 天（文档未规定，M1 可调，不作验收硬指标）。 */
  authTokenTtlSeconds: 30 * 86_400,
  /** M0 建议值：refresh token 180 天。 */
  refreshTokenTtlSeconds: 180 * 86_400,
});

/* ------------------------------------------------------------------ */
/* 限流参数（docs/research-t31-cf-workers-webrtc-delta.md §2.6）         */
/* ------------------------------------------------------------------ */

export const RATE_LIMITS = Object.freeze({
  presencePutMinIntervalSeconds: 5,
  signalPostMinIntervalSeconds: 2,
  getRequestsPerMinutePerDevice: 10,
  registerOrInviteAttemptsPer10MinutesPerIp: 5,
  rtcSessionCreatePerMinutePerIp: 10,
  maxActiveRtcSessionsPerRelation: 1,
  relationInvitePer10MinutesPerAccount: 5,
  retryAfter: { presence: 5, signal: 2, get: 6 },
});

/* ------------------------------------------------------------------ */
/* 敏感字段拦截（presence / signal / datachannel 都只允许白名单字段）    */
/* ------------------------------------------------------------------ */

export const SENSITIVE_EXACT_FIELDS: readonly string[] = Object.freeze([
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

const SENSITIVE_NAME_PATTERN =
  /(?:^|_)(?:message|messages|chat|chats|clipboard|notification|notifications|todo|todos|title|titles|path|paths|window|windows|content|body|text|transcript|attachment|filename|token)(?:_|$)/i;

export type FieldClass = "allowed" | "sensitive" | "unknown";

export function isSensitiveFieldName(name: string): boolean {
  if (SENSITIVE_EXACT_FIELDS.includes(name)) return true;
  return SENSITIVE_NAME_PATTERN.test(name);
}

/* ------------------------------------------------------------------ */
/* 通用校验结果类型                                                     */
/* ------------------------------------------------------------------ */

export type ValidationCode =
  | "invalid_body"
  | "invalid_json"
  | "unknown_field"
  | "sensitive_field"
  | "missing_field"
  | "invalid_type"
  | "invalid_format"
  | "out_of_range"
  | "payload_too_large";

export interface ValidationIssue {
  field: string;
  code: ValidationCode;
  detail: string;
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    issues?: ValidationIssue[];
    stage?: string;
    retry_after_seconds?: number;
    /** 与 retry_after_seconds 同值的兼容别名（Android 客户端读取 retry_after）。 */
    retry_after?: number;
    request_id?: string;
    /** 配对类错误回显当前候选状态，便于客户端同步 UI。 */
    state?: string;
  };
}

export function primaryErrorCode(issues: readonly ValidationIssue[]): ValidationCode {
  const first = issues[0];
  return first ? first.code : "invalid_body";
}

const encoder = new TextEncoder();

export function utf8Bytes(value: string): number {
  return encoder.encode(value).byteLength;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 契约内所有 UUID（account / relation / session）的统一格式。 */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

