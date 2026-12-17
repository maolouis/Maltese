//! T-31 / T-56 关系插件 Rust 转发与客户端隐身（S6/S7）。
//!
//! 设计边界：
//! - 公网端点只存在 Rust 侧，前端 JS 只拿到 `invoke` 的结果；
//! - 只允许 T-56 白名单里的 `/v1/*`、`/v2/*` 契约端点与 `/health`，方法、查询串、
//!   请求体大小都受白名单约束，JS 不能借转发命令发起任意 URL（防 SSRF）；
//! - 端点默认只接受 `https://`：生产构建没有内置公网地址，必须由管理员在
//!   高级设置里显式填写 `https://` 端点；明文 `http://` 仅在本机回环地址 +
//!   显式开发开关 `MALTESE_RELATION_ALLOW_INSECURE_LOOPBACK=1` 时放行，
//!   供 `relation-worker` 本地联调；
//! - 网络/超时/连接错误统一脱敏成 `NET-01/02/03/04` + 本机 `request_id`，
//!   不把 reqwest 的原始 URL、IP、端口回传前端；
//! - 管理员口令只保存加盐迭代哈希，配置文件可删除重建；不硬编码任何固定口令。
//!
//! 配置文件：`%APPDATA%\com.maolouis.maltese\relation-config.json`
//! 忘记口令时删除该文件并重启 Maltese，即回到「首次设置口令 + 未配置端点」状态。

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::hash_map::RandomState,
    fs,
    hash::{BuildHasher, Hasher},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::paths;

/// 生产构建不内置公网端点：必须由管理员显式填写 `https://`。
/// 开发联调时，只有显式打开 `MALTESE_RELATION_ALLOW_INSECURE_LOOPBACK=1`
/// 才会回落到本机 `relation-worker` 默认监听地址。
const DEV_LOOPBACK_ENDPOINT: &str = "http://127.0.0.1:8787";
const ENDPOINT_ENV: &str = "MALTESE_RELATION_ENDPOINT";
const INSECURE_LOOPBACK_ENV: &str = "MALTESE_RELATION_ALLOW_INSECURE_LOOPBACK";
const CONFIG_FILE_NAME: &str = "relation-config.json";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const BODY_LIMIT_BYTES: usize = 16 * 1024;
const RESPONSE_LIMIT_BYTES: usize = 64 * 1024;
const PATH_LIMIT_BYTES: usize = 200;

const HASH_ALGORITHM: &str = "sha256-iter-v1";
const HASH_ITERATIONS: u32 = 80_000;
const PASSWORD_MIN_CHARS: usize = 8;
const PASSWORD_MAX_CHARS: usize = 128;

const MAX_FAILURES: u32 = 5;
const LOCKOUT: Duration = Duration::from_secs(30 * 60);
const ADMIN_TICKET_TTL: Duration = Duration::from_secs(15 * 60);

