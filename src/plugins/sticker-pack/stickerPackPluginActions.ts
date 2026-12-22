// 拓展表情包（T-67 S5）：管理面板里的插件级操作。
//
// 管理面板不实现第二套安装器：停用/启用走既有的 `set_plugin_enabled`，
// 卸载走既有的 `remove_plugin`，与插件中心保持同一套状态清理语义；
// 操作完成后广播 `maltese-plugins-changed` 并重扫表情包目录，桌宠覆盖层立即回退内置。
import { invoke } from "@tauri-apps/api/core";
import {
  forgetPluginDisabled,
  isLegacyDisabledMigrated,
  markLegacyDisabledMigrated,
  mergeDisabledPlugins,
  notifyPluginsChanged,
  readLegacyDisabledPlugins,
  refreshPluginCatalog,
  setPluginDisabled,
} from "../../pluginCatalog.ts";
import { forgetPluginTabPreference } from "../../tabPreferences.ts";
import { refreshPetStickerPackCatalog } from "../../petStickerPacks.ts";
import { clearPluginUiSettings } from "../pluginSettingsStore.ts";
import { clearStickerPackOverride } from "./stickerPackSettings.ts";

export type ToggleStickerPackPluginResult =
  | { ok: true; enabled: boolean; warning?: string }
  | { ok: false; error: string; rollbackError?: string };

export type UninstallStickerPackPluginResult =
  | { ok: true; alreadyRemoved: boolean; warning?: string }
  | { ok: false; error: string };

function refreshAfterPluginChange(): Promise<[void, unknown]> {
  return Promise.all([refreshPluginCatalog(), refreshPetStickerPackCatalog()]);
}

function cleanupRemovedPack(pluginId: string): string | null {
  // 与插件中心卸载保持一致：清掉 Tab 显隐、该插件自己的 UI 偏好、管理面板里的单包开关、
  // 以及停用标记；重装后默认启用且不继承旧偏好。
  forgetPluginTabPreference(pluginId);
  clearPluginUiSettings(pluginId);
  clearStickerPackOverride(pluginId);
  const forget = forgetPluginDisabled(pluginId);
  return forget.ok ? null : forget.error;
}

/** 启用/停用一个表情包插件（与插件中心 toggle 同一套本地镜像 + Rust 权威同步）。 */
export async function toggleStickerPackPlugin(
  pluginId: string,
  currentlyDisabled: boolean,
  fallbackProfile = false,
): Promise<ToggleStickerPackPluginResult> {
  const wasDisabled = currentlyDisabled;
  const legacyRead = readLegacyDisabledPlugins();
  const localSave = setPluginDisabled(pluginId, !wasDisabled);
  const shouldFinalizeMigration =
    !fallbackProfile && legacyRead.ok && localSave.ok && !isLegacyDisabledMigrated();
  const nextDisabledIds = wasDisabled
    ? legacyRead.ids.filter((item) => item !== pluginId)
    : mergeDisabledPlugins(legacyRead.ids, [pluginId]);
  try {
    await invoke("set_plugin_enabled", {
      id: pluginId,
      enabled: wasDisabled,
      ...(shouldFinalizeMigration
        ? { disabledIds: nextDisabledIds, finalizeMigration: true }
        : { finalizeMigration: false }),
    });
    const warnings: string[] = [];
    if (!localSave.ok) warnings.push(`本地存储写入失败（${localSave.error}）`);
    if (shouldFinalizeMigration) {
      const markResult = markLegacyDisabledMigrated();
      if (!markResult.ok) warnings.push(`迁移标记写入失败（${markResult.error}）`);
    }
    notifyPluginsChanged();
    await refreshAfterPluginChange();
    return {
      ok: true,
      enabled: wasDisabled,
      ...(warnings.length > 0 ? { warning: warnings.join("；") } : {}),
    };
  } catch (error) {
    // 同步失败时回滚本地停用标记，保证主窗、固定窗与面板状态一致。
    const rollback = setPluginDisabled(pluginId, wasDisabled);
    return {
      ok: false,
      error: String(error),
      ...(rollback.ok ? {} : { rollbackError: rollback.error }),
    };
  }
}

/** 卸载一个表情包插件；确认目录已删除后清理本地偏好并重扫目录。 */
export async function uninstallStickerPackPlugin(
  pluginId: string,
): Promise<UninstallStickerPackPluginResult> {
  try {
    await invoke("remove_plugin", { id: pluginId });
    const cleanupError = cleanupRemovedPack(pluginId);
    notifyPluginsChanged();
    await refreshAfterPluginChange();
    return {
      ok: true,
      alreadyRemoved: false,
      ...(cleanupError ? { warning: cleanupError } : {}),
    };
  } catch (error) {
    const message = String(error);
    if (message.includes("插件目录已删除")) {
      // 目录已经不在磁盘上：按已卸载处理，同样清掉本地镜像并刷新。
      const cleanupError = cleanupRemovedPack(pluginId);
      notifyPluginsChanged();
      await refreshAfterPluginChange();
      return {
        ok: true,
        alreadyRemoved: true,
        ...(cleanupError ? { warning: cleanupError } : {}),
      };
    }
    return { ok: false, error: message };
  }
}