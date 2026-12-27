// T-49：插件清单 v1/v2 校验、包安全校验（zip / 目录）、完整性哈希与能力差异。
//
// 本模块只做纯逻辑与文件系统操作，不依赖 Tauri AppHandle，便于单测。
// 所有对用户可见的失败都返回 `PluginError`，命令层通过 `Display` 输出
// `[error_code] 中文消息`，前端按固定错误码映射文案（不要按中文子串判断）。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fmt, fs,
    io::{self, Read},
    path::{Path, PathBuf},
};
use zip::ZipArchive;

pub const MANIFEST_FILE: &str = "plugin.json";

/// 宿主当前版本：`minHostVersion` 与它比较。
pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

/// v2 允许声明的第三方能力（process / ui.html 之外，T-67 的 stickerPack 只允许
/// 数据型插件，不能与 process 或 actions 同时声明）。
pub const ALLOWED_CAPABILITIES: &[&str] = &["process", "ui.html", "stickerPack"];

/// 已冻结但 2.1.1 未实现强制点的保留能力：v2 声明直接拒绝。
pub const RESERVED_CAPABILITIES: &[&str] = &[
    "storage.local",
    "clipboard.read",
    "clipboard.write",
    "notifications",
    "pet.bubble",
    "pet.interactions",
    "network",
    "hostUi",
];

/// 官方第一方插件占用的 id；v2 本地安装禁止使用。
pub const RESERVED_PLUGIN_IDS: &[&str] = &[
    "video-automation",
    "relation",
    "relationship",
    "orca-monitor",
    "douyin-open-cli",
    "billiards",
    "sticker-pack",
    "douyin-minigames",
];

/// v2 actions[].command 允许的系统解释器 basename（大小写不敏感，必须不带路径）。
pub const INTERPRETER_WHITELIST: &[&str] = &[
    "powershell.exe",
    "pwsh.exe",
    "python.exe",
    "python3.exe",
    "node.exe",
];

/// 插件目录内相对可执行文件允许的扩展名（小写）。
const LOCAL_EXECUTABLE_EXTENSIONS: &[&str] = &["exe", "com", "bat", "cmd"];

pub const MAX_ENTRIES: usize = 1000;
pub const MAX_TOTAL_UNCOMPRESSED: u64 = 100 * 1024 * 1024;
pub const MAX_SINGLE_FILE: u64 = 50 * 1024 * 1024;
pub const MAX_COMPRESSION_RATIO: u64 = 100;
pub const RATIO_MIN_UNCOMPRESSED: u64 = 10 * 1024 * 1024;
pub const MAX_ENTRY_PATH_CHARS: usize = 240;
pub const MAX_ENTRY_DEPTH: usize = 16;
pub const MAX_ACTIONS: usize = 32;
pub const MAX_ARGS: usize = 32;
pub const MAX_ARG_CHARS: usize = 2048;
pub const MAX_ACTION_ID_CHARS: usize = 40;
pub const MAX_ACTION_LABEL_CHARS: usize = 40;
pub const MAX_ACTION_DESCRIPTION_CHARS: usize = 200;
pub const MAX_NAME_CHARS: usize = 80;
pub const MAX_DESCRIPTION_CHARS: usize = 2000;
pub const MAX_AUTHOR_CHARS: usize = 120;
pub const MAX_LICENSE_CHARS: usize = 120;
pub const MAX_HOMEPAGE_CHARS: usize = 500;

/// 稳定错误码表（与 docs/plugins.md、src/plugins/pluginErrors.ts 保持一致）。
pub const ERROR_CODES: &[&str] = &[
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
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginError {
    pub code: &'static str,
    pub message: String,
}

impl PluginError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn user_message(&self) -> String {
        format!("[{}] {}", self.code, self.message)
    }
}

impl fmt::Display for PluginError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for PluginError {}

impl From<PluginError> for String {
    fn from(error: PluginError) -> Self {
        error.user_message()
    }
}

pub fn plugin_error(code: &'static str, message: impl Into<String>) -> PluginError {
    PluginError::new(code, message)
}

