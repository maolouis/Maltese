// T-49 插件错误码（与 src-tauri/src/plugin_package.rs 的 ERROR_CODES 保持一致）。
// Rust 命令错误统一为 `[error_code] 中文消息`；前端按错误码映射本地化文案，
// 不要按中文子串判断错误类型。

export const PLUGIN_ERROR_CODES = [
  "manifest_invalid",
  "manifest_unsupported_schema",
  "unknown_capability",
  "unsupported_capability",
  "reserved_plugin_id",
  "host_ui_reserved",
  "version_invalid",
  "host_too_old",
  "ui_path_invalid",
  "action_invalid",
  "command_not_allowed",
  "package_too_large",
  "package_too_many_files",
  "package_unsafe_path",
  "package_unsupported_entry",
  "package_layout_invalid",
  "source_invalid",
  "io_failed",
  "already_installed",
  "not_installed",
  "plugin_not_installed",
  "version_downgrade_denied",
  "repair_required",
  "plugin_disabled",
  "plugin_modified",
  "plugin_locked",
  "permission_consent_required",
  "action_already_running",
  "action_spawn_failed",
  "signature_invalid",
] as const;

export type PluginErrorCode = (typeof PLUGIN_ERROR_CODES)[number];

const ERROR_CODE_SET = new Set<string>(PLUGIN_ERROR_CODES);

export function isPluginErrorCode(value: string): value is PluginErrorCode {
  return ERROR_CODE_SET.has(value);
}

/** 从 `[code] message` 字符串（或带 code 字段的对象）里解析冻结错误码。 */
export function parsePluginErrorCode(error: unknown): PluginErrorCode | null {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && isPluginErrorCode(code)) return code;
  }
  if (typeof error !== "string") return null;
  const match = /^\s*\[([a-z0-9_]+)\]/.exec(error);
  if (!match) return null;
  return isPluginErrorCode(match[1]) ? match[1] : null;
}

type ErrorTranslateSource = {
  plugins: {
    errors: Record<string, string>;
  };
};

/** 已知错误码返回本地化文案；未知错误保留原文，便于排障。 */
export function describePluginError(t: ErrorTranslateSource, error: unknown): string {
  const code = parsePluginErrorCode(error);
  if (code) {
    const localized = t.plugins.errors?.[code];
    if (localized) return localized;
  }
  return typeof error === "string" ? error : String(error);
}