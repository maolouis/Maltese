import type { PetCharacterId } from "./petCharacters";
import {
  moodToPetEmotion,
  resolveSceneMood,
  type PetEmotion,
  type PetEmotionScene,
  type PetMood,
  type SceneMoodInput,
} from "./petEmotion.ts";

export type { PetEmotion } from "./petEmotion.ts";
export { moodToPetEmotion, petEmotionToMood } from "./petEmotion.ts";

export type PetInteractionKind =
  | "single-hop"
  | "kick-ball"
  | "duo-wave"
  | "comfort"
  | "clone-wave"
  | "celebrate";

export type PetInteractionSession = {
  id: string;
  kind: PetInteractionKind;
  emotion: PetEmotion;
  primary: PetCharacterId;
  secondary: PetCharacterId;
  startedAt: number;
  durationMs: number;
};

export type ParsedPetReply = {
  text: string;
  emotion?: PetEmotion;
  interaction?: PetInteractionKind;
};

const EMOTION_ALIASES: Record<string, PetEmotion> = {
  开心: "happy",
  高兴: "happy",
  安心: "comfort",
  陪伴: "comfort",
  安慰: "comfort",
  鼓励: "encourage",
  加油: "encourage",
  好奇: "curious",
  惊讶: "surprised",
  惊喜: "surprised",
  困倦: "sleepy",
  期待: "curious",
  庆祝: "celebrate",
  倾听: "listen",
  安静: "listen",
};

const INTERACTION_ALIASES: Record<string, PetInteractionKind> = {
  踢球: "kick-ball",
  追球: "kick-ball",
  玩球: "kick-ball",
  招手: "duo-wave",
  挥手: "duo-wave",
  陪伴: "comfort",
  安慰: "comfort",
  分身: "clone-wave",
  复制: "clone-wave",
  庆祝: "celebrate",
  跳舞: "celebrate",
};

function aliasOf(value: string, aliases: Record<string, string>): string | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (aliases[normalized]) return aliases[normalized];
  const key = Object.keys(aliases).find((candidate) => normalized.includes(candidate));
  return key ? aliases[key] : undefined;
}

/**
 * 解析模型可选的情绪标记，并把标记从用户可见正文中移除。
 * 普通纯文本回复仍然完全兼容。
 */
export function parsePetReply(raw: string): ParsedPetReply {
  let text = raw.trim();
  const emotionMatch = text.match(/\[情绪\s*[:：]\s*([^\]]+)\]/i);
  const interactionMatch = text.match(/\[互动\s*[:：]\s*([^\]]+)\]/i);
  const emotion = emotionMatch
    ? (aliasOf(emotionMatch[1], EMOTION_ALIASES) as PetEmotion | undefined)
    : undefined;
  const interaction = interactionMatch
    ? (aliasOf(interactionMatch[1], INTERACTION_ALIASES) as PetInteractionKind | undefined)
    : undefined;
  text = text
    .replace(/\[情绪\s*[:：]\s*[^\]]+\]/gi, "")
    .replace(/\[互动\s*[:：]\s*[^\]]+\]/gi, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return { text, emotion, interaction };
}

/**
 * T-62 S2：旧的文本情绪推断保留导出，内部改为统一情绪内核（inferPetMood）的薄封装，
 * 避免聊天 / 活动 / 待办各自维护一套正则。
 */
export function inferPetEmotion(text: string, kind: string): PetEmotion {
  return resolveSceneMood({ scene: "chat", text, category: kind }).emotion;
}

export type MoodInteraction = {
  kind: PetInteractionKind;
  emotion: PetEmotion;
};

export type MoodInteractionOptions = {
  scene?: PetEmotionScene;
  kind?: string;
  text?: string;
  emotion?: PetEmotion;
};

/**
 * T-62 S2：mood → 互动动画入参。保留 todo-start 旧动画（靠近陪伴 comfort +
 * encourage 情绪）与 notification 的 curious/duo-wave 语义，不破坏现有互动表现。
 */
export function interactionForMood(
  mood: PetMood,
  options: MoodInteractionOptions = {},
): MoodInteraction {
  const emotion = options.emotion
    ?? moodToPetEmotion(mood, { scene: options.scene, kind: options.kind, text: options.text });
  if (options.scene === "todo-start") return { kind: "comfort", emotion: "encourage" };
  if (options.scene === "todo-reminder") return { kind: "comfort", emotion: "listen" };
  return { kind: interactionFromEmotion(emotion), emotion };
}

/** T-62 S2/S3：场景内容 → PetMood → 互动，统一入口，App 只保留薄回调。 */
export function performSceneInteraction(
  start: (kind: PetInteractionKind, emotion?: PetEmotion) => void,
  scene: PetEmotionScene,
  input: Omit<SceneMoodInput, "scene"> = {},
) {
  const decision = resolveSceneMood({ scene, ...input });
  const action = interactionForMood(decision.mood, {
    scene,
    kind: input.category,
    text: input.text ?? input.title,
    emotion: decision.emotion,
  });
  start(action.kind, action.emotion);
  return decision;
}

export function secondaryCharacter(primary: PetCharacterId): PetCharacterId {
  if (primary === "xiaobai") return "xiaojimao";
  if (primary === "xiaojimao") return "xiaobai";
  return "duo";
}

export function createPetInteraction(input: {
  kind: PetInteractionKind;
  primary: PetCharacterId;
  emotion?: PetEmotion;
  now?: number;
  durationMs?: number;
}): PetInteractionSession {
  const now = input.now ?? Date.now();
  return {
    id: `pet-interaction-${now}-${Math.random().toString(36).slice(2, 8)}`,
    kind: input.kind,
    emotion: input.emotion ?? "happy",
    primary: input.primary,
    secondary: secondaryCharacter(input.primary),
    startedAt: now,
    durationMs: input.durationMs ?? (input.kind === "comfort" ? 3200 : input.kind === "single-hop" ? 2400 : 4200),
  };
}

export function interactionFromAction(action: string): PetInteractionKind | undefined {
  if (action === "pet") return "single-hop";
  if (action === "chase" || action === "play") return "kick-ball";
  if (action === "celebrate" || action === "spin") return "celebrate";
  if (action === "pickup" || action === "chin") return "comfort";
  return undefined;
}

export function interactionFromEmotion(emotion: PetEmotion): PetInteractionKind {
  if (emotion === "celebrate" || emotion === "happy") return "celebrate";
  if (emotion === "comfort" || emotion === "listen" || emotion === "sleepy") return "comfort";
  if (emotion === "curious") return "duo-wave";
  if (emotion === "encourage") return "clone-wave";
  return "duo-wave";
}