// ---------------------------------------------------------------------------
// 公共返回结构（Tauri IPC）
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationHttpResponse {
    pub status: u16,
    pub body: String,
    pub request_id: Option<String>,
    pub retry_after_seconds: Option<u64>,
    pub contract_version: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationProxyError {
    pub code: String,
    pub message: String,
    pub request_id: Option<String>,
    pub retry_after_seconds: Option<u64>,
}

impl RelationProxyError {
    fn new(code: &str, message: &str, request_id: Option<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.to_string(),
            request_id,
            retry_after_seconds: None,
        }
    }

    fn with_retry(mut self, seconds: u64) -> Self {
        self.retry_after_seconds = Some(seconds);
        self
    }

    fn bad_request(request_id: &str) -> Self {
        Self::new("BAD-REQ", "请求被本机安全策略拦截", Some(request_id.to_string()))
    }

    fn payload_too_large(request_id: &str) -> Self {
        Self::new("PAYLOAD-TOO-LARGE", "请求内容过大", Some(request_id.to_string()))
    }

    fn net(code: &str, request_id: &str) -> Self {
        let message = match code {
            "NET-02" => "请求超时，请稍后重试",
            "NET-03" => "服务暂时不可用，请稍后重试",
            "NET-04" => "服务返回异常，请稍后重试",
            _ => "网络不可用，请稍后重试",
        };
        Self::new(code, message, Some(request_id.to_string()))
    }

    fn config(message: &str) -> Self {
        Self::new("CONFIG-01", message, None)
    }

    /// 未配置可用端点（生产必须显式填写 https://）。
    fn unconfigured() -> Self {
        Self::new("CONFIG-02", "尚未配置服务端端点，请在高级设置里填写 https:// 地址", None)
    }

    fn auth(message: &str) -> Self {
        Self::new("AUTH-01", message, None)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminStatus {
    pub configured: bool,
    pub locked_for_seconds: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminUnlockView {
    pub ticket: String,
    pub endpoint: String,
    pub expires_in_seconds: u64,
}

// ---------------------------------------------------------------------------
// 熵 / 哈希 / 十六进制
// ---------------------------------------------------------------------------

fn entropy_bytes(label: &str, len: usize) -> Vec<u8> {
    let mut seed = Vec::with_capacity(96);
    seed.extend_from_slice(label.as_bytes());
    seed.extend_from_slice(&std::process::id().to_le_bytes());
    if let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) {
        seed.extend_from_slice(&now.as_nanos().to_le_bytes());
    }
    for _ in 0..3 {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write(&seed);
        seed.extend_from_slice(&hasher.finish().to_le_bytes());
    }
    let digest = Sha256::digest(&seed);
    digest[..len.min(digest.len())].to_vec()
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode(value: &str) -> Option<Vec<u8>> {
    if value.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(value.len() / 2);
    let bytes = value.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let high = hex_digit(pair[0])?;
        let low = hex_digit(pair[1])?;
        out.push((high << 4) | low);
    }
    Some(out)
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn is_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| hex_digit(byte).is_some())
}

/// 加盐迭代 SHA-256（不引入新 crate；本地口令门禁，不用于服务端鉴权）。
fn derive_password(password: &str, salt: &[u8], iterations: u32) -> Vec<u8> {
    let mut input = Vec::with_capacity(salt.len() + password.len());
    input.extend_from_slice(salt);
    input.extend_from_slice(password.as_bytes());
    let mut digest = Sha256::digest(&input);
    for _ in 0..iterations {
        let mut round = Vec::with_capacity(digest.len() + salt.len());
        round.extend_from_slice(&digest);
        round.extend_from_slice(salt);
        digest = Sha256::digest(&round);
    }
    digest.to_vec()
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn request_id() -> String {
    hex_encode(&entropy_bytes("relreq", 6))
}

// ---------------------------------------------------------------------------
// 配置文件
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelationConfigFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    admin: Option<AdminCredential>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdminCredential {
    algorithm: String,
    salt_hex: String,
    hash_hex: String,
    iterations: u32,
}

impl AdminCredential {
    fn create(password: &str) -> Self {
        let salt = entropy_bytes("adminsalt", 16);
        let hash = derive_password(password, &salt, HASH_ITERATIONS);
        Self {
            algorithm: HASH_ALGORITHM.to_string(),
            salt_hex: hex_encode(&salt),
            hash_hex: hex_encode(&hash),
            iterations: HASH_ITERATIONS,
        }
    }

    fn verify(&self, password: &str) -> bool {
        if self.algorithm != HASH_ALGORITHM {
            return false;
        }
        let Some(salt) = hex_decode(&self.salt_hex) else {
            return false;
        };
        let Some(expected) = hex_decode(&self.hash_hex) else {
            return false;
        };
        if expected.len() != 32 {
            return false;
        }
        let iterations = self.iterations.clamp(1_000, 500_000);
        let actual = derive_password(password, &salt, iterations);
        constant_time_eq(&expected, &actual)
    }
}

fn config_path() -> PathBuf {
    paths::legacy_root().join(CONFIG_FILE_NAME)
}

fn load_config_strict(path: &Path) -> Result<RelationConfigFile, RelationProxyError> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice::<RelationConfigFile>(&bytes)
            .map_err(|_| RelationProxyError::config("本机配置文件无法解析，请删除后重试")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(RelationConfigFile::default()),
        Err(_) => Err(RelationProxyError::config("本机配置文件不可用")),
    }
}

fn load_config_lenient(path: &Path) -> RelationConfigFile {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<RelationConfigFile>(&bytes).ok())
        .unwrap_or_default()
}

