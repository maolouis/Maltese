// 可安装插件。
//
// 插件是用户目录中的一个文件夹，必须包含 plugin.json。宿主不把插件代码
// 加载进 WebView，而是只根据清单启动插件声明的命令；因此第三方插件可以
// 用任何语言编写，也不需要重新编译 Maltese。插件以当前用户权限运行，
// 安装前应确认来源可信。
//
// 内置的“自动刷视频”也出现在同一个插件列表里，只是它的界面由宿主提供。

use serde::{Deserialize, Serialize};
use std::{
    fs,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, Once},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

const PLUGINS_DIRECTORY: &str = "plugins";
pub(crate) const MANIFEST_FILE: &str = "plugin.json";
/// zip 安装预检上限（T-67）：条目数与解压后总大小，用来挡 zip 炸弹（声明解压后巨大、实际很小）。
const MAX_ZIP_ENTRIES: usize = 5000;
const MAX_ZIP_UNCOMPRESSED_BYTES: u64 = 200 * 1024 * 1024;
const MAX_ZIP_FILE_BYTES: u64 = MAX_ZIP_UNCOMPRESSED_BYTES;
const ZIP_EOCD_SIGNATURE: [u8; 4] = [0x50, 0x4b, 0x05, 0x06];
const ZIP_CENTRAL_SIGNATURE: [u8; 4] = [0x50, 0x4b, 0x01, 0x02];
const CREATE_NO_WINDOW: u32 = 0x08000000;
const PLUGIN_WINDOW_LABEL: &str = "plugin";
const QA_HOLD_PLUGIN_ENV: &str = "MALTESE_QA_HOLD_PLUGIN";

/// QA 专用：`MALTESE_QA_HOLD_PLUGIN=1` 时把插件窗口钉在最上层，避免取证时
/// 被主岛或其他窗口盖住。未设置或值不是明确的 `1` 时不改变正常行为。
fn qa_hold_plugin_value(value: Option<&str>) -> bool {
    value.map(|value| value.trim() == "1").unwrap_or(false)
}

fn qa_hold_plugin_enabled() -> bool {
    qa_hold_plugin_value(std::env::var(QA_HOLD_PLUGIN_ENV).ok().as_deref())
}

/// QA 保持：即使插件窗口因为失焦被宿主隐藏，也每秒把它重新显示出来。
/// 只在 `MALTESE_QA_HOLD_PLUGIN=1` 时启动，正常用户不会进入这条路径。
fn spawn_qa_hold_guard(window: tauri::WebviewWindow) {
    static STARTED: Once = Once::new();
    STARTED.call_once(move || {
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            match window.is_visible() {
                Ok(true) => {}
                Ok(false) => {
                    let _ = window.show();
                }
                Err(_) => break,
            }
        });
    });
}

/// 当前插件窗口正在显示哪个插件、请求了哪个分区。窗口只有一个，靠这个状态
/// 切换内容；`id` 与 `section` 放在同一把锁里，避免并发打开时读到「B 插件 +
/// A 插件分区」的撕裂组合。
static ACTIVE_PLUGIN: Mutex<Option<ActivePluginState>> = Mutex::new(None);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivePluginState {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
}

/// 写入当前插件与分区（整笔替换，单次加锁）。
fn activate_plugin(slot: &mut Option<ActivePluginState>, id: &str, section: Option<String>) {
    *slot = Some(ActivePluginState {
        id: id.to_string(),
        section,
    });
}

/// 一次性读取：`id` 保留给刷新兜底，`section` 直接 `take()` 消费掉。
///
/// 冷启动时 `maltese-plugin-open` 事件与 `get_active_plugin` 兜底会同时到达，
/// 只让先到的一路拿到分区，后到的一路看到 `section: None`，不会重复弹设置区。
fn take_active_plugin(slot: &mut Option<ActivePluginState>) -> Option<ActivePluginState> {
    slot.as_mut().map(|state| ActivePluginState {
        id: state.id.clone(),
        section: state.section.take(),
    })
}

#[derive(Clone, Deserialize, Serialize)]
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

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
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
    /// 插件自己的页面（相对插件目录的 html 文件名）。留空就只提供命令动作。
    #[serde(default)]
    pub ui: String,
    /// 清单声明的能力集合；旧清单没有该字段时视为空。
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub actions: Vec<PluginAction>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub author: String,
    pub homepage: String,
    pub builtin: bool,
    /// 随安装包分发的预置插件：只读，不能卸载。
    pub locked: bool,
    pub path: Option<String>,
    /// 插件自带页面文件的绝对路径；内置插件由宿主界面渲染，这里为空。
    pub ui: Option<String>,
    /// 清单声明的能力集合，宿主按能力渲染可执行动作。
    pub capabilities: Vec<String>,
    pub actions: Vec<PluginAction>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginList {
    pub directory: String,
    pub plugins: Vec<PluginInfo>,
    pub errors: Vec<String>,
}

