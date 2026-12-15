// 插件目录与停用状态的共享 store。
//
// App（主 Tab 栏）和插件中心都读同一份快照；安装/卸载后由 Rust 发
// `maltese-plugins-changed`，同窗口再配合 storage 事件同步停用状态。
import { useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const DISABLED_PLUGINS_KEY = "maltese-disabled-plugins";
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

export function saveDisabledPlugins(
  ids: readonly string[],
  storage: DisabledStorage | null = browserStorage(),
) {
  if (!storage) return;
  try {
    storage.setItem(DISABLED_PLUGINS_KEY, JSON.stringify([...new Set(ids)]));
  } catch {
    // 停用状态写不进去时仍然按内存快照工作。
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
): { disabledIds: string[]; missingInRust: string[] } {
  const rust = Array.isArray(rustDisabledIds)
    ? mergeDisabledPlugins(rustDisabledIds, [])
    : [];
  const legacy = Array.isArray(legacyDisabledIds)
    ? mergeDisabledPlugins(legacyDisabledIds, [])
    : [];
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
    updateDisabled(loadDisabledPlugins());
  });
  // 同窗口安装/卸载后直接广播；跨窗口由 Rust emit 的同名事件兜底。
  window.addEventListener(PLUGINS_CHANGED_EVENT, () => {
    updateDisabled(loadDisabledPlugins());
    void refreshPluginCatalog();
  });
  if (isTauri()) {
    void listen(PLUGINS_CHANGED_EVENT, () => {
      updateDisabled(loadDisabledPlugins());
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
    const localDisabled = loadDisabledPlugins();
    if (localDisabled.length > 0) {
      void invoke("sync_disabled_plugins", { ids: localDisabled }).catch(() => {
        legacyRustSynced = false;
      });
    }
  }
  snapshot = { ...snapshot, loading: true };
  notify();
  refreshPromise = invoke<PluginList>("list_plugins")
    .then((next) => {
      snapshot = {
        directory: next?.directory ?? "",
        plugins: Array.isArray(next?.plugins) ? next.plugins : [],
        errors: Array.isArray(next?.errors) ? next.errors : [],
        disabledIds: loadDisabledPlugins(),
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
export function setPluginDisabled(id: string, disabled: boolean) {
  const base = mergeDisabledPlugins(snapshot.disabledIds, loadDisabledPlugins());
  const next = disabled
    ? mergeDisabledPlugins(base, [id])
    : base.filter((item) => item !== id);
  saveDisabledPlugins(next);
  snapshot = { ...snapshot, disabledIds: next };
  notify();
}

/**
 * 卸载插件后清掉它的停用标记。
 *
 * 停用状态是“用户显式选择”，卸载时应一并作废；否则重装同一插件会继承
 * 旧的 disabled id，默认变成停用，和“重装即新装”的预期不符。
 */
export function forgetPluginDisabled(id: string) {
  // 合并内存与落盘两份状态，避免另一个窗口刚写入的停用标记被漏掉。
  const disabledIds = [...new Set([...snapshot.disabledIds, ...loadDisabledPlugins()])];
  if (!disabledIds.includes(id)) return;
  const next = disabledIds.filter((item) => item !== id);
  saveDisabledPlugins(next);
  snapshot = { ...snapshot, disabledIds: next };
  notify();
}

/** 安装/卸载后兜底广播一次；Rust 侧也会 emit 同名事件。 */
export function notifyPluginsChanged() {
  updateDisabled(loadDisabledPlugins());
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PLUGINS_CHANGED_EVENT));
  } else {
    notify();
  }
}
