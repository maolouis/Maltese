//! 版本化状态存储（T-60 切片 A）。
//!
//! 仅迁移经过校验的几何和显示偏好；启动读取时清理旧版不受限快照。
//!
//! 落盘结构（同一个目录）：
//!
//! - `app-state.json`：**可读镜像**，给人看、给旧逻辑兜底读。
//! - `app-state.json.journal`：**高水位真值**，永远先写它。
//!
//! 写入顺序固定为 journal → primary。因此任何合法写入都满足
//! `journal.revision >= primary.revision`；反过来 `primary.revision > journal.revision`
//! 只可能是「别的版本/别的进程绕过本模块直接写了 primary」，这时**以 journal 为准并回写
//! primary**，旧版本的回滚写入因此无法覆盖更新的 revision（日志 `STATE_ROLLBACK_BLOCKED`）。
//!
//! 迁移是**幂等**的：`legacy_migrated=true` 之后再调用只返回同一份状态，不涨 revision。
//! 迁移快照不通过公开 IPC 返回。

use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
};

pub const SCHEMA_VERSION: u32 = 1;
pub const APP_STATE_FILE: &str = "app-state.json";
pub const JOURNAL_SUFFIX: &str = ".journal";
/// 原生渲染总开关：`0` 强制关闭、`1` 强制开启，其余取值忽略（沿用持久化值）。
pub const NATIVE_PET_ENV: &str = "MALTESE_NATIVE_PET";
static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// 一个版本化状态文件的内容。新增字段一律 `#[serde(default)]`，
/// 保证旧文件（缺字段）能读、新文件（多字段）被旧版本读时不会 panic。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppState {
    pub schema_version: u32,
    /// 单调递增的写入序号（IPC 乐观并发用，见 [`StateStore::save`]）。
    pub revision: u64,
    /// 持久化的原生渲染开关；`MALTESE_NATIVE_PET` 优先级更高。
    pub native_pet_renderer: bool,
    /// 旧数据是否已捕获过。为 true 后迁移不再改写任何 `legacy_*` 字段。
    pub legacy_migrated: bool,
    #[serde(default)]
    pub legacy_rect: Option<serde_json::Value>,
    /// `legacy_rect` 的实际来源路径（新数据根或旧的 `E:\MalteseData\island-rect.json`）。
    #[serde(default)]
    pub legacy_rect_source: Option<String>,
    #[serde(default)]
    pub legacy_files: BTreeMap<String, String>,
    #[serde(default)]
    pub legacy_local_storage: BTreeMap<String, String>,
    /// 迁移捕获时间（unix 毫秒），0 表示没捕获过。
    #[serde(default)]
    pub legacy_captured_at: u64,
    /// 用于读取旧文件中的未知字段，加载时一律清理。
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            revision: 0,
            native_pet_renderer: false,
            legacy_migrated: false,
            legacy_rect: None,
            legacy_rect_source: None,
            legacy_files: BTreeMap::new(),
            legacy_local_storage: BTreeMap::new(),
            legacy_captured_at: 0,
            extra: BTreeMap::new(),
        }
    }
}

/// 一次旧数据捕获的输入：由调用方（IPC / 启动期）负责读取文件与 localStorage。
#[derive(Clone, Debug, Default)]
pub struct LegacyCapture {
    pub rect: Option<serde_json::Value>,
    pub rect_source: Option<String>,
    pub files: BTreeMap<String, String>,
    pub local_storage: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LegacyOutcome {
    pub state: AppState,
    /// false = 之前已经迁移过，本次没有写入、revision 未变。
    pub migrated: bool,
}

/// 状态实际来自哪个文件，写进 IPC 结果方便诊断「是不是刚恢复过」。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StateSource {
    /// 正常的 journal 高水位。
    Journal,
    /// journal 缺失/损坏，用 primary 反向补建 journal。
    PrimaryBootstrapped,
    /// 两个文件都没有（首次运行）。
    Default,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LoadedState {
    pub state: AppState,
    pub source: StateSource,
}

/// `MALTESE_NATIVE_PET` 的解析：只有 `0` / `1` 生效（容忍首尾空白），其余一律 None。
pub fn parse_native_pet_switch(value: Option<&str>) -> Option<bool> {
    match value.map(str::trim) {
        Some("0") => Some(false),
        Some("1") => Some(true),
        _ => None,
    }
}

/// 生效的原生渲染开关：环境变量 > 持久化值，持久化默认 false。
pub fn effective_native_renderer(persisted: bool, env: Option<&str>) -> bool {
    parse_native_pet_switch(env).unwrap_or(persisted)
}

/// 供日志使用的开关来源描述。
pub fn native_pet_switch_source(env: Option<&str>) -> &'static str {
    if parse_native_pet_switch(env).is_some() {
        "env"
    } else {
        "persisted"
    }
}

