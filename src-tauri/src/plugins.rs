// 可安装插件。
//
// 插件是用户目录中的一个文件夹，必须包含 plugin.json。宿主不把插件代码
// 加载进 WebView，而是只根据清单启动插件声明的命令；因此第三方插件可以
// 用任何语言编写，也不需要重新编译 Maltese。插件以当前用户权限运行，
// 安装前应确认来源可信。
//
// T-49 起：
// - 清单支持 schemaVersion 1（旧宽容语义）与 2（严格契约）；
// - 安装 / 升级 / 卸载走事务（staging → 原子替换 → 回读校验 → installed.json）；
// - open_plugin_window / run_plugin_action 强制停用名单、安装登记与完整性校验；
// - 动作运行带单飞锁、环境变量白名单、Job Object 生命周期跟踪与最小审计。

use crate::plugin_package::{
    self, plugin_error, PluginAction, PluginError, PluginIntegrity, PluginTrust,
};
use crate::plugin_store::{
    self, append_audit, audit_lifecycle, PluginAuditEvent, PluginRoots,
};
pub use crate::plugin_store::{PluginPackagePreview, UpgradeOptions};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, Once, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use tauri::{AppHandle, Emitter, Manager};

const PLUGINS_DIRECTORY: &str = "plugins";
pub(crate) const MANIFEST_FILE: &str = "plugin.json";
/// zip 安装预检上限（T-67）：条目数与解压后总大小，用来挡 zip 炸弹（声明解压后巨大、实际很小）。
const MAX_ZIP_ENTRIES: usize = 5000;
const MAX_ZIP_UNCOMPRESSED_BYTES: u64 = 200 * 1024 * 1024;
const MAX_ZIP_FILE_BYTES: u64 = MAX_ZIP_UNCOMPRESSED_BYTES;
const ZIP_EOCD_SIGNATURE: [u8; 4] = [0x50, 0x4b, 0x05, 0x06];
const ZIP_CENTRAL_SIGNATURE: [u8; 4] = [0x50, 0x4b, 0x01, 0x02];
#[cfg(windows)]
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
    /// 插件自带页面文件的绝对路径；`host` 由宿主界面渲染；无界面为空。
    pub ui: Option<String>,
    /// 清单声明的能力集合，宿主按能力渲染可执行动作。
    pub capabilities: Vec<String>,
    pub actions: Vec<PluginAction>,
    /// 清单契约版本：1（旧宽容语义）或 2（严格契约）。
    pub schema_version: u32,
    /// 信任级别：preset / official / local。
    pub trust: String,
    /// 完整性：ok / modified / missing / unknown。
    pub integrity: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginList {
    pub directory: String,
    pub plugins: Vec<PluginInfo>,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginActionRunResult {
    pub run_id: String,
    pub pid: u32,
    pub action_id: String,
}

pub(crate) fn plugins_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::paths::data_root().join(PLUGINS_DIRECTORY);
    fs::create_dir_all(&dir).map_err(|error| format!("[io_failed] 无法创建插件目录：{error}"))?;
    Ok(dir)
}

fn canonical_or_self(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn overlaps_data_plugins(candidate: &Path, data_plugins_root: &Path) -> bool {
    if data_plugins_root.as_os_str().is_empty() {
        return false;
    }
    let candidate_canonical = canonical_or_self(candidate);
    let data_canonical = canonical_or_self(data_plugins_root);
    candidate_canonical.starts_with(&data_canonical) || data_canonical.starts_with(&candidate_canonical)
}

/// 预置根安全条件：普通非链接目录、带 `preset-baseline.json`（发行基线或打包脚本生成）、
/// 至少一个含 `plugin.json` 的非隐藏子目录，且与 `data_root/plugins` 不重叠。
/// 这保证用户遗留的 `<安装目录>/plugins/*.zip` 或手动解出的 local 文件夹绝不会被误认成 Preset。
fn is_valid_preset_root(candidate: &Path, data_plugins_root: &Path) -> bool {
    if overlaps_data_plugins(candidate, data_plugins_root) {
        return false;
    }
    let Ok(metadata) = fs::symlink_metadata(candidate) else {
        return false;
    };
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || plugin_package::is_reparse_or_symlink(&metadata)
    {
        return false;
    }
    let baseline = candidate.join(plugin_package::PRESET_BASELINE_FILE);
    if !baseline.is_file() || plugin_package::is_reparse_entry(&baseline) {
        return false;
    }
    fs::read_dir(candidate)
        .ok()
        .map(|entries| {
            entries.flatten().any(|entry| {
                let name = entry.file_name();
                let path = entry.path();
                !name.to_string_lossy().starts_with('.')
                    && path.is_dir()
                    && !plugin_package::is_reparse_entry(&path)
                    && path.join(MANIFEST_FILE).is_file()
            })
        })
        .unwrap_or(false)
}

/// 三种运行形态统一解析预置根：
/// 1. NSIS 安装 / Cargo `tauri-build` 拷贝：`<resource_dir>/plugins`（Windows 下 `resource_dir()` 为 exe 目录，
///    NSIS 与 tauri-build 都会把 `bundle.resources` 落到这里的 `plugins/<id>` 和 `plugins/preset-baseline.json`）；
/// 2. 便携包 / SOP 部署：`<exe_dir>/resources/plugins`（同时优先覆盖 `<resource_dir>/resources/plugins`）；
/// 3. 开发 `tauri dev` / `--no-bundle`：可执行文件所在 Cargo profile 目录下的 `plugins/`（同上由 tauri-build 写入）。
/// 所有候选都必须通过 `is_valid_preset_root`，避免误认旧 `<安装目录>/plugins` 本地包目录。
pub(crate) fn resolve_preset_plugins_root(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    data_plugins_root: &Path,
) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(resource_dir) = resource_dir {
        candidates.push(resource_dir.join("resources").join(PLUGINS_DIRECTORY));
        candidates.push(resource_dir.join(PLUGINS_DIRECTORY));
    }
    if let Some(exe_dir) = exe_dir {
        candidates.push(exe_dir.join("resources").join(PLUGINS_DIRECTORY));
        candidates.push(exe_dir.join(PLUGINS_DIRECTORY));
    }
    for candidate in candidates {
        if candidate.is_dir() && is_valid_preset_root(&candidate, data_plugins_root) {
            return Some(candidate);
        }
    }
    None
}

/// 随安装包分发的预置插件根（`<resource_dir>/plugins` 或便携 `<exe>/resources/plugins`）。
pub(crate) fn preset_plugins_root(app: &AppHandle) -> Option<PathBuf> {
    let resource_dir = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let data_plugins_root = crate::paths::data_root().join(PLUGINS_DIRECTORY);
    resolve_preset_plugins_root(
        resource_dir.as_deref(),
        exe_dir.as_deref(),
        &data_plugins_root,
    )
}

pub fn production_roots(app: &AppHandle) -> PluginRoots {
    PluginRoots::from_data_root(&crate::paths::data_root(), preset_plugins_root(app))
}

