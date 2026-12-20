import { invoke } from "@tauri-apps/api/core";
import type { ReminderConfig } from "./reminders";

// 关系插件的客户端：账号（v2 独立注册/登录/找回）、双向配对、拉黑与举报。
// 服务端契约见 relation-worker/src/index.ts（T-56 契约 2.1.0）。
//
// 隐身口径（T-31）：
// - Tauri 正式包只通过 Rust `relation_request` 命令转发，JS 不持有服务端端点；
// - 浏览器预览只在 `VITE_RELATION_PREVIEW_ENDPOINT` 显式配置时用 `fetch`；
// - 旧 localStorage 端点键在 endpoint.ts 模块加载时清除，永不写回；
// - 所有网络/超时/连接错误统一显示 `NET-xx` + `request_id`，不携带 IP/URL。

export { loadBaseUrl } from "./endpoint";
export { clearLegacyBaseUrl, isDesktopRuntime } from "./endpoint";
import type { SoccerCommand, SoccerSnapshot } from "./soccerTypes";
import { isDesktopRuntime } from "./endpoint";

const SESSION_KEY = "maltese-relation:session";
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CODE_PATTERN = /^[A-Z][A-Z0-9_-]{2,31}$/;
const SERVER_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
/** 与服务端一致：字母表 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`（只排除 I、O、0、1，含 L/U/V），10 位。 */
export const PAIR_CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/;

export interface RelationSession {
  account_id: string;
  display_name: string;
  device_token: string;
  refresh_token: string;
  device_id?: string;
}

export interface RelationPeer {
  account_id: string;
  display_name: string;
  character_id: string;
}

export interface RelationSummary {
  relation_id: string;
  peer: RelationPeer;
  status: "pending" | "active" | "blocked" | "revoked";
}

/** `POST /v1/pairing/code`：10 位一次性配对码，10 分钟内有效。 */
export interface PairCodeInfo {
  code: string;
  expires_at: number;
}

export type PairCandidateState =
  | "waiting_reciprocal"
  | "awaiting_confirmations"
  | "active"
  | "cancelled"
  | "rejected"
  | "expired"
  | "blocked";