/// 生效开关的进程内缓存：几何热路径（每次布局变化 3 次上报）不能每次都读盘。
/// 环境变量按进程启动时的取值生效，改 env 需要重启（契约文档已写明）。
static EFFECTIVE_NATIVE_RENDERER: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static EFFECTIVE_NATIVE_RENDERER_READY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn cache_effective_native_renderer(value: bool) -> bool {
    EFFECTIVE_NATIVE_RENDERER.store(value, Ordering::Relaxed);
    EFFECTIVE_NATIVE_RENDERER_READY.store(true, Ordering::Relaxed);
    value
}

/// 当前生效的原生渲染开关（持久化 + 环境变量），首次调用读盘并缓存。
pub fn current_native_renderer() -> bool {
    if EFFECTIVE_NATIVE_RENDERER_READY.load(Ordering::Relaxed) {
        return EFFECTIVE_NATIVE_RENDERER.load(Ordering::Relaxed);
    }
    // 注意：不能用 global_store() 里的 OnceLock 初始化闭包反复进来，这里只在外部调用。
    let persisted = global_store()
        .load()
        .map(|state| state.native_pet_renderer)
        .unwrap_or(false);
    cache_effective_native_renderer(effective_native_renderer(
        persisted,
        current_env().as_deref(),
    ))
}

fn current_env() -> Option<String> {
    std::env::var(NATIVE_PET_ENV).ok()
}

fn now_unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

fn global_store() -> &'static StateStore {
    static STORE: OnceLock<StateStore> = OnceLock::new();
    STORE.get_or_init(|| {
        let store = StateStore::new(
            crate::paths::data_root()
                .join("state")
                .join(APP_STATE_FILE),
        );
        // 只读探测一次（顺带完成 journal/primary 自愈），把生效开关写进启动日志。
        let loaded = store.load_with_source();
        let persisted = loaded
            .as_ref()
            .map(|loaded| loaded.state.native_pet_renderer)
            .unwrap_or(false);
        let env = current_env();
        let effective = effective_native_renderer(persisted, env.as_deref());
        // 直接在初始化内部写缓存，避免再进 global_store() 造成重入。
        cache_effective_native_renderer(effective);
        eprintln!(
            "NATIVE_PET_SWITCH effective={} source={} persisted={} env={:?} store={} load={:?}",
            effective,
            native_pet_switch_source(env.as_deref()),
            persisted,
            env,
            store.path().display(),
            loaded.as_ref().map(|loaded| loaded.source)
        );
        store
    })
}

/// IPC 返回给前端的快照。`effectiveNativePetRenderer` 已经算上环境变量。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStateStatus {
    pub state: PublicAppState,
    pub effective_native_pet_renderer: bool,
    /// 本次调用是否真的写了迁移数据。
    pub migrated: bool,
    pub source: StateSource,
    pub journal_revision: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicAppState {
    schema_version: u32,
    revision: u64,
    native_pet_renderer: bool,
    legacy_migrated: bool,
}