pub(crate) fn plugins_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::paths::data_root().join(PLUGINS_DIRECTORY);
    fs::create_dir_all(&dir).map_err(|error| format!("无法创建插件目录：{error}"))?;
    Ok(dir)
}

/// 随安装包分发的预置插件（`<安装目录>\resources\plugins`），存在就一起扫。
pub(crate) fn preset_plugins_root(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().resource_dir().ok()?.join(PLUGINS_DIRECTORY);
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

/// 清单里声明的 ui 页面：必须留在插件目录内，避免指到系统目录。
/// 特殊值 `host` 表示「界面由宿主渲染」，内置插件也能用普通插件目录的形式分发。
///
/// 校验分三层：
/// 1. 拒绝 `..` 与 `:`（后者覆盖 `C:foo` 这种盘符相对路径与 NTFS 备用流语法）；
/// 2. 拒绝绝对路径、UNC、以及以 `/`、`\` 开头的写法——Windows 下
///    `directory.join("\\foo")` 会丢弃目录前缀；
/// 3. 解析结果 `canonicalize()` 后必须仍落在插件目录内，兜住符号链接/短路径。
fn resolve_ui_file(directory: &Path, ui: &str) -> Option<String> {
    let name = ui.trim();
    if name.eq_ignore_ascii_case("host") {
        return Some("host".to_string());
    }
    if name.is_empty() || name.contains("..") || name.contains(':') {
        return None;
    }
    if matches!(name.chars().next(), Some('/') | Some('\\')) {
        return None;
    }
    let relative = Path::new(name);
    if relative.is_absolute() {
        return None;
    }
    let candidate = directory.join(relative);
    if !candidate.is_file() {
        return None;
    }
    let directory_canonical = directory.canonicalize().ok()?;
    let candidate_canonical = candidate.canonicalize().ok()?;
    if !candidate_canonical.starts_with(&directory_canonical) {
        return None;
    }
    // 返回原始路径而不是 `\\?\C:\...` 形式：前端 convertFileSrc 与资产协议
    // 都按普通绝对路径匹配。
    Some(candidate.to_string_lossy().to_string())
}

fn valid_plugin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        && !id.starts_with('.')
        && !id.contains("..")
}

pub(crate) fn read_manifest(path: &Path) -> Result<PluginManifest, String> {
    let content = fs::read_to_string(path)
        .map_err(|error| format!("无法读取 {}：{error}", path.display()))?;
    let manifest: PluginManifest = serde_json::from_str(&content)
        .map_err(|error| format!("plugin.json 格式错误：{error}"))?;
    if !valid_plugin_id(&manifest.id) {
        return Err("插件 id 只能包含字母、数字、点、下划线和短横线。".to_string());
    }
    if manifest.name.trim().is_empty() {
        return Err("插件缺少 name。".to_string());
    }
    if !manifest.actions.is_empty()
        && !manifest.capabilities.iter().any(|capability| capability == "process")
    {
        return Err("插件声明了可执行动作，但没有声明 process 能力。".to_string());
    }
    for action in &manifest.actions {
        if action.id.trim().is_empty() || action.label.trim().is_empty() {
            return Err("插件动作缺少 id 或 label。".to_string());
        }
        if action.command.trim().is_empty() {
            return Err(format!("插件动作 {} 缺少 command。", action.id));
        }
    }
    Ok(manifest)
}

/// 默认不内置、不预置任何插件：包括自动刷视频、关系在内的所有插件都以
/// 独立 zip 分发，由用户在插件中心自行安装。保留这个函数只是让列表逻辑有统一起点。
fn builtin_plugins() -> Vec<PluginInfo> {
    Vec::new()
}

fn plugin_info_from(manifest: PluginManifest, path: &Path, locked: bool) -> PluginInfo {
    PluginInfo {
        id: manifest.id,
        name: manifest.name,
        version: if manifest.version.trim().is_empty() {
            "0.0.0".to_string()
        } else {
            manifest.version
        },
        description: manifest.description,
        author: manifest.author,
        homepage: manifest.homepage,
        builtin: false,
        locked,
        ui: resolve_ui_file(path, &manifest.ui),
        path: Some(path.to_string_lossy().to_string()),
        capabilities: manifest.capabilities,
        actions: manifest.actions,
    }
}

