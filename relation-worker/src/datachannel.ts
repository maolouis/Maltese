import {
  LIMITS,
  isPlainObject,
  type ValidationIssue,
} from "./core.ts";
import { validatePetPresence, type PresenceSignal } from "./presence.ts";
/* ------------------------------------------------------------------ */
/* DataChannel 消息协议（只允许 presence/ping/pong/bye）                 */
/* ------------------------------------------------------------------ */

export const DATACHANNEL_TYPES = ["presence", "ping", "pong", "bye"] as const;
export type DataChannelType = (typeof DATACHANNEL_TYPES)[number];

export type DataChannelMessage =
  | ({ t: "presence" } & PresenceSignal)
  | { t: "ping"; ts: number }
  | { t: "pong"; ts: number }
  | { t: "bye" };

export type DataChannelValidation =
  | { ok: true; value: DataChannelMessage }
  | {
      ok: false;
      /** drop = 丢弃该条；close = 关闭 DataChannel 并回退 relay。 */
      action: "drop" | "close";
      reason: "too_large" | "unknown_type" | "invalid_presence" | "invalid_frame";
      issues?: ValidationIssue[];
    };

/**
 * 文档 §3.4：单条 ≤2KB；未知 t 丢弃；presence 字段不合法则关闭通道并回退 relay。
 */
export function validateDataChannelMessage(
  input: unknown,
  messageBytes: number,
  options: { now?: number } = {},
): DataChannelValidation {
  if (messageBytes > LIMITS.datachannelMessageBytes) {
    return { ok: false, action: "close", reason: "too_large" };
  }
  if (!isPlainObject(input)) {
    return { ok: false, action: "close", reason: "invalid_frame" };
  }
  const type = input["t"];
  if (typeof type !== "string" || !(DATACHANNEL_TYPES as readonly string[]).includes(type)) {
    return { ok: false, action: "drop", reason: "unknown_type" };
  }

  if (type === "presence") {
    const { t, ...payload } = input;
    void t;
    const result = validatePetPresence(payload, { mode: "datachannel", now: options.now });
    if (!result.ok) {
      return { ok: false, action: "close", reason: "invalid_presence", issues: result.issues };
    }
    return { ok: true, value: { t: "presence", ...result.value } };
  }

  if (type === "ping" || type === "pong") {
    if (Object.keys(input).some((key) => key !== "t" && key !== "ts")) {
      return { ok: false, action: "close", reason: "invalid_frame" };
    }
    const ts = input["ts"];
    const now = options.now ?? Date.now();
    if (typeof ts !== "number" || !Number.isInteger(ts) || ts < now - 10 * 60_000 || ts > now + 5 * 60_000) {
      return { ok: false, action: "close", reason: "invalid_frame" };
    }
    return { ok: true, value: { t: type, ts } };
  }

  if (Object.keys(input).length !== 1) {
    return { ok: false, action: "close", reason: "invalid_frame" };
  }
  return { ok: true, value: { t: "bye" } };
}
