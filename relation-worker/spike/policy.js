/**
 * Browser-consumable mirror of relation-worker/src/policy.ts + frozen limits.
 * tests/spike-policy-parity.test.ts 强制校验它与 TypeScript 权威值一致。
 */
export const POLICY = Object.freeze({
  mode: "p2p-first",
  relayFallbackMs: 8_000,
  stunGatherTimeoutMs: 5_000,
  paidTurn: false,
  relayOnlyToggle: true,
  ipDisclosureOnFirstEnable: true,
  sdpBytes: 8 * 1024,
  iceBytes: 2 * 1024,
  requestBytes: 16 * 1024,
  datachannelMessageBytes: 2 * 1024,
  statusTextChars: 40,
  signalTtlSeconds: 120,
  presencePollSeconds: 60,
  presenceOfflineSeconds: 90,
  maxAccounts: 20,
  stunServers: Object.freeze([
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
    "stun:global.stun.twilio.com:3478",
  ]),
});

export const CONNECTION = Object.freeze({
  iceTimeoutMs: 8_000,
  signalPollMs: 1_000,
  p2pHeartbeatMs: 10_000,
  missedHeartbeatsBeforeReconnect: 3,
  relayPollSeconds: 60,
  relayRetryP2pMs: 5 * 60_000,
  offlineAfterSeconds: 90,
});

export const TRANSPORT_STATES = Object.freeze([
  "idle",
  "signaling",
  "connecting",
  "p2p",
  "relay",
  "reconnecting",
  "offline",
]);

export const DATACHANNEL_TYPES = Object.freeze(["presence", "ping", "pong", "bye"]);

/** DataChannel `t:"presence"` 允许的字段（与 src/contracts.ts PRESENCE_FIELDS.datachannel 一致）。 */
export const PRESENCE_DATACHANNEL_FIELDS = Object.freeze([
  "seq",
  "online",
  "action",
  "vitals",
  "sleep_mode",
  "status_text",
  "ts",
]);

export const VITALS_FIELDS = Object.freeze(["energy", "mood", "bond", "focus"]);

export const NETWORK_ACTIONS = Object.freeze([
  "idle",
  "attention",
  "working",
  "affectionate",
  "eating",
  "sleeping",
  "celebrate",
  "playing",
  "held",
  "shy",
  "relax",
  "upset",
]);

/** 与 src/policy.ts 的 decideTransport 同语义（调用方负责锁存 relay 决策）。 */
export function decideTransport(inputs) {
  const fallbackMs = inputs.relayFallbackMs ?? POLICY.relayFallbackMs;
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

/** 与 src/policy.ts 的 reduceTransportState 同语义。 */
export function reduceTransportState(state, event) {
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
        if (event.consecutive >= CONNECTION.missedHeartbeatsBeforeReconnect) {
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

export function detectWebrtc() {
  return (
    typeof globalThis.RTCPeerConnection === "function" &&
    typeof globalThis.RTCDataChannel === "function"
  );
}
