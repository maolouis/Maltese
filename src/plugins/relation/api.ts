import { invoke } from "@tauri-apps/api/core";
import type { ReminderConfig } from "./reminders";

// 关系插件的 M1 客户端：只做账号与 1:1 关系管理，不做聊天。
// 服务端契约见 relation-worker/src/endpoints.ts（2.0.9 冻结 v1）。
//
// 隐身口径（T-31）：
// - Tauri 正式包只通过 Rust `relation_request` 命令转发，JS 不持有服务端端点；
// - 浏览器预览只在 `VITE_RELATION_PREVIEW_ENDPOINT` 显式配置时用 `fetch`；
// - 旧 localStorage 端点键在 endpoint.ts 模块加载时清除，永不写回；
// - 所有网络/超时/连接错误统一显示 `NET-xx` + `request_id`，不携带 IP/URL。

export { loadBaseUrl } from "./endpoint";
export { clearLegacyBaseUrl, isDesktopRuntime } from "./endpoint";
import { isDesktopRuntime } from "./endpoint";

const SESSION_KEY = "maltese-relation:session";
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CODE_PATTERN = /^[A-Z][A-Z0-9_-]{2,31}$/;
const SERVER_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export interface RelationSession {
  account_id: string;
  display_name: string;
  device_token: string;
  refresh_token: string;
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

export interface InviteInfo {
  code: string;
  expires_at: number;
}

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
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; message?: unknown } };
    code = safeServerCode(parsed.error?.code);
    message = safeServerMessage(parsed.error?.message) ?? message;
  } catch {
    // 非 JSON 错误体只保留状态码文案。
  }
  return new RelationApiError(
    status,
    code,
    formatDisplay(message, code, requestId),
    requestId,
    retryAfterSeconds,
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
export function describeError(error: unknown): string {
  if (error instanceof RelationApiError) return error.message;
  return "操作失败，请稍后重试（APP-01）";
}

export function loadSession(): RelationSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RelationSession>;
    if (
      typeof parsed.account_id !== "string" ||
      !UUID_PATTERN.test(parsed.account_id) ||
      typeof parsed.device_token !== "string" ||
      !TOKEN_PATTERN.test(parsed.device_token) ||
      typeof parsed.refresh_token !== "string" ||
      !TOKEN_PATTERN.test(parsed.refresh_token)
    ) {
      return null;
    }
    return {
      account_id: parsed.account_id,
      display_name: typeof parsed.display_name === "string" ? parsed.display_name : "我",
      device_token: parsed.device_token,
      refresh_token: parsed.refresh_token,
    };
  } catch {
    return null;
  }
}

export function saveSession(session: RelationSession): void {
  try {
    window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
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

/** 24 字符 Crockford Base32 恢复码，去掉 I/L/O/U 等易混字符。 */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function generateRecoveryCode(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const byte of bytes) {
    code += CROCKFORD[byte % CROCKFORD.length];
  }
  return code;
}

export function formatRecoveryCode(code: string): string {
  return code.replace(/(.{4})/g, "$1-").replace(/-$/, "");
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

  async register(input: {
    invite_code: string;
    device_name: string;
    recovery_code_hash?: string;
  }): Promise<RelationSession> {
    const result = await this.request<{
      account_id: string;
      device_token: string;
      refresh_token: string;
    }>(
      "/v1/auth/register",
      { method: "POST", body: JSON.stringify(input) },
      { auth: false, retry: false },
    );
    return {
      account_id: result.account_id,
      display_name: input.device_name,
      device_token: result.device_token,
      refresh_token: result.refresh_token,
    };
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

  async createInvite(): Promise<InviteInfo> {
    return this.request<InviteInfo>("/v1/relations/invite", { method: "POST", body: "{}" });
  }

  async accept(code: string): Promise<{ relation_id: string; peer: RelationPeer }> {
    return this.request<{ relation_id: string; peer: RelationPeer }>("/v1/relations/accept", {
      method: "POST",
      body: JSON.stringify({ code }),
    });
  }

  async list(): Promise<RelationSummary[]> {
    return this.request<RelationSummary[]>("/v1/relations", { method: "GET" });
  }

  async revoke(relationId: string): Promise<{ relation_id: string; status: string }> {
    return this.request<{ relation_id: string; status: string }>(
      `/v1/relations/${encodeURIComponent(relationId)}`,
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
