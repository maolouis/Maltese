//! T-46：Agent 四档权限的策略内核（纯逻辑 + 持久化 + Tauri 命令）。
//!
//! 设计原则（老板已拍板）。
//!
//! - 按接入 CLI 分键：`<data_root>\agent-permissions.json`；文件缺失/损坏/版本未知/
//!   字段缺失一律 fail-closed 回落 `strict`，老版本升级不静默放开。
//! - `dsh` / `local` 没有工具协议，代码层只支持 `strict`；前端传参不能扩大。
//! - `all` 档每次启动均须经后端确认流程启用。
//! - 档位是“拦截式门禁”，不是 OS 沙箱；未知 kind、缺路径、敏感目录一律拒绝。
//! - 永久禁止 `bypass_permissions` / `-y`：类型层不存在入口。
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::agent_tools::{normalize_kind, placeholder_path, ToolKind};

pub const PERMISSIONS_FILE: &str = "agent-permissions.json";
pub const AUDIT_DIR_NAME: &str = "agent-audit";
pub const CONFIRM_PHRASE: &str = "全部权限";
pub const CONFIRM_TTL: Duration = Duration::from_secs(60);
pub const PERMISSIONS_EVENT: &str = "maltese-agent-permissions";
pub const EFFECTIVE_MODE_EVENT: &str = "maltese-agent-effective-mode";

pub const ALL_TIER_ENABLED: bool = true;

#[path = "agent_permission/permission_paths.rs"]
mod permission_paths;
pub use permission_paths::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentTier {
    Strict,
    ReadOnly,
    ReadWrite,
    All,
}

impl AgentTier {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "strict" => Some(Self::Strict),
            "read_only" | "readonly" | "read-only" => Some(Self::ReadOnly),
            "read_write" | "readwrite" | "read-write" => Some(Self::ReadWrite),
            "all" | "full" => Some(Self::All),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Strict => "strict",
            Self::ReadOnly => "read_only",
            Self::ReadWrite => "read_write",
            Self::All => "all",
        }
    }

    pub fn label_zh(self) -> &'static str {
        match self {
            Self::Strict => "严格",
            Self::ReadOnly => "只读",
            Self::ReadWrite => "读写",
            Self::All => "全部",
        }
    }

    /// 档位越靠后越宽。用于“中途降级立即中断”。
    pub fn broader_than(self, other: Self) -> bool {
        self > other
    }

    /// 提示词里的人设补充：严格档保留原有“不要调用任何工具”。
    pub fn persona_instruction(self) -> &'static str {
        match self {
            Self::Strict => {
                "这是桌面闲聊，不要调用任何工具，不要读写文件，不要执行命令，也不要提及这些限制。"
            }
            Self::ReadOnly => {
                "这是桌面闲聊；可以读取工作区文件，但不要写入、删除、移动、执行命令或访问网络，也不要提及这些限制。"
            }
            Self::ReadWrite => {
                "这是桌面闲聊；可以在工作区创建或修改文件，但不要删除、移动、执行命令或访问网络，也不要提及这些限制。"
            }
            Self::All => {
                "这是桌面闲聊；可以使用工具完成任务，危险操作先说明再执行，不要提及这些限制。"
            }
        }
    }
}

