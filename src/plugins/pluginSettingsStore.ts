// 插件 UI 偏好独立命名空间。
//
// 统一设置（`focusd-island-settings`）只放主软件/桌宠通用项；每个插件自己的
// 开关、条数、辅助线等偏好统一写在 `maltese-plugin-ui-settings-v1`，按插件 id
// 分命名空间。这样统一设置「恢复默认」不会误伤插件设置，卸载插件时也能只清掉
// 该插件自己的命名空间。
import { useCallback, useMemo, useSyncExternalStore } from "react";

export const PLUGIN_SETTINGS_KEY = "maltese-plugin-ui-settings-v1";
export const PLUGIN_SETTINGS_EVENT = "maltese-plugin-settings-updated";

export type PluginSettingsDocument = {
  version: 1;
  plugins: Record<string, Record<string, unknown>>;
};

export type PluginSettingsStorage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

/** 共享空对象：没有命名空间时保证快照引用稳定。 */
const EMPTY_NAMESPACE: Record<string, unknown> = Object.freeze({});

/** 不落盘原型链相关的键，避免损坏的 JSON 改到对象原型。 */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function emptyPluginSettings(): PluginSettingsDocument {
  return { version: 1, plugins: {} };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 损坏、旧版本、字段类型不对时整体回退为空文档，不阻塞启动。 */
export function normalizePluginSettings(raw: unknown): PluginSettingsDocument {
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.plugins)) {
    return emptyPluginSettings();
  }
  const plugins: Record<string, Record<string, unknown>> = {};
  for (const [pluginId, namespace] of Object.entries(raw.plugins)) {
    if (!pluginId || UNSAFE_KEYS.has(pluginId) || !isPlainObject(namespace)) continue;
    const values: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(namespace)) {
      if (UNSAFE_KEYS.has(key)) continue;
      if (value === undefined) continue;
      values[key] = value;
    }
    plugins[pluginId] = values;
  }
  return { version: 1, plugins };
}

function browserStorage(): PluginSettingsStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readPluginSettings(
  storage: PluginSettingsStorage | null = browserStorage(),
): PluginSettingsDocument {
  if (!storage) return emptyPluginSettings();
  try {
    const raw = storage.getItem(PLUGIN_SETTINGS_KEY);
    if (!raw) return emptyPluginSettings();
    return normalizePluginSettings(JSON.parse(raw) as unknown);
  } catch {
    return emptyPluginSettings();
  }
}

/** 写回前统一 normalize，保证只有合法命名空间落盘。 */
export function writePluginSettings(
  document: PluginSettingsDocument,
  storage: PluginSettingsStorage | null = browserStorage(),
): PluginSettingsDocument {
  const normalized = normalizePluginSettings(document);
  if (!storage) return normalized;
  try {
    storage.setItem(PLUGIN_SETTINGS_KEY, JSON.stringify(normalized));
  } catch {
    // localStorage 不可写时仍然使用内存里的设置。
  }
  return normalized;
}

/** 读单个插件的命名空间；没有时返回共享空对象，避免每次渲染换引用。 */
export function readPluginSettingsNamespace(
  pluginId: string,
  storage: PluginSettingsStorage | null = browserStorage(),
): Record<string, unknown> {
  if (!pluginId) return EMPTY_NAMESPACE;
  return readPluginSettings(storage).plugins[pluginId] ?? EMPTY_NAMESPACE;
}

export function hasPluginSettingsNamespace(
  pluginId: string,
  storage: PluginSettingsStorage | null = browserStorage(),
): boolean {
  return Boolean(pluginId) && pluginId in readPluginSettings(storage).plugins;
}

/** 纯函数写入：只合并指定插件命名空间，不覆盖其它插件。 */
export function writePluginSettingsNamespace(
  pluginId: string,
  patch: Record<string, unknown>,
  storage: PluginSettingsStorage | null = browserStorage(),
): PluginSettingsDocument {
  const current = readPluginSettings(storage);
  return writePluginSettings(
    { version: 1, plugins: { ...current.plugins, [pluginId]: { ...(current.plugins[pluginId] ?? {}), ...patch } } },
    storage,
  );
}

export function clearPluginSettingsNamespace(
  document: PluginSettingsDocument,
  pluginId: string,
): PluginSettingsDocument {
  if (!(pluginId in document.plugins)) return document;
  const plugins = { ...document.plugins };
  delete plugins[pluginId];
  return { version: 1, plugins };
}

