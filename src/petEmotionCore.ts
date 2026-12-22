// T-62 S1：桌宠统一情绪内核 · 基础层（词表 / 双向映射 / 状态权重 / 表情与原生 hint 映射）。
// 纯函数，无 React / DOM / Tauri 依赖，Node 可直接单测；对外统一入口见 petEmotion.ts。
//
// 分层约定：
//   内容信号（标题 / 标签 / 类别 / 互动强度） → PetMood（本文件）
//     → 标准 PetState（pickStateForMood，不新增状态词表）
//     → 角色帧池（现有 characterFramesForState / duo 情绪筛选 / T-67 Provider）
//
// 安全边界（T-62 红线）：
//   - 本文件只做本地确定性映射，不发起任何模型 / 工具 / Tauri 调用；
//   - 视频评论仍只能走 Rust 侧 `video-comment` 的 force_strict 会话，情绪逻辑
//     不得绕到任何带工具的 Agent 会话里。

import { PET_STATES, type PetState } from "./petTypes.ts";
import type { DuoEmotion } from "./petDuoEmotionTags.ts";
import { weightsForVitals } from "./petVitals.ts";

// ---------------------------------------------------------------------------
// 1. 统一情绪词表：PetMood
// ---------------------------------------------------------------------------

/**
 * 内容情绪 id（8 个）：
 * - happy / playful / calm / comfort / sad / scared 与已有 `DuoEmotion` 同名同义；
 * - angry / neutral 为内建补充，`neutral` 表示无有效信号 / 置信度不足 / 非法输入，
 *   不参与帧级 / 插件素材标注，直接回落默认 idle 轮播。
 */
export const PET_MOODS = [
  "happy",
  "playful",
  "calm",
  "comfort",
  "sad",
  "scared",
  "angry",
  "neutral",
] as const;

export type PetMood = (typeof PET_MOODS)[number];

/** 可标注到帧 / 插件素材的情绪（neutral 不标注，只表示缺省）。 */
export const ANNOTATABLE_PET_MOODS = [
  "happy",
  "playful",
  "calm",
  "comfort",
  "sad",
  "scared",
  "angry",
] as const;

export type AnnotatablePetMood = (typeof ANNOTATABLE_PET_MOODS)[number];

export const PET_MOOD_LABELS: Record<PetMood, string> = {
  happy: "开心",
  playful: "玩闹",
  calm: "安静",
  comfort: "安慰",
  sad: "难过",
  scared: "害怕",
  angry: "生气",
  neutral: "中性",
};

/** 中文别名（模型标签 / T-67 插件 manifest / 日志里的中文情绪都能归一）。 */
export const PET_MOOD_ALIASES: Readonly<Record<string, PetMood>> = {
  开心: "happy",
  高兴: "happy",
  快乐: "happy",
  愉快: "happy",
  搞笑: "happy",
  欢乐: "happy",
  喜悦: "happy",
  玩: "playful",
  玩闹: "playful",
  整活: "playful",
  运动: "playful",
  活泼: "playful",
  调皮: "playful",
  游戏: "playful",
  安静: "calm",
  平静: "calm",
  学习: "calm",
  知识: "calm",
  放松: "calm",
  专注: "calm",
  困倦: "calm",
  晚安: "calm",
  睡意: "calm",
  温柔: "comfort",
  陪伴: "comfort",
  摸摸: "comfort",
  安慰: "comfort",
  治愈: "comfort",
  暖心: "comfort",
  鼓励: "comfort",
  支持: "comfort",
  难过: "sad",
  伤心: "sad",
  委屈: "sad",
  感人: "sad",
  悲伤: "sad",
  失落: "sad",
  低落: "sad",
  害怕: "scared",
  紧张: "scared",
  惊悚: "scared",
  恐惧: "scared",
  慌张: "scared",
  不安: "scared",
  生气: "angry",
  愤怒: "angry",
  吐槽: "angry",
  恼火: "angry",
  气愤: "angry",
  不爽: "angry",
  中性: "neutral",
  无情绪: "neutral",
  普通: "neutral",
};

export function isPetMood(value: unknown): value is PetMood {
  return typeof value === "string" && (PET_MOODS as readonly string[]).includes(value);
}

/** 严格解析情绪 id / 中文别名；未知返回 null（用于插件 manifest 校验）。 */
export function petMoodFromLabel(value: unknown): PetMood | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const lowered = trimmed.toLowerCase();
  if (isPetMood(lowered)) return lowered;
  return PET_MOOD_ALIASES[trimmed] ?? null;
}

/**
 * 归一化任意情绪输入：合法 id / 中文别名原样归一，其余（含 null、乱码、旧值）
 * 一律回落 `neutral`。对应降级规则「未知/非法 mood → neutral → 维持 idle」。
 */