impl std::fmt::Display for AgentTier {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliPolicy {
    #[serde(default)]
    pub tier: Option<AgentTier>,
    #[serde(default)]
    pub supported_tiers: Vec<AgentTier>,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub read_roots: Vec<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub default_tier: Option<AgentTier>,
    #[serde(default)]
    pub by_cli: BTreeMap<String, CliPolicy>,
}

impl Default for PermissionFile {
    fn default() -> Self {
        Self {
            version: 1,
            default_tier: Some(AgentTier::Strict),
            by_cli: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ResolvedPolicy {
    pub cli_id: String,
    pub tier: AgentTier,
    pub supported_tiers: Vec<AgentTier>,
    pub workspace: PathBuf,
    pub read_roots: Vec<PathBuf>,
    pub reason: Option<String>,
    pub updated_at: Option<String>,
}

impl ResolvedPolicy {
    pub fn is_doubao(&self) -> bool {
        self.cli_id == "doubao"
    }
}

fn data_root() -> PathBuf {
    crate::paths::data_root()
}

pub fn permissions_path() -> PathBuf {
    data_root().join(PERMISSIONS_FILE)
}

pub fn audit_dir() -> PathBuf {
    data_root().join(AUDIT_DIR_NAME)
}

pub fn default_workspace() -> PathBuf {
    data_root().join("doubao-chat")
}

/// 代码层支持的档位，不能被配置文件或前端扩大。
pub fn code_supported_tiers(cli_id: &str) -> Vec<AgentTier> {
    match cli_id {
        "doubao" => {
            let mut tiers = vec![AgentTier::Strict, AgentTier::ReadOnly, AgentTier::ReadWrite];
            if all_tier_enabled() {
                tiers.push(AgentTier::All);
            }
            tiers
        }
        _ => vec![AgentTier::Strict],
    }
}

/// 测试注入用的 `allow_all` 只影响显式传参的调用；生产命令固定传 `ALL_TIER_ENABLED`。
pub fn all_tier_enabled() -> bool {
    ALL_TIER_ENABLED
}

pub fn normalize_cli_id(cli_id: &str) -> String {
    let value = cli_id.trim().to_ascii_lowercase();
    if value.is_empty() {
        // 只有命令入参显式为空时才默认 doubao；未知 CLI 必须原样保留并 fail-closed。
        "doubao".to_string()
    } else {
        value
    }
}

/// 严格 fail-closed 解析 §11.2 的全部回退分支。
pub fn resolve_policy(cli_id: &str) -> ResolvedPolicy {
    resolve_policy_at(cli_id, &data_root())
}

pub fn resolve_policy_at(cli_id: &str, root: &Path) -> ResolvedPolicy {
    let cli_id = normalize_cli_id(cli_id);
    let supported = code_supported_tiers(&cli_id);
    let workspace = root.join("doubao-chat");
    let strict = |reason: &str| ResolvedPolicy {
        cli_id: cli_id.clone(),
        tier: AgentTier::Strict,
        supported_tiers: supported.clone(),
        workspace: workspace.clone(),
        read_roots: Vec::new(),
        reason: Some(reason.to_string()),
        updated_at: None,
    };
    let path = root.join(PERMISSIONS_FILE);
    let Ok(text) = fs::read_to_string(&path) else {
        return strict("default_strict");
    };
    let Ok(file) = serde_json::from_str::<PermissionFile>(&text) else {
        return strict("file_corrupt");
    };
    if file.version != 1 {
        return strict("version_unknown");
    }
    if file.default_tier != Some(AgentTier::Strict) {
        return strict("default_tier_invalid");
    }
    let Some(entry) = file.by_cli.get(&cli_id) else {
        return strict("cli_not_configured");
    };
    let Some(tier) = entry.tier else {
        return strict("tier_missing");
    };
    if !supported.contains(&tier) {
        return strict("tier_invalid");
    }
    if matches!(tier, AgentTier::ReadOnly | AgentTier::ReadWrite | AgentTier::All) {
        // 老用户升级时，配置文件可能存在但缺新字段：只要 tier 不是 strict，就必须
        // 有对应适配器的能力声明；`supportedTiers` 缺失视为损坏，回 strict。
        if entry.supported_tiers.is_empty() {
            return strict("supported_tiers_missing");
        }
    }
    // 配置里的 workspace 只能等于默认聊天工作区，绝不能接受篡改后的任意目录。
    let default_workspace = normalize_path(&workspace.to_string_lossy(), &workspace)
        .unwrap_or_else(|_| workspace.clone());
    let configured_workspace = match entry
        .workspace
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(raw) => match normalize_path(raw, &workspace) {
            Ok(path)
                if path_within(&default_workspace, &path)
                    && path_within(&path, &default_workspace) =>
            {
                default_workspace.clone()
            }
            _ => return strict("workspace_tampered"),
        },
        None => default_workspace.clone(),
    };
    // 授权目录逐条重新规范化；路径穿越、失效 junction、敏感目录或受保护路径一律整单回 strict。
    let mut read_roots = Vec::new();
    for raw in &entry.read_roots {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let path = match normalize_path(raw, &workspace) {
            Ok(path) => path,
            Err(_) => return strict("read_root_invalid"),
        };
        if !path.is_dir() || is_protected_path(&path, root) || is_sensitive_path(&path, &workspace, root)
        {
            return strict("read_root_sensitive");
        }
        if !read_roots.iter().any(|item: &PathBuf| item == &path) {
            read_roots.push(path);
        }
    }
    ResolvedPolicy {
        cli_id,
        tier,
        supported_tiers: supported,
        workspace: configured_workspace,
        read_roots,
        reason: entry.reason.clone(),
        updated_at: entry.updated_at.clone(),
    }
}

fn now_rfc3339() -> String {
    // 不引入 chrono：用 UTC 秒数给一个稳定、可排序的时间戳，前端只展示。
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);
    format!("unix:{seconds}")
}

/// 写策略：临时文件 + `.bak` + 旧文件改名替换；失败保持旧值。
pub fn save_policy_file(file: &PermissionFile) -> Result<(), String> {
    save_policy_file_at(file, &data_root())
}

pub fn save_policy_file_at(file: &PermissionFile, root: &Path) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|error| format!("无法创建数据目录：{error}"))?;
    let path = root.join(PERMISSIONS_FILE);
    let tmp = root.join(format!("{PERMISSIONS_FILE}.tmp"));
    let old = root.join(format!("{PERMISSIONS_FILE}.old"));
    let bak = root.join(format!("{PERMISSIONS_FILE}.bak"));
    let text = serde_json::to_string_pretty(file)
        .map_err(|error| format!("无法序列化权限策略：{error}"))?;
    fs::write(&tmp, text).map_err(|error| format!("无法写入权限策略临时文件：{error}"))?;
    if path.exists() {
        let _ = fs::copy(&path, &bak);
        let _ = fs::remove_file(&old);
        fs::rename(&path, &old).map_err(|error| format!("无法备份旧权限策略：{error}"))?;
    }
    match fs::rename(&tmp, &path) {
        Ok(()) => {
            let _ = fs::remove_file(&old);
            Ok(())
        }
        Err(error) => {
            let _ = fs::rename(&old, &path);
            Err(format!("无法替换权限策略文件：{error}"))
        }
    }
}

/// 应用一个档位（内部 API）。`allow_all` 只允许测试显式注入。
pub fn apply_tier_from_window(
    cli_id: &str, tier: AgentTier, confirm_token: Option<&str>, caller: TierCaller,
) -> Result<ResolvedPolicy, String> {
    apply_tier_inner(cli_id, tier, ALL_TIER_ENABLED, confirm_token, &data_root(), Some(&caller),
        |cli, old, new, token_hash| crate::agent_audit::record_tier_changed(cli, old, new, token_hash))
}

