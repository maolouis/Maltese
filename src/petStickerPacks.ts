// 拓展表情包（T-67 S1）：只读目录加载器与 React hooks。
//
// - 目录来自 Rust 命令 `list_pet_sticker_packs`（只读扫描，不写盘）；
// - 挂载后空闲时拉一次，2s 超时/失败静默回退空目录（= 只用内置表情，R7）；
// - 监听插件列表 / 停用状态 / 表情包目录变化事件，自动重扫；
// - 覆盖层永不写回内置 assets/pets，也不读写用户的轮播配置（只读消费目录 + 插件设置命名空间）。
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { DISABLED_PLUGINS_KEY, PLUGINS_CHANGED_EVENT, usePluginCatalog } from "./pluginCatalog";
import {
  getPluginSettingsRevision,
  readPluginSettingsNamespace,
  subscribePluginSettings,
} from "./plugins/pluginSettingsStore";
import type { PetStickerPackOverlayInput } from "./petStickerPackOverlay";
import {
  EMPTY_STICKER_PACK_CATALOG,
  normalizeStickerPackSettings,
  parsePetStickerPackCatalog,
  STICKER_PACK_PLUGIN_ID,
  withDisabledPlugins,
  type PetStickerPackCatalog,
  type StickerPackSettings,
} from "./petStickerPackTypes";

export * from "./petStickerPackTypes";

/** 未来 S5 管理面板 / 安装器保存后可在同窗口或跨窗口广播该事件触发重扫。 */
export const PET_STICKER_PACK_CATALOG_EVENT = "maltese-pet-sticker-packs-changed";
/** 目录命令超时（R7）：超过就按空覆盖层处理，不阻塞桌宠首帧。 */
export const PET_STICKER_PACK_CATALOG_TIMEOUT_MS = 2_000;

let catalogSnapshot: PetStickerPackCatalog = EMPTY_STICKER_PACK_CATALOG;
const catalogListeners = new Set<() => void>();
let catalogListenersReady = false;
let refreshPromise: Promise<PetStickerPackCatalog> | null = null;
let initialRefreshScheduled = false;

function setCatalogSnapshot(next: PetStickerPackCatalog) {
  if (next === catalogSnapshot) return;
  catalogSnapshot = next;
  for (const listener of catalogListeners) listener();
}

export function getPetStickerPackCatalogSnapshot(): PetStickerPackCatalog {
  return catalogSnapshot;
}

/** 仅测试 / 热更新清理用：把模块级快照恢复为初始空目录。 */
export function resetPetStickerPackCatalogForTests() {
  refreshPromise = null;
  initialRefreshScheduled = false;
  setCatalogSnapshot(EMPTY_STICKER_PACK_CATALOG);
}

function invokeCatalogWithinTimeout(timeoutMs: number): Promise<unknown | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish(null), timeoutMs);
    function finish(value: unknown | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }
    invoke<unknown>("list_pet_sticker_packs").then(
      (value) => finish(value),
      () => finish(null),
    );
  });
}

/** 重新扫描表情包目录。并发调用合并成一次；失败 / 超时返回空目录。 */
export async function refreshPetStickerPackCatalog(): Promise<PetStickerPackCatalog> {
  if (refreshPromise) return refreshPromise;
  if (!isTauri()) {
    setCatalogSnapshot(EMPTY_STICKER_PACK_CATALOG);
    return catalogSnapshot;
  }
  refreshPromise = (async () => {
    const raw = await invokeCatalogWithinTimeout(PET_STICKER_PACK_CATALOG_TIMEOUT_MS);
    const next = raw === null ? EMPTY_STICKER_PACK_CATALOG : parsePetStickerPackCatalog(raw);
    setCatalogSnapshot(next);
    return next;
  })().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

function handleCatalogInvalidated() {
  void refreshPetStickerPackCatalog();
}

/** 监听插件安装/卸载、停用状态、表情包目录变化（DOM 事件 + Tauri 事件双通道）。 */
export function ensurePetStickerPackCatalogListeners(): void {
  if (catalogListenersReady || typeof window === "undefined") return;
  catalogListenersReady = true;
  const events = [PLUGINS_CHANGED_EVENT, "maltese-plugin-state-changed", PET_STICKER_PACK_CATALOG_EVENT];
  for (const name of events) {
    window.addEventListener(name, handleCatalogInvalidated);
  }
  window.addEventListener("storage", (event) => {
    if (event.key === DISABLED_PLUGINS_KEY || event.key === null) {
      handleCatalogInvalidated();
    }
  });
  if (isTauri()) {
    for (const name of events) {
      void listen(name, handleCatalogInvalidated).catch(() => undefined);
    }
  }
}

function scheduleInitialCatalogRefresh() {
  if (initialRefreshScheduled) return;
  initialRefreshScheduled = true;
  const run = () => {
    void refreshPetStickerPackCatalog();
  };
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(() => run(), { timeout: 1_000 });
  } else {
    setTimeout(run, 0);
  }
}

export function subscribePetStickerPackCatalog(listener: () => void): () => void {
  ensurePetStickerPackCatalogListeners();
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

/** 订阅只读表情包目录；首次订阅时在浏览器空闲时拉取，不阻塞首帧渲染。 */
export function usePetStickerPackCatalog(): PetStickerPackCatalog {
  const snapshot = useSyncExternalStore(
    subscribePetStickerPackCatalog,
    getPetStickerPackCatalogSnapshot,
    getPetStickerPackCatalogSnapshot,
  );
  useEffect(() => {
    ensurePetStickerPackCatalogListeners();
    scheduleInitialCatalogRefresh();
  }, []);
  return snapshot;
}

/** 订阅插件设置命名空间 `sticker-pack`（缺省 / 损坏字段由 normalize 回退默认值）。 */
export function useStickerPackSettings(): StickerPackSettings {
  const revision = useSyncExternalStore(
    subscribePluginSettings,
    getPluginSettingsRevision,
    getPluginSettingsRevision,
  );
  return useMemo(
    () => normalizeStickerPackSettings(readPluginSettingsNamespace(STICKER_PACK_PLUGIN_ID)),
    [revision],
  );
}

/**
 * 主狗 / 陪玩狗 / 跟随狗统一使用的覆盖层输入：
 * 目录（叠加前端 disabledIds 镜像）+ 归一化设置；仅在两者变化时换引用。
 */
export function usePetStickerPackOverlay(): PetStickerPackOverlayInput {
  const catalog = usePetStickerPackCatalog();
  const settings = useStickerPackSettings();
  const pluginCatalog = usePluginCatalog();
  const disabledIds = pluginCatalog.disabledIds;
  return useMemo(
    () => ({
      catalog: withDisabledPlugins(catalog, disabledIds),
      settings,
    }),
    [catalog, disabledIds, settings],
  );
}