fn status(store: &StateStore, loaded: LoadedState, migrated: bool) -> NativeStateStatus {
    let env = current_env();
    NativeStateStatus {
        effective_native_pet_renderer: effective_native_renderer(
            loaded.state.native_pet_renderer,
            env.as_deref(),
        ),
        journal_revision: store.revision().unwrap_or(loaded.state.revision),
        state: PublicAppState {
            schema_version: loaded.state.schema_version,
            revision: loaded.state.revision,
            native_pet_renderer: loaded.state.native_pet_renderer,
            legacy_migrated: loaded.state.legacy_migrated,
        },
        migrated,
        source: loaded.source,
    }
}

#[tauri::command]
pub fn get_native_state() -> Result<NativeStateStatus, String> {
    let store = global_store();
    store.load_with_source().map(|loaded| status(store, loaded, false))
}

/// 乐观并发：`expected_revision` 必须等于当前 revision，否则拒绝
/// （旧窗口 / 旧进程的写入永远不会压掉更新的状态）。
#[tauri::command]
pub fn set_native_pet_renderer(
    app: tauri::AppHandle,
    expected_revision: u64,
    enabled: bool,
) -> Result<NativeStateStatus, String> {
    let store = global_store();
    let current = store.load()?;
    let mut next = current;
    next.native_pet_renderer = enabled;
    let saved = store.save(expected_revision, next)?;
    cache_effective_native_renderer(effective_native_renderer(
        saved.native_pet_renderer,
        current_env().as_deref(),
    ));
    if current_native_renderer() {
        crate::native_pet_lifecycle::request_start(&app);
    } else {
        crate::native_pet_lifecycle::stop(&app);
        if crate::ISLAND_SHOWN.load(std::sync::atomic::Ordering::SeqCst) {
            crate::native_pet_lifecycle::restore_legacy(&app);
        }
    }
    Ok(status(
        store,
        LoadedState {
            state: saved,
            source: StateSource::Journal,
        },
        false,
    ))
}

/// 首次运行迁移桥：只保存经过后端校验的白名单偏好。
#[tauri::command]
pub fn migrate_native_state(
    local_storage: Option<BTreeMap<String, String>>,
) -> Result<NativeStateStatus, String> {
    let store = global_store();
    let capture = collect_legacy_capture(local_storage.unwrap_or_default())?;
    let outcome = store.capture_legacy(capture)?;
    let loaded = LoadedState {
        state: outcome.state,
        source: StateSource::Journal,
    };
    Ok(status(store, loaded, outcome.migrated))
}

/// 不读取旧文件原文，避免将任意内容复制到状态文件。
fn collect_legacy_capture(
    local_storage: BTreeMap<String, String>,
) -> Result<LegacyCapture, String> {
    Ok(LegacyCapture {
        local_storage: sanitize_storage(local_storage),
        ..LegacyCapture::default()
    })
}

fn sanitize_storage(input: BTreeMap<String, String>) -> BTreeMap<String, String> {
    input.into_iter().filter_map(|(key, value)| {
        if value.len() > 1024 { return None; }
        match key.as_str() {
            "focusd-island-locale" if value == "zh-CN" || value == "en" => Some((key, value)),
            "focusd-island-position" => {
                let parsed: serde_json::Value = serde_json::from_str(&value).ok()?;
                let object = parsed.as_object()?;
                let x = object.get("x")?.as_f64()?;
                let y = object.get("y")?.as_f64()?;
                if !x.is_finite() || !y.is_finite() || x.abs() > 100_000.0 || y.abs() > 100_000.0 { return None; }
                Some((key, serde_json::json!({"x": x, "y": y}).to_string()))
            }
            _ => None,
        }
    }).collect()
}

fn sanitize_state(state: &mut AppState) {
    state.legacy_local_storage = sanitize_storage(std::mem::take(&mut state.legacy_local_storage));
    state.legacy_rect = None;
    state.legacy_rect_source = None;
    state.legacy_files.clear();
    state.extra.clear();
}