#[cfg(test)]
pub fn apply_tier_at(
    cli_id: &str, tier: AgentTier, allow_all: bool, confirm_token: Option<&str>, root: &Path,
) -> Result<ResolvedPolicy, String> {
    apply_tier_inner(cli_id, tier, allow_all, confirm_token, root, None, |cli, old, new, hash| {
        crate::agent_audit::AuditWriter::new(root.join(AUDIT_DIR_NAME))?
            .write_tier_changed(cli, old, new, hash)
    })
}

fn apply_tier_inner(
    cli_id: &str, tier: AgentTier, allow_all: bool, confirm_token: Option<&str>, root: &Path,
    caller: Option<&TierCaller>,
    audit: impl FnOnce(&str, AgentTier, AgentTier, Option<&str>) -> Result<(), String>,
) -> Result<ResolvedPolicy, String> {
    let cli_id = normalize_cli_id(cli_id);
    if cli_id != "doubao" {
        return Err(format!(
            "{cli_id} 暂无工具协议，固定严格档，不能修改权限档位。"
        ));
    }
    let _apply_guard = POLICY_LOCK.lock().map_err(|_| "权限状态不可用".to_string())?;
    let previous_tier = resolve_policy_at(&cli_id, root).tier;
    let previous_effective = if previous_tier == AgentTier::All && !all_confirmed_this_run() { AgentTier::Strict } else { previous_tier };
    if let Some(caller) = caller {
        match caller {
            TierCaller::Settings(owner) => ensure_owner_current(owner)?,
            TierCaller::Main if tier == AgentTier::Strict => {},
            _ => return Err("Only the settings window may elevate permissions".into()),
        }
    }
    let mut supported = code_supported_tiers(&cli_id);
    if !allow_all { supported.retain(|tier| *tier != AgentTier::All); }
    if !supported.contains(&tier) {
        return Err(match tier {
            AgentTier::All => "「全部」档位当前不可用。".to_string(),
            _ => format!(
                "{} 暂不支持「{}」档；当前只支持：{}。",
                cli_id,
                tier.label_zh(),
                supported
                    .iter()
                    .map(|item| item.label_zh())
                    .collect::<Vec<_>>()
                    .join(" / ")
            ),
        });
    }
    // Revoke immediately, including if token validation or persistence fails.
    ALL_CONFIRMED_THIS_RUN.store(false, Ordering::SeqCst);
    bump_epoch();
    if tier != AgentTier::All {
        if let Ok(mut session) = session_store().lock() { *session = None; }
        if let Ok(mut token) = confirm_store().lock() { *token = None; }
    }
    if tier == AgentTier::All {
        let token = confirm_token
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "启用「全部」需要一次性确认令牌。".to_string())?;
        let owner = match caller { Some(TierCaller::Settings(owner)) => Some(owner), _ => None };
        if !consume_confirm_for(token, owner) {
            return Err("「全部」确认令牌无效或已过期，请重新确认。".to_string());
        }
    }
    let path = root.join(PERMISSIONS_FILE);
    let mut file = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<PermissionFile>(&text).ok())
        .filter(|file| file.version == 1 && file.default_tier == Some(AgentTier::Strict))
        .unwrap_or_default();
    file.version = 1;
    file.default_tier = Some(AgentTier::Strict);
    let workspace = root.join("doubao-chat");
    let previous = file.by_cli.get(&cli_id).cloned().unwrap_or_default();
    file.by_cli.insert(
        cli_id.clone(),
        CliPolicy {
            tier: Some(tier),
            supported_tiers: supported.clone(),
            workspace: previous
                .workspace
                .clone()
                .or_else(|| Some(workspace.to_string_lossy().to_string())),
            read_roots: previous.read_roots.clone(),
            reason: None,
            updated_at: Some(now_rfc3339()),
        },
    );
    // dsh / local 永远 strict，写文件时也把原因写清，方便 UI 展示与审计。
    for fixed in ["dsh", "local"] {
        file.by_cli.entry(fixed.to_string()).or_insert_with(|| CliPolicy {
            tier: Some(AgentTier::Strict),
            supported_tiers: vec![AgentTier::Strict],
            workspace: None,
            read_roots: Vec::new(),
            reason: Some(if fixed == "dsh" {
                "no_tool_protocol".to_string()
            } else {
                "no_tools".to_string()
            }),
            updated_at: Some(now_rfc3339()),
        });
    }
    // Elevation must be recorded before its policy can become effective.
    // Downgrades publish first and treat audit as best effort.
    let token_hash = confirm_token.map(|token| crate::agent_tools::short_hash(token, 8));
    let mut audit = Some(audit);
    if tier > previous_effective || tier == AgentTier::All {
        audit.take().expect("audit callback")(&cli_id, previous_tier, tier, token_hash.as_deref())
            .map_err(|error| format!("Audit failed; permission was not elevated: {error}"))?;
    }
    save_policy_file_at(&file, root)?;
    bump_epoch();
    if tier == AgentTier::All { mark_all_confirmed_this_run(); }
    let policy = resolve_policy_at(&cli_id, root);
    // A slow or failed audit must never hold the policy lock after a downgrade.
    drop(_apply_guard);
    if let Some(audit) = audit {
        if let Err(error) = audit(&cli_id, previous_tier, tier, token_hash.as_deref()) {
            eprintln!("AGENT_AUDIT_WRITE_WARN event=tier_changed error={error}");
        }
    }
    Ok(policy)
}

static POLICY_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug)]
pub struct ChatPolicySnapshot {
    pub policy: ResolvedPolicy,
    pub confirmed: bool,
    pub epoch: u64,
}