pub fn parse_error_code(error: &str) -> Option<&str> {
    let rest = error.trim().strip_prefix('[')?;
    let end = rest.find(']')?;
    let code = &rest[..end];
    ERROR_CODES.iter().copied().find(|known| *known == code)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginTrust {
    Preset,
    Official,
    Local,
}

impl PluginTrust {
    pub fn as_str(self) -> &'static str {
        match self {
            PluginTrust::Preset => "preset",
            PluginTrust::Official => "official",
            PluginTrust::Local => "local",
        }
    }

    /// `ui: "host"` 只允许预置/官方信任级别；本地未签名安装一律拒绝。
    pub fn allows_host_ui(self) -> bool {
        matches!(self, PluginTrust::Preset | PluginTrust::Official)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginIntegrity {
    Ok,
    Modified,
    Missing,
    Unknown,
}

impl PluginIntegrity {
    pub fn as_str(self) -> &'static str {
        match self {
            PluginIntegrity::Ok => "ok",
            PluginIntegrity::Modified => "modified",
            PluginIntegrity::Missing => "missing",
            PluginIntegrity::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginAction {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
}

fn default_schema_version() -> u32 {
    1
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub min_host_version: String,
    /// 插件自己的页面（相对插件目录的 html 文件名）或 `host`。
    #[serde(default)]
    pub ui: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub actions: Vec<PluginAction>,
}

#[derive(Clone, Debug)]
pub struct ValidatedManifest {
    pub manifest: PluginManifest,
    /// 解析后的界面：`Some("host")` 或插件目录内绝对路径；无界面为 None。
    pub ui: Option<String>,
    pub manifest_sha256: String,
}

impl ValidatedManifest {
    pub fn version_or_zero(&self) -> String {
        let trimmed = self.manifest.version.trim();
        if trimmed.is_empty() {
            "0.0.0".to_string()
        } else {
            trimmed.to_string()
        }
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn hash_file_sha256(path: &Path) -> Result<String, PluginError> {
    let bytes = fs::read(path)
        .map_err(|error| plugin_error("manifest_invalid", format!("无法读取 {}：{error}", path.display())))?;
    Ok(sha256_hex(&bytes))
}

pub fn hash_bytes_sha256(bytes: &[u8]) -> String {
    sha256_hex(bytes)
}

/// 与 Rust `valid_plugin_id` 对齐：ASCII 字母数字与 . _ -，≤64，不以 . 开头，不含 ..。
pub fn valid_plugin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        && !id.starts_with('.')
        && !id.contains("..")
}

pub fn is_reserved_plugin_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    RESERVED_PLUGIN_IDS.iter().any(|reserved| *reserved == lower)
        || lower.starts_with("maltese.")
        || lower.starts_with("maltese-")
}

pub fn is_whitelisted_interpreter(command: &str) -> bool {
    let lower = command.to_ascii_lowercase();
    INTERPRETER_WHITELIST.iter().any(|allowed| *allowed == lower)
}

fn validate_url_homepage(homepage: &str) -> bool {
    if homepage.chars().count() > MAX_HOMEPAGE_CHARS {
        return false;
    }
    let lower = homepage.to_ascii_lowercase();
    (lower.starts_with("http://") && homepage.len() > "http://".len())
        || (lower.starts_with("https://") && homepage.len() > "https://".len())
}

fn char_limit(value: &str, limit: usize) -> bool {
    value.chars().count() <= limit
}

fn is_reserved_windows_name(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or(segment).to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let bytes = stem.as_bytes();
    if bytes.len() == 4
        && (stem.starts_with("COM") || stem.starts_with("LPT"))
        && (b'1'..=b'9').contains(&bytes[3])
    {
        return true;
    }
    false
}

/// 校验 zip 条目或目录相对路径；返回统一 `/` 分隔的规范化路径。
/// 目录条目允许尾部 `/`，会被剥掉后再逐段校验。
pub fn validate_entry_path(raw: &str) -> Result<String, PluginError> {
    if raw.is_empty() {
        return Err(plugin_error("package_unsafe_path", "插件包包含空路径条目。"));
    }
    if raw.contains('\0') {
        return Err(plugin_error("package_unsafe_path", "插件包路径包含 NUL 字符。"));
    }
    if raw.chars().any(|ch| (ch as u32) < 0x20) {
        return Err(plugin_error("package_unsafe_path", "插件包路径包含控制字符。"));
    }
    let mut normalized = raw.replace('\\', "/");
    while normalized.ends_with('/') {
        normalized.pop();
    }
    if normalized.is_empty() {
        return Err(plugin_error("package_unsafe_path", "插件包包含空路径条目。"));
    }
    if normalized.starts_with('/') {
        return Err(plugin_error("package_unsafe_path", "插件包路径不能是绝对路径。"));
    }
    let segments: Vec<&str> = normalized.split('/').collect();
    if segments.len() > MAX_ENTRY_DEPTH {
        return Err(plugin_error("package_unsafe_path", "插件包路径层级过深。"));
    }
    if normalized.chars().count() > MAX_ENTRY_PATH_CHARS {
        return Err(plugin_error("package_unsafe_path", "插件包路径过长。"));
    }
    for segment in &segments {
        if segment.is_empty() || *segment == "." || *segment == ".." {
            return Err(plugin_error("package_unsafe_path", "插件包路径包含越界片段。"));
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Err(plugin_error("package_unsafe_path", "插件包路径以点或空格结尾。"));
        }
        if segment
            .chars()
            .any(|ch| matches!(ch, ':' | '"' | '<' | '>' | '|' | '?' | '*'))
        {
            return Err(plugin_error(
                "package_unsafe_path",
                format!("插件包路径包含非法字符：{segment}"),
            ));
        }
        if is_reserved_windows_name(segment) {
            return Err(plugin_error(
                "package_unsafe_path",
                format!("插件包路径使用 Windows 保留名：{segment}"),
            ));
        }
    }
    Ok(normalized)
}

fn normalized_path_key(path: &str) -> String {
    path.to_ascii_lowercase()
}

/// 校验 action 的命令策略：
/// - 允许白名单解释器 basename（不带路径、不带盘符）；
/// - 允许插件目录内的相对可执行文件；
/// - v1 兼容占位符 `${pluginDir}` / `${plugin_dir}` 开头的插件内绝对路径；
/// - 其它绝对路径、UNC、盘符、`cmd.exe`/`wscript.exe` 等一律拒绝。
pub fn validate_action_command(
    command: &str,
    plugin_dir: &Path,
    allow_placeholder: bool,
) -> Result<(), PluginError> {
    let raw = command.trim();
    if raw.is_empty() {
        return Err(plugin_error("action_invalid", "插件动作缺少 command。"));
    }
    if raw.contains('\0') {
        return Err(plugin_error("command_not_allowed", "插件动作命令包含 NUL 字符。"));
    }
    let has_placeholder = raw.contains("${pluginDir}") || raw.contains("${plugin_dir}");
    if has_placeholder {
        if !allow_placeholder {
            return Err(plugin_error(
                "command_not_allowed",
                "v2 插件动作命令不能使用 ${pluginDir} 占位符，请改用插件内相对路径或白名单解释器。",
            ));
        }
        let directory_text = plugin_dir.to_string_lossy();
        let expanded = raw
            .replace("${pluginDir}", &directory_text)
            .replace("${plugin_dir}", &directory_text);
        return validate_plugin_local_executable(Path::new(&expanded), plugin_dir);
    }
    if !raw.contains('/') && !raw.contains('\\') && !raw.contains(':') && is_whitelisted_interpreter(raw) {
        return Ok(());
    }
    if raw.contains(':') || raw.starts_with('/') || raw.starts_with('\\') || Path::new(raw).is_absolute() {
        return Err(plugin_error(
            "command_not_allowed",
            format!("插件动作命令不在允许范围（仅支持白名单解释器或插件内相对可执行文件）：{raw}"),
        ));
    }
    if raw.split(['/', '\\']).any(|segment| segment == "..") {
        return Err(plugin_error("command_not_allowed", "插件动作命令不能跳到插件目录之外。"));
    }
    validate_plugin_local_executable(&plugin_dir.join(raw), plugin_dir)
}

fn validate_plugin_local_executable(
    candidate: &Path,
    plugin_dir: &Path,
) -> Result<(), PluginError> {
    let directory_canonical = plugin_dir.canonicalize().map_err(|error| {
        plugin_error(
            "command_not_allowed",
            format!("无法解析插件目录：{error}"),
        )
    })?;
    let resolved = candidate.canonicalize().map_err(|_| {
        plugin_error(
            "command_not_allowed",
            format!("插件动作命令不存在或无法解析：{}", candidate.display()),
        )
    })?;
    if !resolved.starts_with(&directory_canonical) || resolved == directory_canonical {
        return Err(plugin_error(
            "command_not_allowed",
            "插件动作命令必须位于插件目录内。",
        ));
    }
    if !resolved.is_file() {
        return Err(plugin_error("command_not_allowed", "插件动作命令不是可执行文件。"));
    }
    let allowed_extension = resolved
        .extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
        .map(|ext| LOCAL_EXECUTABLE_EXTENSIONS.iter().any(|item| *item == ext))
        .unwrap_or(false);
    if !allowed_extension {
        return Err(plugin_error(
            "command_not_allowed",
            "插件内可执行文件必须是 .exe / .com / .bat / .cmd。",
        ));
    }
    Ok(())
}

/// 把 action 的命令与参数解析成可直接 spawn 的形式。
pub fn resolve_action_command(
    command: &str,
    args: &[String],
    plugin_dir: &Path,
    allow_placeholder: bool,
) -> Result<(String, Vec<String>), PluginError> {
    validate_action_command(command, plugin_dir, allow_placeholder)?;
    let raw = command.trim();
    let has_placeholder = raw.contains("${pluginDir}") || raw.contains("${plugin_dir}");
    let resolved_command = if has_placeholder {
        let directory_text = plugin_dir.to_string_lossy();
        let expanded = raw
            .replace("${pluginDir}", &directory_text)
            .replace("${plugin_dir}", &directory_text);
        Path::new(&expanded)
            .canonicalize()
            .map_err(|error| plugin_error("command_not_allowed", format!("无法解析插件命令：{error}")))?
            .to_string_lossy()
            .to_string()
    } else if !raw.contains('/')
        && !raw.contains('\\')
        && !raw.contains(':')
        && is_whitelisted_interpreter(raw)
    {
        raw.to_string()
    } else {
        plugin_dir
            .join(raw)
            .canonicalize()
            .map_err(|error| plugin_error("command_not_allowed", format!("无法解析插件命令：{error}")))?
            .to_string_lossy()
            .to_string()
    };
    let directory_text = plugin_dir.to_string_lossy().to_string();
    let resolved_args: Vec<String> = args
        .iter()
        .map(|arg| {
            arg.replace("${pluginDir}", &directory_text)
                .replace("${plugin_dir}", &directory_text)
        })
        .collect();
    Ok((resolved_command, resolved_args))
}

fn validate_action_v2(action: &PluginAction, index: usize, plugin_dir: &Path) -> Result<(), PluginError> {
    let id = action.id.trim();
    if id.is_empty()
        || id.len() > MAX_ACTION_ID_CHARS
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    {
        return Err(plugin_error(
            "action_invalid",
            format!("插件第 {} 个动作的 id 非法（仅字母数字 . _ -，1–40 字符）。", index + 1),
        ));
    }
    let label = action.label.trim();
    if label.is_empty() || label.chars().count() > MAX_ACTION_LABEL_CHARS {
        return Err(plugin_error(
            "action_invalid",
            format!("插件动作 {id} 的 label 必须为 1–{MAX_ACTION_LABEL_CHARS} 字符。"),
        ));
    }
    if action.description.chars().count() > MAX_ACTION_DESCRIPTION_CHARS {
        return Err(plugin_error(
            "action_invalid",
            format!("插件动作 {id} 的 description 超过 {MAX_ACTION_DESCRIPTION_CHARS} 字符。"),
        ));
    }
    if action.command.trim().is_empty() {
        return Err(plugin_error("action_invalid", format!("插件动作 {id} 缺少 command。")));
    }
    if action.args.len() > MAX_ARGS {
        return Err(plugin_error(
            "action_invalid",
            format!("插件动作 {id} 的参数超过 {MAX_ARGS} 项。"),
        ));
    }
    for arg in &action.args {
        if arg.contains('\0') || arg.chars().count() > MAX_ARG_CHARS {
            return Err(plugin_error(
                "action_invalid",
                format!("插件动作 {id} 的参数包含 NUL 或超过 {MAX_ARG_CHARS} 字符。"),
            ));
        }
    }
    validate_action_command(&action.command, plugin_dir, false)
}

fn manifest_from_value(mut value: serde_json::Value) -> Result<PluginManifest, PluginError> {
    let schema_version = match value.get("schemaVersion") {
        None | Some(serde_json::Value::Null) => 1,
        Some(raw) => {
            let Some(number) = raw.as_u64() else {
                return Err(plugin_error(
                    "manifest_invalid",
                    "plugin.json 的 schemaVersion 必须是整数 1 或 2。",
                ));
            };
            if number == 1 || number == 2 {
                number as u32
            } else if number > 2 {
                return Err(plugin_error(
                    "manifest_unsupported_schema",
                    format!("插件清单 schemaVersion={number} 需要更新版本的 Maltese（当前支持 ≤2）。"),
                ));
            } else {
                return Err(plugin_error(
                    "manifest_invalid",
                    "plugin.json 的 schemaVersion 必须是整数 1 或 2。",
                ));
            }
        }
    };
    if let Some(object) = value.as_object_mut() {
        object.insert("schemaVersion".to_string(), serde_json::Value::from(schema_version));
    }
    serde_json::from_value::<PluginManifest>(value)
        .map_err(|error| plugin_error("manifest_invalid", format!("plugin.json 格式错误：{error}")))
}

/// 校验插件目录里的 plugin.json。v1 保持旧宽容语义；v2 启用严格契约。
pub fn validate_manifest_in_dir(
    plugin_dir: &Path,
    trust: PluginTrust,
) -> Result<ValidatedManifest, PluginError> {
    let manifest_path = plugin_dir.join(MANIFEST_FILE);
    let bytes = fs::read(&manifest_path)
        .map_err(|error| plugin_error("manifest_invalid", format!("无法读取 {}：{error}", manifest_path.display())))?;
    validate_manifest_bytes(&bytes, plugin_dir, trust)
}

pub fn validate_manifest_bytes(
    bytes: &[u8],
    plugin_dir: &Path,
    trust: PluginTrust,
) -> Result<ValidatedManifest, PluginError> {
    let manifest_sha256 = sha256_hex(bytes);
    let text = std::str::from_utf8(bytes)
        .map_err(|_| plugin_error("manifest_invalid", "plugin.json 不是有效的 UTF-8 文本。"))?;
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|error| plugin_error("manifest_invalid", format!("plugin.json 格式错误：{error}")))?;
    if !value.is_object() {
        return Err(plugin_error("manifest_invalid", "plugin.json 顶层必须是 JSON 对象。"));
    }
    let mut manifest = manifest_from_value(value)?;

    if !valid_plugin_id(&manifest.id) {
        return Err(plugin_error(
            "manifest_invalid",
            "插件 id 只能包含字母、数字、点、下划线和短横线（≤64 字符，不以点开头，不含 ..）。",
        ));
    }

    if manifest.schema_version == 1 {
        if manifest.name.trim().is_empty() {
            return Err(plugin_error("manifest_invalid", "插件缺少 name。"));
        }
        if !manifest.actions.is_empty()
            && !manifest.capabilities.iter().any(|capability| capability == "process")
        {
            return Err(plugin_error(
                "manifest_invalid",
                "插件声明了可执行动作，但没有声明 process 能力。",
            ));
        }
        for action in &manifest.actions {
            if action.id.trim().is_empty() || action.label.trim().is_empty() {
                return Err(plugin_error("action_invalid", "插件动作缺少 id 或 label。"));
            }
            if action.command.trim().is_empty() {
                return Err(plugin_error("action_invalid", format!("插件动作 {} 缺少 command。", action.id)));
            }
            validate_action_command(&action.command, plugin_dir, true)?;
        }
        let ui = crate::plugins::resolve_ui_file(plugin_dir, &manifest.ui);
        return Ok(ValidatedManifest {
            manifest,
            ui,
            manifest_sha256,
        });
    }

    // schemaVersion == 2：严格契约。
    // 保留 id 只拦截 Local：plugin_store 的 preview/install/upgrade 一律以 Local 调用本函数，
    // Preset 仅来自随安装包分发的只读资源目录（preset_plugins_root 且不进 Local 安装链）。
    // RESERVED_PLUGIN_IDS 列表保持完整，第三方 zip/文件夹不能冒用官方 id。
    if trust == PluginTrust::Local && is_reserved_plugin_id(&manifest.id) {
        return Err(plugin_error(
            "reserved_plugin_id",
            format!("插件 id「{}」使用了保留命名空间，第三方插件不能使用。", manifest.id),
        ));
    }
    let name = manifest.name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(plugin_error(
            "manifest_invalid",
            format!("插件 name 必须为 1–{MAX_NAME_CHARS} 字符。"),
        ));
    }
    manifest.name = name.to_string();
    let version_text = manifest.version.trim();
    if version_text.is_empty() {
        return Err(plugin_error("version_invalid", "v2 插件必须提供符合 semver 的 version。"));
    }
    semver::Version::parse(version_text)
        .map_err(|_| plugin_error("version_invalid", format!("插件版本号不是合法的 semver：{version_text}")))?;
    manifest.version = version_text.to_string();
    if manifest.description.chars().count() > MAX_DESCRIPTION_CHARS {
        return Err(plugin_error(
            "manifest_invalid",
            format!("插件 description 超过 {MAX_DESCRIPTION_CHARS} 字符。"),
        ));
    }
    if manifest.author.chars().count() > MAX_AUTHOR_CHARS {
        return Err(plugin_error(
            "manifest_invalid",
            format!("插件 author 超过 {MAX_AUTHOR_CHARS} 字符。"),
        ));
    }
    if manifest.license.trim().is_empty() {
        return Err(plugin_error(
            "manifest_invalid",
            "v2 插件必须提供非空 license。",
        ));
    }
    if manifest.license.chars().count() > MAX_LICENSE_CHARS {
        return Err(plugin_error(
            "manifest_invalid",
            format!("插件 license 超过 {MAX_LICENSE_CHARS} 字符。"),
        ));
    }
    if !manifest.homepage.trim().is_empty() && !validate_url_homepage(manifest.homepage.trim()) {
        return Err(plugin_error(
            "manifest_invalid",
            "插件 homepage 必须是 http:// 或 https:// 地址。",
        ));
    }
    let min_host = manifest.min_host_version.trim();
    if !min_host.is_empty() {
        let required = semver::Version::parse(min_host)
            .map_err(|_| plugin_error("version_invalid", format!("minHostVersion 不是合法的 semver：{min_host}")))?;
        let host = semver::Version::parse(HOST_VERSION).unwrap_or_else(|_| semver::Version::new(0, 0, 0));
        if host < required {
            return Err(plugin_error(
                "host_too_old",
                format!("插件需要 Maltese ≥ {required}（当前版本 {host}）。"),
            ));
        }
        manifest.min_host_version = min_host.to_string();
    } else {
        manifest.min_host_version.clear();
    }

    let mut capabilities: Vec<String> = Vec::new();
    let mut seen_capabilities = HashSet::new();
    for capability in &manifest.capabilities {
        let capability = capability.trim();
        if capability.is_empty() {
            return Err(plugin_error("unknown_capability", "插件 capabilities 包含空字符串。"));
        }
        if !seen_capabilities.insert(capability.to_string()) {
            continue;
        }
        if ALLOWED_CAPABILITIES.iter().any(|allowed| *allowed == capability) {
            capabilities.push(capability.to_string());
            continue;
        }
        if RESERVED_CAPABILITIES.iter().any(|reserved| *reserved == capability) {
            return Err(plugin_error(
                "unsupported_capability",
                format!("插件声明的能力「{capability}」在当前版本尚未开放（2.1.2+ 支持）。"),
            ));
        }
        return Err(plugin_error(
            "unknown_capability",
            format!("插件声明了未知能力「{capability}」。"),
        ));
    }
    manifest.capabilities = capabilities;
    if manifest.capabilities.iter().any(|capability| capability == "stickerPack")
        && (manifest.capabilities.iter().any(|capability| capability == "process")
            || !manifest.actions.is_empty())
    {
        return Err(plugin_error(
            "manifest_invalid",
            "表情包插件只允许数据（stickerPack），不能声明 actions 或 process 能力。",
        ));
    }
    if !manifest.actions.is_empty()
        && !manifest.capabilities.iter().any(|capability| capability == "process")
    {
        return Err(plugin_error(
            "manifest_invalid",
            "插件声明了可执行动作，但没有声明 process 能力。",
        ));
    }
    if manifest.actions.len() > MAX_ACTIONS {
        return Err(plugin_error(
            "action_invalid",
            format!("插件动作超过 {MAX_ACTIONS} 个。"),
        ));
    }
    let mut action_ids = HashSet::new();
    for (index, action) in manifest.actions.iter().enumerate() {
        validate_action_v2(action, index, plugin_dir)?;
        if !action_ids.insert(action.id.trim().to_string()) {
            return Err(plugin_error(
                "action_invalid",
                format!("插件动作 id 重复：{}", action.id.trim()),
            ));
        }
    }

    let ui_name = manifest.ui.trim();
    let ui = if ui_name.is_empty() {
        None
    } else if ui_name.eq_ignore_ascii_case("host") {
        if !trust.allows_host_ui() {
            return Err(plugin_error(
                "host_ui_reserved",
                "宿主界面（ui: \"host\"）仅限预置/官方插件，本地安装的第三方插件不能声明。",
            ));
        }
        Some("host".to_string())
    } else {
        match crate::plugins::resolve_ui_file(plugin_dir, ui_name) {
            Some(path) if path != "host" => Some(path),
            _ => {
                return Err(plugin_error(
                    "ui_path_invalid",
                    format!("插件界面文件不存在或不在插件目录内：{ui_name}"),
                ));
            }
        }
    };

    Ok(ValidatedManifest {
        manifest,
        ui,
        manifest_sha256,
    })
}

/// 比较升级前后的权限差异（老版本解析失败时 old 传 None，按新增处理）。
pub fn compute_permission_diff(
    old: Option<&PluginManifest>,
    new: &PluginManifest,
) -> PermissionDiff {
    let mut diff = PermissionDiff::default();
    let old_capabilities: HashSet<&str> = old
        .map(|manifest| manifest.capabilities.iter().map(String::as_str).collect())
        .unwrap_or_default();
    for capability in &new.capabilities {
        if !old_capabilities.contains(capability.as_str()) {
            diff.added_capabilities.push(capability.clone());
        }
    }
    for capability in old_capabilities {
        if !new.capabilities.iter().any(|item| item == capability) {
            diff.removed_capabilities.push(capability.to_string());
        }
    }
    diff.removed_capabilities.sort();
    let old_actions: Vec<&PluginAction> = old.map(|manifest| manifest.actions.iter().collect()).unwrap_or_default();
    for action in &new.actions {
        match old_actions.iter().find(|item| item.id == action.id) {
            None => diff.actions_added.push(action.id.clone()),
            Some(previous) => {
                if previous.command.trim() != action.command.trim() || previous.args != action.args {
                    diff.actions_changed.push(action.id.clone());
                }
            }
        }
    }
    let old_ui = old.map(|manifest| manifest.ui.trim()).unwrap_or("");
    diff.ui_changed = old_ui != new.ui.trim();
    diff
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionDiff {
    pub added_capabilities: Vec<String>,
    pub removed_capabilities: Vec<String>,
    pub actions_added: Vec<String>,
    pub actions_changed: Vec<String>,
    pub ui_changed: bool,
}

impl PermissionDiff {
    /// 新增权限或动作命令/参数变化必须再次确认。
    pub fn requires_consent(&self) -> bool {
        !self.added_capabilities.is_empty()
            || !self.actions_added.is_empty()
            || !self.actions_changed.is_empty()
    }
}

/// 相对路径统一为 `/`；用于树哈希与包校验。
fn relative_slash_path(root: &Path, path: &Path) -> Result<String, PluginError> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| plugin_error("package_unsafe_path", "路径不在插件根目录内。"))?;
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            std::path::Component::Normal(value) => parts.push(value.to_string_lossy().to_string()),
            _ => return Err(plugin_error("package_unsafe_path", "路径包含非法片段。")),
        }
    }
    Ok(parts.join("/"))
}