pub struct StateStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl StateStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn journal_path(&self) -> PathBuf {
        let mut name = self.path.as_os_str().to_os_string();
        name.push(JOURNAL_SUFFIX);
        PathBuf::from(name)
    }

    /// 当前高水位 revision（journal 优先，缺失时退回 primary，再退回 0）。
    pub fn revision(&self) -> Result<u64, String> {
        let journal = self.read_optional(&self.journal_path())?;
        if let Some(state) = journal {
            return Ok(state.revision);
        }
        Ok(self
            .read_optional(&self.path)?
            .map(|state| state.revision)
            .unwrap_or(0))
    }

    pub fn load(&self) -> Result<AppState, String> {
        self.load_with_source().map(|loaded| loaded.state)
    }

    /// 读状态并顺手完成两种自愈：
    /// 1. journal 比 primary 新（上次写入中断）→ 用 journal 重写 primary；
    /// 2. primary 比 journal 新（旧版本绕过 journal 直接写）→ 丢弃 primary 的回滚写入。
    pub fn load_with_source(&self) -> Result<LoadedState, String> {
        let _guard = self.lock.lock().map_err(|error| error.to_string())?;
        self.load_locked()
    }

    fn load_locked(&self) -> Result<LoadedState, String> {
        let journal_path = self.journal_path();
        let journal = self.read_optional(&journal_path)?;
        let primary = self.read_optional(&self.path)?;
        match (journal, primary) {
            (Some(journal), primary) => {
                if let Some(primary) = primary.as_ref() {
                    if primary.revision > journal.revision {
                        // 写入顺序被破坏 = 有别的版本直接写了 primary：拦下回滚。
                        eprintln!(
                            "STATE_ROLLBACK_BLOCKED primary_revision={} journal_revision={} store={}",
                            primary.revision,
                            journal.revision,
                            self.path.display()
                        );
                    }
                }
                if primary.as_ref() != Some(&journal) {
                    self.write_atomic(&self.path, &encode_state(&journal)?)?;
                }
                Ok(LoadedState {
                    state: journal,
                    source: StateSource::Journal,
                })
            }
            (None, Some(primary)) => {
                self.write_atomic(&journal_path, &encode_state(&primary)?)?;
                eprintln!(
                    "STATE_JOURNAL_BOOTSTRAP revision={} store={}",
                    primary.revision,
                    self.path.display()
                );
                Ok(LoadedState {
                    state: primary,
                    source: StateSource::PrimaryBootstrapped,
                })
            }
            (None, None) => Ok(LoadedState {
                state: AppState::default(),
                source: StateSource::Default,
            }),
        }
    }

    /// 读一个状态文件：不存在 → None；损坏 → 备份隔离后 None；schema 更新 → Err（失败关闭）。
    fn read_optional(&self, path: &Path) -> Result<Option<AppState>, String> {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("read {}: {error}", path.display())),
        };
        match decode_state(&bytes) {
            Ok(mut state) => {
                let original = state.clone();
                sanitize_state(&mut state);
                if state != original {
                    self.write_atomic(path, &encode_state(&state)?)?;
                }
                Ok(Some(state))
            },
            // 更新版本写下的文件绝不覆盖也不猜测，直接让调用方失败。
            Err(DecodeError::Unsupported(version)) => Err(format!(
                "unsupported state schema {version} at {}",
                path.display()
            )),
            Err(DecodeError::Invalid(reason)) => {
                let backup = quarantine(path, "corrupt")?;
                eprintln!(
                    "STATE_CORRUPT path={} reason={reason} backup={}",
                    path.display(),
                    backup.display()
                );
                Ok(None)
            }
        }
    }

    /// 乐观并发的唯一写入口：`expected_revision` 必须等于当前高水位。
    pub fn save(&self, expected_revision: u64, mut next: AppState) -> Result<AppState, String> {
        let _guard = self.lock.lock().map_err(|error| error.to_string())?;
        let current = self.load_locked()?.state;
        if current.revision != expected_revision {
            return Err(format!(
                "stale revision {} (current {})",
                expected_revision, current.revision
            ));
        }
        if next.schema_version != SCHEMA_VERSION {
            return Err(format!(
                "unsupported schema {} (expected {SCHEMA_VERSION})",
                next.schema_version
            ));
        }
        // 迁移快照是只读留档，客户端不得改写或清空。
        next.legacy_migrated = current.legacy_migrated;
        next.legacy_rect = current.legacy_rect.clone();
        next.legacy_rect_source = current.legacy_rect_source.clone();
        next.legacy_files = current.legacy_files.clone();
        next.legacy_local_storage = current.legacy_local_storage.clone();
        next.legacy_captured_at = current.legacy_captured_at;
        next.revision = current
            .revision
            .checked_add(1)
            .ok_or_else(|| "revision exhausted".to_string())?;
        sanitize_state(&mut next);
        self.write_locked(&next)?;
        Ok(next)
    }

    /// 幂等迁移：只有第一次真正写盘。
    pub fn capture_legacy(&self, capture: LegacyCapture) -> Result<LegacyOutcome, String> {
        let _guard = self.lock.lock().map_err(|error| error.to_string())?;
        let mut state = self.load_locked()?.state;
        if state.legacy_migrated {
            return Ok(LegacyOutcome {
                state,
                migrated: false,
            });
        }
        state.legacy_local_storage = sanitize_storage(capture.local_storage);
        state.legacy_captured_at = now_unix_millis();
        state.legacy_migrated = true;
        state.revision = state
            .revision
            .checked_add(1)
            .ok_or_else(|| "revision exhausted".to_string())?;
        self.write_locked(&state)?;
        Ok(LegacyOutcome {
            state,
            migrated: true,
        })
    }

    fn write_locked(&self, state: &AppState) -> Result<(), String> {
        let bytes = encode_state(state)?;
        // 高水位先落，primary 只是可读镜像。
        self.write_atomic(&self.journal_path(), &bytes)?;
        self.write_atomic(&self.path, &bytes)
    }

    fn write_atomic(&self, path: &Path, bytes: &[u8]) -> Result<(), String> {
        write_atomic(path, bytes)
    }
}