fn write_config(path: &Path, config: &RelationConfigFile) -> Result<(), RelationProxyError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| RelationProxyError::config("本机配置文件不可写"))?;
    }
    let payload = serde_json::to_vec_pretty(config)
        .map_err(|_| RelationProxyError::config("本机配置文件序列化失败"))?;
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, payload).map_err(|_| RelationProxyError::config("本机配置文件不可写"))?;
    if fs::rename(&temp, path).is_err() {
        let _ = fs::remove_file(&temp);
        return Err(RelationProxyError::config("本机配置文件不可写"));
    }
    Ok(())
}

static CONFIG_IO_LOCK: Mutex<()> = Mutex::new(());

fn config_guard() -> std::sync::MutexGuard<'static, ()> {
    CONFIG_IO_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

// ---------------------------------------------------------------------------
// 端点
// ---------------------------------------------------------------------------

/// 显式开发开关：只影响本机回环明文端点，生产构建默认关闭。
fn insecure_loopback_allowed() -> bool {
    std::env::var(INSECURE_LOOPBACK_ENV)
        .map(|raw| raw.trim() == "1")
        .unwrap_or(false)
}

fn is_loopback_host(host: &str) -> bool {
    let normalized = host.trim_matches(|ch| ch == '[' || ch == ']').to_ascii_lowercase();
    if normalized == "localhost" || normalized == "::1" {
        return true;
    }
    match normalized.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(v4)) => v4.is_loopback(),
        Ok(std::net::IpAddr::V6(v6)) => v6.is_loopback(),
        Err(_) => false,
    }
}

/// 端点校验：默认 HTTPS-only；明文只允许「回环主机 + 显式开发开关」。
fn normalize_endpoint_with(raw: &str, allow_insecure_loopback: bool) -> Result<String, RelationProxyError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 200 {
        return Err(RelationProxyError::config("服务端端点长度不合法"));
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(RelationProxyError::config("服务端端点包含非法字符"));
    }
    let url = reqwest::Url::parse(trimmed)
        .map_err(|_| RelationProxyError::config("服务端端点格式不合法"))?;
    let host = url.host_str().unwrap_or("");
    if host.is_empty() {
        return Err(RelationProxyError::config("服务端端点缺少主机名"));
    }
    match url.scheme() {
        "https" => {}
        "http" if allow_insecure_loopback && is_loopback_host(host) => {}
        "http" => {
            return Err(RelationProxyError::config(
                "服务端端点必须使用 https://；明文 http:// 仅限本机回环的开发开关",
            ));
        }
        _ => return Err(RelationProxyError::config("服务端端点必须以 https:// 开头")),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(RelationProxyError::config("服务端端点不能包含账号信息"));
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err(RelationProxyError::config("服务端端点不能包含路径或查询串"));
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

fn normalize_endpoint(raw: &str) -> Result<String, RelationProxyError> {
    normalize_endpoint_with(raw, insecure_loopback_allowed())
}

fn endpoint_from_env_with(allow_insecure_loopback: bool) -> Option<String> {
    std::env::var(ENDPOINT_ENV)
        .ok()
        .and_then(|raw| normalize_endpoint_with(&raw, allow_insecure_loopback).ok())
}

/// 生效端点：配置文件的 https 端点 > 环境变量 > 开发回环默认；否则视为未配置。
fn effective_endpoint_with(
    config: &RelationConfigFile,
    allow_insecure_loopback: bool,
) -> Result<String, RelationProxyError> {
    if let Some(raw) = config.endpoint.as_deref() {
        if let Ok(normalized) = normalize_endpoint_with(raw, allow_insecure_loopback) {
            return Ok(normalized);
        }
    }
    if let Some(from_env) = endpoint_from_env_with(allow_insecure_loopback) {
        return Ok(from_env);
    }
    if allow_insecure_loopback {
        return Ok(DEV_LOOPBACK_ENDPOINT.to_string());
    }
    Err(RelationProxyError::unconfigured())
}

fn effective_endpoint_from(config: &RelationConfigFile) -> Result<String, RelationProxyError> {
    effective_endpoint_with(config, insecure_loopback_allowed())
}

fn config_endpoint() -> Result<String, RelationProxyError> {
    effective_endpoint_with(&load_config_lenient(&config_path()), insecure_loopback_allowed())
}

// ---------------------------------------------------------------------------
// 路径 / 方法白名单（防 SSRF）
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct ValidatedRoute {
    method: reqwest::Method,
    path: String,
    label: &'static str,
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) {
            *byte == b'-'
        } else {
            hex_digit(*byte).is_some()
        }
    })
}

