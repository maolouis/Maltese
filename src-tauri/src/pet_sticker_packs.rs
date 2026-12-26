//! 拓展表情包插件（T-67 S0+S1）：数据型 `stickerPack` 插件的清单解析、校验与只读目录。
//!
//! 设计约束（详见 docs/sticker-pack-plugin.md）：
//! - 只读：本模块不写任何文件，绝不把插件 GIF 复制回内置 `assets/pets/` 或 `pet-gifs/`；
//! - 纯函数可测：`scan_packs` / `inspect_gif` 不依赖 Tauri runtime，方便单测；
//! - 校验 V1–V9：schema、必填 license、路径穿越/符号链接、GIF 魔数与尺寸、
//!   zip/配额、词表（状态/动作/情绪/贴纸）、越权 actions/process、全局上限、排序去重。
//!
//! 数据只在内存里按需扫描；`revision` 是目录内容的确定性指纹（FNV-1a 52 位），
//! 内容不变则不变、任意字段变化则变化，供前端 useMemo / 刷新去重使用。

use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};
use tauri::AppHandle;

pub const PACK_FILE: &str = "sticker-pack.json";
pub const CAPABILITY: &str = "stickerPack";
pub const MANAGER_CAPABILITY: &str = "stickerPackManager";
/// 表情包管理插件（S5 宿主界面）的唯一合法 id；其它 id 声明 `stickerPackManager` 会被忽略。
pub const MANAGER_PLUGIN_ID: &str = "sticker-pack";
pub const SCHEMA_VERSION: u64 = 1;

pub const MAX_GIF_BYTES: u64 = 2 * 1024 * 1024;
pub const MIN_GIF_DIMENSION: u32 = 16;
pub const MAX_GIF_DIMENSION: u32 = 512;
pub const MAX_ENTRIES_PER_PACK: usize = 120;
pub const MAX_PACK_BYTES: u64 = 20 * 1024 * 1024;
pub const MAX_GLOBAL_ENTRIES: usize = 360;
pub const MAX_GLOBAL_BYTES: u64 = 60 * 1024 * 1024;
pub const MIN_WEIGHT: f64 = 0.1;
pub const MAX_WEIGHT: f64 = 3.0;
pub const MAX_NAME_CHARS: usize = 60;
pub const MAX_LICENSE_CHARS: usize = 80;
pub const MAX_SOURCE_CHARS: usize = 300;
pub const MAX_LABEL_CHARS: usize = 40;
pub const MAX_RELATIVE_PATH_CHARS: usize = 200;

/// 25 个可声明的狗生状态（与 src/petCharacters.ts 的 STATE_TO_ACTION 同步）。
pub const STATES: [&str; 25] = [
    "idle", "resting", "listening", "working", "attention", "pet", "eating", "pickup", "scared",
    "sleeping", "celebrate", "happy", "relax", "chin", "spin", "play", "hide", "chase", "peek",
    "angry", "cry", "love", "ride", "bath", "costume",
];

/// 状态 → 动作目录映射（镜像 pet_characters::state_to_action，测试保证同步；
/// 前端 TS 侧用同名表匹配，这里保留给未来原生渲染器与同步测试）。
#[allow(dead_code)]
pub const STATE_TO_ACTION: [(&str, &str); 25] = [
    ("idle", "idle"),
    ("resting", "relax"),
    ("listening", "peek"),
    ("working", "work"),
    ("attention", "paper"),
    ("pet", "pet"),
    ("eating", "eat"),
    ("pickup", "pickup"),
    ("scared", "scared"),
    ("sleeping", "sleep"),
    ("celebrate", "hop"),
    ("happy", "happy"),
    ("relax", "relax"),
    ("chin", "chin"),
    ("spin", "spin"),
    ("play", "play"),
    ("hide", "hide"),
    ("chase", "chase"),
    ("peek", "peek"),
    ("angry", "angry"),
    ("cry", "cry"),
    ("love", "love"),
    ("ride", "ride"),
    ("bath", "bath"),
    ("costume", "costume"),
];

/// 27 个动作目录：状态动作并集（23）+ 只在回退链里出现的 groom / nervous / deep / walk。
pub const ACTIONS: [&str; 27] = [
    "idle", "happy", "pet", "chin", "pickup", "spin", "hop", "sleep", "deep", "walk", "chase",
    "scared", "nervous", "relax", "groom", "eat", "paper", "work", "peek", "play", "hide", "angry",
    "cry", "love", "ride", "bath", "costume",
];

