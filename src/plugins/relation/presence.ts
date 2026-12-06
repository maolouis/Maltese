// M2 客户端 Presence：把本地桌宠状态映射成 12 个网络动作，并按 5s/60s 节流写快照。
// 纯映射函数可在 node 环境下单测；PresenceTracker 负责轮询与 PUT。

import type { PetState } from "../../petTypes";
import { readPetVitals, type PetSleepMode } from "../../petVitals";
import { loadPetCharacter, type PetCharacterId } from "../../petCharacters";
import type { NetworkAction, PeerPresence, PresencePutRequest, PresenceVitals } from "./api";

export const NETWORK_ACTIONS = [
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
] as const satisfies readonly NetworkAction[];

/** M0 附录 A 冻结的 12 动作映射；未知/新增状态一律回 idle。 */
export const PET_STATE_TO_ACTION: Record<PetState, NetworkAction> = {
  idle: "idle",
  listening: "attention",
  attention: "attention",
  working: "working",
  pet: "affectionate",
  chin: "affectionate",
  happy: "affectionate",
  love: "affectionate",
  eating: "eating",
  sleeping: "sleeping",
  celebrate: "celebrate",
  play: "playing",
  spin: "playing",
  chase: "playing",
  ride: "playing",
  bath: "playing",
  costume: "playing",
  pickup: "held",
  scared: "shy",
  hide: "shy",
  peek: "shy",
  relax: "relax",
  angry: "upset",
  cry: "upset",
};

export function petStateToNetworkAction(state: PetState | string): NetworkAction {
  return PET_STATE_TO_ACTION[state as PetState] ?? "idle";
}

/** 前台活动类型 → 粗粒度桌宠状态；只用于网络动作，不改变本地动画。 */
export function activityKindToPetState(kind: string | null | undefined): PetState {
  switch ((kind ?? "").toLowerCase()) {
    case "code":
    case "document":
    case "design":
      return "working";
    case "meeting":
    case "chat":
    case "browser":
    case "video":
      return "attention";
    case "game":
      return "play";
    case "music":
      return "relax";
    default:
      return "idle";
  }
}

export function activityKindToNetworkAction(kind: string | null | undefined): NetworkAction {
  return petStateToNetworkAction(activityKindToPetState(kind));
}

function networkVital(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(5, Math.round(value / 20)));
}

/** 本地 0–100 指标 → 服务端 0–5 整数。 */
export function vitalsToNetwork(vitals: {
  energy: number;
  mood: number;
  bond: number;
  focus?: number | null;
}): PresenceVitals {
  return {
    energy: networkVital(vitals.energy),
    mood: networkVital(vitals.mood),
    bond: networkVital(vitals.bond),
    focus: networkVital(vitals.focus ?? 0),
  };
}

export interface LocalPresence {
  character_id: PetCharacterId;
  action: NetworkAction;
  vitals: PresenceVitals;
  sleep_mode: PetSleepMode | null;
  status_text?: string;
}

/** 从 localStorage 读当前指标/睡眠/形象；activityKind 由前台活动探测提供。 */
export function readLocalPresence(activityKind?: string | null): LocalPresence {
  const vitals = readPetVitals();
  const sleepMode = vitals.sleepMode === "manual" || vitals.sleepMode === "idle"
    ? vitals.sleepMode
    : null;
  return {
    character_id: loadPetCharacter(),
    action: sleepMode ? "sleeping" : activityKindToNetworkAction(activityKind),
    vitals: vitalsToNetwork(vitals),
    sleep_mode: sleepMode,
  };
}

function statusKey(local: LocalPresence, statusText: string): string {
  return JSON.stringify({
    character_id: local.character_id,
    action: local.action,
    vitals: local.vitals,
    sleep_mode: local.sleep_mode,
    status_text: statusText,
  });
}

