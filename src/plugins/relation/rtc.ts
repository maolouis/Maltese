// M2 RTC 客户端：3 组公共 STUN + DataChannel，8s 未连上回退 Workers HTTP 中转。
// 只传 presence/ping/pong/bye 四种小消息，不传聊天正文，不申请摄像头/麦克风。

import type {
  NetworkAction,
  PresenceVitals,
  RtcSessionInfo,
  RtcSignal,
} from "./api";
import type { PetSleepMode } from "./api";

export type TransportState =
  | "idle"
  | "signaling"
  | "connecting"
  | "p2p"
  | "relay"
  | "reconnecting"
  | "offline";

export interface PresenceSignal {
  t: "presence";
  seq: number;
  online: boolean;
  action: NetworkAction;
  vitals: PresenceVitals;
  sleep_mode: PetSleepMode | null;
  status_text?: string;
  ts: number;
}

export interface RtcApi {
  createRtcSession: (relationId: string) => Promise<RtcSessionInfo>;
  postSignal: (
    sessionId: string,
    signal: { kind: "offer" | "answer" | "ice" | "bye"; seq: number; payload: string; ttl_seconds?: 120 },
  ) => Promise<unknown>;
  getSignals: (sessionId: string, sinceSeq?: number) => Promise<{ signals: RtcSignal[] }>;
  closeRtcSession: (sessionId: string) => Promise<unknown>;
}

export interface RtcClientOptions {
  api: RtcApi;
  relationId: string;
  selfAccountId: string;
  relayOnly: boolean;
  onState: (state: TransportState, reason: string) => void;
  onPeerPresence: (presence: PresenceSignal) => void;
  onError?: (message: string) => void;
  /** 仅测试可注入。 */
  now?: () => number;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
}

const FALLBACK_STUN = [
  "stun:stun.cloudflare.com:3478",
  "stun:stun.l.google.com:19302",
  "stun:global.stun.twilio.com:3478",
];
const ICE_TIMEOUT_MS = 8_000;
const SIGNAL_POLL_MS = 1_000;
const SIGNAL_POST_GAP_MS = 2_100;
const HEARTBEAT_MS = 10_000;
const RELAY_RETRY_MS = 5 * 60_000;
const MAX_DATACHANNEL_BYTES = 2_048;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function detectWebrtc(): boolean {
  return (
    typeof globalThis.RTCPeerConnection === "function" &&
    typeof globalThis.RTCDataChannel === "function"
  );
}

function signalPayloadBytes(payload: string): number {
  return new TextEncoder().encode(payload).byteLength;
}

function parsePresence(message: unknown): PresenceSignal | null {
  if (typeof message !== "string") return null;
  if (signalPayloadBytes(message) > MAX_DATACHANNEL_BYTES) return null;
  try {
    const parsed = JSON.parse(message) as Partial<PresenceSignal>;
    if (parsed.t !== "presence") return null;
    if (typeof parsed.seq !== "number" || !Number.isInteger(parsed.seq)) return null;
    if (typeof parsed.online !== "boolean" || typeof parsed.action !== "string") return null;
    if (!parsed.vitals || typeof parsed.vitals !== "object") return null;
    return parsed as PresenceSignal;
  } catch {
    return null;
  }
}

/**
 * 单条关系的 RTC 客户端。start() 幂等；stop() 会关闭 DataChannel、会话并清理定时器。
 */
export class PeerRtcClient {
  private readonly options: RtcClientOptions;
  private readonly now: () => number;
  private readonly createPc: (config: RTCConfiguration) => RTCPeerConnection;
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private session: RtcSessionInfo | null = null;
  private stopped = true;
  private starting = false;
  private relayOnly: boolean;
  private relay = false;
  private connected = false;
  private signalSinceSeq = 0;
  private localSignalSeq = 0;
  private presenceSeq = 0;
  private lastPongAt = 0;
  private missedHeartbeats = 0;
  private restartAttempted = false;
  private signalPollTimer: number | null = null;
  private fallbackTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private relayRetryTimer: number | null = null;
  private signalQueue: Array<{ kind: "offer" | "answer" | "ice" | "bye"; payload: string }> = [];
  private flushingSignals = false;

  constructor(options: RtcClientOptions) {
    this.options = options;
    this.relayOnly = options.relayOnly;
    this.now = options.now ?? Date.now;
    this.createPc = options.createPeerConnection ?? ((config) => new RTCPeerConnection(config));
  }

  get state(): TransportState {
    return this.connected ? "p2p" : this.relay ? "relay" : this.stopped ? "idle" : "signaling";
  }