fn parse_method(raw: &str) -> Option<reqwest::Method> {
    match raw {
        "GET" => Some(reqwest::Method::GET),
        "POST" => Some(reqwest::Method::POST),
        "PUT" => Some(reqwest::Method::PUT),
        "DELETE" => Some(reqwest::Method::DELETE),
        _ => None,
    }
}

fn validate_route(
    method_raw: &str,
    raw_path: &str,
    body: Option<&str>,
    request_id: &str,
) -> Result<ValidatedRoute, RelationProxyError> {
    let method = parse_method(method_raw).ok_or_else(|| RelationProxyError::bad_request(request_id))?;
    if raw_path.is_empty()
        || raw_path.len() > PATH_LIMIT_BYTES
        || !raw_path.starts_with('/')
        || raw_path.contains('\\')
        || raw_path.contains('%')
        || raw_path.contains('@')
        || raw_path.contains(':')
        || raw_path.contains('#')
        || raw_path.contains('&')
        || raw_path
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(RelationProxyError::bad_request(request_id));
    }

    let mut pieces = raw_path.splitn(2, '?');
    let path_part = pieces.next().unwrap_or("");
    let query = pieces.next();
    if raw_path.matches('?').count() > 1 {
        return Err(RelationProxyError::bad_request(request_id));
    }
    if path_part.contains("//") || path_part.ends_with('/') && path_part != "/" {
        return Err(RelationProxyError::bad_request(request_id));
    }
    let segments: Vec<&str> = path_part.trim_start_matches('/').split('/').collect();
    if segments.iter().any(|segment| segment.is_empty() || *segment == "." || *segment == "..") {
        return Err(RelationProxyError::bad_request(request_id));
    }

    let route_label = match (method.as_str(), segments.as_slice()) {
        ("GET", ["health"]) => "GET /health",
        // T-56：旧 invite/accept 已由服务端 426 关闭，客户端只走 v2 账号 + 双向配对。
        ("POST", ["v2", "auth", "register"]) => "POST /v2/auth/register",
        ("POST", ["v2", "auth", "login"]) => "POST /v2/auth/login",
        ("POST", ["v2", "auth", "recover"]) => "POST /v2/auth/recover",
        ("POST", ["v2", "auth", "attach"]) => "POST /v2/auth/attach",
        ("POST", ["v1", "auth", "refresh"]) => "POST /v1/auth/refresh",
        ("POST", ["v1", "pairing", "code"]) => "POST /v1/pairing/code",
        ("DELETE", ["v1", "pairing", "code"]) => "DELETE /v1/pairing/code",
        ("POST", ["v1", "pairing", "claims"]) => "POST /v1/pairing/claims",
        ("GET", ["v1", "pairing", "candidates"]) => "GET /v1/pairing/candidates",
        ("POST", ["v1", "pairing", "candidates", id, "confirm"]) if is_uuid(id) => {
            "POST /v1/pairing/candidates/:id/confirm"
        }
        ("POST", ["v1", "pairing", "candidates", id, "cancel"]) if is_uuid(id) => {
            "POST /v1/pairing/candidates/:id/cancel"
        }
        ("POST", ["v1", "pairing", "candidates", id, "reject"]) if is_uuid(id) => {
            "POST /v1/pairing/candidates/:id/reject"
        }
        ("GET", ["v1", "relations"]) => "GET /v1/relations",
        ("DELETE", ["v1", "relations", id]) if is_uuid(id) => "DELETE /v1/relations/:id",
        ("POST", ["v1", "blocks", id]) if is_uuid(id) => "POST /v1/blocks/:id",
        ("POST", ["v1", "reports"]) => "POST /v1/reports",
        ("POST", ["v1", "soccer", "matches"]) => "POST /v1/soccer/matches",
        ("GET", ["v1", "soccer", "matches", "active"]) => "GET /v1/soccer/matches/active",
        ("GET", ["v1", "soccer", "matches", id]) if is_uuid(id) => "GET /v1/soccer/matches/:id",
        ("POST", ["v1", "soccer", "matches", id, "act"]) if is_uuid(id) => "POST /v1/soccer/matches/:id/act",
        ("POST", ["v1", "soccer", "matches", id, "resign"]) if is_uuid(id) => "POST /v1/soccer/matches/:id/resign",
        ("POST", ["v1", "soccer", "matches", id, "accept"]) if is_uuid(id) => "POST /v1/soccer/matches/:id/accept",
        ("POST", ["v1", "soccer", "matches", id, "reject"]) if is_uuid(id) => "POST /v1/soccer/matches/:id/reject",
        ("POST", ["v1", "soccer", "matches", id, "cancel"]) if is_uuid(id) => "POST /v1/soccer/matches/:id/cancel",
        ("DELETE", ["v1", "devices", id]) if is_uuid(id) => "DELETE /v1/devices/:id",
        ("PUT", ["v1", "presence"]) => "PUT /v1/presence",
        ("GET", ["v1", "presence", id]) if is_uuid(id) => "GET /v1/presence/:id",
        ("POST", ["v1", "rtc", "sessions"]) => "POST /v1/rtc/sessions",
        ("POST", ["v1", "rtc", "sessions", id, "signals"]) if is_uuid(id) => {
            "POST /v1/rtc/sessions/:id/signals"
        }
        ("GET", ["v1", "rtc", "sessions", id, "signals"]) if is_uuid(id) => {
            "GET /v1/rtc/sessions/:id/signals"
        }
        ("POST", ["v1", "rtc", "sessions", id, "close"]) if is_uuid(id) => {
            "POST /v1/rtc/sessions/:id/close"
        }
        ("GET", ["v1", "reminders"]) => "GET /v1/reminders",
        ("PUT", ["v1", "reminders"]) => "PUT /v1/reminders",
        ("DELETE", ["v1", "reminders", id]) if is_uuid(id) => "DELETE /v1/reminders/:id",
        _ => return Err(RelationProxyError::bad_request(request_id)),
    };

    match (route_label, query) {
        ("GET /v1/soccer/matches/active", Some(raw)) if raw.strip_prefix("relation_id=").is_some_and(is_uuid) => {}
        ("GET /v1/soccer/matches/active", _) => return Err(RelationProxyError::bad_request(request_id)),
        ("GET /v1/presence/:id" | "GET /v1/rtc/sessions/:id/signals", Some(raw)) if valid_since_seq(raw) => {}
        (_, Some(_)) => return Err(RelationProxyError::bad_request(request_id)),
        (_, None) => {}
    }

    if body.is_some() && method != reqwest::Method::POST && method != reqwest::Method::PUT {
        return Err(RelationProxyError::bad_request(request_id));
    }
    if let Some(payload) = body {
        if payload.len() > BODY_LIMIT_BYTES {
            return Err(RelationProxyError::payload_too_large(request_id));
        }
    }

    let full_path = match query {
        Some(value) => format!("{path_part}?{value}"),
        None => path_part.to_string(),
    };
    Ok(ValidatedRoute {
        method,
        path: full_path,
        label: route_label,
    })
}