/** 双向撮合候选：两端各自 claim 对方的码，各自 confirm 后才 active。 */
export interface PairCandidate {
  candidate_id: string;
  state: PairCandidateState;
  peer: RelationPeer;
  self_requested: boolean;
  peer_requested: boolean;
  self_confirmed: boolean;
  peer_confirmed: boolean;
  relation_id: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

/**
 * 配对候选与「当前生效关系」对账。
 * 服务端把历史候选留在 active 之后又撤销了关系（解绑/拉黑）时，
 * 候选不能继续显示「已配对」，否则同一屏里会和关系区的「已解绑」自相矛盾。
 */
export type PairingDisplayState = PairCandidateState | "revoked";

export function candidateDisplayState(
  candidate: Pick<PairCandidate, "state">,
  relationStatus: RelationSummary["status"] | null | undefined,
): PairingDisplayState {
  if (candidate.state === "active" && relationStatus !== "active") return "revoked";
  return candidate.state;
}

export interface AccountCredentials {
  account_id: string;
  display_name: string;
  device_name: string;
  password: string;
}

export type ReportReason = "harassment" | "spam" | "impersonation" | "other";

export type NetworkAction =
  | "idle"
  | "attention"
  | "working"
  | "affectionate"
  | "eating"
  | "sleeping"
  | "celebrate"
  | "playing"
  | "held"
  | "shy"
  | "relax"
  | "upset";

export type PetSleepMode = "manual" | "idle";

export interface PresenceVitals {
  energy: number;
  mood: number;
  bond: number;
  focus: number;
}

export interface PresencePutRequest {
  relation_id: string;
  seq: number;
  character_id: string;
  online: boolean;
  action: NetworkAction;
  vitals: PresenceVitals;
  sleep_mode: PetSleepMode | null;
  status_text?: string;
}

export interface PeerPresence {
  account_id: string;
  display_name: string;
  character_id: string;
  online: boolean;
  action: NetworkAction;
  vitals: PresenceVitals;
  sleep_mode: PetSleepMode | null;
  status_text?: string;
  updated_at: number;
  seq: number;
}

export interface RtcSessionInfo {
  session_id: string;
  ice_servers: Array<{ urls: string[] }>;
  expires_at: number;
  signal_ttl_seconds: number;
  /** M2 服务端扩展：同一关系复用时用于判断谁是 offer 发起方。 */
  initiator_account_id?: string;
}

export type RtcSignalKind = "offer" | "answer" | "ice" | "bye";

export interface RtcSignalInput {
  kind: RtcSignalKind;
  seq: number;
  payload: string;
  ttl_seconds?: number;
}

export interface RtcSignal {
  session_id: string;
  signal_id: string;
  kind: RtcSignalKind;
  seq: number;
  payload: string;
  ttl_seconds: number;
  expires_at: number;
}

export interface RtcSignalAck {
  signal_id: string;
  seq: number;
  ttl_seconds: number;
  expires_at: number;
}

/** Rust `relation_request` 的返回形状（字段为 camelCase）。 */
interface RelationHttpResponse {
  status: number;
  body: string;
  requestId?: string | null;
  retryAfterSeconds?: number | null;
  contractVersion?: string | null;
}

interface TransportResponse {
  status: number;
  body: string;
  requestId: string | null;
  retryAfterSeconds: number | null;
}

export class RelationApiError extends Error {
  status: number;
  code: string;
  requestId: string | null;
  retryAfterSeconds: number | null;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId: string | null = null,
    retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "RelationApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const ADDRESS_LIKE = /(?:https?:\/\/|www\.)|(?:^|[^0-9])(?:\d{1,3}\.){3}\d{1,3}(?:[^0-9]|$)|\[[0-9a-f:.]+\]|localhost/i;

function localRequestId(): string {
  try {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return Math.random().toString(16).slice(2, 14).padEnd(12, "0");
  }
}

function formatDisplay(message: string, code: string, requestId: string | null): string {
  const detail = requestId ? `${code}，请求 ${requestId}` : code;
  return `${message}（${detail}）`;
}

function networkMessage(code: string): string {
  if (code === "NET-02") return "请求超时，请稍后重试";
  if (code === "NET-03") return "服务暂时不可用，请稍后重试";
  if (code === "NET-04") return "服务返回异常，请稍后重试";
  if (code === "BAD-REQ") return "请求被本机安全策略拦截";
  if (code === "PAYLOAD-TOO-LARGE") return "请求内容过大";
  if (code === "AUTH-01") return "登录已失效，请重新登录";
  if (code === "CONFIG-01") return "本机配置文件不可用";
  if (code === "CONFIG-02") return "尚未配置服务端端点，请在高级设置里填写 https:// 地址";
  return "网络不可用，请稍后重试";
}

function safeServerCode(value: unknown): string {
  if (typeof value === "string" && SERVER_CODE_PATTERN.test(value.trim())) return value.trim();
  return "http_error";
}

function safeServerMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || ADDRESS_LIKE.test(trimmed)) return null;
  return trimmed;
}

function errorFromUnknown(error: unknown): RelationApiError {
  const record =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const rawCode = typeof record.code === "string" ? record.code.trim() : "";
  const code = SAFE_CODE_PATTERN.test(rawCode) ? rawCode : "NET-01";
  const requestId =
    typeof record.requestId === "string" && record.requestId.length > 0 && record.requestId.length <= 64
      ? record.requestId
      : localRequestId();
  const retryAfterSeconds =
    typeof record.retryAfterSeconds === "number" && Number.isFinite(record.retryAfterSeconds)
      ? record.retryAfterSeconds
      : null;
  return new RelationApiError(
    0,
    code,
    formatDisplay(networkMessage(code), code, requestId),
    requestId,
    retryAfterSeconds,
  );
}

