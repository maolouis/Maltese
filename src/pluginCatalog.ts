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
  schemaVersion: number;
  trust: "preset" | "official" | "local" | string;
  integrity: "ok" | "modified" | "missing" | "unknown" | string;
};

export type PluginPermissionDiff = {
  addedCapabilities: string[];
  removedCapabilities: string[];
  actionsAdded: string[];
  actionsChanged: string[];
  uiChanged: boolean;
};

export type PluginPackagePreview = {
  sourceKind: "zip" | "folder" | string;
  packageSha256: string;
  manifestSha256: string;
  treeSha256: string;
  id: string;
  name: string;
  version: string;
  schemaVersion: number;
  description: string;
  author: string;
  homepage: string;
  license: string;
  uiDeclared: string;
  capabilities: string[];
  actions: PluginAction[];
  trust: string;
  existingVersion: string | null;
  existingInstalled: boolean;
  nextAction: "install" | "upgrade" | "downgrade" | "repair" | "blocked" | string;
  permissionDiff: PluginPermissionDiff;
  requiresConsent: boolean;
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
  disabledError: string | null;
  fallbackProfile: boolean;
  loading: boolean;
  loaded: boolean;
};

export type DisabledPluginState = {
  disabledIds: string[];
  migrated: boolean;
  fallbackProfile?: boolean;
};

export type LegacyDisabledReadResult = {
  ok: boolean;
  ids: string[];
  error: string | null;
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

export function readLegacyDisabledPlugins(
  storage: DisabledStorage | null = browserStorage(),
): LegacyDisabledReadResult {
  if (!storage) {
    return { ok: false, ids: [], error: "localStorage 不可用" };
  }
  try {
    const raw = storage.getItem(DISABLED_PLUGINS_KEY);
    if (raw === null || raw === "") {
      return { ok: true, ids: [], error: null };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { ok: false, ids: [], error: "本地停用名单格式损坏" };
    }
    return {
      ok: true,
      ids: [
        ...new Set(
          parsed.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0,
          ),
        ),
      ],
      error: null,
    };
  } catch (error) {
    return { ok: false, ids: [], error: String(error) };
  }
}

export function loadDisabledPlugins(
  storage: DisabledStorage | null = browserStorage(),
): string[] {
  return readLegacyDisabledPlugins(storage).ids;
}

export type SaveDisabledPluginsResult =
  | { ok: true; ids: string[] }
  | { ok: false; ids: string[]; error: string };

export type SaveMigrationFlagResult =
  | { ok: true }
  | { ok: false; error: string };

export function saveDisabledPlugins(
  ids: readonly string[],
  storage: DisabledStorage | null = browserStorage(),
): SaveDisabledPluginsResult {
  const unique = [
    ...new Set(
      ids.filter((item): item is string => typeof item === "string" && item.trim().length > 0),
    ),
  ];
  if (!storage) {
    return { ok: false, ids: unique, error: "localStorage 不可用" };
  }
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
): SaveMigrationFlagResult {
  if (!storage) return { ok: false, error: "localStorage 不可用" };
  try {
    storage.setItem(DISABLED_PLUGINS_MIGRATED_KEY, "1");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error) };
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

export type ResolveCatalogDisabledResult = {
  disabledIds: string[];
  migrated: boolean;
  fallbackProfile: boolean;
  repairError: string | null;
};

