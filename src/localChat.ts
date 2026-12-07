export type ChatBackend = "dsh" | "local" | "doubao";

/** 豆包 CLI（ACP）真正支持的推理强度；空串 = 不设置，跟随 CLI 自己的默认。
 * 2.38.4 实测契约是五档 low / medium / high / xhigh / max，别再只写三档。 */
export type DoubaoEffort = "" | "low" | "medium" | "high" | "xhigh" | "max";

export const DOUBAO_EFFORTS: Array<{ value: DoubaoEffort; label: string; hint: string }> = [
  { value: "", label: "跟随 CLI", hint: "不设置 effort，用豆包 CLI 自己的默认强度" },
  { value: "low", label: "浅", hint: "轻量推理，首字最快" },
  { value: "medium", label: "中", hint: "速度与质量平衡" },
  { value: "high", label: "深", hint: "多花时间推理，复杂问题更稳" },
  { value: "xhigh", label: "很高", hint: "比「深」再多一档推理" },
  { value: "max", label: "最大", hint: "最慢，复杂问题/长文才用" },
];

/** 思考深度：关 / 浅 / 标准 / 深，映射到 reasoning_effort 与思考预算。 */
export type ThinkingDepth = "off" | "shallow" | "normal" | "deep";

export const THINKING_DEPTHS: Array<{ value: ThinkingDepth; label: string; hint: string }> = [
  { value: "off", label: "关", hint: "不思考，最快，适合闲聊" },
  { value: "shallow", label: "浅", hint: "轻量推理，回复快" },
  { value: "normal", label: "标准", hint: "默认，平衡速度与质量" },
  { value: "deep", label: "深", hint: "多花时间推理，复杂问题更稳" },
];

export function thinkingEffort(depth: ThinkingDepth): "none" | "low" | "medium" | "high" {
  if (depth === "off") return "none";
  if (depth === "shallow") return "low";
  if (depth === "deep") return "high";
  return "medium";
}

export function thinkingBudget(depth: ThinkingDepth): number {
  if (depth === "off") return 0;
  if (depth === "shallow") return 128;
  if (depth === "deep") return 1536;
  return 512;
}

export type LocalChatConfig = {
  backend: ChatBackend;
  baseUrl: string;
  model: string;
  apiKey: string;
  maxTokens: number;
  temperature: number;
  topP: number;
  enableThinking: boolean;
  /** 思考深度；enableThinking 由它派生，保留字段兼容旧配置。 */
  thinkingDepth: ThinkingDepth;
  /** 是否在聊天里展示思考过程（默认折叠，可展开）。 */
  showThinking: boolean;
  stream: boolean;
  /** 豆包 CLI 后端：模型名（留空 = 用 CLI 默认模型）。 */
  doubaoModel: string;
  /** 豆包 CLI 后端：推理强度（"" = 跟随 CLI 默认）。 */
  doubaoEffort: DoubaoEffort;
};

export const LOCAL_CHAT_STORAGE_KEY = "maltese-local-chat-settings";
export const LOCAL_CHAT_UPDATED_EVENT = "maltese-local-chat-settings-updated";

/** 豆包后端的会话 id 与 DSH 分开存：两套会话互不影响，切后端不会串话。 */
export const DOUBAO_SESSION_KEY = "focusd-island-pet-chat-doubao-session";

/**
 * T-43：一次性「新装 / 老用户」判定标记。
 *
 * 不能只看 `maltese-local-chat-settings` 是否存在：老用户可能从没改过聊天设置，
 * 那样没有聊天配置键，会被静默切到豆包。标记只写一次，之后一直沿用；
 * 只有用户显式「恢复默认聊天设置」才会把它重置为 `new`（豆包默认）。
 */
export const CHAT_DEFAULT_DECISION_KEY = "maltese-chat-default-decision-v1";
export type ChatDefaultDecision = "new" | "legacy";

