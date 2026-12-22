// 插件完整性拦截的统一判定（T-49 / 2.1.1 P1-3）。
// 只拒绝“明确上报且非 ok”的第三方插件；旧快照没有 integrity 字段时保持兼容。

export type PluginIntegrityEntry = {
  builtin?: boolean;
  integrity?: string | null;
};

export function isPluginIntegrityBlocked(plugin: PluginIntegrityEntry | null | undefined): boolean {
  return Boolean(
    plugin && !plugin.builtin && typeof plugin.integrity === "string" && plugin.integrity !== "ok",
  );
}

export const PLUGIN_INTEGRITY_BLOCKED_MESSAGE =
  "插件文件校验异常，已阻止加载；请在插件中心重新安装或升级。";