fn valid_since_seq(raw: &str) -> bool {
    let Some(value) = raw.strip_prefix("since_seq=") else {
        return false;
    };
    if value.is_empty() || value.len() > 10 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    value.parse::<u32>().is_ok()
}

fn safe_header_value(value: Option<&str>, fallback: &str, max: usize) -> String {
    match value.map(str::trim) {
        Some(candidate)
            if !candidate.is_empty()
                && candidate.len() <= max
                && candidate
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-')) =>
        {
            candidate.to_string()
        }
        _ => fallback.to_string(),
    }
}

// ---------------------------------------------------------------------------
// 网络客户端（复用连接池；不跟随重定向；不走系统代理）
// ---------------------------------------------------------------------------

static HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn http_client() -> Result<&'static reqwest::Client, RelationProxyError> {
    if let Some(client) = HTTP_CLIENT.get() {
        return Ok(client);
    }
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .user_agent(concat!("Maltese-Relation/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| RelationProxyError::net("NET-01", "client-init"))?;
    let _ = HTTP_CLIENT.set(client);
    Ok(HTTP_CLIENT.get().expect("http client initialized"))
}

fn header_value(headers: &reqwest::header::HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .map(str::to_string)
}

#[tauri::command]
pub async fn relation_request(
    method: String,
    path: String,
    body: Option<String>,
    token: Option<String>,
    platform: Option<String>,
    app_version: Option<String>,
) -> Result<RelationHttpResponse, RelationProxyError> {
    let request_id = request_id();
    let route = validate_route(&method, &path, body.as_deref(), &request_id)?;
    if let Some(candidate) = token.as_deref() {
        if !is_hex64(candidate) {
            return Err(RelationProxyError::bad_request(&request_id));
        }
    }

    let endpoint = config_endpoint()?;
    let client = http_client()?;
    let url = format!("{endpoint}{}", route.path);
    let started = Instant::now();

    let mut builder = client
        .request(route.method.clone(), &url)
        .header("accept", "application/json")
        .header(
            "x-maltese-platform",
            safe_header_value(platform.as_deref(), "unknown", 32),
        )
        .header(
            "x-maltese-app-version",
            safe_header_value(app_version.as_deref(), env!("CARGO_PKG_VERSION"), 32),
        );
    if let Some(payload) = body.as_ref() {
        builder = builder
            .header("content-type", "application/json")
            .body(payload.clone());
    }
    if let Some(secret) = token.as_ref() {
        builder = builder.bearer_auth(secret);
    }

    let response = match builder.send().await {
        Ok(response) => response,
        Err(error) => {
            let code = if error.is_timeout() { "NET-02" } else { "NET-01" };
            eprintln!(
                "[relation-proxy] {} {} code={} ms={}",
                route.label,
                "request_failed",
                code,
                started.elapsed().as_millis()
            );
            return Err(RelationProxyError::net(code, &request_id));
        }
    };

    let status = response.status();
    if status.is_redirection() {
        return Err(RelationProxyError::net("NET-03", &request_id));
    }

    let response_request_id = header_value(response.headers(), "x-request-id");
    let retry_after_seconds = header_value(response.headers(), "retry-after")
        .and_then(|value| value.parse::<u64>().ok());
    let contract_version = header_value(response.headers(), "x-contract-version");

    let mut collected = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(bytes) => bytes,
            Err(_) => return Err(RelationProxyError::net("NET-04", &request_id)),
        };
        if collected.len() + chunk.len() > RESPONSE_LIMIT_BYTES {
            return Err(RelationProxyError::net("NET-04", &request_id));
        }
        collected.extend_from_slice(&chunk);
    }
    let body_text = String::from_utf8(collected)
        .map_err(|_| RelationProxyError::net("NET-04", &request_id))?;

    eprintln!(
        "[relation-proxy] {} status={} ms={}",
        route.label,
        status.as_u16(),
        started.elapsed().as_millis()
    );

    Ok(RelationHttpResponse {
        status: status.as_u16(),
        body: body_text,
        request_id: response_request_id,
        retry_after_seconds,
        contract_version,
    })
}