#[tauri::command]
pub fn list_plugins(app: AppHandle) -> Result<PluginList, String> {
    let root = plugins_root(&app)?;
    let mut plugins = builtin_plugins();
    let mut errors = Vec::new();
    let mut seen = std::collections::HashSet::new();

    // 用户目录先扫，预置目录后扫：同 id 时用户安装版本覆盖安装包预置版本。
    // `find_installed_plugin` 也采用同样的优先级，保证列表、界面和动作指向一致。
    let mut directories: Vec<(PathBuf, bool)> = Vec::new();
    directories.push((root.clone(), false));
    if let Some(preset) = preset_plugins_root(&app) {
        directories.push((preset, true));
    }

    for (directory, locked) in directories {
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) => {
                errors.push(format!("无法读取插件目录 {}：{error}", directory.display()));
                continue;
            }
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let manifest_path = path.join(MANIFEST_FILE);
            if !manifest_path.is_file() {
                continue;
            }
            match read_manifest(&manifest_path) {
                Ok(manifest) => {
                    if !seen.insert(manifest.id.clone()) {
                        // 预置版本被用户目录覆盖是正常情况，不应显示成插件错误。
                        continue;
                    }
                    let info = plugin_info_from(manifest, &path, locked);
                    if let Some(existing) = plugins
                        .iter_mut()
                        .find(|plugin| plugin.id == info.id && !plugin.builtin)
                    {
                        *existing = info;
                    } else {
                        plugins.push(info);
                    }
                }
                Err(error) => errors.push(format!("{}：{error}", path.display())),
            }
        }
    }

    plugins.sort_by(|left, right| {
        right
            .builtin
            .cmp(&left.builtin)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    Ok(PluginList {
        directory: root.to_string_lossy().to_string(),
        plugins,
        errors,
    })
}

fn copy_plugin_directory(source: &Path, target: &Path) -> Result<(), String> {
    fs::create_dir_all(target).map_err(|error| format!("无法创建插件目录：{error}"))?;
    let entries = fs::read_dir(source).map_err(|error| format!("无法读取插件目录：{error}"))?;
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let file_name = entry.file_name();
        let destination = target.join(&file_name);
        let file_type = entry
            .file_type()
            .map_err(|error| format!("无法读取插件文件：{error}"))?;
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            copy_plugin_directory(&entry_path, &destination)?;
        } else if file_type.is_file() {
            fs::copy(&entry_path, &destination)
                .map_err(|error| format!("复制插件文件失败：{error}"))?;
        }
    }
    Ok(())
}

/// 解压 zip 到临时目录。只把「含 plugin.json 的那一层目录」复制进插件目录，
/// 压缩包里的其它内容一律丢弃，避免 zip 里的奇怪路径影响系统。
fn expand_zip(zip: &Path, target: &Path) -> Result<(), String> {
    let script = format!(
        "Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
        zip.to_string_lossy().replace('\'', "''"),
        target.to_string_lossy().replace('\'', "''")
    );
    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|error| format!("无法调用解压工具：{error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "解压 zip 失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

/// 在解压出来的目录里找插件根目录（含 plugin.json 的那一层）。
fn locate_plugin_dir(stage: &Path) -> Result<PathBuf, String> {
    if stage.join(MANIFEST_FILE).is_file() {
        return Ok(stage.to_path_buf());
    }
    let entries = fs::read_dir(stage).map_err(|error| format!("无法读取解压目录：{error}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && path.join(MANIFEST_FILE).is_file() {
            return Ok(path);
        }
    }
    Err("zip 里没有找到 plugin.json（应位于压缩包根目录或唯一一层子目录里）。".to_string())
}

fn read_le_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_le_bytes([
        *bytes.get(offset)?,
        *bytes.get(offset + 1)?,
    ]))
}

fn read_le_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes([
        *bytes.get(offset)?,
        *bytes.get(offset + 1)?,
        *bytes.get(offset + 2)?,
        *bytes.get(offset + 3)?,
    ]))
}

/// 从 EOCD 记录反推中央目录位置。zip 注释最长 65535 字节，只在末尾这段窗口里找。
fn zip_eocd_offset(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 22 {
        return None;
    }
    let earliest = bytes.len().saturating_sub(22 + 0xFFFF);
    let mut index = bytes.len() - 22;
    loop {
        if bytes[index..index + 4] == ZIP_EOCD_SIGNATURE {
            let comment_len = read_le_u16(bytes, index + 20)? as usize;
            if index + 22 + comment_len == bytes.len() {
                return Some(index);
            }
        }
        if index == earliest {
            return None;
        }
        index -= 1;
    }
}

