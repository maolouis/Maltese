/**
 * 聊天「小狗人设」开关（纯逻辑，node --test 可直接测）。
 *
 * 默认跟随当前形象，保持老用户体验；可以锁定成某一只小狗，也可以关掉
 * 变成纯助手直答。关闭时前端把 `character` 传成 `assistant` 哨兵，
 * 豆包 CLI / DSH / 本地模型三个后端都会切到纯助手 system prompt。
 * 这里不依赖 React / Tauri，方便单测覆盖持久化和提示词契约。
 */

export type DogPersonaChoice = "follow" | "xiaobai" | "xiaojimao" | "duo" | "off";

/** 关闭小狗人设时传给 Rust 的哨兵角色名（与 chat_persona.rs 保持一致）。 */
export const ASSISTANT_CHARACTER = "assistant";

export const DOG_PERSONA_STORAGE_KEY = "maltese-dog-persona";
export const DOG_PERSONA_UPDATED_EVENT = "maltese-dog-persona-updated";

export const DOG_PERSONA_OPTIONS: Array<{
  value: DogPersonaChoice;
  label: string;
  hint: string;
}> = [
  { value: "follow", label: "跟随当前形象", hint: "默认：现在用小白 / 小鸡毛 / 双狗，就按对应人设回答" },
  { value: "xiaobai", label: "小白", hint: "固定用白色马尔济斯的安静温柔人设" },
  { value: "xiaojimao", label: "小鸡毛", hint: "固定用金黄色小金毛的活泼人设" },
  { value: "duo", label: "双狗", hint: "小白和小鸡毛一起回答（各一句）" },
  { value: "off", label: "纯助手（关闭人设）", hint: "不扮演小狗，直接以桌面助手身份简洁回答" },
];

const VALID_CHOICES: DogPersonaChoice[] = ["follow", "xiaobai", "xiaojimao", "duo", "off"];

export function normalizeDogPersonaChoice(value: unknown): DogPersonaChoice {
  return VALID_CHOICES.includes(value as DogPersonaChoice)
    ? (value as DogPersonaChoice)
    : "follow";
}

export function loadDogPersonaChoice(): DogPersonaChoice {
  try {
    return normalizeDogPersonaChoice(window.localStorage.getItem(DOG_PERSONA_STORAGE_KEY));
  } catch {
    return "follow";
  }
}

export function saveDogPersonaChoice(choice: DogPersonaChoice): DogPersonaChoice {
  const next = normalizeDogPersonaChoice(choice);
  try {
    window.localStorage.setItem(DOG_PERSONA_STORAGE_KEY, next);
  } catch {
    // 存储失败时仍按内存里的选择生效。
  }
  try {
    window.dispatchEvent(new CustomEvent(DOG_PERSONA_UPDATED_EVENT, { detail: next }));
  } catch {
    // 测试环境没有 CustomEvent 时忽略广播。
  }
  return next;
}

export function dogPersonaEnabled(choice: DogPersonaChoice): boolean {
  return normalizeDogPersonaChoice(choice) !== "off";
}

/**
 * 这次请求实际传给后端的角色名：
 * - 关闭 → `assistant`（三个后端统一切纯助手）
 * - 跟随 → 当前形象
 * - 锁定 → 选中的小狗
 */
export function resolvePromptCharacter(
  choice: DogPersonaChoice,
  currentCharacter: string,
): string {
  const normalized = normalizeDogPersonaChoice(choice);
  if (normalized === "off") return ASSISTANT_CHARACTER;
  if (normalized === "follow") return currentCharacter;
  return normalized;
}

export function dogPersonaLabel(choice: DogPersonaChoice): string {
  return DOG_PERSONA_OPTIONS.find((item) => item.value === normalizeDogPersonaChoice(choice))?.label ??
    DOG_PERSONA_OPTIONS[0].label;
}