// ---------------------------------------------------------------------------
// 管理员口令门（本机 UX 门禁，不是服务端鉴权）
// ---------------------------------------------------------------------------

#[derive(Default)]
struct AdminGate {
    ticket: Option<String>,
    ticket_at: Option<Instant>,
    failures: u32,
    locked_until: Option<Instant>,
}

impl AdminGate {
    fn locked_for_seconds(&self) -> u64 {
        match self.locked_until {
            Some(until) => {
                let now = Instant::now();
                if now >= until {
                    0
                } else {
                    (until - now).as_secs().max(1)
                }
            }
            None => 0,
        }
    }

    fn check_lockout(&mut self) -> Result<(), RelationProxyError> {
        let Some(until) = self.locked_until else {
            return Ok(());
        };
        let now = Instant::now();
        if now < until {
            let remaining = (until - now).as_secs().max(1);
            return Err(RelationProxyError::auth("尝试次数过多，请稍后再试").with_retry(remaining));
        }
        self.locked_until = None;
        self.failures = 0;
        Ok(())
    }

    fn record_failure(&mut self) -> bool {
        self.failures += 1;
        if self.failures >= MAX_FAILURES {
            self.locked_until = Some(Instant::now() + LOCKOUT);
            return true;
        }
        false
    }

    fn issue_ticket(&mut self) -> String {
        let ticket = hex_encode(&entropy_bytes("adminticket", 16));
        self.ticket = Some(ticket.clone());
        self.ticket_at = Some(Instant::now());
        ticket
    }

