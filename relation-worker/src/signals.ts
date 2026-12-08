import {
  LIMITS,
  UUID_PATTERN,
  isPlainObject,
  isSensitiveFieldName,
  utf8Bytes,
  type FieldClass,
  type ValidationIssue,
} from "./core.ts";
/* ------------------------------------------------------------------ */
/* WebRTC 信令包体校验（offer / answer / ice / bye）                     */
/* ------------------------------------------------------------------ */

export const SIGNAL_KINDS = ["offer", "answer", "ice", "bye"] as const;
export type RtcSignalKind = (typeof SIGNAL_KINDS)[number];

/** 请求体白名单；session id 来自路径参数，不接受 body 覆盖。 */
export const SIGNAL_FIELDS = Object.freeze(["kind", "seq", "payload", "ttl_seconds"] as const);

export interface RtcSignalEnvelope {
  session_id: string;
  kind: RtcSignalKind;
  seq: number;
  payload: string;
  ttl_seconds: 120;
}

export function classifySignalField(name: string): FieldClass {
  if ((SIGNAL_FIELDS as readonly string[]).includes(name)) return "allowed";
  if (isSensitiveFieldName(name)) return "sensitive";
  return "unknown";
}

export function signalPayloadLimit(kind: RtcSignalKind): number {
  if (kind === "ice") return LIMITS.iceBytes;
  if (kind === "offer" || kind === "answer") return LIMITS.sdpBytes;
  return LIMITS.controlSignalBytes;
}

export interface SignalValidationOptions {
  /** 路径参数中的 session id（必填，防止 body 覆盖）。 */
  sessionId: string;
  now?: number;
}

export type SignalValidation =
  | { ok: true; value: RtcSignalEnvelope; payloadBytes: number }
  | { ok: false; status: 400 | 413; issues: ValidationIssue[] };

export function validateSignalEnvelope(
  input: unknown,
  requestBytes: number,
  options: SignalValidationOptions,
): SignalValidation {
  if (requestBytes > LIMITS.requestBytes) {
    return {
      ok: false,
      status: 413,
      issues: [
        {
          field: "$",
          code: "payload_too_large",
          detail: `请求体 ${requestBytes}B 超过 16KB 上限`,
        },
      ],
    };
  }

  const issues: ValidationIssue[] = [];
  if (!UUID_PATTERN.test(options.sessionId)) {
    issues.push({ field: "session_id", code: "invalid_format", detail: "路径 session id 必须是 UUID" });
  }

  if (!isPlainObject(input)) {
    return {
      ok: false,
      status: 400,
      issues: [
        { field: "$", code: "invalid_body", detail: "body 必须是 JSON 对象" },
        ...issues,
      ],
    };
  }

  const accepted: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    const cls = classifySignalField(key);
    if (cls === "allowed") {
      accepted[key] = input[key];
    } else if (cls === "sensitive") {
      issues.push({
        field: key,
        code: "sensitive_field",
        detail: "信令包不允许携带聊天/剪贴板/通知/token 类字段",
      });
    } else {
      issues.push({ field: key, code: "unknown_field", detail: "字段不在信令白名单内" });
    }
  }

  let kind: RtcSignalKind | undefined;
  if (!("kind" in accepted)) {
    issues.push({ field: "kind", code: "missing_field", detail: "必填字段缺失" });
  } else if (
    typeof accepted["kind"] !== "string" ||
    !(SIGNAL_KINDS as readonly string[]).includes(accepted["kind"] as string)
  ) {
    issues.push({ field: "kind", code: "invalid_format", detail: "必须是 offer / answer / ice / bye" });
  } else {
    kind = accepted["kind"] as RtcSignalKind;
  }

  let seq = 0;
  if (!("seq" in accepted)) {
    issues.push({ field: "seq", code: "missing_field", detail: "必填字段缺失" });
  } else {
    const value = accepted["seq"];
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 2_147_483_647
    ) {
      issues.push({ field: "seq", code: "out_of_range", detail: "必须是 0..2^31-1 的整数" });
    } else {
      seq = value;
    }
  }

  let payload = "";
  let payloadBytes = 0;
  if ("payload" in accepted) {
    if (typeof accepted["payload"] !== "string") {
      issues.push({ field: "payload", code: "invalid_type", detail: "必须是字符串" });
    } else {
      payload = accepted["payload"];
      payloadBytes = utf8Bytes(payload);
    }
  } else if (kind === "offer" || kind === "answer" || kind === "ice") {
    issues.push({ field: "payload", code: "missing_field", detail: "该 kind 必须携带 payload" });
  }

  if (
    kind !== undefined &&
    payloadBytes > signalPayloadLimit(kind) &&
    (kind !== "bye" || payload.length > 0)
  ) {
    issues.push({
      field: "payload",
      code: "payload_too_large",
      detail:
        kind === "ice"
          ? `ICE candidate ${payloadBytes}B 超过 2KB 上限`
          : kind === "bye"
            ? `bye ${payloadBytes}B 超过 2KB 上限`
            : `SDP ${payloadBytes}B 超过 8KB 上限`,
    });
  }

  if ("ttl_seconds" in accepted && accepted["ttl_seconds"] !== LIMITS.signalTtlSeconds) {
    issues.push({
      field: "ttl_seconds",
      code: "out_of_range",
      detail: "信令 TTL 固定为 120 秒，不可协商",
    });
  }

  if (issues.length > 0) {
    const hasTooLarge = issues.some((issue) => issue.code === "payload_too_large");
    return { ok: false, status: hasTooLarge ? 413 : 400, issues };
  }

  return {
    ok: true,
    value: {
      session_id: options.sessionId.toLowerCase(),
      kind: kind as RtcSignalKind,
      seq,
      payload,
      ttl_seconds: LIMITS.signalTtlSeconds,
    },
    payloadBytes,
  };
}
