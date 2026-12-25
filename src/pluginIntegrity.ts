// 插件完整性拦截的统一判定（T-49 / 2.1.1 P1-3）。
// 只拒绝“明确上报且非 ok”的第三方插件；旧快照没有 integrity 字段时保持兼容。

export type PluginIntegrityEntry = {
  builtin?: boolean;
  integrity?: string | null;
  locked?: boolean;
  trust?: string | null;
};

export function isPluginIntegrityBlocked(plugin: PluginIntegrityEntry | null | undefined): boolean {
  return Boolean(
    plugin && !plugin.builtin && typeof plugin.integrity === "string" && plugin.integrity !== "ok",
  );
}

export function isPresetPluginEntry(plugin: PluginIntegrityEntry | null | undefined): boolean {
  return Boolean(plugin && (plugin.locked === true || plugin.trust === "preset"));
}

export const PLUGIN_INTEGRITY_BLOCKED_MESSAGE =
  "插件文件校验异常，已阻止加载；请在插件中心重新安装或升级。";

export const PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE =
  "预置插件文件与发行基线不一致，已阻止加载；请修复或重新安装应用（无需手动安装插件 zip）。";

export function getPluginIntegrityBlockedMessage(
  plugin: PluginIntegrityEntry | null | undefined,
): string {
  return isPresetPluginEntry(plugin)
    ? PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE
    : PLUGIN_INTEGRITY_BLOCKED_MESSAGE;
}