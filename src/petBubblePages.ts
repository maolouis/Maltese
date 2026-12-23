// 气泡「快捷操作」里可打开页面的统一口径。
//
// 气泡是独立 WebView，读不到主窗口的插件目录；由主窗口把「已安装且未停用」
// 的可打开项拼进 `show_pet_bubble` 的 `availablePages`（保持 string[] 既有
// 接口，Rust 侧零改动）。视频插件没进主 Tab 时用独立窗口标记占位，停用或
// 未安装就不再下发该标记，气泡因此不会冒出死按钮或绕过停用限制。
import {
  selectUiTabPlugins,
  type PluginCatalogEntry,
  type TabDescriptor,
} from "./tabPreferences.ts";
import { isMac } from "./platformCapabilities.ts";

export const VIDEO_PLUGIN_ID = "video-automation";
/** 气泡里代表「视频插件独立窗口」的显式标记，不是真实页面 id。 */
export const VIDEO_WINDOW_PAGE = "video-automation-window";
export const VIDEO_TAB_ID = `plugin:${VIDEO_PLUGIN_ID}`;

/** 视频插件已安装（有可渲染界面）且未停用；与主 Tab 的插件过滤口径一致。 */
export function videoPluginUsable(
  plugins: readonly PluginCatalogEntry[],
  disabledIds: readonly string[] = [],
  mac: boolean = isMac,
): boolean {
  return selectUiTabPlugins(plugins, disabledIds, mac).some((plugin) => plugin.id === VIDEO_PLUGIN_ID);
}

/** 主窗口内置回退面板是否渲染独立「看视频」入口；已进主 Tab 时由插件按钮接管。 */
export function showVideoWindowLink(
  tabs: readonly TabDescriptor[],
  plugins: readonly PluginCatalogEntry[],
  disabledIds: readonly string[] = [],
  mac: boolean = isMac,
): boolean {
  if (mac) return false;
  return !tabs.some((tab) => tab.id === VIDEO_TAB_ID) && videoPluginUsable(plugins, disabledIds, mac);
}

/**
 * `show_pet_bubble` 的 availablePages：主 Tab 的 id 列表，外加上面的独立窗口标记。
 * 标记只加一次，且不会替 `plugin:video-automation` 页签重复造入口。
 */
export function bubbleAvailablePages(
  tabs: readonly TabDescriptor[],
  plugins: readonly PluginCatalogEntry[],
  disabledIds: readonly string[] = [],
  mac: boolean = isMac,
): string[] {
  const pages: string[] = tabs.map((tab) => tab.id);
  if (showVideoWindowLink(tabs, plugins, disabledIds, mac)) pages.push(VIDEO_WINDOW_PAGE);
  return pages;
}

/**
 * 气泡面板是否渲染「看视频」兜底按钮：先看主窗口下发的 availablePages，
 * 再看已进主 Tab 的插件页签。`availablePages` 未传（旧 payload）时沿用默认显示。
 */
export function bubbleShowsVideoLink(
  availablePages: readonly string[] | null | undefined,
  pluginPages: readonly { id: string }[] | null | undefined,
  mac: boolean = isMac,
): boolean {
  if (mac) return false;
  const pages = Array.isArray(availablePages) ? new Set(availablePages) : null;
  if (pages && !pages.has(VIDEO_WINDOW_PAGE)) return false;
  return !pluginPages?.some((link) => link.id === VIDEO_TAB_ID);
}
