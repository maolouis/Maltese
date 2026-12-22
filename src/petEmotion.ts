// T-62 S1：桌宠统一情绪内核（纯函数，无 React / DOM / Tauri 依赖，Node 可直接单测）。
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

type StatePickDetail = {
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

function pickStateDetail(mood: PetMood, context: PickStateContext = {}): StatePickDetail {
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

// ---------------------------------------------------------------------------
// 5. 确定性情绪匹配器（inferPetMood）
// ---------------------------------------------------------------------------

export type EmotionSource = "video" | "chat" | "todo" | "notification" | "activity" | "manual";

export type EmotionSignal = {
  source: EmotionSource;
  /** 标题 / 正文；与 title 同时出现时作为低权补充文本。 */
  text?: string;
  /** 视频标题（权重 1.0）；缺省时由 text 充当主文本。 */
  title?: string;
  /** 视频简介（权重 0.5）。 */
  description?: string;
  /** 视频标签：首个 0.8，其余 0.3。 */
  tags?: readonly string[];
  /** 视频分区 / 活动类别。 */
  category?: string;
  /** 用户口味 / 口碑标签；blocked/filtered 等强负向直接 neutral。 */
  interests?: readonly string[];
  /** 0..1 完播 / 点赞 / 收藏等互动强度。 */
  engagement?: number;
  at?: number;
};

export type EmotionDecision = {
  mood: PetMood;
  confidence: number;
  reason: string;
  matched: string[];
};

type MoodKeyword = { term: string; weight: number };

function keywords(entries: ReadonlyArray<readonly [string, number]>): readonly MoodKeyword[] {
  return entries.map(([term, weight]) => ({ term: term.toLowerCase(), weight }));
}

const STRONG = 1;
const MEDIUM = 0.8;

/** 关键词词典（中英混合；标题 / 主文本命中按强度权重计分）。 */
export const PET_MOOD_KEYWORDS: Readonly<Record<AnnotatablePetMood, readonly MoodKeyword[]>> = {
  happy: keywords([
    ["搞笑", STRONG], ["爆笑", STRONG], ["笑死", STRONG], ["沙雕", STRONG], ["鬼畜", STRONG],
    ["萌宠", STRONG], ["美食", STRONG], ["吃播", STRONG], ["探店", STRONG], ["太好吃", STRONG],
    ["好吃", STRONG], ["庆祝", STRONG], ["恭喜", STRONG], ["好耶", STRONG], ["哈哈", STRONG],
    ["哈哈哈", STRONG], ["快乐", STRONG], ["开心", STRONG], ["欢笑", STRONG], ["喜剧", STRONG],
    ["喜讯", STRONG], ["完成", STRONG], ["成功", STRONG], ["太棒", STRONG], ["真棒", STRONG],
    ["可爱", STRONG], ["萌化了", STRONG],
    ["funny", STRONG], ["comedy", STRONG], ["hilarious", STRONG], ["meme", STRONG], ["laugh", STRONG],
    ["cute", STRONG], ["puppy", STRONG], ["kitten", STRONG], ["food", STRONG], ["delicious", STRONG],
    ["mukbang", STRONG], ["celebration", STRONG], ["congrats", STRONG], ["congratulations", STRONG],
    ["happy", STRONG], ["joyful", STRONG], ["wholesome", STRONG], ["smile", STRONG],
    ["萌", MEDIUM], ["宠物", MEDIUM], ["猫咪", MEDIUM], ["猫猫", MEDIUM], ["小狗", MEDIUM],
    ["狗狗", MEDIUM], ["汪星人", MEDIUM], ["喵星人", MEDIUM], ["做饭", MEDIUM], ["烹饪", MEDIUM],
    ["甜品", MEDIUM], ["蛋糕", MEDIUM], ["奶茶", MEDIUM], ["零食", MEDIUM], ["烧烤", MEDIUM],
    ["火锅", MEDIUM], ["综艺", MEDIUM], ["娱乐", MEDIUM], ["欢乐", MEDIUM], ["高兴", MEDIUM],
    ["愉快", MEDIUM], ["惊喜", MEDIUM], ["食谱", MEDIUM], ["菜谱", MEDIUM],
    ["cooking", MEDIUM], ["recipe", MEDIUM], ["dessert", MEDIUM], ["snack", MEDIUM], ["pet", MEDIUM],
    ["cat", MEDIUM], ["dog", MEDIUM], ["pets", MEDIUM], ["cats", MEDIUM], ["dogs", MEDIUM],
    ["joy", MEDIUM], ["fun", MEDIUM], ["blessing", MEDIUM],
  ]),
  playful: keywords([
    ["游戏", STRONG], ["游戏实况", STRONG], ["实况", STRONG], ["通关", STRONG], ["开黑", STRONG],
    ["整活", STRONG], ["挑战", STRONG], ["运动", STRONG], ["健身", STRONG], ["球赛", STRONG],
    ["比赛", STRONG], ["跑酷", STRONG], ["滑板", STRONG], ["骑行", STRONG], ["篮球", STRONG],
    ["足球", STRONG], ["羽毛球", STRONG], ["乒乓球", STRONG], ["电竞", STRONG], ["竞技", STRONG],
    ["闯关", STRONG], ["桌游", STRONG], ["舞蹈", STRONG], ["街舞", STRONG], ["玩闹", STRONG],
    ["game", STRONG], ["gaming", STRONG], ["gameplay", STRONG], ["playthrough", STRONG],
    ["speedrun", STRONG], ["prank", STRONG], ["challenge", STRONG], ["sports", STRONG],
    ["workout", STRONG], ["fitness", STRONG], ["football", STRONG], ["basketball", STRONG],
    ["soccer", STRONG], ["skateboarding", STRONG], ["cycling", STRONG], ["dance", STRONG],
    ["playful", STRONG], ["parkour", STRONG],
    ["攻略", MEDIUM], ["对战", MEDIUM], ["手游", MEDIUM], ["单机", MEDIUM], ["赛车", MEDIUM],
    ["攀岩", MEDIUM], ["露营", MEDIUM], ["徒步", MEDIUM], ["游泳", MEDIUM], ["跳绳", MEDIUM],
    ["玩具", MEDIUM], ["玩法", MEDIUM], ["试玩", MEDIUM], ["开箱", MEDIUM], ["趣味", MEDIUM],
    ["互动", MEDIUM],
    ["walkthrough", MEDIUM], ["play", MEDIUM], ["trick", MEDIUM], ["adventure", MEDIUM],
  ]),
  calm: keywords([
    ["教程", STRONG], ["知识", STRONG], ["科普", STRONG], ["学习", STRONG], ["干货", STRONG],
    ["讲解", STRONG], ["风景", STRONG], ["航拍", STRONG], ["大自然", STRONG], ["白噪音", STRONG],
    ["asmr", STRONG], ["冥想", STRONG], ["助眠", STRONG], ["读书", STRONG], ["阅读", STRONG],
    ["纪录片", STRONG], ["音乐", STRONG], ["钢琴", STRONG], ["轻音乐", STRONG], ["编程", STRONG],
    ["代码", STRONG], ["考研", STRONG], ["笔记", STRONG], ["时间管理", STRONG], ["效率", STRONG],
    ["软件", STRONG], ["工具", STRONG], ["测评", STRONG], ["评测", STRONG], ["原理", STRONG],
    ["入门", STRONG], ["晚安", STRONG], ["困了", STRONG], ["好困", STRONG], ["睡觉", STRONG],
    ["休息", STRONG], ["累了", STRONG], ["好累", STRONG], ["失眠", STRONG],
    ["tutorial", STRONG], ["guide", STRONG], ["knowledge", STRONG], ["science", STRONG],
    ["tech", STRONG], ["technology", STRONG], ["documentary", STRONG], ["landscape", STRONG],
    ["nature", STRONG], ["relaxing", STRONG], ["meditation", STRONG], ["sleep", STRONG],
    ["music", STRONG], ["piano", STRONG], ["reading", STRONG], ["study", STRONG],
    ["lecture", STRONG], ["course", STRONG], ["programming", STRONG], ["coding", STRONG],
    ["review", STRONG], ["how to", STRONG], ["calm", STRONG], ["peaceful", STRONG],
    ["quiet", STRONG], ["good night", STRONG], ["sleepy", STRONG], ["tired", STRONG],
    ["lofi", STRONG], ["lo-fi", STRONG], ["instrumental", STRONG],
    ["教学", MEDIUM], ["课堂", MEDIUM], ["数码", MEDIUM], ["科技", MEDIUM], ["自然", MEDIUM],
    ["海浪", MEDIUM], ["雨声", MEDIUM], ["森林", MEDIUM], ["星空", MEDIUM], ["日落", MEDIUM],
    ["海边", MEDIUM], ["慢生活", MEDIUM], ["安静", MEDIUM], ["放松", MEDIUM], ["发呆", MEDIUM],
    ["专注", MEDIUM], ["思考", MEDIUM], ["复盘", MEDIUM], ["拆解", MEDIUM], ["分析", MEDIUM],
    ["方法论", MEDIUM], ["整理", MEDIUM], ["excel", MEDIUM], ["ppt", MEDIUM], ["相机", MEDIUM],
    ["风光", MEDIUM], ["夜空", MEDIUM], ["清晨", MEDIUM], ["雨景", MEDIUM], ["雪景", MEDIUM],
    ["街景", MEDIUM], ["城市漫步", MEDIUM], ["散步", MEDIUM], ["咖啡", MEDIUM], ["书单", MEDIUM],
    ["书评", MEDIUM], ["影评", MEDIUM], ["读书笔记", MEDIUM],
    ["learn", MEDIUM], ["explain", MEDIUM], ["analysis", MEDIUM], ["workspace", MEDIUM],
    ["productivity", MEDIUM], ["focus", MEDIUM], ["ambient", MEDIUM],
  ]),
  comfort: keywords([
    ["陪伴", STRONG], ["安慰", STRONG], ["治愈", STRONG], ["暖心", STRONG], ["温柔", STRONG],
    ["抱抱", STRONG], ["摸摸头", STRONG], ["别难过", STRONG], ["别哭", STRONG], ["别怕", STRONG],
    ["别担心", STRONG], ["不要哭", STRONG], ["别生气", STRONG], ["别着急", STRONG], ["别慌", STRONG],
    ["不要难过", STRONG], ["不要太难过", STRONG], ["别伤心", STRONG], ["都会过去", STRONG],
    ["都会好的", STRONG],
    ["没关系", STRONG], ["没事", STRONG], ["我在", STRONG], ["我在呢", STRONG], ["陪你", STRONG],
    ["陪着你", STRONG], ["陪着", STRONG], ["有你在", STRONG], ["鼓励", STRONG], ["加油", STRONG],
    ["辛苦啦", STRONG], ["辛苦了", STRONG], ["慢慢来", STRONG], ["会好的", STRONG], ["情感", STRONG],
    ["心事", STRONG],
    ["comfort", STRONG], ["comforting", STRONG], ["accompany", STRONG], ["companionship", STRONG],
    ["hug", STRONG], ["healing", STRONG], ["warm", STRONG], ["gentle", STRONG], ["don't cry", STRONG],
    ["dont cry", STRONG], ["it's okay", STRONG], ["its okay", STRONG], ["i'm here", STRONG],
    ["im here", STRONG], ["cheer up", STRONG], ["take care", STRONG], ["encourage", STRONG],
    ["support", STRONG], ["together", STRONG],
    ["陪伴感", MEDIUM], ["治愈系", MEDIUM], ["安抚", MEDIUM], ["倾听", MEDIUM], ["聊聊", MEDIUM],
    ["倾诉", MEDIUM], ["树洞", MEDIUM], ["情绪", MEDIUM], ["压力", MEDIUM], ["焦虑", MEDIUM],
    ["崩溃", MEDIUM], ["疲惫", MEDIUM], ["摸摸", MEDIUM], ["贴贴", MEDIUM], ["拍拍", MEDIUM],
    ["守候", MEDIUM], ["默默", MEDIUM], ["关心", MEDIUM], ["照顾", MEDIUM], ["想你", MEDIUM],
    ["爱你", MEDIUM], ["心疼", MEDIUM], ["理解", MEDIUM], ["包容", MEDIUM], ["谢谢", MEDIUM],
    ["感谢", MEDIUM], ["cuddle", MEDIUM], ["soothe", MEDIUM], ["reassure", MEDIUM],
    ["listen", MEDIUM], ["talk", MEDIUM], ["kind", MEDIUM], ["soft", MEDIUM], ["tender", MEDIUM],
    ["thank you", MEDIUM], ["thanks", MEDIUM],
  ]),
  sad: keywords([
    ["悲伤", STRONG], ["难过", STRONG], ["伤心", STRONG], ["哭了", STRONG], ["泪目", STRONG],
    ["感人", STRONG], ["催泪", STRONG], ["离别", STRONG], ["遗憾", STRONG], ["失去", STRONG],
    ["心碎", STRONG], ["孤独", STRONG], ["委屈", STRONG], ["破防", STRONG], ["泪崩", STRONG],
    ["悲剧", STRONG], ["抑郁", STRONG], ["不开心", STRONG], ["难受", STRONG], ["痛苦", STRONG],
    ["伤感", STRONG], ["失落", STRONG], ["心酸", STRONG], ["告别", STRONG], ["分手", STRONG],
    ["怀念", STRONG], ["可惜", STRONG], ["可怜", STRONG], ["绝望", STRONG], ["无助", STRONG],
    ["sad", STRONG], ["crying", STRONG], ["tears", STRONG], ["tearful", STRONG],
    ["heartbroken", STRONG], ["heartbreak", STRONG], ["tragedy", STRONG], ["tragic", STRONG],
    ["touching", STRONG], ["emotional", STRONG], ["goodbye", STRONG], ["farewell", STRONG],
    ["lonely", STRONG], ["regret", STRONG], ["depressed", STRONG], ["grief", STRONG],
    ["sorrow", STRONG], ["miss you", STRONG], ["devastated", STRONG], ["hopeless", STRONG],
    ["想哭", MEDIUM], ["眼眶", MEDIUM], ["哽咽", MEDIUM], ["回忆", MEDIUM], ["往事", MEDIUM],
    ["离开", MEDIUM], ["走了", MEDIUM], ["病逝", MEDIUM], ["去世", MEDIUM], ["悼念", MEDIUM],
    ["失业", MEDIUM], ["失恋", MEDIUM], ["落榜", MEDIUM], ["失败", MEDIUM], ["低落", MEDIUM],
    ["心累", MEDIUM], ["寒心", MEDIUM], ["心寒", MEDIUM], ["不舍", MEDIUM], ["想念", MEDIUM],
    ["cry", MEDIUM], ["lost", MEDIUM], ["loss", MEDIUM], ["miss", MEDIUM], ["alone", MEDIUM],
    ["hurt", MEDIUM], ["pain", MEDIUM], ["suffer", MEDIUM], ["melancholy", MEDIUM],
    ["upset", MEDIUM],
  ]),
  scared: keywords([
    ["恐怖", STRONG], ["惊悚", STRONG], ["害怕", STRONG], ["吓人", STRONG], ["恐惧", STRONG],
    ["鬼片", STRONG], ["灵异", STRONG], ["惊魂", STRONG], ["诡异", STRONG], ["闹鬼", STRONG],
    ["丧尸", STRONG], ["怪物", STRONG], ["灾难", STRONG], ["危险", STRONG], ["紧张", STRONG],
    ["高能预警", STRONG], ["细思极恐", STRONG], ["冲突", STRONG], ["吵架", STRONG], ["打架", STRONG],
    ["争执", STRONG], ["尖叫", STRONG], ["噩梦", STRONG], ["阴影", STRONG], ["吓死", STRONG],
    ["毛骨悚然", STRONG],
    ["horror", STRONG], ["scary", STRONG], ["terrifying", STRONG], ["terrified", STRONG],
    ["creepy", STRONG], ["ghost", STRONG], ["haunted", STRONG], ["nightmare", STRONG],
    ["panic", STRONG], ["danger", STRONG], ["dangerous", STRONG], ["conflict", STRONG],
    ["scream", STRONG], ["thriller", STRONG], ["eerie", STRONG], ["spooky", STRONG],
    ["frightening", STRONG], ["terrify", STRONG], ["scare", STRONG],
    ["悬疑", MEDIUM], ["惊险", MEDIUM], ["可怕", MEDIUM], ["惊恐", MEDIUM], ["冷汗", MEDIUM],
    ["发抖", MEDIUM], ["阴森", MEDIUM], ["恐怖片", MEDIUM], ["鬼故事", MEDIUM], ["危机", MEDIUM],
    ["威胁", MEDIUM], ["对峙", MEDIUM], ["争吵", MEDIUM], ["吵起来", MEDIUM], ["吓到", MEDIUM],
    ["吓得", MEDIUM], ["不安", MEDIUM], ["忐忑", MEDIUM], ["心惊", MEDIUM], ["心惊胆战", MEDIUM],
    ["命悬一线", MEDIUM],
    ["tense", MEDIUM], ["suspense", MEDIUM], ["suspenseful", MEDIUM], ["alarm", MEDIUM],
    ["afraid", MEDIUM], ["fear", MEDIUM], ["horrifying", MEDIUM], ["chilling", MEDIUM],
    ["dread", MEDIUM],
  ]),
  angry: keywords([
    ["生气", STRONG], ["愤怒", STRONG], ["气死了", STRONG], ["气炸", STRONG], ["恼火", STRONG],
    ["气愤", STRONG], ["吐槽", STRONG], ["不公", STRONG], ["不公平", STRONG], ["离谱", STRONG],
    ["黑幕", STRONG], ["骗局", STRONG], ["欺骗", STRONG], ["欺诈", STRONG], ["霸王条款", STRONG],
    ["踩雷", STRONG], ["避雷", STRONG], ["维权", STRONG], ["谴责", STRONG], ["曝光", STRONG],
    ["奇葩", STRONG], ["抗议", STRONG], ["抵制", STRONG], ["坑人", STRONG], ["黑心", STRONG],
    ["套路", STRONG], ["割韭菜", STRONG], ["差评", STRONG], ["无良", STRONG], ["太过分", STRONG],
    ["气人", STRONG], ["拒绝退款", STRONG], ["虚假宣传", STRONG], ["货不对板", STRONG],
    ["angry", STRONG], ["furious", STRONG], ["outrage", STRONG], ["outrageous", STRONG],
    ["outraged", STRONG], ["unfair", STRONG], ["scam", STRONG], ["scammed", STRONG],
    ["fraud", STRONG], ["rant", STRONG], ["boycott", STRONG], ["protest", STRONG],
    ["ridiculous", STRONG], ["infuriating", STRONG], ["greedy", STRONG], ["exploit", STRONG],
    ["exposed", STRONG], ["disgusting", STRONG], ["worst", STRONG],
    ["不满", MEDIUM], ["抱怨", MEDIUM], ["批评", MEDIUM], ["黑店", MEDIUM], ["过分", MEDIUM],
    ["无语", MEDIUM], ["恶心", MEDIUM], ["欺客", MEDIUM], ["宰客", MEDIUM], ["推诿", MEDIUM],
    ["annoying", MEDIUM], ["mad", MEDIUM], ["rage", MEDIUM], ["hate", MEDIUM],
    ["terrible", MEDIUM], ["bad service", MEDIUM], ["complaint", MEDIUM], ["ripoff", MEDIUM],
    ["cheated", MEDIUM],
  ]),
};

/** 分区 / 类别弱先验；仅在已有至少一个关键词命中时叠加，绝不单独造情绪。 */
export const PET_CATEGORY_PRIORS: Readonly<
  Record<string, Partial<Record<AnnotatablePetMood, number>>>
> = {
  game: { playful: 0.4 },
  游戏: { playful: 0.4 },
  单机游戏: { playful: 0.4 },
  手游: { playful: 0.4 },
  电竞: { playful: 0.4 },
  comedy: { happy: 0.5 },
  搞笑: { happy: 0.5 },
  funny: { happy: 0.5 },
  food: { happy: 0.5 },
  美食: { happy: 0.5 },
  pet: { happy: 0.3, comfort: 0.3 },
  萌宠: { happy: 0.3, comfort: 0.3 },
  动物: { happy: 0.3, comfort: 0.3 },
  animals: { happy: 0.3, comfort: 0.3 },
  knowledge: { calm: 0.3 },
  知识: { calm: 0.3 },
  科普: { calm: 0.3 },
  科技: { calm: 0.3 },
  tech: { calm: 0.3 },
  science: { calm: 0.3 },
  education: { calm: 0.3 },
  教育: { calm: 0.3 },
  教程: { calm: 0.3 },
  music: { calm: 0.2 },
  音乐: { calm: 0.2 },
  sports: { playful: 0.3 },
  体育: { playful: 0.3 },
  运动: { playful: 0.3 },
  // 前台活动 kind 与 inferPetMood 共用同一套类别先验。
  code: { calm: 0.3 },
  document: { calm: 0.3 },
  meeting: { calm: 0.3 },
  browser: { calm: 0.2 },
  design: { playful: 0.3 },
  chat: { happy: 0.2 },
  video: {},
  movie: {},
  影视解说: {},
};

const MOOD_PRIORITY: readonly AnnotatablePetMood[] = [
  "happy",
  "playful",
  "calm",
  "comfort",
  "scared",
  "sad",
  "angry",
];

const MIN_SCORE = 0.6;
const MIN_MARGIN = 0.2;
const MAX_HITS_PER_MOOD = 2;
const EPSILON = 1e-9;

const NEGATIVE_INTERESTS = new Set([
  "blocked",
  "filter",
  "filtered",
  "dislike",
  "mute",
  "muted",
  "屏蔽",
  "不感兴趣",
  "拉黑",
]);

const CN_NEGATION_BEFORE = /(?:不要|不用|别|不|没|勿|莫|非)[太很非常这么那么一点]*$/;
const EN_NEGATION_BEFORE = /(?:^|[^a-z])(?:not|no|never|dont|don't|doesn't|isn't|aren't|without)\s+$/i;
const ASCII_TERM = /^[\x20-\x7E]+$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isNegated(lowerText: string, index: number): boolean {
  const beforeCn = lowerText.slice(Math.max(0, index - 4), index);
  if (CN_NEGATION_BEFORE.test(beforeCn)) return true;
  const beforeEn = lowerText.slice(Math.max(0, index - 20), index);
  return EN_NEGATION_BEFORE.test(beforeEn);
}

function findTermIndex(lowerText: string, term: string, from: number): number {
  if (ASCII_TERM.test(term)) {
    const pattern = new RegExp(
      `(?<![a-z0-9])${escapeRegExp(term)}(?![a-z0-9])`,
      "gi",
    );
    pattern.lastIndex = from;
    const match = pattern.exec(lowerText);
    return match ? match.index : -1;
  }
  return lowerText.indexOf(term, from);
}

function hasNonNegatedTerm(lowerText: string, term: string): boolean {
  let from = 0;
  while (from <= lowerText.length) {
    const index = findTermIndex(lowerText, term, from);
    if (index < 0) return false;
    if (!isNegated(lowerText, index)) return true;
    from = index + Math.max(1, term.length);
  }
  return false;
}

type SignalField = { source: string; text: string; weight: number };

function collectSignalFields(signal: EmotionSignal): SignalField[] {
  const fields: SignalField[] = [];
  const title = typeof signal.title === "string" ? signal.title.trim() : "";
  const text = typeof signal.text === "string" ? signal.text.trim() : "";
  const primary = title || text;
  if (primary) fields.push({ source: title ? "title" : "text", text: primary, weight: 1.0 });
  if (title && text) fields.push({ source: "text", text, weight: 0.5 });
  const description = typeof signal.description === "string" ? signal.description.trim() : "";
  if (description) fields.push({ source: "description", text: description, weight: 0.5 });
  const tags = Array.isArray(signal.tags) ? signal.tags : [];
  for (let index = 0; index < tags.length; index += 1) {
    const raw = tags[index];
    const tag = typeof raw === "string" ? raw.trim() : "";
    if (!tag) continue;
    fields.push({
      source: `tag:${index}`,
      text: tag,
      weight: index === 0 ? 0.8 : 0.3,
    });
  }
  return fields;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function roundConfidence(value: number): number {
  return Math.round(clamp01(value) * 1000) / 1000;
}

type MoodScore = {
  mood: AnnotatablePetMood;
  score: number;
  hits: string[];
  priorKey: string | null;
};

/**
 * 确定性情绪匹配器（纯函数、零随机、零模型调用）：
 * 1. 标题/主文本 1.0、首个标签 0.8、简介/补充文本 0.5、次要标签 0.3 的字段权重 × 词典强度；
 * 2. 每个 mood 最多累计 2 个最强命中词，避免长标题堆词；
 * 3. 有命中时叠加类别先验；无任何命中不造情绪；
 * 4. engagement ≥ 0.6 时对已命中 mood 乘 1.0–1.25；
 * 5. 最高分 ≥ 0.6 且领先第二名 ≥ 0.2 才输出，否则 neutral；
 * 6. 同分排序固定 happy > playful > calm > comfort > scared > sad > angry。
 */
export function inferPetMood(signal: EmotionSignal): EmotionDecision {
  if (!signal || typeof signal !== "object") {
    return { mood: "neutral", confidence: 0, reason: "no-signal", matched: [] };
  }

  // 强负向口碑（屏蔽 / 不感兴趣）直接 neutral。
  const interests = Array.isArray(signal.interests) ? signal.interests : [];
  for (const item of interests) {
    if (typeof item !== "string") continue;
    const key = item.trim().toLowerCase();
    if (NEGATIVE_INTERESTS.has(key)) {
      return {
        mood: "neutral",
        confidence: 0,
        reason: `negative-interest:${key}`,
        matched: [],
      };
    }
  }

  const fields = collectSignalFields(signal).map((field) => ({
    ...field,
    lowerText: field.text.toLowerCase(),
  }));
  const categoryKey = typeof signal.category === "string" ? signal.category.trim().toLowerCase() : "";
  const priors = categoryKey ? PET_CATEGORY_PRIORS[categoryKey] : undefined;
  const engagement = typeof signal.engagement === "number" && Number.isFinite(signal.engagement)
    ? clamp01(signal.engagement)
    : 0;
  const engagementBoost = engagement >= 0.6
    ? 1 + Math.min(1, (engagement - 0.6) / 0.4) * 0.25
    : 1;

  const scored: MoodScore[] = [];
  for (const mood of MOOD_PRIORITY) {
    const hits: Array<{ term: string; score: number; order: number }> = [];
    const dictionary = PET_MOOD_KEYWORDS[mood];
    for (let order = 0; order < dictionary.length; order += 1) {
      const keyword = dictionary[order];
      let bestFieldScore = 0;
      for (const field of fields) {
        if (!field.text) continue;
        if (!hasNonNegatedTerm(field.lowerText, keyword.term)) continue;
        const score = keyword.weight * field.weight;
        if (score > bestFieldScore) bestFieldScore = score;
      }
      if (bestFieldScore > 0) {
        hits.push({ term: keyword.term, score: bestFieldScore, order });
      }
    }
    if (hits.length === 0) continue;
    // 同字段内长词已命中时不再重复累计其子串（如「治愈系」不叠加「治愈」、「萌宠」不叠加「萌」）。
    hits.sort((a, b) => (b.score - a.score) || (a.order - b.order));
    const deduped: typeof hits = [];
    for (const hit of hits) {
      const overlaps = deduped.some(
        (kept) => kept.term.includes(hit.term) || hit.term.includes(kept.term),
      );
      if (!overlaps) deduped.push(hit);
    }
    const topHits = deduped.slice(0, MAX_HITS_PER_MOOD);
    const keywordScore = topHits.reduce((sum, hit) => sum + hit.score, 0);
    const priorScore = priors?.[mood] ?? 0;
    const total = (keywordScore + priorScore) * engagementBoost;
    if (total <= 0) continue;
    scored.push({
      mood,
      score: total,
      hits: topHits.map((hit) => hit.term),
      priorKey: priorScore > 0 ? categoryKey : null,
    });
  }

  if (scored.length === 0) {
    return { mood: "neutral", confidence: 0, reason: "no-signal", matched: [] };
  }

  scored.sort((a, b) => (b.score - a.score) || (MOOD_PRIORITY.indexOf(a.mood) - MOOD_PRIORITY.indexOf(b.mood)));
  const top = scored[0];
  const second = scored[1]?.score ?? 0;

  if (top.score + EPSILON < MIN_SCORE) {
    return { mood: "neutral", confidence: 0, reason: "low-confidence", matched: [] };
  }
  if (top.score - second + EPSILON < MIN_MARGIN) {
    return { mood: "neutral", confidence: 0, reason: "low-margin", matched: [] };
  }

  const matched = [...top.hits];
  if (top.priorKey) matched.push(`category:${top.priorKey}`);
  const reasonParts = [`keywords:${top.hits.join("+")}`];
  if (top.priorKey) reasonParts.push(`category:${top.priorKey}`);
  if (engagementBoost > 1) reasonParts.push(`engagement:${engagementBoost.toFixed(3)}`);

  return {
    mood: top.mood,
    confidence: roundConfidence(top.score / 1.5),
    reason: reasonParts.join(";"),
    matched,
  };
}

// ---------------------------------------------------------------------------
// 6. 活动类别 → 情绪（与上面的类别先验同口径）
// ---------------------------------------------------------------------------

export const ACTIVITY_KIND_MOODS: Readonly<Record<string, PetMood>> = {
  code: "calm",
  document: "calm",
  meeting: "calm",
  chat: "happy",
  browser: "calm",
  design: "playful",
  game: "playful",
  // 视频不再固定 relax：交给 S3 的视频内容信号；当前 neutral 保持默认 idle。
  video: "neutral",
};

export function activityKindToMood(kind: string | undefined | null): PetMood {
  if (typeof kind !== "string") return "neutral";
  const key = kind.trim().toLowerCase();
  if (!key) return "neutral";
  return ACTIVITY_KIND_MOODS[key] ?? "neutral";
}

/** 活动类别 → 默认 state；未知 / video / 无帧回落返回 null（不覆盖当前状态）。 */
export function activityKindToState(
  kind: string | undefined | null,
  context: PickStateContext = {},
): PetState | null {
  const mood = activityKindToMood(kind);
  if (mood === "neutral") return null;
  const picked = pickStateDetail(mood, context);
  if (picked.fallback) return null;
  return picked.state;
}

// ---------------------------------------------------------------------------
// 7. 场景映射：聊天 / 待办 / 消息提醒 / 前台活动
// ---------------------------------------------------------------------------

const NOTIFICATION_URGENT_TERMS = [
  "验证码",
  "风险",
  "失败",
  "逾期",
  "异常",
  "警告",
  "紧急",
  "安全",
  "冻结",
  "扣款",
  "到期",
  "欠费",
  "停机",
  "verification code",
  "urgent",
  "risk",
  "failed",
  "overdue",
  "security alert",
];

export type SceneMoodInput = {
  scene: PetEmotionScene;
  text?: string;
  title?: string;
  tags?: readonly string[];
  category?: string;
  /** 聊天模型已经返回的旧情绪标签（优先于文本推断）。 */
  emotion?: PetEmotion;
  hasFrames?: (state: PetState) => boolean;
  vitals?: MoodVitals;
  vitalsWeights?: Readonly<Record<string, number>>;
  recentStates?: readonly PetState[];
};

export type SceneMoodDecision = EmotionDecision & {
  scene: PetEmotionScene;
  emotion: PetEmotion;
  state: PetState;
  stateFallback: boolean;
};

function firstUrgentTerm(title: string, text: string): string | null {
  const combined = `${title}\n${text}`.toLowerCase();
  if (!combined.trim()) return null;
  for (const term of NOTIFICATION_URGENT_TERMS) {
    if (combined.includes(term)) return term;
  }
  return null;
}

function sceneDecision(
  scene: PetEmotionScene,
  mood: PetMood,
  confidence: number,
  reason: string,
  matched: string[],
  options: {
    emotion?: PetEmotion;
    context?: PickStateContext;
    kind?: string;
    text?: string;
    preferredState?: PetState;
  } = {},
): SceneMoodDecision {
  const context: PickStateContext = options.preferredState
    ? { ...(options.context ?? {}), preferredState: options.preferredState }
    : (options.context ?? {});
  const picked = pickStateDetail(mood, context);
  const emotion = options.emotion
    ?? moodToPetEmotion(mood, { scene, kind: options.kind, text: options.text });
  return {
    mood,
    confidence: roundConfidence(confidence),
    reason,
    matched,
    scene,
    emotion,
    state: picked.state,
    stateFallback: picked.fallback,
  };
}

/**
 * 场景级统一决策（S2）：
 * - chat：模型标签优先，否则 inferPetMood；无情绪词 → neutral（emotion 按旧 kind 兜底）；
 * - todo-start → comfort（鼓励）；todo-reminder → calm（专注）；todo-complete → happy（庆祝）；
 * - notification：默认 calm → curious/peek；摘要含验证码/风险/失败/逾期等紧急词 → comfort 低强度；
 * - activity：按活动 kind 走 mood→state（video / 未知 → neutral 回落 idle，不覆盖），
 *   互动情绪优先跟随当前台词文本。
 */
export function resolveSceneMood(input: SceneMoodInput): SceneMoodDecision {
  const context: PickStateContext = {
    hasFrames: input.hasFrames,
    vitals: input.vitals,
    vitalsWeights: input.vitalsWeights,
    recentStates: input.recentStates,
  };
  const text = input.text ?? input.title ?? "";
  const title = input.title ?? input.text ?? "";

  switch (input.scene) {
    case "todo-start":
      return sceneDecision("todo-start", "comfort", 1, "scene:todo-start", ["todo-start"], {
        emotion: "encourage",
        context,
      });
    case "todo-reminder":
      return sceneDecision("todo-reminder", "calm", 1, "scene:todo-reminder", ["todo-reminder"], {
        emotion: "listen",
        context,
      });
    case "todo-complete":
      return sceneDecision("todo-complete", "happy", 1, "scene:todo-complete", ["todo-complete"], {
        emotion: "celebrate",
        context,
      });
    case "notification": {
      const urgent = firstUrgentTerm(title, text);
      if (urgent) {
        return sceneDecision(
          "notification",
          "comfort",
          0.9,
          `scene:notification-urgent:${urgent}`,
          [urgent],
          { emotion: "comfort", context },
        );
      }
      return sceneDecision("notification", "calm", 0.75, "scene:notification", ["notification"], {
        emotion: "curious",
        context,
        preferredState: "peek",
      });
    }
    case "chat": {
      if (input.emotion) {
        const mood = petEmotionToMood(input.emotion);
        const fallbackReason = mood === "neutral" ? `emotion-unmapped:${input.emotion}` : `model-emotion:${input.emotion}`;
        return sceneDecision("chat", mood, 1, fallbackReason, [input.emotion], {
          emotion: input.emotion,
          context,
          kind: input.category,
          text,
        });
      }
      const decision = inferPetMood({
        source: "chat",
        text,
        tags: input.tags,
        category: input.category,
      });
      return sceneDecision("chat", decision.mood, decision.confidence, decision.reason, decision.matched, {
        context,
        kind: input.category,
        text,
      });
    }
    case "activity": {
      const kindMood = activityKindToMood(input.category);
      if (kindMood === "neutral") {
        return sceneDecision("activity", "neutral", 0, "activity:neutral", [], {
          emotion: moodToPetEmotion("neutral", { scene: "activity", kind: input.category, text }),
          context,
        });
      }
      const textDecision = inferPetMood({
        source: "activity",
        text,
        tags: input.tags,
        category: input.category,
      });
      const emotionMood = textDecision.mood !== "neutral" ? textDecision.mood : kindMood;
      const emotion = moodToPetEmotion(emotionMood, {
        scene: "activity",
        kind: input.category,
        text,
      });
      return sceneDecision(
        "activity",
        kindMood,
        0.7,
        `activity:${(input.category ?? "").trim().toLowerCase()}`,
        [input.category ?? "activity"],
        { emotion, context },
      );
    }
    default:
      return sceneDecision(input.scene, "neutral", 0, "no-signal", [], { context });
  }
}