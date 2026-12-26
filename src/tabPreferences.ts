// Tab 显隐偏好与统一 Tab 模型。
//
// 只存用户“显式选择”：内置 Tab 缺省可见，插件 Tab 缺省隐藏，插件中心
// 固定可见。偏好统一放在 `maltese-island-tabs-v1`，同一个窗口用自定义
// 事件、跨窗口用 localStorage 的 storage 事件同步。
import { useSyncExternalStore } from "react";
import { isPluginIntegrityBlocked } from "./pluginIntegrity.ts";
import { isBuiltinTabSupportedOnPlatform, isPluginSupportedOnPlatform, isMac } from "./platformCapabilities.ts";

export const TAB_PREFERENCES_KEY = "maltese-island-tabs-v1";
export const TAB_PREFERENCES_EVENT = "maltese-tab-preferences-updated";
export const PLUGIN_TAB_PREFIX = "plugin:";

/** 主 Tab 栏里的内置页签顺序；设置/消息/引导不是常驻页签。 */
export const BUILTIN_TAB_IDS = [
  "todo",
  "music",
  "clipboard",
  "assistant",
  "chat",
  "plugins",
] as const;

export type BuiltinTabId = (typeof BUILTIN_TAB_IDS)[number];
export type PluginTabId = `${typeof PLUGIN_TAB_PREFIX}${string}`;
export type TabId = BuiltinTabId | PluginTabId;
export type TabKind = "builtin" | "plugin";

/** 固定可见、不允许隐藏的内置页签。 */
export const FIXED_TAB_IDS: readonly BuiltinTabId[] = ["plugins"];

/** 已被邀请制 relation 取代的旧插件，不再生成页签。 */
const LEGACY_PLUGIN_TAB_IDS = new Set(["relationship"]);

export type TabDescriptor = {
  id: TabId;
  label: string;
  kind: TabKind;
  /** 插件中心固定可见，不显示隐藏入口。 */
  fixed?: boolean;
  /** `plugin:` 页签对应的插件 id。 */
  hostPluginId?: string;
  /** `ui: "host"` 或第三方 HTML 页面路径；PluginTabPage 据此选择渲染方式。 */
  pluginUi?: string | null;
};

export type TabPreferences = {
  version: 1;
  visibility: Record<string, boolean>;
  lastPage?: string;
};

export type PluginCatalogEntry = {
  id: string;
  name: string;
  ui?: string | null;
  builtin?: boolean;
  integrity?: string | null;
};

export type TabPluginEntry = {
  id: string;
  name: string;
  ui: string;
};

export type TabPreferenceStorage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

export const TRANSIENT_PAGES = ["layout", "qq", "onboarding", "diary"] as const;

export function pluginTabId(pluginId: string): PluginTabId {
  return `${PLUGIN_TAB_PREFIX}${pluginId}`;
}

export function isBuiltinTabId(value: string): value is BuiltinTabId {
  return (BUILTIN_TAB_IDS as readonly string[]).includes(value);
}

export function isPluginTabId(value: string): value is PluginTabId {
  return value.startsWith(PLUGIN_TAB_PREFIX) && value.length > PLUGIN_TAB_PREFIX.length;
}

/** 只有内置页签和插件页签能被“记住为上次页面”。 */
export function isPersistablePage(value: string): value is TabId {
  return isBuiltinTabId(value) || isPluginTabId(value);
}

export function isTransientPage(value: string): boolean {
  return (TRANSIENT_PAGES as readonly string[]).includes(value);
}

export function emptyTabPreferences(): TabPreferences {
  return { version: 1, visibility: {}, lastPage: undefined };
}

function clonePreferences(preferences: TabPreferences): TabPreferences {
  return {
    version: 1,
    visibility: { ...preferences.visibility, plugins: true },
    lastPage: preferences.lastPage,
  };
}

/** 损坏、旧版本、字段类型不对时整体回退为空偏好，不阻塞启动。 */
export function normalizeTabPreferences(raw: unknown): TabPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyTabPreferences();
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) {
    return emptyTabPreferences();
  }
  const rawVisibility = record.visibility;
  if (!rawVisibility || typeof rawVisibility !== "object" || Array.isArray(rawVisibility)) {
    return emptyTabPreferences();
  }
  const visibility: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(rawVisibility as Record<string, unknown>)) {
    if (typeof value === "boolean") visibility[key] = value;
  }
  // 插件中心固定可见，任何旧数据里的 false 都无效。
  visibility.plugins = true;
  const lastPage = typeof record.lastPage === "string" && isPersistablePage(record.lastPage)
    ? record.lastPage
    : undefined;
  return { version: 1, visibility, lastPage };
}

