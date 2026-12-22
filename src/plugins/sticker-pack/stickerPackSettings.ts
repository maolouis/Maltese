// 拓展表情包（T-67 S5）：管理面板设置。
//
// 设置落在插件 UI 偏好里自己的 `sticker-pack` 命名空间，不进统一设置窗口；
// 读取统一经过 mergePluginSettings（类型不符回落默认）+ normalizeStickerPackSettings
// （钳制 maxPerState、过滤原型链键、剔除非法 packOverrides）。
// 同窗口写入广播 PLUGIN_SETTINGS_EVENT，跨窗口靠 storage 事件同步；
// 桌宠覆盖层与聊天候选都订阅同一份 store，切开关立即生效 / 立即回退内置。
import { useMemo, useSyncExternalStore } from "react";
import {
  clearPluginUiSettings,
  getPluginSettingsRevision,
  mergePluginSettings,
  readPluginSettingsNamespace,
  setPluginSettingsValues,
  subscribePluginSettings,
  type PluginSettingsStorage,
} from "../pluginSettingsStore.ts";
import {
  defaultStickerPackSettings,
  normalizeStickerPackSettings,
  packOverrideDisabled,
  STICKER_PACK_PLUGIN_ID,
  type StickerPackSettings,
} from "../../petStickerPackTypes.ts";

export { STICKER_PACK_PLUGIN_ID, normalizeStickerPackSettings };
export { packOverrideDisabled };

/** 默认设置（数据包参与桌宠轮播、不改聊天候选、每状态最多追加 12 张）。 */
export const DEFAULT_STICKER_PACK_SETTINGS: Readonly<StickerPackSettings> = Object.freeze({
  ...defaultStickerPackSettings(),
  packOverrides: Object.freeze({}) as Record<string, boolean>,
});

/** 把 localStorage 里读到的旧值 / 坏值归一化成完整设置；纯函数，便于单测。 */
export function normalizeStoredStickerPackSettings(
  stored: Record<string, unknown> | undefined,
): StickerPackSettings {
  return normalizeStickerPackSettings(mergePluginSettings(defaultStickerPackSettings(), stored));
}

/** 读取命名空间里的设置（缺省或存储不可用时返回默认值，不抛异常）。 */
export function readStickerPackSettings(storage?: PluginSettingsStorage | null): StickerPackSettings {
  const stored = storage === undefined
    ? readPluginSettingsNamespace(STICKER_PACK_PLUGIN_ID)
    : readPluginSettingsNamespace(STICKER_PACK_PLUGIN_ID, storage);
  return normalizeStoredStickerPackSettings(stored);
}

function commitStickerPackSettings(next: StickerPackSettings): StickerPackSettings {
  const normalized = normalizeStickerPackSettings(next);
  setPluginSettingsValues(STICKER_PACK_PLUGIN_ID, normalized);
  return normalized;
}

/** 更新单个设置项，写入前统一钳制/归一化。 */
export function setStickerPackSetting<K extends keyof StickerPackSettings>(
  key: K,
  value: StickerPackSettings[K],
): StickerPackSettings {
  const current = readStickerPackSettings();
  return commitStickerPackSettings({ ...current, [key]: value });
}

/** 单包开关：启用时移除覆盖键（缺省即启用），禁用时显式写 false。 */
export function setStickerPackOverride(pluginId: string, enabled: boolean): StickerPackSettings {
  const id = pluginId.trim();
  const current = readStickerPackSettings();
  if (!id) return current;
  const nextOverrides: Record<string, boolean> = { ...current.packOverrides };
  if (enabled) {
    if (!(id in nextOverrides)) return current;
    delete nextOverrides[id];
  } else {
    if (nextOverrides[id] === false) return current;
    nextOverrides[id] = false;
  }
  // 同时经过一次 commit，确保写盘的是完整 normalized 设置。
  return commitStickerPackSettings({ ...current, packOverrides: nextOverrides });
}

/** 卸载数据包后清掉它的单独开关，避免重装后继承旧 disabled 偏好。 */
export function clearStickerPackOverride(pluginId: string): StickerPackSettings {
  return setStickerPackOverride(pluginId, true);
}

/** 恢复默认设置：只清 `sticker-pack` 自己的命名空间，不影响其它插件。 */
export function resetStickerPackSettings(): void {
  clearPluginUiSettings(STICKER_PACK_PLUGIN_ID);
}

/** 订阅 `sticker-pack` 命名空间；返回归一化后的设置。 */
export function useStickerPackSettings(): StickerPackSettings {
  const revision = useSyncExternalStore(
    subscribePluginSettings,
    getPluginSettingsRevision,
    getPluginSettingsRevision,
  );
  return useMemo(
    () => normalizeStoredStickerPackSettings(readPluginSettingsNamespace(STICKER_PACK_PLUGIN_ID)),
    [revision],
  );
}