/// zip 条目名的路径安全预检：拒绝 `..` / `.` 段、绝对路径、盘符与 NTFS 备用流写法。
/// 目录条目（以分隔符结尾）允许存在，但不能借目录名逃逸。
fn zip_entry_name_is_safe(raw: &[u8]) -> bool {
    if raw.is_empty() || raw.contains(&0) {
        return false;
    }
    if matches!(raw.first(), Some(b'/') | Some(b'\\')) {
        return false;
    }
    let trimmed = raw
        .strip_suffix(b"/")
        .or_else(|| raw.strip_suffix(b"\\"))
        .unwrap_or(raw);
    if trimmed.is_empty() {
        return false;
    }
    for segment in trimmed.split(|byte| *byte == b'/' || *byte == b'\\') {
        if segment.is_empty() || segment == b"." || segment == b".." {
            return false;
        }
        if segment.contains(&b':') {
            return false;
        }
    }
    true
}

#[derive(Debug, PartialEq, Eq)]
struct ZipPreflight {
    entries: usize,
    uncompressed_bytes: u64,
}

/// 解压前预检 zip（T-67）：只读 EOCD 与中央目录，不解压、不写盘，也不依赖 F 盘或外部工具。
/// 返回 Err 时 `install_plugin` 直接拒绝，避免 zip 炸弹或路径穿越进入 Expand-Archive。
fn zip_preflight(zip: &Path) -> Result<ZipPreflight, String> {
    let metadata = fs::metadata(zip).map_err(|error| format!("无法读取插件压缩包：{error}"))?;
    if metadata.len() > MAX_ZIP_FILE_BYTES {
        return Err("插件压缩包过大（超过 200 MB），已拒绝安装。".to_string());
    }
    let bytes = fs::read(zip).map_err(|error| format!("无法读取插件压缩包：{error}"))?;
    let eocd = zip_eocd_offset(&bytes)
        .ok_or_else(|| "插件压缩包已损坏或不是有效的 zip。".to_string())?;
    let disk = read_le_u16(&bytes, eocd + 4).unwrap_or(1);
    let central_disk = read_le_u16(&bytes, eocd + 6).unwrap_or(1);
    let entries_on_disk = read_le_u16(&bytes, eocd + 8).unwrap_or(0);
    let entries_total = read_le_u16(&bytes, eocd + 10).unwrap_or(0);
    let central_size = read_le_u32(&bytes, eocd + 12).unwrap_or(u32::MAX) as u64;
    let central_offset = read_le_u32(&bytes, eocd + 16).unwrap_or(u32::MAX) as u64;
    if disk != 0 || central_disk != 0 || entries_on_disk != entries_total {
        return Err("插件压缩包不是单卷 zip，已拒绝安装。".to_string());
    }
    if entries_total == u16::MAX || central_size == u32::MAX as u64 || central_offset == u32::MAX as u64 {
        return Err("插件压缩包使用 zip64 或条目数达到上限（5000），已拒绝安装。".to_string());
    }
    if entries_total as usize > MAX_ZIP_ENTRIES {
        return Err(format!(
            "插件压缩包文件数过多（{} > {MAX_ZIP_ENTRIES}），已拒绝安装。",
            entries_total
        ));
    }
    let central_end = central_offset
        .checked_add(central_size)
        .filter(|end| *end <= bytes.len() as u64)
        .ok_or_else(|| "插件压缩包中央目录越界，可能已损坏。".to_string())?;
    let mut cursor = central_offset as usize;
    let mut uncompressed_total: u64 = 0;
    for index in 0..entries_total {
        if cursor + 46 > bytes.len() {
            return Err("插件压缩包中央目录不完整，可能已损坏。".to_string());
        }
        if bytes[cursor..cursor + 4] != ZIP_CENTRAL_SIGNATURE {
            return Err("插件压缩包中央目录签名错误，可能已损坏。".to_string());
        }
        let compressed = read_le_u32(&bytes, cursor + 20).unwrap_or(u32::MAX) as u64;
        let uncompressed = read_le_u32(&bytes, cursor + 24).unwrap_or(u32::MAX) as u64;
        let name_len = read_le_u16(&bytes, cursor + 28).unwrap_or(0) as usize;
        let extra_len = read_le_u16(&bytes, cursor + 30).unwrap_or(0) as usize;
        let comment_len = read_le_u16(&bytes, cursor + 32).unwrap_or(0) as usize;
        if uncompressed == u32::MAX as u64 || compressed == u32::MAX as u64 {
            return Err("插件压缩包使用 zip64 条目，已拒绝安装。".to_string());
        }
        let name_start = cursor + 46;
        let name_end = name_start
            .checked_add(name_len)
            .filter(|end| *end <= bytes.len())
            .ok_or_else(|| "插件压缩包条目名越界，可能已损坏。".to_string())?;
        if !zip_entry_name_is_safe(&bytes[name_start..name_end]) {
            return Err(format!(
                "插件压缩包第 {} 个条目包含不安全的路径，已拒绝安装。",
                index + 1
            ));
        }
        uncompressed_total = uncompressed_total.saturating_add(uncompressed);
        if uncompressed_total > MAX_ZIP_UNCOMPRESSED_BYTES {
            return Err("插件压缩包解压后总大小超过 200 MB，已拒绝安装。".to_string());
        }
        cursor = name_end
            .checked_add(extra_len)
            .and_then(|value| value.checked_add(comment_len))
            .filter(|value| *value <= bytes.len())
            .ok_or_else(|| "插件压缩包中央目录条目越界，可能已损坏。".to_string())?;
    }
    if cursor as u64 > central_end {
        return Err("插件压缩包中央目录长度不一致，可能已损坏。".to_string());
    }
    Ok(ZipPreflight {
        entries: entries_total as usize,
        uncompressed_bytes: uncompressed_total,
    })
}