export function normalizePetMood(value: unknown): PetMood {
  return petMoodFromLabel(value) ?? "neutral";
}

// ---------------------------------------------------------------------------
// 2. 旧互动情绪 PetEmotion 与 PetMood 的双向映射
// ---------------------------------------------------------------------------

/** 聊天 / 互动层沿用的 8 个情绪（保持旧导出与旧动画兼容）。 */
export type PetEmotion =
  | "happy"
  | "comfort"
  | "encourage"
  | "curious"
  | "surprised"
  | "sleepy"
  | "celebrate"
  | "listen";

export const PET_EMOTIONS = [
  "happy",
  "comfort",
  "encourage",
  "curious",
  "surprised",
  "sleepy",
  "celebrate",
  "listen",
] as const;

export type PetEmotionScene =
  | "chat"
  | "todo-start"
  | "todo-reminder"
  | "todo-complete"
  | "notification"
  | "activity";

/** 聊天模型已返回的 PetEmotion → PetMood（模型标签优先时用）。 */
export function petEmotionToMood(emotion: PetEmotion | string): PetMood {
  switch (emotion) {
    case "happy":
    case "celebrate":
      return "happy";
    case "comfort":
    case "listen":
    case "encourage":
      return "comfort";
    case "curious":
    case "sleepy":
      return "calm";
    case "surprised":
      return "playful";
    default:
      return "neutral";
  }
}

export type MoodToPetEmotionContext = {
  scene?: PetEmotionScene;
  kind?: string;
  text?: string;
};

/**
 * PetMood → 旧互动情绪：
 * - 聊天：happy→celebrate、playful→surprised、calm→sleepy、comfort→comfort、
 *   sad→comfort、scared/angry→surprised、neutral 按旧 kind 兜底；
 * - 通知：保留 curious/duo-wave 的「好奇提醒」语义，紧急摘要用 comfort 低强度；
 * - 待办：开始 encourage、提醒 listen、完成 celebrate；
 * - 活动：code/document/meeting 等专注场景的 calm 归到 listen。
 */
export function moodToPetEmotion(
  mood: PetMood,
  context: MoodToPetEmotionContext = {},
): PetEmotion {
  const normalized = normalizePetMood(mood);
  if (context.scene === "todo-start") return "encourage";
  if (context.scene === "todo-reminder") return "listen";
  if (context.scene === "todo-complete") return "celebrate";
  if (context.scene === "notification") {
    return normalized === "comfort" || normalized === "sad" || normalized === "scared"
      ? "comfort"
      : "curious";
  }
  const kind = (context.kind ?? "").trim().toLowerCase();
  switch (normalized) {
    case "happy":
      return "celebrate";
    case "playful":
    case "scared":
    case "angry":
      return "surprised";
    case "calm":
      if (kind === "meeting" || kind === "document" || kind === "code" || kind === "browser") {
        return "listen";
      }
      return "sleepy";
    case "comfort":
    case "sad":
      return "comfort";
    case "neutral":
    default:
      if (kind === "meeting" || kind === "document") return "listen";
      if (kind === "game" || kind === "chat") return "happy";
      return "comfort";
  }
}

// ---------------------------------------------------------------------------
// 3. PetMood → 标准 PetState 权重表与确定性选择
// ---------------------------------------------------------------------------

export type MoodStateWeight = {
  readonly state: PetState;
  readonly weight: number;
};

/**
 * 内容情绪 → 现有 25 个标准 state 的权重（顺序即同权重时的确定性优先序）。
 * 不新增任何 state 字符串；`neutral` 不产生覆盖，直接回默认 idle 轮播。
 */
export const EMOTION_STATE_WEIGHTS: Readonly<
  Record<PetMood, readonly MoodStateWeight[]>
> = {
  happy: [
    { state: "happy", weight: 1.0 },
    { state: "celebrate", weight: 0.5 },
    { state: "love", weight: 0.3 },
    { state: "play", weight: 0.25 },
  ],
  playful: [
    { state: "play", weight: 1.0 },
    { state: "chase", weight: 0.4 },
    { state: "spin", weight: 0.25 },
    { state: "peek", weight: 0.25 },
    { state: "happy", weight: 0.2 },
  ],
  calm: [
    { state: "relax", weight: 1.0 },
    { state: "idle", weight: 0.6 },
    { state: "chin", weight: 0.3 },
    { state: "peek", weight: 0.2 },
  ],
  comfort: [
    { state: "pet", weight: 0.7 },
    { state: "love", weight: 0.5 },
    { state: "chin", weight: 0.4 },
    { state: "relax", weight: 0.3 },
  ],
  sad: [
    { state: "relax", weight: 0.7 },
    { state: "cry", weight: 0.35 },
    { state: "pet", weight: 0.3 },
    { state: "chin", weight: 0.2 },
  ],
  scared: [
    { state: "scared", weight: 0.8 },
    { state: "hide", weight: 0.35 },
    { state: "peek", weight: 0.25 },
  ],
  angry: [
    { state: "angry", weight: 0.6 },
    { state: "scared", weight: 0.2 },
  ],
  neutral: [],
};