export function resolveAuthoritativeCatalogDisabled(input: {
  rustState: DisabledPluginState | null;
  localRead: LegacyDisabledReadResult;
  currentSnapshotDisabled: readonly string[];
  localMigrated: boolean;
  saveMirror: (ids: readonly string[]) => SaveDisabledPluginsResult;
  markMigrated: () => SaveMigrationFlagResult;
}): ResolveCatalogDisabledResult {
  if (!input.rustState) {
    return {
      disabledIds: mergeDisabledPlugins(input.currentSnapshotDisabled, input.localRead.ids),
      migrated: input.localMigrated,
      fallbackProfile: false,
      repairError: input.localRead.error
        ? `无法读取桌面端停用状态，且本地镜像读取失败：${input.localRead.error}`
        : "无法读取桌面端停用状态，已保留已知拦截名单",
    };
  }
  const rustIds = mergeDisabledPlugins(input.rustState.disabledIds, []);
  const fallbackProfile = Boolean(input.rustState.fallbackProfile);
  if (input.rustState.migrated) {
    let repairError: string | null = null;
    if (!fallbackProfile && !input.localMigrated) {
      const marked = input.markMigrated();
      if (!marked.ok) repairError = `迁移标记写入失败：${marked.error}`;
    }
    if (!fallbackProfile) {
      if (!input.localRead.ok) {
        repairError = repairError
          ? `${repairError}；本地镜像读取失败：${input.localRead.error}`
          : `本地镜像读取失败：${input.localRead.error}`;
      }
      const localUnique = mergeDisabledPlugins(input.localRead.ids, []);
      const sameSet =
        rustIds.length === localUnique.length &&
        rustIds.every((id) => localUnique.includes(id));
      if (!input.localRead.ok || !sameSet) {
        const repaired = input.saveMirror(rustIds);
        if (!repaired.ok) {
          repairError = repairError
            ? `${repairError}；本地镜像修复失败：${repaired.error}`
            : `本地镜像修复失败：${repaired.error}`;
        }
      }
    }
    return { disabledIds: rustIds, migrated: true, fallbackProfile, repairError };
  }
  const pendingError = fallbackProfile
    ? "当前使用临时备用配置启动，暂不标记旧版停用名单迁移完成"
    : !input.localRead.ok
      ? `本地停用名单读取失败（${input.localRead.error}），暂保持待迁移状态`
      : null;
  return {
    disabledIds: mergeDisabledPlugins(
      mergeDisabledPlugins(rustIds, input.currentSnapshotDisabled),
      input.localRead.ids,
    ),
    migrated: false,
    fallbackProfile,
    repairError: pendingError,
  };
}

let snapshot: PluginCatalogSnapshot = {
  directory: "",
  plugins: [],
  errors: [],
  disabledIds: loadDisabledPlugins(),
  disabledError: null,
  fallbackProfile: false,
  loading: false,
  loaded: false,
};

const listeners = new Set<() => void>();
let listening = false;
let refreshPromise: Promise<void> | null = null;
let storageWriteFailed = false;