enum DecodeError {
    /// 文件来自更新的 schema：失败关闭，不隔离、不覆盖。
    Unsupported(u32),
    /// 真正的损坏：备份隔离后按「没有状态」处理。
    Invalid(String),
}

fn encode_state(state: &AppState) -> Result<Vec<u8>, String> {
    serde_json::to_vec_pretty(state).map_err(|error| format!("encode state: {error}"))
}

fn decode_state(bytes: &[u8]) -> Result<AppState, DecodeError> {
    let value: serde_json::Value = serde_json::from_slice(bytes)
        .map_err(|error| DecodeError::Invalid(error.to_string()))?;
    match value.get("schemaVersion").and_then(|value| value.as_u64()) {
        Some(version) if version != u64::from(SCHEMA_VERSION) => {
            return Err(DecodeError::Unsupported(
                u32::try_from(version).unwrap_or(u32::MAX),
            ))
        }
        Some(_) => {}
        None => return Err(DecodeError::Invalid("missing schemaVersion".into())),
    }
    let state: AppState =
        serde_json::from_value(value).map_err(|error| DecodeError::Invalid(error.to_string()))?;
    if state.schema_version != SCHEMA_VERSION {
        return Err(DecodeError::Unsupported(state.schema_version));
    }
    Ok(state)
}

/// 原子写：临时文件 + `create_new` + `fsync` + rename。写失败只清理自己新建的临时文件。
/// `geometry_authority` 复用同一实现，保证全仓只有一种落盘语义。
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("mkdir {}: {error}", parent.display()))?;
    }
    let tmp = unique_path(path, "tmp");
    let result = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)
    })();
    if let Err(error) = result {
        // 只清理本函数自己创建的临时文件（不是递归删除）。
        let _ = fs::remove_file(&tmp);
        return Err(format!("atomic write {}: {error}", path.display()));
    }
    Ok(())
}

/// 损坏文件改名隔离（绝不删除用户数据），返回备份路径。
pub(crate) fn quarantine(path: &Path, kind: &str) -> Result<PathBuf, String> {
    let backup = unique_path(path, kind);
    fs::rename(path, &backup)
        .map_err(|error| format!("quarantine {}: {error}", path.display()))?;
    Ok(backup)
}