  async start(): Promise<void> {
    if (this.starting) return;
    if (!this.stopped && this.session) return;
    this.starting = true;
    this.stopped = false;
    try {
      if (this.relayOnly) {
        this.enterRelay("relay_only_setting");
        return;
      }
      if (!detectWebrtc()) {
        this.enterRelay("webrtc_unavailable");
        return;
      }
      this.setState("signaling", "create_session");
      const session = await this.options.api.createRtcSession(this.options.relationId);
      if (this.stopped) return;
      this.session = session;
      this.setState("signaling", "session_created");
      await this.startPeer(session);
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error.message : String(error));
      this.enterRelay("session_create_failed");
    } finally {
      this.starting = false;
    }
  }

  stop(): void {
    this.stopped = true;
    this.signalQueue = [];
    this.stopTimers();
    if (this.channel && this.channel.readyState === "open") {
      try {
        this.channel.send(JSON.stringify({ t: "bye", ts: this.now() }));
      } catch {
        // 忽略。
      }
    }
    this.channel?.close();
    this.channel = null;
    this.pc?.close();
    this.pc = null;
    if (this.session) {
      const sessionId = this.session.session_id;
      this.session = null;
      void this.options.api.closeRtcSession(sessionId).catch(() => undefined);
    }
    this.connected = false;
    this.relay = false;
    this.setState("idle", "stop");
  }

  setRelayOnly(value: boolean): void {
    if (this.relayOnly === value) return;
    this.relayOnly = value;
    if (value) {
      this.stopPeerOnly();
      this.enterRelay("relay_only_setting");
    } else if (!this.stopped) {
      this.relay = false;
      void this.start();
    }
  }

  /** 由 PresenceTracker 的最新快照触发；RTC 建立后通过 DataChannel 直发。 */
  sendPresence(input: Omit<PresenceSignal, "t" | "seq" | "ts">): void {
    if (!this.channel || this.channel.readyState !== "open") return;
    this.presenceSeq += 1;
    const payload: PresenceSignal = {
      ...input,
      t: "presence",
      seq: this.presenceSeq,
      ts: this.now(),
    };
    const text = JSON.stringify(payload);
    if (signalPayloadBytes(text) > MAX_DATACHANNEL_BYTES) return;
    try {
      this.channel.send(text);
    } catch {
      // DataChannel 刚断开；下一次心跳/中转会补上。
    }
  }

  private setState(state: TransportState, reason: string): void {
    this.options.onState(state, reason);
  }

  private stopTimers(): void {
    for (const timer of [
      this.signalPollTimer,
      this.fallbackTimer,
      this.heartbeatTimer,
      this.relayRetryTimer,
    ]) {
      if (timer !== null) window.clearTimeout(timer);
    }
    this.signalPollTimer = null;
    this.fallbackTimer = null;
    this.heartbeatTimer = null;
    this.relayRetryTimer = null;
  }

  private async startPeer(session: RtcSessionInfo): Promise<void> {
    const iceServers = session.ice_servers?.length
      ? session.ice_servers
      : FALLBACK_STUN.map((url) => ({ urls: [url] }));
    const pc = this.createPc({ iceServers });
    this.pc = pc;
    const isInitiator =
      session.initiator_account_id === undefined ||
      session.initiator_account_id === this.options.selfAccountId;
    if (isInitiator) {
      const channel = pc.createDataChannel("maltese-presence", { ordered: true });
      this.channel = channel;
      this.bindChannel(channel);
    } else {
      // 非发起方等待发起方 offer 里的 DataChannel；自己再 createDataChannel 会多出一条流。
      pc.ondatachannel = (event) => {
        this.channel = event.channel;
        this.bindChannel(event.channel);
      };
    }
    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      const payload = JSON.stringify(event.candidate.toJSON());
      if (signalPayloadBytes(payload) <= 2_048) void this.enqueueSignal("ice", payload);
    };
    pc.onconnectionstatechange = () => {
      if (this.stopped || !this.pc) return;
      if (pc.connectionState === "failed") {
        this.enterRelay("connection_failed");
      } else if (pc.connectionState === "connected" && !this.connected) {
        this.setState("connecting", "ice_connected");
      }
    };
    this.signalPollTimer = window.setTimeout(() => void this.pollSignals(), SIGNAL_POLL_MS);
    this.fallbackTimer = window.setTimeout(() => {
      if (!this.connected) this.enterRelay("ice_timeout_8s");
    }, ICE_TIMEOUT_MS);

    if (isInitiator) {
      await this.makeOffer();
    }
  }

  private bindChannel(channel: RTCDataChannel): void {
    channel.onopen = () => {
      if (this.stopped) return;
      this.connected = true;
      this.relay = false;
      this.restartAttempted = false;
      this.missedHeartbeats = 0;
      this.lastPongAt = this.now();
      if (this.fallbackTimer !== null) window.clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
      if (this.signalPollTimer !== null) window.clearTimeout(this.signalPollTimer);
      this.signalPollTimer = null;
      this.startHeartbeat();
      this.setState("p2p", "datachannel_open");
    };
    channel.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      let message: { t?: string; ts?: number } | null = null;
      try {
        message = JSON.parse(event.data) as { t?: string; ts?: number };
      } catch {
        return;
      }
      if (!message) return;
      if (message.t === "ping") {
        try {
          channel.send(JSON.stringify({ t: "pong", ts: this.now() }));
        } catch {
          // 忽略。
        }
        return;
      }
      if (message.t === "pong") {
        this.lastPongAt = this.now();
        this.missedHeartbeats = 0;
        return;
      }
      if (message.t === "bye") {
        this.stop();
        return;
      }
      const presence = parsePresence(event.data);
      if (presence) this.options.onPeerPresence(presence);
    };
    channel.onclose = () => {
      if (this.stopped) return;
      this.connected = false;
      if (!this.relay) this.enterRelay("datachannel_closed");
    };
  }

  private async makeOffer(): Promise<void> {
    if (!this.pc) return;
    try {
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.setState("signaling", "offer_sent");
      await this.enqueueSignal("offer", offer.sdp ?? "", true);
      this.scheduleSignalPoll();
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error.message : String(error));
      this.enterRelay("offer_failed");
    }
  }

  private scheduleSignalPoll(): void {
    if (this.signalPollTimer !== null) window.clearTimeout(this.signalPollTimer);
    this.signalPollTimer = window.setTimeout(() => void this.pollSignals(), SIGNAL_POLL_MS);
  }

  private async pollSignals(): Promise<void> {
    if (this.stopped || !this.session) return;
    this.signalPollTimer = null;
    try {
      const result = await this.options.api.getSignals(this.session.session_id, this.signalSinceSeq);
      for (const signal of result.signals) {
        this.signalSinceSeq = Math.max(this.signalSinceSeq, signal.seq + 1);
        await this.handleSignal(signal);
      }
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error.message : String(error));
    }
    if (!this.stopped && !this.connected) this.scheduleSignalPoll();
  }

  private async handleSignal(signal: RtcSignal): Promise<void> {
    if (!this.pc || this.stopped) return;
    try {
      if (signal.kind === "offer") {
        await this.pc.setRemoteDescription({ type: "offer", sdp: signal.payload });
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.setState("connecting", "answer_sent");
        await this.enqueueSignal("answer", answer.sdp ?? "", true);
      } else if (signal.kind === "answer") {
        await this.pc.setRemoteDescription({ type: "answer", sdp: signal.payload });
        this.setState("connecting", "answer_received");
      } else if (signal.kind === "ice") {
        try {
          await this.pc.addIceCandidate(JSON.parse(signal.payload) as RTCIceCandidateInit);
        } catch {
          // 过期的 candidate 直接忽略。
        }
      } else if (signal.kind === "bye") {
        this.stop();
      }
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error.message : String(error));
    }
  }

  private async enqueueSignal(
    kind: "offer" | "answer" | "ice" | "bye",
    payload: string,
    priority = false,
  ): Promise<void> {
    if (priority) this.signalQueue.unshift({ kind, payload });
    else this.signalQueue.push({ kind, payload });
    if (this.flushingSignals) return;
    this.flushingSignals = true;
    try {
      while (this.signalQueue.length > 0 && !this.stopped && this.session) {
        const next = this.signalQueue[0]!;
        try {
          await this.options.api.postSignal(this.session.session_id, {
            kind: next.kind,
            seq: this.localSignalSeq,
            payload: next.payload,
            ttl_seconds: 120,
          });
          this.localSignalSeq += 1;
          this.signalQueue.shift();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/rate_limited|429/i.test(message)) {
            await sleep(SIGNAL_POST_GAP_MS);
            continue;
          }
          this.signalQueue.shift();
          this.options.onError?.(message);
        }
        await sleep(SIGNAL_POST_GAP_MS);
      }
    } finally {
      this.flushingSignals = false;
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = window.setInterval(() => {
      if (!this.channel || this.channel.readyState !== "open") return;
      const now = this.now();
      if (now - this.lastPongAt >= HEARTBEAT_MS * 3) {
        this.missedHeartbeats += 1;
        if (!this.restartAttempted) {
          this.restartAttempted = true;
          this.setState("reconnecting", "heartbeat_lost_3");
          try {
            this.pc?.restartIce();
          } catch {
            // restartIce 不支持时直接回退。
          }
          window.setTimeout(() => {
            if (!this.connected && !this.stopped) this.enterRelay("restart_ice_failed");
          }, HEARTBEAT_MS);
          return;
        }
        this.enterRelay("heartbeat_lost_3");
        return;
      }
      try {
        this.channel.send(JSON.stringify({ t: "ping", ts: now }));
      } catch {
        // 下个周期再试。
      }
    }, HEARTBEAT_MS);
  }

  private stopPeerOnly(): void {
    this.connected = false;
    this.signalQueue = [];
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.channel?.close();
    this.channel = null;
    this.pc?.close();
    this.pc = null;
    this.stopTimers();
    if (this.session) {
      const sessionId = this.session.session_id;
      this.session = null;
      void this.options.api.closeRtcSession(sessionId).catch(() => undefined);
    }
  }

  private enterRelay(reason: string): void {
    if (this.stopped) return;
    this.relay = true;
    this.connected = false;
    this.stopPeerOnly();
    this.setState("relay", reason);
    if (this.relayOnly) return;
    if (this.relayRetryTimer !== null) window.clearTimeout(this.relayRetryTimer);
    this.relayRetryTimer = window.setTimeout(() => {
      if (this.stopped || this.relayOnly) return;
      this.relay = false;
      void this.start();
    }, RELAY_RETRY_MS);
  }
}