/// 清单里声明的 ui 页面：必须留在插件目录内，避免指到系统目录。
/// 特殊值 `host` 表示「界面由宿主渲染」，内置插件也能用普通插件目录的形式分发。
///
/// 校验分三层：
/// 1. 拒绝 `..` 与 `:`（后者覆盖 `C:foo` 这种盘符相对路径与 NTFS 备用流语法）；
/// 2. 拒绝绝对路径、UNC、以及以 `/`、`\` 开头的写法——Windows 下
///    `directory.join("\\foo")` 会丢弃目录前缀；
/// 3. 解析结果 `canonicalize()` 后必须仍落在插件目录内，兜住符号链接/短路径。
pub(crate) fn resolve_ui_file(directory: &Path, ui: &str) -> Option<String> {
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


/// 默认不内置、不预置任何插件：包括自动刷视频、关系在内的所有插件都以
/// 独立 zip 分发，由用户在插件中心自行安装。保留这个函数只是让列表逻辑有统一起点。
fn builtin_plugins() -> Vec<PluginInfo> {
    Vec::new()
}

fn info_from_validated(
    validated: plugin_package::ValidatedManifest,
    path: &Path,
    locked: bool,
    trust: PluginTrust,
    integrity: PluginIntegrity,
) -> PluginInfo {
    let version = validated.version_or_zero();
    PluginInfo {
        id: validated.manifest.id,
        name: validated.manifest.name,
        version,
        description: validated.manifest.description,
        author: validated.manifest.author,
        homepage: validated.manifest.homepage,
        builtin: false,
        locked,
        ui: validated.ui,
        path: Some(path.to_string_lossy().to_string()),
        capabilities: validated.manifest.capabilities,
        actions: validated.manifest.actions,
        schema_version: validated.manifest.schema_version,
        trust: trust.as_str().to_string(),
        integrity: integrity.as_str().to_string(),
    }
}

fn tamper_audited_ids() -> &'static Mutex<HashSet<String>> {
    static AUDITED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    AUDITED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn audit_tamper_once(roots: &PluginRoots, id: &str, integrity: PluginIntegrity) {
    let first = tamper_audited_ids()
        .lock()
        .map(|mut set| set.insert(id.to_string()))
        .unwrap_or(false);
    if first {
        append_audit(
            roots,
            &PluginAuditEvent {
                ts: now_unix_secs(),
                event: "tamper".to_string(),
                outcome: Some("detected".to_string()),
                id: Some(id.to_string()),
                error_code: Some("plugin_modified".to_string()),
                reason: Some(format!("integrity={}", integrity.as_str())),
                ..Default::default()
            },
        );
    }
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// 预置完整性（严格 fail-closed）：必须存在合法的 `preset-baseline.json` 并逐目录核对 manifest + 整树哈希；
/// 基线缺失、损坏、条目缺失或哈希不符一律判 `PluginIntegrity::Modified`。
pub(crate) fn preset_integrity_for(preset_root: &Path, directory: &Path, id: &str) -> PluginIntegrity {
    let baseline = plugin_package::load_preset_baseline(preset_root).ok().flatten();
    preset_integrity_with_baseline(baseline.as_ref(), directory, id)
}

pub(crate) fn preset_integrity_with_baseline(
    baseline: Option<&plugin_package::PresetBaseline>,
    directory: &Path,
    id: &str,
) -> PluginIntegrity {
    match baseline.and_then(|value| value.plugins.get(id)) {
        Some(entry) if plugin_package::verify_preset_entry(directory, entry) => PluginIntegrity::Ok,
        _ => PluginIntegrity::Modified,
    }
}

fn validate_preset_plugin_dir(
    roots: &PluginRoots,
    preset_root: &Path,
    preset_dir: &Path,
    id: &str,
) -> Result<plugin_package::ValidatedManifest, PluginError> {
    if !preset_dir.join(plugin_package::MANIFEST_FILE).is_file() {
        return Err(plugin_error("manifest_invalid", "预置插件缺少 plugin.json。"));
    }
    let validated = plugin_package::validate_manifest_in_dir(preset_dir, PluginTrust::Preset)?;
    if validated.manifest.id != id {
        return Err(plugin_error(
            "manifest_invalid",
            "预置插件目录名与 plugin.json 的 id 不一致。",
        ));
    }
    let integrity = preset_integrity_for(preset_root, preset_dir, id);
    if integrity != PluginIntegrity::Ok {
        audit_tamper_once(roots, id, integrity);
        return Err(plugin_error(
            "plugin_modified",
            "预置插件文件与发行基线不一致或已损坏，请修复或重新安装应用（无需手动安装插件 zip）。",
        ));
    }
    Ok(validated)
}

/// 批量核验一个预置根目录：每个预置插件都必须通过 Preset v2 校验且与基线哈希一致。
/// 用于发布打包自检与 T-71 回归测试。
pub fn verify_preset_root_integrity(preset_root: &Path) -> Result<Vec<String>, Vec<String>> {
    let mut ok_ids = Vec::new();
    let mut errors = Vec::new();
    let baseline = match plugin_package::load_preset_baseline(preset_root) {
        Ok(Some(baseline)) => baseline,
        Ok(None) => {
            return Err(vec!["预置根缺少 preset-baseline.json".to_string()]);
        }
        Err(error) => return Err(vec![error.user_message()]),
    };
    let expected: Vec<&String> = baseline.plugins.keys().collect();
    let mut expected_sorted: Vec<String> = expected.into_iter().cloned().collect();
    expected_sorted.sort();
    if let Ok(entries) = fs::read_dir(preset_root) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let path = entry.path();
            if name.starts_with('.') || !path.is_dir() || plugin_package::is_reparse_entry(&path) {
                continue;
            }
            if !baseline.plugins.contains_key(&name) {
                errors.push(format!("{name}: 预置目录不在 preset-baseline.json 中"));
            }
        }
    }
    for id in expected_sorted {
        let dir = preset_root.join(&id);
        match plugin_package::validate_manifest_in_dir(&dir, PluginTrust::Preset) {
            Ok(validated) if validated.manifest.id == id => {
                if plugin_package::verify_preset_entry(
                    &dir,
                    baseline.plugins.get(&id).expect("baseline key checked"),
                ) {
                    ok_ids.push(id);
                } else {
                    errors.push(format!("{id}: 预置文件哈希与 preset-baseline.json 不一致（已修改）"));
                }
            }
            Ok(_) => errors.push(format!("{id}: 目录名与 plugin.json 的 id 不一致")),
            Err(error) => errors.push(format!("{id}: {}", error.user_message())),
        }
    }
    if errors.is_empty() {
        Ok(ok_ids)
    } else {
        Err(errors)
    }
}

/// 扫描预置插件目录与本地用户插件目录：预置优先（本地同名目录绝不覆盖预置），返回列表、校验错误与完整性标记。
pub fn list_plugins_in_roots(roots: &PluginRoots) -> PluginList {
    let _ = roots.ensure_layout();
    let mut errors: Vec<String> = Vec::new();
    // 列表拉取前先做幂等迁移：早于前端读列表，确保官方 v1 残留目录不再遮挡预置。
    // 目录文件被占用导致迁移暂失败时仅记录一次提示，同时预置插件依然优先生效。
    for warning in plugin_store::reconcile_official_user_plugins_for_listing(roots) {
        errors.push(warning);
    }
    let mut plugins: Vec<PluginInfo> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let state = match plugin_store::read_installed_state(roots) {
        Ok(state) => state,
        Err(error) => {
            errors.push(error.user_message());
            plugin_store::InstalledState::default()
        }
    };

    if let Some(preset_root) = roots.preset_root.as_ref() {
        let preset_baseline = plugin_package::load_preset_baseline(preset_root).ok().flatten();
        if let Ok(entries) = fs::read_dir(preset_root) {
            let mut directories: Vec<PathBuf> = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.is_dir())
                .filter(|path| !plugin_package::is_reparse_entry(path))
                .filter(|path| {
                    path.file_name()
                        .map(|name| !name.to_string_lossy().starts_with('.'))
                        .unwrap_or(false)
                })
                .collect();
            directories.sort();
            for directory in directories {
                let manifest_path = directory.join(plugin_package::MANIFEST_FILE);
                if !manifest_path.is_file() {
                    continue;
                }
                let dir_name = directory
                    .file_name()
                    .map(|name| name.to_string_lossy().to_string())
                    .unwrap_or_default();
                // 预置目录是官方权威来源：即使预置自身校验异常，也不回退到本地同名目录。
                seen_ids.insert(dir_name.clone());
                match plugin_package::validate_manifest_in_dir(&directory, PluginTrust::Preset) {
                    Ok(validated) => {
                        if validated.manifest.id != dir_name {
                            errors.push(format!(
                                "[manifest_invalid] 预置目录 {dir_name} 的 plugin.json 声明了不同的 id（{}）。",
                                validated.manifest.id
                            ));
                            continue;
                        }
                        let integrity = preset_integrity_with_baseline(
                            preset_baseline.as_ref(),
                            &directory,
                            &dir_name,
                        );
                        if integrity != PluginIntegrity::Ok {
                            audit_tamper_once(roots, &dir_name, integrity);
                        }
                        let info = info_from_validated(
                            validated,
                            &directory,
                            true,
                            PluginTrust::Preset,
                            integrity,
                        );
                        plugins.push(info);
                    }
                    Err(error) => {
                        errors.push(format!("preset/{dir_name}: {}", error.user_message()));
                    }
                }
            }
        }
    }

    if let Ok(entries) = fs::read_dir(&roots.plugins_root) {
        let mut directories: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .filter(|path| !plugin_package::is_reparse_entry(path))
            .filter(|path| {
                path.file_name()
                    .map(|name| !name.to_string_lossy().starts_with('.'))
                    .unwrap_or(false)
            })
            .collect();
        directories.sort();
        for directory in directories {
            let dir_name = directory
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default();
            if seen_ids.contains(&dir_name)
                || plugin_store::RETIRED_USER_PLUGIN_IDS.contains(&dir_name.as_str())
            {
                continue;
            }
            let manifest_path = directory.join(plugin_package::MANIFEST_FILE);
            if !manifest_path.is_file() {
                continue;
            }
            match plugin_package::validate_manifest_in_dir(&directory, PluginTrust::Local) {
                Ok(validated) => {
                    if validated.manifest.id != dir_name {
                        errors.push(format!(
                            "[manifest_invalid] 目录 {dir_name} 的 plugin.json 声明了不同的 id（{}）。",
                            validated.manifest.id
                        ));
                        continue;
                    }
                    let integrity = match state.plugins.get(&dir_name) {
                        Some(record) => plugin_store::verify_installed_integrity(roots, &dir_name, record),
                        None => PluginIntegrity::Unknown,
                    };
                    if integrity == PluginIntegrity::Modified {
                        audit_tamper_once(roots, &dir_name, integrity);
                    }
                    let info = info_from_validated(validated, &directory, false, PluginTrust::Local, integrity);
                    seen_ids.insert(dir_name);
                    plugins.push(info);
                }
                Err(error) => {
                    if error.code == "plugin_modified" {
                        audit_tamper_once(roots, &dir_name, PluginIntegrity::Modified);
                    }
                    errors.push(format!("{dir_name}: {}", error.user_message()));
                }
            }
        }
    }

    // installed.json 中有记录但用户目录（及预置目录）都不存在：标记为缺失提醒。
    // 官方保留 ID 已由预置覆盖或属于退役项时不误报缺失。
    for id in state.plugins.keys() {
        if !seen_ids.contains(id) {
            let covered_by_preset = id != "relationship"
                && plugin_package::RESERVED_PLUGIN_IDS.iter().any(|reserved| *reserved == id)
                && roots
                    .preset_root
                    .as_ref()
                    .map(|preset_root| preset_root.join(id).join(plugin_package::MANIFEST_FILE).is_file())
                    .unwrap_or(false);
            if covered_by_preset || plugin_store::RETIRED_USER_PLUGIN_IDS.contains(&id.as_str()) {
                continue;
            }
            errors.push(format!(
                "[plugin_modified] 已安装插件 {id} 的文件缺失，请重新安装或卸载。"
            ));
            audit_tamper_once(roots, id, PluginIntegrity::Missing);
        }
    }
    plugins.sort_by(|left, right| left.id.cmp(&right.id));
    PluginList {
        directory: roots.plugins_root.to_string_lossy().to_string(),
        plugins,
        errors,
    }
}

