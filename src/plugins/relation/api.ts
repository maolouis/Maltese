// 关系插件的 M1 客户端：只做账号与 1:1 关系管理，不做聊天。
// 服务端契约见 relation-worker/src/contracts.ts（2.0.9 冻结 v1）。
import type { ReminderConfig } from "./reminders";

const BASE_KEY = "maltese-relation:base-url";
const SESSION_KEY = "maltese-relation:session";
const DEFAULT_BASE_URL = "http://127.0.0.1:8787";
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export class RelationApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "RelationApiError";
    this.status = status;
    this.code = code;
  }
}

export function loadBaseUrl(): string {
  try {
    return window.localStorage.getItem(BASE_KEY)?.trim() || DEFAULT_BASE_URL;
  } catch {
    return DEFAULT_BASE_URL;
  }
}

export function saveBaseUrl(value: string): void {
  try {
    window.localStorage.setItem(BASE_KEY, value.trim());
  } catch {
    // 存不下就只保留当前会话。
  }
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

async function readError(response: Response): Promise<never> {
  let code = "http_error";
  let message = `请求失败（HTTP ${response.status}）`;
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    if (body.error?.code) code = body.error.code;
    if (body.error?.message) message = body.error.message;
  } catch {
    // 非 JSON 错误体就保留默认文案。
  }
  throw new RelationApiError(response.status, code, message);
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

  private async send(pathname: string, init: RequestInit, withAuth: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-maltese-platform": platformHint(),
      "x-maltese-app-version": "2.0.9",
      ...(init.headers as Record<string, string> | undefined),
    };
    if (withAuth && this.session) headers["authorization"] = `Bearer ${this.session.device_token}`;
    try {
      return await fetch(`${this.baseUrl}${pathname}`, { ...init, headers });
    } catch (error) {
      throw new RelationApiError(0, "network_error", `连不上 ${this.baseUrl}：${String(error)}`);
    }
  }

  private async request<T>(
    pathname: string,
    init: RequestInit,
    options: { auth?: boolean; retry?: boolean } = {},
  ): Promise<T> {
    const withAuth = options.auth ?? true;
    const response = await this.send(pathname, init, withAuth);
    if (response.status === 401 && withAuth && (options.retry ?? true) && this.session) {
      await this.refresh();
      return this.request<T>(pathname, init, { auth: true, retry: false });
    }
    if (!response.ok) return readError(response);
    return (await response.json()) as T;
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
    if (!this.session) throw new RelationApiError(401, "unauthorized", "本机没有登录信息");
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