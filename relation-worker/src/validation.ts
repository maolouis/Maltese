/**
 * M1 请求体校验：白名单优先，未知字段 400，敏感字段 400。
 * 所有校验只做形状与格式判断，不写库、不发网络请求。
 */

import {
  CONTRACT_VERSION,
  UUID_PATTERN,
  isPlainObject,
  isSensitiveFieldName,
  type ValidationIssue,
} from "./contracts.ts";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: ValidationIssue[] };

export interface RegisterInput {
  invite_code: string;
  device_name: string;
  display_name: string;
  recovery_code_hash?: string;
}

export interface RefreshInput {
  refresh_token: string;
}

export interface AcceptInput {
  code: string;
}

export interface RtcSessionInput {
  relation_id: string;
}

const INVITE_CODE_PATTERN = /^\d{8}$/;
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/i;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const WHITESPACE = /\s+/g;

function fieldIssues(
  body: Record<string, unknown>,
  allowed: readonly string[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const field of Object.keys(body)) {
    if (allowed.includes(field)) continue;
    if (isSensitiveFieldName(field)) {
      issues.push({
        field,
        code: "sensitive_field",
        detail: "该字段属于敏感字段，M1 契约不允许出现",
      });
      continue;
    }
    issues.push({ field, code: "unknown_field", detail: "不在 M1 请求白名单内" });
  }
  return issues;
}

function codepointLength(value: string): number {
  return Array.from(value).length;
}

function codepointSlice(value: string, max: number): string {
  return Array.from(value).slice(0, max).join("");
}

/** 设备名同时用作展示名：折叠空白、去控制字符，展示名截到 24 个码点。 */
export function normalizeDeviceName(raw: string): { deviceName: string; displayName: string } | null {
  const collapsed = raw.replace(WHITESPACE, " ").trim();
  if (collapsed.length === 0 || CONTROL_CHARACTERS.test(collapsed)) return null;
  if (codepointLength(collapsed) > 32) return null;
  return {
    deviceName: collapsed,
    displayName: codepointSlice(collapsed, 24),
  };
}

export function validateRegisterBody(value: unknown): ValidationResult<RegisterInput> {
  if (!isPlainObject(value)) {
    return { ok: false, issues: [{ field: "body", code: "invalid_body", detail: "请求体必须是 JSON 对象" }] };
  }
  const issues = fieldIssues(value, ["invite_code", "device_name", "recovery_code_hash"]);
  if (issues.length > 0) return { ok: false, issues };

  const inviteCodeRaw = value["invite_code"];
  if (typeof inviteCodeRaw !== "string" || inviteCodeRaw.trim().length === 0) {
    issues.push({ field: "invite_code", code: "missing_field", detail: "邀请码必填" });
  } else if (!INVITE_CODE_PATTERN.test(inviteCodeRaw.trim())) {
    issues.push({ field: "invite_code", code: "invalid_format", detail: "邀请码必须是 8 位数字" });
  }

  const deviceNameRaw = value["device_name"];
  let normalizedName: { deviceName: string; displayName: string } | null = null;
  if (typeof deviceNameRaw !== "string" || deviceNameRaw.trim().length === 0) {
    issues.push({ field: "device_name", code: "missing_field", detail: "设备名必填" });
  } else {
    normalizedName = normalizeDeviceName(deviceNameRaw);
    if (!normalizedName) {
      issues.push({
        field: "device_name",
        code: "out_of_range",
        detail: "设备名需为 1–32 个可见字符，且不能包含控制字符",
      });
    }
  }

  let recoveryHash: string | undefined;
  const recoveryRaw = value["recovery_code_hash"];
  if (recoveryRaw !== undefined) {
    if (typeof recoveryRaw !== "string" || !TOKEN_HASH_PATTERN.test(recoveryRaw)) {
      issues.push({
        field: "recovery_code_hash",
        code: "invalid_format",
        detail: "恢复码哈希必须是 64 位十六进制 SHA-256",
      });
    } else {
      recoveryHash = recoveryRaw.toLowerCase();
    }
  }

  if (issues.length > 0 || !normalizedName) return { ok: false, issues };
  return {
    ok: true,
    value: {
      invite_code: String(inviteCodeRaw).trim(),
      device_name: normalizedName.deviceName,
      display_name: normalizedName.displayName,
      recovery_code_hash: recoveryHash,
    },
  };
}

export function validateRefreshBody(value: unknown): ValidationResult<RefreshInput> {
  if (!isPlainObject(value)) {
    return { ok: false, issues: [{ field: "body", code: "invalid_body", detail: "请求体必须是 JSON 对象" }] };
  }
  const issues = fieldIssues(value, ["refresh_token"]);
  if (issues.length > 0) return { ok: false, issues };
  const token = value["refresh_token"];
  if (typeof token !== "string" || token.trim().length === 0) {
    issues.push({ field: "refresh_token", code: "missing_field", detail: "refresh_token 必填" });
  } else if (!TOKEN_HASH_PATTERN.test(token.trim())) {
    issues.push({ field: "refresh_token", code: "invalid_format", detail: "refresh_token 必须是 64 位十六进制" });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { refresh_token: String(token).trim().toLowerCase() } };
}

export function validateAcceptBody(value: unknown): ValidationResult<AcceptInput> {
  if (!isPlainObject(value)) {
    return { ok: false, issues: [{ field: "body", code: "invalid_body", detail: "请求体必须是 JSON 对象" }] };
  }
  const issues = fieldIssues(value, ["code"]);
  if (issues.length > 0) return { ok: false, issues };
  const code = value["code"];
  if (typeof code !== "string" || code.trim().length === 0) {
    issues.push({ field: "code", code: "missing_field", detail: "邀请码必填" });
  } else if (!INVITE_CODE_PATTERN.test(code.trim())) {
    issues.push({ field: "code", code: "invalid_format", detail: "邀请码必须是 8 位数字" });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { code: String(code).trim() } };
}

/** RTC 建会话只接受 relation_id；任何来源 IP/设备/聊天类字段都拒绝。 */
export function validateRtcSessionBody(value: unknown): ValidationResult<RtcSessionInput> {
  if (!isPlainObject(value)) {
    return { ok: false, issues: [{ field: "body", code: "invalid_body", detail: "请求体必须是 JSON 对象" }] };
  }
  const issues = fieldIssues(value, ["relation_id"]);
  if (issues.length > 0) return { ok: false, issues };
  const relationId = value["relation_id"];
  if (typeof relationId !== "string" || relationId.trim().length === 0) {
    issues.push({ field: "relation_id", code: "missing_field", detail: "relation_id 必填" });
  } else if (!UUID_PATTERN.test(relationId)) {
    issues.push({ field: "relation_id", code: "invalid_format", detail: "relation_id 必须是 UUID" });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { relation_id: String(relationId) } };
}

/** 空请求体（或 `{}`）才合法；拒绝任何字段，避免给未来版本留隐式入口。 */
export function validateEmptyBody(value: unknown): ValidationResult<Record<string, never>> {
  if (!isPlainObject(value)) {
    return { ok: false, issues: [{ field: "body", code: "invalid_body", detail: "请求体必须是 JSON 对象" }] };
  }
  const issues = fieldIssues(value, []);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: {} };
}

/** 契约版本随错误信封一起暴露，便于客户端判断服务端是否匹配。 */
export const VALIDATION_CONTRACT_VERSION = CONTRACT_VERSION;