/** 老版本留下的应用数据：存在任意一个就说明不是新装用户（按老用户保留原 backend）。 */
const LEGACY_APP_DATA_KEYS = [
  "maltese-local-chat-settings",
  "focusd-island-settings",
  "focusd-island-setting-presets",
  "focusd-island-todos",
  "focusd-island-position",
  "focusd-island-locale",
  "focusd-island-pet-chat-messages",
  "maltese-pet-memory",
] as const;

export const DEFAULT_LOCAL_CHAT: LocalChatConfig = {
  // T-43：新装默认走豆包 CLI（官方 `@bytedance/doubao-cli`）。
  // 老用户由 `maltese-chat-default-decision-v1` 保留原 backend，不静默切换。
  // 本地模型是用户自己装的服务，不同机器地址和模型名都不一样，不能当出厂默认。
  backend: "doubao",
  baseUrl: "",
  model: "",
  apiKey: "",
  maxTokens: 256,
  temperature: 0.7,
  topP: 0.9,
  enableThinking: false,
  thinkingDepth: "off",
  showThinking: true,
  stream: true,
  doubaoModel: "",
  doubaoEffort: "",
};

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * 计算并落盘新装 / 老用户判定。顺序与 T-43 预研 §3.1 一致：
 * 1. 标记已存在 → 直接用；
 * 2. 已有聊天配置 → legacy；
 * 3. 没有任何旧应用数据 → new；
 * 4. 有旧应用数据但没改过聊天 → legacy。
 *
 * 必须在 App 首次 `loadSettings()` 里、任何保存设置的 effect 之前调用：
 * 新装时 `focusd-island-settings` 还没被写入，才能可靠判成 `new`。
 */
export function markChatDefaultDecision(): ChatDefaultDecision {
  const stored = readStorage(CHAT_DEFAULT_DECISION_KEY);
  if (stored === "new" || stored === "legacy") return stored;
  const hasLegacyData = LEGACY_APP_DATA_KEYS.some((key) => readStorage(key) !== null);
  const decision: ChatDefaultDecision = hasLegacyData ? "legacy" : "new";
  try {
    window.localStorage.setItem(CHAT_DEFAULT_DECISION_KEY, decision);
  } catch {
    // 存储不可用时仍返回判定结果，当前会话照常工作。
  }
  return decision;
}

/** 读取判定；标记缺失时就地补算（兼容独立设置窗等其它入口先启动的情况）。 */
export function readChatDefaultDecision(): ChatDefaultDecision {
  const stored = readStorage(CHAT_DEFAULT_DECISION_KEY);
  if (stored === "new" || stored === "legacy") return stored;
  return markChatDefaultDecision();
}

function defaultBackendFor(decision: ChatDefaultDecision): ChatBackend {
  return decision === "legacy" ? "dsh" : "doubao";
}

/** 只接受 CLI 真正支持的档位；旧配置里的 none/minimal 迁移到 low，其余非法值清空。 */
export function normalizeDoubaoEffort(value: unknown): DoubaoEffort {
  if (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  ) {
    return value;
  }
  if (value === "none" || value === "minimal") return "low";
  return "";
}

