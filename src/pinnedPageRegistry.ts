// T-51 固定窗页面注册表（纯逻辑）。
//
// 固定窗（PinnedPanel）从「四个内置标签」扩展到「内置页 + 插件页」，页面 id、
// 插件清单解析、失效状态与 pinned-window.json 的 schema 都集中在这里，不依赖
// React / Tauri / App.tsx，供 PinnedPanel（阶段 C）、主岛/插件中心固定入口、
// Rust 状态层（阶段 B）与 node --test 单测共用。
//
// 约定：
// - 页面 id 使用命名空间形式；旧 localStorage 裸值 chat/todo/music/assistant
//   由 normalizePinnedPageId 迁移；
// - 插件 id 规则与 src-tauri/src/plugins.rs 的 valid_plugin_id 一致；
// - 第三方 UI 只接受插件目录内的 .html/.htm 绝对路径，sandbox 与
//   PluginWindow / PluginTabPage 现有值一致；
// - 台球是 special 且 embeddable=false：固定窗只提示原因并提供打开全屏窗口
//   的动作，不把全屏桌面图标游戏塞进 420×560。

import {
  getPluginIntegrityBlockedMessage,
  isPluginIntegrityBlocked,
} from "./pluginIntegrity.ts";

export const BUILTIN_PINNED_PAGE_KEYS = ["chat", "todo", "music", "assistant"] as const;
export type BuiltinPinnedPageKey = (typeof BUILTIN_PINNED_PAGE_KEYS)[number];
export type BuiltinPinnedPageId = `builtin:${BuiltinPinnedPageKey}`;
export type PluginPinnedPageId = `plugin:${string}`;
export type PinnedPageId = BuiltinPinnedPageId | PluginPinnedPageId;

export type PinnedPageKind = "builtin" | "host" | "iframe" | "special";

/** 解析失败状态；ready / loading 之外的所有状态都必须回退快捷页。 */
export type PinnedPageFailureStatus =
  | "missing"
  | "disabled"
  | "removed"
  | "unsupported"
  | "runtime-error";
export type PinnedPageResolutionStatus = "ready" | "loading" | PinnedPageFailureStatus;

export type PinnedPageAction = {
  id: string;
  label: string;
  /** Tauri invoke 命令名；目前只有台球的 open_billiards_window。 */
  command: string;
};

export type PinnedPageDescriptor = {
  id: PinnedPageId;
  kind: PinnedPageKind;
  label: string;
  /** lucide-react 图标名；渲染层自己映射，注册表不 import React。 */
  icon: string;
  pluginId?: string;
  embeddable: boolean;
  unsupportedReason?: string;
  /** 无法窗内渲染时给用户的出口（台球：打开全屏窗口）。 */
  action?: PinnedPageAction;
  /** iframe 页面的清单路径（已通过目录内校验）。 */
  manifestPath?: string;
  /** iframe sandbox 标识；第三方页面不加 allow-same-origin。 */
  sandbox?: string;
};

export const PINNED_FALLBACK_PAGE_ID = "builtin:assistant" as const;
/** 失效回退提示的显示时长（研究结论：5–8 秒）。 */
export const PINNED_FALLBACK_NOTICE_MS = 6000;
// 与 src/plugins/pluginSandbox.ts 的 PLUGIN_IFRAME_SANDBOX 保持一致（本文件需被
// node --test 直接导入，不能依赖无扩展名的 TS 模块导入）。
export const PINNED_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups";

/** 旧版 PinnedPanel 的 localStorage 键，只读一次后迁移到 v2。 */
export const LEGACY_PINNED_PAGE_STORAGE_KEY = "maltese-pinned-page";
export const PINNED_PAGE_STORAGE_KEY_V2 = "maltese-pinned-page-v2";
export const PINNED_ACTIVE_STORAGE_KEY_V2 = "maltese-pinned-active-v2";

const BUILTIN_PREFIX = "builtin:";
const PLUGIN_PREFIX = "plugin:";

/** 与 Rust valid_plugin_id 对齐：ASCII 字母数字与 . _ -，≤64，不以 . 开头，不含 .. */
export function isValidPinnedPluginId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 64 &&
    /^[A-Za-z0-9._-]+$/.test(value) &&
    !value.startsWith(".") &&
    !value.includes("..")
  );
}

