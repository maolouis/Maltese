// T-48：主动聊天的「记录到哪里」开关。
//
// 只负责落库，不影响主动气泡：即使两个开关都关闭，小狗主动说话的气泡仍照常弹出。
// 两个开关各自独立：聊天框 / 小狗日记可任意组合。

export const SETTINGS_STORAGE_KEY = "focusd-island-settings";
export const CHAT_MESSAGES_STORAGE_KEY = "focusd-island-pet-chat-messages";
export const PET_DIARY_STORAGE_KEY = "focusd-island-diary-events";
export const DIARY_UPDATED_EVENT = "maltese-diary-updated";

/** 默认：主动聊天写进聊天框（保持旧版行为）。 */
export const DEFAULT_PROACTIVE_CHAT_RECORD_TO_CHAT = true;
/** 默认：主动聊天不写小狗日记（新能力，默认关闭）。 */
export const DEFAULT_PROACTIVE_CHAT_RECORD_TO_DIARY = false;

export type ProactiveChatLogSettings = {
  recordToChat: boolean;
  recordToDiary: boolean;
};

type StorageLike = Pick<Storage, "getItem" | "setItem">;

type RawSettings = {
  proactiveLogToChat?: unknown;
  proactiveLogToDiary?: unknown;
};

/**
 * 老版本配置/缺键回退：聊天框 = 开，小狗日记 = 关。
 * 口径与预研一致：聊天框只有显式 false 才关；小狗日记只有显式 true 才开。
 */
export function normalizeProactiveChatLogSettings(
  raw: RawSettings | null | undefined,
): ProactiveChatLogSettings {
  return {
    recordToChat: raw?.proactiveLogToChat !== false,
    recordToDiary: raw?.proactiveLogToDiary === true,
  };
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** 应用重启后从持久化设置里恢复两个开关。 */
export function loadProactiveChatLogSettings(
  storage: StorageLike | null = defaultStorage(),
): ProactiveChatLogSettings {
  if (!storage) return normalizeProactiveChatLogSettings(null);
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    return normalizeProactiveChatLogSettings(raw ? (JSON.parse(raw) as RawSettings) : null);
  } catch {
    return normalizeProactiveChatLogSettings(null);
  }
}

function readJsonArray<T>(storage: StorageLike, key: string): T[] {
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function createId(): string {
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && "randomUUID" in cryptoObj) return cryptoObj.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function localDateString(at: number): string {
  const date = new Date(at);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

type AppendOptions = { at?: number; storage?: StorageLike | null };

/** 只写聊天框消息列表（与聊天面板共用 `focusd-island-pet-chat-messages`）。 */
export function appendProactiveChatMessage(text: string, options: AppendOptions = {}): boolean {
  const line = text.trim();
  const storage = options.storage ?? defaultStorage();
  if (!line || !storage) return false;
  try {
    const list = readJsonArray<Record<string, unknown>>(storage, CHAT_MESSAGES_STORAGE_KEY);
    const at = options.at ?? Date.now();
    list.push({ id: createId(), role: "assistant", text: line, at });
    storage.setItem(CHAT_MESSAGES_STORAGE_KEY, JSON.stringify(list.slice(-200)));
    return true;
  } catch {
    return false;
  }
}

/** 只写小狗日记（kind=pet），写完通知主窗口刷新日记时间线。 */
export function appendProactiveDiaryEntry(text: string, options: AppendOptions = {}): boolean {
  const line = text.trim();
  const storage = options.storage ?? defaultStorage();
  if (!line || !storage) return false;
  try {
    const list = readJsonArray<Record<string, unknown>>(storage, PET_DIARY_STORAGE_KEY);
    const at = options.at ?? Date.now();
    list.push({
      id: createId(),
      date: localDateString(at),
      at,
      kind: "pet",
      // 防自反馈：主动聊天构造上下文时会跳过 source=proactive 的日记条目。
      source: "proactive",
      text: line,
    });
    storage.setItem(PET_DIARY_STORAGE_KEY, JSON.stringify(list.slice(-500)));
    try {
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new Event(DIARY_UPDATED_EVENT));
      }
    } catch {
      // 通知失败不影响已写入的日记。
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 主动说了一句话后的统一落库入口：两个开关各自独立、互不干扰。
 * 返回值只表示对应位置是否真的写入，与气泡是否弹出无关。
 */
export function recordProactiveSpeech(
  line: string,
  settings: ProactiveChatLogSettings,
  options: AppendOptions = {},
): { chat: boolean; diary: boolean } {
  const text = line.trim();
  if (!text) return { chat: false, diary: false };
  let chat = false;
  let diary = false;
  // 两个渠道各自 try/catch：任一渠道 quota/解析失败都不影响另一渠道。
  if (settings.recordToChat) {
    try {
      chat = appendProactiveChatMessage(text, options);
    } catch {
      chat = false;
    }
  }
  if (settings.recordToDiary) {
    try {
      diary = appendProactiveDiaryEntry(text, options);
    } catch {
      diary = false;
    }
  }
  return { chat, diary };
}
