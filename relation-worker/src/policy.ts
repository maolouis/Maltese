/**
 * T-31 传输策略与降级状态机（M0 冻结）。
 *
 * 权威参考 docs/research-t31-cf-workers-webrtc-delta.md §3.3：
 *   idle → signaling → connecting → p2p → relay → reconnecting → offline
 *
 * 老板拍板：不买 TURN；3 组公共 STUN；8 秒内没连上就回退 relay；
 * 首次开启披露公网 IP；设置提供「仅中转」开关。
 */

export const STUN_SERVERS: readonly string[] = Object.freeze([
  "stun:stun.cloudflare.com:3478",
  "stun:stun.l.google.com:19302",
  "stun:global.stun.twilio.com:3478",
]);

/** 时序常量（全部来自文档 §3.3）。 */
export const CONNECTION_POLICY = Object.freeze({
  /** signaling / connecting 的 ICE 超时：8 秒。 */
  iceTimeoutMs: 8_000,
  /** 建连期信令轮询：1 秒；连上即停。 */
  signalPollMs: 1_000,
  /** DataChannel 心跳：10 秒。 */
  p2pHeartbeatMs: 10_000,
  /** 连续 3 次心跳丢失进入 reconnecting。 */
  missedHeartbeatsBeforeReconnect: 3,
  /** relay 状态心跳：60 秒（与 presence 轮询一致）。 */
  relayPollSeconds: 60,
  /** relay 下 5 分钟后后台重试 P2P。 */
  relayRetryP2pMs: 5 * 60_000,
  /** 90 秒无心跳判离线。 */
  offlineAfterSeconds: 90,
});

export const TRANSPORT_POLICY = Object.freeze({
  mode: "p2p-first" as const,
  /** 回退阈值 = ICE 超时 8 秒。 */
  relayFallbackMs: CONNECTION_POLICY.iceTimeoutMs,
  stunGatherTimeoutMs: 5_000,
  relayTransport: "workers-http-relay" as const,
  paidTurn: false,
  ipDisclosureOnFirstEnable: true,
  relayOnlyToggle: true,
  presencePollSeconds: 60,
});

export type TransportState =
  | "idle"
  | "signaling"
  | "connecting"
  | "p2p"
  | "relay"
  | "reconnecting"
  | "offline";

export const TRANSPORT_STATES: readonly TransportState[] = Object.freeze([
  "idle",
  "signaling",
  "connecting",
  "p2p",
  "relay",
  "reconnecting",
  "offline",
]);

export type TransportEvent =
  | { type: "open_panel" }
  | { type: "session_created" }
  | { type: "answer_received" }
  | { type: "p2p_open" }
  | { type: "ice_timeout" }
  | { type: "heartbeat_missed"; consecutive: number }
  | { type: "restart_ice_failed" }
  | { type: "relay_retry" }
  | { type: "bye" }
  | { type: "network_offline" }
  | { type: "network_online" }
  | { type: "relay_only" };

export interface TransportTransition {
  state: TransportState;
  reason: string;
}

/**
 * 纯状态机：调用方负责在 relay 后锁存，只有 relay_retry（5 分钟）才回到 signaling。
 * 任何状态收到 bye 都回到 idle；网络离线优先于其它事件。
 */
export function reduceTransportState(
  state: TransportState,
  event: TransportEvent,
): TransportTransition {
  if (event.type === "bye") return { state: "idle", reason: "bye" };
  if (event.type === "network_offline") return { state: "offline", reason: "network_offline" };
  if (event.type === "relay_only") {
    return state === "offline"
      ? { state: "offline", reason: "relay_only_but_offline" }
      : { state: "relay", reason: "relay_only_setting" };
  }
  if (event.type === "network_online" && state === "offline") {
    return { state: "signaling", reason: "network_online" };
  }

  switch (state) {
    case "idle":
      if (event.type === "open_panel") return { state: "signaling", reason: "open_panel" };
      break;
    case "signaling":
      if (event.type === "session_created") return { state: "signaling", reason: "session_created" };
      if (event.type === "answer_received") return { state: "connecting", reason: "answer_received" };
      if (event.type === "p2p_open") return { state: "p2p", reason: "p2p_open" };
      if (event.type === "ice_timeout") return { state: "relay", reason: "ice_timeout_8s" };
      break;
    case "connecting":
      if (event.type === "p2p_open") return { state: "p2p", reason: "p2p_open" };
      if (event.type === "ice_timeout") return { state: "relay", reason: "ice_timeout_8s" };
      break;
    case "p2p":
      if (event.type === "heartbeat_missed") {
        if (event.consecutive >= CONNECTION_POLICY.missedHeartbeatsBeforeReconnect) {
          return { state: "reconnecting", reason: "heartbeat_lost_3" };
        }
        return { state: "p2p", reason: "heartbeat_missed_below_threshold" };
      }
      break;
    case "reconnecting":
      if (event.type === "p2p_open") return { state: "p2p", reason: "restart_ice_succeeded" };
      if (event.type === "restart_ice_failed" || event.type === "ice_timeout") {
        return { state: "relay", reason: "restart_ice_failed" };
      }
      break;
    case "relay":
      if (event.type === "relay_retry") return { state: "signaling", reason: "relay_retry_5m" };
      if (event.type === "p2p_open") return { state: "p2p", reason: "p2p_open" };
      break;
    case "offline":
      if (event.type === "open_panel") return { state: "offline", reason: "offline_until_network" };
      break;
  }
  return { state, reason: `no_transition:${event.type}` };
}

export type TransportDecisionKind = "p2p" | "relay" | "pending";

export type TransportReason =
  | "p2p_connected"
  | "relay_only_setting"
  | "webrtc_unavailable"
  | "stun_timeout_8s"
  | "gathering";

export interface TransportDecision {
  transport: TransportDecisionKind;
  reason: TransportReason;
  elapsedMs: number;
}

export interface TransportInputs {
  webrtcAvailable: boolean;
  relayOnly: boolean;
  p2pConnected: boolean;
  startedAtMs: number;
  nowMs: number;
  relayFallbackMs?: number;
}

/**
 * M0 spike 用的「8 秒判定」投影：调用方负责锁存 relay，一旦进入 relay 不再回 p2p。
 */
export function decideTransport(inputs: TransportInputs): TransportDecision {
  const fallbackMs = inputs.relayFallbackMs ?? TRANSPORT_POLICY.relayFallbackMs;
  const elapsedMs = Math.max(0, inputs.nowMs - inputs.startedAtMs);

  if (inputs.relayOnly) {
    return { transport: "relay", reason: "relay_only_setting", elapsedMs };
  }
  if (!inputs.webrtcAvailable) {
    return { transport: "relay", reason: "webrtc_unavailable", elapsedMs };
  }
  if (inputs.p2pConnected) {
    return { transport: "p2p", reason: "p2p_connected", elapsedMs };
  }
  if (elapsedMs >= fallbackMs) {
    return { transport: "relay", reason: "stun_timeout_8s", elapsedMs };
  }
  return { transport: "pending", reason: "gathering", elapsedMs };
}

/** 便于 /health 与文档输出：3 组 STUN 的 RTCIceServer 形状。 */
export function stunIceServers(): Array<{ urls: string[] }> {
  return [{ urls: [...STUN_SERVERS] }];
}
