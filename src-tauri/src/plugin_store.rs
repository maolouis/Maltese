// T-49：插件安装 / 升级 / 卸载事务、完整性基线与最小审计。
//
// 所有核心函数都接收显式的 `PluginRoots`（由 data_root 派生），不依赖
// Tauri AppHandle，便于用临时目录做集成测试。生命周期变更由全局
// `LIFECYCLE_LOCK` 串行化；审计只写元数据（id / version / hash / errorCode），
// 不写参数原文、用户完整路径或密钥。

use crate::plugin_package::{
    self, compute_permission_diff, plugin_error, PluginAction, PluginError, PluginTrust,
    ValidatedManifest, MANIFEST_FILE,
};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const STATE_DIR: &str = "plugin-state";
pub const INSTALLED_FILE: &str = "installed.json";
pub const LIFECYCLE_FILE: &str = "lifecycle.json";
pub const STAGING_DIR: &str = ".staging";
pub const BACKUP_DIR: &str = ".backup";
pub const PLUGIN_DATA_DIR: &str = "plugin-data";
pub const AUDIT_DIR: &str = "plugin-audit";
pub const AUDIT_MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
pub const AUDIT_RETENTION_DAYS: i64 = 30;
pub const AUDIT_MAX_FILES: usize = 60;
pub const STALE_WORKSPACE_AGE: Duration = Duration::from_secs(24 * 60 * 60);

static LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());
static TXN_COUNTER: AtomicU64 = AtomicU64::new(0);

fn lifecycle_guard() -> std::sync::MutexGuard<'static, ()> {
    LIFECYCLE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone, Debug)]
pub struct PluginRoots {
    pub data_root: PathBuf,
    pub plugins_root: PathBuf,
    pub state_root: PathBuf,
    pub plugin_data_root: PathBuf,
    pub audit_root: PathBuf,
    pub preset_root: Option<PathBuf>,
}

impl PluginRoots {
    pub fn from_data_root(data_root: &Path, preset_root: Option<PathBuf>) -> Self {
        Self {
            data_root: data_root.to_path_buf(),
            plugins_root: data_root.join("plugins"),
            state_root: data_root.join(STATE_DIR),
            plugin_data_root: data_root.join(PLUGIN_DATA_DIR),
            audit_root: data_root.join(AUDIT_DIR),
            preset_root,
        }
    }

    pub fn ensure_layout(&self) -> Result<(), PluginError> {
        for dir in [
            &self.plugins_root,
            &self.state_root,
            &self.plugin_data_root,
            &self.audit_root,
            &self.plugins_root.join(STAGING_DIR),
            &self.plugins_root.join(BACKUP_DIR),
        ] {
            fs::create_dir_all(dir).map_err(|error| {
                plugin_error(
                    "io_failed",
                    format!("无法创建插件目录 {}：{error}", dir.display()),
                )
            })?;
        }
        Ok(())
    }

    pub fn installed_path(&self) -> PathBuf {
        self.state_root.join(INSTALLED_FILE)
    }

    pub fn journal_path(&self) -> PathBuf {
        self.state_root.join(LIFECYCLE_FILE)
    }

    pub fn plugin_dir(&self, id: &str) -> PathBuf {
        self.plugins_root.join(id)
    }

    pub fn plugin_data_dir(&self, id: &str) -> PathBuf {
        self.plugin_data_root.join(id)
    }

    pub fn preset_plugin_dir(&self, id: &str) -> Option<PathBuf> {
        self.preset_root.as_ref().map(|root| root.join(id))
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledRecord {
    pub installed_version: String,
    pub schema_version: u32,
    pub manifest_sha256: String,
    pub tree_sha256: String,
    #[serde(default)]
    pub package_sha256: String,
    pub source_kind: String,
    pub trust: String,
    pub installed_at: u64,
    pub updated_at: u64,
}

fn default_state_version() -> u32 {
    1
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledState {
    #[serde(default = "default_state_version")]
    pub version: u32,
    #[serde(default)]
    pub plugins: BTreeMap<String, InstalledRecord>,
}

impl Default for InstalledState {
    fn default() -> Self {
        Self {
            version: default_state_version(),
            plugins: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleJournal {
    pub txn_id: String,
    pub id: String,
    pub phase: String,
    pub timestamp: u64,
    #[serde(default)]
    pub old_record: Option<InstalledRecord>,
    #[serde(default)]
    pub new_record: Option<InstalledRecord>,
    #[serde(default)]
    pub delete_data: Option<bool>,
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn next_txn_id() -> String {
    format!(
        "{}-{}-{}",
        now_millis(),
        std::process::id(),
        TXN_COUNTER.fetch_add(1, Ordering::SeqCst)
    )
}

pub fn read_installed_state(roots: &PluginRoots) -> Result<InstalledState, PluginError> {
    let path = roots.installed_path();
    if !path.is_file() {
        return Ok(InstalledState::default());
    }
    let bytes = fs::read(&path).map_err(|error| {
        plugin_error("io_failed", format!("无法读取插件状态：{error}"))
    })?;
    let mut state: InstalledState = serde_json::from_slice(&bytes)
        .map_err(|error| plugin_error("io_failed", format!("插件状态文件损坏：{error}")))?;
    if state.version == 0 {
        state.version = 1;
    }
    Ok(state)
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), PluginError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            plugin_error("io_failed", format!("无法创建状态目录：{error}"))
        })?;
    }
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| plugin_error("io_failed", format!("无法序列化插件状态：{error}")))?;
    let temp = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        TXN_COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    fs::write(&temp, bytes).map_err(|error| {
        plugin_error("io_failed", format!("无法写入插件状态临时文件：{error}"))
    })?;
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(plugin_error("io_failed", format!("无法替换插件状态文件：{error}")));
    }
    Ok(())
}

pub fn write_installed_state(roots: &PluginRoots, state: &InstalledState) -> Result<(), PluginError> {
    atomic_write_json(&roots.installed_path(), state)
}

fn write_journal(roots: &PluginRoots, journal: &LifecycleJournal) -> Result<(), PluginError> {
    atomic_write_json(&roots.journal_path(), journal)
}

fn read_journal(roots: &PluginRoots) -> Result<Option<LifecycleJournal>, PluginError> {
    let path = roots.journal_path();
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|error| {
        plugin_error("io_failed", format!("无法读取插件事务日志：{error}"))
    })?;
    let journal = serde_json::from_slice(&bytes)
        .map_err(|error| plugin_error("io_failed", format!("插件事务日志损坏：{error}")))?;
    Ok(Some(journal))
}

fn clear_journal(roots: &PluginRoots) {
    let _ = fs::remove_file(roots.journal_path());
}

fn cleanup_dir_best_effort(path: &Path) {
    if path.exists() {
        let _ = fs::remove_dir_all(path);
    }
}