pub const CHARACTERS: [&str; 3] = ["xiaobai", "xiaojimao", "duo"];
pub const DUO_EMOTIONS: [&str; 6] = ["sad", "scared", "comfort", "happy", "playful", "calm"];
pub const STICKER_IDS: [&str; 12] = [
    "happy", "celebrate", "love", "pet", "play", "sleeping", "eating", "chin", "peek", "cry",
    "angry", "relax",
];

#[allow(dead_code)]
pub fn state_to_action_exact(state: &str) -> Option<&'static str> {
    STATE_TO_ACTION
        .iter()
        .find(|(key, _)| *key == state)
        .map(|(_, action)| *action)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackIssue {
    pub plugin_id: String,
    pub code: String,
    pub message: String,
    /// "error"（条目/整包被跳过）或 "warning"（已降级但继续）。
    pub severity: String,
    /// 出问题的条目引用：相对文件名，或 `#index`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
}

impl PackIssue {
    fn new(plugin_id: &str, code: &str, severity: &str, message: impl Into<String>) -> Self {
        Self {
            plugin_id: plugin_id.to_string(),
            code: code.to_string(),
            message: message.into(),
            severity: severity.to_string(),
            entry: None,
        }
    }

    fn for_entry(
        plugin_id: &str,
        code: &str,
        severity: &str,
        message: impl Into<String>,
        entry: Option<&str>,
    ) -> Self {
        Self {
            plugin_id: plugin_id.to_string(),
            code: code.to_string(),
            message: message.into(),
            severity: severity.to_string(),
            entry: entry.map(str::to_string),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PetStickerPackEntry {
    /// `<pluginId>:<relativeFile>`，全局唯一。
    pub id: String,
    pub plugin_id: String,
    /// 绝对路径（原始形式，不带 `\\?\` 前缀），供 convertFileSrc 使用。
    pub file: String,
    pub relative_file: String,
    pub states: Vec<String>,
    pub actions: Vec<String>,
    pub emotions: Vec<String>,
    pub stickers: Vec<String>,
    pub weight: f64,
    pub label: String,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PetStickerPack {
    pub plugin_id: String,
    pub plugin_name: String,
    pub plugin_version: String,
    pub plugin_path: String,
    pub pack_path: String,
    pub name: String,
    pub license: String,
    pub source: String,
    pub characters: Vec<String>,
    pub disabled: bool,
    pub entries: Vec<PetStickerPackEntry>,
    pub issues: Vec<PackIssue>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PetStickerPackCatalog {
    /// 内容指纹（52 位），不是自增计数；内容不变时保持稳定。
    pub revision: u64,
    pub packs: Vec<PetStickerPack>,
    pub issues: Vec<PackIssue>,
    /// `sticker-pack` 管理插件已安装且被停用：前端暂停全部表情包（Q3）。
    pub manager_disabled: bool,
}

impl PetStickerPackCatalog {
    pub fn empty(manager_disabled: bool) -> Self {
        Self {
            revision: 0,
            packs: Vec::new(),
            issues: Vec::new(),
            manager_disabled,
        }
    }
}

/// 校验 GIF 头与最小结构，返回 (width, height)。
/// 只信任文件头与结构边界，不解码像素；16..=512 的尺寸范围防止 65535×65535 头。
pub fn inspect_gif(bytes: &[u8]) -> Result<(u32, u32), &'static str> {
    if bytes.len() < 13 {
        return Err("invalid-gif");
    }
    if !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Err("invalid-gif");
    }
    let width = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
    let height = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
    if !(MIN_GIF_DIMENSION..=MAX_GIF_DIMENSION).contains(&width)
        || !(MIN_GIF_DIMENSION..=MAX_GIF_DIMENSION).contains(&height)
    {
        return Err("invalid-gif-dimensions");
    }
    let global_color_table = if bytes[10] & 0x80 != 0 {
        3usize << (((bytes[10] & 0x07) as usize) + 1)
    } else {
        0
    };
    let minimum = 13usize.saturating_add(global_color_table).saturating_add(1);
    if bytes.len() < minimum || bytes.last() != Some(&0x3B) {
        return Err("invalid-gif");
    }
    Ok((width, height))
}

/// 只做词法检查：相对 POSIX 路径、以 `.gif` 结尾、不含任何可逃逸或 Windows 语义特殊写法。
fn lexical_path_error(file: &str) -> Option<&'static str> {
    if file.is_empty() || file.chars().count() > MAX_RELATIVE_PATH_CHARS {
        return Some("unsafe-path");
    }
    if file.contains('\\') || file.contains(':') || file.starts_with('/') {
        return Some("unsafe-path");
    }
    if file.chars().any(char::is_control) {
        return Some("unsafe-path");
    }
    if !file.to_ascii_lowercase().ends_with(".gif") {
        return Some("not-gif-extension");
    }
    for segment in file.split('/') {
        // 空段覆盖 `a//b` 与结尾 `/`；`.` / `..` 是路径穿越；结尾点/空格在 Windows 上会被吞掉。
        if segment.is_empty() || segment == "." || segment == ".." {
            return Some("unsafe-path");
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Some("unsafe-path");
        }
    }
    None
}

fn join_relative(directory: &Path, relative: &str) -> PathBuf {
    let mut path = directory.to_path_buf();
    for segment in relative.split('/') {
        path.push(segment);
    }
    path
}

fn parse_character_scope(raw: Option<&Value>) -> Result<Vec<String>, &'static str> {
    let Some(value) = raw else {
        return Ok(vec!["xiaobai".to_string(), "xiaojimao".to_string()]);
    };
    if value.is_null() {
        return Ok(vec!["xiaobai".to_string(), "xiaojimao".to_string()]);
    }
    let Some(items) = value.as_array() else {
        return Err("invalid-characters");
    };
    let mut chosen: HashSet<&str> = HashSet::new();
    for item in items {
        let Some(name) = item.as_str() else {
            return Err("invalid-characters");
        };
        if !CHARACTERS.contains(&name) {
            return Err("invalid-characters");
        }
        chosen.insert(name);
    }
    if chosen.is_empty() {
        return Err("invalid-characters");
    }
    // 按固定顺序输出，保证目录 JSON 确定性。
    Ok(CHARACTERS
        .iter()
        .filter(|name| chosen.contains(**name))
        .map(|name| (*name).to_string())
        .collect())
}

fn parse_vocab_list(
    value: Option<&Value>,
    allowed: &[&str],
    code: &'static str,
) -> Result<Vec<String>, &'static str> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err(code);
    };
    let mut result: Vec<String> = Vec::new();
    for item in items {
        let Some(name) = item.as_str() else {
            return Err(code);
        };
        if !allowed.contains(&name) {
            return Err(code);
        }
        if !result.iter().any(|existing| existing == name) {
            result.push(name.to_string());
        }
    }
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
fn validate_entry(
    plugin_id: &str,
    plugin_dir: &Path,
    plugin_dir_canonical: &Path,
    index: usize,
    raw: &Value,
    seen_files: &mut HashSet<PathBuf>,
    issues: &mut Vec<PackIssue>,
) -> Option<PetStickerPackEntry> {
    let Some(object) = raw.as_object() else {
        issues.push(PackIssue::for_entry(
            plugin_id,
            "invalid-entry",
            "error",
            format!("第 {} 条不是对象，已跳过", index + 1),
            None,
        ));
        return None;
    };
    let raw_file = object.get("file").and_then(Value::as_str).map(str::trim);
    let entry_ref = raw_file
        .filter(|file| !file.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("#{}", index + 1));
    let mut reject = |code: &str, message: String| {
        issues.push(PackIssue::for_entry(
            plugin_id,
            code,
            "error",
            message,
            Some(&entry_ref),
        ));
    };

    let Some(relative) = raw_file.filter(|file| !file.is_empty()) else {
        reject("missing-file", "条目缺少 file 字段".to_string());
        return None;
    };
    if let Some(code) = lexical_path_error(relative) {
        let message = if code == "not-gif-extension" {
            format!("条目 {relative} 不是 .gif 文件")
        } else {
            format!("条目 {relative} 不是安全的相对 .gif 路径")
        };
        reject(code, message);
        return None;
    }

    // V2/V3：路径必须留在插件目录内；符号链接（文件）直接拒绝，目录 junction 靠 canonicalize 兜底。
    let candidate = join_relative(plugin_dir, relative);
    let metadata = match fs::symlink_metadata(&candidate) {
        Ok(metadata) => metadata,
        Err(_) => {
            reject("missing-file", format!("找不到文件 {relative}"));
            return None;
        }
    };
    if metadata.file_type().is_symlink() {
        reject("symlink-rejected", format!("拒绝符号链接 {relative}"));
        return None;
    }
    if !metadata.is_file() {
        reject("not-a-file", format!("{relative} 不是普通文件"));
        return None;
    }
    let canonical = match candidate.canonicalize() {
        Ok(path) => path,
        Err(_) => {
            reject("missing-file", format!("无法解析文件 {relative}"));
            return None;
        }
    };
    if canonical == plugin_dir_canonical || !canonical.starts_with(plugin_dir_canonical) {
        reject("path-escape", format!("{relative} 指向插件目录之外"));
        return None;
    }
    if seen_files.contains(&canonical) {
        issues.push(PackIssue::for_entry(
            plugin_id,
            "duplicate-entry",
            "warning",
            format!("{relative} 与前面的条目指向同一文件，已忽略后一条"),
            Some(&entry_ref),
        ));
        return None;
    }
    if metadata.len() > MAX_GIF_BYTES {
        reject(
            "gif-too-large",
            format!("{relative} 超过单文件 2 MB 上限"),
        );
        return None;
    }
    let bytes = match fs::read(&canonical) {
        Ok(bytes) => bytes,
        Err(_) => {
            reject("missing-file", format!("无法读取文件 {relative}"));
            return None;
        }
    };
    if bytes.len() as u64 > MAX_GIF_BYTES {
        reject(
            "gif-too-large",
            format!("{relative} 超过单文件 2 MB 上限"),
        );
        return None;
    }
    let (width, height) = match inspect_gif(&bytes) {
        Ok(size) => size,
        Err(code) => {
            let message = match code {
                "invalid-gif-dimensions" => {
                    format!("{relative} 尺寸不在 {MIN_GIF_DIMENSION}..={MAX_GIF_DIMENSION} 像素范围内")
                }
                _ => format!("{relative} 不是有效的 GIF（文件头/结构不完整）"),
            };
            reject(code, message);
            return None;
        }
    };

    // V6：词表。
    let state = match object.get("state") {
        None | Some(Value::Null) => None,
        Some(value) => match value.as_str() {
            Some(name) if STATES.contains(&name) => Some(name.to_string()),
            _ => {
                reject("unknown-state", format!("{relative} 声明了未知状态"));
                return None;
            }
        },
    };
    let action = match object.get("action") {
        None | Some(Value::Null) => None,
        Some(value) => match value.as_str() {
            Some(name) if ACTIONS.contains(&name) => Some(name.to_string()),
            _ => {
                reject("unknown-action", format!("{relative} 声明了未知动作"));
                return None;
            }
        },
    };
    let emotions = match parse_vocab_list(object.get("emotion"), &DUO_EMOTIONS, "unknown-emotion") {
        Ok(list) => list,
        Err(code) => {
            reject(code, format!("{relative} 的 emotion 含未知情绪或格式错误"));
            return None;
        }
    };
    // 与 T-18 一致：正向（happy/playful）不与负向（sad/scared）混在同一条里。
    let has_positive = emotions.iter().any(|item| item == "happy" || item == "playful");
    let has_negative = emotions.iter().any(|item| item == "sad" || item == "scared");
    if has_positive && has_negative {
        reject(
            "emotion-polarity-mix",
            format!("{relative} 同时声明正负向情绪，违反情绪极性约束"),
        );
        return None;
    }
    let stickers = match parse_vocab_list(object.get("sticker"), &STICKER_IDS, "unknown-sticker") {
        Ok(list) => list,
        Err(code) => {
            reject(code, format!("{relative} 的 sticker 含未知贴纸或格式错误"));
            return None;
        }
    };
    let states: Vec<String> = state.into_iter().collect();
    let actions: Vec<String> = action.into_iter().collect();
    if states.is_empty() && actions.is_empty() && emotions.is_empty() && stickers.is_empty() {
        reject(
            "unmapped-entry",
            format!("{relative} 没有声明任何 state/action/emotion/sticker 映射"),
        );
        return None;
    }

    let (weight, weight_issue) = match object.get("weight") {
        None | Some(Value::Null) => (1.0, None),
        Some(value) => match value.as_f64() {
            Some(number) if number.is_finite() => {
                if number < MIN_WEIGHT {
                    (
                        MIN_WEIGHT,
                        Some(("weight-clamped", format!("{relative} 的 weight 低于 {MIN_WEIGHT}，已钳制"))),
                    )
                } else if number > MAX_WEIGHT {
                    (
                        MAX_WEIGHT,
                        Some(("weight-clamped", format!("{relative} 的 weight 高于 {MAX_WEIGHT}，已钳制"))),
                    )
                } else {
                    (number, None)
                }
            }
            _ => (1.0, Some(("invalid-weight", format!("{relative} 的 weight 不是数字，已按 1 处理")))),
        },
    };
    if let Some((code, message)) = weight_issue {
        issues.push(PackIssue::for_entry(
            plugin_id,
            code,
            "warning",
            message,
            Some(&entry_ref),
        ));
    }

    let raw_label = object.get("label").and_then(Value::as_str).unwrap_or("").trim();
    let label: String = raw_label.chars().take(MAX_LABEL_CHARS).collect();
    if raw_label.chars().count() > MAX_LABEL_CHARS {
        issues.push(PackIssue::for_entry(
            plugin_id,
            "label-truncated",
            "warning",
            format!("{relative} 的 label 超过 {MAX_LABEL_CHARS} 字，已截断"),
            Some(&entry_ref),
        ));
    }

    seen_files.insert(canonical);
    Some(PetStickerPackEntry {
        id: format!("{plugin_id}:{relative}"),
        plugin_id: plugin_id.to_string(),
        // 返回原始路径而不是 `\\?\C:\...`：convertFileSrc 与资产协议按普通绝对路径匹配。
        file: candidate.to_string_lossy().to_string(),
        relative_file: relative.to_string(),
        states,
        actions,
        emotions,
        stickers,
        weight,
        label,
        bytes: bytes.len() as u64,
        width,
        height,
    })
}