pub fn chat_policy_snapshot(cli_id: &str, force_strict: bool) -> Result<ChatPolicySnapshot, String> {
    let _guard = POLICY_LOCK.lock().map_err(|_| "Permission state unavailable".to_string())?;
    let mut policy = resolve_policy(cli_id);
    let confirmed = all_confirmed_this_run();
    policy.tier = effective_chat_tier(&policy, force_strict)?;
    Ok(ChatPolicySnapshot { policy, confirmed, epoch: tier_epoch() })
}

pub fn with_current_epoch<T>(epoch: u64, f: impl FnOnce() -> T) -> Result<T, String> {
    let _guard = POLICY_LOCK.lock().map_err(|_| "Permission state unavailable".to_string())?;
    if tier_epoch() != epoch { return Err("Agent permission changed; turn aborted".to_string()); }
    Ok(f())
}

static TIER_EPOCH: AtomicU64 = AtomicU64::new(1);

pub fn tier_epoch() -> u64 {
    TIER_EPOCH.load(Ordering::SeqCst)
}

fn bump_epoch() {
    TIER_EPOCH.fetch_add(1, Ordering::SeqCst);
}

#[cfg(test)]
pub(crate) fn bump_epoch_for_test() {
    bump_epoch();
}

#[cfg(test)]
pub(crate) fn epoch_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 进程内“全部档已在本轮运行中确认”。重启后归零，必须再次确认。
static ALL_CONFIRMED_THIS_RUN: AtomicBool = AtomicBool::new(false);

pub fn mark_all_confirmed_this_run() {
    ALL_CONFIRMED_THIS_RUN.store(true, Ordering::SeqCst);
}

pub fn all_confirmed_this_run() -> bool {
    ALL_CONFIRMED_THIS_RUN.load(Ordering::SeqCst)
}

#[cfg(test)]
pub(crate) fn set_all_confirmation_for_test(value: bool) {
    ALL_CONFIRMED_THIS_RUN.store(value, Ordering::SeqCst);
}

/// 聊天前的运行时判定：重启后未确认的 `all` 不允许静默执行。
/// 计算聊天轮次的最终档位；`force_strict` 供后台视频评论等公网输入强制锁死严格档。
pub fn effective_chat_tier(
    policy: &ResolvedPolicy,
    force_strict: bool,
) -> Result<AgentTier, String> {
    if force_strict {
        Ok(AgentTier::Strict)
    } else {
        runtime_tier(policy)
    }
}

pub fn runtime_tier(policy: &ResolvedPolicy) -> Result<AgentTier, String> {
    match policy.tier {
        AgentTier::All if !all_tier_enabled() => Ok(AgentTier::Strict),
        AgentTier::All if !all_confirmed_this_run() => Err(
            "「全部」权限在应用重启后需要重新确认：请到设置 → Agent 权限重新勾选并输入确认短语，\
或先一键降级到读写 / 严格。"
                .to_string(),
        ),
        tier => Ok(tier),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettingsIdentity { label: String, generation: u64, hwnd: isize }

#[derive(Clone, Debug)]
pub enum TierCaller { Settings(SettingsIdentity), Main }

fn settings_owners() -> &'static Mutex<BTreeMap<String, SettingsIdentity>> {
    static OWNERS: OnceLock<Mutex<BTreeMap<String, SettingsIdentity>>> = OnceLock::new();
    OWNERS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

#[cfg(target_os = "windows")]
fn window_handle(window: &tauri::WebviewWindow) -> Result<isize, String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
    if hwnd == 0 { return Err("Invalid settings window".into()); }
    Ok(hwnd)
}

#[cfg(target_os = "macos")]
fn window_handle(window: &tauri::WebviewWindow) -> Result<isize, String> {
    // macOS 用 NSView 指针作为不透明窗口身份令牌（仅做同一性比较，不当 Win32 HWND 使用）。
    let ptr = window.ns_view().map_err(|error| error.to_string())?;
    if ptr.is_null() {
        return Err("Invalid settings window".into());
    }
    Ok(ptr as isize)
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn window_handle(_window: &tauri::WebviewWindow) -> Result<isize, String> {
    Err("Settings window identity is unavailable".into())
}

fn is_authorized_settings_label(label: &str) -> bool {
    crate::window_factory::SETTINGS_LABELS.contains(&label)
}

pub fn register_settings_window(window: &tauri::WebviewWindow) -> Result<SettingsIdentity, String> {
    if !is_authorized_settings_label(window.label()) {
        return Err("Unauthorized settings window".into());
    }
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let owner = SettingsIdentity { label: window.label().into(),
        generation: NEXT.fetch_add(1, Ordering::SeqCst), hwnd: window_handle(window)? };
    let _guard = POLICY_LOCK.lock().map_err(|_| "Permission state unavailable")?;
    settings_owners().lock().map_err(|_| "Window state unavailable")?
        .insert(owner.label.clone(), owner.clone());
    Ok(owner)
}

fn ensure_owner_current(owner: &SettingsIdentity) -> Result<(), String> {
    let owners = settings_owners().lock().map_err(|_| "Window state unavailable")?;
    if owners.get(&owner.label) != Some(owner) { return Err("Settings window has changed".into()); }
    #[cfg(all(target_os = "windows", not(test)))]
    {
        use windows::Win32::{Foundation::HWND, UI::WindowsAndMessaging::IsWindow};
        if !unsafe { IsWindow(Some(HWND(owner.hwnd as *mut std::ffi::c_void))) }.as_bool() {
            return Err("Settings window is no longer alive".into());
        }
    }
    Ok(())
}

pub fn settings_caller(window: &tauri::WebviewWindow) -> Result<SettingsIdentity, String> {
    if !is_authorized_settings_label(window.label()) {
        return Err("Unauthorized settings window".into());
    }
    let handle = window_handle(window)?;
    let owners = settings_owners().lock().map_err(|_| "Window state unavailable")?;
    owners.get(window.label()).filter(|owner| owner.hwnd == handle).cloned()
        .ok_or_else(|| "Settings window identity is unavailable".into())
}

pub fn tier_caller(window: &tauri::WebviewWindow) -> Result<TierCaller, String> {
    if window.label() == "main" { return Ok(TierCaller::Main); }
    settings_caller(window).map(TierCaller::Settings)
}

/// Hide invalidates outstanding confirmation; destruction also invalidates the generation.
pub fn invalidate_settings_window(owner: &SettingsIdentity, destroyed: bool) {
    let Ok(_guard) = POLICY_LOCK.lock() else { return };
    if ensure_owner_current(owner).is_err() { return; }
    if let Ok(mut session) = session_store().lock() {
        if session.as_ref().is_some_and(|entry| entry.owner.as_ref() == Some(owner)) { *session = None; }
    }
    if let Ok(mut token) = confirm_store().lock() {
        if token.as_ref().is_some_and(|entry| entry.owner.as_ref() == Some(owner)) { *token = None; }
    }
    if destroyed {
        if let Ok(mut owners) = settings_owners().lock() { owners.remove(&owner.label); }
    }
}

#[derive(Clone, Debug)]
struct ConfirmEntry {
    token: String,
    owner: Option<SettingsIdentity>,
    target: AgentTier,
    expires_at: Instant,
    used: bool,
}

fn confirm_store() -> &'static Mutex<Option<ConfirmEntry>> {
    static STORE: OnceLock<Mutex<Option<ConfirmEntry>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(None))
}

