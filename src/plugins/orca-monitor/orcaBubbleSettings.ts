// Orca 监控插件的两个气泡开关。
//
// 这两个开关原先放在统一设置（`focusd-island-settings`），本轮迁到插件自己的
// 命名空间。首次加载时同步把旧值搬过来：只有旧字段是显式 boolean、且新命名
// 空间还没有该键时才写入，迁移成功前不删除旧字段，避免用户旧开关丢失。
import {
  DEFAULT_ORCA_BUBBLE_SWITCHES,
  normalizeOrcaBubbleSwitches,
  type OrcaBubbleSwitchSettings,
} from "../../orcaBubbleSwitches.ts";
import {
  clearPluginUiSettings,
  readPluginSettingsNamespace,
  setPluginSettingsValues,
  usePluginUiSettings,
  writePluginSettingsNamespace,
  type PluginSettingsStorage,
} from "../pluginSettingsStore.ts";

export const ORCA_MONITOR_PLUGIN_ID = "orca-monitor";
export const LEGACY_ISLAND_SETTINGS_KEY = "focusd-island-settings";
export const ORCA_BUBBLE_SETTING_KEYS = [
  "orcaBubbleTaskDone",
  "orcaBubbleNeedsYou",
] as const;
export type OrcaBubbleSettingKey = (typeof ORCA_BUBBLE_SETTING_KEYS)[number];

export const ORCA_PLUGIN_BUBBLE_DEFAULTS: OrcaBubbleSwitchSettings = DEFAULT_ORCA_BUBBLE_SWITCHES;

function browserStorage(): PluginSettingsStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function readLegacySettings(storage: PluginSettingsStorage): Record<string, unknown> {
  try {
    const raw = storage.getItem(LEGACY_ISLAND_SETTINGS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 迁移旧 `focusd-island-settings` 的两个 Orca 开关。
 * 返回是否写入了新命名空间；显式传入 storage 时只做纯读写（供测试使用）。
 */
export function migrateLegacyOrcaBubbleSettings(
  storage?: PluginSettingsStorage | null,
): boolean {
  const target = storage === undefined ? browserStorage() : storage;
  if (!target) return false;
  const current = readPluginSettingsNamespace(ORCA_MONITOR_PLUGIN_ID, target);
  const missing = ORCA_BUBBLE_SETTING_KEYS.filter((key) => typeof current[key] !== "boolean");
  if (missing.length === 0) return false;
  const legacy = readLegacySettings(target);
  const patch: Record<string, boolean> = {};
  for (const key of missing) {
    if (typeof legacy[key] === "boolean") patch[key] = legacy[key];
  }
  if (Object.keys(patch).length === 0) return false;
  if (storage === undefined) {
    setPluginSettingsValues(ORCA_MONITOR_PLUGIN_ID, patch);
  } else {
    writePluginSettingsNamespace(ORCA_MONITOR_PLUGIN_ID, patch, target);
  }
  return true;
}

export function readOrcaPluginBubbleSettings(
  storage?: PluginSettingsStorage | null,
): OrcaBubbleSwitchSettings {
  const target = storage === undefined ? browserStorage() : storage;
  return normalizeOrcaBubbleSwitches(
    readPluginSettingsNamespace(ORCA_MONITOR_PLUGIN_ID, target),
  );
}

/** 写入单个 Orca 气泡开关；另一个开关保持不变。 */
export function setOrcaBubbleSwitch(key: OrcaBubbleSettingKey, value: boolean) {
  setPluginSettingsValues(ORCA_MONITOR_PLUGIN_ID, { [key]: value });
}

/** 清掉插件命名空间（恢复默认），统一设置不受影响。 */
export function resetOrcaPluginBubbleSettings(): boolean {
  return clearPluginUiSettings(ORCA_MONITOR_PLUGIN_ID);
}

/** App 与 Orca 监控设置共用：读插件命名空间，缺省按默认全开。 */
export function useOrcaPluginBubbleSettings(): OrcaBubbleSwitchSettings {
  const { settings } = usePluginUiSettings(
    ORCA_MONITOR_PLUGIN_ID,
    ORCA_PLUGIN_BUBBLE_DEFAULTS,
  );
  return normalizeOrcaBubbleSwitches(settings);
}

// 首次渲染前同步迁移：App 与插件窗口都会先 import 本模块。
// 旧字段只有显式 false/true 才会写入，新命名空间已有值时不会覆盖。
migrateLegacyOrcaBubbleSettings();