function currentAuthoritativeDisabledIds(
  storage: DisabledStorage | null = browserStorage(),
): string[] {
  if (!storage || storageWriteFailed) return snapshot.disabledIds;
  const read = readLegacyDisabledPlugins(storage);
  return read.ok ? read.ids : snapshot.disabledIds;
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
    const read = readLegacyDisabledPlugins();
    if (read.ok) updateDisabled(read.ids);
    if (isTauri()) void refreshPluginCatalog();
  });
  // 同窗口安装/卸载后直接广播；跨窗口由 Rust emit 的同名事件兜底。
  window.addEventListener(PLUGINS_CHANGED_EVENT, () => {
    if (!storageWriteFailed) {
      const read = readLegacyDisabledPlugins();
      if (read.ok) updateDisabled(read.ids);
    }
    void refreshPluginCatalog();
  });
  if (isTauri()) {
    void listen(PLUGINS_CHANGED_EVENT, () => {
      if (!storageWriteFailed) {
        const read = readLegacyDisabledPlugins();
        if (read.ok) updateDisabled(read.ids);
      }
      void refreshPluginCatalog();
    });
    void listen<{ id?: string; state?: string }>("maltese-plugin-state-changed", (event) => {
      const id = event.payload?.id;
      const state = event.payload?.state;
      if (state === "removed" && typeof id === "string" && id) {
        forgetPluginDisabled(id);
      }
      if (state === "enabled" || state === "disabled" || state === "removed" || state === "upgraded") {
        void refreshPluginCatalog();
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

export async function fetchRustDisabledState(): Promise<DisabledPluginState | null> {
  try {
    const state = await invoke<DisabledPluginState>("get_disabled_plugin_state");
    if (state && Array.isArray(state.disabledIds)) {
      return {
        disabledIds: mergeDisabledPlugins(state.disabledIds, []),
        migrated: Boolean(state.migrated),
        fallbackProfile: Boolean(state.fallbackProfile),
      };
    }
  } catch {
    // 兼容只注册了 get_disabled_plugins 的测试或旧环境。
  }
  try {
    const ids = await invoke<string[]>("get_disabled_plugins");
    if (Array.isArray(ids)) {
      return {
        disabledIds: mergeDisabledPlugins(ids, []),
        migrated: isLegacyDisabledMigrated(),
        fallbackProfile: false,
      };
    }
  } catch {
    return null;
  }
  return null;
}

/** 拉取插件目录与 Rust 权威停用名单；并发调用共享同一个请求。 */
export function refreshPluginCatalog(): Promise<void> {
  if (!isTauri()) {
    if (!snapshot.loaded) {
      snapshot = { ...snapshot, loaded: true, loading: false };
      notify();
    }
    return Promise.resolve();
  }
  if (refreshPromise) return refreshPromise;
  snapshot = { ...snapshot, loading: true };
  notify();
  refreshPromise = Promise.all([
    invoke<PluginList>("list_plugins").then(
      (list) => ({ ok: true as const, list }),
      (error) => ({ ok: false as const, error }),
    ),
    fetchRustDisabledState(),
  ])
    .then(async ([listResult, initialRustState]) => {
      const localRead = readLegacyDisabledPlugins();
      let rustState = initialRustState;
      let syncError: string | null = null;
      if (rustState && !rustState.migrated && !rustState.fallbackProfile && localRead.ok) {
        try {
          const syncedIds = await invoke<string[]>("sync_disabled_plugins", {
            ids: localRead.ids,
            finalizeMigration: true,
          });
          rustState = {
            disabledIds: Array.isArray(syncedIds)
              ? mergeDisabledPlugins(syncedIds, [])
              : mergeDisabledPlugins(rustState.disabledIds, localRead.ids),
            migrated: true,
            fallbackProfile: false,
          };
        } catch (error) {
          syncError = `停用状态同步桌面端失败：${String(error)}`;
        }
      }
      const resolved = resolveAuthoritativeCatalogDisabled({
        rustState,
        localRead,
        currentSnapshotDisabled: snapshot.disabledIds,
        localMigrated: isLegacyDisabledMigrated(),
        saveMirror: (ids) => saveDisabledPlugins(ids),
        markMigrated: () => markLegacyDisabledMigrated(),
      });
      storageWriteFailed = Boolean(resolved.repairError && resolved.repairError.includes("本地镜像修复失败"));
      const disabledError = syncError ?? resolved.repairError;
      if (listResult.ok) {
        snapshot = {
          directory: listResult.list?.directory ?? "",
          plugins: Array.isArray(listResult.list?.plugins) ? listResult.list.plugins : [],
          errors: Array.isArray(listResult.list?.errors) ? listResult.list.errors : [],
          disabledIds: resolved.disabledIds,
          disabledError,
          fallbackProfile: resolved.fallbackProfile,
          loading: false,
          loaded: true,
        };
      } else {
        snapshot = {
          ...snapshot,
          errors: [`插件列表读取失败：${String(listResult.error)}`],
          disabledIds: resolved.disabledIds,
          disabledError,
          fallbackProfile: resolved.fallbackProfile,
          loading: false,
          loaded: true,
        };
      }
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
  snapshot = {
    ...snapshot,
    disabledIds: saved.ids,
    disabledError: saved.ok ? null : `本地停用镜像写入失败：${saved.error}`,
  };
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
  snapshot = {
    ...snapshot,
    disabledIds: saved.ids,
    disabledError: saved.ok ? null : `本地停用清理失败：${saved.error}`,
  };
  notify();
  return saved;
}

/** 安装/卸载后兜底广播一次；Rust 侧也会 emit 同名事件。 */
export function notifyPluginsChanged() {
  if (!storageWriteFailed) {
    const read = readLegacyDisabledPlugins();
    if (read.ok) updateDisabled(read.ids);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PLUGINS_CHANGED_EVENT));
  } else {
    notify();
  }
}