function notify() {
  revision += 1;
  for (const listener of listeners) listener();
}

let cachedDocument: PluginSettingsDocument | null = null;
let revision = 0;
const listeners = new Set<() => void>();
let listening = false;

function refreshDocument() {
  cachedDocument = readPluginSettings();
  notify();
}

function ensureListeners() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== PLUGIN_SETTINGS_KEY && event.key !== null) return;
    refreshDocument();
  });
  window.addEventListener(PLUGIN_SETTINGS_EVENT, refreshDocument);
}

export function getPluginSettingsDocument(): PluginSettingsDocument {
  if (!cachedDocument) cachedDocument = readPluginSettings();
  return cachedDocument;
}

export function getPluginSettingsRevision(): number {
  return revision;
}

export function subscribePluginSettings(listener: () => void): () => void {
  ensureListeners();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function commit(next: PluginSettingsDocument) {
  cachedDocument = writePluginSettings(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PLUGIN_SETTINGS_EVENT));
  } else {
    notify();
  }
}

/** 合并写入单个插件命名空间；同窗口广播、跨窗口靠 storage 事件同步。 */
export function setPluginSettingsValues(pluginId: string, patch: Record<string, unknown>) {
  const id = pluginId.trim();
  if (!id) return;
  const current = getPluginSettingsDocument();
  const existing = current.plugins[id] ?? EMPTY_NAMESPACE;
  const next: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  commit({ version: 1, plugins: { ...current.plugins, [id]: next } });
}

/** 卸载插件时清掉它自己的命名空间；其它插件与统一设置不受影响。 */
export function clearPluginUiSettings(pluginId: string, storage?: PluginSettingsStorage | null): boolean {
  const id = pluginId.trim();
  if (!id) return false;
  if (storage !== undefined) {
    const current = readPluginSettings(storage);
    if (!(id in current.plugins)) return false;
    writePluginSettings(clearPluginSettingsNamespace(current, id), storage);
    return true;
  }
  const current = getPluginSettingsDocument();
  if (!(id in current.plugins)) return false;
  commit(clearPluginSettingsNamespace(current, id));
  return true;
}

/**
 * 用默认值补全并校正类型：只有默认值是 boolean/number/string 时才接受同类型的
 * 已存值，损坏或手改的数据不会把开关变成字符串真值。
 */
export function mergePluginSettings<T extends object>(
  defaults: T,
  stored: Record<string, unknown> | undefined,
): T {
  const fallbackRecord = defaults as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...fallbackRecord };
  if (!stored) return merged as T;
  for (const key of Object.keys(fallbackRecord)) {
    if (!(key in stored)) continue;
    const fallback = fallbackRecord[key];
    const value = stored[key];
    if (typeof fallback === "boolean") {
      if (typeof value === "boolean") merged[key] = value;
    } else if (typeof fallback === "number") {
      if (typeof value === "number" && Number.isFinite(value)) merged[key] = value;
    } else if (typeof fallback === "string") {
      if (typeof value === "string") merged[key] = value;
    } else if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged as T;
}

export type PluginUiSettingsHandle<T extends object> = {
  settings: T;
  update: (patch: Partial<T>) => void;
  reset: () => void;
};

/** 订阅某个插件的设置；组件只读合并后的值，写入走独立命名空间。 */
export function usePluginUiSettings<T extends object>(
  pluginId: string,
  defaults: T,
): PluginUiSettingsHandle<T> {
  const currentRevision = useSyncExternalStore(
    subscribePluginSettings,
    getPluginSettingsRevision,
    getPluginSettingsRevision,
  );
  const stored = getPluginSettingsDocument().plugins[pluginId];
  const settings = useMemo(
    () => mergePluginSettings(defaults, stored),
    // revision 变化时 stored 也换了引用；defaults 通常是模块级常量。
    [currentRevision, pluginId, stored, defaults],
  );
  const update = useCallback(
    (patch: Partial<T>) => setPluginSettingsValues(pluginId, patch as Record<string, unknown>),
    [pluginId],
  );  const reset = useCallback(() => clearPluginUiSettings(pluginId), [pluginId]);
  return { settings, update, reset };
}