fn validate_pack_dir(
    manifest: &crate::plugin_package::PluginManifest,
    directory: &Path,
    disabled: bool,
) -> Result<PetStickerPack, Vec<PackIssue>> {
    let plugin_id = manifest.id.as_str();
    let fail = |code: &str, message: String| vec![PackIssue::new(plugin_id, code, "error", message)];

    // V1：必须有 sticker-pack.json。
    let pack_path = directory.join(PACK_FILE);
    let pack_path_text = pack_path.to_string_lossy().to_string();
    if !pack_path.is_file() {
        return Err(fail(
            "missing-pack-file",
            format!("声明了 {CAPABILITY} 能力但缺少 {PACK_FILE}"),
        ));
    }
    let text = fs::read_to_string(&pack_path).map_err(|error| {
        fail(
            "invalid-json",
            format!("无法读取 {PACK_FILE}：{error}"),
        )
    })?;
    let root: Value = serde_json::from_str(&text).map_err(|error| {
        fail("invalid-json", format!("{PACK_FILE} 不是合法 JSON：{error}"))
    })?;
    let Some(object) = root.as_object() else {
        return Err(fail(
            "invalid-manifest",
            format!("{PACK_FILE} 顶层必须是对象"),
        ));
    };

    if object.get("schemaVersion").and_then(Value::as_u64) != Some(SCHEMA_VERSION) {
        return Err(fail(
            "unsupported-schema",
            format!("schemaVersion 必须为 {SCHEMA_VERSION}"),
        ));
    }

    // V1/Q4：license 必填且非空（≤80 字符）。
    let license = match object.get("license").and_then(Value::as_str).map(str::trim) {
        Some(value) if !value.is_empty() && value.chars().count() <= MAX_LICENSE_CHARS => {
            value.to_string()
        }
        Some(value) if !value.is_empty() => {
            return Err(fail(
                "invalid-license",
                format!("license 超过 {MAX_LICENSE_CHARS} 字"),
            ));
        }
        _ => {
            return Err(fail(
                "missing-license",
                "缺少 license 字段（素材来源与授权必须写清楚）".to_string(),
            ));
        }
    };

    let mut pack_issues: Vec<PackIssue> = Vec::new();
    if !manifest.ui.trim().is_empty() && !manifest.ui.trim().eq_ignore_ascii_case("host") {
        pack_issues.push(PackIssue::new(
            plugin_id,
            "non-host-ui",
            "warning",
            "表情包插件声明了非 host 界面，已忽略其页面，仅使用数据",
        ));
    }

    let raw_name = object.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let name_source = if raw_name.is_empty() { manifest.name.trim() } else { raw_name };
    let name: String = name_source.chars().take(MAX_NAME_CHARS).collect();
    if name_source.chars().count() > MAX_NAME_CHARS {
        pack_issues.push(PackIssue::new(
            plugin_id,
            "name-truncated",
            "warning",
            format!("name 超过 {MAX_NAME_CHARS} 字，已截断"),
        ));
    }
    let raw_source = object.get("source").and_then(Value::as_str).unwrap_or("").trim();
    let source: String = raw_source.chars().take(MAX_SOURCE_CHARS).collect();
    if raw_source.chars().count() > MAX_SOURCE_CHARS {
        pack_issues.push(PackIssue::new(
            plugin_id,
            "source-truncated",
            "warning",
            format!("source 超过 {MAX_SOURCE_CHARS} 字，已截断"),
        ));
    }

    let characters = parse_character_scope(object.get("characters")).map_err(|code| {
        fail(
            code,
            format!("characters 必须是 {CHARACTERS:?} 的非空子集"),
        )
    })?;

    let Some(raw_entries) = object.get("entries").and_then(Value::as_array) else {
        return Err(fail("missing-entries", "entries 必须是数组".to_string()));
    };
    if raw_entries.is_empty() {
        return Err(fail("empty-entries", "entries 至少需要 1 条".to_string()));
    }
    let mut limited: &[Value] = raw_entries.as_slice();
    if limited.len() > MAX_ENTRIES_PER_PACK {
        pack_issues.push(PackIssue::new(
            plugin_id,
            "too-many-entries",
            "warning",
            format!(
                "entries 共 {} 条，超过单包 {MAX_ENTRIES_PER_PACK} 条上限，只保留前 {MAX_ENTRIES_PER_PACK} 条",
                limited.len()
            ),
        ));
        limited = &limited[..MAX_ENTRIES_PER_PACK];
    }

    let plugin_dir_canonical = directory.canonicalize().map_err(|error| {
        fail(
            "unsafe-path",
            format!("无法解析插件目录：{error}"),
        )
    })?;
    let mut seen_files: HashSet<PathBuf> = HashSet::new();
    let mut entries: Vec<PetStickerPackEntry> = Vec::new();
    let mut total_bytes: u64 = 0;
    for (index, raw) in limited.iter().enumerate() {
        if let Some(entry) = validate_entry(
            plugin_id,
            directory,
            &plugin_dir_canonical,
            index,
            raw,
            &mut seen_files,
            &mut pack_issues,
        ) {
            total_bytes = total_bytes.saturating_add(entry.bytes);
            if total_bytes > MAX_PACK_BYTES {
                // V5：单包合计超限 → 整包跳过，避免半残包。
                return Err(vec![PackIssue::new(
                    plugin_id,
                    "pack-too-large",
                    "error",
                    format!("单包 GIF 合计超过 {} MB 上限，已整包跳过", MAX_PACK_BYTES / 1024 / 1024),
                )]);
            }
            entries.push(entry);
        }
    }
    entries.sort_by(|left, right| left.id.cmp(&right.id));

    Ok(PetStickerPack {
        plugin_id: manifest.id.clone(),
        plugin_name: manifest.name.clone(),
        plugin_version: manifest.version.clone(),
        plugin_path: directory.to_string_lossy().to_string(),
        pack_path: pack_path_text,
        name,
        license,
        source,
        characters,
        disabled,
        entries,
        issues: pack_issues,
    })
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    // 52 位保证 JSON → JS number 精确表示。
    hash & 0x000f_ffff_ffff_ffff
}