fn is_hidden_metadata(relative: &str) -> bool {
    relative.split('/').any(|segment| segment.starts_with(".maltese-"))
}

/// 预置插件目录内的发行基线文件名（位于 `<preset_root>/preset-baseline.json`）。
pub const PRESET_BASELINE_FILE: &str = "preset-baseline.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetBaselineEntry {
    pub manifest_sha256: String,
    pub tree_sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetBaseline {
    pub version: u32,
    pub plugins: std::collections::BTreeMap<String, PresetBaselineEntry>,
}

/// 读取预置根下的发行基线：文件不存在返回 `Ok(None)`；存在但损坏/版本不符返回 `Err`（fail-closed）。
pub fn load_preset_baseline(preset_root: &Path) -> Result<Option<PresetBaseline>, PluginError> {
    let path = preset_root.join(PRESET_BASELINE_FILE);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(plugin_error(
                "io_failed",
                format!("无法读取预置插件发行基线：{error}"),
            ))
        }
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() || is_reparse_or_symlink(&metadata) {
        return Err(plugin_error(
            "manifest_invalid",
            "预置插件发行基线不是普通文件。",
        ));
    }
    let bytes = fs::read(&path)
        .map_err(|error| plugin_error("io_failed", format!("读取预置插件发行基线失败：{error}")))?;
    let baseline: PresetBaseline = serde_json::from_slice(&bytes).map_err(|error| {
        plugin_error(
            "manifest_invalid",
            format!("预置插件发行基线格式无效：{error}"),
        )
    })?;
    if baseline.version != 1 {
        return Err(plugin_error(
            "manifest_invalid",
            format!("不支持的预置插件发行基线版本：{}", baseline.version),
        ));
    }
    Ok(Some(baseline))
}