#[tauri::command]
pub fn list_plugins(app: AppHandle) -> Result<PluginList, String> {
    let roots = production_roots(&app);
    Ok(list_plugins_in_roots(&roots))
}

#[derive(Clone, Debug)]
struct UsablePlugin {
    id: String,
    directory: PathBuf,
    validated: plugin_package::ValidatedManifest,
    trust: PluginTrust,
    integrity: PluginIntegrity,
    preset: bool,
}

/// 所有「打开 / 运行」入口共用的强制校验：
/// 存在 → 停用名单 → 安装登记 → 完整性（manifest + 整树）→ 清单契约。
pub(crate) fn verified_minigames_dir(roots: &PluginRoots) -> Result<PathBuf, String> {
    let disabled = crate::pinned_window::disabled_plugins();
    let usable = ensure_plugin_usable_audited(roots, "douyin-minigames", &disabled, None, false)?;
    if !usable.preset {
        return Err("preset required".into());
    }
    Ok(usable.directory)
}

fn ensure_plugin_usable(
    roots: &PluginRoots,
    id: &str,
    disabled_ids: &[String],
) -> Result<UsablePlugin, PluginError> {
    if !plugin_package::valid_plugin_id(id) {
        return Err(plugin_error("manifest_invalid", "插件 id 无效。"));
    }
    if disabled_ids.iter().any(|disabled| disabled == id) {
        return Err(plugin_error("plugin_disabled", "插件已停用，请先在插件中心启用。"));
    }
    // 预置优先：只要预置目录存在该插件（且非链接/重解析点），就直接按 Preset 信任 + 基线校验加载，
    // 本地残留同名目录绝不遮蔽预置（即使迁移窗口期尚未完成目录搬移）。
    if let Some(preset_root) = roots.preset_root.as_ref() {
        if let Some(preset_dir) = roots.preset_plugin_dir(id) {
            if preset_dir.is_dir() && !plugin_package::is_reparse_entry(&preset_dir) {
                let validated = validate_preset_plugin_dir(roots, preset_root, &preset_dir, id)?;
                return Ok(UsablePlugin {
                    id: id.to_string(),
                    directory: preset_dir,
                    validated,
                    trust: PluginTrust::Preset,
                    integrity: PluginIntegrity::Ok,
                    preset: true,
                });
            }
        }
    }
    let user_dir = roots.plugin_dir(id);
    if user_dir.is_dir() {
        if plugin_package::is_reparse_entry(&user_dir) {
            return Err(plugin_error("package_unsafe_path", "插件目录不能是链接或重解析点。"));
        }
        let state = plugin_store::read_installed_state(roots)?;
        let Some(record) = state.plugins.get(id) else {
            return Err(plugin_error(
                "plugin_not_installed",
                "插件未经安装登记，请重新安装后再打开或运行。",
            ));
        };
        let integrity = plugin_store::verify_installed_integrity(roots, id, record);
        if integrity != PluginIntegrity::Ok {
            return Err(plugin_error(
                "plugin_modified",
                "插件文件已被修改，请重新安装或升级后再使用。",
            ));
        }
        let validated = plugin_package::validate_manifest_in_dir(&user_dir, PluginTrust::Local)?;
        if validated.manifest.id != id {
            return Err(plugin_error("manifest_invalid", "插件目录名与 plugin.json 的 id 不一致。"));
        }
        return Ok(UsablePlugin {
            id: id.to_string(),
            directory: user_dir,
            validated,
            trust: PluginTrust::Local,
            integrity,
            preset: false,
        });
    }
    Err(plugin_error("plugin_not_installed", "插件不存在或未安装。"))
}

fn deny_audit(
    roots: &PluginRoots,
    id: &str,
    action: &str,
    error_code: &str,
    args: Option<&[String]>,
    for_open_window: bool,
) {
    let mut event = PluginAuditEvent {
        ts: now_unix_secs(),
        event: "action.deny".to_string(),
        outcome: Some("denied".to_string()),
        id: Some(id.to_string()),
        action: Some(action.to_string()),
        error_code: Some(error_code.to_string()),
        ..Default::default()
    };
    if let Some(args) = args {
        event.args_count = Some(args.len());
        event.args_hash = Some(plugin_store::args_digest(args));
    }
    if for_open_window {
        event.reason = Some("open-plugin-window".to_string());
    }
    append_audit(roots, &event);
    if error_code == "plugin_modified" {
        audit_tamper_once(roots, id, PluginIntegrity::Modified);
    }
}