export type MoodCharacterId = "xiaobai" | "xiaojimao" | "duo";

export type MoodVitals = {
  energy?: number;
  mood?: number;
  bond?: number;
  focus?: number;
};

export type PickStateContext = {
  character?: MoodCharacterId;
  /** 当前角色某 state 是否有可用帧（由调用方经 characterFramesForState/Provider 提供）。 */
  hasFrames?: (state: PetState) => boolean;
  /** 传四指标时经 weightsForVitals 计算乘子。 */
  vitals?: MoodVitals;
  /** 直接传状态权重表（可与 vitals 二选一，优先使用）。 */
  vitalsWeights?: Readonly<Record<string, number>>;
  /** 最近已播放状态（ring），用于同族状态轮换。 */
  recentStates?: readonly PetState[];
  /** 场景明确偏好且属于该情绪候选表的状态（例如通知偏好 peek）。 */
  preferredState?: PetState;
};

export type StatePickDetail = {
  state: PetState;
  fallback: boolean;
  reason: string;
};

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function resolveVitalsWeights(context: PickStateContext): Readonly<Record<string, number>> | null {
  if (context.vitalsWeights) return context.vitalsWeights;
  if (!context.vitals) return null;
  const vitals = context.vitals;
  return weightsForVitals({
    energy: finiteOr(vitals.energy, 70),
    mood: finiteOr(vitals.mood, 70),
    bond: finiteOr(vitals.bond, 50),
    focus: finiteOr(vitals.focus, 0),
  });
}

function vitalsMultiplier(weight: number | undefined): number {
  if (typeof weight !== "number" || !Number.isFinite(weight)) return 1;
  // 预研口径：候选权重 = moodWeight × min(2, vitalsWeight)，避免 vitals 反客为主。
  return Math.min(2, Math.max(0, weight));
}

export function pickStateDetail(mood: PetMood, context: PickStateContext = {}): StatePickDetail {
  const normalized = normalizePetMood(mood);
  if (normalized === "neutral") {
    return { state: "idle", fallback: true, reason: "neutral" };
  }
  const entries = EMOTION_STATE_WEIGHTS[normalized] ?? [];
  if (entries.length === 0) {
    return { state: "idle", fallback: true, reason: "no-weights" };
  }

  // 1) 过滤当前角色没有帧的 state；全空 → 默认待机 idle。
  const hasFrames = context.hasFrames;
  let available = entries.filter((entry) => (hasFrames ? hasFrames(entry.state) !== false : true));
  if (available.length === 0) {
    return { state: "idle", fallback: true, reason: "no-frames" };
  }

  // 2) 最近播放过的状态优先让位（同族内换），若全部都在 recent 里则保留候选。
  const recent = new Set(context.recentStates ?? []);
  if (recent.size > 0) {
    const fresh = available.filter((entry) => !recent.has(entry.state));
    if (fresh.length > 0) available = fresh;
  }

  // 3) 场景偏好（仅当该状态属于此情绪的候选表且当前角色有帧时才生效）。
  if (context.preferredState) {
    const preferred = available.find((entry) => entry.state === context.preferredState);
    if (preferred) {
      return { state: preferred.state, fallback: false, reason: "preferred" };
    }
  }

  // 4) moodWeight × min(2, vitalsWeight) 取最大；同分按权重表顺序，完全确定性。
  const vitalsMap = resolveVitalsWeights(context);
  let best = available[0];
  let bestEffective = -1;
  for (const entry of available) {
    const multiplier = vitalsMap ? vitalsMultiplier(vitalsMap[entry.state]) : 1;
    const effective = entry.weight * multiplier;
    if (effective > bestEffective + 1e-12) {
      bestEffective = effective;
      best = entry;
    }
  }
  return { state: best.state, fallback: false, reason: "weighted" };
}

/**
 * 选状态（确定性纯函数）：
 * hasFrames 过滤 → recent 同族轮换 → preferred（可选）→
 * moodWeight × min(2, vitalsWeight) 取最大 → 无候选/neutral/非法一律回落 idle。
 */
export function pickStateForMood(mood: PetMood, context: PickStateContext = {}): PetState {
  return pickStateDetail(mood, context).state;
}

// ---------------------------------------------------------------------------
// 4. T-67 表情包映射（sticker id → PetMood）与 T-60 原生 state hints 兼容
// ---------------------------------------------------------------------------