/// 为指定预置 id 列表计算发行基线（用于打包脚本自检与测试基线生成）。
pub fn compute_preset_baseline(
    preset_root: &Path,
    plugin_ids: &[&str],
) -> Result<PresetBaseline, PluginError> {
    let mut plugins = std::collections::BTreeMap::new();
    for id in plugin_ids {
        let dir = preset_root.join(id);
        if !dir.is_dir() {
            return Err(plugin_error(
                "package_layout_invalid",
                format!("预置插件目录不存在：{id}"),
            ));
        }
        let manifest_sha256 = hash_file_sha256(&dir.join(MANIFEST_FILE))?;
        let tree_sha256 = compute_tree_sha256(&dir)?;
        plugins.insert(
            (*id).to_string(),
            PresetBaselineEntry {
                manifest_sha256,
                tree_sha256,
            },
        );
    }
    Ok(PresetBaseline { version: 1, plugins })
}

/// 校验单个预置插件目录是否与发行基线记录一致（manifest 哈希 + 整树哈希）。
pub fn verify_preset_entry(dir: &Path, entry: &PresetBaselineEntry) -> bool {
    let Ok(manifest_sha256) = hash_file_sha256(&dir.join(MANIFEST_FILE)) else {
        return false;
    };
    if !manifest_sha256.eq_ignore_ascii_case(entry.manifest_sha256.trim()) {
        return false;
    }
    compute_tree_sha256(dir)
        .map(|tree_sha256| tree_sha256.eq_ignore_ascii_case(entry.tree_sha256.trim()))
        .unwrap_or(false)
}