fn catalog_revision(catalog: &PetStickerPackCatalog) -> u64 {
    let mut copy = catalog.clone();
    copy.revision = 0;
    match serde_json::to_vec(&copy) {
        Ok(bytes) => fnv1a(&bytes),
        Err(_) => 0,
    }
}

fn scan_root_dirs(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for entry in fs::read_dir(root).map_err(|error| error.to_string())?.flatten() {
        let path = entry.path();
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        // .staging / .backup 等事务目录以及符号链接/重解析点不是合法插件目录。
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() && !crate::plugin_package::is_reparse_entry(&path) {
            dirs.push(path);
        }
    }
    dirs.sort();
    Ok(dirs)
}

/// 只读扫描用户插件目录与预置插件目录，返回校验后的表情包目录。
/// 不写盘、不需要 Tauri runtime；`disabled` 来自 pinned_window::disabled_plugins()。
pub fn scan_packs(
    plugins_root: &Path,
    preset_root: Option<&Path>,
    disabled: &[String],
) -> PetStickerPackCatalog {
    scan_packs_with_roots(plugins_root, preset_root, disabled, None)
}

/// 生产路径：预置目录优先于用户目录（本地同名残留绝不遮蔽官方预置，预置自身校验异常同样 fail-closed 不回退本地）；
/// 用户第三方目录必须通过 T-49 权威安装登记与完整性校验，未登记/被篡改的目录整包跳过。
pub fn scan_packs_in_roots(
    roots: &crate::plugin_store::PluginRoots,
    disabled: &[String],
) -> PetStickerPackCatalog {
    scan_packs_with_roots(
        &roots.plugins_root,
        roots.preset_root.as_deref(),
        disabled,
        Some(roots),
    )
}