export function isBuiltinPinnedPageId(value: string): value is BuiltinPinnedPageId {
  if (!value.startsWith(BUILTIN_PREFIX)) return false;
  return (BUILTIN_PINNED_PAGE_KEYS as readonly string[]).includes(
    value.slice(BUILTIN_PREFIX.length),
  );
}

export type PinnedPageIdNormalization =
  | { ok: true; id: PinnedPageId; legacy: boolean }
  | { ok: false; error: string };

/** 把旧裸值、带命名空间的 id 统一成 PinnedPageId；legacy 表示需要迁移旧键。 */
export function normalizePinnedPageId(value: unknown): PinnedPageIdNormalization {
  if (typeof value !== "string") return { ok: false, error: "固定页 id 必须是字符串" };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, error: "固定页 id 不能为空" };
  if ((BUILTIN_PINNED_PAGE_KEYS as readonly string[]).includes(trimmed)) {
    return {
      ok: true,
      id: `${BUILTIN_PREFIX}${trimmed as BuiltinPinnedPageKey}`,
      legacy: true,
    };
  }
  if (trimmed.startsWith(BUILTIN_PREFIX)) {
    const key = trimmed.slice(BUILTIN_PREFIX.length);
    if ((BUILTIN_PINNED_PAGE_KEYS as readonly string[]).includes(key)) {
      return { ok: true, id: trimmed as BuiltinPinnedPageId, legacy: false };
    }
    return { ok: false, error: `未知的内置固定页「${key}」` };
  }
  if (trimmed.startsWith(PLUGIN_PREFIX)) {
    const pluginId = trimmed.slice(PLUGIN_PREFIX.length);
    if (!isValidPinnedPluginId(pluginId)) {
      return { ok: false, error: `插件 id 不合法「${pluginId}」` };
    }
    return { ok: true, id: `${PLUGIN_PREFIX}${pluginId}`, legacy: false };
  }
  return { ok: false, error: `无法识别的固定页「${trimmed}」` };
}

export function pinnedPluginIdOf(pageId: PinnedPageId): string | null {
  return pageId.startsWith(PLUGIN_PREFIX) ? pageId.slice(PLUGIN_PREFIX.length) : null;
}

export function pinnedPageIdOfPlugin(pluginId: string): PluginPinnedPageId {
  return `${PLUGIN_PREFIX}${pluginId}`;
}

// ---------------------------------------------------------------------------
// 内置页与内置插件约定
// ---------------------------------------------------------------------------

export const BUILTIN_PINNED_PAGES = [
  { id: "builtin:chat", kind: "builtin", label: "聊天", icon: "message-circle", embeddable: true },
  { id: "builtin:todo", kind: "builtin", label: "待办", icon: "list-todo", embeddable: true },
  { id: "builtin:music", kind: "builtin", label: "音乐", icon: "music", embeddable: true },
  { id: "builtin:assistant", kind: "builtin", label: "快捷", icon: "grid-2x2", embeddable: true },
] as const satisfies readonly PinnedPageDescriptor[];

export function getBuiltinPinnedPageDescriptor(
  id: BuiltinPinnedPageId,
): PinnedPageDescriptor | null {
  return BUILTIN_PINNED_PAGES.find((page) => page.id === id) ?? null;
}

function nullProtoRecord(entries: Record<string, string>): Readonly<Record<string, string>> {
  return Object.freeze(Object.assign(Object.create(null) as Record<string, string>, entries));
}