function browserStorage(): TabPreferenceStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readTabPreferences(
  storage: TabPreferenceStorage | null = browserStorage(),
): TabPreferences {
  if (!storage) return emptyTabPreferences();
  try {
    const raw = storage.getItem(TAB_PREFERENCES_KEY);
    if (!raw) return emptyTabPreferences();
    return normalizeTabPreferences(JSON.parse(raw) as unknown);
  } catch {
    return emptyTabPreferences();
  }
}

/** 写回前统一 normalize，保证固定页签和非法上次页面不会落盘。 */
export function writeTabPreferences(
  preferences: TabPreferences,
  storage: TabPreferenceStorage | null = browserStorage(),
): TabPreferences {
  const normalized = normalizeTabPreferences(preferences);
  if (!storage) return normalized;
  try {
    storage.setItem(TAB_PREFERENCES_KEY, JSON.stringify(normalized));
  } catch {
    // localStorage 不可写时仍然使用内存里的偏好。
  }
  return normalized;
}

/** 固定页签忽略隐藏操作；未知页签不写偏好。 */
export function applyTabVisibility(
  preferences: TabPreferences,
  tabId: string,
  visible: boolean,
): TabPreferences {
  if (!isPersistablePage(tabId) || (FIXED_TAB_IDS as readonly string[]).includes(tabId)) {
    return preferences;
  }
  const next = clonePreferences(preferences);
  next.visibility[tabId] = visible;
  return next;
}

export function applyLastPage(preferences: TabPreferences, page: string): TabPreferences {
  if (!isPersistablePage(page) || preferences.lastPage === page) {
    return preferences;
  }
  return { version: 1, visibility: { ...preferences.visibility, plugins: true }, lastPage: page };
}

/** 卸载插件后清掉它的 Tab 显隐；如果上次停在该页也一起清空。 */
export function forgetPluginTab(preferences: TabPreferences, pluginId: string): TabPreferences {
  const tabId = pluginTabId(pluginId);
  if (!(tabId in preferences.visibility) && preferences.lastPage !== tabId) {
    return preferences;
  }
  const visibility = { ...preferences.visibility };
  delete visibility[tabId];
  visibility.plugins = true;
  return {
    version: 1,
    visibility,
    lastPage: preferences.lastPage === tabId ? undefined : preferences.lastPage,
  };
}

export function isTabVisible(
  preferences: TabPreferences,
  tabId: string,
  kind: TabKind,
): boolean {
  if ((FIXED_TAB_IDS as readonly string[]).includes(tabId)) return true;
  const saved = preferences.visibility[tabId];
  if (typeof saved === "boolean") return saved;
  return kind === "builtin";
}

/**
 * 所有带界面的插件都生成主栏页签：`ui: "host"` 由宿主渲染，第三方 HTML
 * 由 PluginTabPage 用 iframe 渲染。旧 `relationship` 已被 relation 取代，
 * 继续过滤；停用插件只过滤页签，不删除偏好。
 */
export function selectUiTabPlugins(
  plugins: readonly PluginCatalogEntry[],
  disabledIds: readonly string[] = [],
  mac: boolean = isMac,
): TabPluginEntry[] {
  const disabled = new Set(disabledIds);
  const seen = new Set<string>();
  const result: TabPluginEntry[] = [];
  for (const plugin of plugins) {
    const id = plugin.id.trim();
    if (!id || seen.has(id) || disabled.has(id) || LEGACY_PLUGIN_TAB_IDS.has(id)) continue;
    if (!isPluginSupportedOnPlatform(id, mac)) continue;
    if (isPluginIntegrityBlocked(plugin)) continue;
    const ui = typeof plugin.ui === "string" ? plugin.ui.trim() : "";
    if (!ui) continue;
    seen.add(id);
    result.push({ id, name: plugin.name.trim() || id, ui });
  }
  return result;
}

export type BuildTabsOptions = {
  builtinLabels: Record<BuiltinTabId, string>;
  /** 已安装插件（可包含无界面/停用插件，buildTabs 会自行过滤）。 */
  plugins: readonly PluginCatalogEntry[];
  /** 停用插件：只过滤页签，不删除偏好。 */
  disabledIds?: readonly string[];
  preferences: TabPreferences;
  /** 平台能力过滤（默认运行时平台，单测可显式注入）。 */
  mac?: boolean;
};