struct ConfirmSession { id: String, started: Instant, owner: Option<SettingsIdentity>, target: AgentTier }
fn session_store() -> &'static Mutex<Option<ConfirmSession>> {
    static STORE: OnceLock<Mutex<Option<ConfirmSession>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(None))
}

fn start_confirm_for(owner: Option<&SettingsIdentity>) -> Result<String, String> {
    let id = new_token();
    let mut session = session_store().lock().map_err(|_| "确认会话不可用")?;
    *session = Some(ConfirmSession { id: id.clone(), started: Instant::now(), owner: owner.cloned(), target: AgentTier::All });
    if let Ok(mut token) = confirm_store().lock() { *token = None; }
    Ok(id)
}

fn finish_confirm_for(id: &str, agreed: bool, phrase: &str, owner: Option<&SettingsIdentity>) -> Result<(String, u64), String> {
    let mut session = session_store().lock().map_err(|_| "确认会话不可用")?;
    let entry = session.as_ref().ok_or("确认会话不存在，请重新开始")?;
    if entry.id != id || entry.owner.as_ref() != owner || entry.target != AgentTier::All || !agreed || phrase.trim() != CONFIRM_PHRASE {
        return Err("请确认风险并输入确认短语".into());
    }
    let elapsed = entry.started.elapsed();
    if elapsed < Duration::from_secs(5) { return Err("请等待倒计时结束".into()); }
    if elapsed >= Duration::from_secs(300) { *session = None; return Err("确认会话已过期，请重新开始".into()); }
    *session = None;
    Ok(issue_confirm_for(CONFIRM_TTL, owner))
}

fn new_token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
    let mut hasher = Sha256::new();
    hasher.update(format!("{}-{nanos}-{counter}", std::process::id()).as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
pub fn issue_all_confirm() -> (String, u64) {
    issue_all_confirm_with_ttl(CONFIRM_TTL)
}

#[cfg(test)]
pub fn issue_all_confirm_with_ttl(ttl: Duration) -> (String, u64) {
    issue_confirm_for(ttl, None)
}

fn issue_confirm_for(ttl: Duration, owner: Option<&SettingsIdentity>) -> (String, u64) {
    let token = new_token();
    let expires_at = Instant::now() + ttl;
    if let Ok(mut guard) = confirm_store().lock() {
        *guard = Some(ConfirmEntry {
            token: token.clone(),
            owner: owner.cloned(),
            target: AgentTier::All,
            expires_at,
            used: false,
        });
    }
    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64 + ttl.as_millis() as u64)
        .unwrap_or(0);
    (token, epoch_ms)
}

#[cfg(test)]
pub fn consume_all_confirm(token: &str) -> bool { consume_confirm_for(token, None) }

fn consume_confirm_for(token: &str, owner: Option<&SettingsIdentity>) -> bool {
    let Ok(mut guard) = confirm_store().lock() else {
        return false;
    };
    let Some(entry) = guard.as_mut() else {
        return false;
    };
    if entry.used || entry.owner.as_ref() != owner || entry.target != AgentTier::All || Instant::now() >= entry.expires_at || entry.token != token.trim() {
        return false;
    }
    entry.used = true;
    true
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    pub allowed: bool,
    pub reason: &'static str,
    pub risk_flags: Vec<&'static str>,
    pub locations: Vec<String>,
}

impl Decision {
    fn allow() -> Self {
        Self {
            allowed: true,
            reason: "allowed",
            risk_flags: Vec::new(),
            locations: Vec::new(),
        }
    }

    fn deny(reason: &'static str) -> Self {
        Self {
            allowed: false,
            reason,
            risk_flags: Vec::new(),
            locations: Vec::new(),
        }
    }
}

pub struct PolicyContext<'a> {
    pub tier: AgentTier,
    pub workspace: &'a Path,
    pub read_roots: &'a [PathBuf],
    pub data_root: &'a Path,
}