fn ensure_plugin_usable_audited(
    roots: &PluginRoots,
    id: &str,
    disabled_ids: &[String],
    audit_action: Option<&str>,
    for_open_window: bool,
) -> Result<UsablePlugin, String> {
    match ensure_plugin_usable(roots, id, disabled_ids) {
        Ok(usable) => Ok(usable),
        Err(error) => {
            if let Some(action) = audit_action {
                deny_audit(roots, id, action, error.code, None, for_open_window);
            }
            Err(error.user_message())
        }
    }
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
/// 返回 Err 时 `install_plugin` / `preview_plugin_package` / `upgrade_plugin` 直接拒绝，
/// 先挡掉 zip 炸弹或路径穿越；T-49 的 `zip` 结构解包校验仍在其后作为第二道防线。
fn zip_preflight(zip: &Path) -> Result<ZipPreflight, String> {
    let metadata = fs::metadata(zip)
        .map_err(|error| format!("[source_invalid] 无法读取插件压缩包：{error}"))?;
    if metadata.len() > MAX_ZIP_FILE_BYTES {
        return Err("[package_too_large] 插件压缩包过大（超过 200 MB），已拒绝安装。".to_string());
    }
    let bytes = fs::read(zip)
        .map_err(|error| format!("[source_invalid] 无法读取插件压缩包：{error}"))?;
    let eocd = zip_eocd_offset(&bytes)
        .ok_or_else(|| "[package_layout_invalid] 插件压缩包已损坏或不是有效的 zip。".to_string())?;
    let disk = read_le_u16(&bytes, eocd + 4).unwrap_or(1);
    let central_disk = read_le_u16(&bytes, eocd + 6).unwrap_or(1);
    let entries_on_disk = read_le_u16(&bytes, eocd + 8).unwrap_or(0);
    let entries_total = read_le_u16(&bytes, eocd + 10).unwrap_or(0);
    let central_size = read_le_u32(&bytes, eocd + 12).unwrap_or(u32::MAX) as u64;
    let central_offset = read_le_u32(&bytes, eocd + 16).unwrap_or(u32::MAX) as u64;
    if disk != 0 || central_disk != 0 || entries_on_disk != entries_total {
        return Err("[package_unsupported_entry] 插件压缩包不是单卷 zip，已拒绝安装。".to_string());
    }
    if entries_total == u16::MAX || central_size == u32::MAX as u64 || central_offset == u32::MAX as u64 {
        return Err("[package_unsupported_entry] 插件压缩包使用 zip64 或条目数达到上限（5000），已拒绝安装。".to_string());
    }
    if entries_total as usize > MAX_ZIP_ENTRIES {
        return Err(format!(
            "[package_too_many_files] 插件压缩包文件数过多（{} > {MAX_ZIP_ENTRIES}），已拒绝安装。",
            entries_total
        ));
    }
    let central_end = central_offset
        .checked_add(central_size)
        .filter(|end| *end <= bytes.len() as u64)
        .ok_or_else(|| "[package_layout_invalid] 插件压缩包中央目录越界，可能已损坏。".to_string())?;
    let mut cursor = central_offset as usize;
    let mut uncompressed_total: u64 = 0;
    for index in 0..entries_total {
        if cursor + 46 > bytes.len() {
            return Err("[package_layout_invalid] 插件压缩包中央目录不完整，可能已损坏。".to_string());
        }
        if bytes[cursor..cursor + 4] != ZIP_CENTRAL_SIGNATURE {
            return Err("[package_layout_invalid] 插件压缩包中央目录签名错误，可能已损坏。".to_string());
        }
        let compressed = read_le_u32(&bytes, cursor + 20).unwrap_or(u32::MAX) as u64;
        let uncompressed = read_le_u32(&bytes, cursor + 24).unwrap_or(u32::MAX) as u64;
        let name_len = read_le_u16(&bytes, cursor + 28).unwrap_or(0) as usize;
        let extra_len = read_le_u16(&bytes, cursor + 30).unwrap_or(0) as usize;
        let comment_len = read_le_u16(&bytes, cursor + 32).unwrap_or(0) as usize;
        if uncompressed == u32::MAX as u64 || compressed == u32::MAX as u64 {
            return Err("[package_unsupported_entry] 插件压缩包使用 zip64 条目，已拒绝安装。".to_string());
        }
        let name_start = cursor + 46;
        let name_end = name_start
            .checked_add(name_len)
            .filter(|end| *end <= bytes.len())
            .ok_or_else(|| "[package_layout_invalid] 插件压缩包条目名越界，可能已损坏。".to_string())?;
        if !zip_entry_name_is_safe(&bytes[name_start..name_end]) {
            return Err(format!(
                "[package_unsafe_path] 插件压缩包第 {} 个条目包含不安全的路径，已拒绝安装。",
                index + 1
            ));
        }
        uncompressed_total = uncompressed_total.saturating_add(uncompressed);
        if uncompressed_total > MAX_ZIP_UNCOMPRESSED_BYTES {
            return Err("[package_too_large] 插件压缩包解压后总大小超过 200 MB，已拒绝安装。".to_string());
        }
        cursor = name_end
            .checked_add(extra_len)
            .and_then(|value| value.checked_add(comment_len))
            .filter(|value| *value <= bytes.len())
            .ok_or_else(|| "[package_layout_invalid] 插件压缩包中央目录条目越界，可能已损坏。".to_string())?;
    }
    if cursor as u64 > central_end {
        return Err("[package_layout_invalid] 插件压缩包中央目录长度不一致，可能已损坏。".to_string());
    }
    Ok(ZipPreflight {
        entries: entries_total as usize,
        uncompressed_bytes: uncompressed_total,
    })
}

/// 来源参数前置守卫：必须在 `Path::is_file` / `metadata` / `zip_preflight` 之前调用，
/// 防止 UNC `\\server\share\x.zip` 或 `//server/share/x.zip` 触发 SMB 外联。
fn guard_plugin_source(source: &str) -> Result<String, String> {
    plugin_store::validate_plugin_source_text(source)
        .map(str::to_string)
        .map_err(|error| error.user_message())
}

fn is_zip_archive_file(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .map(|ext| ext.to_string_lossy().eq_ignore_ascii_case("zip"))
            .unwrap_or(false)
}

fn audit_command_denied(roots: &PluginRoots, event: &str, error: &str) {
    audit_lifecycle(
        roots,
        event,
        "unknown",
        "denied",
        plugin_package::parse_error_code(error),
    );
}

fn prepare_plugin_source_for_command(
    roots: &PluginRoots,
    event: &str,
    source: &str,
) -> Result<String, String> {
    match guard_plugin_source(source) {
        Ok(source) => Ok(source),
        Err(error) => {
            audit_command_denied(roots, event, &error);
            Err(error)
        }
    }
}

#[tauri::command]
pub fn preview_plugin_package(app: AppHandle, source: String) -> Result<PluginPackagePreview, String> {
    let roots = production_roots(&app);
    let source = guard_plugin_source(&source)?;
    let source_path = PathBuf::from(&source);
    if is_zip_archive_file(&source_path) {
        zip_preflight(&source_path)?;
    }
    plugin_store::preview_plugin_package(&roots, &source).map_err(String::from)
}

#[tauri::command]
pub fn install_plugin(app: AppHandle, source: String) -> Result<PluginInfo, String> {
    let roots = production_roots(&app);
    let source = prepare_plugin_source_for_command(&roots, "install", &source)?;
    let source = PathBuf::from(source);
    if is_zip_archive_file(&source) {
        let preflight = (|| -> Result<(), String> {
            zip_preflight(&source)?;
            Ok(())
        })();
        if let Err(error) = preflight {
            audit_command_denied(&roots, "install", &error);
            return Err(error);
        }
    }
    let source_arg = source.to_string_lossy();
    let (id, _record) = plugin_store::install_plugin_from_source_with_id(&roots, &source_arg)?;
    let _ = app.emit("maltese-plugins-changed", ());
    let _ = crate::pinned_window::plugin_lifecycle_changed(&app, &id, "installed", "install");
    build_plugin_info_from_record(&roots, &id)
}

fn build_plugin_info_from_record(roots: &PluginRoots, id: &str) -> Result<PluginInfo, String> {
    let state = plugin_store::read_installed_state(roots)?;
    let record = state
        .plugins
        .get(id)
        .ok_or_else(|| format!("[plugin_not_installed] 插件 {id} 的安装记录缺失。"))?;
    let directory = roots.plugin_dir(id);
    let validated = plugin_package::validate_manifest_in_dir(&directory, PluginTrust::Local)?;
    let integrity = plugin_store::verify_installed_integrity(roots, id, record);
    Ok(info_from_validated(
        validated,
        &directory,
        false,
        PluginTrust::Local,
        integrity,
    ))
}

#[tauri::command]
pub fn upgrade_plugin(
    app: AppHandle,
    source: String,
    options: Option<UpgradeOptions>,
) -> Result<PluginInfo, String> {
    let roots = production_roots(&app);
    let source = prepare_plugin_source_for_command(&roots, "upgrade", &source)?;
    let source = PathBuf::from(source);
    if is_zip_archive_file(&source) {
        let preflight = (|| -> Result<(), String> {
            zip_preflight(&source)?;
            Ok(())
        })();
        if let Err(error) = preflight {
            audit_command_denied(&roots, "upgrade", &error);
            return Err(error);
        }
    }
    let source_arg = source.to_string_lossy();
    let options = options.unwrap_or_default();
    let outcome = plugin_store::upgrade_plugin_from_source(&roots, &source_arg, &options)?;
    terminate_plugin_jobs(&outcome.id);
    let _ = app.emit("maltese-plugins-changed", ());
    let _ = crate::pinned_window::plugin_lifecycle_changed(&app, &outcome.id, "upgraded", "upgrade");
    build_plugin_info_from_record(&roots, &outcome.id)
}

#[tauri::command]
pub fn remove_plugin(app: AppHandle, id: String, delete_data: Option<bool>) -> Result<(), String> {
    let roots = production_roots(&app);
    plugin_store::remove_plugin_by_id(&roots, &id, delete_data.unwrap_or(true))?;
    terminate_plugin_jobs(&id);
    if let Ok(mut active) = ACTIVE_PLUGIN.lock() {
        if active.as_ref().map(|state| state.id == id).unwrap_or(false) {
            *active = None;
        }
    }
    let _ = app.emit("maltese-plugins-changed", ());
    if let Err(persist_error) = crate::pinned_window::plugin_lifecycle_changed(&app, &id, "removed", "remove") {
        return Err(format!("[io_failed] 插件目录已删除，但{persist_error}"));
    }
    Ok(())
}

#[tauri::command]
pub fn plugin_data_size(app: AppHandle, id: String) -> Result<u64, String> {
    if !plugin_package::valid_plugin_id(&id) {
        return Err("[manifest_invalid] 插件 id 无效。".to_string());
    }
    let roots = production_roots(&app);
    Ok(plugin_store::plugin_data_size(&roots, &id))
}

#[cfg(windows)]
#[tauri::command]
pub fn open_plugins_directory(app: AppHandle) -> Result<(), String> {
    let root = plugins_root(&app)?;
    Command::new("explorer.exe")
        .arg(root)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("[io_failed] 无法打开插件目录：{error}"))
}

#[cfg(not(windows))]
#[tauri::command]
pub fn open_plugins_directory(app: AppHandle) -> Result<(), String> {
let root = plugins_root(&app)?;
#[cfg(target_os = "macos")]
{
    Command::new("/usr/bin/open")
        .arg(&root)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("[io_failed] 无法打开插件目录：{error}"))
}
#[cfg(all(not(windows), not(target_os = "macos")))]
{
    Command::new("xdg-open")
        .arg(&root)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("[io_failed] 无法打开插件目录：{error}"))
}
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
    let roots = production_roots(&app);
    let disabled = crate::pinned_window::disabled_plugins();
    let usable = ensure_plugin_usable_audited(&roots, &id, &disabled, Some("open-window"), true)?;
    let Some(ui) = usable.validated.ui.clone() else {
        deny_audit(&roots, &id, "open-window", "ui_path_invalid", None, true);
        return Err("[ui_path_invalid] 插件没有可打开的界面。".to_string());
    };
    let plugin = info_from_validated(
        usable.validated,
        &usable.directory,
        usable.preset,
        usable.trust,
        usable.integrity,
    );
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
            "locked": plugin.locked,
            "trust": plugin.trust,
            "integrity": plugin.integrity,
            "ui": ui,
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

// ---------------------------------------------------------------------------
// 动作运行：单飞、环境白名单、Job Object、审计
// ---------------------------------------------------------------------------

fn running_actions() -> &'static Mutex<HashSet<(String, String)>> {
    static RUNNING: OnceLock<Mutex<HashSet<(String, String)>>> = OnceLock::new();
    RUNNING.get_or_init(|| Mutex::new(HashSet::new()))
}

struct TrackedJob {
    plugin_id: String,
    job_handle: Option<usize>,
    pid: u32,
    started_at: u64,
}

fn tracked_jobs() -> &'static Mutex<HashMap<(String, String), TrackedJob>> {
    static JOBS: OnceLock<Mutex<HashMap<(String, String), TrackedJob>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 允许透传给插件子进程的系统环境变量（大小写不敏感）；其余全部清掉，
/// 避免把宿主 token / 账号密钥 / MALTESE_* 私有变量带给插件。
const ALLOWED_ENV_KEYS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "PROGRAMDATA",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "SYSTEMDRIVE",
    "PUBLIC",
    "USERNAME",
    "COMPUTERNAME",
    "PSMODULEPATH",
    "LANG",
    "LC_ALL",
];