#[tauri::command]
pub fn install_plugin(app: AppHandle, source: String) -> Result<PluginInfo, String> {
    let source = PathBuf::from(source.trim());
    let root = plugins_root(&app)?;

    // 支持直接装 zip：先解到插件目录下的临时文件夹，再按普通文件夹流程安装。
    let mut staging: Option<PathBuf> = None;
    let source = if source.is_file()
        && source
            .extension()
            .map(|ext| ext.to_string_lossy().eq_ignore_ascii_case("zip"))
            .unwrap_or(false)
    {
        zip_preflight(&source)?;
        let stage = root.join(format!(".installing-{}", std::process::id()));
        if stage.exists() {
            fs::remove_dir_all(&stage).map_err(|error| format!("无法清理临时目录：{error}"))?;
        }
        fs::create_dir_all(&stage).map_err(|error| format!("无法创建临时目录：{error}"))?;
        let expanded = expand_zip(&source, &stage).and_then(|_| locate_plugin_dir(&stage));
        let dir = match expanded {
            Ok(dir) => dir,
            Err(error) => {
                let _ = fs::remove_dir_all(&stage);
                return Err(error);
            }
        };
        staging = Some(stage);
        dir
    } else {
        source
    };

    if !source.is_dir() {
        return Err("请选择插件文件夹或 .zip（文件夹根目录需要包含 plugin.json）。".to_string());
    }
    let source = source
        .canonicalize()
        .map_err(|error| format!("无法读取插件：{error}"))?;
    let manifest = read_manifest(&source.join(MANIFEST_FILE))?;
    let target = root.join(&manifest.id);
    if target.exists() {
        if let Some(stage) = staging {
            let _ = fs::remove_dir_all(stage);
        }
        return Err(format!("插件 {} 已经安装。", manifest.id));
    }
    let result = copy_plugin_directory(&source, &target)
        .and_then(|_| read_manifest(&target.join(MANIFEST_FILE)))
        .map(|installed| plugin_info_from(installed, &target, false));
    if let Some(stage) = staging {
        let _ = fs::remove_dir_all(stage);
    }
    if result.is_ok() {
        let _ = app.emit("maltese-plugins-changed", ());
        let _ = crate::pinned_window::plugin_lifecycle_changed(&app, &manifest.id, "installed", "install");
    }
    result
}

#[tauri::command]
pub fn remove_plugin(app: AppHandle, id: String) -> Result<(), String> {
    if !valid_plugin_id(&id) {
        return Err("插件 id 无效。".to_string());
    }
    let root = plugins_root(&app)?
        .canonicalize()
        .map_err(|error| format!("无法读取插件目录：{error}"))?;
    let target = root.join(&id);
    if !target.exists() {
        return Err("插件不存在。".to_string());
    }
    let canonical = target
        .canonicalize()
        .map_err(|error| format!("无法读取插件目录：{error}"))?;
    if canonical.parent() != Some(root.as_path()) {
        return Err("拒绝删除插件目录之外的路径。".to_string());
    }
    fs::remove_dir_all(&canonical).map_err(|error| format!("删除插件失败：{error}"))?;
    let _ = app.emit("maltese-plugins-changed", ());
    if let Err(persist_error) = crate::pinned_window::plugin_lifecycle_changed(&app, &id, "removed", "remove") {
        return Err(format!("插件目录已删除，但{persist_error}"));
    }
    Ok(())
}

#[tauri::command]
pub fn open_plugins_directory(app: AppHandle) -> Result<(), String> {
    let root = plugins_root(&app)?;
    Command::new("explorer.exe")
        .arg(root)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("无法打开插件目录：{error}"))
}