fn scan_packs_with_roots(
    plugins_root: &Path,
    preset_root: Option<&Path>,
    disabled: &[String],
    registry_roots: Option<&crate::plugin_store::PluginRoots>,
) -> PetStickerPackCatalog {
    let manager_disabled = disabled.iter().any(|id| id == MANAGER_PLUGIN_ID);
    let mut issues: Vec<PackIssue> = Vec::new();
    let mut packs: Vec<PetStickerPack> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    // 与 plugins.rs 保持同一信任优先级：Preset 优先于 Local，本地同名残留绝不遮蔽官方预置。
    let mut roots: Vec<(&Path, bool)> = Vec::new();
    if let Some(preset) = preset_root {
        roots.push((preset, false));
    }
    roots.push((plugins_root, true));
    let installed = match registry_roots {
        Some(roots) => match crate::plugin_store::read_installed_state(roots) {
            Ok(state) => Some(state.plugins),
            Err(error) => {
                issues.push(PackIssue::new(
                    "",
                    "plugin-state-unavailable",
                    "error",
                    format!("无法读取插件安装登记：{}", error.message),
                ));
                None
            }
        },
        None => None,
    };

    for (root, root_is_user) in roots {
        let root_canonical = root.canonicalize().ok();
        let preset_baseline = if root_is_user {
            None
        } else {
            crate::plugin_package::load_preset_baseline(root).ok().flatten()
        };
        let dirs = match scan_root_dirs(root) {
            Ok(dirs) => dirs,
            Err(error) => {
                if root_is_user {
                    issues.push(PackIssue::new(
                        "",
                        "plugins-dir-unavailable",
                        "error",
                        format!("无法读取插件目录：{error}"),
                    ));
                }
                continue;
            }
        };
        for dir in dirs {
            let dir_name = dir
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default();
            let manifest_path = dir.join(crate::plugins::MANIFEST_FILE);
            if !manifest_path.is_file() {
                continue;
            }
            // 先按目录名占位（预置优先于本地）：预置目录先占位后，即使预置自身校验异常也绝不回退到本地同名目录；
            // 本地同名残留不会遮蔽官方预置。
            if !seen_ids.insert(dir_name.clone()) {
                continue;
            }
            let trust = if root_is_user {
                crate::plugin_package::PluginTrust::Local
            } else {
                crate::plugin_package::PluginTrust::Preset
            };
            let validated = match crate::plugin_package::validate_manifest_in_dir(&dir, trust) {
                Ok(validated) => validated,
                Err(error) => {
                    // 只在目录里带 sticker-pack.json 时报出来，避免对普通坏插件重复刷屏。
                    if dir.join(PACK_FILE).is_file() {
                        issues.push(PackIssue::new(
                            &dir_name,
                            "invalid-plugin-manifest",
                            "error",
                            error.user_message(),
                        ));
                    }
                    continue;
                }
            };
            let manifest = validated.manifest;
            if manifest.id != dir_name {
                if manifest.capabilities.iter().any(|capability| capability == CAPABILITY)
                    || dir.join(PACK_FILE).is_file()
                {
                    issues.push(PackIssue::new(
                        &dir_name,
                        "manifest-id-mismatch",
                        "error",
                        format!("插件目录名「{dir_name}」与 plugin.json id「{}」不一致，已跳过", manifest.id),
                    ));
                }
                continue;
            }
            let has_pack = manifest.capabilities.iter().any(|capability| capability == CAPABILITY);
            let has_manager = manifest
                .capabilities
                .iter()
                .any(|capability| capability == MANAGER_CAPABILITY);
            if root_is_user && registry_roots.is_some() {
                let Some(installed) = installed.as_ref() else {
                    continue;
                };
                let Some(record) = installed.get(&dir_name) else {
                    if has_pack || has_manager || dir.join(PACK_FILE).is_file() {
                        issues.push(PackIssue::new(
                            &dir_name,
                            "plugin-not-installed",
                            "error",
                            "插件目录未在安装登记中，已跳过；请通过插件中心重新安装",
                        ));
                    }
                    continue;
                };
                let integrity = crate::plugin_store::verify_installed_integrity(
                    registry_roots.expect("registry_roots checked above"),
                    &dir_name,
                    record,
                );
                if integrity != crate::plugin_package::PluginIntegrity::Ok {
                    if has_pack || has_manager || dir.join(PACK_FILE).is_file() {
                        issues.push(PackIssue::new(
                            &dir_name,
                            "plugin-modified",
                            "error",
                            format!(
                                "插件文件与安装登记不一致（integrity: {}），已跳过；请重新安装或升级",
                                integrity.as_str()
                            ),
                        ));
                    }
                    continue;
                }
            }
            if !root_is_user {
                let preset_integrity = crate::plugins::preset_integrity_with_baseline(
                    preset_baseline.as_ref(),
                    &dir,
                    &manifest.id,
                );
                if preset_integrity != crate::plugin_package::PluginIntegrity::Ok {
                    if has_pack || has_manager || dir.join(PACK_FILE).is_file() {
                        issues.push(PackIssue::new(
                            &dir_name,
                            "plugin-modified",
                            "error",
                            format!(
                                "预置插件文件与发行基线不一致（integrity: {}），已跳过；请修复或重新安装应用",
                                preset_integrity.as_str()
                            ),
                        ));
                    }
                    continue;
                }
            }
            // 插件目录本身不能是指向根目录外的链接/junction。
            if let (Some(root_canonical), Ok(dir_canonical)) = (&root_canonical, dir.canonicalize()) {
                if !dir_canonical.starts_with(root_canonical) {
                    if has_pack {
                        issues.push(PackIssue::new(
                            &manifest.id,
                            "path-escape",
                            "error",
                            "插件目录指向插件根目录之外，已跳过",
                        ));
                    }
                    continue;
                }
            }

            if has_manager
                && (manifest.id != MANAGER_PLUGIN_ID || !manifest.ui.trim().eq_ignore_ascii_case("host"))
            {
                issues.push(PackIssue::new(
                    &manifest.id,
                    "manager-capability-ignored",
                    "warning",
                    format!("只有 id 为 {MANAGER_PLUGIN_ID} 且 ui 为 host 的插件才能声明 {MANAGER_CAPABILITY}，已忽略该能力"),
                ));
            }
            if !has_pack {
                continue;
            }
            // V7：数据型表情包插件不允许声明 actions 或 process，杜绝借表情包之名执行命令。
            if !manifest.actions.is_empty()
                || manifest.capabilities.iter().any(|capability| capability == "process")
            {
                issues.push(PackIssue::new(
                    &manifest.id,
                    "unsupported-capability",
                    "error",
                    "表情包插件只允许数据（stickerPack），不能声明 actions 或 process 能力",
                ));
                continue;
            }
            match validate_pack_dir(&manifest, &dir, disabled.contains(&manifest.id)) {
                Ok(pack) => packs.push(pack),
                Err(mut pack_issues) => issues.append(&mut pack_issues),
            }
        }
    }

    packs.sort_by(|left, right| left.plugin_id.cmp(&right.plugin_id));

    // V8：全局上限只统计启用中的包（按 pluginId 字典序），超出的包整包跳过并记 issue。
    let mut total_entries: usize = 0;
    let mut total_bytes: u64 = 0;
    let mut kept: Vec<PetStickerPack> = Vec::new();
    for pack in packs {
        let pack_entries = pack.entries.len();
        let pack_bytes: u64 = pack.entries.iter().map(|entry| entry.bytes).sum();
        if !pack.disabled {
            if total_entries.saturating_add(pack_entries) > MAX_GLOBAL_ENTRIES
                || total_bytes.saturating_add(pack_bytes) > MAX_GLOBAL_BYTES
            {
                issues.push(PackIssue::new(
                    &pack.plugin_id,
                    "global-cap-limit",
                    "error",
                    format!(
                        "所有启用表情包合计超过 {MAX_GLOBAL_ENTRIES} 条 / {} MB 上限，已跳过该包",
                        MAX_GLOBAL_BYTES / 1024 / 1024
                    ),
                ));
                continue;
            }
            total_entries += pack_entries;
            total_bytes += pack_bytes;
        }
        kept.push(pack);
    }

    let mut catalog = PetStickerPackCatalog {
        revision: 0,
        packs: kept,
        issues,
        manager_disabled,
    };
    catalog.revision = catalog_revision(&catalog);
    catalog
}

/// 宿主命令：返回当前机器上所有已安装的表情包目录（只读，不写盘）。
#[tauri::command]
pub fn list_pet_sticker_packs(app: AppHandle) -> PetStickerPackCatalog {
    let disabled = crate::pinned_window::disabled_plugins();
    let manager_disabled = disabled.iter().any(|id| id == MANAGER_PLUGIN_ID);
    if let Err(error) = crate::plugins::plugins_root(&app) {
        let mut catalog = PetStickerPackCatalog::empty(manager_disabled);
        catalog.issues.push(PackIssue::new(
            "",
            "plugins-dir-unavailable",
            "error",
            error,
        ));
        catalog.revision = catalog_revision(&catalog);
        return catalog;
    }
    let preset = crate::plugins::preset_plugins_root(&app);
    let roots = crate::plugin_store::PluginRoots::from_data_root(&crate::paths::data_root(), preset);
    scan_packs_in_roots(&roots, &disabled)
}

#[cfg(test)]
#[path = "pet_sticker_packs_tests.rs"]
mod tests;