#[cfg(not(windows))]
const NON_WINDOWS_ALLOWED_ENV_KEYS: &[&str] = &["HOME", "TMPDIR", "USER"];

fn build_plugin_environment(id: &str, directory: &Path, data_dir: &Path) -> Vec<(OsString, OsString)> {
    #[cfg(windows)]
    let allowed: HashSet<String> = ALLOWED_ENV_KEYS.iter().map(|key| key.to_string()).collect();
    #[cfg(not(windows))]
    let allowed: HashSet<String> = ALLOWED_ENV_KEYS
        .iter()
        .chain(NON_WINDOWS_ALLOWED_ENV_KEYS.iter())
        .map(|key| key.to_string())
        .collect();
    let mut environment: Vec<(OsString, OsString)> = std::env::vars_os()
        .filter(|(key, _)| {
            let key_text = key.to_string_lossy().to_ascii_uppercase();
            !key_text.starts_with("MALTESE_") && allowed.contains(&key_text)
        })
        .collect();
    environment.push((
        OsString::from("MALTESE_PLUGIN_ID"),
        OsString::from(id),
    ));
    environment.push((
        OsString::from("MALTESE_PLUGIN_DIR"),
        directory.as_os_str().to_os_string(),
    ));
    environment.push((
        OsString::from("MALTESE_PLUGIN_DATA_DIR"),
        data_dir.as_os_str().to_os_string(),
    ));
    environment
}

#[cfg(windows)]
fn create_job_for_child(child: &std::process::Child) -> Option<usize> {
    use std::os::windows::io::AsRawHandle;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(None, PCWSTR::null()).ok()?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .is_err()
        {
            let _ = CloseHandle(job);
            return None;
        }
        let process_handle = HANDLE(child.as_raw_handle() as *mut core::ffi::c_void);
        if AssignProcessToJobObject(job, process_handle).is_err() {
            let _ = CloseHandle(job);
            return None;
        }
        Some(job.0 as usize)
    }
}

#[cfg(unix)]
fn create_job_for_child(child: &std::process::Child) -> Option<usize> {
    // Unix 下 spawn 时通过 process_group(0) 把子进程放进以自身 pid 为 pgid 的独立进程组；
    // 用 pgid 充当 job handle 标识，终止时杀整个进程组，语义对齐 Windows Job Object。
    Some(child.id() as usize)
}

#[cfg(all(not(windows), not(unix)))]
fn create_job_for_child(_child: &std::process::Child) -> Option<usize> {
    None
}

#[cfg(windows)]
fn terminate_job_handle(raw: usize) {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::TerminateJobObject;
    unsafe {
        let _ = TerminateJobObject(HANDLE(raw as *mut core::ffi::c_void), 1);
    }
}

#[cfg(windows)]
fn close_job_handle(raw: usize) {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    unsafe {
        let _ = CloseHandle(HANDLE(raw as *mut core::ffi::c_void));
    }
}

#[cfg(unix)]
fn terminate_job_handle(raw: usize) {
    if raw == 0 || raw == std::process::id() as usize {
        return;
    }
    // 杀整个插件进程组（raw 是 pgid），避免子进程残留成孤儿；绝不传正 pid 误伤其它进程。
    let _ = Command::new("/bin/kill")
        .args(["-KILL", &format!("-{}", raw)])
        .status();
}

#[cfg(all(not(windows), not(unix)))]
fn terminate_job_handle(_raw: usize) {}

#[cfg(not(windows))]
fn close_job_handle(_raw: usize) {}

/// 终止某插件名下仍在运行的子进程（停用 / 卸载 / 升级时调用）。
pub fn terminate_plugin_jobs(plugin_id: &str) {
    let Ok(mut jobs) = tracked_jobs().lock() else {
        return;
    };
    let keys: Vec<(String, String)> = jobs
        .keys()
        .filter(|(id, _)| id == plugin_id)
        .cloned()
        .collect();
    for key in keys {
        if let Some(entry) = jobs.remove(&key) {
            if let Some(raw) = entry.job_handle {
                terminate_job_handle(raw);
                close_job_handle(raw);
            }
        }
    }
}

pub fn tracked_process_count(plugin_id: &str) -> usize {
    tracked_jobs()
        .lock()
        .map(|jobs| jobs.keys().filter(|(id, _)| id == plugin_id).count())
        .unwrap_or(0)
}

fn fail_action(
    roots: &PluginRoots,
    id: &str,
    action_id: &str,
    error: PluginError,
    args: Option<&[String]>,
) -> String {
    deny_audit(roots, id, action_id, error.code, args, false);
    error.user_message()
}

/// 在不依赖 AppHandle 的前提下运行动作（单测直接调用）。
pub fn run_plugin_action_in_roots(
    roots: &PluginRoots,
    id: &str,
    action_id: &str,
    disabled_ids: &[String],
) -> Result<PluginActionRunResult, String> {
    if !plugin_package::valid_plugin_id(id) {
        let error = plugin_error("manifest_invalid", "插件 id 无效。");
        return Err(fail_action(roots, id, action_id, error, None));
    }
    if disabled_ids.iter().any(|disabled| disabled == id) {
        let error = plugin_error("plugin_disabled", "插件已停用，请先在插件中心启用。");
        return Err(fail_action(roots, id, action_id, error, None));
    }
    let usable = match ensure_plugin_usable(roots, id, disabled_ids) {
        Ok(usable) => usable,
        Err(error) => return Err(fail_action(roots, id, action_id, error, None)),
    };
    let manifest = &usable.validated.manifest;
    if !manifest.capabilities.iter().any(|capability| capability == "process") {
        let error = plugin_error("action_invalid", "插件未声明 process 能力，不能运行动作。");
        return Err(fail_action(roots, id, action_id, error, None));
    }
    let Some(action) = manifest.actions.iter().find(|action| action.id == action_id) else {
        let error = plugin_error("action_invalid", "插件动作不存在。");
        return Err(fail_action(roots, id, action_id, error, None));
    };
    let allow_placeholder = manifest.schema_version == 1;
    let (resolved_command, resolved_args) =
        match plugin_package::resolve_action_command(&action.command, &action.args, &usable.directory, allow_placeholder) {
            Ok(resolved) => resolved,
            Err(error) => return Err(fail_action(roots, id, action_id, error, Some(&action.args))),
        };
    let args_hash = plugin_store::args_digest(&resolved_args);
    let args_count = resolved_args.len();

    // 单飞：同一插件的同一动作在退出前不允许并发启动。
    let run_key = (id.to_string(), action_id.to_string());
    {
        let mut running = match running_actions().lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if running.contains(&run_key) {
            let error = plugin_error("action_already_running", "该插件动作正在运行中，请稍候。");
            return Err(fail_action(roots, id, action_id, error, Some(&action.args)));
        }
        running.insert(run_key.clone());
    }
    let cleanup_running = || {
        if let Ok(mut running) = running_actions().lock() {
            running.remove(&run_key);
        }
    };

    let data_dir = roots.plugin_data_dir(id);
    if let Err(error) = fs::create_dir_all(&data_dir) {
        cleanup_running();
        let error = plugin_error("io_failed", format!("无法创建插件数据目录：{error}"));
        return Err(fail_action(roots, id, action_id, error, Some(&action.args)));
    }
    let environment = build_plugin_environment(id, &usable.directory, &data_dir);
    let child = {
        let mut command = Command::new(&resolved_command);
        command
            .args(&resolved_args)
            .current_dir(&usable.directory)
            .env_clear()
            .envs(environment);
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        command.spawn()
    };
    let mut child = match child {
        Ok(child) => child,
        Err(error) => {
            cleanup_running();
            let error = plugin_error("action_spawn_failed", format!("启动插件失败：{error}"));
            return Err(fail_action(roots, id, action_id, error, Some(&action.args)));
        }
    };
    let pid = child.id();
    let job_handle = create_job_for_child(&child);
    let run_id = format!("{}-{}-{}", now_unix_secs(), pid, plugin_store::now_secs() % 1000);
    {
        if let Ok(mut jobs) = tracked_jobs().lock() {
            jobs.insert(
                run_key.clone(),
                TrackedJob {
                    plugin_id: id.to_string(),
                    job_handle,
                    pid,
                    started_at: now_unix_secs(),
                },
            );
        }
    }
    let cleanup_key = run_key.clone();
    std::thread::spawn(move || {
        let _ = child.wait();
        if let Ok(mut running) = running_actions().lock() {
            running.remove(&cleanup_key);
        }
        let owned_handle = tracked_jobs()
            .lock()
            .ok()
            .and_then(|mut jobs| jobs.remove(&cleanup_key).and_then(|entry| entry.job_handle));
        if let Some(raw) = owned_handle {
            close_job_handle(raw);
        }
    });

    append_audit(
        roots,
        &PluginAuditEvent {
            ts: now_unix_secs(),
            event: "action.run".to_string(),
            outcome: Some("ok".to_string()),
            id: Some(id.to_string()),
            action: Some(action_id.to_string()),
            version: Some(usable.validated.version_or_zero()),
            schema_version: Some(manifest.schema_version),
            trust: Some(usable.trust.as_str().to_string()),
            run_id: Some(run_id.clone()),
            pid: Some(pid),
            args_count: Some(args_count),
            args_hash: Some(args_hash),
            ..Default::default()
        },
    );
    Ok(PluginActionRunResult {
        run_id,
        pid,
        action_id: action_id.to_string(),
    })
}