/// 插件目录树哈希：按相对路径排序，逐文件写入 `路径 \0 长度 \0 sha256(内容)` 再整体 SHA-256。
/// 跳过 `.maltese-*` 元数据；发现符号链接/重解析点直接拒绝。
pub fn compute_tree_sha256(root: &Path) -> Result<String, PluginError> {
    let canonical_root = root
        .canonicalize()
        .map_err(|error| plugin_error("package_layout_invalid", format!("无法读取插件目录：{error}")))?;
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    collect_tree_files(&canonical_root, &canonical_root, &mut files)?;
    files.sort_by(|left, right| left.0.cmp(&right.0));
    let mut hasher = Sha256::new();
    for (relative, path) in files {
        if is_hidden_metadata(&relative) {
            continue;
        }
        let bytes = fs::read(&path)
            .map_err(|error| plugin_error("package_layout_invalid", format!("无法读取插件文件 {relative}：{error}")))?;
        let digest = sha256_hex(&bytes);
        hasher.update(relative.as_bytes());
        hasher.update(b"\0");
        hasher.update(bytes.len().to_string().as_bytes());
        hasher.update(b"\0");
        hasher.update(digest.as_bytes());
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn collect_tree_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) -> Result<(), PluginError> {
    let entries = fs::read_dir(dir)
        .map_err(|error| plugin_error("package_layout_invalid", format!("无法读取目录 {}：{error}", dir.display())))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| plugin_error("package_layout_invalid", format!("无法读取插件条目：{error}")))?;
        if is_reparse_or_symlink(&metadata) || metadata.file_type().is_symlink() {
            return Err(plugin_error(
                "package_unsupported_entry",
                format!("插件目录包含符号链接或重解析点：{}", path.display()),
            ));
        }
        if metadata.is_dir() {
            collect_tree_files(root, &path, out)?;
        } else if metadata.is_file() {
            out.push((relative_slash_path(root, &path)?, path));
        }
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn is_reparse_or_symlink(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub(crate) fn is_reparse_or_symlink(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

/// 判断路径本身是否为符号链接或重解析点（不跟随目标，用于防 user_dir 挂接劫持）。
pub fn is_reparse_entry(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_symlink() || is_reparse_or_symlink(&metadata))
        .unwrap_or(false)
}

fn check_single_file_limit(size: u64) -> Result<(), PluginError> {
    if size > MAX_SINGLE_FILE {
        return Err(plugin_error(
            "package_too_large",
            format!("插件包内单个文件超过 {} MiB 上限。", MAX_SINGLE_FILE / 1024 / 1024),
        ));
    }
    Ok(())
}

fn add_total_size(total: &mut u64, size: u64) -> Result<(), PluginError> {
    *total = total.saturating_add(size);
    if *total > MAX_TOTAL_UNCOMPRESSED {
        return Err(plugin_error(
            "package_too_large",
            format!("插件包解压后总体积超过 {} MiB 上限。", MAX_TOTAL_UNCOMPRESSED / 1024 / 1024),
        ));
    }
    Ok(())
}

/// 安全解包 zip：先列条目校验（数量/大小/压缩比/加密/压缩算法/路径/符号链接/重复/布局），
/// 再只解压到 target_plugin_dir。任何错误都不应在目标目录外落盘。
pub fn extract_zip_package(zip_path: &Path, target_plugin_dir: &Path) -> Result<u64, PluginError> {
    let package_sha256 = hash_file_sha256(zip_path)?;
    let file = fs::File::open(zip_path)
        .map_err(|error| plugin_error("source_invalid", format!("无法读取插件 zip：{error}")))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|error| plugin_error("package_layout_invalid", format!("插件 zip 无法解析：{error}")))?;
    if archive.len() > MAX_ENTRIES {
        return Err(plugin_error(
            "package_too_many_files",
            format!("插件包条目数超过 {MAX_ENTRIES} 个上限。"),
        ));
    }
    let mut seen_paths: HashSet<String> = HashSet::new();
    let mut file_entries: Vec<(usize, String, u64)> = Vec::new();
    let mut all_entries: Vec<String> = Vec::new();
    let mut total_size: u64 = 0;

    for index in 0..archive.len() {
        let entry = archive
            .by_index_raw(index)
            .map_err(|error| plugin_error("package_layout_invalid", format!("无法读取插件 zip 条目：{error}")))?;
        let raw_name = entry.name().to_string();
        if entry.is_symlink() {
            return Err(plugin_error(
                "package_unsupported_entry",
                format!("插件包包含符号链接条目：{raw_name}"),
            ));
        }
        if entry.encrypted() {
            return Err(plugin_error(
                "package_unsupported_entry",
                "插件包包含加密条目，不支持安装。",
            ));
        }
        let compression = entry.compression();
        if !matches!(
            compression,
            zip::CompressionMethod::Stored | zip::CompressionMethod::Deflated
        ) {
            return Err(plugin_error(
                "package_unsupported_entry",
                format!("插件包条目使用了不支持的压缩算法：{raw_name}"),
            ));
        }
        let path = validate_entry_path(&raw_name)?;
        let key = normalized_path_key(&path);
        if !seen_paths.insert(key) {
            return Err(plugin_error(
                "package_unsafe_path",
                format!("插件包包含重复路径（大小写不敏感）：{path}"),
            ));
        }
        all_entries.push(path.clone());
        let size = entry.size();
        let compressed = entry.compressed_size();
        if entry.is_dir() {
            continue;
        }
        check_single_file_limit(size)?;
        add_total_size(&mut total_size, size)?;
        if size > RATIO_MIN_UNCOMPRESSED {
            let ratio = size / compressed.max(1);
            if compressed == 0 || ratio > MAX_COMPRESSION_RATIO {
                return Err(plugin_error(
                    "package_too_large",
                    format!("插件包条目压缩比异常（疑似 zip bomb）：{path}"),
                ));
            }
        }
        file_entries.push((index, path, size));
    }

    // 布局：根含 plugin.json，或唯一一层子目录含 plugin.json，且根下不能散落其它顶层条目。
    let has_root_manifest = file_entries.iter().any(|(_, path, _)| path == MANIFEST_FILE);
    let root_prefix = if has_root_manifest {
        if file_entries
            .iter()
            .any(|(_, path, _)| path.ends_with("/plugin.json"))
        {
            return Err(plugin_error(
                "package_layout_invalid",
                "插件包同时包含根目录与子目录 plugin.json，无法确定插件根。",
            ));
        }
        None
    } else {
        let mut top_segments: HashSet<String> = HashSet::new();
        for path in &all_entries {
            let top = path.split('/').next().unwrap_or(path).to_string();
            top_segments.insert(top);
        }
        if top_segments.len() != 1 {
            return Err(plugin_error(
                "package_layout_invalid",
                "zip 里没有找到唯一的插件根目录（应位于压缩包根目录或唯一一层子目录里）。",
            ));
        }
        let top = top_segments.into_iter().next().unwrap_or_default();
        if !file_entries
            .iter()
            .any(|(_, path, _)| *path == format!("{top}/{MANIFEST_FILE}"))
        {
            return Err(plugin_error(
                "package_layout_invalid",
                "zip 里没有找到 plugin.json（应位于压缩包根目录或唯一一层子目录里）。",
            ));
        }
        Some(top)
    };

    fs::create_dir_all(target_plugin_dir)
        .map_err(|error| plugin_error("package_layout_invalid", format!("无法创建插件暂存目录：{error}")))?;

    let mut written_total: u64 = 0;
    for (index, path, expected_size) in file_entries {
        let relative = match root_prefix.as_deref() {
            Some(prefix) => path
                .strip_prefix(prefix)
                .and_then(|rest| rest.strip_prefix('/'))
                .unwrap_or(&path)
                .to_string(),
            None => path.clone(),
        };
        let relative_path = PathBuf::from(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
        if relative_path
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
        {
            return Err(plugin_error("package_unsafe_path", "插件包路径越界。"));
        }
        let destination = target_plugin_dir.join(&relative_path);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| plugin_error("package_layout_invalid", format!("无法创建插件子目录：{error}")))?;
        }
        let mut entry = archive
            .by_index(index)
            .map_err(|error| plugin_error("package_layout_invalid", format!("无法解压插件条目 {path}：{error}")))?;
        let mut output = fs::File::create(&destination)
            .map_err(|error| plugin_error("package_layout_invalid", format!("无法写入插件文件 {relative}：{error}")))?;
        let mut limited = (&mut entry).take(MAX_SINGLE_FILE + 1);
        let copied = io::copy(&mut limited, &mut output)
            .map_err(|error| plugin_error("package_layout_invalid", format!("解压插件文件失败：{error}")))?;
        if copied != expected_size || copied > MAX_SINGLE_FILE {
            return Err(plugin_error(
                "package_too_large",
                format!("插件条目解压后大小与清单不符：{path}"),
            ));
        }
        written_total = written_total.saturating_add(copied);
        if written_total > MAX_TOTAL_UNCOMPRESSED {
            return Err(plugin_error("package_too_large", "插件包解压后总体积超过上限。"));
        }
    }
    let _ = package_sha256;
    Ok(written_total)
}