/** 现有 12 个聊天表情 id 的默认情绪映射；T-67 插件可用 overrides 扩展新 id。 */
export const STICKER_MOOD_MAP: Readonly<Record<string, PetMood>> = {
  happy: "happy",
  celebrate: "happy",
  love: "happy",
  pet: "comfort",
  play: "playful",
  sleeping: "calm",
  eating: "happy",
  chin: "comfort",
  peek: "calm",
  cry: "sad",
  angry: "angry",
  relax: "calm",
};

export type StickerMoodOptions = {
  /** `peek` 默认归 calm；玩闹场景可显式选 playful（预研允许二选一）。 */
  peek?: "calm" | "playful";
  /** T-67 插件 stickerMap 的显式覆盖，优先级最高。 */
  overrides?: Readonly<Record<string, PetMood>>;
};

/**
 * `<sticker:id>` / T-67 插件表情 id → PetMood。
 * 未知 id 一律返回 `neutral`（不猜、不抛错）；插件新增 id 通过 overrides 接入，
 * 不必改主程序映射表。
 */
export function stickerIdToMood(id: string, options: StickerMoodOptions = {}): PetMood {
  if (typeof id !== "string") return "neutral";
  const key = id.trim().toLowerCase();
  if (!key) return "neutral";
  const overrides = options.overrides;
  if (overrides) {
    const overrideKey = Object.keys(overrides).find((candidate) => candidate.toLowerCase() === key);
    if (overrideKey !== undefined) return normalizePetMood(overrides[overrideKey]);
  }
  if (key === "peek" && options.peek === "playful") return "playful";
  return STICKER_MOOD_MAP[key] ?? "neutral";
}

/** 标准 PetState（24 个）+ 原生侧既有 `resting`（T-60 Select/state_to_action 均认）。 */
export const NATIVE_PET_STATES = [...PET_STATES, "resting"] as const;
export type NativePetState = (typeof NATIVE_PET_STATES)[number];

export function isNativePetState(value: unknown): value is NativePetState {
  return (
    typeof value === "string"
    && (NATIVE_PET_STATES as readonly string[]).includes(value)
  );
}

export const NATIVE_FRAME_HINT_LIMIT = 8;
export const NATIVE_STATE_HINT_MAX_TTL_MS = 60_000;

/**
 * 过滤原生 `frameHints`：只接受 `assets/pets/...`（可带前导 `/`）下的静态帧路径，
 * 拒绝目录穿越 / 协议 / 控制字符 / 查询串；去重并截断到最多 8 张。
 */
export function normalizeNativeFrameHints(
  frames: readonly string[] | undefined | null,
): string[] {
  if (!Array.isArray(frames)) return [];
  const picked: string[] = [];
  for (const raw of frames) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 240) continue;
    if (/[\u0000-\u001f\u007f\\?#:*"<>|]/.test(trimmed) || trimmed.includes("..") || trimmed.includes("://")) {
      continue;
    }
    const relative = trimmed.replace(/^\/+/, "");
    if (!relative.startsWith("assets/pets/")) continue;
    if (picked.includes(relative)) continue;
    picked.push(relative);
    if (picked.length >= NATIVE_FRAME_HINT_LIMIT) break;
  }
  return picked;
}

export type NativePetStateHintInput = {
  state: string;
  mood?: string | null;
  frameHints?: readonly string[] | null;
  ttlMs?: number | null;
};

/**
 * T-60 原生 `report_native_pet_state` 的 additive 扩展载荷：
 * `mood? / frameHints? / ttlMs?` 全部可选；未知 state 回 idle，非法 mood 归一 neutral，
 * 非法 frameHints 丢弃，ttlMs 只保留合法正值并上限 60s。旧调用 `{state}` 不变。
 */
export type NativePetStateHint = {
  state: NativePetState;
  mood?: PetMood;
  frameHints?: string[];
  ttlMs?: number;
};

export function buildNativePetStateHint(input: NativePetStateHintInput): NativePetStateHint {
  const hint: NativePetStateHint = {
    state: isNativePetState(input.state) ? input.state : "idle",
  };
  if (input.mood !== undefined && input.mood !== null) {
    hint.mood = normalizePetMood(input.mood);
  }
  const frames = normalizeNativeFrameHints(input.frameHints);
  if (frames.length > 0) hint.frameHints = frames;
  if (typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs > 0) {
    hint.ttlMs = Math.min(Math.round(input.ttlMs), NATIVE_STATE_HINT_MAX_TTL_MS);
  }
  return hint;
}

/** PetMood → 双狗同框情绪。duo 没有 angry 情绪帧：返回 null 走单角色 angry 回退，不拿 scared 充数。 */
export function moodToDuoEmotion(mood: PetMood): DuoEmotion | null {
  const normalized = normalizePetMood(mood);
  if (
    normalized === "happy"
    || normalized === "playful"
    || normalized === "calm"
    || normalized === "comfort"
    || normalized === "sad"
    || normalized === "scared"
  ) {
    return normalized;
  }
  return null;
}