export function buildTabs({
  builtinLabels,
  plugins,
  disabledIds = [],
  preferences,
  mac = isMac,
}: BuildTabsOptions): TabDescriptor[] {
  const tabs: TabDescriptor[] = [];
  for (const id of BUILTIN_TAB_IDS) {
    if (!isBuiltinTabSupportedOnPlatform(id, mac)) continue;
    if (!isTabVisible(preferences, id, "builtin")) continue;
    tabs.push({
      id,
      label: builtinLabels[id],
      kind: "builtin",
      fixed: (FIXED_TAB_IDS as readonly string[]).includes(id),
    });
  }
  for (const plugin of selectUiTabPlugins(plugins, disabledIds, mac)) {
    const id = pluginTabId(plugin.id);
    if (!isTabVisible(preferences, id, "plugin")) continue;
    tabs.push({
      id,
      label: plugin.name,
      kind: "plugin",
      hostPluginId: plugin.id,
      pluginUi: plugin.ui,
    });
  }
  return tabs;
}

/** 第一个可见内置页签 → 第一个可见插件页签 → 插件中心。 */
export function resolveFallbackTab(tabs: readonly TabDescriptor[]): TabId {
  const builtin = tabs.find((tab) => tab.kind === "builtin");
  if (builtin) return builtin.id;
  const plugin = tabs.find((tab) => tab.kind === "plugin");
  return plugin ? plugin.id : "plugins";
}

/**
 * 当前页是否要回退。插件目录未加载完时先不判插件页，避免启动瞬间误跳。
 * 设置/消息/引导是临时页，不参与常驻页签校验。
 */
export function shouldResetPage(
  page: string,
  tabs: readonly TabDescriptor[],
  options: { catalogLoaded?: boolean } = {},
): boolean {
  if (isTransientPage(page)) return false;
  if (isPluginTabId(page) && options.catalogLoaded === false) return false;
  return !tabs.some((tab) => tab.id === page);
}

/** 上次所在页只在它仍可见时恢复；否则交给调用方回退。 */
export function initialPageFromPreferences(
  preferences: TabPreferences,
  mac: boolean = isMac,
): TabId | null {
  const page = preferences.lastPage;
  if (!page || !isPersistablePage(page)) return null;
  if (isBuiltinTabId(page)) {
    if (!isBuiltinTabSupportedOnPlatform(page, mac)) return null;
    return isTabVisible(preferences, page, "builtin") ? page : null;
  }
  if (isPluginTabId(page) && !isPluginSupportedOnPlatform(page.slice(PLUGIN_TAB_PREFIX.length), mac)) return null;
  return isTabVisible(preferences, page, "plugin") ? page : null;
}

let currentPreferences: TabPreferences | null = null;
const listeners = new Set<() => void>();
let listening = false;

function notify() {
  for (const listener of listeners) listener();
}

function ensureListeners() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== TAB_PREFERENCES_KEY && event.key !== null) return;
    currentPreferences = readTabPreferences();
    notify();
  });
  window.addEventListener(TAB_PREFERENCES_EVENT, () => {
    currentPreferences = readTabPreferences();
    notify();
  });
}

export function getTabPreferencesSnapshot(): TabPreferences {
  if (!currentPreferences) currentPreferences = readTabPreferences();
  return currentPreferences;
}

export function subscribeTabPreferences(listener: () => void): () => void {
  ensureListeners();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTabPreferences(): TabPreferences {
  return useSyncExternalStore(
    subscribeTabPreferences,
    getTabPreferencesSnapshot,
    getTabPreferencesSnapshot,
  );
}

function commit(next: TabPreferences) {
  const previous = getTabPreferencesSnapshot();
  if (next === previous) return;
  currentPreferences = writeTabPreferences(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(TAB_PREFERENCES_EVENT));
  } else {
    notify();
  }
}

/** 隐藏/显示页签；`plugins` 固定页签会被忽略。 */
export function setTabVisibility(tabId: string, visible: boolean) {
  commit(applyTabVisibility(getTabPreferencesSnapshot(), tabId, visible));
}

export function setLastPage(page: string) {
  commit(applyLastPage(getTabPreferencesSnapshot(), page));
}

export function forgetPluginTabPreference(pluginId: string) {
  commit(forgetPluginTab(getTabPreferencesSnapshot(), pluginId));
}