fn ensure_inside_root(root: &Path, candidate: &Path) -> Result<(), PluginError> {
    let root_canonical = root
        .canonicalize()
        .map_err(|error| plugin_error("io_failed", format!("无法解析插件根目录：{error}")))?;
    let candidate_canonical = candidate
        .canonicalize()
        .map_err(|error| plugin_error("io_failed", format!("无法解析插件路径：{error}")))?;
    if !candidate_canonical.starts_with(&root_canonical) {
        return Err(plugin_error("package_unsafe_path", "拒绝操作插件目录之外的路径。"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 审计
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginAuditEvent {
    pub ts: u64,
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trust: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

pub fn args_digest(args: &[String]) -> String {
    let mut hasher = Sha256::new();
    for arg in args {
        hasher.update(arg.as_bytes());
        hasher.update(b"\0");
    }
    hasher
        .finalize()
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// 把 unix 秒数转成 `YYYYMMDD`（UTC）。自行实现避免引入 chrono 依赖。
pub fn audit_day_string(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    format!("{year:04}{month:02}{day:02}")
}

fn audit_files(roots: &PluginRoots) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(&roots.audit_root) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().starts_with("audit-") && name.to_string_lossy().ends_with(".jsonl"))
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    files
}

fn audit_date_of(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_string_lossy().to_string();
    let rest = name.strip_prefix("audit-")?;
    let date = rest.split('.').next()?.split('-').next()?;
    if date.len() == 8 && date.chars().all(|ch| ch.is_ascii_digit()) {
        Some(date.to_string())
    } else {
        None
    }
}

fn prune_audit_logs(roots: &PluginRoots, keep_file: &Path) {
    let cutoff = audit_day_string(now_secs().saturating_sub(AUDIT_RETENTION_DAYS as u64 * 86_400));
    let mut files = audit_files(roots);
    files.retain(|path| {
        if path == keep_file {
            return true;
        }
        match audit_date_of(path) {
            Some(date) if date.as_str() < cutoff.as_str() => {
                let _ = fs::remove_file(path);
                false
            }
            _ => true,
        }
    });
    if files.len() > AUDIT_MAX_FILES {
        let remove_count = files.len() - AUDIT_MAX_FILES;
        for path in files.into_iter().take(remove_count) {
            if path == keep_file {
                continue;
            }
            let _ = fs::remove_file(path);
        }
    }
}

/// 追加一条审计事件到 `<data_root>/plugin-audit/audit-YYYYMMDD[-N].jsonl`。
pub fn append_audit(roots: &PluginRoots, event: &PluginAuditEvent) {
    if fs::create_dir_all(&roots.audit_root).is_err() {
        return;
    }
    let mut event = event.clone();
    if event.ts == 0 {
        event.ts = now_secs();
    }
    let Ok(line) = serde_json::to_string(&event) else {
        return;
    };
    let line = format!("{line}\n");
    let day = audit_day_string(event.ts);
    let base_name = format!("audit-{day}.jsonl");
    let mut chosen = roots.audit_root.join(&base_name);
    if let Ok(metadata) = fs::metadata(&chosen) {
        if metadata.len() + line.len() as u64 > AUDIT_MAX_FILE_BYTES {
            let mut index = 1u32;
            loop {
                let candidate = roots.audit_root.join(format!("audit-{day}-{index}.jsonl"));
                let needs_next = fs::metadata(&candidate)
                    .map(|meta| meta.len() + line.len() as u64 > AUDIT_MAX_FILE_BYTES)
                    .unwrap_or(false);
                if needs_next {
                    index += 1;
                    continue;
                }
                chosen = candidate;
                break;
            }
        }
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&chosen) {
        let _ = file.write_all(line.as_bytes());
    }
    prune_audit_logs(roots, &chosen);
}

pub fn audit_path_for_day(unix_secs: u64) -> String {
    format!("audit-{}.jsonl", audit_day_string(unix_secs))
}

fn audit_result(
    roots: &PluginRoots,
    event: &str,
    id: &str,
    outcome: &str,
    error_code: Option<&str>,
    version: Option<&str>,
    extra: impl FnOnce(&mut PluginAuditEvent),
) {
    let mut record = PluginAuditEvent {
        ts: now_secs(),
        event: event.to_string(),
        outcome: Some(outcome.to_string()),
        id: Some(id.to_string()),
        version: version.map(str::to_string),
        error_code: error_code.map(str::to_string),
        trust: Some(PluginTrust::Local.as_str().to_string()),
        ..Default::default()
    };
    extra(&mut record);
    append_audit(roots, &record);
}

pub fn audit_lifecycle(roots: &PluginRoots, event: &str, id: &str, outcome: &str, error_code: Option<&str>) {
    audit_result(roots, event, id, outcome, error_code, None, |_| {});
}

// ---------------------------------------------------------------------------
// 预览 / 安装 / 升级 / 卸载
// ---------------------------------------------------------------------------

struct PreparedPackage {
    txn_id: String,
    txn_dir: PathBuf,
    plugin_dir: PathBuf,
    source_kind: String,
    package_sha256: String,
    validated: ValidatedManifest,
    tree_sha256: String,
}

/// 校验来源参数是本地路径（文件夹或 .zip），必须在任何文件系统探测/压缩包预检之前调用。
/// 空串、URL 与 UNC（`\\` / `//`）一律拒绝，避免触发 SMB 外联或绕过拒绝审计。
pub fn validate_plugin_source_text(source: &str) -> Result<&str, PluginError> {
    let trimmed = source.trim();
    if trimmed.is_empty()
        || trimmed.contains("://")
        || trimmed.starts_with("\\\\")
        || trimmed.starts_with("//")
    {
        return Err(plugin_error(
            "source_invalid",
            "请选择本机插件文件夹或 .zip 文件（不支持 URL/网络来源）。",
        ));
    }
    Ok(trimmed)
}

impl PreparedPackage {
    fn cleanup(&self) {
        cleanup_dir_best_effort(&self.txn_dir);
    }
}

fn prepare_package(roots: &PluginRoots, source: &str) -> Result<PreparedPackage, PluginError> {
    roots.ensure_layout()?;
    let trimmed = validate_plugin_source_text(source)?;
    let source_path = PathBuf::from(trimmed);
    if !source_path.exists() {
        return Err(plugin_error("source_invalid", format!("插件来源不存在：{trimmed}")));
    }
    let canonical_source = source_path
        .canonicalize()
        .map_err(|error| plugin_error("source_invalid", format!("无法读取插件来源：{error}")))?;
    let is_zip = canonical_source.is_file()
        && canonical_source
            .extension()
            .map(|ext| ext.to_string_lossy().eq_ignore_ascii_case("zip"))
            .unwrap_or(false);
    if !is_zip && !canonical_source.is_dir() {
        return Err(plugin_error(
            "source_invalid",
            "请选择插件文件夹或 .zip（文件夹根目录需要包含 plugin.json）。",
        ));
    }

    let txn_id = next_txn_id();
    let txn_dir = roots.plugins_root.join(STAGING_DIR).join(&txn_id);
    let plugin_dir = txn_dir.join("plugin");
    fs::create_dir_all(&plugin_dir).map_err(|error| {
        plugin_error("io_failed", format!("无法创建插件暂存目录：{error}"))
    })?;

    let result: Result<PreparedPackage, PluginError> = (|| {
        let (source_kind, package_sha256) = if is_zip {
            plugin_package::extract_zip_package(&canonical_source, &plugin_dir)?;
            ("zip".to_string(), plugin_package::hash_file_sha256(&canonical_source)?)
        } else {
            plugin_package::copy_folder_package(&canonical_source, &plugin_dir)?;
            ("folder".to_string(), String::new())
        };
        let validated = plugin_package::validate_manifest_in_dir(&plugin_dir, PluginTrust::Local)?;
        let manifest_sha256 = plugin_package::hash_file_sha256(&plugin_dir.join(MANIFEST_FILE))?;
        if manifest_sha256 != validated.manifest_sha256 {
            return Err(plugin_error("plugin_modified", "插件清单在安装校验期间发生变化。"));
        }
        let tree_sha256 = plugin_package::compute_tree_sha256(&plugin_dir)?;
        Ok(PreparedPackage {
            txn_id: txn_id.clone(),
            txn_dir: txn_dir.clone(),
            plugin_dir: plugin_dir.clone(),
            source_kind,
            package_sha256,
            validated,
            tree_sha256,
        })
    })();
    if result.is_err() {
        cleanup_dir_best_effort(&txn_dir);
    }
    result
}

fn existing_installed_version(roots: &PluginRoots, id: &str) -> Option<String> {
    if let Ok(state) = read_installed_state(roots) {
        if let Some(record) = state.plugins.get(id) {
            return Some(record.installed_version.clone());
        }
    }
    read_manifest_version(&roots.plugin_dir(id))
}

fn read_manifest_version(dir: &Path) -> Option<String> {
    let bytes = fs::read(dir.join(MANIFEST_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let version = value.get("version")?.as_str()?.trim();
    if version.is_empty() {
        Some("0.0.0".to_string())
    } else {
        Some(version.to_string())
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPackagePreview {
    pub source_kind: String,
    pub package_sha256: String,
    pub manifest_sha256: String,
    pub tree_sha256: String,
    pub id: String,
    pub name: String,
    pub version: String,
    pub schema_version: u32,
    pub description: String,
    pub author: String,
    pub homepage: String,
    pub license: String,
    pub ui_declared: String,
    pub capabilities: Vec<String>,
    pub actions: Vec<PluginAction>,
    pub trust: String,
    pub existing_version: Option<String>,
    pub existing_installed: bool,
    pub next_action: String,
    pub permission_diff: plugin_package::PermissionDiff,
    pub requires_consent: bool,
}

pub fn preview_plugin_package(roots: &PluginRoots, source: &str) -> Result<PluginPackagePreview, PluginError> {
    let _guard = lifecycle_guard();
    let prepared = prepare_package(roots, source)?;
    let result = (|| {
        let id = prepared.validated.manifest.id.clone();
        let target = roots.plugin_dir(&id);
        let state = read_installed_state(roots)?;
        let record = state.plugins.get(&id);
        let existing_installed = target.is_dir();
        let existing_version = record
            .map(|item| item.installed_version.clone())
            .or_else(|| read_manifest_version(&target));
        let old_validated = if existing_installed {
            plugin_package::validate_manifest_in_dir(&target, PluginTrust::Local).ok()
        } else {
            None
        };
        let permission_diff = if existing_installed {
            compute_permission_diff(
                old_validated.as_ref().map(|item| &item.manifest),
                &prepared.validated.manifest,
            )
        } else {
            plugin_package::PermissionDiff::default()
        };
        let incoming_version = prepared.validated.version_or_zero();
        let next_action = if !existing_installed {
            "install"
        } else if record.is_none() {
            "blocked"
        } else {
            match (
                Version::parse(existing_version.as_deref().unwrap_or("0.0.0")),
                Version::parse(incoming_version.trim()),
            ) {
                (Ok(existing), Ok(incoming)) if incoming > existing => "upgrade",
                (Ok(existing), Ok(incoming)) if incoming < existing => "downgrade",
                (Ok(_), Ok(_)) => "repair",
                _ => "blocked",
            }
        }
        .to_string();
        let manifest = &prepared.validated.manifest;
        Ok(PluginPackagePreview {
            source_kind: prepared.source_kind.clone(),
            package_sha256: prepared.package_sha256.clone(),
            manifest_sha256: prepared.validated.manifest_sha256.clone(),
            tree_sha256: prepared.tree_sha256.clone(),
            id,
            name: manifest.name.clone(),
            version: prepared.validated.version_or_zero(),
            schema_version: manifest.schema_version,
            description: manifest.description.clone(),
            author: manifest.author.clone(),
            homepage: manifest.homepage.clone(),
            license: manifest.license.clone(),
            ui_declared: manifest.ui.trim().to_string(),
            capabilities: manifest.capabilities.clone(),
            actions: manifest.actions.clone(),
            trust: PluginTrust::Local.as_str().to_string(),
            existing_version,
            existing_installed,
            next_action,
            requires_consent: permission_diff.requires_consent(),
            permission_diff,
        })
    })();
    prepared.cleanup();
    result
}

pub fn install_plugin_from_source(roots: &PluginRoots, source: &str) -> Result<InstalledRecord, PluginError> {
    install_plugin_from_source_with_id(roots, source).map(|(_, record)| record)
}

pub fn install_plugin_from_source_with_id(
    roots: &PluginRoots,
    source: &str,
) -> Result<(String, InstalledRecord), PluginError> {
    let _guard = lifecycle_guard();
    let prepared = match prepare_package(roots, source) {
        Ok(prepared) => prepared,
        Err(error) => {
            audit_result(
                roots,
                "install",
                "unknown",
                "denied",
                Some(error.code),
                None,
                |_| {},
            );
            return Err(error);
        }
    };
    let id = prepared.validated.manifest.id.clone();
    let version = prepared.validated.version_or_zero();
    let result = install_prepared(roots, prepared);
    match &result {
        Ok(record) => {
            audit_result(roots, "install", &id, "ok", None, Some(&record.installed_version), |event| {
                event.schema_version = Some(record.schema_version);
                event.source_kind = Some(record.source_kind.clone());
                event.package_sha256 = Some(record.package_sha256.clone());
                event.manifest_sha256 = Some(record.manifest_sha256.clone());
                event.tree_sha256 = Some(record.tree_sha256.clone());
            });
        }
        Err(error) => {
            audit_result(roots, "install", &id, "failed", Some(error.code), Some(&version), |_| {});
        }
    }
    result.map(|record| (id, record))
}

fn install_prepared(roots: &PluginRoots, prepared: PreparedPackage) -> Result<InstalledRecord, PluginError> {
    let id = prepared.validated.manifest.id.clone();
    let target = roots.plugin_dir(&id);
    if target.exists() {
        let existing = existing_installed_version(roots, &id).unwrap_or_else(|| "未知版本".to_string());
        let incoming = prepared.validated.version_or_zero();
        prepared.cleanup();
        return Err(plugin_error(
            "already_installed",
            format!("插件 {id} 已经安装（已装 {existing}，新包 {incoming}）；如需更新请使用升级。"),
        ));
    }
    if let Err(error) = fs::rename(&prepared.plugin_dir, &target) {
        prepared.cleanup();
        return Err(plugin_error("io_failed", format!("无法移动插件目录：{error}")));
    }
    let rollback_target = |roots: &PluginRoots, target: &Path, data_dir_created: bool| {
        cleanup_dir_best_effort(target);
        if data_dir_created {
            cleanup_dir_best_effort(&roots.plugin_data_dir(&id));
        }
    };
    // 回读校验：防止移动/拷贝期间文件变化。
    let verified = (|| -> Result<(), PluginError> {
        let validated = plugin_package::validate_manifest_in_dir(&target, PluginTrust::Local)?;
        if validated.manifest_sha256 != prepared.validated.manifest_sha256 {
            return Err(plugin_error("plugin_modified", "安装后 plugin.json 哈希校验失败。"));
        }
        let tree = plugin_package::compute_tree_sha256(&target)?;
        if tree != prepared.tree_sha256 {
            return Err(plugin_error("plugin_modified", "安装后插件目录树哈希校验失败。"));
        }
        Ok(())
    })();
    if let Err(error) = verified {
        rollback_target(roots, &target, false);
        prepared.cleanup();
        return Err(error);
    }
    let data_dir = roots.plugin_data_dir(&id);
    let data_dir_existed = data_dir.exists();
    if let Err(error) = fs::create_dir_all(&data_dir) {
        rollback_target(roots, &target, false);
        prepared.cleanup();
        return Err(plugin_error("io_failed", format!("无法创建插件数据目录：{error}")));
    }
    let now = now_secs();
    let record = InstalledRecord {
        installed_version: prepared.validated.version_or_zero(),
        schema_version: prepared.validated.manifest.schema_version,
        manifest_sha256: prepared.validated.manifest_sha256.clone(),
        tree_sha256: prepared.tree_sha256.clone(),
        package_sha256: prepared.package_sha256.clone(),
        source_kind: prepared.source_kind.clone(),
        trust: PluginTrust::Local.as_str().to_string(),
        installed_at: now,
        updated_at: now,
    };
    let mut state = match read_installed_state(roots) {
        Ok(state) => state,
        Err(error) => {
            rollback_target(roots, &target, !data_dir_existed);
            prepared.cleanup();
            return Err(error);
        }
    };
    state.plugins.insert(id.clone(), record.clone());
    if let Err(error) = write_installed_state(roots, &state) {
        rollback_target(roots, &target, !data_dir_existed);
        prepared.cleanup();
        return Err(error);
    }
    prepared.cleanup();
    Ok(record)
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeOptions {
    #[serde(default)]
    pub allow_downgrade: bool,
    #[serde(default)]
    pub repair: bool,
    #[serde(default)]
    pub accept_permission_changes: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeOutcome {
    pub id: String,
    pub record: InstalledRecord,
    pub previous_version: String,
    pub permission_diff: plugin_package::PermissionDiff,
}

pub fn upgrade_plugin_from_source(
    roots: &PluginRoots,
    source: &str,
    options: &UpgradeOptions,
) -> Result<UpgradeOutcome, PluginError> {
    let _guard = lifecycle_guard();
    let prepared = match prepare_package(roots, source) {
        Ok(prepared) => prepared,
        Err(error) => {
            audit_result(roots, "upgrade", "unknown", "denied", Some(error.code), None, |_| {});
            return Err(error);
        }
    };
    let id = prepared.validated.manifest.id.clone();
    let incoming_version = prepared.validated.version_or_zero();
    let result = upgrade_prepared(roots, prepared, options);
    match &result {
        Ok(outcome) => {
            audit_result(roots, "upgrade", &id, "ok", None, Some(&outcome.record.installed_version), |event| {
                event.from_version = Some(outcome.previous_version.clone());
                event.to_version = Some(outcome.record.installed_version.clone());
                event.schema_version = Some(outcome.record.schema_version);
                event.source_kind = Some(outcome.record.source_kind.clone());
                event.package_sha256 = Some(outcome.record.package_sha256.clone());
                event.manifest_sha256 = Some(outcome.record.manifest_sha256.clone());
                event.tree_sha256 = Some(outcome.record.tree_sha256.clone());
            });
        }
        Err(error) => {
            audit_result(roots, "upgrade", &id, "failed", Some(error.code), Some(&incoming_version), |_| {});
        }
    }
    result
}

fn upgrade_prepared(
    roots: &PluginRoots,
    prepared: PreparedPackage,
    options: &UpgradeOptions,
) -> Result<UpgradeOutcome, PluginError> {
    let id = prepared.validated.manifest.id.clone();
    let target = roots.plugin_dir(&id);
    let mut state = match read_installed_state(roots) {
        Ok(state) => state,
        Err(error) => {
            prepared.cleanup();
            return Err(error);
        }
    };
    let Some(old_record) = state.plugins.get(&id).cloned() else {
        prepared.cleanup();
        return Err(plugin_error("not_installed", format!("插件 {id} 未安装，无法升级。")));
    };
    if !target.is_dir() {
        prepared.cleanup();
        return Err(plugin_error(
            "not_installed",
            format!("插件 {id} 的安装目录缺失，请重新安装。"),
        ));
    }
    let existing_version = Version::parse(old_record.installed_version.trim())
        .unwrap_or_else(|_| Version::new(0, 0, 0));
    let incoming_version = Version::parse(prepared.validated.version_or_zero().trim())
        .map_err(|_| {
            prepared.cleanup();
            plugin_error("version_invalid", "升级包的 version 不是合法的 semver。")
        })?;
    if incoming_version < existing_version && !options.allow_downgrade {
        prepared.cleanup();
        return Err(plugin_error(
            "version_downgrade_denied",
            format!(
                "不能降级到旧版本（已装 {}，新包 {}）；如确需降级请显式确认。",
                old_record.installed_version,
                prepared.validated.version_or_zero()
            ),
        ));
    }
    if incoming_version == existing_version && !options.repair {
        prepared.cleanup();
        return Err(plugin_error(
            "repair_required",
            format!(
                "新包与已装版本相同（v{}）；同版本重装需要显式选择重新安装。",
                old_record.installed_version
            ),
        ));
    }
    let old_validated = plugin_package::validate_manifest_in_dir(&target, PluginTrust::Local).ok();
    let diff = compute_permission_diff(
        old_validated.as_ref().map(|item| &item.manifest),
        &prepared.validated.manifest,
    );
    if diff.requires_consent() && !options.accept_permission_changes {
        prepared.cleanup();
        return Err(plugin_error(
            "permission_consent_required",
            "新版本新增了权限或修改了动作命令/参数，需要重新确认后才能升级。",
        ));
    }
    let now = now_secs();
    let new_record = InstalledRecord {
        installed_version: prepared.validated.version_or_zero(),
        schema_version: prepared.validated.manifest.schema_version,
        manifest_sha256: prepared.validated.manifest_sha256.clone(),
        tree_sha256: prepared.tree_sha256.clone(),
        package_sha256: prepared.package_sha256.clone(),
        source_kind: prepared.source_kind.clone(),
        trust: PluginTrust::Local.as_str().to_string(),
        installed_at: old_record.installed_at,
        updated_at: now,
    };

    let backup_root = roots.plugins_root.join(BACKUP_DIR).join(&prepared.txn_id);
    let backup_plugin = backup_root.join(&id);
    if let Err(error) = fs::create_dir_all(&backup_root) {
        prepared.cleanup();
        return Err(plugin_error("io_failed", format!("无法创建升级备份目录：{error}")));
    }
    let journal = LifecycleJournal {
        txn_id: prepared.txn_id.clone(),
        id: id.clone(),
        phase: "swapping".to_string(),
        timestamp: now,
        old_record: Some(old_record.clone()),
        new_record: Some(new_record.clone()),
        delete_data: None,
    };
    if let Err(error) = write_journal(roots, &journal) {
        cleanup_dir_best_effort(&backup_root);
        prepared.cleanup();
        return Err(error);
    }
    if let Err(error) = fs::rename(&target, &backup_plugin) {
        clear_journal(roots);
        cleanup_dir_best_effort(&backup_root);
        prepared.cleanup();
        return Err(plugin_error("io_failed", format!("无法备份旧版本插件：{error}")));
    }
    if let Err(error) = fs::rename(&prepared.plugin_dir, &target) {
        // 回滚：把旧目录放回去。
        let _ = fs::rename(&backup_plugin, &target);
        clear_journal(roots);
        cleanup_dir_best_effort(&backup_root);
        prepared.cleanup();
        return Err(plugin_error("io_failed", format!("无法替换为新版本插件：{error}")));
    }
    // 回读验证新目录
    let verify_result = (|| -> Result<(), PluginError> {
        let validated = plugin_package::validate_manifest_in_dir(&target, PluginTrust::Local)?;
        if validated.manifest_sha256 != new_record.manifest_sha256 {
            return Err(plugin_error("plugin_modified", "升级后 plugin.json 哈希校验失败。"));
        }
        let tree = plugin_package::compute_tree_sha256(&target)?;
        if tree != new_record.tree_sha256 {
            return Err(plugin_error("plugin_modified", "升级后插件目录树哈希校验失败。"));
        }
        Ok(())
    })();
    if let Err(error) = verify_result {
        rollback_swap(roots, &target, &backup_plugin, &id, Some(&old_record), &state, Some(&new_record));
        clear_journal(roots);
        cleanup_dir_best_effort(&backup_root);
        prepared.cleanup();
        return Err(error);
    }
    state.plugins.insert(id.clone(), new_record.clone());
    if let Err(error) = write_installed_state(roots, &state) {
        // 状态写失败：恢复旧目录与旧记录。
        state.plugins.insert(id.clone(), old_record.clone());
        let _ = write_installed_state(roots, &state);
        rollback_swap(roots, &target, &backup_plugin, &id, Some(&old_record), &state, Some(&new_record));
        clear_journal(roots);
        cleanup_dir_best_effort(&backup_root);
        prepared.cleanup();
        return Err(error);
    }
    clear_journal(roots);
    cleanup_dir_best_effort(&backup_root);
    prepared.cleanup();
    let _ = fs::create_dir_all(roots.plugin_data_dir(&id));
    Ok(UpgradeOutcome {
        id,
        record: new_record,
        previous_version: old_record.installed_version,
        permission_diff: diff,
    })
}

fn rollback_swap(
    roots: &PluginRoots,
    target: &Path,
    backup_plugin: &Path,
    id: &str,
    old_record: Option<&InstalledRecord>,
    state: &InstalledState,
    new_record: Option<&InstalledRecord>,
) {
    if target.exists() {
        cleanup_dir_best_effort(target);
    }
    if backup_plugin.exists() {
        let _ = fs::rename(backup_plugin, target);
    }
    let mut restored = state.clone();
    match old_record {
        Some(record) => {
            restored.plugins.insert(id.to_string(), record.clone());
        }
        None => {
            restored.plugins.remove(id);
        }
    }
    if let Some(new_record) = new_record {
        let current = restored.plugins.get(id);
        if current.map(|item| item.tree_sha256 != new_record.tree_sha256).unwrap_or(false) {
            // 已由 old_record 覆盖，这里只是说明分支不会发生。
        }
    }
    let _ = write_installed_state(roots, &restored);
}

pub fn remove_plugin_by_id(
    roots: &PluginRoots,
    id: &str,
    delete_data: bool,
) -> Result<(), PluginError> {
    let _guard = lifecycle_guard();
    let result = remove_plugin_inner(roots, id, delete_data);
    match &result {
        Ok(()) => audit_result(roots, "uninstall", id, "ok", None, None, |_| {}),
        Err(error) => audit_result(roots, "uninstall", id, "failed", Some(error.code), None, |_| {}),
    }
    result
}

fn remove_plugin_inner(roots: &PluginRoots, id: &str, delete_data: bool) -> Result<(), PluginError> {
    if !plugin_package::valid_plugin_id(id) {
        return Err(plugin_error("manifest_invalid", "插件 id 无效。"));
    }
    roots.ensure_layout()?;
    if roots
        .preset_plugin_dir(id)
        .map(|path| path.is_dir())
        .unwrap_or(false)
    {
        // 预置插件随包只读分发：任何情况下不可卸载，也不删除 plugin-data 或清理记录。
        return Err(plugin_error("plugin_locked", "预置插件随应用分发，不可卸载。"));
    }
    let mut state = read_installed_state(roots)?;
    let target = roots.plugin_dir(id);
    let preset_exists = roots
        .preset_plugin_dir(id)
        .map(|path| path.is_dir())
        .unwrap_or(false);
    if !target.exists() {
        // 幂等清理：用户目录已不存在但还有状态/数据残留时允许清理。
        if state.plugins.remove(id).is_some() {
            write_installed_state(roots, &state)?;
        }
        if delete_data {
            let data_dir = roots.plugin_data_dir(id);
            if data_dir.exists() {
                fs::remove_dir_all(&data_dir).map_err(|error| {
                    plugin_error("io_failed", format!("无法删除插件数据目录：{error}"))
                })?;
            }
        }
        if preset_exists && !state.plugins.contains_key(id) {
            // 只有预置目录存在：明确告诉前端不可卸载。
            // 注：如果刚清理过残留 record，则仍返回 locked，避免用户误以为预置插件可删。
            return Err(plugin_error("plugin_locked", "预置插件不可卸载。"));
        }
        return Ok(());
    }
    let canonical_root = roots
        .plugins_root
        .canonicalize()
        .map_err(|error| plugin_error("io_failed", format!("无法读取插件目录：{error}")))?;
    let canonical_target = target
        .canonicalize()
        .map_err(|error| plugin_error("io_failed", format!("无法读取插件目录：{error}")))?;
    if canonical_target.parent() != Some(canonical_root.as_path()) {
        return Err(plugin_error("package_unsafe_path", "拒绝删除插件目录之外的路径。"));
    }
    let txn_id = next_txn_id();
    let backup_root = roots.plugins_root.join(BACKUP_DIR).join(&txn_id);
    let backup_plugin = backup_root.join(id);
    fs::create_dir_all(&backup_root)
        .map_err(|error| plugin_error("io_failed", format!("无法创建卸载备份目录：{error}")))?;
    let journal = LifecycleJournal {
        txn_id: txn_id.clone(),
        id: id.to_string(),
        phase: "removing".to_string(),
        timestamp: now_secs(),
        old_record: state.plugins.get(id).cloned(),
        new_record: None,
        delete_data: Some(delete_data),
    };
    if let Err(error) = write_journal(roots, &journal) {
        cleanup_dir_best_effort(&backup_root);
        return Err(error);
    }
    if let Err(error) = fs::rename(&canonical_target, &backup_plugin) {
        clear_journal(roots);
        cleanup_dir_best_effort(&backup_root);
        return Err(plugin_error("io_failed", format!("无法移除插件目录：{error}")));
    }
    let previous_record = state.plugins.remove(id);
    if let Err(error) = write_installed_state(roots, &state) {
        // 回滚目录与状态
        let _ = fs::rename(&backup_plugin, &target);
        if let Some(record) = previous_record {
            state.plugins.insert(id.to_string(), record);
        }
        clear_journal(roots);
        cleanup_dir_best_effort(&backup_root);
        return Err(error);
    }
    if delete_data {
        let data_dir = roots.plugin_data_dir(id);
        if data_dir.exists() {
            if let Err(error) = fs::remove_dir_all(&data_dir) {
                // 目录卸载已经提交，保留错误提示；清理事务日志避免卡死启动恢复。
                clear_journal(roots);
                cleanup_dir_best_effort(&backup_root);
                return Err(plugin_error(
                    "io_failed",
                    format!("插件已卸载，但插件数据目录删除失败：{error}"),
                ));
            }
        }
    }
    clear_journal(roots);
    cleanup_dir_best_effort(&backup_root);
    Ok(())
}

// ---------------------------------------------------------------------------
// 启动恢复
// ---------------------------------------------------------------------------

pub const MIGRATED_BACKUP_DIR: &str = ".migrated-backup";

/// 官方退役 / 不随包分发的历史目录：即使预置目录不提供同名项，也移出用户插件根避免「未登记/缺失」死卡。
/// relationship 已被邀请制 relation 取代；billiards 与 hello-world 遵循 Item #138 不进正式分发。
pub const RETIRED_USER_PLUGIN_IDS: &[&str] = &["relationship", "billiards", "hello-world"];

#[derive(Clone, Debug, Default)]
pub struct MigrationSummary {
    pub migrated: Vec<String>,
    pub warnings: Vec<String>,
    pub migrated_billiards: bool,
    pub migrated_relationship: bool,
}

/// 预置目录是否以合法 Preset v2 清单提供该官方 id。
pub fn preset_provides_id(roots: &PluginRoots, id: &str) -> bool {
    let Some(preset_root) = roots.preset_root.as_ref() else {
        return false;
    };
    let dir = preset_root.join(id);
    let Ok(metadata) = fs::symlink_metadata(&dir) else {
        return false;
    };
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || plugin_package::is_reparse_or_symlink(&metadata)
        || !dir.join(MANIFEST_FILE).is_file()
    {
        return false;
    }
    plugin_package::validate_manifest_in_dir(&dir, PluginTrust::Preset)
        .map(|validated| validated.manifest.id == id)
        .unwrap_or(false)
}

fn is_reserved_official_id(id: &str) -> bool {
    plugin_package::RESERVED_PLUGIN_IDS.iter().any(|reserved| *reserved == id)
}

fn should_migrate_user_id(roots: &PluginRoots, id: &str) -> bool {
    if RETIRED_USER_PLUGIN_IDS.contains(&id) {
        return true;
    }
    // 只有官方保留 ID 且已被预置目录覆盖时才迁移；普通第三方插件目录一律不动。
    is_reserved_official_id(id) && preset_provides_id(roots, id)
}

struct MovedOfficialDir {
    id: String,
    src: PathBuf,
    dst: PathBuf,
    reason_kind: &'static str,
    preset_covered: bool,
}

fn audit_official_migration(
    roots: &PluginRoots,
    id: &str,
    outcome: &str,
    trust: Option<&str>,
    error_code: Option<&str>,
    reason: &str,
) {
    append_audit(
        roots,
        &PluginAuditEvent {
            ts: now_secs(),
            event: "migrate".to_string(),
            outcome: Some(outcome.to_string()),
            id: Some(id.to_string()),
            trust: trust.map(str::to_string),
            error_code: error_code.map(str::to_string),
            reason: Some(reason.to_string()),
            ..Default::default()
        },
    );
}

/// 无锁内部实现：调用方必须已持有 `lifecycle_guard()`。
/// 顺序：先原子 rename 目录到 `.migrated-backup/<id>-<ts>`，再原子写 `installed.json`；
/// 状态写入失败时回滚目录，绝不清空或部分覆盖 `installed.json`，绝不触碰 `plugin-data`。
fn migrate_official_user_plugins_inner(roots: &PluginRoots) -> Result<MigrationSummary, PluginError> {
    let mut summary = MigrationSummary::default();
    let mut candidate_ids: Vec<&'static str> = Vec::new();
    for id in plugin_package::RESERVED_PLUGIN_IDS {
        candidate_ids.push(id);
    }
    for id in RETIRED_USER_PLUGIN_IDS {
        if !candidate_ids.contains(id) {
            candidate_ids.push(id);
        }
    }
    candidate_ids.sort_unstable();
    candidate_ids.dedup();

    let mut move_dirs: Vec<(String, PathBuf)> = Vec::new();
    let mut unsafe_skipped: Vec<(String, &'static str)> = Vec::new();
    let mut eligible_ids: Vec<String> = Vec::new();
    for id in candidate_ids {
        if !should_migrate_user_id(roots, id) {
            continue;
        }
        eligible_ids.push(id.to_string());
        let src = roots.plugin_dir(id);
        match fs::symlink_metadata(&src) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink()
                    || plugin_package::is_reparse_or_symlink(&metadata)
                {
                    unsafe_skipped.push((id.to_string(), "reparse-or-symlink-skipped"));
                } else if metadata.is_dir() {
                    move_dirs.push((id.to_string(), src));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => unsafe_skipped.push((id.to_string(), "metadata-unreadable-skipped")),
        }
    }

    if move_dirs.is_empty() {
        // 没有目录要移动时，仅当存在「预置已覆盖 / 官方退役」且本地目录已不存在的孤立登记记录才清理状态。
        let has_orphan_state = {
            let state = match read_installed_state(roots) {
                Ok(state) => state,
                Err(error) => {
                    summary.warnings.push(format!(
                        "插件登记状态读取失败，跳过官方旧目录清理：{}",
                        error.user_message()
                    ));
                    return Ok(summary);
                }
            };
            eligible_ids.iter().any(|id| {
                is_reserved_official_id(id) && state.plugins.contains_key(id.as_str())
            })
        };
        if !has_orphan_state {
            return Ok(summary);
        }
    }

    // 在动任何目录之前先完整读取 installed.json；损坏时直接失败返回，不做任何文件搬移。
    let state = read_installed_state(roots)?;

    let mut moved: Vec<MovedOfficialDir> = Vec::new();
    if !move_dirs.is_empty() {
        let backup_root = roots.plugins_root.join(MIGRATED_BACKUP_DIR);
        if let Err(error) = fs::create_dir_all(&backup_root) {
            for (id, _) in &move_dirs {
                summary.warnings.push(format!(
                    "官方旧插件目录 {id} 备份目录创建失败，已保留原目录：{error}"
                ));
                audit_official_migration(
                    roots,
                    id,
                    "failed",
                    Some("local"),
                    Some("io_failed"),
                    "create-migrated-backup-dir-failed",
                );
            }
            return Ok(summary);
        }
        for (id, src) in move_dirs {
            let timestamp = now_secs();
            let mut name = format!("{id}-{timestamp}");
            let mut suffix = 1usize;
            while backup_root.join(&name).symlink_metadata().is_ok() {
                name = format!("{id}-{timestamp}-{suffix}");
                suffix += 1;
            }
            let dst = backup_root.join(&name);
            match fs::rename(&src, &dst) {
                Ok(()) => {
                    let preset_covered = preset_provides_id(roots, &id);
                    let reason_kind: &'static str = if preset_covered {
                        "preset-authoritative"
                    } else {
                        "retired-official"
                    };
                    let meta = serde_json::json!({
                        "pluginId": id,
                        "migratedFrom": format!("plugins/{id}"),
                        "reason": reason_kind,
                        "migratedAtUnix": timestamp,
                        "pluginDataPolicy": "preserved-in-place-no-delete",
                        "note": if id == "relationship" {
                            "已由 relation 取代；plugin-data/relationship 原样保留，因数据模型不同未合并到 plugin-data/relation"
                        } else if id == "billiards" {
                            "Item #138 不随包分发插件卡；台球宿主窗口 open_billiards_window 与既有 plugin:billiards 固定卡仍由宿主提供"
                        } else {
                            "本地残留目录已无损备份，权威预置插件生效"
                        },
                    });
                    if let Ok(bytes) = serde_json::to_vec_pretty(&meta) {
                        let _ = fs::write(dst.join(".maltese-migration.json"), bytes);
                    }
                    moved.push(MovedOfficialDir {
                        id,
                        src,
                        dst,
                        reason_kind,
                        preset_covered,
                    });
                }
                Err(error) => {
                    summary.warnings.push(format!(
                        "官方旧插件目录 {id} 迁移备份失败（文件可能被占用），已保留原目录并优先使用预置：{error}"
                    ));
                    audit_official_migration(
                        roots,
                        &id,
                        "failed",
                        Some("local"),
                        Some("io_failed"),
                        "rename-to-migrated-backup-failed",
                    );
                }
            }
        }
    }

    let mut next_state = state.clone();
    for entry in &moved {
        next_state.plugins.remove(&entry.id);
    }
    // 预置覆盖或官方退役的保留 ID 若本地目录本来就不存在，清理孤立登记记录，避免误报「文件缺失」篡改。
    for id in &eligible_ids {
        if !is_reserved_official_id(id) {
            continue;
        }
        if matches!(fs::symlink_metadata(roots.plugin_dir(id)), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        {
            next_state.plugins.remove(id.as_str());
        }
    }

    let state_changed = next_state.plugins != state.plugins;
    if state_changed {
        if let Err(error) = write_installed_state(roots, &next_state) {
            // 原子写失败说明原 installed.json 未被替换：尽力把已移动的目录原样搬回，保持现场一致。
            let mut rollback_failed = Vec::new();
            for entry in moved.iter().rev() {
                let _ = fs::remove_file(entry.dst.join(".maltese-migration.json"));
                if let Err(rb_error) = fs::rename(&entry.dst, &entry.src) {
                    rollback_failed.push(format!("{}({rb_error})", entry.id));
                }
            }
            for entry in &moved {
                audit_official_migration(
                    roots,
                    &entry.id,
                    "failed",
                    Some("local"),
                    Some(error.code),
                    if rollback_failed.is_empty() {
                        "state-write-failed-rolled-back"
                    } else {
                        "state-write-failed-rollback-incomplete-kept-backup"
                    },
                );
            }
            summary.warnings.push(format!(
                "更新插件登记失败，已回滚官方目录迁移（原目录内容未删除）：{}",
                error.user_message()
            ));
            if !rollback_failed.is_empty() {
                summary.warnings.push(format!(
                    "部分目录回滚未完成，原目录完整保留在 .migrated-backup 中：{}",
                    rollback_failed.join(",")
                ));
            }
            return Ok(summary);
        }
    }
    for (id, code) in unsafe_skipped {
        summary.warnings.push(format!(
            "目录 {id} 为链接/重解析点或不可读项，已跳过移动且不会覆盖预置插件。"
        ));
        audit_official_migration(
            roots,
            &id,
            "failed",
            Some("local"),
            Some("package_unsafe_path"),
            code,
        );
    }

    for entry in &moved {
        summary.migrated.push(entry.id.clone());
        if entry.id == "billiards" {
            summary.migrated_billiards = true;
        }
        if entry.id == "relationship" {
            summary.migrated_relationship = true;
        }
        let backup_name = entry
            .dst
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        audit_official_migration(
            roots,
            &entry.id,
            "ok",
            Some(if entry.preset_covered { "preset" } else { "local" }),
            None,
            &format!(
                "{};backup={MIGRATED_BACKUP_DIR}/{backup_name};pluginData=preserved-in-place",
                entry.reason_kind
            ),
        );
    }
    if summary.migrated_relationship {
        summary.warnings.push(
            "旧版 relationship 本地目录已移入备份（未删除）；plugin-data/relationship 与 relation 数据格式不同，已原样保留未合并。"
                .to_string(),
        );
    }
    if summary.migrated_billiards {
        summary.warnings.push(
            "桌面图标台球（billiards）旧本地目录已无损移入备份（未删除），不再显示为未登记插件卡；台球本体窗口与既有固定卡片仍可直接使用。"
                .to_string(),
        );
    }
    Ok(summary)
}

/// 独立调用入口（自带生命周期锁）：供测试或按需 reconcile 调用。
pub fn migrate_official_user_plugins(roots: &PluginRoots) -> Result<MigrationSummary, PluginError> {
    let _guard = lifecycle_guard();
    roots.ensure_layout()?;
    migrate_official_user_plugins_inner(roots)
}

/// 列表拉取前的轻量幂等 reconcile：保证前端读到列表前旧目录已让位于预置；
/// 失败只返回告警字符串，不阻断预置插件展示，也不破坏 `installed.json`。
pub fn reconcile_official_user_plugins_for_listing(roots: &PluginRoots) -> Vec<String> {
    let _guard = lifecycle_guard();
    if let Err(error) = roots.ensure_layout() {
        return vec![format!("插件目录初始化暂缓：{}", error.user_message())];
    }
    match migrate_official_user_plugins_inner(roots) {
        Ok(summary) => summary.warnings,
        Err(error) => vec![format!(
            "官方旧插件目录迁移暂缓（已保留原目录，预置插件照常优先）：{}",
            error.user_message()
        )],
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileReport {
    pub recovered: Vec<String>,
    pub cleaned_staging: usize,
    pub cleaned_backups: usize,
    pub tampered: Vec<String>,
    pub migrated: Vec<String>,
    pub migration_warnings: Vec<String>,
}

pub fn reconcile_plugin_state(roots: &PluginRoots) -> Result<ReconcileReport, PluginError> {
    let _guard = lifecycle_guard();
    let mut report = ReconcileReport::default();
    roots.ensure_layout()?;
    let journal = read_journal(roots);
    match journal {
        Ok(Some(journal)) => {
            recover_journal(roots, &journal, &mut report)?;
            clear_journal(roots);
            let _ = fs::remove_file(roots.journal_path());
        }
        Ok(None) => {}
        Err(_) => {
            clear_journal(roots);
            report.recovered.push("corrupt-journal-removed".to_string());
            audit_lifecycle(roots, "recovery", "unknown", "recovered", Some("io_failed"));
        }
    }
    let (staging, backups) = cleanup_stale_workspaces(roots, STALE_WORKSPACE_AGE);
    report.cleaned_staging = staging;
    report.cleaned_backups = backups;
    if !report.recovered.is_empty() || staging > 0 || backups > 0 {
        let mut event = PluginAuditEvent {
            ts: now_secs(),
            event: "recovery".to_string(),
            outcome: Some("ok".to_string()),
            reason: Some(format!(
                "recovered={};cleaned_staging={staging};cleaned_backups={backups}",
                report.recovered.join(",")
            )),
            ..Default::default()
        };
        if event.ts == 0 {
            event.ts = now_secs();
        }
        append_audit(roots, &event);
    }
    match migrate_official_user_plugins_inner(roots) {
        Ok(summary) => {
            report.migrated = summary.migrated;
            report.migration_warnings = summary.warnings;
        }
        Err(error) => {
            report.migration_warnings.push(format!(
                "官方旧插件目录迁移未完成，已保留原目录与 installed.json：{}",
                error.user_message()
            ));
            audit_official_migration(
                roots,
                "official-plugins",
                "failed",
                None,
                Some(error.code),
                "migration-aborted-before-dir-change",
            );
        }
    }
    Ok(report)
}

fn recover_journal(roots: &PluginRoots, journal: &LifecycleJournal, report: &mut ReconcileReport) -> Result<(), PluginError> {
    let id = journal.id.as_str();
    if !plugin_package::valid_plugin_id(id) {
        report.recovered.push("invalid-journal-id".to_string());
        return Ok(());
    }
    let target = roots.plugin_dir(id);
    let backup_root = roots.plugins_root.join(BACKUP_DIR).join(&journal.txn_id);
    let backup_plugin = backup_root.join(id);
    let mut state = read_installed_state(roots)?;
    match journal.phase.as_str() {
        "swapping" => {
            let new_matches = |state: &InstalledState, target: &Path| -> bool {
                let Some(new_record) = journal.new_record.as_ref() else {
                    return false;
                };
                let record_matches = state
                    .plugins
                    .get(id)
                    .map(|record| record.tree_sha256 == new_record.tree_sha256)
                    .unwrap_or(false);
                if !record_matches || !target.is_dir() {
                    return false;
                }
                plugin_package::compute_tree_sha256(target)
                    .map(|tree| tree == new_record.tree_sha256)
                    .unwrap_or(false)
            };
            if new_matches(&state, &target) {
                // 新版本已写入并验证完成，只差清理备份/日志。
                if backup_plugin.exists() {
                    cleanup_dir_best_effort(&backup_root);
                }
                report.recovered.push(format!("completed-upgrade:{id}"));
                audit_lifecycle(roots, "recovery", id, "ok", None);
                return Ok(());
            }
            if backup_plugin.exists() {
                if target.exists() {
                    cleanup_dir_best_effort(&target);
                }
                fs::rename(&backup_plugin, &target).map_err(|error| {
                    plugin_error("io_failed", format!("启动恢复旧版本失败：{error}"))
                })?;
                match journal.old_record.as_ref() {
                    Some(old_record) => {
                        state.plugins.insert(id.to_string(), old_record.clone());
                    }
                    None => {
                        state.plugins.remove(id);
                    }
                }
                let _ = write_installed_state(roots, &state);
                cleanup_dir_best_effort(&backup_root);
                report.recovered.push(format!("rolled-back-upgrade:{id}"));
                audit_lifecycle(roots, "recovery", id, "rolled_back", None);
                return Ok(());
            }
            if target.exists() {
                // 没有备份且目标存在：尽量让 installed.json 与磁盘一致。
                if let Some(new_record) = journal.new_record.as_ref() {
                    let tree = plugin_package::compute_tree_sha256(&target).ok();
                    if tree.as_deref() == Some(new_record.tree_sha256.as_str()) {
                        state.plugins.insert(id.to_string(), new_record.clone());
                        let _ = write_installed_state(roots, &state);
                        report.recovered.push(format!("finalized-upgrade:{id}"));
                        audit_lifecycle(roots, "recovery", id, "ok", None);
                        return Ok(());
                    }
                }
                if let Some(old_record) = journal.old_record.as_ref() {
                    let tree = plugin_package::compute_tree_sha256(&target).ok();
                    if tree.as_deref() == Some(old_record.tree_sha256.as_str()) {
                        state.plugins.insert(id.to_string(), old_record.clone());
                        let _ = write_installed_state(roots, &state);
                    }
                }
                report.recovered.push(format!("inspected-upgrade:{id}"));
                audit_lifecycle(roots, "recovery", id, "inspected", None);
            } else {
                report.recovered.push(format!("empty-upgrade-txn:{id}"));
            }
        }
        "removing" => {
            if backup_plugin.exists() {
                cleanup_dir_best_effort(&backup_root);
            }
            if state.plugins.remove(id).is_some() {
                let _ = write_installed_state(roots, &state);
            }
            if journal.delete_data.unwrap_or(true) {
                cleanup_dir_best_effort(&roots.plugin_data_dir(id));
            }
            report.recovered.push(format!("completed-remove:{id}"));
            audit_lifecycle(roots, "recovery", id, "ok", None);
        }
        other => {
            report.recovered.push(format!("unknown-phase:{other}"));
        }
    }
    Ok(())
}

/// 清理超过 `max_age` 的 `.staging/*` 与 `.backup/*`；测试可传 0 验证清理。
pub fn cleanup_stale_workspaces(roots: &PluginRoots, max_age: Duration) -> (usize, usize) {
    fn clean(root: &Path, max_age: Duration) -> usize {
        let now = SystemTime::now();
        let mut cleaned = 0usize;
        let Ok(entries) = fs::read_dir(root) else {
            return 0;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let age = fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .unwrap_or_default();
            if age >= max_age && fs::remove_dir_all(&path).is_ok() {
                cleaned += 1;
            }
        }
        cleaned
    }
    let cleaned_staging = clean(&roots.plugins_root.join(STAGING_DIR), max_age);
    let cleaned_backups = clean(&roots.plugins_root.join(BACKUP_DIR), max_age);
    (cleaned_staging, cleaned_backups)
}

// ---------------------------------------------------------------------------
// 完整性
// ---------------------------------------------------------------------------

pub fn verify_installed_integrity(roots: &PluginRoots, id: &str, record: &InstalledRecord) -> plugin_package::PluginIntegrity {
    let target = roots.plugin_dir(id);
    if !target.is_dir() {
        return plugin_package::PluginIntegrity::Missing;
    }
    if !target.join(MANIFEST_FILE).is_file() {
        return plugin_package::PluginIntegrity::Modified;
    }
    let manifest_sha = match plugin_package::hash_file_sha256(&target.join(MANIFEST_FILE)) {
        Ok(value) => value,
        Err(_) => return plugin_package::PluginIntegrity::Modified,
    };
    if manifest_sha != record.manifest_sha256 {
        return plugin_package::PluginIntegrity::Modified;
    }
    let tree_sha = match plugin_package::compute_tree_sha256(&target) {
        Ok(value) => value,
        Err(error) if error.code == "package_unsupported_entry" => return plugin_package::PluginIntegrity::Modified,
        Err(_) => return plugin_package::PluginIntegrity::Modified,
    };
    if tree_sha != record.tree_sha256 {
        return plugin_package::PluginIntegrity::Modified;
    }
    plugin_package::PluginIntegrity::Ok
}

pub fn plugin_data_size(roots: &PluginRoots, id: &str) -> u64 {
    fn dir_size(path: &Path) -> u64 {
        let Ok(entries) = fs::read_dir(path) else {
            return 0;
        };
        entries
            .flatten()
            .map(|entry| {
                let path = entry.path();
                let Ok(metadata) = fs::symlink_metadata(&path) else {
                    return 0;
                };
                if metadata.is_dir() {
                    dir_size(&path)
                } else if metadata.is_file() {
                    metadata.len()
                } else {
                    0
                }
            })
            .sum()
    }
    dir_size(&roots.plugin_data_dir(id))
}

pub fn cleanup_plugin_workspace_after_test(roots: &PluginRoots) {
    cleanup_dir_best_effort(&roots.data_root);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_roots(name: &str) -> PluginRoots {
        let dir = std::env::temp_dir().join(format!(
            "maltese-plugin-store-test-{name}-{}-{}",
            std::process::id(),
            TEST_COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let roots = PluginRoots::from_data_root(&dir.join("data"), Some(dir.join("preset")));
        roots.ensure_layout().unwrap();
        roots
    }

    fn write_manifest(dir: &Path, manifest: serde_json::Value) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(MANIFEST_FILE), serde_json::to_vec_pretty(&manifest).unwrap()).unwrap();
    }

    fn v1_manifest(id: &str, version: &str, actions: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "name": format!("Plugin {id}"),
            "version": version,
            "capabilities": ["process"],
            "ui": "index.html",
            "actions": actions
        })
    }

    fn action(id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "label": "Run",
            "command": "powershell.exe",
            "args": ["-NoProfile", "-File", "${pluginDir}\\run.ps1"]
        })
    }

    fn folder_plugin(root: &Path, manifest: serde_json::Value, extra_files: &[(&str, &str)]) -> PathBuf {
        fs::create_dir_all(root).unwrap();
        write_manifest(root, manifest);
        for (path, content) in extra_files {
            let target = root.join(path);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(target, content).unwrap();
        }
        root.to_path_buf()
    }

    fn build_zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let cursor = Cursor::new(Vec::new());
        let mut writer = ZipWriter::new(cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        for (name, content) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(content).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) -> PathBuf {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, build_zip_bytes(entries)).unwrap();
        path.to_path_buf()
    }

    #[test]
    fn number_conversion_and_audit_day_format() {
        assert_eq!(audit_day_string(0), "19700101");
        assert_eq!(audit_day_string(1_700_000_000), "20231114");
        assert_eq!(audit_path_for_day(1_700_000_000), "audit-20231114.jsonl");
        assert_eq!(audit_day_string(now_secs()).len(), 8);
    }

    #[test]
    fn install_folder_creates_record_data_dir_and_clean_staging() {
        let roots = temp_roots("install-folder");
        let source_root = roots.data_root.join("source-plugin");
        let source = folder_plugin(
            &source_root,
            v1_manifest("demo-plugin", "1.0.0", serde_json::json!([action("run")])),
            &[("index.html", "<h1>hi</h1>"), ("run.ps1", "Write-Host hi")],
        );
        let record = install_plugin_from_source(&roots, &source.to_string_lossy()).unwrap();
        assert_eq!(record.installed_version, "1.0.0");
        assert_eq!(record.schema_version, 1);
        assert_eq!(record.source_kind, "folder");
        assert_eq!(record.trust, "local");
        assert!(roots.plugin_dir("demo-plugin").join("index.html").is_file());
        assert!(roots.plugin_data_dir("demo-plugin").is_dir());
        assert!(!roots.plugins_root.join(STAGING_DIR).join(&record.tree_sha256).exists());
        assert_eq!(fs::read_dir(roots.plugins_root.join(STAGING_DIR)).unwrap().count(), 0);
        let state = read_installed_state(&roots).unwrap();
        assert_eq!(state.plugins.len(), 1);
        // 审计：有 install，无完整路径/参数原文
        let audit = fs::read_to_string(roots.audit_root.join(audit_path_for_day(now_secs()))).unwrap();
        assert!(audit.contains("\"event\":\"install\""));
        assert!(audit.contains("\"outcome\":\"ok\""));
        assert!(!audit.contains("source-plugin"));
        assert!(!audit.contains("Write-Host"));
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn install_zip_supports_root_and_single_top_folder_layouts() {
        let roots = temp_roots("install-zip");
        let dir = roots.data_root.join("zips");
        let flat = write_zip(
            &dir.join("flat.zip"),
            &[
                ("plugin.json", br#"{"id":"flat-plugin","name":"Flat","version":"1.0.0"}"#),
                ("index.html", b"<h1>flat</h1>"),
            ],
        );
        let record = install_plugin_from_source(&roots, &flat.to_string_lossy()).unwrap();
        assert_eq!(record.installed_version, "1.0.0");
        assert_eq!(record.source_kind, "zip");
        assert_eq!(record.package_sha256.len(), 64);
        assert!(roots.plugin_dir("flat-plugin").join("index.html").is_file());

        let wrapped = write_zip(
            &dir.join("wrapped.zip"),
            &[
                ("wrapped/plugin.json", br#"{"id":"wrapped-plugin","name":"Wrapped","version":"0.2.0","ui":"index.html"}"#),
                ("wrapped/index.html", b"<h1>wrapped</h1>"),
                ("wrapped/pages/a.html", b"a"),
            ],
        );
        let record = install_plugin_from_source(&roots, &wrapped.to_string_lossy()).unwrap();
        assert!(roots.plugin_dir("wrapped-plugin").join("pages").join("a.html").is_file());
        assert!(!roots.plugin_dir("wrapped-plugin").join("wrapped").exists());
        assert_eq!(record.installed_version, "0.2.0");
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn zip_path_traversal_and_layout_anomalies_are_rejected_without_residue() {
        let roots = temp_roots("zip-unsafe");
        let dir = roots.data_root.join("zips");
        let cases: Vec<(&str, Vec<(&str, &[u8])>, &str)> = vec![
            (
                "slip.zip",
                vec![
                    ("plugin.json", br#"{"id":"slip","name":"Slip","version":"1.0.0"}"#),
                    ("../evil.txt", b"evil"),
                ],
                "package_unsafe_path",
            ),
            (
                "abs.zip",
                vec![
                    ("plugin.json", br#"{"id":"abs","name":"Abs","version":"1.0.0"}"#),
                    ("C:/evil.txt", b"evil"),
                ],
                "package_unsafe_path",
            ),
            (
                "ads.zip",
                vec![
                    ("plugin.json", br#"{"id":"ads","name":"Ads","version":"1.0.0"}"#),
                    ("file.txt:ads", b"evil"),
                ],
                "package_unsafe_path",
            ),
            (
                "reserved.zip",
                vec![
                    ("plugin.json", br#"{"id":"reserved-name","name":"R","version":"1.0.0"}"#),
                    ("CON.txt", b"evil"),
                ],
                "package_unsafe_path",
            ),
            (
                "dup.zip",
                vec![
                    ("plugin.json", br#"{"id":"dupcase","name":"D","version":"1.0.0"}"#),
                    ("File.txt", b"a"),
                    ("file.txt", b"b"),
                ],
                "package_unsafe_path",
            ),
            (
                "multi-root.zip",
                vec![
                    ("a/plugin.json", br#"{"id":"multi","name":"M","version":"1.0.0"}"#),
                    ("b/index.html", b"x"),
                ],
                "package_layout_invalid",
            ),
            (
                "scatter.zip",
                vec![
                    ("a/plugin.json", br#"{"id":"scatter","name":"S","version":"1.0.0"}"#),
                    ("readme.txt", b"x"),
                ],
                "package_layout_invalid",
            ),
            (
                "no-manifest.zip",
                vec![("a/index.html", b"x")],
                "package_layout_invalid",
            ),
        ];
        for (name, entries, expected_code) in cases {
            let zip = write_zip(&dir.join(name), &entries);
            let error = install_plugin_from_source(&roots, &zip.to_string_lossy()).unwrap_err();
            assert_eq!(error.code, expected_code, "zip={name} error={error}");
            assert_eq!(fs::read_dir(roots.plugins_root.join(STAGING_DIR)).unwrap().count(), 0, "staging residue for {name}");
            assert_eq!(fs::read_dir(roots.plugins_root.join(BACKUP_DIR)).unwrap().count(), 0);
            assert!(!roots.plugins_root.join("evil.txt").exists());
            assert!(!roots.state_root.join(INSTALLED_FILE).exists());
        }
        // 确认解压没有逃逸到 data 根之外或 staging 之外
        assert!(!roots.data_root.join("evil.txt").exists());
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn zip_too_many_entries_and_symlink_entries_are_rejected() {
        let roots = temp_roots("zip-limits");
        let dir = roots.data_root.join("zips");
        let mut many: Vec<(String, Vec<u8>)> = Vec::new();
        many.push(("plugin.json".into(), br#"{"id":"many","name":"Many","version":"1.0.0"}"#.to_vec()));
        for index in 0..1000 {
            many.push((format!("f{index}.txt"), b"x".to_vec()));
        }
        let refs: Vec<(&str, &[u8])> = many.iter().map(|(n, c)| (n.as_str(), c.as_slice())).collect();
        let zip = write_zip(&dir.join("many.zip"), &refs);
        let error = install_plugin_from_source(&roots, &zip.to_string_lossy()).unwrap_err();
        assert_eq!(error.code, "package_too_many_files");

        // 符号链接条目（add_symlink 会写入 S_IFLNK 外部属性）
        let link_path = dir.join("link.zip");
        let cursor = Cursor::new(Vec::new());
        let mut writer = ZipWriter::new(cursor);
        writer.start_file("plugin.json", SimpleFileOptions::default().compression_method(CompressionMethod::Stored)).unwrap();
        writer.write_all(br#"{"id":"linky","name":"L","version":"1.0.0"}"#).unwrap();
        writer
            .add_symlink("evil-link", "target", SimpleFileOptions::default())
            .unwrap();
        fs::write(&link_path, writer.finish().unwrap().into_inner()).unwrap();
        let error = install_plugin_from_source(&roots, &link_path.to_string_lossy()).unwrap_err();
        assert_eq!(error.code, "package_unsupported_entry");
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn install_conflict_returns_already_installed_and_keeps_existing_files() {
        let roots = temp_roots("conflict");
        let source_root = roots.data_root.join("sources");
        let v1 = folder_plugin(
            &source_root.join("v1"),
            v1_manifest("demo-plugin", "1.0.0", serde_json::json!([action("run")])),
            &[("index.html", "v1")],
        );
        install_plugin_from_source(&roots, &v1.to_string_lossy()).unwrap();
        fs::write(roots.plugin_dir("demo-plugin").join("index.html"), "modified-by-user").unwrap();
        let v2 = folder_plugin(
            &source_root.join("v2"),
            v1_manifest("demo-plugin", "2.0.0", serde_json::json!([action("run")])),
            &[("index.html", "v2")],
        );
        let error = install_plugin_from_source(&roots, &v2.to_string_lossy()).unwrap_err();
        assert_eq!(error.code, "already_installed");
        assert!(error.message.contains("1.0.0"));
        assert!(error.message.contains("2.0.0"));
        assert_eq!(fs::read_to_string(roots.plugin_dir("demo-plugin").join("index.html")).unwrap(), "modified-by-user");
        assert_eq!(fs::read_dir(roots.plugins_root.join(STAGING_DIR)).unwrap().count(), 0);
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn upgrade_requires_semver_rules_and_consent_and_preserves_data() {
        let roots = temp_roots("upgrade");
        let source_root = roots.data_root.join("sources");
        let base = v1_manifest("demo-plugin", "1.0.0", serde_json::json!([action("run")]));
        let v1 = folder_plugin(
            &source_root.join("v1"),
            base.clone(),
            &[("index.html", "v1"), ("run.ps1", "1")],
        );
        install_plugin_from_source(&roots, &v1.to_string_lossy()).unwrap();
        fs::write(roots.plugin_data_dir("demo-plugin").join("user-data.txt"), "keep me").unwrap();

        // 同版本但未 repair
        let same = upgrade_plugin_from_source(&roots, &v1.to_string_lossy(), &UpgradeOptions::default()).unwrap_err();
        assert_eq!(same.code, "repair_required");
        let repaired = upgrade_plugin_from_source(
            &roots,
            &v1.to_string_lossy(),
            &UpgradeOptions { repair: true, ..Default::default() },
        )
        .unwrap();
        assert_eq!(repaired.previous_version, "1.0.0");

        // 更高版本，无权限变化
        let mut manifest_v2 = base.clone();
        manifest_v2["version"] = serde_json::json!("1.1.0");
        let v2 = folder_plugin(
            &source_root.join("v2"),
            manifest_v2.clone(),
            &[("index.html", "v2"), ("run.ps1", "2")],
        );
        let outcome = upgrade_plugin_from_source(&roots, &v2.to_string_lossy(), &UpgradeOptions::default()).unwrap();
        assert_eq!(outcome.previous_version, "1.0.0");
        assert_eq!(outcome.record.installed_version, "1.1.0");
        assert!(!outcome.permission_diff.requires_consent());
        assert_eq!(fs::read_to_string(roots.plugin_dir("demo-plugin").join("index.html")).unwrap(), "v2");
        assert_eq!(
            fs::read_to_string(roots.plugin_data_dir("demo-plugin").join("user-data.txt")).unwrap(),
            "keep me"
        );
        assert_eq!(fs::read_dir(roots.plugins_root.join(STAGING_DIR)).unwrap().count(), 0);
        assert_eq!(fs::read_dir(roots.plugins_root.join(BACKUP_DIR)).unwrap().count(), 0);
        assert!(!roots.journal_path().exists());
        let state = read_installed_state(&roots).unwrap();
        assert_eq!(state.plugins["demo-plugin"].installed_version, "1.1.0");

        // 升级修改动作参数：必须显式同意
        let mut manifest_v3 = manifest_v2.clone();
        manifest_v3["version"] = serde_json::json!("1.2.0");
        manifest_v3["actions"] = serde_json::json!([{
            "id": "run",
            "label": "Run",
            "command": "powershell.exe",
            "args": ["-NoProfile", "-File", "${pluginDir}\\other.ps1"]
        }]);
        let v3 = folder_plugin(
            &source_root.join("v3"),
            manifest_v3,
            &[("index.html", "v3"), ("other.ps1", "3")],
        );
        let denied = upgrade_plugin_from_source(&roots, &v3.to_string_lossy(), &UpgradeOptions::default()).unwrap_err();
        assert_eq!(denied.code, "permission_consent_required");
        // 旧版本仍完整
        assert_eq!(fs::read_to_string(roots.plugin_dir("demo-plugin").join("index.html")).unwrap(), "v2");
        assert_eq!(read_installed_state(&roots).unwrap().plugins["demo-plugin"].installed_version, "1.1.0");
        let accepted = upgrade_plugin_from_source(
            &roots,
            &v3.to_string_lossy(),
            &UpgradeOptions { accept_permission_changes: true, ..Default::default() },
        )
        .unwrap();
        assert_eq!(accepted.permission_diff.actions_changed, vec!["run"]);
        assert_eq!(accepted.record.installed_version, "1.2.0");

        // 降级默认拒绝，显式允许后成功
        let denied = upgrade_plugin_from_source(&roots, &v2.to_string_lossy(), &UpgradeOptions::default()).unwrap_err();
        assert_eq!(denied.code, "version_downgrade_denied");
        let downgraded = upgrade_plugin_from_source(
            &roots,
            &v2.to_string_lossy(),
            &UpgradeOptions {
                allow_downgrade: true,
                accept_permission_changes: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(downgraded.record.installed_version, "1.1.0");

        // 升级未安装插件
        let orphan = folder_plugin(
            &source_root.join("orphan"),
            serde_json::json!({"id":"orphan","name":"Orphan","version":"1.0.0"}),
            &[],
        );
        assert_eq!(
            upgrade_plugin_from_source(&roots, &orphan.to_string_lossy(), &UpgradeOptions::default()).unwrap_err().code,
            "not_installed"
        );
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn preview_reports_metadata_diff_and_next_action() {
        let roots = temp_roots("preview");
        let source_root = roots.data_root.join("sources");
        let v1 = folder_plugin(
            &source_root.join("v1"),
            v1_manifest("preview-plugin", "1.0.0", serde_json::json!([action("run")])),
            &[("index.html", "v1")],
        );
        let preview = preview_plugin_package(&roots, &v1.to_string_lossy()).unwrap();
        assert_eq!(preview.id, "preview-plugin");
        assert_eq!(preview.version, "1.0.0");
        assert_eq!(preview.next_action, "install");
        assert_eq!(preview.capabilities, vec!["process"]);
        assert_eq!(preview.source_kind, "folder");
        assert!(!preview.requires_consent);
        assert_eq!(fs::read_dir(roots.plugins_root.join(STAGING_DIR)).unwrap().count(), 0);

        install_plugin_from_source(&roots, &v1.to_string_lossy()).unwrap();
        let mut manifest = v1_manifest("preview-plugin", "1.1.0", serde_json::json!([action("run"), action("extra")]));
        manifest["capabilities"] = serde_json::json!(["process"]);
        let v2 = folder_plugin(
            &source_root.join("v2"),
            manifest,
            &[("index.html", "v2")],
        );
        let preview = preview_plugin_package(&roots, &v2.to_string_lossy()).unwrap();
        assert_eq!(preview.next_action, "upgrade");
        assert_eq!(preview.existing_version.as_deref(), Some("1.0.0"));
        assert_eq!(preview.permission_diff.actions_added, vec!["extra"]);
        assert!(preview.requires_consent);

        let mut manifest_down = v1_manifest("preview-plugin", "0.9.0", serde_json::json!([action("run")]));
        manifest_down["actions"] = serde_json::json!([action("run")]);
        let down = folder_plugin(
            &source_root.join("down"),
            manifest_down,
            &[("index.html", "d")],
        );
        assert_eq!(preview_plugin_package(&roots, &down.to_string_lossy()).unwrap().next_action, "downgrade");
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn remove_plugin_cleans_state_data_is_idempotent_and_locks_presets() {
        let roots = temp_roots("remove");
        let source_root = roots.data_root.join("sources");
        let source = folder_plugin(
            &source_root.join("p1"),
            v1_manifest("remove-plugin", "1.0.0", serde_json::json!([])),
            &[("index.html", "x")],
        );
        // v1 manifest with actions empty but capabilities process ok
        install_plugin_from_source(&roots, &source.to_string_lossy()).unwrap();
        fs::write(roots.plugin_data_dir("remove-plugin").join("data.txt"), "abc").unwrap();
        assert!(plugin_data_size(&roots, "remove-plugin") > 0);
        remove_plugin_by_id(&roots, "remove-plugin", false).unwrap();
        assert!(!roots.plugin_dir("remove-plugin").exists());
        assert!(roots.plugin_data_dir("remove-plugin").is_dir());
        assert!(read_installed_state(&roots).unwrap().plugins.is_empty());
        // 幂等：再次卸载（默认删数据）成功并清理数据
        remove_plugin_by_id(&roots, "remove-plugin", true).unwrap();
        assert!(!roots.plugin_data_dir("remove-plugin").exists());
        assert_eq!(fs::read_dir(roots.plugins_root.join(BACKUP_DIR)).unwrap().count(), 0);
        assert!(!roots.journal_path().exists());

        // 预置插件锁定
        let preset_dir = roots.preset_root.as_ref().unwrap().join("preset-plugin");
        write_manifest(&preset_dir, serde_json::json!({"id":"preset-plugin","name":"Preset","version":"1.0.0"}));
        let error = remove_plugin_by_id(&roots, "preset-plugin", true).unwrap_err();
        assert_eq!(error.code, "plugin_locked");
        assert!(preset_dir.is_dir());

        // 审计记录 uninstall ok
        let audit = fs::read_to_string(roots.audit_root.join(audit_path_for_day(now_secs()))).unwrap();
        assert!(audit.contains("\"event\":\"uninstall\""));
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn integrity_detects_manifest_and_other_file_tampering_and_missing_dir() {
        let roots = temp_roots("integrity");
        let source_root = roots.data_root.join("sources");
        let source = folder_plugin(
            &source_root.join("p1"),
            v1_manifest("integrity-plugin", "1.0.0", serde_json::json!([action("run")])),
            &[("index.html", "hello"), ("run.ps1", "Write-Host hi")],
        );
        install_plugin_from_source(&roots, &source.to_string_lossy()).unwrap();
        let record = read_installed_state(&roots).unwrap().plugins["integrity-plugin"].clone();
        assert_eq!(
            verify_installed_integrity(&roots, "integrity-plugin", &record),
            plugin_package::PluginIntegrity::Ok
        );
        fs::write(roots.plugin_dir("integrity-plugin").join("run.ps1"), "evil").unwrap();
        assert_eq!(
            verify_installed_integrity(&roots, "integrity-plugin", &record),
            plugin_package::PluginIntegrity::Modified
        );
        // 恢复文件后篡改 plugin.json
        fs::write(roots.plugin_dir("integrity-plugin").join("run.ps1"), "Write-Host hi").unwrap();
        assert_eq!(
            verify_installed_integrity(&roots, "integrity-plugin", &record),
            plugin_package::PluginIntegrity::Ok
        );
        fs::write(roots.plugin_dir("integrity-plugin").join(MANIFEST_FILE), br#"{"id":"integrity-plugin","name":"Tampered","version":"9.9.9"}"#).unwrap();
        assert_eq!(
            verify_installed_integrity(&roots, "integrity-plugin", &record),
            plugin_package::PluginIntegrity::Modified
        );
        cleanup_dir_best_effort(&roots.plugin_dir("integrity-plugin"));
        assert_eq!(
            verify_installed_integrity(&roots, "integrity-plugin", &record),
            plugin_package::PluginIntegrity::Missing
        );
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn reconcile_rolls_back_interrupted_swap_and_finishes_remove() {
        let roots = temp_roots("reconcile");
        let source_root = roots.data_root.join("sources");
        let source = folder_plugin(
            &source_root.join("p1"),
            v1_manifest("txn-plugin", "1.0.0", serde_json::json!([action("run")])),
            &[("index.html", "old")],
        );
        install_plugin_from_source(&roots, &source.to_string_lossy()).unwrap();
        let old_record = read_installed_state(&roots).unwrap().plugins["txn-plugin"].clone();
        // 模拟升级中途崩溃：旧目录在 .backup，新目录在 plugins/<id>，但 installed.json 仍是旧记录。
        let target = roots.plugin_dir("txn-plugin");
        let txn_id = "test-txn-swap";
        let backup_root = roots.plugins_root.join(BACKUP_DIR).join(txn_id);
        let backup_plugin = backup_root.join("txn-plugin");
        fs::create_dir_all(&backup_root).unwrap();
        fs::rename(&target, &backup_plugin).unwrap();
        let mut new_manifest = v1_manifest("txn-plugin", "2.0.0", serde_json::json!([action("run")]));
        new_manifest["id"] = serde_json::json!("txn-plugin");
        write_manifest(&target, new_manifest);
        fs::write(target.join("index.html"), "new").unwrap();
        let new_tree = plugin_package::compute_tree_sha256(&target).unwrap();
        let new_manifest_sha = plugin_package::hash_file_sha256(&target.join(MANIFEST_FILE)).unwrap();
        let new_record = InstalledRecord {
            installed_version: "2.0.0".into(),
            schema_version: 1,
            manifest_sha256: new_manifest_sha,
            tree_sha256: new_tree,
            package_sha256: String::new(),
            source_kind: "folder".into(),
            trust: "local".into(),
            installed_at: old_record.installed_at,
            updated_at: old_record.updated_at + 1,
        };
        write_journal(
            &roots,
            &LifecycleJournal {
                txn_id: txn_id.into(),
                id: "txn-plugin".into(),
                phase: "swapping".into(),
                timestamp: now_secs(),
                old_record: Some(old_record.clone()),
                new_record: Some(new_record),
                delete_data: None,
            },
        )
        .unwrap();
        let report = reconcile_plugin_state(&roots).unwrap();
        assert!(report.recovered.iter().any(|item| item.contains("rolled-back-upgrade")));
        assert_eq!(fs::read_to_string(target.join("index.html")).unwrap(), "old");
        assert_eq!(read_installed_state(&roots).unwrap().plugins["txn-plugin"].installed_version, "1.0.0");
        assert!(!backup_root.exists());
        assert!(!roots.journal_path().exists());

        // 模拟卸载中断：目录已在 .backup，installed.json 仍含记录，日志 phase=removing
        let backup_root = roots.plugins_root.join(BACKUP_DIR).join("test-txn-remove");
        let backup_plugin = backup_root.join("txn-plugin");
        fs::create_dir_all(&backup_root).unwrap();
        fs::rename(&target, &backup_plugin).unwrap();
        fs::write(roots.plugin_data_dir("txn-plugin").join("d.txt"), "x").unwrap();
        write_journal(
            &roots,
            &LifecycleJournal {
                txn_id: "test-txn-remove".into(),
                id: "txn-plugin".into(),
                phase: "removing".into(),
                timestamp: now_secs(),
                old_record: Some(old_record.clone()),
                new_record: None,
                delete_data: Some(true),
            },
        )
        .unwrap();
        let report = reconcile_plugin_state(&roots).unwrap();
        assert!(report.recovered.iter().any(|item| item.contains("completed-remove")));
        assert!(!target.exists());
        assert!(!backup_root.exists());
        assert!(!roots.plugin_data_dir("txn-plugin").exists());
        assert!(read_installed_state(&roots).unwrap().plugins.is_empty());
        assert!(roots.audit_root.join(audit_path_for_day(now_secs())).is_file());

        // 陈旧的 staging/backup 目录会被清理
        let stale_staging = roots.plugins_root.join(STAGING_DIR).join("stale");
        let stale_backup = roots.plugins_root.join(BACKUP_DIR).join("stale");
        fs::create_dir_all(&stale_staging).unwrap();
        fs::create_dir_all(&stale_backup).unwrap();
        let (staging, backups) = cleanup_stale_workspaces(&roots, Duration::from_secs(0));
        assert_eq!((staging, backups), (1, 1));
        assert!(!stale_staging.exists());
        assert!(!stale_backup.exists());
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn audit_appends_jsonl_rotation_and_redacts_fields() {
        let roots = temp_roots("audit");
        let event = PluginAuditEvent {
            ts: 1_700_000_000,
            event: "action.run".into(),
            outcome: Some("ok".into()),
            id: Some("demo".into()),
            action: Some("run".into()),
            args_count: Some(2),
            args_hash: Some(args_digest(&["secret-arg".into(), "another".into()])),
            ..Default::default()
        };
        append_audit(&roots, &event);
        append_audit(&roots, &event);
        let path = roots.audit_root.join("audit-20231114.jsonl");
        let content = fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("\"event\":\"action.run\""));
        assert!(!content.contains("secret-arg"));
        // 无敏感字段：路径与参数原文不在 JSONL 中
        assert!(!content.contains("C:\\"));
        // 日期文件名来自 event.ts，unix 秒正确
        assert_eq!(audit_day_string(1_700_000_000), "20231114");
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn audit_rotation_creates_numbered_file_when_size_limit_exceeded() {
        let roots = temp_roots("audit-rotate");
        let dir = &roots.audit_root;
        let day = audit_day_string(now_secs());
        let first = dir.join(format!("audit-{day}.jsonl"));
        fs::write(&first, vec![b'x'; AUDIT_MAX_FILE_BYTES as usize]).unwrap();
        append_audit(
            &roots,
            &PluginAuditEvent {
                ts: now_secs(),
                event: "enable".into(),
                ..Default::default()
            },
        );
        assert!(dir.join(format!("audit-{day}-1.jsonl")).is_file());
        // 超量旧文件会被裁剪到上限以内
        for index in 2..=70 {
            fs::write(dir.join(format!("audit-20200101-{index}.jsonl")), "{}").unwrap();
        }
        append_audit(
            &roots,
            &PluginAuditEvent {
                ts: now_secs(),
                event: "disable".into(),
                ..Default::default()
            },
        );
        let count = fs::read_dir(dir).unwrap().flatten().count();
        assert!(count <= AUDIT_MAX_FILES + 1, "audit files={count}");
        cleanup_plugin_workspace_after_test(&roots);
    }

    #[test]
    fn origin_compat_v1_official_manifests_install_without_actions() {
        let roots = temp_roots("official-compat");
        let source_root = roots.data_root.join("sources");
        for (id, version, caps) in [
            ("video-automation", "0.2.5", serde_json::json!(["autonomousBrowse", "collectFacts"])),
            ("orca-monitor", "0.1.0", serde_json::json!(["readOnly"])),
            ("douyin-open-cli", "0.1.0", serde_json::json!(["douyinOpenCli", "readOnlyData"])),
        ] {
            let source = folder_plugin(
                &source_root.join(id),
                serde_json::json!({
                    "id": id,
                    "name": id,
                    "version": version,
                    "ui": "host",
                    "capabilities": caps
                }),
                &[],
            );
            let record = install_plugin_from_source(&roots, &source.to_string_lossy()).unwrap();
            assert_eq!(record.installed_version, version);
            assert_eq!(record.schema_version, 1);
        }
        cleanup_plugin_workspace_after_test(&roots);
    }
}