function ownNonEmptyString(
  map: Readonly<Record<string, unknown>>,
  key: unknown,
): string | null {
  if (typeof key !== "string" || !key || !Object.prototype.hasOwnProperty.call(map, key)) return null;
  const value = map[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function safeText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

/** 与 src/plugins/pluginHostRegistry.tsx 的 renderHostPlugin 注册项一一对应。 */
export const HOST_PINNED_PLUGIN_LABELS: Readonly<Record<string, string>> = nullProtoRecord({
  "video-automation": "小狗刷视频",
  relation: "关系（邀请制）",
  "orca-monitor": "Orca 监控",
  "douyin-open-cli": "抖音运营",
  "sticker-pack": "拓展表情包",
  "douyin-minigames": "Douyin Minigames",
});

/** 旧 relationship 仅保留迁移识别，不能嵌入固定窗（没有 host renderer）。 */
export const LEGACY_RELATIONSHIP_PLUGIN_ID = "relationship";
export const LEGACY_RELATIONSHIP_UNSUPPORTED_REASON =
  "旧版关系插件已停用，请改用 relation 插件";
export const LEGACY_RELATIONSHIP_PINNED_PAGE: PinnedPageDescriptor = {
  id: pinnedPageIdOfPlugin(LEGACY_RELATIONSHIP_PLUGIN_ID),
  kind: "special",
  label: "关系（旧版）",
  icon: "heart-handshake",
  pluginId: LEGACY_RELATIONSHIP_PLUGIN_ID,
  embeddable: false,
  unsupportedReason: LEGACY_RELATIONSHIP_UNSUPPORTED_REASON,
};

const HOST_PLUGIN_ICONS: Readonly<Record<string, string>> = nullProtoRecord({
  "video-automation": "video",
  relation: "link",
  "orca-monitor": "activity",
  "douyin-open-cli": "music-2",
});

export function buildHostPinnedPageDescriptor(pluginId: string): PinnedPageDescriptor | null {
  const label = ownNonEmptyString(HOST_PINNED_PLUGIN_LABELS, pluginId);
  if (!label) return null;
  return {
    id: pinnedPageIdOfPlugin(pluginId),
    kind: "host",
    label,
    icon: ownNonEmptyString(HOST_PLUGIN_ICONS, pluginId) ?? "puzzle",
    pluginId,
    embeddable: true,
  };
}

export const BILLIARDS_PLUGIN_ID = "billiards";
export const BILLIARDS_UNSUPPORTED_REASON =
  "台球需要全屏桌面窗口，暂不支持在固定窗内嵌入";
export const BILLIARDS_OPEN_WINDOW_ACTION: PinnedPageAction = {
  id: "open-fullscreen-window",
  label: "打开全屏窗口",
  command: "open_billiards_window",
};

/** 台球固定页：允许固定，但固定窗里只给原因和「打开全屏窗口」入口。 */
export const BILLIARDS_PINNED_PAGE: PinnedPageDescriptor = {
  id: pinnedPageIdOfPlugin(BILLIARDS_PLUGIN_ID),
  kind: "special",
  label: "桌面图标台球",
  icon: "circle-dot",
  pluginId: BILLIARDS_PLUGIN_ID,
  embeddable: false,
  unsupportedReason: BILLIARDS_UNSUPPORTED_REASON,
  action: BILLIARDS_OPEN_WINDOW_ACTION,
};

// ---------------------------------------------------------------------------
// 第三方清单路径校验
// ---------------------------------------------------------------------------

export type ManifestUiPathValidation =
  | { ok: true; path: string }
  | { ok: false; reason: string };

function normalizeFsPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 校验插件清单里的 ui 页面：必须是插件目录内的绝对 .html/.htm 路径。
 *
 * Rust 的 resolve_ui_file 已校验一次；前端再校验一次，防止旧后端或手工改过的
 * pinned-window.json 把 iframe 指到目录外。pluginDirectory 为空时只校验绝对
 * 路径与扩展名（内置/历史数据兼容）。
 */
export function validateManifestUiPath(
  ui: string | null | undefined,
  pluginDirectory?: string | null,
): ManifestUiPathValidation {
  if (typeof ui !== "string") return { ok: false, reason: "插件没有声明界面文件" };
  const path = ui.trim();
  if (!path) return { ok: false, reason: "插件没有声明界面文件" };
  if (path.includes("\0")) return { ok: false, reason: "界面路径包含非法字符" };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    return { ok: false, reason: "界面路径不能是 URL" };
  }
  if (path.split(/[\\/]+/).some((segment) => segment === "..")) {
    return { ok: false, reason: "界面路径不能包含 .. 跳转" };
  }
  if (!/\.html?$/i.test(path)) return { ok: false, reason: "界面文件必须是 .html 或 .htm" };
  const absolute =
    /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("/");
  if (!absolute) return { ok: false, reason: "界面路径必须是绝对路径" };

  const directory = typeof pluginDirectory === "string" ? pluginDirectory.trim() : "";
  if (directory) {
    const normalizedDir = normalizeFsPath(directory);
    const normalizedPath = normalizeFsPath(path);
    if (
      normalizedPath !== normalizedDir &&
      !normalizedPath.startsWith(`${normalizedDir}/`)
    ) {
      return { ok: false, reason: "界面文件必须位于插件目录内" };
    }
  }
  return { ok: true, path };
}

// ---------------------------------------------------------------------------
// 插件快照与页面解析
// ---------------------------------------------------------------------------

/** list_plugins 返回的 PluginInfo 中固定窗需要的子集。 */
export type PinnedPluginSnapshot = {
  id: string;
  name: string;
  builtin?: boolean;
  ui?: string | null;
  integrity?: string | null;
  locked?: boolean;
  trust?: string | null;
  /** 插件目录（PluginInfo.path）；第三方插件用于校验 ui 文件不越界。 */
  path?: string | null;
};

export type PinnedPageResolveInput = {
  pageId: unknown;
  /** list_plugins 的 plugins；null/undefined 表示还没读到。 */
  plugins?: readonly PinnedPluginSnapshot[] | null;
  disabledIds?: readonly string[] | null;
  /** 插件目录仍在读取：显示 loading，而不是误报未安装。 */
  loading?: boolean;
  /** 宿主组件抛错或 iframe onError 上报的插件 id。 */
  runtimeErrorPluginIds?: readonly string[] | null;
  /** 本次会话里被卸载的插件 id：区分“从未安装”与“刚刚卸载”。 */
  removedPluginIds?: readonly string[] | null;
};

export type PinnedPageResolution =
  | {
      status: "ready";
      pageId: PinnedPageId;
      descriptor: PinnedPageDescriptor;
      plugin: PinnedPluginSnapshot | null;
    }
  | { status: "loading"; pageId: PinnedPageId; message: string }
  | {
      status: PinnedPageFailureStatus;
      pageId: string;
      pluginId: string | null;
      message: string;
      descriptor: PinnedPageDescriptor | null;
      fallbackPageId: typeof PINNED_FALLBACK_PAGE_ID;
      action: PinnedPageAction | null;
    };

function failure(
  status: PinnedPageFailureStatus,
  pageId: string,
  pluginId: string | null,
  message: string,
  descriptor: PinnedPageDescriptor | null = null,
): PinnedPageResolution {
  return {
    status,
    pageId,
    pluginId,
    message,
    descriptor,
    fallbackPageId: PINNED_FALLBACK_PAGE_ID,
    action: descriptor?.action ?? null,
  };
}

function iframeDescriptorFor(
  plugin: PinnedPluginSnapshot,
  manifestPath: string,
): PinnedPageDescriptor {
  return {
    id: pinnedPageIdOfPlugin(plugin.id),
    kind: "iframe",
    label: safeText(plugin.name, safeText(plugin.id, "未命名插件")),
    icon: "app-window",
    pluginId: plugin.id,
    embeddable: true,
    manifestPath,
    sandbox: PINNED_IFRAME_SANDBOX,
  };
}

function describeHostPlugin(plugin: PinnedPluginSnapshot): PinnedPageDescriptor {
  return (
    buildHostPinnedPageDescriptor(plugin.id) ?? {
      id: pinnedPageIdOfPlugin(plugin.id),
      kind: "special",
      label: safeText(plugin.name, safeText(plugin.id, "未命名插件")),
      icon: "puzzle",
      pluginId: plugin.id,
      embeddable: false,
      unsupportedReason: "该插件没有可用的固定窗渲染器",
    }
  );
}

/** Tab 栏用：只描述可展示的插件页，失效状态由 resolvePinnedPage 处理。 */
function describePluginForTab(plugin: PinnedPluginSnapshot): PinnedPageDescriptor | null {
  if (!plugin || typeof plugin.id !== "string" || !plugin.id) return null;
  if (plugin.id === LEGACY_RELATIONSHIP_PLUGIN_ID) return LEGACY_RELATIONSHIP_PINNED_PAGE;
  if (plugin.id === BILLIARDS_PLUGIN_ID) return BILLIARDS_PINNED_PAGE;
  if (plugin.builtin || plugin.ui === "host") return buildHostPinnedPageDescriptor(plugin.id);
  if (typeof plugin.ui !== "string" || !plugin.ui.trim()) return null;
  if (typeof plugin.path !== "string" || !plugin.path.trim()) return null;
  const checked = validateManifestUiPath(plugin.ui, plugin.path);
  return checked.ok ? iframeDescriptorFor(plugin, checked.path) : null;
}

/**
 * 解析固定页的当前状态。
 *
 * 顺序：内置页 → loading → removed → disabled → 台球 special → missing →
 * host / iframe → runtime-error。失败结果都带 fallbackPageId=builtin:assistant，
 * 调用方再用 decidePinnedFallback 拿提示文案与时长。
 */
export function resolvePinnedPage(input: PinnedPageResolveInput): PinnedPageResolution {
  const normalized = normalizePinnedPageId(input.pageId);
  if (!normalized.ok) {
    return failure(
      "missing",
      typeof input.pageId === "string" ? input.pageId : "",
      null,
      `未知的固定页：${normalized.error}`,
    );
  }
  const pageId = normalized.id;
  if (isBuiltinPinnedPageId(pageId)) {
    const descriptor = getBuiltinPinnedPageDescriptor(pageId);
    return descriptor
      ? { status: "ready", pageId, descriptor, plugin: null }
      : failure("missing", pageId, null, `未知的内置固定页「${pageId}」`);
  }

  const pluginId = pinnedPluginIdOf(pageId) ?? "";
  if (input.loading || !Array.isArray(input.plugins)) {
    return { status: "loading", pageId, message: "插件列表加载中…" };
  }
  const plugins = input.plugins;
  const plugin = plugins.find((item) => item.id === pluginId) ?? null;

  if (pluginId === LEGACY_RELATIONSHIP_PLUGIN_ID) {
    return failure(
      "unsupported",
      pageId,
      pluginId,
      LEGACY_RELATIONSHIP_UNSUPPORTED_REASON,
      LEGACY_RELATIONSHIP_PINNED_PAGE,
    );
  }

  if ((input.removedPluginIds ?? []).includes(pluginId)) {
    return failure(
      "removed",
      pageId,
      pluginId,
      `插件「${safeText(plugin?.name, pluginId)}」已卸载`,
      buildHostPinnedPageDescriptor(pluginId),
    );
  }
  if ((input.disabledIds ?? []).includes(pluginId)) {
    return failure(
      "disabled",
      pageId,
      pluginId,
      `插件「${safeText(plugin?.name, pluginId)}」已停用`,
      pluginId === BILLIARDS_PLUGIN_ID
        ? BILLIARDS_PINNED_PAGE
        : buildHostPinnedPageDescriptor(pluginId),
    );
  }
  if (pluginId === BILLIARDS_PLUGIN_ID) {
    return failure(
      "unsupported",
      pageId,
      pluginId,
      BILLIARDS_UNSUPPORTED_REASON,
      BILLIARDS_PINNED_PAGE,
    );
  }
  if (!plugin) {
    return failure(
      "missing",
      pageId,
      pluginId,
      `插件「${pluginId}」未安装`,
      buildHostPinnedPageDescriptor(pluginId),
    );
  }
  if (isPluginIntegrityBlocked(plugin)) {
    return failure(
      "runtime-error",
      pageId,
      pluginId,
      `插件「${safeText(plugin.name, pluginId)}」：${getPluginIntegrityBlockedMessage(plugin)}`,
      buildHostPinnedPageDescriptor(pluginId),
    );
  }

  const runtimeErrors = input.runtimeErrorPluginIds ?? [];
  if (plugin.builtin || plugin.ui === "host") {
    const descriptor = describeHostPlugin(plugin);
    if (!descriptor.embeddable) {
      return failure(
        "unsupported",
        pageId,
        pluginId,
        descriptor.unsupportedReason ?? "该插件没有可用的固定窗渲染器",
        descriptor,
      );
    }
    if (runtimeErrors.includes(pluginId)) {
      return failure(
        "runtime-error",
        pageId,
        pluginId,
        `插件「${descriptor.label}」页面运行异常`,
        descriptor,
      );
    }
    return { status: "ready", pageId, descriptor, plugin };
  }

  if (typeof plugin.ui !== "string" || !plugin.ui.trim()) {
    return failure(
      "unsupported",
      pageId,
      pluginId,
      `插件「${safeText(plugin.name, pluginId)}」没有自带界面，无法固定到桌面`,
      buildHostPinnedPageDescriptor(pluginId),
    );
  }
  const checked = validateManifestUiPath(plugin.ui, plugin.path ?? null);
  if (typeof plugin.path !== "string" || !plugin.path.trim()) {
    return failure(
      "runtime-error",
      pageId,
      pluginId,
      `插件「${safeText(plugin.name, pluginId)}」缺少目录信息，无法校验界面路径`,
    );
  }
  if (!checked.ok) {
    return failure(
      "runtime-error",
      pageId,
      pluginId,
      `插件「${safeText(plugin.name, pluginId)}」的界面不可用：${checked.reason}`,
    );
  }
  const descriptor = iframeDescriptorFor(plugin, checked.path);
  if (runtimeErrors.includes(pluginId)) {
    return failure(
      "runtime-error",
      pageId,
      pluginId,
      `插件「${descriptor.label}」页面运行异常`,
      descriptor,
    );
  }
  return { status: "ready", pageId, descriptor, plugin };
}

// ---------------------------------------------------------------------------
// 失效回退决策
// ---------------------------------------------------------------------------

export type PinnedFallbackPlan = {
  pageId: typeof PINNED_FALLBACK_PAGE_ID;
  fromPageId: string;
  status: PinnedPageFailureStatus;
  message: string;
  noticeMs: number;
  /** 回退前必须先卸载旧 host/iframe，避免旧组件继续跑定时器。 */
  unmountView: true;
  action: PinnedPageAction | null;
};

export function shouldUnmountPinnedView(status: PinnedPageResolutionStatus): boolean {
  return (
    status === "missing" ||
    status === "disabled" ||
    status === "removed" ||
    status === "unsupported" ||
    status === "runtime-error"
  );
}

/** ready / loading 返回 null；其它状态统一“卸载旧视图 → 切快捷页 → 提示数秒”。 */
export function decidePinnedFallback(
  resolution: PinnedPageResolution,
): PinnedFallbackPlan | null {
  if (resolution.status === "ready" || resolution.status === "loading") return null;
  if (resolution.status === "unsupported" && resolution.pageId === `plugin:${BILLIARDS_PLUGIN_ID}`) return null;
  return {
    pageId: PINNED_FALLBACK_PAGE_ID,
    fromPageId: resolution.pageId,
    status: resolution.status,
    message: `${resolution.message}，已切回快捷页`,
    noticeMs: PINNED_FALLBACK_NOTICE_MS,
    unmountView: true,
    action: resolution.action,
  };
}

export type PinnedPageWindowOutcome = {
  resolution: PinnedPageResolution;
  /** 当前应该渲染的页面：正常页保持原 id，失效页直接是 builtin:assistant。 */
  activePageId: PinnedPageId;
  fallback: PinnedFallbackPlan | null;
};

/** PinnedPanel 的入口：解析 + 自动回退一次完成。loading 仍停在原页显示骨架。 */
export function resolvePinnedPageForWindow(
  input: PinnedPageResolveInput,
): PinnedPageWindowOutcome {
  const resolution = resolvePinnedPage(input);
  if (resolution.status === "ready") {
    return { resolution, activePageId: resolution.pageId, fallback: null };
  }
  if (resolution.status === "loading") {
    return { resolution, activePageId: resolution.pageId, fallback: null };
  }
  const fallback = decidePinnedFallback(resolution);
  return {
    resolution,
    activePageId: fallback ? PINNED_FALLBACK_PAGE_ID : resolution.pageId as PinnedPageId,
    fallback,
  };
}

// ---------------------------------------------------------------------------
// Tab 栏
// ---------------------------------------------------------------------------

export type PinnedPageTabsInput = {
  plugins?: readonly PinnedPluginSnapshot[] | null;
  disabledIds?: readonly string[] | null;
  /** 当前固定页即使不在列表里也要出现在 Tab 上，便于解释失效原因。 */
  extraPageIds?: readonly string[] | null;
};

/** 四个内置页在前；已安装且启用的插件页按 list_plugins 顺序追加。 */
export function buildPinnedPageTabs(input: PinnedPageTabsInput = {}): PinnedPageDescriptor[] {
  const tabs: PinnedPageDescriptor[] = [...BUILTIN_PINNED_PAGES];
  const seen = new Set<string>(tabs.map((tab) => tab.id));
  const push = (descriptor: PinnedPageDescriptor | null) => {
    if (!descriptor || seen.has(descriptor.id)) return;
    seen.add(descriptor.id);
    tabs.push(descriptor);
  };

  const plugins = Array.isArray(input.plugins) ? input.plugins : [];
  const disabled = new Set(input.disabledIds ?? []);
  for (const plugin of plugins) {
    if (plugin && typeof plugin.id === "string" && plugin.id && !disabled.has(plugin.id)) {
      push(describePluginForTab(plugin));
    }
  }
  for (const extra of input.extraPageIds ?? []) {
    const normalized = normalizePinnedPageId(extra);
    if (!normalized.ok) continue;
    if (isBuiltinPinnedPageId(normalized.id)) {
      push(getBuiltinPinnedPageDescriptor(normalized.id));
      continue;
    }
    const pluginId = pinnedPluginIdOf(normalized.id) ?? "";
    const installed = plugins.find((plugin) => plugin.id === pluginId);
    if (installed) push(describePluginForTab(installed));
    else if (pluginId === BILLIARDS_PLUGIN_ID) push(BILLIARDS_PINNED_PAGE);
    else push(buildHostPinnedPageDescriptor(pluginId));
  }
  return tabs;
}

// ---------------------------------------------------------------------------
// pinned-window.json schema
// ---------------------------------------------------------------------------

export const PINNED_WINDOW_SCHEMA_VERSION = 2;
export const PINNED_WINDOW_LEGACY_SCHEMA_VERSION = 1;
export const PINNED_WINDOW_FILE_NAME = "pinned-window.json";

export type PinnedWindowState = {
  schemaVersion: number;
  pinned: boolean;
  pageId: PinnedPageId;
  pluginId?: string;
  updatedAt: string;
};

export type PinnedWindowStateResult =
  | { ok: true; state: PinnedWindowState; warnings: string[]; migrated: boolean }
  | { ok: false; errors: string[] };

export type PinnedWindowSerialization =
  | { ok: true; json: string }
  | { ok: false; errors: string[] };

const PINNED_WINDOW_FIELDS = new Set([
  "schemaVersion",
  "pinned",
  "pageId",
  "pluginId",
  "updatedAt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 校验并归一化 pinned-window.json。
 *
 * 兼容 v1（缺 pinned、pageId 可能是旧裸值）：通过后统一输出 v2 结构，并用
 * migrated 告诉调用方需要回写文件。未知字段只记 warning，不阻塞启动。
 */
export function parsePinnedWindowState(raw: unknown): PinnedWindowStateResult {
  if (!isRecord(raw)) return { ok: false, errors: ["pinned-window.json 必须是对象"] };
  const errors: string[] = [];
  const warnings: string[] = [];

  const rawVersion = raw.schemaVersion;
  const schemaVersion = typeof rawVersion === "number" ? rawVersion : Number.NaN;
  const isLegacySchema = schemaVersion === PINNED_WINDOW_LEGACY_SCHEMA_VERSION;
  if (!isLegacySchema && schemaVersion !== PINNED_WINDOW_SCHEMA_VERSION) {
    errors.push(
      `schemaVersion 必须是 ${PINNED_WINDOW_LEGACY_SCHEMA_VERSION} 或 ${PINNED_WINDOW_SCHEMA_VERSION}`,
    );
  }

  const rawPinned = raw.pinned;
  let pinned = false;
  if (typeof rawPinned === "boolean") pinned = rawPinned;
  else if (isLegacySchema && rawPinned === undefined) {
    pinned = true;
    warnings.push("旧版 pinned-window.json 缺少 pinned，按已固定处理");
  } else errors.push("pinned 必须是布尔值");

  const normalizedPage = normalizePinnedPageId(raw.pageId);
  if (!normalizedPage.ok) errors.push(`pageId 无效：${normalizedPage.error}`);
  else if (normalizedPage.legacy) {
    warnings.push(`pageId「${String(raw.pageId)}」是旧版裸值，已归一化为 ${normalizedPage.id}`);
  }
  const pageId: PinnedPageId = normalizedPage.ok ? normalizedPage.id : "builtin:chat";
  const pagePluginId = pinnedPluginIdOf(pageId);

  const rawPluginId = raw.pluginId;
  let pluginId: string | undefined;
  if (rawPluginId !== undefined && rawPluginId !== null) {
    if (typeof rawPluginId !== "string" || !isValidPinnedPluginId(rawPluginId)) {
      errors.push("pluginId 必须是合法插件 id");
    } else pluginId = rawPluginId;
  }
  if (pagePluginId && pluginId && pagePluginId !== pluginId) {
    errors.push(`pageId 的插件「${pagePluginId}」与 pluginId「${pluginId}」不一致`);
  }
  if (pagePluginId && !pluginId) {
    pluginId = pagePluginId;
    warnings.push("已根据 pageId 补齐 pluginId");
  }
  if (!pagePluginId && pluginId) errors.push("内置固定页不应携带 pluginId");

  const rawUpdatedAt = raw.updatedAt;
  let updatedAt = "";
  if (typeof rawUpdatedAt !== "string" || !rawUpdatedAt.trim()) {
    errors.push("updatedAt 必须是非空 ISO 时间字符串");
  } else if (Number.isNaN(Date.parse(rawUpdatedAt))) {
    errors.push("updatedAt 不是有效时间");
  } else updatedAt = new Date(rawUpdatedAt).toISOString();

  for (const key of Object.keys(raw)) {
    if (!PINNED_WINDOW_FIELDS.has(key)) warnings.push(`忽略未知字段「${key}」`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    state: {
      schemaVersion: PINNED_WINDOW_SCHEMA_VERSION,
      pinned,
      pageId,
      ...(pluginId ? { pluginId } : {}),
      updatedAt,
    },
    warnings,
    migrated: isLegacySchema || (normalizedPage.ok && normalizedPage.legacy),
  };
}

export function parsePinnedWindowJson(text: string): PinnedWindowStateResult {
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, errors: ["pinned-window.json 内容为空"] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [`pinned-window.json 不是合法 JSON：${String(error)}`] };
  }
  return parsePinnedWindowState(raw);
}

/** 生成一份新的固定状态（pin/tab 切换/取消固定都走这里，保证字段齐全）。 */
export function createPinnedWindowState(
  pageId: unknown,
  options: { pinned?: boolean; now?: Date | number | string } = {},
): PinnedWindowStateResult {
  const normalized = normalizePinnedPageId(pageId);
  if (!normalized.ok) return { ok: false, errors: [normalized.error] };
  const now = options.now ?? new Date();
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) return { ok: false, errors: ["now 不是有效时间"] };
  const pluginId = pinnedPluginIdOf(normalized.id);
  return {
    ok: true,
    state: {
      schemaVersion: PINNED_WINDOW_SCHEMA_VERSION,
      pinned: options.pinned ?? true,
      pageId: normalized.id,
      ...(pluginId ? { pluginId } : {}),
      updatedAt: date.toISOString(),
    },
    warnings: [],
    migrated: normalized.legacy,
  };
}

/** 字段顺序固定，便于 Rust/前端 diff 与人工排查；结尾带换行。 */
export function serializePinnedWindowState(
  state: PinnedWindowState,
): PinnedWindowSerialization {
  const parsed = parsePinnedWindowState(state);
  if (!parsed.ok) return parsed;
  const ordered: Record<string, unknown> = {
    schemaVersion: parsed.state.schemaVersion,
    pinned: parsed.state.pinned,
    pageId: parsed.state.pageId,
    ...(parsed.state.pluginId ? { pluginId: parsed.state.pluginId } : {}),
    updatedAt: parsed.state.updatedAt,
  };
  return { ok: true, json: `${JSON.stringify(ordered, null, 2)}\n` };
}
