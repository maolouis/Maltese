// 管理员口令门（T-31 S7）。
//
// 口令的加盐哈希、配置文件读写、解锁票据全部在 Rust `relation_proxy` 侧完成；
// 前端只做状态机与展示，任何错误都不回显原始异常文本（防止带出 URL/IP）。

import { invoke, isTauri } from "@tauri-apps/api/core";

export interface AdminStatus {
  configured: boolean;
  lockedForSeconds: number;
}

export interface AdminUnlockView {
  ticket: string;
  endpoint: string;
  expiresInSeconds: number;
}

const ADMIN_CODE_MESSAGE: Record<string, string> = {
  "DESKTOP-01": "高级设置仅在桌面版可用",
  "AUTH-01": "管理员口令不正确",
  "CONFIG-01": "本机配置文件不可用",
  "CONFIG-02": "尚未配置服务端端点，请填写 https:// 地址",
  "NET-01": "网络不可用，请稍后重试",
  "NET-02": "请求超时，请稍后重试",
  "NET-03": "服务暂时不可用，请稍后重试",
  "NET-04": "服务返回异常，请稍后重试",
  "BAD-REQ": "请求被本机安全策略拦截",
  "PAYLOAD-TOO-LARGE": "请求内容过大",
};

export class AdminGateError extends Error {
  code: string;
  retryAfterSeconds: number | null;

  constructor(code: string, retryAfterSeconds: number | null = null) {
    const base = ADMIN_CODE_MESSAGE[code] ?? "管理员操作失败，请稍后重试";
    const extra = retryAfterSeconds && retryAfterSeconds > 0 ? `，请 ${retryAfterSeconds} 秒后重试` : "";
    super(`${base}（${code}${extra}）`);
    this.name = "AdminGateError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function fromUnknown(error: unknown): AdminGateError {
  const record =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const rawCode = typeof record.code === "string" ? record.code.trim() : "";
  const code = /^[A-Z][A-Z0-9_-]{2,31}$/.test(rawCode) ? rawCode : "CONFIG-01";
  const retryAfterSeconds =
    typeof record.retryAfterSeconds === "number" && Number.isFinite(record.retryAfterSeconds)
      ? record.retryAfterSeconds
      : null;
  return new AdminGateError(code, retryAfterSeconds);
}

async function adminCall<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!isTauri()) {
    throw new AdminGateError("DESKTOP-01");
  }
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw fromUnknown(error);
  }
}

export function describeAdminError(error: unknown): string {
  if (error instanceof AdminGateError) return error.message;
  return "管理员操作失败，请稍后重试（CONFIG-01）";
}

export function adminStatus(): Promise<AdminStatus> {
  return adminCall<AdminStatus>("relation_admin_status");
}

export function adminUnlock(password: string): Promise<AdminUnlockView> {
  return adminCall<AdminUnlockView>("relation_admin_unlock", { password });
}

export function adminSetPassword(
  currentPassword: string | null,
  nextPassword: string,
): Promise<AdminStatus> {
  return adminCall<AdminStatus>("relation_admin_set_password", { currentPassword, nextPassword });
}

export function adminSetEndpoint(ticket: string, endpoint: string): Promise<string> {
  return adminCall<string>("relation_admin_set_endpoint", { ticket, endpoint });
}

export function adminReset(ticket: string): Promise<AdminStatus> {
  return adminCall<AdminStatus>("relation_admin_reset", { ticket });
}

export async function adminLock(ticket: string | null): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("relation_admin_lock", { ticket });
  } catch {
    // 锁定是尽力而为；Rust 侧票据过期后自然失效。
  }
}

/** 通过 Rust 转发请求 `/health`，只回布尔结果，不把端点/URI 带到界面。 */
export async function adminTestConnection(): Promise<boolean> {
  if (!isTauri()) {
    throw new AdminGateError("DESKTOP-01");
  }
  try {
    const response = await invoke<{ status: number }>("relation_request", {
      method: "GET",
      path: "/health",
      body: null,
      token: null,
      platform: "windows",
      appVersion: "2.0.10",
    });
    return response.status === 200;
  } catch (error) {
    throw fromUnknown(error);
  }
}