export interface PresenceTrackerOptions {
  api: {
    putPresence: (input: PresencePutRequest) => Promise<{ seq?: number }>;
    getPresence: (relationId: string, sinceSeq?: number) => Promise<{ peer: PeerPresence | null }>;
  };
  relationId: string;
  getLocal: () => LocalPresence;
  onPeer: (peer: PeerPresence | null) => void;
  onError?: (message: string) => void;
  /** 每次取到本地快照时回调，RTC 可复用同一条 presence。 */
  onLocal?: (local: LocalPresence) => void;
  /** 测试可注入，默认 Date.now。 */
  now?: () => number;
}

/**
 * Presence 同步器：
 * - 每 5s 取样；状态变化立即 PUT（但服务端 5s 最小间隔，本地也节流）；
 * - 无变化时 60s 心跳；
 * - 每 60s GET peer 快照，90s 离线由服务端派生。
 */
export class PresenceTracker {
  private readonly options: PresenceTrackerOptions;
  private timer: number | null = null;
  private peerTimer: number | null = null;
  private stopped = true;
  private seq = 0;
  private readonly seqKey: string;
  private lastPutAt = 0;
  private lastKey = "";
  private statusText = "";
  private local: LocalPresence | null = null;
  private readonly now: () => number;

  constructor(options: PresenceTrackerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.seqKey = `maltese-relation:presence-seq:${options.relationId}`;
    try {
      const saved = Number(window.localStorage.getItem(this.seqKey) ?? "0");
      this.seq = Number.isSafeInteger(saved) && saved > 0 ? saved : 0;
    } catch {
      this.seq = 0;
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.tick(true);
    void this.refreshPeer();
    this.timer = window.setInterval(() => void this.tick(false), 5_000);
    this.peerTimer = window.setInterval(() => void this.refreshPeer(), 60_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) window.clearInterval(this.timer);
    if (this.peerTimer !== null) window.clearInterval(this.peerTimer);
    this.timer = null;
    this.peerTimer = null;
  }

  setStatusText(value: string): void {
    this.statusText = Array.from(value.trim()).slice(0, 40).join("");
    void this.tick(true);
  }

  getStatusText(): string {
    return this.statusText;
  }

  /** 当前本地快照（给 RTC DataChannel 复用，不额外读存储）。 */
  current(): LocalPresence {
    this.local = this.options.getLocal();
    return this.local;
  }

  async tick(force: boolean): Promise<void> {
    if (this.stopped) return;
    const now = this.now();
    const local = this.options.getLocal();
    this.local = local;
    this.options.onLocal?.(local);
    const key = statusKey(local, this.statusText);
    const changed = key !== this.lastKey;
    if (!force && !changed && now - this.lastPutAt < 60_000) return;
    if (now - this.lastPutAt < 5_000) return;
    this.lastKey = key;
    this.lastPutAt = now;
    this.seq += 1;
    try {
      window.localStorage.setItem(this.seqKey, String(this.seq));
    } catch {
      // 忽略。
    }
    try {
      const ack = await this.options.api.putPresence({
        relation_id: this.options.relationId,
        seq: this.seq,
        character_id: local.character_id,
        online: true,
        action: local.action,
        vitals: local.vitals,
        sleep_mode: local.sleep_mode,
        ...(this.statusText ? { status_text: this.statusText } : {}),
      });
      if (typeof ack.seq === "number" && ack.seq > this.seq) {
        this.seq = ack.seq;
        try {
          window.localStorage.setItem(this.seqKey, String(this.seq));
        } catch {
          // 忽略。
        }
      }
    } catch (error) {
      this.lastPutAt = 0;
      this.options.onError?.(error instanceof Error ? error.message : String(error));
    }
  }

  async refreshPeer(): Promise<void> {
    if (this.stopped) return;
    try {
      const result = await this.options.api.getPresence(this.options.relationId);
      this.options.onPeer(result.peer);
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error.message : String(error));
    }
  }
}