pub(crate) fn unique_path(path: &Path, kind: &str) -> PathBuf {
    let serial = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".{kind}.{}.{stamp}.{serial}", std::process::id()));
    PathBuf::from(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每个测试一个独立目录，避免上一次运行留下的隔离备份干扰断言。
    fn store(name: &str) -> StateStore {
        let dir = unique_path(&std::env::temp_dir().join(format!("maltese-state-{name}")), "case");
        fs::create_dir_all(&dir).unwrap();
        StateStore::new(dir.join(APP_STATE_FILE))
    }

    fn entries_with_prefix(store: &StateStore, prefix: &str) -> usize {
        let parent = store.path().parent().unwrap();
        fs::read_dir(parent)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(prefix)
            })
            .count()
    }

    #[test]
    fn roundtrip_cas_and_migration_are_monotonic() {
        let store = store("roundtrip");
        let migrated = store
            .capture_legacy(LegacyCapture {
                rect: Some(serde_json::json!({"x": -100})),
                rect_source: Some(r"E:\MalteseData\island-rect.json".into()),
                files: BTreeMap::new(),
                local_storage: BTreeMap::from([("focusd-island-settings".into(), "{}".into())]),
            })
            .unwrap();
        assert!(migrated.migrated);
        assert_eq!(migrated.state.revision, 1);
        assert_eq!(migrated.state.legacy_rect_source, None);
        assert!(migrated.state.legacy_captured_at > 0);

        // 幂等：第二次不再写盘、revision 不变、内容一致。
        let again = store
            .capture_legacy(LegacyCapture::default())
            .unwrap();
        assert!(!again.migrated);
        assert_eq!(again.state, migrated.state);

        let mut next = migrated.state.clone();
        next.native_pet_renderer = true;
        assert_eq!(store.save(1, next).unwrap().revision, 2);
        assert!(store.save(1, migrated.state.clone()).is_err());
        assert!(store.load().unwrap().native_pet_renderer);
        assert_eq!(store.revision().unwrap(), 2);
        // 临时文件不应残留。
        assert_eq!(entries_with_prefix(&store, "app-state.json.tmp."), 0);
    }

    #[test]
    fn legacy_snapshot_is_read_only_over_ipc() {
        let store = store("readonly");
        let migrated = store
            .capture_legacy(LegacyCapture {
                rect: Some(serde_json::json!({"x": 1})),
                rect_source: Some("legacy".into()),
                files: BTreeMap::from([("island-rect.json".into(), "{}".into())]),
                local_storage: BTreeMap::from([("focusd-island-todos".into(), "[]".into())]),
            })
            .unwrap();
        let mut next = migrated.state.clone();
        next.legacy_rect = None;
        next.legacy_files.clear();
        next.legacy_local_storage.clear();
        next.legacy_migrated = false;
        next.legacy_rect_source = None;
        let saved = store.save(migrated.state.revision, next).unwrap();
        assert!(saved.legacy_migrated, "客户端不能把迁移标记改回未迁移");
        assert_eq!(saved.legacy_rect, migrated.state.legacy_rect);
        assert_eq!(saved.legacy_files, migrated.state.legacy_files);
        assert_eq!(saved.legacy_local_storage, migrated.state.legacy_local_storage);
        assert_eq!(saved.legacy_captured_at, migrated.state.legacy_captured_at);
    }

    #[test]
    fn corrupt_primary_is_quarantined_and_journal_recovers() {
        let store = store("corrupt-primary");
        let first = store.save(0, AppState::default()).unwrap();
        let second = store.save(first.revision, first.clone()).unwrap();
        fs::write(store.path(), b"{broken").unwrap();
        let loaded = store.load_with_source().unwrap();
        assert_eq!(loaded.state, second);
        assert_eq!(loaded.source, StateSource::Journal);
        // primary 已经被 journal 自愈重写，隔离备份留着。
        assert_eq!(decode_state(&fs::read(store.path()).unwrap()).ok().map(|state| state.revision), Some(second.revision));
        assert_eq!(entries_with_prefix(&store, "app-state.json.corrupt."), 1);
        // 第二次读不再产生新的隔离备份。
        assert_eq!(store.load().unwrap(), second);
        assert_eq!(entries_with_prefix(&store, "app-state.json.corrupt."), 1);
    }

    #[test]
    fn old_build_rollback_write_cannot_override_newer_revision() {
        let store = store("rollback");
        let first = store.save(0, AppState::default()).unwrap();
        let mut next = first.clone();
        next.native_pet_renderer = true;
        let second = store.save(first.revision, next).unwrap();
        assert!(second.native_pet_renderer);
        // 模拟旧版本绕过 journal 直接写 primary（revision 更小、内容更旧）。
        write_atomic(store.path(), &serde_json::to_vec_pretty(&first).unwrap()).unwrap();
        let loaded = store.load_with_source().unwrap();
        assert_eq!(loaded.state, second, "journal 高水位必须压过旧版本写入");
        assert_eq!(loaded.source, StateSource::Journal);
        assert_eq!(
            decode_state(&fs::read(store.path()).unwrap()).ok().map(|state| state.revision),
            Some(second.revision),
            "primary 必须被回写成高水位内容"
        );
        assert!(store.save(first.revision, first.clone()).is_err(), "旧 revision 的 CAS 写入仍被拒绝");
    }

    #[test]
    fn newer_schema_fails_closed_without_touching_files() {
        let store = store("future");
        let future = serde_json::json!({
            "schemaVersion": SCHEMA_VERSION + 1,
            "revision": 99,
            "nativePetRenderer": true,
            "legacyMigrated": true
        });
        write_atomic(store.path(), &serde_json::to_vec(&future).unwrap()).unwrap();
        let error = store.load().unwrap_err();
        assert!(error.contains("unsupported state schema"), "{error}");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&fs::read(store.path()).unwrap()).unwrap(),
            future,
            "更新的 schema 文件必须原样保留"
        );
        assert!(!store.journal_path().exists());
    }

    #[test]
    fn interrupted_replacement_recovers_committed_journal() {
        let store = store("interrupted");
        let first = store.save(0, AppState::default()).unwrap();
        let mut second = first.clone();
        second.revision += 1;
        second.native_pet_renderer = true;
        write_atomic(&store.journal_path(), &serde_json::to_vec_pretty(&second).unwrap()).unwrap();
        let loaded = store.load_with_source().unwrap();
        assert_eq!(loaded.state, second);
        assert_eq!(
            decode_state(&fs::read(store.path()).unwrap()).ok(),
            Some(second)
        );
        assert!(store.save(first.revision, first).is_err());
    }

    #[test]
    fn lost_journal_is_rebuilt_from_primary() {
        let store = store("bootstrap");
        let saved = store.save(0, AppState::default()).unwrap();
        fs::remove_file(store.journal_path()).unwrap();
        let loaded = store.load_with_source().unwrap();
        assert_eq!(loaded.state, saved);
        assert_eq!(loaded.source, StateSource::PrimaryBootstrapped);
        assert!(store.journal_path().exists());
        assert_eq!(store.revision().unwrap(), saved.revision);
    }

    #[test]
    fn corrupt_journal_is_quarantined_and_primary_kept() {
        let store = store("corrupt-journal");
        let saved = store.save(0, AppState::default()).unwrap();
        fs::write(store.journal_path(), b"not json").unwrap();
        let loaded = store.load_with_source().unwrap();
        assert_eq!(loaded.state, saved);
        assert_eq!(loaded.source, StateSource::PrimaryBootstrapped);
        assert_eq!(entries_with_prefix(&store, "app-state.json.journal.corrupt."), 1);
        assert_eq!(decode_state(&fs::read(store.journal_path()).unwrap()).ok(), Some(saved));
    }

    #[test]
    fn missing_state_is_default_and_leaves_no_files() {
        let store = store("missing");
        let loaded = store.load_with_source().unwrap();
        assert_eq!(loaded.state, AppState::default());
        assert_eq!(loaded.source, StateSource::Default);
        assert!(!store.path().exists(), "只读加载不应写出默认状态");
        assert!(!store.journal_path().exists());
    }

    #[test]
    fn unknown_fields_are_not_retained() {
        let store = store("unknown-fields");
        let mut seeded = AppState::default();
        seeded
            .extra
            .insert("panelTtlSeconds".into(), serde_json::json!(30));
        let saved = store.save(0, seeded).unwrap();
        assert!(saved.extra.is_empty());
        // 旧客户端只带了它认识的字段回来。
        let mut from_client = AppState::default();
        from_client.native_pet_renderer = true;
        let saved = store.save(saved.revision, from_client).unwrap();
        assert!(saved.extra.is_empty());
        assert!(saved.native_pet_renderer);
    }

    #[test]
    fn legacy_journal_and_primary_are_sanitized_before_recovery() {
        let store = store("sensitive");
        let mut old = AppState::default();
        old.revision = 4;
        old.legacy_migrated = true;
        old.legacy_local_storage = BTreeMap::from([
            ("focusd-island-position".into(), r#"{"x":1,"y":-2,"token":"secret"}"#.into()),
            ("focusd-island-locale".into(), "zh-CN".into()),
            ("chat-token".into(), "secret".into()),
        ]);
        old.legacy_files.insert("secret".into(), "secret".into());
        old.extra.insert("chat".into(), serde_json::json!("secret"));
        let bytes = encode_state(&old).unwrap();
        write_atomic(store.path(), &bytes).unwrap();
        write_atomic(&store.journal_path(), &bytes).unwrap();
        let loaded = store.load().unwrap();
        assert_eq!(loaded.legacy_local_storage.len(), 2);
        for path in [store.path().to_path_buf(), store.journal_path()] {
            let text = fs::read_to_string(path).unwrap();
            assert!(!text.contains("secret"));
            assert!(!text.contains("chat-token"));
        }
        let public = status(&store, store.load_with_source().unwrap(), false);
        let json = serde_json::to_string(&public).unwrap();
        assert!(!json.contains("legacyLocalStorage"));
    }

    #[test]
    fn migration_filters_untrusted_values_and_bounds() {
        let store = store("allowlist");
        let captured = store.capture_legacy(LegacyCapture {
            local_storage: BTreeMap::from([
                ("focusd-island-position".into(), r#"{"x":30,"y":-40,"token":"secret"}"#.into()),
                ("focusd-island-locale".into(), "zh-CN".into()),
                ("token".into(), "secret".into()),
                ("chat".into(), "x".repeat(4096)),
            ]),
            ..LegacyCapture::default()
        }).unwrap();
        assert_eq!(captured.state.legacy_local_storage.len(), 2);
        assert!(!encode_state(&captured.state).unwrap().windows(6).any(|v| v == b"secret"));
        assert!(sanitize_storage(BTreeMap::from([
            ("focusd-island-position".into(), r#"{"x":100001,"y":0}"#.into()),
            ("focusd-island-locale".into(), "x".repeat(1025)),
        ])).is_empty());
    }

    #[test]
    fn native_renderer_switch_priority_and_defaults() {
        assert!(!AppState::default().native_pet_renderer, "持久化默认必须是 false");
        assert!(!effective_native_renderer(true, Some("0")));
        assert!(effective_native_renderer(false, Some("1")));
        assert!(effective_native_renderer(true, None));
        assert!(!effective_native_renderer(false, None));
        // 非法值忽略，沿用持久化值。
        assert!(effective_native_renderer(true, Some("on")));
        assert!(!effective_native_renderer(false, Some("")));
        assert!(parse_native_pet_switch(Some(" 1 ")).unwrap());
        assert!(parse_native_pet_switch(Some(" 0 ")).unwrap().eq(&false));
        assert_eq!(native_pet_switch_source(Some("1")), "env");
        assert_eq!(native_pet_switch_source(None), "persisted");
    }
}