function errorFromResponse(
  status: number,
  body: string,
  requestId: string | null,
  retryAfterSeconds: number | null,
): RelationApiError {
  let code = "http_error";
  let message = `请求失败（HTTP ${status}）`;
  let retryAfter = retryAfterSeconds;
  try {
    const parsed = JSON.parse(body) as {
      error?: { code?: unknown; message?: unknown; retry_after_seconds?: unknown };
    };
    code = safeServerCode(parsed.error?.code);
    message = safeServerMessage(parsed.error?.message) ?? message;
    // 429 的等待秒数优先按响应体补齐（Rust 代理只兜底转发 header）。
    if (retryAfter === null) {
      const value = parsed.error?.retry_after_seconds;
      if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 86_400) {
        retryAfter = Math.ceil(value);
      }
    }
  } catch {
    // 非 JSON 错误体只保留状态码文案。
  }
  return new RelationApiError(
    status,
    code,
    formatDisplay(message, code, requestId),
    requestId,
    retryAfter,
  );
}

function isApiError(error: unknown): error is RelationApiError {
  return error instanceof RelationApiError;
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d{1,6}$/.test(trimmed)) return null;
  return Number(trimmed);
}

/** UI 层统一错误文案：永远不回显未知异常原文，避免带出 URL/堆栈。 */
export interface RelationErrorText {
  /** i18n 的 `relation.errors`；缺省时用内置中文文案。 */
  rateLimited?: (seconds: number | null) => string;
}

function fallbackRateLimited(seconds: number | null): string {
  return seconds === null || seconds <= 0
    ? "请求过于频繁，请稍后重试"
    : `请求过于频繁，请 ${seconds} 秒后重试`;
}

export function describeError(error: unknown, text?: RelationErrorText): string {
  if (error instanceof RelationApiError) {
    // 429 的服务端原文是英文短句，且带建议等待秒数：这里统一成本地化文案。
    if (error.code === "rate_limited") {
      const seconds = error.retryAfterSeconds;
      const message = text?.rateLimited ? text.rateLimited(seconds) : fallbackRateLimited(seconds);
      return formatDisplay(message, error.code, error.requestId);
    }
    return error.message;
  }
  return "操作失败，请稍后重试（APP-01）";
}

function sessionDto(session: RelationSession): RelationSession {
  return {
    account_id: session.account_id,
    display_name: session.display_name,
    device_token: session.device_token,
    refresh_token: session.refresh_token,
    ...(typeof session.device_id === "string" && UUID_PATTERN.test(session.device_id) ? { device_id: session.device_id } : {}),
  };
}

export function loadSession(): RelationSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<RelationSession>;
    if (
      typeof parsed.account_id !== "string" ||
      !UUID_PATTERN.test(parsed.account_id) ||
      typeof parsed.device_token !== "string" ||
      !TOKEN_PATTERN.test(parsed.device_token) ||
      typeof parsed.refresh_token !== "string" ||
      !TOKEN_PATTERN.test(parsed.refresh_token)
    ) {
      window.localStorage.removeItem(SESSION_KEY);
      return null;
    }
    const clean = sessionDto({
      account_id: parsed.account_id,
      display_name: typeof parsed.display_name === "string" ? parsed.display_name : "我",
      device_token: parsed.device_token,
      refresh_token: parsed.refresh_token,
      ...(typeof parsed.device_id === "string" && UUID_PATTERN.test(parsed.device_id)
        ? { device_id: parsed.device_id }
        : {}),
    });
    if (raw !== JSON.stringify(clean)) window.localStorage.setItem(SESSION_KEY, JSON.stringify(clean));
    return clean;
  } catch {
    try { window.localStorage.removeItem(SESSION_KEY); } catch { console.error("Failed to clear stored relation session"); }
    return null;
  }
}

