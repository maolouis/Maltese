// 插件目录与停用状态的共享 store。
//
// App（主 Tab 栏）和插件中心都读同一份快照；安装/卸载后由 Rust 发
// `maltese-plugins-changed`，同窗口再配合 storage 事件同步停用状态。
import { useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const DISABLED_PLUGINS_KEY = "maltese-disabled-plugins";
export const DISABLED_PLUGINS_MIGRATED_KEY = "maltese-disabled-plugins-rust-migrated-v1";
export const PLUGINS_CHANGED_EVENT = "maltese-plugins-changed";

export type PluginAction = {
  id: string;
  label: string;
  description: string;
  command: string;
  args: string[];
};

export type PluginInfo = {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage: string;
  builtin: boolean;
  locked: boolean;
  path: string | null;
  ui: string | null;
  capabilities: string[];
  actions: PluginAction[];
};

export type PluginList = {
  directory: string;
  plugins: PluginInfo[];
  errors: string[];
};

export type PluginCatalogSnapshot = {
  directory: string;
  plugins: PluginInfo[];
  errors: string[];
  disabledIds: string[];
  loading: boolean;
  loaded: boolean;
};

type DisabledStorage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

function browserStorage(): DisabledStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadDisabledPlugins(
  storage: DisabledStorage | null = browserStorage(),
): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(DISABLED_PLUGINS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === "string"))];
  } catch {
    return [];
  }
}

export type SaveDisabledPluginsResult =
  | { ok: true; ids: string[] }
  | { ok: false; ids: string[]; error: string };

export function saveDisabledPlugins(
  ids: readonly string[],
  storage: DisabledStorage | null = browserStorage(),
): SaveDisabledPluginsResult {
  const unique = [
    ...new Set(
      ids.filter((item): item is string => typeof item === "string" && item.trim().length > 0),
    ),
  ];
  if (!storage) return { ok: true, ids: unique };
  try {
    storage.setItem(DISABLED_PLUGINS_KEY, JSON.stringify(unique));
    return { ok: true, ids: unique };
  } catch (error) {
    return { ok: false, ids: unique, error: String(error) };
  }
}

export function isLegacyDisabledMigrated(
  storage: DisabledStorage | null = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(DISABLED_PLUGINS_MIGRATED_KEY) === "1";
  } catch {
    return false;
  }
}

export function markLegacyDisabledMigrated(
  storage: DisabledStorage | null = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(DISABLED_PLUGINS_MIGRATED_KEY, "1");
    return true;
  } catch {
    return false;
  }
}

export function mergeDisabledPlugins(
  primary: readonly string[],
  secondary: readonly string[],
): string[] {
  return [
    ...new Set(
      [...primary, ...secondary].filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      ),
    ),
  ];
}

export function reconcileDisabledPluginIds(
  rustDisabledIds: readonly string[] | null | undefined,
  legacyDisabledIds: readonly string[] | null | undefined,
  migrated = false,
): { disabledIds: string[]; missingInRust: string[] } {
  const hasRust = Array.isArray(rustDisabledIds);
  const rust = hasRust ? mergeDisabledPlugins(rustDisabledIds, []) : [];
  const legacy = Array.isArray(legacyDisabledIds)
    ? mergeDisabledPlugins(legacyDisabledIds, [])
    : [];
  if (migrated && hasRust) {
    return { disabledIds: rust, missingInRust: [] };
  }
  const rustSet = new Set(rust);
  const missingInRust = legacy.filter((id) => !rustSet.has(id));
  return {
    disabledIds: mergeDisabledPlugins(rust, legacy),
    missingInRust,
  };
}

let snapshot: PluginCatalogSnapshot = {
  directory: "",
  plugins: [],
  errors: [],
  disabledIds: loadDisabledPlugins(),
  loading: false,
  loaded: false,
};

const listeners = new Set<() => void>();
let listening = false;
let refreshPromise: Promise<void> | null = null;
let legacyRustSynced = false;
let storageWriteFailed = false;

function currentAuthoritativeDisabledIds(
  storage: DisabledStorage | null = browserStorage(),
): string[] {
  if (!storage || storageWriteFailed) return snapshot.disabledIds;
  return loadDisabledPlugins(storage);
}

function notify() {
  for (const listener of listeners) listener();
}

function updateDisabled(disabledIds: string[]) {
  if (
    disabledIds.length === snapshot.disabledIds.length
    && disabledIds.every((id, index) => id === snapshot.disabledIds[index])
  ) {
    return;
  }
  snapshot = { ...snapshot, disabledIds };
  notify();
}