fn read_decision(ctx: &PolicyContext<'_>, locations: &[String]) -> Decision {
    if locations.is_empty() {
        return Decision::deny("path_unknown");
    }
    let mut labels = Vec::new();
    for raw in locations {
        let path = match normalize_path(raw, ctx.workspace) {
            Ok(path) => path,
            Err(issue) => return Decision::deny(issue.as_str()),
        };
        if is_sensitive_path(&path, ctx.workspace, ctx.data_root) {
            return Decision::deny("sensitive_path");
        }
        let allowed_root = path_within(ctx.workspace, &path)
            || ctx.read_roots.iter().any(|root| path_within(root, &path));
        if !allowed_root {
            return Decision::deny("path_outside");
        }
        labels.push(placeholder_path(raw, ctx.workspace, ctx.data_root));
    }
    Decision {
        allowed: true,
        reason: "readonly_whitelist",
        risk_flags: Vec::new(),
        locations: labels,
    }
}

/// One normalization and self-protection check shared by every gate.
fn normalized_tool_paths(ctx: &PolicyContext<'_>, kind: ToolKind, locations: &[String]) -> Result<Vec<PathBuf>, &'static str> {
    let mut paths = Vec::with_capacity(locations.len());
    for raw in locations {
        let path = normalize_path(raw, ctx.workspace).map_err(|issue| issue.as_str())?;
        if (kind.is_write_like() || kind == ToolKind::Execute) && is_protected_path(&path, ctx.data_root) {
            return Err("self_protected");
        }
        paths.push(path);
    }
    Ok(paths)
}

fn write_decision(ctx: &PolicyContext<'_>, locations: &[String]) -> Decision {
    if locations.is_empty() {
        return Decision::deny("path_unknown");
    }
    let paths = match normalized_tool_paths(ctx, ToolKind::Edit, locations) {
        Ok(paths) => paths,
        Err(reason) => return Decision::deny(reason),
    };
    let mut labels = Vec::new();
    for (raw, path) in locations.iter().zip(paths) {
        if !path_within(ctx.workspace, &path) {
            return Decision::deny(if is_sensitive_path(&path, ctx.workspace, ctx.data_root) {
                "sensitive_path"
            } else {
                "path_outside"
            });
        }
        labels.push(placeholder_path(raw, ctx.workspace, ctx.data_root));
    }
    Decision {
        allowed: true,
        reason: "write_scope",
        risk_flags: Vec::new(),
        locations: labels,
    }
}

/// 四档 × 工具类别的核心决策。未知/缺失一律拒绝。
pub fn decide_tool(ctx: &PolicyContext<'_>, kind: ToolKind, locations: &[String]) -> Decision {
    match ctx.tier {
        AgentTier::Strict => Decision::deny("strict_all_denied"),
        AgentTier::ReadOnly => match kind {
            ToolKind::Think => Decision::allow(),
            ToolKind::Read | ToolKind::Search => read_decision(ctx, locations),
            ToolKind::Edit => Decision::deny("write_denied"),
            ToolKind::Delete => Decision::deny("delete_denied"),
            ToolKind::Move => Decision::deny("move_denied"),
            ToolKind::Execute => Decision::deny("execute_denied"),
            ToolKind::Fetch => Decision::deny("fetch_denied"),
            ToolKind::SwitchMode => Decision::deny("switch_mode_denied"),
            ToolKind::Other | ToolKind::Unknown => Decision::deny("unknown_kind"),
        },
        AgentTier::ReadWrite => match kind {
            ToolKind::Think => Decision::allow(),
            ToolKind::Read | ToolKind::Search => read_decision(ctx, locations),
            ToolKind::Edit => write_decision(ctx, locations),
            ToolKind::Delete => Decision::deny("delete_denied"),
            ToolKind::Move => Decision::deny("move_denied"),
            ToolKind::Execute => Decision::deny("execute_denied"),
            ToolKind::Fetch => Decision::deny("fetch_denied"),
            ToolKind::SwitchMode => Decision::deny("switch_mode_denied"),
            ToolKind::Other | ToolKind::Unknown => Decision::deny("unknown_kind"),
        },
        AgentTier::All => {
            if matches!(kind, ToolKind::Unknown | ToolKind::Other) { return Decision::deny("unknown_kind"); }
            if kind == ToolKind::Move && locations.len() < 2 { return Decision::deny("path_unknown"); }
            let paths = match normalized_tool_paths(ctx, kind, locations) {
                Ok(paths) => paths,
                Err(reason) => return Decision::deny(reason),
            };
            if kind == ToolKind::Move && !paths.iter().enumerate().any(|(index, path)|
                paths.iter().skip(index + 1).any(|other|
                    !path.to_string_lossy().eq_ignore_ascii_case(&other.to_string_lossy()))) {
                return Decision::deny("path_unknown");
            }
            let mut flags: Vec<&'static str> = Vec::new();
            if kind == ToolKind::Execute {
                flags.push("execute");
            }
            if kind == ToolKind::Other {
                flags.push("mcp");
            }
            let mut labels = Vec::new();
            for (raw, path) in locations.iter().zip(paths) {
                if !path_within(ctx.workspace, &path) {
                    flags.push("outside_workspace");
                }
                if is_sensitive_path(&path, ctx.workspace, ctx.data_root) {
                    flags.push("sensitive_path");
                }
                labels.push(placeholder_path(raw, ctx.workspace, ctx.data_root));
            }
            if kind.touches_paths() && labels.is_empty() && kind.is_write_like() {
                return Decision::deny("path_unknown");
            }
            Decision {
                allowed: true,
                reason: "all_allowed",
                risk_flags: flags,
                locations: labels,
            }
        }
    }
}

/// `current_mode_update` / 会话声明模式是否仍在档位允许范围。
pub fn mode_allowed(tier: AgentTier, mode_id: &str) -> bool {
    let mode = mode_id.trim().to_ascii_lowercase();
    match tier {
        AgentTier::Strict => matches!(mode.as_str(), "default" | "auto"),
        AgentTier::ReadOnly | AgentTier::ReadWrite => mode == "default",
        AgentTier::All => matches!(mode.as_str(), "default" | "auto"),
    }
}

pub fn mode_requires_default(tier: AgentTier) -> bool {
    matches!(tier, AgentTier::ReadOnly | AgentTier::ReadWrite)
}

/// 来自 `rawInput` 的 kind 归一化（部分 CLI 只在 rawInput.kind 给值）。
pub fn effective_kind(tool_kind: &str, raw_input: Option<&Value>) -> ToolKind {
    let direct = normalize_kind(tool_kind);
    if direct != ToolKind::Unknown && direct != ToolKind::Other {
        return direct;
    }
    if !tool_kind.trim().is_empty() { return direct; }
    if let Some(raw) = raw_input.and_then(Value::as_object) {
        // `name` is an ordinary argument, never a tool declaration.
        let mut declared = None;
        for key in ["kind", "tool", "toolName"] {
            if let Some(value) = raw.get(key) {
                let kind = value.as_str().map(normalize_kind).unwrap_or(ToolKind::Unknown);
                if matches!(kind, ToolKind::Unknown | ToolKind::Other) {
                    return kind;
                }
                if declared.is_some_and(|prior| prior != kind) {
                    return ToolKind::Other;
                }
                declared = Some(kind);
            }
        }
        return declared.unwrap_or(direct);
    }
    direct
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeView {
    pub current_mode: String,
    pub available_modes: Vec<String>,
    pub probed_at: String,
}

impl ProbeView {
    /// 只有 `auto` 没有 `default`：只读/读写档无法逐步确认，必须收敛到 strict。
    pub fn auto_only(&self) -> bool {
        !self.available_modes.is_empty()
            && !self
                .available_modes
                .iter()
                .any(|mode| mode.eq_ignore_ascii_case("default"))
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPermissionStatus {
    pub cli_id: String,
    pub tier: AgentTier,
    pub configured_tier: AgentTier,
    pub effective_tier: AgentTier,
    pub needs_reconfirmation: bool,
    pub supported_tiers: Vec<AgentTier>,
    pub all_tier_enabled: bool,
    pub workspace: String,
    pub read_roots: Vec<String>,
    pub reason: Option<String>,
    pub updated_at: Option<String>,
    pub probe: Option<ProbeView>,
}

fn cached_probe() -> Option<ProbeView> {
    #[cfg(not(test))]
    {
        crate::doubao_permission_probe::cached().map(|snapshot| ProbeView {
            current_mode: snapshot.current_mode,
            available_modes: snapshot.available_modes,
            probed_at: snapshot.probed_at,
        })
    }
    #[cfg(test)]
    {
        // 单元/集成测试直接编译本模块时没有 probe 子模块，纯状态映射由
        // status_from_policy 覆盖，避免测试桩依赖 Tauri 命令层。
        None
    }
}

pub fn status_for(cli_id: &str) -> AgentPermissionStatus {
    let policy = resolve_policy(cli_id);
    let probe = if policy.cli_id == "doubao" {
        cached_probe()
    } else {
        None
    };
    let audit_writable = if policy.tier != AgentTier::Strict {
        crate::agent_audit::status_for_dir(&audit_dir()).writable
    } else {
        true
    };
    status_from_policy(policy, probe, audit_writable)
}

/// 把持久化策略、最近一次探针与审计可写性合并成 UI 的有效状态。
///
/// 这里不修改磁盘上的用户配置：auto-only / 审计不可写时只降低“有效档位”，
/// 下次账号或审计恢复后仍可按原配置重新启用。
pub fn status_from_policy(
    policy: ResolvedPolicy,
    probe: Option<ProbeView>,
    audit_writable: bool,
) -> AgentPermissionStatus {
    let mut tier = policy.tier;
    let needs_reconfirmation = policy.tier == AgentTier::All && !all_confirmed_this_run();
    let mut supported_tiers = policy.supported_tiers.clone();
    let mut reason = policy.reason.clone();
    if policy.cli_id == "doubao" {
        if probe.as_ref().is_some_and(|snapshot| snapshot.auto_only()) {
            supported_tiers.retain(|item| matches!(item, AgentTier::Strict | AgentTier::All));
            if matches!(tier, AgentTier::ReadOnly | AgentTier::ReadWrite) {
                tier = AgentTier::Strict;
                reason = Some("auto_only".to_string());
            }
        }
    }
    if tier != AgentTier::Strict && !audit_writable {
        tier = AgentTier::Strict;
        supported_tiers = vec![AgentTier::Strict];
        reason = Some("audit_unwritable".to_string());
    }
    if tier == AgentTier::All && needs_reconfirmation { tier = AgentTier::Strict; }
    AgentPermissionStatus {
        cli_id: policy.cli_id,
        tier,
        configured_tier: policy.tier,
        effective_tier: tier,
        needs_reconfirmation,
        supported_tiers,
        all_tier_enabled: all_tier_enabled(),
        workspace: policy.workspace.to_string_lossy().to_string(),
        read_roots: policy
            .read_roots
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect(),
        reason,
        updated_at: policy.updated_at,
        probe,
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllConfirmView {
    pub token: String,
    pub expires_at: u64,
    pub phrase: String,
    pub ttl_seconds: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllConfirmSessionView { pub session_id: String, pub phrase: String }

#[tauri::command]
pub fn agent_permission_start_all_confirm(window: tauri::WebviewWindow) -> Result<AllConfirmSessionView, String> {
    if !all_tier_enabled() { return Err("「全部」档位当前不可用。".into()); }
    let owner = settings_caller(&window)?;
    let _guard = POLICY_LOCK.lock().map_err(|_| "Permission state unavailable")?;
    ensure_owner_current(&owner)?;
    Ok(AllConfirmSessionView { session_id: start_confirm_for(Some(&owner))?, phrase: CONFIRM_PHRASE.into() })
}

#[tauri::command]
pub fn agent_permission_status(cli_id: Option<String>) -> AgentPermissionStatus {
    status_for(cli_id.as_deref().unwrap_or("doubao"))
}

#[tauri::command]
pub fn agent_permission_request_all_confirm(window: tauri::WebviewWindow, session_id: String, agreed: bool, phrase: String) -> Result<AllConfirmView, String> {
    if !all_tier_enabled() {
        return Err("「全部」档位当前不可用。".to_string());
    }
    let owner = settings_caller(&window)?;
    let _guard = POLICY_LOCK.lock().map_err(|_| "Permission state unavailable")?;
    ensure_owner_current(&owner)?;
    let (token, expires_at) = finish_confirm_for(&session_id, agreed, &phrase, Some(&owner))?;
    Ok(AllConfirmView {
        token,
        expires_at,
        phrase: CONFIRM_PHRASE.to_string(),
        ttl_seconds: CONFIRM_TTL.as_secs(),
    })
}

/// 保存用户授权的只读目录（仅豆包；读写/全部档不会因此扩大写范围）。
pub fn set_read_roots(cli_id: &str, roots: &[String]) -> Result<ResolvedPolicy, String> {
    set_read_roots_inner(cli_id, roots, &data_root(), None, crate::agent_audit::record_read_roots_expanded)
}

pub fn set_read_roots_from_window(cli_id: &str, roots: &[String], owner: SettingsIdentity) -> Result<ResolvedPolicy, String> {
    set_read_roots_inner(cli_id, roots, &data_root(), Some(&owner), crate::agent_audit::record_read_roots_expanded)
}

#[cfg(test)]
pub fn set_read_roots_at(
    cli_id: &str,
    roots: &[String],
    root: &Path,
) -> Result<ResolvedPolicy, String> {
    set_read_roots_inner(cli_id, roots, root, None, || {
        crate::agent_audit::AuditWriter::new(root.join(AUDIT_DIR_NAME))?
            .write_audit_event("read_roots_changed", "expanded")
    })
}

fn set_read_roots_inner(cli_id: &str, roots: &[String], root: &Path, owner: Option<&SettingsIdentity>, audit: impl FnOnce() -> Result<(), String>) -> Result<ResolvedPolicy, String> {
    let _guard = POLICY_LOCK.lock().map_err(|_| "Permission state unavailable".to_string())?;
    if let Some(owner) = owner { ensure_owner_current(owner)?; }
    let cli_id = normalize_cli_id(cli_id);
    if cli_id != "doubao" {
        return Err("只有豆包 CLI 支持工具权限，DSH / 本地模型固定严格档。".to_string());
    }
    let path = root.join(PERMISSIONS_FILE);
    let mut file = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<PermissionFile>(&text).ok())
        .filter(|file| file.version == 1 && file.default_tier == Some(AgentTier::Strict))
        .unwrap_or_default();
    file.version = 1;
    file.default_tier = Some(AgentTier::Strict);
    let workspace = root.join("doubao-chat");
    let mut clean: Vec<String> = Vec::new();
    for raw in roots {
        let normalized = normalize_path(raw, &workspace)
            .map_err(|issue| format!("授权目录不合法（{}）：{}", issue.as_str(), raw.trim()))?;
        if !normalized.is_dir() {
            return Err(format!("授权目录不存在或不是文件夹：{}", normalized.display()));
        }
        if is_protected_path(&normalized, root) || is_sensitive_path(&normalized, &workspace, root)
        {
            return Err(format!(
                "该目录属于敏感或受保护路径，不能授权：{}",
                normalized.display()
            ));
        }
        let value = normalized.to_string_lossy().to_string();
        if !clean.iter().any(|item| item.eq_ignore_ascii_case(&value)) {
            clean.push(value);
        }
    }
    let entry = file.by_cli.entry("doubao".to_string()).or_insert_with(|| CliPolicy {
        tier: Some(AgentTier::Strict),
        supported_tiers: vec![AgentTier::Strict],
        workspace: Some(workspace.to_string_lossy().to_string()),
        read_roots: Vec::new(),
        reason: None,
        updated_at: None,
    });
    let changed = entry.read_roots != clean;
    let expanded = clean.iter().any(|new| !entry.read_roots.iter().any(|old| path_within(Path::new(old), Path::new(new))));
    if expanded {
        audit()?;
    }
    entry.read_roots = clean;
    entry.updated_at = Some(now_rfc3339());
    save_policy_file_at(&file, root)?;
    if changed {
        bump_epoch();
    }
    Ok(resolve_policy_at("doubao", root))
}

/// 给测试与懒加载用的公开入口：当前策略（不读取任何前端参数）。
pub fn policy_for_chat(cli_id: &str) -> ResolvedPolicy {
    resolve_policy(cli_id)
}

#[cfg(test)]
#[path = "agent_permission/tests.rs"]
mod tests;