export function saveSession(session: RelationSession): void {
  try {
    window.localStorage.setItem(SESSION_KEY, JSON.stringify(sessionDto(session)));
  } catch {
    // 存不下就只保留当前会话。
  }
}

export function clearSession(): void {
  try {
    window.localStorage.removeItem(SESSION_KEY);
  } catch {
    // 忽略。
  }
}

/** 服务端恢复码是 64 位小写十六进制，按 8 位分组便于抄写。 */
export function formatRecoveryCode(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return "";
  return trimmed.replace(/(.{8})/g, "$1 ").trim();
}

/**
 * 恢复码归一化：只做去空白/连字符 + 小写，**不哈希**。
 * 契约是「客户端发原始 64 位小写 hex，服务端自己算 SHA-256 比对」，
 * 客户端再哈希一次会让服务端算出第二层哈希，找回必然 401。
 */
export function normalizeRecoveryCode(code: string): string {
  return code.replace(/[\s-]+/g, "").trim().toLowerCase();
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function platformHint(): string {
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("windows")) return "windows";
  if (ua.includes("macintosh") || ua.includes("mac os")) return "macos";
  if (ua.includes("android")) return "android";
  if (ua.includes("iphone") || ua.includes("ipad")) return "ios";
  if (ua.includes("linux")) return "linux";
  return "unknown";
}

export class RelationApi {
  baseUrl: string;
  session: RelationSession | null;
  onSessionChange: (session: RelationSession) => void;

  constructor(
    baseUrl: string,
    session: RelationSession | null,
    onSessionChange: (session: RelationSession) => void = () => undefined,
  ) {
    this.baseUrl = baseUrl.trim().replace(/\/$/, "");
    this.session = session;
    this.onSessionChange = onSessionChange;
  }