#[tauri::command]
pub fn run_plugin_action(app: AppHandle, id: String, action_id: String) -> Result<PluginActionRunResult, String> {
    let roots = production_roots(&app);
    let disabled = crate::pinned_window::disabled_plugins();
    run_plugin_action_in_roots(&roots, &id, &action_id, &disabled)
}

// ---------------------------------------------------------------------------
// 生命周期钩子（由 pinned_window / 启动恢复调用）
// ---------------------------------------------------------------------------

pub fn ensure_plugin_enable_allowed_in_roots(roots: &PluginRoots, id: &str) -> Result<(), String> {
    if !plugin_package::valid_plugin_id(id) {
        return Err("[manifest_invalid] 插件 id 无效。".to_string());
    }
    // 预置优先：只要预置目录存在（且非链接/重解析点），校验清单契约与预置基线完整性后立即返回，
    // 绝不穿透到 Local 路径（用户目录同名残留或损坏的 installed.json 不影响合法预置启用）。
    if let Some(preset_root) = roots.preset_root.as_ref() {
        if let Some(preset_dir) = roots.preset_plugin_dir(id) {
            if preset_dir.is_dir() && !plugin_package::is_reparse_entry(&preset_dir) {
                validate_preset_plugin_dir(roots, preset_root, &preset_dir, id)?;
                return Ok(());
            }
        }
    }
    let target = roots.plugin_dir(id);
    if !target.is_dir() || plugin_package::is_reparse_entry(&target) {
        return Ok(());
    }
    let state = plugin_store::read_installed_state(roots)?;
    let Some(record) = state.plugins.get(id) else {
        return Ok(());
    };
    let integrity = plugin_store::verify_installed_integrity(roots, id, record);
    if integrity != PluginIntegrity::Ok {
        audit_tamper_once(roots, id, integrity);
        return Err("[plugin_modified] 插件文件已被修改，请重新安装或升级后再启用。".to_string());
    }
    Ok(())
}

pub fn ensure_plugin_enable_allowed(app: &AppHandle, id: &str) -> Result<(), String> {
    let roots = production_roots(app);
    ensure_plugin_enable_allowed_in_roots(&roots, id)
}

pub fn on_plugin_disabled(app: &AppHandle, id: &str) {
    let roots = production_roots(app);
    terminate_plugin_jobs(id);
    if let Ok(mut active) = ACTIVE_PLUGIN.lock() {
        if active.as_ref().map(|state| state.id == id).unwrap_or(false) {
            *active = None;
        }
    }
    audit_lifecycle(&roots, "disable", id, "ok", None);
}

pub fn on_plugin_enabled(app: &AppHandle, id: &str) {
    let roots = production_roots(app);
    audit_lifecycle(&roots, "enable", id, "ok", None);
}