    fn require_ticket(&mut self, ticket: &str) -> Result<(), RelationProxyError> {
        let valid = self
            .ticket
            .as_deref()
            .zip(self.ticket_at)
            .map(|(active, at)| active == ticket && at.elapsed() < ADMIN_TICKET_TTL)
            .unwrap_or(false);
        if !valid {
            self.ticket = None;
            self.ticket_at = None;
            return Err(RelationProxyError::auth("管理员会话已锁定，请重新解锁"));
        }
        self.ticket_at = Some(Instant::now());
        Ok(())
    }
}

static ADMIN_GATE: Mutex<AdminGate> = Mutex::new(AdminGate {
    ticket: None,
    ticket_at: None,
    failures: 0,
    locked_until: None,
});

fn admin_guard() -> std::sync::MutexGuard<'static, AdminGate> {
    ADMIN_GATE.lock().unwrap_or_else(|error| error.into_inner())
}

fn authenticate(
    gate: &mut AdminGate,
    path: &Path,
    password: &str,
) -> Result<RelationConfigFile, RelationProxyError> {
    gate.check_lockout()?;
    let config = load_config_strict(path)?;
    let Some(credential) = config.admin.as_ref() else {
        return Err(RelationProxyError::auth("尚未设置管理员口令"));
    };
    if credential.verify(password) {
        gate.failures = 0;
        return Ok(config);
    }
    if gate.record_failure() {
        let remaining = gate.locked_for_seconds();
        return Err(RelationProxyError::auth("尝试次数过多，请稍后再试").with_retry(remaining));
    }
    Err(RelationProxyError::auth("管理员口令不正确"))
}

fn validate_new_password(password: &str) -> Result<(), RelationProxyError> {
    let chars = password.chars().count();
    if !(PASSWORD_MIN_CHARS..=PASSWORD_MAX_CHARS).contains(&chars) || password.trim().is_empty() {
        return Err(RelationProxyError::auth("管理员口令需为 8–128 位字符"));
    }
    Ok(())
}