  private async send(pathname: string, init: RequestInit, withAuth: boolean): Promise<TransportResponse> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-maltese-platform": platformHint(),
      "x-maltese-app-version": "2.0.10",
      ...(init.headers as Record<string, string> | undefined),
    };
    if (isDesktopRuntime()) {
      const result = await invoke<RelationHttpResponse>("relation_request", {
        method: (init.method ?? "GET").toUpperCase(),
        path: pathname,
        body: typeof init.body === "string" ? init.body : null,
        token: withAuth ? (this.session?.device_token ?? null) : null,
        platform: headers["x-maltese-platform"],
        appVersion: headers["x-maltese-app-version"],
      });
      return {
        status: result.status,
        body: result.body,
        requestId: result.requestId ?? null,
        retryAfterSeconds: result.retryAfterSeconds ?? null,
      };
    }

    if (!this.baseUrl) {
      throw errorFromUnknown(null);
    }
    // 浏览器预览没有 Rust 代理：认证头必须自己带，否则除注册/找回外全部 401。
    if (withAuth && this.session) headers.authorization = `Bearer ${this.session.device_token}`;
    try {
      const response = await fetch(`${this.baseUrl}${pathname}`, { ...init, headers });
      return {
        status: response.status,
        body: await response.text(),
        requestId: response.headers.get("x-request-id"),
        retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")),
      };
    } catch (error) {
      throw isApiError(error) ? error : errorFromUnknown(error);
    }
  }

  private async request<T>(
    pathname: string,
    init: RequestInit,
    options: { auth?: boolean; retry?: boolean } = {},
  ): Promise<T> {
    const withAuth = options.auth ?? true;
    let response: TransportResponse;
    try {
      response = await this.send(pathname, init, withAuth);
    } catch (error) {
      throw isApiError(error) ? error : errorFromUnknown(error);
    }
    if (response.status === 401 && withAuth && (options.retry ?? true) && this.session) {
      await this.refresh();
      return this.request<T>(pathname, init, { auth: true, retry: false });
    }
    if (response.status < 200 || response.status >= 300) {
      throw errorFromResponse(
        response.status,
        response.body,
        response.requestId,
        response.retryAfterSeconds,
      );
    }
    try {
      return JSON.parse(response.body || "null") as T;
    } catch {
      throw errorFromUnknown({ code: "NET-04", requestId: response.requestId ?? localRequestId() });
    }
  }

  /**
   * v2 独立注册：不再需要邀请码，账号 + 设备一起建立。
   * 服务端返回一次性恢复码（hex），只保存它的 SHA-256 哈希。
   */
  async register(input: {
    display_name: string;
    device_name: string;
    password: string;
  }): Promise<RelationSession & { recovery_code: string }> {
    const result = await this.request<{
      account_id: string;
      device_id: string;
      device_token: string;
      refresh_token: string;
      recovery_code: string;
    }>(
      "/v2/auth/register",
      {
        method: "POST",
        body: JSON.stringify({
          display_name: input.display_name,
          device_name: input.device_name,
          password: input.password,
        }),
      },
      { auth: false, retry: false },
    );
    return {
      account_id: result.account_id,
      device_id: result.device_id,
      display_name: input.display_name,
      device_token: result.device_token,
      refresh_token: result.refresh_token,
      recovery_code: result.recovery_code,
    };
  }

  async login(input: {
    account_id: string;
    device_name: string;
    password: string;
  }): Promise<RelationSession> {
    const result = await this.request<{
      account_id: string;
      device_id: string;
      device_token: string;
      refresh_token: string;
    }>(
      "/v2/auth/login",
      {
        method: "POST",
        body: JSON.stringify({
          account_id: input.account_id.trim().toLowerCase(),
          device_name: input.device_name,
          password: input.password,
        }),
      },
      { auth: false, retry: false },
    );
    return {
      account_id: result.account_id,
      device_id: result.device_id,
      display_name: input.device_name,
      device_token: result.device_token,
      refresh_token: result.refresh_token,
    };
  }

  /** 用一次性恢复码找回：服务端轮换凭据并撤销该账号的旧设备。 */
  async recover(input: {
    account_id: string;
    device_name: string;
    password: string;
    recovery_code: string;
  }): Promise<RelationSession & { recovery_code: string }> {
    const result = await this.request<{
      account_id: string;
      device_id: string;
      device_token: string;
      refresh_token: string;
      recovery_code: string;
    }>(
      "/v2/auth/recover",
      {
        method: "POST",
        body: JSON.stringify({
          account_id: input.account_id.trim().toLowerCase(),
          device_name: input.device_name,
          password: input.password,
          // 原样发送归一化后的 64 位 hex；哈希只由服务端做一次。
          recovery_code: normalizeRecoveryCode(input.recovery_code),
        }),
      },
      { auth: false, retry: false },
    );
    return {
      account_id: result.account_id,
      device_id: result.device_id,
      display_name: input.device_name,
      device_token: result.device_token,
      refresh_token: result.refresh_token,
      recovery_code: result.recovery_code,
    };
  }

  /**
   * 旧账号接入 v2 凭证：已登录的旧设备设置密码并拿到一次性恢复码。
   * 账号已有凭证时必须提供当前密码。
   */
  async attachLegacy(input: {
    password: string;
    current_password?: string;
  }): Promise<{ account_id: string; recovery_code: string }> {
    const body: Record<string, string> = { password: input.password };
    if (input.current_password) body.current_password = input.current_password;
    return this.request<{ account_id: string; recovery_code: string }>(
      "/v2/auth/attach",
      { method: "POST", body: JSON.stringify(body) },
      { auth: true, retry: false },
    );
  }

  async refresh(): Promise<void> {
    if (!this.session) throw errorFromUnknown({ code: "AUTH-01", requestId: localRequestId() });
    const result = await this.request<{ device_token: string }>(
      "/v1/auth/refresh",
      { method: "POST", body: JSON.stringify({ refresh_token: this.session.refresh_token }) },
      { auth: false, retry: false },
    );
    const next = { ...this.session, device_token: result.device_token };
    this.session = next;
    this.onSessionChange(next);
  }

  /** 生成 10 位一次性配对码（服务端只存 HMAC）；重复生成会自动替换旧码。 */
  async createPairCode(): Promise<PairCodeInfo> {
    return this.request<PairCodeInfo>("/v1/pairing/code", { method: "POST", body: "{}" });
  }

  async revokePairCode(): Promise<{ revoked: boolean }> {
    return this.request<{ revoked: boolean }>("/v1/pairing/code", { method: "DELETE" });
  }

  /**
   * 输入对方的配对码：只登记「我想和 TA 配对」，不建立任何关系。
   * 请求体相同的重放由服务端按请求体哈希幂等，重复点击不会重复生效。
   */
  async claim(code: string): Promise<PairCandidate> {
    return this.request<PairCandidate>("/v1/pairing/claims", {
      method: "POST",
      body: JSON.stringify({ code: code.trim().toUpperCase() }),
    });
  }

  async listCandidates(): Promise<PairCandidate[]> {
    const result = await this.request<{ candidates: PairCandidate[] }>("/v1/pairing/candidates", {
      method: "GET",
    });
    return result.candidates;
  }

  /** 确认配对。只有双方都确认后服务端才在同一事务里写关系。 */
  async confirmCandidate(candidateId: string): Promise<PairCandidate> {
    return this.request<PairCandidate>(
      `/v1/pairing/candidates/${encodeURIComponent(candidateId)}/confirm`,
      { method: "POST", body: "{}" },
    );
  }

  async cancelCandidate(candidateId: string): Promise<PairCandidate> {
    return this.request<PairCandidate>(
      `/v1/pairing/candidates/${encodeURIComponent(candidateId)}/cancel`,
      { method: "POST", body: "{}" },
    );
  }

  async rejectCandidate(candidateId: string): Promise<PairCandidate> {
    return this.request<PairCandidate>(
      `/v1/pairing/candidates/${encodeURIComponent(candidateId)}/reject`,
      { method: "POST", body: "{}" },
    );
  }

  async list(): Promise<RelationSummary[]> {
    return this.request<RelationSummary[]>("/v1/relations", { method: "GET" });
  }

  async soccerCreate(relationId: string, clientActionId: string): Promise<SoccerSnapshot> {
    return this.request<SoccerSnapshot>("/v1/soccer/matches", { method: "POST", body: JSON.stringify({ relation_id: relationId, client_action_id: clientActionId }) });
  }

  async soccerActive(relationId: string): Promise<SoccerSnapshot | null> {
    const result = await this.request<SoccerSnapshot | { match: null }>(`/v1/soccer/matches/active?relation_id=${encodeURIComponent(relationId)}`, { method: "GET" });
    return "match" in result ? null : result;
  }

  async soccerGet(matchId: string): Promise<SoccerSnapshot> {
    return this.request<SoccerSnapshot>(`/v1/soccer/matches/${encodeURIComponent(matchId)}`, { method: "GET" });
  }

  async soccerAct(matchId: string, command: SoccerCommand): Promise<SoccerSnapshot> {
    return this.request<SoccerSnapshot>(`/v1/soccer/matches/${encodeURIComponent(matchId)}/act`, { method: "POST", body: JSON.stringify(command) });
  }

  async soccerResign(matchId: string, clientActionId: string, version: number): Promise<SoccerSnapshot> {
    return this.request<SoccerSnapshot>(`/v1/soccer/matches/${encodeURIComponent(matchId)}/resign`, { method: "POST", body: JSON.stringify({ client_action_id: clientActionId, version }) });
  }

  async soccerInvitation(matchId: string, operation: "accept" | "reject" | "cancel", clientActionId: string, version: number): Promise<SoccerSnapshot> {
    return this.request<SoccerSnapshot>(`/v1/soccer/matches/${encodeURIComponent(matchId)}/${operation}`, { method: "POST", body: JSON.stringify({ client_action_id: clientActionId, version }) });
  }

  async revoke(relationId: string): Promise<{ relation_id: string; status: string }> {
    return this.request<{ relation_id: string; status: string }>(
      `/v1/relations/${encodeURIComponent(relationId)}`,
      { method: "DELETE" },
    );
  }

  /** 拉黑：服务端在同一事务里撤销关系、终止待配对与 RTC 投递。 */
  async block(accountId: string): Promise<{ blocked: boolean }> {
    return this.request<{ blocked: boolean }>(
      `/v1/blocks/${encodeURIComponent(accountId)}`,
      { method: "POST" },
    );
  }

  /** 举报只提交预设类别；证据由服务端按关系/候选记录生成，不含聊天内容。 */
  async report(accountId: string, reason: ReportReason): Promise<{ report_id: string }> {
    return this.request<{ report_id: string }>("/v1/reports", {
      method: "POST",
      body: JSON.stringify({ account_id: accountId, reason }),
    });
  }

  async revokeDevice(deviceId: string): Promise<{ device_id: string; revoked: boolean }> {
    return this.request<{ device_id: string; revoked: boolean }>(
      `/v1/devices/${encodeURIComponent(deviceId)}`,
      { method: "DELETE" },
    );
  }

  async putPresence(input: PresencePutRequest): Promise<{ seq: number; updated_at: number; applied: boolean }> {
    return this.request<{ seq: number; updated_at: number; applied: boolean }>("/v1/presence", {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  async getPresence(relationId: string, sinceSeq = 0): Promise<{ peer: PeerPresence | null }> {
    return this.request<{ peer: PeerPresence | null }>(
      `/v1/presence/${encodeURIComponent(relationId)}?since_seq=${Math.max(0, Math.floor(sinceSeq))}`,
      { method: "GET" },
    );
  }

  async createRtcSession(relationId: string): Promise<RtcSessionInfo> {
    return this.request<RtcSessionInfo>("/v1/rtc/sessions", {
      method: "POST",
      body: JSON.stringify({ relation_id: relationId }),
    });
  }

  async postSignal(sessionId: string, signal: RtcSignalInput): Promise<RtcSignalAck> {
    return this.request<RtcSignalAck>(
      `/v1/rtc/sessions/${encodeURIComponent(sessionId)}/signals`,
      { method: "POST", body: JSON.stringify(signal) },
    );
  }

  async getSignals(sessionId: string, sinceSeq = 0): Promise<{ signals: RtcSignal[] }> {
    return this.request<{ signals: RtcSignal[] }>(
      `/v1/rtc/sessions/${encodeURIComponent(sessionId)}/signals?since_seq=${Math.max(0, Math.floor(sinceSeq))}`,
      { method: "GET" },
    );
  }

  async closeRtcSession(sessionId: string): Promise<{ status: string }> {
    return this.request<{ status: string }>(
      `/v1/rtc/sessions/${encodeURIComponent(sessionId)}/close`,
      { method: "POST", body: "{}" },
    );
  }

  async listReminders(): Promise<ReminderConfig[]> {
    return this.request<ReminderConfig[]>("/v1/reminders", { method: "GET" });
  }

  async putReminder(config: ReminderConfig): Promise<ReminderConfig> {
    return this.request<ReminderConfig>("/v1/reminders", {
      method: "PUT",
      body: JSON.stringify(config),
    });
  }

  async deleteReminder(reminderId: string): Promise<{ reminder_id: string; deleted: boolean }> {
    return this.request<{ reminder_id: string; deleted: boolean }>(
      `/v1/reminders/${encodeURIComponent(reminderId)}`,
      { method: "DELETE" },
    );
  }
}