/// 目录源安全复制：与 zip 共用路径/保留名/符号链接/大小/数量限制，且根目录必须直接含 plugin.json。
pub fn copy_folder_package(source: &Path, target_plugin_dir: &Path) -> Result<u64, PluginError> {
    if !source.is_dir() {
        return Err(plugin_error(
            "source_invalid",
            "请选择插件文件夹或 .zip（文件夹根目录需要包含 plugin.json）。",
        ));
    }
    let canonical_source = source
        .canonicalize()
        .map_err(|error| plugin_error("source_invalid", format!("无法读取插件来源：{error}")))?;
    if !canonical_source.join(MANIFEST_FILE).is_file() {
        return Err(plugin_error(
            "package_layout_invalid",
            "插件文件夹根目录必须直接包含 plugin.json。",
        ));
    }
    let mut files: Vec<(String, PathBuf, u64)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut total: u64 = 0;
    let mut entry_count = 0usize;
    collect_folder_entries(
        &canonical_source,
        &canonical_source,
        &mut files,
        &mut seen,
        &mut total,
        &mut entry_count,
    )?;
    fs::create_dir_all(target_plugin_dir)
        .map_err(|error| plugin_error("package_layout_invalid", format!("无法创建插件暂存目录：{error}")))?;
    for (relative, source_path, _) in &files {
        let destination = target_plugin_dir.join(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| plugin_error("package_layout_invalid", format!("无法创建插件目录：{error}")))?;
        }
        fs::copy(source_path, &destination)
            .map_err(|error| plugin_error("package_layout_invalid", format!("复制插件文件失败：{error}")))?;
    }
    Ok(total)
}