fn set_admin_password(
    gate: &mut AdminGate,
    path: &Path,
    current: Option<&str>,
    next: &str,
) -> Result<AdminStatus, RelationProxyError> {
    validate_new_password(next)?;
    gate.check_lockout()?;
    let mut config = load_config_strict(path)?;
    if config.admin.is_some() {
        let Some(current) = current else {
            return Err(RelationProxyError::auth("需要输入当前管理员口令"));
        };
        authenticate(gate, path, current)?;
        config = load_config_strict(path)?;
    }
    config.version = 1;
    config.admin = Some(AdminCredential::create(next));
    write_config(path, &config)?;
    gate.failures = 0;
    gate.locked_until = None;
    Ok(AdminStatus {
        configured: true,
        locked_for_seconds: 0,
    })
}

fn reset_admin_password(
    gate: &mut AdminGate,
    path: &Path,
    ticket: &str,
) -> Result<AdminStatus, RelationProxyError> {
    gate.require_ticket(ticket)?;
    let mut config = load_config_strict(path)?;
    config.admin = None;
    write_config(path, &config)?;
    gate.ticket = None;
    gate.ticket_at = None;
    Ok(AdminStatus {
        configured: false,
        locked_for_seconds: 0,
    })
}

fn change_endpoint_with_ticket(
    gate: &mut AdminGate,
    path: &Path,
    ticket: &str,
    endpoint: &str,
) -> Result<String, RelationProxyError> {
    gate.require_ticket(ticket)?;
    let normalized = normalize_endpoint(endpoint)?;
    let mut config = load_config_strict(path)?;
    config.version = 1;
    config.endpoint = Some(normalized.clone());
    write_config(path, &config)?;
    Ok(normalized)
}

#[tauri::command]
pub fn relation_admin_status() -> Result<AdminStatus, RelationProxyError> {
    let gate = admin_guard();
    let _io = config_guard();
    let config = load_config_strict(&config_path())?;
    Ok(AdminStatus {
        configured: config.admin.is_some(),
        locked_for_seconds: gate.locked_for_seconds(),
    })
}

#[tauri::command]
pub fn relation_admin_unlock(password: String) -> Result<AdminUnlockView, RelationProxyError> {
    let mut gate = admin_guard();
    let _io = config_guard();
    let path = config_path();
    let config = authenticate(&mut gate, &path, &password)?;
    let ticket = gate.issue_ticket();
    Ok(AdminUnlockView {
        ticket,
        endpoint: effective_endpoint_from(&config).unwrap_or_default(),
        expires_in_seconds: ADMIN_TICKET_TTL.as_secs(),
    })
}

#[tauri::command]
pub fn relation_admin_set_password(
    current_password: Option<String>,
    next_password: String,
) -> Result<AdminStatus, RelationProxyError> {
    let mut gate = admin_guard();
    let _io = config_guard();
    let path = config_path();
    set_admin_password(&mut gate, &path, current_password.as_deref(), &next_password)
}

#[tauri::command]
pub fn relation_admin_set_endpoint(
    ticket: String,
    endpoint: String,
) -> Result<String, RelationProxyError> {
    let mut gate = admin_guard();
    let _io = config_guard();
    let path = config_path();
    change_endpoint_with_ticket(&mut gate, &path, &ticket, &endpoint)
}

#[tauri::command]
pub fn relation_admin_reset(ticket: String) -> Result<AdminStatus, RelationProxyError> {
    let mut gate = admin_guard();
    let _io = config_guard();
    let path = config_path();
    reset_admin_password(&mut gate, &path, &ticket)
}

#[tauri::command]
pub fn relation_admin_lock(ticket: Option<String>) -> Result<(), RelationProxyError> {
    let mut gate = admin_guard();
    if let Some(candidate) = ticket.as_deref() {
        if gate.ticket.as_deref() == Some(candidate) {
            gate.ticket = None;
            gate.ticket_at = None;
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "relation_proxy_tests.rs"]
mod tests;