export function loadLocalChatConfig(): LocalChatConfig {
  const decision = readChatDefaultDecision();
  try {
    const raw = window.localStorage.getItem(LOCAL_CHAT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LOCAL_CHAT, backend: defaultBackendFor(decision) };
    const parsed = JSON.parse(raw) as Partial<LocalChatConfig>;
    return {
      backend:
        parsed.backend === "local" || parsed.backend === "doubao" || parsed.backend === "dsh"
          ? parsed.backend
          : defaultBackendFor(decision),
      baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl.trim() : "",
      model: typeof parsed.model === "string" ? parsed.model.trim() : "",
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
      maxTokens: typeof parsed.maxTokens === "number" && Number.isFinite(parsed.maxTokens)
        ? Math.max(32, Math.min(2048, Math.round(parsed.maxTokens)))
        : DEFAULT_LOCAL_CHAT.maxTokens,
      temperature: typeof parsed.temperature === "number" && Number.isFinite(parsed.temperature)
        ? Math.max(0, Math.min(2, parsed.temperature))
        : DEFAULT_LOCAL_CHAT.temperature,
      topP: typeof parsed.topP === "number" && Number.isFinite(parsed.topP)
        ? Math.max(0.1, Math.min(1, parsed.topP))
        : DEFAULT_LOCAL_CHAT.topP,
      enableThinking: parsed.enableThinking === true,
      thinkingDepth:
        parsed.thinkingDepth === "shallow" ||
        parsed.thinkingDepth === "normal" ||
        parsed.thinkingDepth === "deep"
          ? parsed.thinkingDepth
          : parsed.enableThinking === true
            ? "normal"
            : "off",
      showThinking: parsed.showThinking !== false,
      stream: parsed.stream !== false,
      doubaoModel: typeof parsed.doubaoModel === "string" ? parsed.doubaoModel.trim() : "",
      doubaoEffort: normalizeDoubaoEffort(parsed.doubaoEffort),
    };
  } catch {
    return { ...DEFAULT_LOCAL_CHAT, backend: defaultBackendFor(decision) };
  }
}

export function saveLocalChatConfig(config: LocalChatConfig) {
  const next: LocalChatConfig = {
    backend:
      config.backend === "local"
        ? "local"
        : config.backend === "doubao"
          ? "doubao"
          : "dsh",
    // 空值就是空值：以前这里会把清空的地址强行填回默认的本机地址，用户清不掉。
    baseUrl: config.baseUrl.trim(),
    model: config.model.trim(),
    apiKey: config.apiKey,
    maxTokens: Math.max(32, Math.min(2048, Math.round(config.maxTokens || DEFAULT_LOCAL_CHAT.maxTokens))),
    temperature: Math.max(0, Math.min(2, Number(config.temperature))),
    topP: Math.max(0.1, Math.min(1, Number(config.topP))),
    enableThinking: config.thinkingDepth !== "off",
    thinkingDepth:
      config.thinkingDepth === "shallow" ||
      config.thinkingDepth === "normal" ||
      config.thinkingDepth === "deep"
        ? config.thinkingDepth
        : "off",
    showThinking: config.showThinking !== false,
    stream: config.stream !== false,
    doubaoModel: (config.doubaoModel ?? "").trim(),
    doubaoEffort: normalizeDoubaoEffort(config.doubaoEffort),
  };
  try {
    window.localStorage.setItem(LOCAL_CHAT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 存储失败时当前会话仍然使用内存里的配置。
  }
  window.dispatchEvent(new CustomEvent(LOCAL_CHAT_UPDATED_EVENT, { detail: next }));
  return next;
}

/**
 * 「恢复默认聊天设置」/ 全局「恢复默认设置」共用：
 * - 聊天配置整体写回出厂默认（backend 固定豆包 CLI）；
 * - 判定标记重置为 `new`，之后即使配置被清掉也按新装走豆包；
 * - 广播更新事件，主聊天窗与独立设置窗同步；
 * - 只重置聊天配置：不清聊天历史、不动其它用户数据；API Key 属敏感字段，默认置空。
 */
export function resetLocalChatConfig(): LocalChatConfig {
  const next: LocalChatConfig = { ...DEFAULT_LOCAL_CHAT, backend: "doubao", apiKey: "" };
  try {
    window.localStorage.setItem(LOCAL_CHAT_STORAGE_KEY, JSON.stringify(next));
    window.localStorage.setItem(CHAT_DEFAULT_DECISION_KEY, "new");
  } catch {
    // 存储失败时仍广播内存配置，当前会话立即生效。
  }
  window.dispatchEvent(new CustomEvent(LOCAL_CHAT_UPDATED_EVENT, { detail: next }));
  return next;
}