fn collect_folder_entries(
    root: &Path,
    dir: &Path,
    files: &mut Vec<(String, PathBuf, u64)>,
    seen: &mut HashSet<String>,
    total: &mut u64,
    entry_count: &mut usize,
) -> Result<(), PluginError> {
    let entries = fs::read_dir(dir)
        .map_err(|error| plugin_error("package_layout_invalid", format!("无法读取插件目录：{error}")))?;
    for entry in entries.flatten() {
        *entry_count += 1;
        if *entry_count > MAX_ENTRIES {
            return Err(plugin_error(
                "package_too_many_files",
                format!("插件目录条目数超过 {MAX_ENTRIES} 个上限。"),
            ));
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| plugin_error("package_layout_invalid", format!("无法读取插件文件：{error}")))?;
        if is_reparse_or_symlink(&metadata) || metadata.file_type().is_symlink() {
            return Err(plugin_error(
                "package_unsupported_entry",
                format!("插件文件夹包含符号链接或重解析点：{}", path.display()),
            ));
        }
        let relative = relative_slash_path(root, &path)?;
        let validated = validate_entry_path(&relative)?;
        if !seen.insert(normalized_path_key(&validated)) {
            return Err(plugin_error(
                "package_unsafe_path",
                format!("插件文件夹包含重复路径（大小写不敏感）：{validated}"),
            ));
        }
        if metadata.is_dir() {
            collect_folder_entries(root, &path, files, seen, total, entry_count)?;
        } else if metadata.is_file() {
            let size = metadata.len();
            check_single_file_limit(size)?;
            add_total_size(total, size)?;
            files.push((validated, path, size));
        } else {
            return Err(plugin_error(
                "package_unsupported_entry",
                format!("插件文件夹包含不支持的文件类型：{}", path.display()),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(name: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "maltese-plugin-package-test-{name}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_manifest(dir: &Path, manifest: serde_json::Value) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(MANIFEST_FILE), serde_json::to_vec_pretty(&manifest).unwrap()).unwrap();
    }

    fn base_v2() -> serde_json::Value {
        serde_json::json!({
            "schemaVersion": 2,
            "id": "demo-plugin",
            "name": "Demo Plugin",
            "version": "1.2.3",
            "description": "demo",
            "author": "tester",
            "homepage": "https://example.com/demo",
            "license": "MIT",
            "minHostVersion": "2.1.0",
            "ui": "index.html",
            "capabilities": ["process"],
            "actions": [{
                "id": "say-hello",
                "label": "打招呼",
                "description": "demo action",
                "command": "powershell.exe",
                "args": ["-NoProfile", "-File", "${pluginDir}\\hello.ps1"]
            }]
        })
    }

    #[test]
    fn v1_legacy_manifest_stays_compatible() {
        let dir = temp_dir("v1");
        fs::write(dir.join("index.html"), "<h1>ok</h1>").unwrap();
        fs::write(dir.join("hello.ps1"), "Write-Host hi").unwrap();
        write_manifest(
            &dir,
            serde_json::json!({
                "id": "hello-world",
                "name": "Hello World",
                "version": "0.1.0",
                "capabilities": ["process"],
                "ui": "index.html",
                "actions": [{
                    "id": "say-hello",
                    "label": "打招呼",
                    "command": "powershell.exe",
                    "args": ["-NoProfile", "-File", "${pluginDir}\\hello.ps1"]
                }]
            }),
        );
        let validated = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap();
        assert_eq!(validated.manifest.schema_version, 1);
        assert!(validated.ui.as_deref().unwrap().ends_with("index.html"));
        assert_eq!(validated.manifest_sha256.len(), 64);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v1_host_ui_and_reserved_ids_keep_working() {
        let dir = temp_dir("v1-host");
        write_manifest(
            &dir,
            serde_json::json!({
                "id": "video-automation",
                "name": "自动刷视频",
                "version": "0.2.5",
                "ui": "host",
                "capabilities": ["autonomousBrowse", "readOnly"]
            }),
        );
        let validated = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap();
        assert_eq!(validated.ui.as_deref(), Some("host"));
        assert_eq!(validated.manifest.capabilities, vec!["autonomousBrowse", "readOnly"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v1_missing_ui_file_is_still_lenient_but_unknown_capabilities_ignored() {
        let dir = temp_dir("v1-missing-ui");
        write_manifest(
            &dir,
            serde_json::json!({
                "id": "legacy-plugin",
                "name": "Legacy",
                "ui": "missing.html",
                "capabilities": ["whatever"]
            }),
        );
        let validated = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap();
        assert_eq!(validated.ui, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_valid_manifest_passes() {
        let dir = temp_dir("v2-valid");
        fs::write(dir.join("index.html"), "<h1>ok</h1>").unwrap();
        fs::write(dir.join("hello.ps1"), "Write-Host hi").unwrap();
        write_manifest(&dir, base_v2());
        let validated = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap();
        assert_eq!(validated.manifest.schema_version, 2);
        assert_eq!(validated.manifest.version, "1.2.3");
        assert_eq!(validated.manifest.capabilities, vec!["process"]);
        assert!(validated.ui.as_deref().unwrap().ends_with("index.html"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_rejects_unsupported_schema_and_invalid_types() {
        let dir = temp_dir("v2-schema");
        let mut manifest = base_v2();
        manifest["schemaVersion"] = serde_json::json!(3);
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "manifest_unsupported_schema"
        );
        let mut manifest = base_v2();
        manifest["schemaVersion"] = serde_json::json!("2");
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "manifest_invalid"
        );
        fs::write(dir.join("plugin.json"), "{not-json").unwrap();
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "manifest_invalid"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_rejects_reserved_ids_and_maltese_namespace() {
        let dir = temp_dir("v2-reserved");
        fs::write(dir.join("index.html"), "ok").unwrap();
        for id in [
            "video-automation",
            "RELATION",
            "orca-monitor",
            "douyin-open-cli",
            "billiards",
            "relationship",
            "sticker-pack",
            "douyin-minigames",
            "STICKER-PACK",
            "maltese.core",
            "Maltese-tools",
        ] {
            let mut manifest = base_v2();
            manifest["id"] = serde_json::json!(id);
            manifest["capabilities"] = serde_json::json!([]);
            manifest["actions"] = serde_json::json!([]);
            write_manifest(&dir, manifest);
            let error = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err();
            assert_eq!(error.code, "reserved_plugin_id", "id={id}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_host_ui_only_allowed_for_preset_or_official_trust() {
        let dir = temp_dir("v2-host-ui");
        let mut manifest = base_v2();
        manifest["ui"] = serde_json::json!("host");
        manifest["capabilities"] = serde_json::json!([]);
        manifest["actions"] = serde_json::json!([]);
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "host_ui_reserved"
        );
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Preset).unwrap().ui.as_deref(),
            Some("host")
        );
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Official).unwrap().ui.as_deref(),
            Some("host")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_capabilities_are_strict_and_reserved_are_rejected() {
        let dir = temp_dir("v2-capabilities");
        fs::write(dir.join("index.html"), "ok").unwrap();
        let mut manifest = base_v2();
        manifest["capabilities"] = serde_json::json!(["process", "process", "ui.html"]);
        write_manifest(&dir, manifest);
        let validated = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap();
        assert_eq!(validated.manifest.capabilities, vec!["process", "ui.html"]);

        for reserved in RESERVED_CAPABILITIES {
            let mut manifest = base_v2();
            manifest["capabilities"] = serde_json::json!(["process", reserved]);
            write_manifest(&dir, manifest);
            let error = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err();
            assert_eq!(error.code, "unsupported_capability", "capability={reserved}");
        }
        for unknown in ["autonomousBrowse", "readOnly", "root"] {
            let mut manifest = base_v2();
            manifest["capabilities"] = serde_json::json!([unknown]);
            write_manifest(&dir, manifest);
            let error = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err();
            assert_eq!(error.code, "unknown_capability", "capability={unknown}");
        }
        // 有 actions 但没有 process
        let mut manifest = base_v2();
        manifest["capabilities"] = serde_json::json!([]);
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "manifest_invalid"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_sticker_pack_capability_is_allowed_only_for_data_packs() {
        let dir = temp_dir("v2-sticker-pack");
        let mut manifest = base_v2();
        manifest["id"] = serde_json::json!("demo-pack");
        manifest["ui"] = serde_json::json!("");
        manifest["capabilities"] = serde_json::json!(["stickerPack"]);
        manifest["actions"] = serde_json::json!([]);
        write_manifest(&dir, manifest.clone());
        let validated = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap();
        assert_eq!(validated.manifest.capabilities, vec!["stickerPack"]);
        assert_eq!(validated.ui, None);

        // stickerPack 与 process 能力互斥。
        manifest["capabilities"] = serde_json::json!(["stickerPack", "process"]);
        write_manifest(&dir, manifest.clone());
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "manifest_invalid"
        );

        // stickerPack 与 actions 互斥（即使没有 process 也按数据型契约拒绝）。
        manifest["capabilities"] = serde_json::json!(["stickerPack"]);
        manifest["actions"] = serde_json::json!([{
            "id": "run",
            "label": "运行",
            "command": "powershell.exe",
            "args": []
        }]);
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "manifest_invalid"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_version_and_min_host_version_are_validated() {
        let dir = temp_dir("v2-version");
        fs::write(dir.join("index.html"), "ok").unwrap();
        for bad in ["", "1.2", "v1.2.3", "1.2.3.4", "abc"] {
            let mut manifest = base_v2();
            manifest["version"] = serde_json::json!(bad);
            write_manifest(&dir, manifest);
            let error = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err();
            assert_eq!(error.code, "version_invalid", "version={bad}");
        }
        let mut manifest = base_v2();
        manifest["minHostVersion"] = serde_json::json!("not-semver");
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "version_invalid"
        );
        let mut manifest = base_v2();
        manifest["minHostVersion"] = serde_json::json!("9.0.0");
        write_manifest(&dir, manifest);
        let error = validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err();
        assert_eq!(error.code, "host_too_old");
        assert!(error.message.contains("9.0.0"));
        // 不写 minHostVersion 仍合法
        let mut manifest = base_v2();
        manifest.as_object_mut().unwrap().remove("minHostVersion");
        write_manifest(&dir, manifest);
        assert!(validate_manifest_in_dir(&dir, PluginTrust::Local).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_action_limits_and_duplicate_ids_are_rejected() {
        let dir = temp_dir("v2-actions");
        fs::write(dir.join("index.html"), "ok").unwrap();
        let mut manifest = base_v2();
        manifest["actions"] = serde_json::json!([
            {"id": "dup", "label": "A", "command": "powershell.exe", "args": []},
            {"id": "dup", "label": "B", "command": "powershell.exe", "args": []}
        ]);
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "action_invalid"
        );
        for bad_id in ["", "has space", "中文", "a/b", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"] {
            let mut manifest = base_v2();
            manifest["actions"] = serde_json::json!([
                {"id": bad_id, "label": "A", "command": "powershell.exe", "args": []}
            ]);
            write_manifest(&dir, manifest);
            assert_eq!(
                validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
                "action_invalid",
                "id={bad_id}"
            );
        }
        let mut manifest = base_v2();
        manifest["actions"] = serde_json::json!([
            {"id": "too-many-args", "label": "A", "command": "powershell.exe", "args": vec!["x"; 33]}
        ]);
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "action_invalid"
        );
        let mut manifest = base_v2();
        manifest["actions"] = serde_json::json!([
            {"id": "long-arg", "label": "A", "command": "powershell.exe", "args": ["x".repeat(2049)]}
        ]);
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "action_invalid"
        );
        let mut manifest = base_v2();
        let mut nul_arg = String::from("a");
        nul_arg.push('\0');
        nul_arg.push('b');
        manifest["actions"] = serde_json::json!([
            {"id": "nul-arg", "label": "A", "command": "powershell.exe", "args": []}
        ]);
        manifest["actions"][0]["args"] = serde_json::Value::Array(vec![serde_json::Value::String(nul_arg)]);
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "action_invalid"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_ui_path_must_exist_inside_plugin_dir() {
        let dir = temp_dir("v2-ui");
        let mut manifest = base_v2();
        manifest["capabilities"] = serde_json::json!([]);
        manifest["actions"] = serde_json::json!([]);
        manifest["ui"] = serde_json::json!("missing.html");
        write_manifest(&dir, manifest);
        assert_eq!(
            validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
            "ui_path_invalid"
        );
        let mut manifest = base_v2();
        manifest["capabilities"] = serde_json::json!([]);
        manifest["actions"] = serde_json::json!([]);
        for bad_ui in ["../evil.html", "C:\\Windows\\win.ini", "\\\\server\\share\\a.html", "/etc/passwd"] {
            manifest["ui"] = serde_json::json!(bad_ui);
            write_manifest(&dir, manifest.clone());
            assert_eq!(
                validate_manifest_in_dir(&dir, PluginTrust::Local).unwrap_err().code,
                "ui_path_invalid",
                "ui={bad_ui}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn command_policy_allows_interpreters_and_plugin_local_executables() {
        let dir = temp_dir("command-policy");
        fs::create_dir_all(dir.join("bin")).unwrap();
        fs::write(dir.join("bin").join("helper.exe"), b"MZ").unwrap();
        fs::write(dir.join("script.ps1"), "1").unwrap();
        for interpreter in ["powershell.exe", "PowerShell.EXE", "pwsh.exe", "python.exe", "python3.exe", "node.exe"] {
            assert!(validate_action_command(interpreter, &dir, false).is_ok(), "{interpreter}");
        }
        assert!(validate_action_command("bin/helper.exe", &dir, false).is_ok());
        assert!(validate_action_command("bin\\helper.exe", &dir, false).is_ok());
        for bad in [
            "cmd.exe",
            "wscript.exe",
            "mshta.exe",
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            "\\\\server\\share\\tool.exe",
            "..\\outside.exe",
            "bin/../../outside.exe",
            "script.ps1",
            "missing.exe",
            "${pluginDir}\\bin\\helper.exe",
        ] {
            assert_eq!(
                validate_action_command(bad, &dir, false).unwrap_err().code,
                "command_not_allowed",
                "command={bad}"
            );
        }
        // v1 兼容 ${pluginDir} 插件内路径
        assert!(validate_action_command("${pluginDir}\\bin\\helper.exe", &dir, true).is_ok());
        assert!(validate_action_command("${pluginDir}\\..\\evil.exe", &dir, true).is_err());
        let resolved = resolve_action_command(
            "powershell.exe",
            &["-File".to_string(), "${pluginDir}\\script.ps1".to_string()],
            &dir,
            false,
        )
        .unwrap();
        assert_eq!(resolved.0, "powershell.exe");
        assert!(resolved.1[1].ends_with("script.ps1"));
        let resolved_local = resolve_action_command("bin/helper.exe", &[], &dir, false).unwrap();
        assert!(Path::new(&resolved_local.0).is_absolute());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn entry_path_validation_rejects_traversal_ads_reserved_and_deep_paths() {
        assert_eq!(validate_entry_path("dir/file.txt").unwrap(), "dir/file.txt");
        assert_eq!(validate_entry_path("dir\\file.txt").unwrap(), "dir/file.txt");
        assert_eq!(validate_entry_path("dir/").unwrap(), "dir");
        for bad in [
            "",
            "..",
            "../evil.txt",
            "a/../b.txt",
            "/etc/passwd",
            "\\evil.txt",
            "C:\\evil.txt",
            "\\\\server\\share\\x.txt",
            "file.txt:ads",
            "CON",
            "con.txt",
            "NUL.tar.gz",
            "COM1",
            "lpt9.log",
            "trailing.",
            "trailing ",
            "a//b",
            "./a",
            "bad<name>.txt",
            "nul\0byte",
        ] {
            assert_eq!(
                validate_entry_path(bad).unwrap_err().code,
                "package_unsafe_path",
                "path={bad:?}"
            );
        }
        let deep = (0..17).map(|i| format!("d{i}")).collect::<Vec<_>>().join("/");
        assert_eq!(validate_entry_path(&deep).unwrap_err().code, "package_unsafe_path");
        let long = format!("{}.txt", "a".repeat(245));
        assert_eq!(validate_entry_path(&long).unwrap_err().code, "package_unsafe_path");
    }

    #[test]
    fn tree_hash_is_deterministic_and_tracks_content() {
        let dir = temp_dir("tree-hash");
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.txt"), "alpha").unwrap();
        fs::write(dir.join("sub").join("b.txt"), "beta").unwrap();
        fs::write(dir.join(".maltese-ignore"), "ignored").unwrap();
        let first = compute_tree_sha256(&dir).unwrap();
        let second = compute_tree_sha256(&dir).unwrap();
        assert_eq!(first, second);
        assert_eq!(first.len(), 64);
        fs::write(dir.join(".maltese-ignore"), "changed but ignored").unwrap();
        assert_eq!(compute_tree_sha256(&dir).unwrap(), first);
        fs::write(dir.join("sub").join("b.txt"), "changed").unwrap();
        assert_ne!(compute_tree_sha256(&dir).unwrap(), first);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn permission_diff_reports_added_capabilities_actions_and_consent_flag() {
        let old = PluginManifest {
            schema_version: 2,
            id: "demo".into(),
            name: "Demo".into(),
            version: "1.0.0".into(),
            description: String::new(),
            author: String::new(),
            homepage: String::new(),
            license: String::new(),
            min_host_version: String::new(),
            ui: "index.html".into(),
            capabilities: vec!["process".into()],
            actions: vec![PluginAction {
                id: "run".into(),
                label: "Run".into(),
                description: String::new(),
                command: "powershell.exe".into(),
                args: vec!["-File".into(), "${pluginDir}\\a.ps1".into()],
            }],
        };
        let mut same = old.clone();
        let diff = compute_permission_diff(Some(&old), &same);
        assert!(!diff.requires_consent());
        assert!(diff.added_capabilities.is_empty());

        same.version = "1.1.0".into();
        same.actions[0].args = vec!["-File".into(), "${pluginDir}\\b.ps1".into()];
        let diff = compute_permission_diff(Some(&old), &same);
        assert!(diff.requires_consent());
        assert_eq!(diff.actions_changed, vec!["run"]);

        same.actions.push(PluginAction {
            id: "extra".into(),
            label: "Extra".into(),
            description: String::new(),
            command: "node.exe".into(),
            args: vec![],
        });
        let diff = compute_permission_diff(Some(&old), &same);
        assert_eq!(diff.actions_added, vec!["extra"]);

        let mut cap = old.clone();
        cap.capabilities.push("network".into());
        let diff = compute_permission_diff(Some(&old), &cap);
        assert_eq!(diff.added_capabilities, vec!["network"]);
        assert!(diff.requires_consent());
    }

    #[test]
    fn error_code_parser_reads_frozen_codes_only() {
        let error = plugin_error("plugin_disabled", "已停用");
        assert_eq!(error.user_message(), "[plugin_disabled] 已停用");
        assert_eq!(parse_error_code("[plugin_disabled] 已停用"), Some("plugin_disabled"));
        assert_eq!(parse_error_code("普通错误"), None);
        assert_eq!(parse_error_code("[not_a_frozen_code] x"), None);
        assert!(ERROR_CODES.contains(&"permission_consent_required"));
    }
}