/// 把某个插件放到独立的插件窗口里显示。内置插件由宿主页面渲染，
/// 第三方插件则加载它自己目录里的 html（清单里的 ui 字段）。
/// async：插件窗口是懒创建的，Windows 下建窗口必须在非主线程发起
/// （原因见 `crate::open_settings_window` 的注释）。
#[tauri::command]
pub async fn open_plugin_window(
    app: AppHandle,
    id: String,
    section: Option<String>,
) -> Result<(), String> {
    if !valid_plugin_id(&id) {
        return Err("插件 id 无效。".to_string());
    }
    let plugins = list_plugins(app.clone())?.plugins;
    let plugin = plugins
        .into_iter()
        .find(|plugin| plugin.id == id)
        .ok_or_else(|| "插件不存在。".to_string())?;
    let section = section
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    // 插件窗口改成懒创建：第一次打开插件时才建 WebView。
    let window = crate::window_factory::ensure(&app, PLUGIN_WINDOW_LABEL)?;

    if let Ok(mut active) = ACTIVE_PLUGIN.lock() {
        activate_plugin(&mut active, &id, section.clone());
    }

    let title = format!("Maltese · {}", plugin.name);
    let _ = window.set_title(&title);
    if qa_hold_plugin_enabled() {
        // 仅测试环境：插件窗口保持在最上层并恢复任务栏入口，便于 QA 在
        // 736/520 宽度下反复切换焦点截图，不会被主岛或截图工具盖住。
        let _ = window.set_always_on_top(true);
        let _ = window.set_skip_taskbar(false);
        spawn_qa_hold_guard(window.clone());
    }
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    let _ = window.emit(
        "maltese-plugin-open",
        serde_json::json!({
            "id": plugin.id,
            "name": plugin.name,
            "builtin": plugin.builtin,
            "ui": plugin.ui,
            "section": section,
        }),
    );
    Ok(())
}

/// 插件窗口打开时问一次「我现在该显示哪个插件、哪个分区」，避免错过 emit。
///
/// 分区只交付一次：`section` 读取后即被清空，后续刷新/重载不会再次弹出设置区。
#[tauri::command]
pub fn get_active_plugin() -> Option<ActivePluginState> {
    let mut active = ACTIVE_PLUGIN.lock().ok()?;
    take_active_plugin(&mut active)
}

fn find_installed_plugin(app: &AppHandle, id: &str) -> Result<(PathBuf, PluginManifest), String> {
    if !valid_plugin_id(id) {
        return Err("插件 id 无效。".to_string());
    }
    let mut candidates = vec![plugins_root(app)?.join(id)];
    if let Some(preset) = preset_plugins_root(app) {
        candidates.push(preset.join(id));
    }
    for path in candidates {
        if !path.is_dir() {
            continue;
        }
        let manifest = read_manifest(&path.join(MANIFEST_FILE))?;
        if manifest.id != id {
            return Err("插件目录名与 plugin.json 的 id 不一致。".to_string());
        }
        return Ok((path, manifest));
    }
    Err("插件不存在。".to_string())
}