function ensureListeners() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== DISABLED_PLUGINS_KEY && event.key !== null) return;
    storageWriteFailed = false;
    updateDisabled(loadDisabledPlugins());
  });
  // 同窗口安装/卸载后直接广播；跨窗口由 Rust emit 的同名事件兜底。
  window.addEventListener(PLUGINS_CHANGED_EVENT, () => {
    if (!storageWriteFailed) updateDisabled(loadDisabledPlugins());
    void refreshPluginCatalog();
  });
  if (isTauri()) {
    void listen(PLUGINS_CHANGED_EVENT, () => {
      if (!storageWriteFailed) updateDisabled(loadDisabledPlugins());
      void refreshPluginCatalog();
    });
    void listen<{ id?: string; state?: string }>("maltese-plugin-state-changed", (event) => {
      const id = event.payload?.id;
      const state = event.payload?.state;
      if (state === "removed" && typeof id === "string" && id) {
        forgetPluginDisabled(id);
      }
    });
  }
}

export function getPluginCatalogSnapshot(): PluginCatalogSnapshot {
  return snapshot;
}

export function subscribePluginCatalog(listener: () => void): () => void {
  ensureListeners();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePluginCatalog(): PluginCatalogSnapshot {
  return useSyncExternalStore(
    subscribePluginCatalog,
    getPluginCatalogSnapshot,
    getPluginCatalogSnapshot,
  );
}

/** 拉取插件目录；并发调用共享同一个请求，安装/卸载后可放心重复刷新。 */
export function refreshPluginCatalog(): Promise<void> {
  if (!isTauri()) {
    if (!snapshot.loaded) {
      snapshot = { ...snapshot, loaded: true, loading: false };
      notify();
    }
    return Promise.resolve();
  }
  if (refreshPromise) return refreshPromise;
  if (!legacyRustSynced) {
    legacyRustSynced = true;
    if (!isLegacyDisabledMigrated()) {
      const localDisabled = loadDisabledPlugins();
      if (localDisabled.length > 0) {
        void invoke("sync_disabled_plugins", { ids: localDisabled })
          .then(() => {
            markLegacyDisabledMigrated();
          })
          .catch(() => {
            legacyRustSynced = false;
          });
      } else {
        markLegacyDisabledMigrated();
      }
    }
  }
  snapshot = { ...snapshot, loading: true };
  notify();
  refreshPromise = Promise.all([
    invoke<PluginList>("list_plugins"),
    storageWriteFailed
      ? invoke<string[]>("get_disabled_plugins").catch(() => null)
      : Promise.resolve(null),
  ])
    .then(([next, rustDisabled]) => {
      let disabledIds = storageWriteFailed ? snapshot.disabledIds : loadDisabledPlugins();
      if (Array.isArray(rustDisabled)) {
        disabledIds = mergeDisabledPlugins(rustDisabled, []);
        const repaired = saveDisabledPlugins(disabledIds);
        storageWriteFailed = !repaired.ok;
      }
      snapshot = {
        directory: next?.directory ?? "",
        plugins: Array.isArray(next?.plugins) ? next.plugins : [],
        errors: Array.isArray(next?.errors) ? next.errors : [],
        disabledIds,
        loading: false,
        loaded: true,
      };
    })
    .catch((error) => {
      snapshot = {
        ...snapshot,
        errors: [`插件列表读取失败：${String(error)}`],
        loading: false,
        loaded: true,
      };
    })
    .finally(() => {
      refreshPromise = null;
      notify();
    });
  return refreshPromise;
}

/** 停用/启用只写 `maltese-disabled-plugins`，不碰 Tab 显隐偏好。 */
export function setPluginDisabled(id: string, disabled: boolean): SaveDisabledPluginsResult {
  const base = currentAuthoritativeDisabledIds();
  const next = disabled
    ? mergeDisabledPlugins(base, [id])
    : base.filter((item) => item !== id);
  const saved = saveDisabledPlugins(next);
  storageWriteFailed = !saved.ok;
  snapshot = { ...snapshot, disabledIds: saved.ids };
  notify();
  return saved;
}

/**
 * 卸载插件后清掉它的停用标记。
 *
 * 停用状态是“用户显式选择”，卸载时应一并作废；否则重装同一插件会继承
 * 旧的 disabled id，默认变成停用，和“重装即新装”的预期不符。
 */
export function forgetPluginDisabled(id: string): SaveDisabledPluginsResult {
  const base = currentAuthoritativeDisabledIds();
  if (!base.includes(id)) return { ok: true, ids: base };
  const next = base.filter((item) => item !== id);
  const saved = saveDisabledPlugins(next);
  storageWriteFailed = !saved.ok;
  snapshot = { ...snapshot, disabledIds: saved.ids };
  notify();
  return saved;
}

/** 安装/卸载后兜底广播一次；Rust 侧也会 emit 同名事件。 */
export function notifyPluginsChanged() {
  if (!storageWriteFailed) updateDisabled(loadDisabledPlugins());
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PLUGINS_CHANGED_EVENT));
  } else {
    notify();
  }
}