/// 启动时恢复未完成事务并清理陈旧工作目录；失败只记录日志，不阻塞启动。
pub fn reconcile_plugin_state_at_startup(app: &AppHandle) -> Result<plugin_store::ReconcileReport, String> {
    let roots = production_roots(app);
    plugin_store::reconcile_plugin_state(&roots).map_err(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_plugin_dir(name: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "maltese-plugin-test-{name}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn temp_roots(name: &str) -> PluginRoots {
        let dir = temp_plugin_dir(name);
        let roots = PluginRoots::from_data_root(&dir.join("data"), Some(dir.join("preset")));
        roots.ensure_layout().unwrap();
        fs::create_dir_all(roots.preset_root.as_ref().unwrap()).unwrap();
        roots
    }

    fn write_plugin(dir: &Path, manifest: serde_json::Value, files: &[(&str, &str)]) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("plugin.json"), serde_json::to_vec_pretty(&manifest).unwrap()).unwrap();
        for (path, content) in files {
            let target = dir.join(path);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(target, content).unwrap();
        }
    }

    #[test]
    fn ui_file_only_resolves_inside_the_plugin_directory() {
        let dir = temp_plugin_dir("ui");
        let plugin = dir.join("demo");
        fs::create_dir_all(plugin.join("pages")).unwrap();
        fs::write(plugin.join("pages").join("index.html"), "<h1>ok</h1>").unwrap();
        fs::write(dir.join("outside.html"), "<h1>outside</h1>").unwrap();
        assert_eq!(
            resolve_ui_file(&plugin, "pages/index.html"),
            Some(plugin.join("pages/index.html").to_string_lossy().to_string())
        );
        assert_eq!(resolve_ui_file(&plugin, "host"), Some("host".to_string()));
        assert_eq!(resolve_ui_file(&plugin, "../outside.html"), None);
        assert_eq!(resolve_ui_file(&plugin, "C:pages/index.html"), None);
        assert_eq!(resolve_ui_file(&plugin, "pages/file.html:stream"), None);
        assert_eq!(resolve_ui_file(&plugin, "\\\\server\\share\\index.html"), None);
        assert_eq!(resolve_ui_file(&plugin, "/etc/passwd"), None);
        assert_eq!(resolve_ui_file(&plugin, ""), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn active_plugin_is_read_atomically_and_section_is_consumed_once() {
        let mut slot: Option<ActivePluginState> = None;
        activate_plugin(&mut slot, "demo", Some("settings".to_string()));
        let first = take_active_plugin(&mut slot).expect("first read");
        assert_eq!(first.id, "demo");
        assert_eq!(first.section.as_deref(), Some("settings"));
        let second = take_active_plugin(&mut slot).expect("second read keeps id");
        assert_eq!(second.id, "demo");
        assert_eq!(second.section, None);
        let mut slot = Some(ActivePluginState {
            id: "new".to_string(),
            section: Some("old".to_string()),
        });
        activate_plugin(&mut slot, "other", None);
        let state = slot.unwrap();
        assert_eq!(state.id, "other");
        assert_eq!(state.section, None);
    }

    fn install_demo(roots: &PluginRoots, id: &str, version: &str, manifest_extra: serde_json::Value) -> PathBuf {
        let source = roots.data_root.join(format!("sources-{id}-{version}-{}", now_unix_secs()));
        let _ = fs::remove_dir_all(&source);
        let mut manifest = serde_json::json!({
            "id": id,
            "name": format!("Demo {id}"),
            "version": version,
            "capabilities": ["process"],
            "ui": "index.html",
            "actions": [{
                "id": "run",
                "label": "Run",
                "command": "powershell.exe",
                "args": ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "${pluginDir}\\probe.ps1"]
            }]
        });
        if let (Some(target), Some(extra)) = (manifest.as_object_mut(), manifest_extra.as_object()) {
            for (key, value) in extra {
                target.insert(key.clone(), value.clone());
            }
        }
        write_plugin(
            &source,
            manifest,
            &[
                ("index.html", "<h1>demo</h1>"),
                ("probe.ps1", "Write-Output ok"),
            ],
        );
        plugin_store::install_plugin_from_source(roots, &source.to_string_lossy()).unwrap();
        source
    }

    #[test]
    fn ensure_plugin_usable_enforces_disabled_registration_integrity_and_preset() {
        let roots = temp_roots("ensure");
        let source = install_demo(&roots, "usable-plugin", "1.0.0", serde_json::json!({}));
        let _ = source;
        assert!(ensure_plugin_usable(&roots, "usable-plugin", &[]).is_ok());

        let disabled = vec!["usable-plugin".to_string()];
        assert_eq!(
            ensure_plugin_usable(&roots, "usable-plugin", &disabled).unwrap_err().code,
            "plugin_disabled"
        );

        // 篡改任意文件 → plugin_modified
        fs::write(roots.plugin_dir("usable-plugin").join("index.html"), "tampered").unwrap();
        assert_eq!(
            ensure_plugin_usable(&roots, "usable-plugin", &[]).unwrap_err().code,
            "plugin_modified"
        );

        // 手工放入未登记目录 → 列表可见（integrity unknown）但打开/运行拒绝
        let manual = roots.plugin_dir("manual-plugin");
        write_plugin(
            &manual,
            serde_json::json!({
                "id": "manual-plugin",
                "name": "Manual",
                "version": "1.0.0",
                "ui": "index.html"
            }),
            &[("index.html", "manual")],
        );
        let list = list_plugins_in_roots(&roots);
        let manual_info = list.plugins.iter().find(|plugin| plugin.id == "manual-plugin").unwrap();
        assert_eq!(manual_info.integrity, "unknown");
        assert_eq!(manual_info.trust, "local");
        assert_eq!(
            ensure_plugin_usable(&roots, "manual-plugin", &[]).unwrap_err().code,
            "plugin_not_installed"
        );

        // 预置插件：缺少 preset-baseline.json 时严格 fail-closed；写入合法基线后 trust=preset, locked=true，可使用 ui:host
        let preset_root = roots.preset_root.as_ref().unwrap();
        let preset = preset_root.join("preset-host");
        write_plugin(
            &preset,
            serde_json::json!({
                "id": "preset-host",
                "name": "Preset Host",
                "version": "1.0.0",
                "ui": "host"
            }),
            &[],
        );
        assert_eq!(
            preset_integrity_for(preset_root, &preset, "preset-host"),
            PluginIntegrity::Modified
        );
        assert_eq!(
            ensure_plugin_usable(&roots, "preset-host", &[]).unwrap_err().code,
            "plugin_modified"
        );
        let baseline = plugin_package::compute_preset_baseline(preset_root, &["preset-host"]).unwrap();
        fs::write(
            preset_root.join(plugin_package::PRESET_BASELINE_FILE),
            serde_json::to_vec_pretty(&baseline).unwrap(),
        )
        .unwrap();
        let usable = ensure_plugin_usable(&roots, "preset-host", &[]).unwrap();
        assert!(usable.preset);
        assert_eq!(usable.trust, PluginTrust::Preset);
        assert_eq!(usable.validated.ui.as_deref(), Some("host"));
        let list = list_plugins_in_roots(&roots);
        let preset_info = list.plugins.iter().find(|plugin| plugin.id == "preset-host").unwrap();
        assert!(preset_info.locked);
        assert_eq!(preset_info.trust, "preset");
        assert_eq!(preset_info.integrity, "ok");

        // 不存在的插件
        assert_eq!(
            ensure_plugin_usable(&roots, "missing-plugin", &[]).unwrap_err().code,
            "plugin_not_installed"
        );
        let _ = fs::remove_dir_all(&roots.data_root);
    }

    #[test]
    fn list_plugins_reports_v2_violations_and_v1_official_compatibility() {
        let roots = temp_roots("list");
        // v2 本地声明 host ui：列表报错而不是加载
        let host_ui = roots.plugin_dir("bad-host-ui");
        write_plugin(
            &host_ui,
            serde_json::json!({
                "schemaVersion": 2,
                "id": "bad-host-ui",
                "name": "Bad Host UI",
                "version": "1.0.0",
                "license": "MIT",
                "ui": "host"
            }),
            &[],
        );
        // v2 保留 id
        let reserved = roots.plugin_dir("maltese-evil");
        write_plugin(
            &reserved,
            serde_json::json!({
                "schemaVersion": 2,
                "id": "maltese-evil",
                "name": "Evil",
                "version": "1.0.0",
                "license": "MIT"
            }),
            &[],
        );
        // 目录名与 manifest id 不一致
        let mismatch = roots.plugin_dir("wrong-dir-name");
        write_plugin(
            &mismatch,
            serde_json::json!({
                "id": "different-id",
                "name": "Mismatch",
                "version": "1.0.0"
            }),
            &[],
        );
        // v1 官方风格：ui host + 保留 id，保持可用
        let legacy = roots.plugin_dir("video-automation");
        write_plugin(
            &legacy,
            serde_json::json!({
                "id": "video-automation",
                "name": "自动刷视频",
                "version": "0.2.5",
                "ui": "host",
                "capabilities": ["autonomousBrowse"]
            }),
            &[],
        );
        let list = list_plugins_in_roots(&roots);
        let ids: Vec<&str> = list.plugins.iter().map(|plugin| plugin.id.as_str()).collect();
        assert_eq!(ids, vec!["video-automation"]);
        assert_eq!(list.plugins[0].schema_version, 1);
        assert!(list.plugins[0].locked == false);
        assert!(list.errors.iter().any(|error| error.contains("host_ui_reserved")));
        assert!(list.errors.iter().any(|error| error.contains("reserved_plugin_id")));
        assert!(list.errors.iter().any(|error| error.contains("manifest_invalid")));
        let _ = fs::remove_dir_all(&roots.data_root);
    }

    #[test]
    fn list_plugins_marks_tampered_and_missing_integrity() {
        let roots = temp_roots("list-integrity");
        install_demo(&roots, "tamper-list", "1.0.0", serde_json::json!({}));
        // 篡改文件内容但保持 plugin.json 合法（改版本会改变 manifest hash）
        let manifest_path = roots.plugin_dir("tamper-list").join("plugin.json");
        let mut manifest: serde_json::Value = serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        manifest["name"] = serde_json::json!("Tampered Name");
        fs::write(&manifest_path, serde_json::to_vec_pretty(&manifest).unwrap()).unwrap();
        let list = list_plugins_in_roots(&roots);
        let info = list.plugins.iter().find(|plugin| plugin.id == "tamper-list").unwrap();
        assert_eq!(info.integrity, "modified");
        assert!(list.errors.is_empty(), "errors={:?}", list.errors);
        // 目录缺失但有记录 → errors 提示
        fs::remove_dir_all(roots.plugin_dir("tamper-list")).unwrap();
        let list = list_plugins_in_roots(&roots);
        assert!(list.plugins.is_empty());
        assert!(list.errors.iter().any(|error| error.contains("plugin_modified") && error.contains("tamper-list")));
        let audit = fs::read_to_string(roots.audit_root.join(plugin_store::audit_path_for_day(now_unix_secs()))).unwrap();
        assert!(audit.contains("\"event\":\"tamper\""));
        let _ = fs::remove_dir_all(&roots.data_root);
    }

    #[test]
    fn plugin_environment_is_allowlisted_and_injects_plugin_vars() {
        let directory = PathBuf::from(r"C:\plugins\demo");
        let data_dir = PathBuf::from(r"C:\data\plugin-data\demo");
        let environment = build_plugin_environment("demo", &directory, &data_dir);
        let map: HashMap<String, OsString> = environment
            .into_iter()
            .map(|(key, value)| (key.to_string_lossy().to_string(), value))
            .collect();
        assert_eq!(map.get("MALTESE_PLUGIN_ID").map(|value| value.to_string_lossy().to_string()).as_deref(), Some("demo"));
        assert_eq!(
            map.get("MALTESE_PLUGIN_DIR").map(|value| value.to_string_lossy().to_string()).as_deref(),
            Some(r"C:\plugins\demo")
        );
        assert_eq!(
            map.get("MALTESE_PLUGIN_DATA_DIR").map(|value| value.to_string_lossy().to_string()).as_deref(),
            Some(r"C:\data\plugin-data\demo")
        );
        // CARGO_HOME / 其它宿主机密变量不在白名单内
        assert!(!map.contains_key("CARGO_HOME"));
        assert!(!map.keys().any(|key| key.starts_with("MALTESE_") && !matches!(key.as_str(), "MALTESE_PLUGIN_ID" | "MALTESE_PLUGIN_DIR" | "MALTESE_PLUGIN_DATA_DIR")));
    }

    #[test]
    fn v2_local_plugin_installs_runs_with_single_flight_and_tracks_env() {
        let roots = temp_roots("run-action");
        let source = roots.data_root.join("v2-source");
        let script = r#"
$out = Join-Path $env:MALTESE_PLUGIN_DATA_DIR "probe.txt"
$content = @(
  $env:MALTESE_PLUGIN_ID
  $env:MALTESE_PLUGIN_DIR
  $env:MALTESE_PLUGIN_DATA_DIR
  (Test-Path Env:MALTESE_HOST_SECRET)
) -join "|"
Start-Sleep -Milliseconds 1200
Set-Content -LiteralPath $out -Value $content -Encoding UTF8
"#;
        write_plugin(
            &source,
            serde_json::json!({
                "schemaVersion": 2,
                "id": "v2-runner",
                "name": "V2 Runner",
                "version": "1.0.0",
                "description": "probe",
                "author": "tester",
                "homepage": "https://example.com",
                "license": "MIT",
                "minHostVersion": "2.1.0",
                "ui": "index.html",
                "capabilities": ["process"],
                "actions": [{
                    "id": "probe",
                    "label": "Probe",
                    "command": "powershell.exe",
                    "args": ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "${pluginDir}\\probe.ps1"]
                }]
            }),
            &[("index.html", "<h1>v2</h1>"), ("probe.ps1", script)],
        );
        plugin_store::install_plugin_from_source(&roots, &source.to_string_lossy()).unwrap();
        // 宿主环境变量不应泄漏给插件
        std::env::set_var("MALTESE_HOST_SECRET", "top-secret");
        let first = run_plugin_action_in_roots(&roots, "v2-runner", "probe", &[]).unwrap();
        assert!(first.pid > 0);
        assert!(!first.run_id.is_empty());
        assert!(tracked_process_count("v2-runner") >= 1);
        // 并发同动作 → action_already_running
        let second = run_plugin_action_in_roots(&roots, "v2-runner", "probe", &[]).unwrap_err();
        assert!(second.starts_with("[action_already_running]"), "second={second}");
        // 等待脚本结束并检查写入内容
        let output = roots.plugin_data_dir("v2-runner").join("probe.txt");
        let mut waited = 0;
        while !output.is_file() && waited < 100 {
            std::thread::sleep(Duration::from_millis(100));
            waited += 1;
        }
        assert!(output.is_file(), "probe output missing");
        let content = fs::read_to_string(&output).unwrap();
        assert!(content.contains("v2-runner"), "content={content}");
        assert!(content.contains("plugin-data"), "content={content}");
        assert!(content.contains("False"), "secret env leaked: {content}");
        std::env::remove_var("MALTESE_HOST_SECRET");
        // 等运行锁释放
        let mut waited = 0;
        while tracked_process_count("v2-runner") > 0 && waited < 100 {
            std::thread::sleep(Duration::from_millis(100));
            waited += 1;
        }
        assert_eq!(tracked_process_count("v2-runner"), 0);
        // 再次运行应可启动（脚本写文件后即退出）
        let third = run_plugin_action_in_roots(&roots, "v2-runner", "probe", &[]).unwrap();
        assert!(third.pid > 0);
        // 审计：action.run 有 runId/pid/argsHash，不含参数原文；action.deny 有并发拒绝
        let audit = fs::read_to_string(roots.audit_root.join(plugin_store::audit_path_for_day(now_unix_secs()))).unwrap();
        assert!(audit.contains("\"event\":\"action.run\""));
        assert!(audit.contains("\"event\":\"action.deny\""));
        assert!(audit.contains("\"errorCode\":\"action_already_running\""));
        assert!(!audit.contains("probe.ps1"));
        assert!(!audit.contains("top-secret"));
        // 等第三次退出
        let mut waited = 0;
        while tracked_process_count("v2-runner") > 0 && waited < 100 {
            std::thread::sleep(Duration::from_millis(100));
            waited += 1;
        }
        let _ = fs::remove_dir_all(&roots.data_root);
    }

    #[test]
    fn action_denials_are_audited_for_disabled_modified_unknown_and_missing_action() {
        let roots = temp_roots("run-denials");
        install_demo(&roots, "deny-plugin", "1.0.0", serde_json::json!({}));
        let disabled = vec!["deny-plugin".to_string()];
        let disabled_error = run_plugin_action_in_roots(&roots, "deny-plugin", "run", &disabled).unwrap_err();
        assert!(disabled_error.starts_with("[plugin_disabled]"));
        let missing_action = run_plugin_action_in_roots(&roots, "deny-plugin", "nope", &[]).unwrap_err();
        assert!(missing_action.starts_with("[action_invalid]"));
        // 篡改
        fs::write(roots.plugin_dir("deny-plugin").join("probe.ps1"), "evil").unwrap();
        let modified = run_plugin_action_in_roots(&roots, "deny-plugin", "run", &[]).unwrap_err();
        assert!(modified.starts_with("[plugin_modified]"));
        // 未登记手工目录
        write_plugin(
            &roots.plugin_dir("manual-run"),
            serde_json::json!({
                "id": "manual-run",
                "name": "Manual",
                "version": "1.0.0",
                "capabilities": ["process"],
                "actions": [{"id":"run","label":"Run","command":"powershell.exe","args":[]}]
            }),
            &[],
        );
        let unregistered = run_plugin_action_in_roots(&roots, "manual-run", "run", &[]).unwrap_err();
        assert!(unregistered.starts_with("[plugin_not_installed]"));
        let audit = fs::read_to_string(roots.audit_root.join(plugin_store::audit_path_for_day(now_unix_secs()))).unwrap();
        assert!(audit.contains("\"errorCode\":\"plugin_disabled\""));
        assert!(audit.contains("\"errorCode\":\"action_invalid\""));
        assert!(audit.contains("\"errorCode\":\"plugin_modified\""));
        assert!(audit.contains("\"errorCode\":\"plugin_not_installed\""));
        assert!(audit.contains("\"event\":\"tamper\""));
        let _ = fs::remove_dir_all(&roots.data_root);
    }

    #[test]
    fn terminate_plugin_jobs_kills_long_running_action() {
        let roots = temp_roots("terminate");
        let source = roots.data_root.join("sleep-source");
        write_plugin(
            &source,
            serde_json::json!({
                "schemaVersion": 2,
                "id": "sleep-plugin",
                "name": "Sleep",
                "version": "1.0.0",
                "license": "MIT",
                "capabilities": ["process"],
                "actions": [{
                    "id": "sleep",
                    "label": "Sleep",
                    "command": "powershell.exe",
                    "args": ["-NoProfile", "-Command", "Start-Sleep -Seconds 30"]
                }]
            }),
            &[],
        );
        plugin_store::install_plugin_from_source(&roots, &source.to_string_lossy()).unwrap();
        let result = run_plugin_action_in_roots(&roots, "sleep-plugin", "sleep", &[]).unwrap();
        assert!(result.pid > 0);
        assert_eq!(tracked_process_count("sleep-plugin"), 1);
        terminate_plugin_jobs("sleep-plugin");
        let mut waited = 0;
        while tracked_process_count("sleep-plugin") > 0 && waited < 50 {
            std::thread::sleep(Duration::from_millis(100));
            waited += 1;
        }
        assert_eq!(tracked_process_count("sleep-plugin"), 0);
        let _ = fs::remove_dir_all(&roots.data_root);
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

    fn read_audit_events(roots: &PluginRoots) -> Vec<serde_json::Value> {
        let mut events = Vec::new();
        let Ok(entries) = fs::read_dir(&roots.audit_root) else {
            return events;
        };
        for entry in entries.flatten() {
            let Ok(text) = fs::read_to_string(entry.path()) else {
                continue;
            };
            for line in text.lines() {
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
                    events.push(value);
                }
            }
        }
        events
    }

    #[test]
    fn source_guard_rejects_network_sources_before_fs_and_audits() {
        let roots = temp_roots("source-guard");
        for source in [
            "",
            "   ",
            "https://example.com/plugin.zip",
            "file:///C:/plugin.zip",
            "\\\\attacker.invalid\\share\\plugin.zip",
            "//attacker.invalid/share/plugin.zip",
        ] {
            let error = guard_plugin_source(source).expect_err("network/empty source must be rejected");
            assert!(error.starts_with("[source_invalid]"), "{source:?} -> {error}");
            assert_eq!(plugin_package::parse_error_code(&error), Some("source_invalid"));
        }
        let error = prepare_plugin_source_for_command(
            &roots,
            "install",
            "\\\\attacker.invalid\\share\\plugin.zip",
        )
        .expect_err("UNC source rejected before preflight");
        assert!(error.starts_with("[source_invalid]"), "{error}");
        let event = read_audit_events(&roots)
            .into_iter()
            .find(|event| event["event"] == "install")
            .expect("install denial must be audited");
        assert_eq!(event["id"], "unknown");
        assert_eq!(event["outcome"], "denied");
        assert_eq!(event["errorCode"], "source_invalid");
        assert_eq!(
            guard_plugin_source("  C:\\plugins\\demo.zip  ").unwrap(),
            "C:\\plugins\\demo.zip"
        );
        let _ = fs::remove_dir_all(&roots.data_root);
        if let Some(preset) = &roots.preset_root {
            let _ = fs::remove_dir_all(preset);
        }
    }

    #[test]
    fn preflight_errors_carry_frozen_codes_and_denied_audit() {
        let roots = temp_roots("preflight-codes-audit");
        let dir = roots.data_root.join("inputs");
        fs::create_dir_all(&dir).unwrap();

        let missing = zip_preflight(&dir.join("missing.zip")).expect_err("missing rejected");
        assert_eq!(plugin_package::parse_error_code(&missing), Some("source_invalid"));

        let names: Vec<String> = (0..=MAX_ZIP_ENTRIES).map(|index| format!("f{index}.txt")).collect();
        let entries: Vec<TestZipEntry<'_>> = names
            .iter()
            .map(|name| TestZipEntry { name: name.as_bytes(), data: b"", declared_uncompressed: None })
            .collect();
        let many = preflight_bytes(&dir, "many.zip", &build_test_zip(&entries)).expect_err("many rejected");
        assert_eq!(plugin_package::parse_error_code(&many), Some("package_too_many_files"));

        let bomb_bytes = build_test_zip(&[TestZipEntry {
            name: b"pack/payload.bin",
            data: b"x",
            declared_uncompressed: Some(300 * 1024 * 1024),
        }]);
        let bomb = preflight_bytes(&dir, "bomb.zip", &bomb_bytes).expect_err("bomb rejected");
        assert_eq!(plugin_package::parse_error_code(&bomb), Some("package_too_large"));

        let unsafe_bytes = build_test_zip(&[TestZipEntry {
            name: b"../evil.txt",
            data: b"x",
            declared_uncompressed: None,
        }]);
        let unsafe_path = preflight_bytes(&dir, "unsafe.zip", &unsafe_bytes).expect_err("unsafe rejected");
        assert_eq!(plugin_package::parse_error_code(&unsafe_path), Some("package_unsafe_path"));

        let normal = build_test_zip(&[TestZipEntry {
            name: b"pack/plugin.json",
            data: b"{}",
            declared_uncompressed: None,
        }]);
        let eocd = zip_eocd_offset(&normal).expect("eocd");
        let mut multidisk = normal.clone();
        multidisk[eocd + 4..eocd + 6].copy_from_slice(&1u16.to_le_bytes());
        let multi_error = preflight_bytes(&dir, "multi.zip", &multidisk).expect_err("multidisk rejected");
        assert_eq!(plugin_package::parse_error_code(&multi_error), Some("package_unsupported_entry"));

        let corrupt = preflight_bytes(&dir, "corrupt.zip", b"not a zip").expect_err("corrupt rejected");
        assert_eq!(plugin_package::parse_error_code(&corrupt), Some("package_layout_invalid"));

        audit_command_denied(&roots, "install", &multi_error);
        audit_command_denied(&roots, "upgrade", &corrupt);
        let events = read_audit_events(&roots);
        assert!(events.iter().any(|event| {
            event["event"] == "install"
                && event["id"] == "unknown"
                && event["outcome"] == "denied"
                && event["errorCode"] == "package_unsupported_entry"
        }));
        assert!(events.iter().any(|event| {
            event["event"] == "upgrade"
                && event["id"] == "unknown"
                && event["outcome"] == "denied"
                && event["errorCode"] == "package_layout_invalid"
        }));
        let _ = fs::remove_dir_all(&roots.data_root);
        if let Some(preset) = &roots.preset_root {
            let _ = fs::remove_dir_all(preset);
        }
    }
}

#[cfg(test)]
#[path = "plugin_preset_tests.rs"]
mod plugin_preset_tests;