#[tauri::command]
pub fn run_plugin_action(app: AppHandle, id: String, action_id: String) -> Result<(), String> {
    let (directory, manifest) = find_installed_plugin(&app, &id)?;
    let action = manifest
        .actions
        .into_iter()
        .find(|action| action.id == action_id)
        .ok_or_else(|| "插件动作不存在。".to_string())?;
    let directory_text = directory.to_string_lossy().to_string();
    let command = action
        .command
        .replace("${pluginDir}", &directory_text)
        .replace("${plugin_dir}", &directory_text);
    let args: Vec<String> = action
        .args
        .iter()
        .map(|arg| {
            arg.replace("${pluginDir}", &directory_text)
                .replace("${plugin_dir}", &directory_text)
        })
        .collect();

    Command::new(command)
        .args(args)
        .current_dir(&directory)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("启动插件失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_plugin_dir(name: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "maltese-plugins-test-{name}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn ui_file_only_resolves_inside_the_plugin_directory() {
        let dir = temp_plugin_dir("ui-file");
        fs::write(dir.join("index.html"), "<h1>ok</h1>").unwrap();
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::write(dir.join("pages").join("settings.html"), "<h1>s</h1>").unwrap();
        // 目录外的诱饵文件：任何写法都不应该解析到它。
        let outside = dir.parent().unwrap().join(format!(
            "maltese-plugins-outside-{}.html",
            std::process::id()
        ));
        fs::write(&outside, "secret").unwrap();

        assert_eq!(resolve_ui_file(&dir, "host"), Some("host".to_string()));
        assert_eq!(
            resolve_ui_file(&dir, "index.html").as_deref().map(Path::new),
            Some(dir.join("index.html").as_path())
        );
        assert_eq!(
            resolve_ui_file(&dir, "pages/settings.html")
                .as_deref()
                .map(Path::new),
            Some(dir.join("pages").join("settings.html").as_path())
        );
        // 空白、非文件、缺文件都不给路径。
        assert_eq!(resolve_ui_file(&dir, "   "), None);
        assert_eq!(resolve_ui_file(&dir, "missing.html"), None);
        assert_eq!(resolve_ui_file(&dir, "pages"), None);

        // 目录逃逸：`..`、盘符路径、UNC、前导分隔符、盘符相对路径。
        assert_eq!(resolve_ui_file(&dir, "../evil.html"), None);
        assert_eq!(resolve_ui_file(&dir, "..\\evil.html"), None);
        assert_eq!(
            resolve_ui_file(&dir, outside.to_string_lossy().as_ref()),
            None
        );
        assert_eq!(
            resolve_ui_file(&dir, r"C:\Windows\System32\drivers\etc\hosts"),
            None
        );
        assert_eq!(resolve_ui_file(&dir, r"C:index.html"), None);
        assert_eq!(resolve_ui_file(&dir, r"\\server\share\evil.html"), None);
        assert_eq!(resolve_ui_file(&dir, "/etc/passwd"), None);
        assert_eq!(resolve_ui_file(&dir, r"\evil.html"), None);

        // 符号链接仍指向目录外时，canonicalize 兜底必须拒绝；无权限建链接就跳过。
        let link = dir.join("linked.html");
        let created = std::os::windows::fs::symlink_file(&outside, &link).is_ok();
        if created {
            assert_eq!(resolve_ui_file(&dir, "linked.html"), None);
        }

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn active_plugin_is_read_atomically_and_section_is_consumed_once() {
        let mut slot: Option<ActivePluginState> = None;
        activate_plugin(&mut slot, "video-automation", Some("settings".to_string()));

        let first = take_active_plugin(&mut slot).expect("active plugin");
        assert_eq!(first.id, "video-automation");
        assert_eq!(first.section.as_deref(), Some("settings"));

        // 第二次只保留 id 供刷新兜底，section 已被消费。
        let second = take_active_plugin(&mut slot).expect("id stays");
        assert_eq!(second.id, "video-automation");
        assert_eq!(second.section, None);

        // 再次打开会整笔替换，不会残留上一个插件的分区。
        activate_plugin(&mut slot, "orca-monitor", None);
        let third = take_active_plugin(&mut slot).expect("active plugin");
        assert_eq!(third.id, "orca-monitor");
        assert_eq!(third.section, None);

        // 没有活动插件时返回 None。
        slot = None;
        assert!(take_active_plugin(&mut slot).is_none());
    }

    struct TestZipEntry<'a> {
        name: &'a [u8],
        data: &'a [u8],
        declared_uncompressed: Option<u32>,
    }

    fn build_test_zip(entries: &[TestZipEntry<'_>]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for entry in entries {
            let local_offset = out.len() as u32;
            let size = entry.data.len() as u32;
            let declared = entry.declared_uncompressed.unwrap_or(size);
            out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&declared.to_le_bytes());
            out.extend_from_slice(&(entry.name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(entry.name);
            out.extend_from_slice(entry.data);

            central.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&declared.to_le_bytes());
            central.extend_from_slice(&(entry.name.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&local_offset.to_le_bytes());
            central.extend_from_slice(entry.name);
        }
        let central_offset = out.len() as u32;
        let central_size = central.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&central_size.to_le_bytes());
        out.extend_from_slice(&central_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    fn preflight_bytes(dir: &Path, name: &str, bytes: &[u8]) -> Result<ZipPreflight, String> {
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        zip_preflight(&path)
    }

    #[test]
    fn zip_preflight_accepts_normal_plugin_archive_with_directories() {
        let dir = temp_plugin_dir("zip-ok");
        let bytes = build_test_zip(&[
            TestZipEntry { name: b"sticker-pack/", data: b"", declared_uncompressed: None },
            TestZipEntry { name: b"sticker-pack/plugin.json", data: b"{\"id\":\"sticker-pack\"}", declared_uncompressed: None },
            TestZipEntry { name: b"sticker-pack/stickers/a.gif", data: b"GIF89a....", declared_uncompressed: None },
        ]);
        let summary = preflight_bytes(&dir, "ok.zip", &bytes).expect("normal zip accepted");
        assert_eq!(summary.entries, 3);
        assert_eq!(
            summary.uncompressed_bytes,
            (b"{\"id\":\"sticker-pack\"}".len() + b"GIF89a....".len()) as u64
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_preflight_rejects_too_many_entries() {
        let dir = temp_plugin_dir("zip-count");
        let names: Vec<String> = (0..=MAX_ZIP_ENTRIES).map(|index| format!("f{index}.txt")).collect();
        let entries: Vec<TestZipEntry<'_>> = names
            .iter()
            .map(|name| TestZipEntry { name: name.as_bytes(), data: b"", declared_uncompressed: None })
            .collect();
        let error = preflight_bytes(&dir, "many.zip", &build_test_zip(&entries)).expect_err("rejected");
        assert!(error.contains("文件数过多"), "{error}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_preflight_rejects_zip_bomb_declared_size() {
        let dir = temp_plugin_dir("zip-bomb");
        let bytes = build_test_zip(&[TestZipEntry {
            name: b"pack/payload.bin",
            data: b"x",
            declared_uncompressed: Some(300 * 1024 * 1024),
        }]);
        let error = preflight_bytes(&dir, "bomb.zip", &bytes).expect_err("bomb rejected");
        assert!(error.contains("解压后总大小"), "{error}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_preflight_rejects_unsafe_entry_names() {
        let dir = temp_plugin_dir("zip-path");
        let bad_names: [&[u8]; 6] = [
            b"../evil.txt",
            b"pack/../../evil.txt",
            b"pack\\..\\evil.txt",
            b"C:\\evil.txt",
            b"/abs/evil.txt",
            b"pack/a\0b.txt",
        ];
        for (index, name) in bad_names.iter().enumerate() {
            let bytes = build_test_zip(&[TestZipEntry { name, data: b"x", declared_uncompressed: None }]);
            let error = preflight_bytes(&dir, &format!("bad-{index}.zip"), &bytes).expect_err("unsafe rejected");
            assert!(error.contains("不安全的路径"), "{error}");
            assert!(!dir.join("evil.txt").exists());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_preflight_rejects_zip64_markers_and_multidisk() {
        let dir = temp_plugin_dir("zip64");
        let normal = build_test_zip(&[TestZipEntry { name: b"pack/plugin.json", data: b"{}", declared_uncompressed: None }]);
        let eocd = zip_eocd_offset(&normal).expect("eocd");

        let mut zip64_entries = normal.clone();
        // zip64 标记：EOCD 的「本卷条目数」与「总条目数」同时为 0xFFFF。
        zip64_entries[eocd + 8..eocd + 10].copy_from_slice(&u16::MAX.to_le_bytes());
        zip64_entries[eocd + 10..eocd + 12].copy_from_slice(&u16::MAX.to_le_bytes());
        let error = preflight_bytes(&dir, "z64.zip", &zip64_entries).expect_err("zip64 rejected");
        assert!(error.contains("zip64"), "{error}");

        let mut zip64_offset = normal.clone();
        zip64_offset[eocd + 16..eocd + 20].copy_from_slice(&u32::MAX.to_le_bytes());
        let error = preflight_bytes(&dir, "z64-offset.zip", &zip64_offset).expect_err("zip64 offset rejected");
        assert!(error.contains("zip64"), "{error}");

        let mut multidisk = normal.clone();
        multidisk[eocd + 4..eocd + 6].copy_from_slice(&1u16.to_le_bytes());
        let error = preflight_bytes(&dir, "multi.zip", &multidisk).expect_err("multidisk rejected");
        assert!(error.contains("单卷"), "{error}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_preflight_rejects_corrupted_archives() {
        let dir = temp_plugin_dir("zip-corrupt");
        let error = preflight_bytes(&dir, "plain.zip", b"not a zip at all").expect_err("garbage rejected");
        assert!(error.contains("损坏"), "{error}");

        let normal = build_test_zip(&[TestZipEntry { name: b"pack/plugin.json", data: b"{}", declared_uncompressed: None }]);
        let eocd = zip_eocd_offset(&normal).expect("eocd");
        let central_offset = read_le_u32(&normal, eocd + 16).unwrap() as usize;
        let mut bad_signature = normal.clone();
        bad_signature[central_offset] = 0x51;
        let error = preflight_bytes(&dir, "bad-sig.zip", &bad_signature).expect_err("bad signature rejected");
        assert!(error.contains("损坏"), "{error}");

        let mut bound = normal.clone();
        let central_size = read_le_u32(&normal, eocd + 12).unwrap();
        bound[eocd + 12..eocd + 16].copy_from_slice(&(central_size + 512).to_le_bytes());
        let error = preflight_bytes(&dir, "oob.zip", &bound).expect_err("out of bounds rejected");
        assert!(error.contains("损坏") || error.contains("越界"), "{error}");
        let _ = fs::remove_dir_all(&dir);
    }
}
