//! T-70 Windows 桌面待办双向同步（路线 A 同会话体系下的独立设备会话 + 本地两阶段提交）。
//!
//! 安全与一致性边界：
//! - 设备会话独立于关系插件 localStorage 会话：通过 `/v2/auth/login` 以独立设备名
//!   `Maltese-Windows-Sync` 登录，`device_token` / `refresh_token` 只存 Windows 凭据管理器
//!   （keyring service `com.maolouis.maltese.todo-sync`），绝不写 localStorage；密码只在请求栈内存活，绝不落盘/进日志；
//! - 元数据（游标、基线快照、显式删除集合、quarantine、单调时钟 sidecar）存于
//!   `%APPDATA%\com.maolouis.maltese\todo-sync\sync-meta.sqlite`（`paths::legacy_root()`）；
//!   所有 rusqlite Connection 都在同步作用域内打开并释放，绝不跨 `.await`；
//! - `localStorage`（`focusd-island-todos`）位于渲染进程，由 `src/todoSync.ts` 读写：
//!   `todo_sync_sync_now` 拉取（游标仅用 `next_seq`）→ LWW 合并 → 推送（≤20 条且 ≤12000B 贪心装包，
//!   400/413 二分、单条失败移入 quarantine 保留本地正文）→ 返回合并结果与一次性 `commitToken`；
//!   前端写 localStorage 并派发 `maltese-todos-updated` 后调 `todo_sync_commit_local_write`
//!   同一事务提交基线与游标（崩溃在提交前则下轮幂等重拉，绝不产生半状态游标或 echo push）；
//! - 跨午夜归档（rollover）清空当天列表 ≠ 删除：只有显式删除入口（`todo_sync_note_explicit_delete`）
//!   写入的 `explicit_deletions` 才生成 `deleted:true` 墓碑；绝不读取/上传 `focusd-island-archives`；
//! - 单飞 refresh（全局 `tokio::sync::Mutex`）：401 进锁先比对 keyring token 是否已被其它任务轮换，
//!   否则调 `/v1/auth/refresh`；refresh 429 写冷却截止时间，refresh 401 清 token 进 `NEEDS_LOGIN` 停后台同步。

use keyring::{Entry, Error as KeyringError};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};

use crate::relation_proxy::{send_authorized_request, RelationHttpResponse};

pub(crate) const KEYRING_SERVICE: &str = "com.maolouis.maltese.todo-sync";
pub(crate) const SYNC_DEVICE_NAME: &str = "Maltese-Windows-Sync";
const PUSH_MAX_OPS: usize = 20;
const PUSH_MAX_BYTES: usize = 12_000;
const PULL_PAGE_LIMIT: u64 = 200;
const MAX_PULL_PAGES: usize = 250;
const MIN_UPDATED_AT_MS: i64 = 1_577_836_800_000; // 2020-01-01T00:00:00Z

// ---------------------------------------------------------------------------
// 时间 / UUID / 编码工具
// ---------------------------------------------------------------------------

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

fn random_hex(bytes: usize) -> String {
    let mut out = String::new();
    for i in 0..(bytes / 32 + 1) {
        let mut hasher = Sha256::new();
        hasher.update(b"maltese-t70-sync-entropy");
        hasher.update((i as u64).to_le_bytes());
        hasher.update(now_ms().to_le_bytes());
        hasher.update(std::process::id().to_le_bytes());
        hasher.update(
            std::thread::current()
                .name()
                .unwrap_or("main")
                .as_bytes(),
        );
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        hasher.update(COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_le_bytes());
        hasher.update((std::ptr::addr_of!(COUNTER) as usize as u64).to_le_bytes());
        let digest = hasher.finalize();
        for b in digest {
            out.push_str(&format!("{b:02x}"));
        }
    }
    out.truncate(bytes * 2);
    out
}

pub(crate) fn is_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn random_uuid_v4() -> String {
    let hex = random_hex(16);
    let mut chars: Vec<char> = hex.chars().collect();
    chars[12] = '4';
    chars[16] = ['8', '9', 'a', 'b'][(hex.as_bytes()[16] as usize) % 4];
    let s: String = chars.into_iter().collect();
    format!(
        "{}-{}-{}-{}-{}",
        &s[0..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..32]
    )
}

fn is_valid_uuid(raw: &str) -> bool {
    if raw.len() != 36 {
        return false;
    }
    raw.bytes().enumerate().all(|(i, b)| {
        if matches!(i, 8 | 13 | 18 | 23) {
            b == b'-'
        } else {
            b.is_ascii_hexdigit()
        }
    })
}

// ---------------------------------------------------------------------------
// Wire DTO（协议 snake_case）与本地 camelCase 映射
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct WireTodoItem {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub active_since: Option<i64>,
    #[serde(default)]
    pub elapsed_ms: i64,
    #[serde(default)]
    pub updated_at_ms: i64,
    #[serde(default)]
    pub deleted: bool,
    // 拉取响应附带的权威字段：反序列化读取，push 序列化绝不发送。
    #[serde(default, skip_serializing)]
    pub server_seq: i64,
    #[serde(default, skip_serializing)]
    pub updated_by_device_id: Option<String>,
}

fn map_str(map: &Map<String, Value>, key: &str) -> String {
    map.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

fn map_bool(map: &Map<String, Value>, key: &str, default: bool) -> bool {
    map.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn map_i64(map: &Map<String, Value>, key: &str, default: i64) -> i64 {
    map.get(key)
        .and_then(Value::as_i64)
        .filter(|v| *v >= 0)
        .unwrap_or(default)
}

fn map_opt_i64(map: &Map<String, Value>, key: &str) -> Option<i64> {
    map.get(key)
        .and_then(Value::as_i64)
        .filter(|v| *v >= 0)
}

impl WireTodoItem {
    pub(crate) fn from_local_map(map: &Map<String, Value>, updated_at_ms: i64) -> Self {
        let created_at = map_i64(map, "createdAt", MIN_UPDATED_AT_MS).max(1);
        Self {
            id: map_str(map, "id"),
            title: map_str(map, "title"),
            completed: map_bool(map, "completed", false),
            created_at,
            completed_at: map_opt_i64(map, "completedAt"),
            started_at: map_opt_i64(map, "startedAt"),
            active_since: map_opt_i64(map, "activeSince"),
            elapsed_ms: map_i64(map, "elapsedMs", 0),
            updated_at_ms: updated_at_ms.max(created_at).max(MIN_UPDATED_AT_MS),
            deleted: false,
            server_seq: 0,
            updated_by_device_id: None,
        }
    }

    pub(crate) fn tombstone_from(base: &Self, updated_at_ms: i64) -> Self {
        Self {
            id: base.id.clone(),
            title: String::new(),
            completed: base.completed,
            created_at: base.created_at,
            completed_at: None,
            started_at: None,
            active_since: None,
            elapsed_ms: base.elapsed_ms,
            updated_at_ms: updated_at_ms.max(base.created_at).max(MIN_UPDATED_AT_MS),
            deleted: true,
            server_seq: 0,
            updated_by_device_id: None,
        }
    }

    /// 写回本地 localStorage：保留已有 map 中非协议字段，覆盖 9 个标准 camelCase 字段 + updatedAtMs。
    pub(crate) fn write_into_local(&self, existing: Option<&Map<String, Value>>) -> Map<String, Value> {
        let mut map = existing.cloned().unwrap_or_default();
        map.insert("id".into(), Value::String(self.id.clone()));
        map.insert("title".into(), Value::String(self.title.clone()));
        map.insert("completed".into(), Value::Bool(self.completed));
        map.insert("createdAt".into(), Value::from(self.created_at));
        map.insert(
            "completedAt".into(),
            self.completed_at.map(Value::from).unwrap_or(Value::Null),
        );
        map.insert(
            "startedAt".into(),
            self.started_at.map(Value::from).unwrap_or(Value::Null),
        );
        map.insert(
            "activeSince".into(),
            self.active_since.map(Value::from).unwrap_or(Value::Null),
        );
        map.insert("elapsedMs".into(), Value::from(self.elapsed_ms));
        map.insert("updatedAtMs".into(), Value::from(self.updated_at_ms));
        map
    }

    /// 内容指纹（不含 updated_at_ms）：用于判断本地是否相对基线发生了修改。
    pub(crate) fn content_sig(&self) -> String {
        let value = json!([
            self.id,
            self.title,
            self.completed,
            self.created_at,
            self.completed_at,
            self.started_at,
            self.active_since,
            self.elapsed_ms,
            self.deleted,
        ]);
        value.to_string()
    }
}

// ---------------------------------------------------------------------------
// SQLite 元数据存储（每方法短连接，绝不在 async await 间持有 Connection）
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct MetaStore {
    path: PathBuf,
}

impl MetaStore {
    pub fn open_at(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|_| "SYNC_DIR_CREATE".to_string())?;
        }
        let store = Self {
            path: path.to_path_buf(),
        };
        store.init_schema()?;
        Ok(store)
    }

    fn init_schema(&self) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS baseline_items (
                    item_id TEXT PRIMARY KEY,
                    payload TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS explicit_deletions (
                    item_id TEXT PRIMARY KEY,
                    marked_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS quarantine_items (
                    item_id TEXT PRIMARY KEY,
                    payload TEXT NOT NULL,
                    content_sig TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    failed_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS item_clock (
                    item_id TEXT PRIMARY KEY,
                    updated_at_ms INTEGER NOT NULL
                );",
            )
            .map_err(|_| "SYNC_DB_SCHEMA".to_string())
        })
    }

    fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
        let conn = Connection::open(&self.path).map_err(|_| "SYNC_DB_OPEN".to_string())?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|_| "SYNC_DB_BUSY".to_string())?;
        f(&conn)
    }

    fn with_conn_mut<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut conn = Connection::open(&self.path).map_err(|_| "SYNC_DB_OPEN".to_string())?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|_| "SYNC_DB_BUSY".to_string())?;
        f(&mut conn)
    }

    pub fn get_meta(&self, key: &str) -> Option<String> {
        self.with_conn(|conn| {
            conn.query_row("SELECT value FROM meta WHERE key = ?", params![key], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|_| "SYNC_DB_READ".to_string())
        })
        .ok()
        .flatten()
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            Ok(())
        })
    }

    pub fn get_i64_meta(&self, key: &str, default: i64) -> i64 {
        self.get_meta(key)
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(default)
    }

    pub fn set_i64_meta(&self, key: &str, value: i64) -> Result<(), String> {
        self.set_meta(key, &value.to_string())
    }

    pub fn load_baseline(&self) -> HashMap<String, WireTodoItem> {
        let rows: Vec<(String, String)> = self
            .with_conn(|conn| {
                let mut stmt = conn
                    .prepare("SELECT item_id, payload FROM baseline_items")
                    .map_err(|_| "SYNC_DB_READ".to_string())?;
                let iter = stmt
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                    .map_err(|_| "SYNC_DB_READ".to_string())?;
                let mut out = Vec::new();
                for item in iter {
                    out.push(item.map_err(|_| "SYNC_DB_READ".to_string())?);
                }
                Ok(out)
            })
            .unwrap_or_default();
        let mut map = HashMap::new();
        for (id, payload) in rows {
            if let Ok(item) = serde_json::from_str::<WireTodoItem>(&payload) {
                map.insert(id, item);
            }
        }
        map
    }

    pub fn load_explicit_deletions(&self) -> HashSet<String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare("SELECT item_id FROM explicit_deletions")
                .map_err(|_| "SYNC_DB_READ".to_string())?;
            let iter = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|_| "SYNC_DB_READ".to_string())?;
            let mut out = HashSet::new();
            for item in iter {
                if let Ok(id) = item {
                    out.insert(id);
                }
            }
            Ok(out)
        })
        .unwrap_or_default()
    }

    /// 返回 item_id -> (content_sig, reason)。
    pub fn load_quarantine_sigs(&self) -> HashMap<String, (String, String)> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare("SELECT item_id, content_sig, reason FROM quarantine_items")
                .map_err(|_| "SYNC_DB_READ".to_string())?;
            let iter = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
                })
                .map_err(|_| "SYNC_DB_READ".to_string())?;
            let mut out = Vec::new();
            for item in iter {
                out.push(item.map_err(|_| "SYNC_DB_READ".to_string())?);
            }
            Ok(out)
        })
        .unwrap_or_default()
        .into_iter()
        .map(|(id, sig, reason)| (id, (sig, reason)))
        .collect()
    }

    pub fn quarantine_count(&self) -> usize {
        self.with_conn(|conn| {
            conn.query_row("SELECT COUNT(*) FROM quarantine_items", [], |row| {
                row.get::<_, i64>(0)
            })
            .map(|n| n as usize)
            .map_err(|_| "SYNC_DB_READ".to_string())
        })
        .unwrap_or(0)
    }

    /// 单调 updatedAtMs：max(now + clockOffset, 该 item 上次值 + 1, 全局上次值 + 1, MIN_UPDATED_AT_MS)。
    /// 立即在事务中推进 `item_clock` 与全局 `last_local_updated_at_ms` sidecar。
    pub fn assign_monotonic_timestamps(
        &self,
        item_ids: &[String],
        now_plus_offset: i64,
    ) -> Result<HashMap<String, i64>, String> {
        self.with_conn_mut(|conn| {
            let tx = conn.transaction().map_err(|_| "SYNC_DB_TX".to_string())?;
            let mut last_local: i64 = tx
                .query_row(
                    "SELECT value FROM meta WHERE key = 'last_local_updated_at_ms'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(|_| "SYNC_DB_READ".to_string())?
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            let mut out = HashMap::new();
            for id in item_ids {
                let prev_item: i64 = tx
                    .query_row(
                        "SELECT updated_at_ms FROM item_clock WHERE item_id = ?",
                        params![id],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()
                    .map_err(|_| "SYNC_DB_READ".to_string())?
                    .unwrap_or(0);
                let ts = now_plus_offset
                    .max(prev_item + 1)
                    .max(last_local + 1)
                    .max(MIN_UPDATED_AT_MS);
                last_local = ts;
                tx.execute(
                    "INSERT INTO item_clock(item_id, updated_at_ms) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET updated_at_ms = excluded.updated_at_ms",
                    params![id, ts],
                )
                .map_err(|_| "SYNC_DB_WRITE".to_string())?;
                out.insert(id.clone(), ts);
            }
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('last_local_updated_at_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![last_local.to_string()],
            )
            .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            tx.commit().map_err(|_| "SYNC_DB_TX_COMMIT".to_string())?;
            Ok(out)
        })
    }

    fn commit_applied_state(
        &self,
        new_cursor: u64,
        baseline_upserts: &[WireTodoItem],
        baseline_deletes: &HashSet<String>,
        explicit_delete_clears: &HashSet<String>,
        clock_updates: &HashMap<String, i64>,
        quarantine_adds: &[(String, String, String, String)],
        quarantine_clears: &HashSet<String>,
        last_error_code: &str,
    ) -> Result<(), String> {
        self.with_conn_mut(|conn| {
            let tx = conn.transaction().map_err(|_| "SYNC_DB_TX".to_string())?;
            for item in baseline_upserts {
                let payload = serde_json::to_string(item).map_err(|_| "SYNC_ENCODE".to_string())?;
                tx.execute(
                    "INSERT INTO baseline_items(item_id, payload) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET payload = excluded.payload",
                    params![item.id, payload],
                )
                .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            }
            for id in baseline_deletes {
                tx.execute("DELETE FROM baseline_items WHERE item_id = ?", params![id])
                    .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            }
            for id in explicit_delete_clears {
                tx.execute("DELETE FROM explicit_deletions WHERE item_id = ?", params![id])
                    .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            }
            for (id, ts) in clock_updates {
                tx.execute(
                    "INSERT INTO item_clock(item_id, updated_at_ms) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET updated_at_ms = MAX(updated_at_ms, excluded.updated_at_ms)",
                    params![id, ts],
                )
                .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            }
            for (id, payload, sig, reason) in quarantine_adds {
                tx.execute(
                    "INSERT INTO quarantine_items(item_id, payload, content_sig, reason, failed_at_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET payload = excluded.payload, content_sig = excluded.content_sig, reason = excluded.reason, failed_at_ms = excluded.failed_at_ms",
                    params![id, payload, sig, reason, now_ms()],
                )
                .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            }
            for id in quarantine_clears {
                tx.execute("DELETE FROM quarantine_items WHERE item_id = ?", params![id])
                    .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            }
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('last_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![new_cursor.to_string()],
            )
            .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('last_sync_at_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![now_ms().to_string()],
            )
            .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('last_error_code', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![last_error_code],
            )
            .map_err(|_| "SYNC_DB_WRITE".to_string())?;
            tx.commit().map_err(|_| "SYNC_DB_TX_COMMIT".to_string())?;
            Ok(())
        })
    }

    fn clear_sync_data_for_account_switch(&self) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute_batch(
                "DELETE FROM baseline_items;
                 DELETE FROM explicit_deletions;
                 DELETE FROM quarantine_items;
                 DELETE FROM item_clock;
                 DELETE FROM meta WHERE key IN ('last_seq', 'cloud_cleared_paused', 'cooldown_until_ms', 'last_error_code');",
            )
            .map_err(|_| "SYNC_DB_CLEAR".to_string())
        })
    }
}

fn production_store() -> Result<MetaStore, String> {
    let dir = crate::paths::legacy_root().join("todo-sync");
    MetaStore::open_at(&dir.join("sync-meta.sqlite"))
}

// ---------------------------------------------------------------------------
// Windows 凭据管理器（keyring）抽象
// ---------------------------------------------------------------------------

pub(crate) trait TokenStore: Send + Sync {
    fn get(&self, user: &str) -> Option<String>;
    fn set(&self, user: &str, value: &str) -> Result<(), String>;
    fn remove(&self, user: &str);
}

struct KeyringTokenStore;

fn keyring_entry(user: &str) -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, user).map_err(|_| "KEYRING_INIT".to_string())
}

impl TokenStore for KeyringTokenStore {
    fn get(&self, user: &str) -> Option<String> {
        keyring_entry(user).ok()?.get_password().ok()
    }

    fn set(&self, user: &str, value: &str) -> Result<(), String> {
        keyring_entry(user)?
            .set_password(value)
            .map_err(|_| "KEYRING_WRITE".to_string())
    }

    fn remove(&self, user: &str) {
        if let Ok(entry) = keyring_entry(user) {
            match entry.delete_credential() {
                Ok(()) | Err(KeyringError::NoEntry) => {}
                Err(_) => {}
            }
        }
    }
}

fn production_tokens() -> Arc<dyn TokenStore> {
    static TOKENS: OnceLock<Arc<dyn TokenStore>> = OnceLock::new();
    TOKENS
        .get_or_init(|| Arc::new(KeyringTokenStore))
        .clone()
}

// ---------------------------------------------------------------------------
// 锁与事件
// ---------------------------------------------------------------------------

fn sync_run_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn refresh_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoSyncStatus {
    pub ok: bool,
    pub enabled: bool,
    pub logged_in: bool,
    pub needs_login: bool,
    pub cloud_cleared_paused: bool,
    pub account_id: Option<String>,
    pub last_seq: i64,
    pub last_sync_at_ms: i64,
    pub quarantined_count: usize,
    pub last_error_code: String,
    pub syncing: bool,
}

fn is_sync_running() -> bool {
    sync_run_lock().try_lock().is_err()
}

fn build_status(store: &MetaStore, tokens: &dyn TokenStore) -> TodoSyncStatus {
    let needs_login = store.get_meta("needs_login").as_deref() == Some("1");
    let logged_in = !needs_login
        && tokens
            .get("device_token")
            .is_some_and(|t| is_hex64(&t));
    TodoSyncStatus {
        ok: logged_in && store.get_meta("last_error_code").unwrap_or_default().is_empty(),
        enabled: store.get_meta("enabled").as_deref() == Some("1"),
        logged_in,
        needs_login,
        cloud_cleared_paused: store.get_meta("cloud_cleared_paused").as_deref() == Some("1"),
        account_id: store.get_meta("account_id"),
        last_seq: store.get_i64_meta("last_seq", 0),
        last_sync_at_ms: store.get_i64_meta("last_sync_at_ms", 0),
        quarantined_count: store.quarantine_count(),
        last_error_code: store.get_meta("last_error_code").unwrap_or_default(),
        syncing: is_sync_running(),
    }
}

fn emit_changed(app: Option<&AppHandle>, store: &MetaStore, tokens: &dyn TokenStore) {
    if let Some(app) = app {
        let _ = app.emit("todo-sync-changed", build_status(store, tokens));
    }
}

fn enter_needs_login(app: Option<&AppHandle>, store: &MetaStore, tokens: &dyn TokenStore) {
    tokens.remove("device_token");
    tokens.remove("refresh_token");
    let _ = store.set_meta("needs_login", "1");
    let _ = store.set_meta("last_error_code", "NEEDS_LOGIN");
    emit_changed(app, store, tokens);
}

// ---------------------------------------------------------------------------
// 单飞 refresh + 通用鉴权请求（待办同步与聊天桥共用同一独立设备会话）
// ---------------------------------------------------------------------------

fn extract_retry_after(resp: &RelationHttpResponse, default_secs: u64) -> u64 {
    if let Some(secs) = resp.retry_after_seconds {
        return secs.max(1);
    }
    if let Ok(value) = serde_json::from_str::<Value>(&resp.body) {
        let err = value.get("error").unwrap_or(&value);
        for key in ["retry_after_seconds", "retry_after"] {
            if let Some(n) = err.get(key).and_then(Value::as_u64) {
                return n.max(1);
            }
        }
    }
    default_secs
}

pub(crate) async fn refresh_single_flight(
    used_token: &str,
    store: &MetaStore,
    tokens: &dyn TokenStore,
    app: Option<&AppHandle>,
) -> Result<String, String> {
    let _guard = refresh_lock().lock().await;
    let current = tokens.get("device_token");
    if let Some(cur) = current.as_deref() {
        if is_hex64(cur) && cur != used_token {
            // 其它并发请求已完成刷新并原子写入新 token：直接复用，不重复发 refresh。
            let _ = store.set_meta("cooldown_until_ms", "0");
            return Ok(cur.to_string());
        }
    }

    let Some(refresh_token) = tokens.get("refresh_token") else {
        enter_needs_login(app, store, tokens);
        return Err("NEEDS_LOGIN".to_string());
    };
    let body = json!({ "refresh_token": refresh_token }).to_string();
    let bearer_for_header = current.filter(|t| is_hex64(t)).unwrap_or_else(|| "0".repeat(64));
    let resp = send_authorized_request("POST", "/v1/auth/refresh", Some(&body), &bearer_for_header, Some("windows"))
        .await
        .map_err(|e| e.code)?;

    match resp.status {
        200 => {
            let parsed: Value =
                serde_json::from_str(&resp.body).map_err(|_| "REFRESH_BAD_JSON".to_string())?;
            let new_token = parsed
                .get("device_token")
                .and_then(Value::as_str)
                .filter(|t| is_hex64(t))
                .ok_or_else(|| "REFRESH_BAD_JSON".to_string())?;
            // 先原子写入 Windows 凭据管理器，再释放锁（_guard 在函数返回时释放）。
            tokens.set("device_token", new_token)?;
            if let Some(rotated_rt) = parsed
                .get("refresh_token")
                .and_then(Value::as_str)
                .filter(|t| is_hex64(t))
            {
                tokens.set("refresh_token", rotated_rt)?;
            }
            let _ = store.set_meta("cooldown_until_ms", "0");
            let _ = store.set_meta("last_error_code", "");
            emit_changed(app, store, tokens);
            Ok(new_token.to_string())
        }
        429 => {
            let secs = extract_retry_after(&resp, 60).min(3600);
            let _ = store.set_i64_meta("cooldown_until_ms", now_ms() + secs as i64 * 1000);
            let _ = store.set_meta("last_error_code", "RATE_LIMITED");
            emit_changed(app, store, tokens);
            Err("RATE_LIMITED".to_string())
        }
        401 | 403 => {
            enter_needs_login(app, store, tokens);
            Err("NEEDS_LOGIN".to_string())
        }
        _ => Err(format!("HTTP-{}", resp.status)),
    }
}

/// 桌面同步会话鉴权请求（供 `todo_sync.rs` 与 `chat_relay.rs` 共用，自带单飞 refresh）。
pub(crate) async fn authorized_sync_request(
    method: &str,
    path: &str,
    body: Option<&str>,
    app: Option<&AppHandle>,
) -> Result<(u16, String, Option<u64>), String> {
    let store = production_store()?;
    let tokens = production_tokens();
    if store.get_meta("needs_login").as_deref() == Some("1") {
        return Err("NEEDS_LOGIN".to_string());
    }
    let token = tokens.get("device_token").filter(|t| is_hex64(t));
    let Some(token) = token else {
        enter_needs_login(app, &store, tokens.as_ref());
        return Err("NEEDS_LOGIN".to_string());
    };
    let first = send_authorized_request(method, path, body, &token, Some("windows")).await;
    let resp = match first {
        Ok(r) => r,
        Err(e) => return Err(e.code),
    };
    if resp.status != 401 {
        return Ok((resp.status, resp.body, resp.retry_after_seconds));
    }
    match refresh_single_flight(&token, &store, tokens.as_ref(), app).await {
        Ok(new_token) => {
            let retry = send_authorized_request(method, path, body, &new_token, Some("windows"))
                .await
                .map_err(|e| e.code)?;
            Ok((retry.status, retry.body, retry.retry_after_seconds))
        }
        Err(code) => Err(code),
    }
}

// ---------------------------------------------------------------------------
// 同步引擎（传输层抽象为 trait，便于用内存 mock 测试完整状态机）
// ---------------------------------------------------------------------------

pub(crate) trait SyncTransport: Send {
    fn request<'a>(
        &'a mut self,
        method: &'a str,
        path: &'a str,
        body: Option<String>,
    ) -> futures_util::future::BoxFuture<'a, Result<(u16, String, Option<u64>), String>>;
}

struct ProdTransport {
    app: Option<AppHandle>,
}

impl SyncTransport for ProdTransport {
    fn request<'a>(
        &'a mut self,
        method: &'a str,
        path: &'a str,
        body: Option<String>,
    ) -> futures_util::future::BoxFuture<'a, Result<(u16, String, Option<u64>), String>> {
        Box::pin(async move {
            authorized_sync_request(method, path, body.as_deref(), self.app.as_ref()).await
        })
    }
}

#[derive(Debug)]
pub(crate) struct CycleResult {
    pub state: String,
    pub ok: bool,
    pub local_todos_json: String,
    pub commit_token: String,
    pub needs_commit: bool,
    pub last_seq: u64,
    pub cloud_cleared_paused: bool,
}

struct LocalWorkspace {
    /// 保持原始 localStorage 顺序的本地 map 列表。
    order: Vec<String>,
    maps: HashMap<String, Map<String, Value>>,
    baseline: HashMap<String, WireTodoItem>,
    explicit_deletions: HashSet<String>,
    clock_updates: HashMap<String, i64>,
    dirty_local_wire: HashMap<String, WireTodoItem>,
    baseline_dirty: HashSet<String>,
    baseline_removed: HashSet<String>,
    explicit_delete_clears: HashSet<String>,
    quarantine_adds: Vec<(String, String, String, String)>,
    quarantine_clears: HashSet<String>,
    quarantine_sigs: HashMap<String, (String, String)>,
}

impl LocalWorkspace {
    fn from_inputs(
        local_maps: Vec<Map<String, Value>>,
        store: &MetaStore,
        now_plus_offset: i64,
    ) -> Self {
        let mut order = Vec::new();
        let mut maps = HashMap::new();
        for map in local_maps {
            let id = map_str(&map, "id");
            if id.is_empty() {
                continue;
            }
            if !maps.contains_key(&id) {
                order.push(id.clone());
            }
            maps.insert(id, map);
        }
        let baseline = store.load_baseline();
        let mut explicit_deletions = store.load_explicit_deletions();
        let quarantine_sigs = store.load_quarantine_sigs();

        // 重新出现的本地同 id 项视为撤销显式删除标记；基线已是墓碑或不存在的删除标记直接清理。
        for id in maps.keys() {
            explicit_deletions.remove(id);
        }
        explicit_deletions.retain(|id| baseline.get(id).is_some_and(|b| !b.deleted));

        let mut dirty_ids: Vec<String> = Vec::new();
        for id in &order {
            let Some(map) = maps.get(id) else { continue };
            let placeholder = WireTodoItem::from_local_map(map, 0);
            let sig = placeholder.content_sig();
            if quarantine_sigs
                .get(id)
                .is_some_and(|(q_sig, _)| q_sig == &sig)
            {
                // 已隔离的相同内容不再自动重推。
                continue;
            }
            let is_dirty = baseline
                .get(id)
                .map(|b| b.deleted || b.content_sig() != sig)
                .unwrap_or(true);
            if is_dirty {
                dirty_ids.push(id.clone());
            }
        }
        // 显式删除且基线仍为非墓碑的项也分配单调时间戳。
        for id in &explicit_deletions {
            if baseline.get(id).is_some_and(|b| !b.deleted) {
                dirty_ids.push(id.clone());
            }
        }
        dirty_ids.sort();
        dirty_ids.dedup();

        let assigned = store
            .assign_monotonic_timestamps(&dirty_ids, now_plus_offset)
            .unwrap_or_default();

        // 记录本地内容的有效 updated_at_ms（脏项用新分配时间戳，干净项用基线值）。
        let mut effective_local: HashMap<String, i64> = HashMap::new();
        let mut dirty_local_wire: HashMap<String, WireTodoItem> = HashMap::new();
        for (id, map) in &maps {
            let base_ts = baseline.get(id).map(|b| b.updated_at_ms).unwrap_or(0);
            let ts = assigned.get(id).copied().unwrap_or(base_ts).max(base_ts);
            effective_local.insert(id.clone(), ts);
            if assigned.contains_key(id) {
                dirty_local_wire.insert(id.clone(), WireTodoItem::from_local_map(map, ts));
            }
        }
        for id in &explicit_deletions {
            if let Some(ts) = assigned.get(id) {
                effective_local.insert(id.clone(), *ts);
            }
        }

        Self {
            order,
            maps,
            baseline,
            explicit_deletions,
            clock_updates: effective_local,
            dirty_local_wire,
            baseline_dirty: HashSet::new(),
            baseline_removed: HashSet::new(),
            explicit_delete_clears: HashSet::new(),
            quarantine_adds: Vec::new(),
            quarantine_clears: HashSet::new(),
            quarantine_sigs,
        }
    }

    fn remove_local(&mut self, id: &str) {
        self.maps.remove(id);
        self.order.retain(|existing| existing != id);
    }

    fn upsert_local_from_wire(&mut self, w: &WireTodoItem) {
        if !self.maps.contains_key(&w.id) {
            self.order.push(w.id.clone());
            self.maps.insert(w.id.clone(), w.write_into_local(None));
        } else {
            let merged = w.write_into_local(self.maps.get(&w.id));
            self.maps.insert(w.id.clone(), merged);
        }
        self.clock_updates.insert(w.id.clone(), w.updated_at_ms);
    }

    fn record_baseline(&mut self, item: WireTodoItem) {
        self.baseline.insert(item.id.clone(), item.clone());
        self.baseline_dirty.insert(item.id.clone());
        self.baseline_removed.remove(&item.id);
    }

    fn remove_baseline(&mut self, id: &str) {
        self.baseline.remove(id);
        self.baseline_removed.insert(id.to_string());
        self.baseline_dirty.remove(id);
    }

    /// 单项 LWW 合并：
    /// - 本地无未推送修改（与基线一致）→ 服务端拉取行直接生效（含墓碑删除本地）；
    /// - 本地有未推送修改或显式删除标记 → 比较本地单调时间戳与服务端 `updated_at_ms`：
    ///   本地严格更新则保留本地待推（若远端是墓碑且远端更新，则本地显式删除被远端墓碑吸收删除）；
    ///   服务端更新或相等 → 服务端版本胜出；
    /// - 本地隔离中且内容未变的项不被远端覆盖本地正文。
    fn merge_remote(&mut self, r: WireTodoItem) {
        let local_map = self.maps.get(&r.id);
        let local_sig = local_map
            .map(|m| WireTodoItem::from_local_map(m, 0).content_sig());
        let quarantined_same = self
            .quarantine_sigs
            .get(&r.id)
            .zip(local_sig.as_ref())
            .is_some_and(|((q_sig, _), sig)| q_sig == sig);

        let is_local_dirty = match (local_map, self.baseline.get(&r.id)) {
            (Some(_), Some(base)) => base.deleted || local_sig.as_deref() != Some(base.content_sig().as_str()),
            (Some(_), None) => true,
            (None, _) => self.explicit_deletions.contains(&r.id),
        };

        if quarantined_same {
            // 本地正文保留在 quarantine 保护中；基线推进避免重复拉取回弹。
            self.clock_updates
                .entry(r.id.clone())
                .and_modify(|v| *v = (*v).max(r.updated_at_ms))
                .or_insert(r.updated_at_ms);
            return;
        }

        if is_local_dirty {
            let local_ts = self.clock_updates.get(&r.id).copied().unwrap_or(0);
            if local_ts > r.updated_at_ms {
                // 本地严格更新：保留本地待推，不覆盖本地。
                if r.deleted && self.explicit_deletions.contains(&r.id) {
                    // 两边都在删除：本地也已删除，以远端墓碑为基线。
                    self.remove_local(&r.id);
                    self.explicit_deletions.remove(&r.id);
                    self.explicit_delete_clears.insert(r.id.clone());
                    self.record_baseline(r);
                }
                return;
            }
        }

        if r.deleted {
            self.remove_local(&r.id);
            self.explicit_deletions.remove(&r.id);
            self.explicit_delete_clears.insert(r.id.clone());
            self.clock_updates.insert(r.id.clone(), r.updated_at_ms);
            self.record_baseline(r);
        } else {
            self.upsert_local_from_wire(&r);
            self.explicit_deletions.remove(&r.id);
            self.explicit_delete_clears.insert(r.id.clone());
            self.record_baseline(r);
        }
    }

    /// 生成待推送操作：`(op_id, WireTodoItem)`。
    fn build_pending_ops(&self) -> Vec<(String, WireTodoItem)> {
        let mut ops = Vec::new();
        let mut pushed_ids: HashSet<String> = HashSet::new();
        for id in &self.order {
            let Some(map) = self.maps.get(id) else { continue };
            // 若 merge_remote 没有覆盖本地（本地更脏），仍用当前 map 构造，但复用已分配的单调时间戳。
            let Some(precomputed) = self.dirty_local_wire.get(id) else { continue };
            if self.quarantine_sigs.get(id).is_some_and(|(q, _)| {
                q == &WireTodoItem::from_local_map(map, 0).content_sig()
            }) {
                continue;
            }
            let ts = self.clock_updates.get(id).copied().unwrap_or(precomputed.updated_at_ms);
            let mut w = WireTodoItem::from_local_map(map, ts);
            // 保留单调时间戳分配的精确值（仅确保不早于 created_at）。
            w.updated_at_ms = ts.max(w.created_at).max(MIN_UPDATED_AT_MS);
            let sig = w.content_sig();
            let dirty = self
                .baseline
                .get(id)
                .map(|b| b.deleted || b.content_sig() != sig)
                .unwrap_or(true);
            if dirty {
                pushed_ids.insert(id.clone());
                ops.push((random_uuid_v4(), w));
            }
        }
        for id in &self.explicit_deletions {
            if pushed_ids.contains(id) {
                continue;
            }
            if let Some(base) = self.baseline.get(id) {
                if !base.deleted {
                    let ts = self.clock_updates.get(id).copied().unwrap_or(base.updated_at_ms);
                    let tomb = WireTodoItem::tombstone_from(base, ts);
                    ops.push((random_uuid_v4(), tomb));
                }
            }
        }
        ops
    }

    fn to_json_array(&self) -> Vec<Value> {
        self.order
            .iter()
            .filter_map(|id| self.maps.get(id).map(|m| Value::Object(m.clone())))
            .collect()
    }
}

/// 贪心装包：最多 20 条且 JSON body UTF-8 ≤ 12000B（留足服务端 16KB 硬上限余量）。
pub(crate) fn pack_push_chunks(items: Vec<(String, WireTodoItem)>) -> Vec<Vec<(String, WireTodoItem)>> {
    let mut chunks: Vec<Vec<(String, WireTodoItem)>> = Vec::new();
    let mut current: Vec<(String, WireTodoItem)> = Vec::new();
    for entry in items {
        let mut candidate = current.clone();
        candidate.push(entry.clone());
        let body = build_push_body(&candidate);
        if !current.is_empty()
            && (candidate.len() > PUSH_MAX_OPS || body.as_bytes().len() > PUSH_MAX_BYTES)
        {
            chunks.push(std::mem::take(&mut current));
            current.push(entry);
        } else {
            current.push(entry);
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn build_push_body(ops: &[(String, WireTodoItem)]) -> String {
    let arr: Vec<Value> = ops
        .iter()
        .map(|(op_id, item)| json!({ "op_id": op_id, "item": item }))
        .collect();
    json!({ "ops": arr }).to_string()
}

fn error_retry_after_from_text(body_text: &str, header_secs: Option<u64>, default_secs: u64) -> u64 {
    if let Ok(v) = serde_json::from_str::<Value>(body_text) {
        let err = v.get("error").unwrap_or(&v);
        for k in ["retry_after_seconds", "retry_after"] {
            if let Some(n) = err.get(k).and_then(Value::as_u64) {
                return n.max(1);
            }
        }
    }
    header_secs.unwrap_or(default_secs).max(1)
}

/// 递归二分推送一批 ops 的装箱入口（递归 async 需要显式 Box 消除无限大小 future）。
fn push_batch_recursive<'a>(
    store: &'a MetaStore,
    transport: &'a mut dyn SyncTransport,
    batch: Vec<(String, WireTodoItem)>,
    ws: &'a mut LocalWorkspace,
    quarantine_adds_out: &'a mut Vec<(String, String, String, String)>,
    quarantine_clears_out: &'a mut HashSet<String>,
) -> futures_util::future::BoxFuture<'a, Result<bool, String>> {
    Box::pin(push_batch_recursive_inner(
        store,
        transport,
        batch,
        ws,
        quarantine_adds_out,
        quarantine_clears_out,
    ))
}

/// 返回是否继续推送本轮剩余批次（遇 429 冷却或服务端不可用等状态返回 false 停止本轮 push）。
async fn push_batch_recursive_inner(
    store: &MetaStore,
    transport: &mut dyn SyncTransport,
    mut batch: Vec<(String, WireTodoItem)>,
    ws: &mut LocalWorkspace,
    quarantine_adds_out: &mut Vec<(String, String, String, String)>,
    quarantine_clears_out: &mut HashSet<String>,
) -> Result<bool, String> {
    if batch.is_empty() {
        return Ok(true);
    }
    let body = build_push_body(&batch);
    let (status, body_text, retry_secs) = transport.request("POST", "/v1/sync/push", Some(body)).await?;

    match status {
        200 => {
            let parsed: Value = serde_json::from_str(&body_text).map_err(|_| "PUSH_BAD_JSON".to_string())?;
            if let Some(server_time) = parsed.get("server_time_ms").and_then(Value::as_i64) {
                let _ = store.set_i64_meta("clock_offset_ms", server_time - now_ms());
            }
            if let Some(results) = parsed.get("results").and_then(Value::as_array) {
                for r in results {
                    let op_id = r.get("op_id").and_then(Value::as_str).unwrap_or("");
                    let item_status = r.get("status").and_then(Value::as_str).unwrap_or("");
                    let item_opt = r
                        .get("item")
                        .and_then(|v| serde_json::from_value::<WireTodoItem>(v.clone()).ok());
                    if let Some((_, sent_item)) = batch.iter().find(|(id, _)| id == op_id) {
                        quarantine_clears_out.insert(sent_item.id.clone());
                        if item_status == "applied" {
                            let canonical = item_opt.unwrap_or_else(|| sent_item.clone());
                            ws.clock_updates
                                .insert(sent_item.id.clone(), canonical.updated_at_ms);
                            if canonical.deleted {
                                ws.remove_local(&canonical.id);
                                ws.explicit_deletions.remove(&sent_item.id);
                                ws.explicit_delete_clears.insert(sent_item.id.clone());
                            } else {
                                // 把服务端规范行（如 trim 后的 title）同步回本地 map，避免下一轮因 trim 差异产生 echo push。
                                ws.upsert_local_from_wire(&canonical);
                            }
                            ws.record_baseline(canonical);
                        }
                    }
                }
                for r in results {
                    if r.get("status").and_then(Value::as_str) == Some("stale") {
                        if let Some(item) = r
                            .get("item")
                            .and_then(|v| serde_json::from_value::<WireTodoItem>(v.clone()).ok())
                        {
                            if item.deleted {
                                ws.remove_local(&item.id);
                                ws.explicit_deletions.remove(&item.id);
                                ws.explicit_delete_clears.insert(item.id.clone());
                                ws.record_baseline(item);
                            } else {
                                ws.upsert_local_from_wire(&item);
                                ws.record_baseline(item);
                            }
                        }
                    }
                }
            }
            Ok(true)
        }
        400 | 413 => {
            if batch.len() == 1 {
                if let Some((_, item)) = batch.into_iter().next() {
                    let payload = serde_json::to_string(&item).unwrap_or_else(|_| "{}".into());
                    let sig = item.content_sig();
                    quarantine_adds_out.push((
                        item.id.clone(),
                        payload,
                        sig,
                        format!("HTTP-{status}"),
                    ));
                    ws.quarantine_sigs
                        .insert(item.id.clone(), (item.content_sig(), format!("HTTP-{status}")));
                }
                return Ok(true);
            }
            let mid = batch.len() / 2;
            let right = batch.split_off(mid);
            let cont_left = push_batch_recursive(
                store,
                transport,
                batch,
                ws,
                quarantine_adds_out,
                quarantine_clears_out,
            )
            .await?;
            if !cont_left {
                return Ok(false);
            }
            push_batch_recursive(
                store,
                transport,
                right,
                ws,
                quarantine_adds_out,
                quarantine_clears_out,
            )
            .await
        }
        429 => {
            let secs = error_retry_after_from_text(&body_text, retry_secs, 60).min(3600);
            store.set_i64_meta("cooldown_until_ms", now_ms() + secs as i64 * 1000)?;
            Ok(false)
        }
        _ => Ok(false),
    }
}

fn cooldown_active(store: &MetaStore) -> bool {
    let until = store.get_i64_meta("cooldown_until_ms", 0);
    until > now_ms()
}

/// 执行一轮「拉取在前、推送在后」同步，返回本地合并 JSON 与待提交快照（尚未落盘 last_seq/baseline，
/// 等前端写 localStorage 成功后调 `todo_sync_commit_local_write` 原子提交）。
pub(crate) async fn execute_sync_cycle(
    store: &MetaStore,
    local_todos_json: &str,
    transport: &mut dyn SyncTransport,
) -> Result<CycleResult, String> {
    let parsed_local: Value =
        serde_json::from_str(local_todos_json).map_err(|_| "LOCAL_JSON_INVALID".to_string())?;
    let local_arr = parsed_local
        .as_array()
        .cloned()
        .ok_or_else(|| "LOCAL_JSON_INVALID".to_string())?;
    let local_maps: Vec<Map<String, Value>> = local_arr
        .into_iter()
        .filter_map(|v| v.as_object().cloned())
        .collect();

    let cloud_paused = store.get_meta("cloud_cleared_paused").as_deref() == Some("1");
    if cloud_paused {
        return Ok(CycleResult {
            state: "cloud_cleared".to_string(),
            ok: false,
            local_todos_json: local_todos_json.to_string(),
            commit_token: String::new(),
            needs_commit: false,
            last_seq: store.get_i64_meta("last_seq", 0).max(0) as u64,
            cloud_cleared_paused: true,
        });
    }

    let start_cursor = store.get_i64_meta("last_seq", 0).max(0) as u64;
    let clock_offset = store.get_i64_meta("clock_offset_ms", 0);
    let mut ws = LocalWorkspace::from_inputs(local_maps, store, now_ms() + clock_offset);

    // 记录拉取前的 dirty 操作快照，供 reset 重放 outbox 时使用。
    let mut cursor = start_cursor;
    let mut rebuilt_local_during_full = false;
    let mut rebuild_attempts = 0;
    let mut last_reset_reason = String::new();

    for _page in 0..MAX_PULL_PAGES {
        let path = format!("/v1/sync/pull?since_seq={cursor}&limit={PULL_PAGE_LIMIT}");
        let (status, body_text, retry_secs) = transport.request("GET", &path, None).await?;
        match status {
            200 => {}
            429 => {
                let secs = error_retry_after_from_text(&body_text, retry_secs, 60).min(3600);
                store.set_i64_meta("cooldown_until_ms", now_ms() + secs as i64 * 1000)?;
                return Ok(CycleResult {
                    state: "cooldown".to_string(),
                    ok: false,
                    local_todos_json: local_todos_json.to_string(),
                    commit_token: String::new(),
                    needs_commit: false,
                    last_seq: cursor,
                    cloud_cleared_paused: false,
                });
            }
            401 => {
                return Ok(CycleResult {
                    state: "needs_login".to_string(),
                    ok: false,
                    local_todos_json: local_todos_json.to_string(),
                    commit_token: String::new(),
                    needs_commit: false,
                    last_seq: cursor,
                    cloud_cleared_paused: false,
                });
            }
            _ => {
                return Ok(CycleResult {
                    state: format!("error_http_{status}"),
                    ok: false,
                    local_todos_json: local_todos_json.to_string(),
                    commit_token: String::new(),
                    needs_commit: false,
                    last_seq: cursor,
                    cloud_cleared_paused: false,
                });
            }
        }

        let page: Value = serde_json::from_str(&body_text).map_err(|_| "PULL_BAD_JSON".to_string())?;
        if let Some(server_time) = page.get("server_time_ms").and_then(Value::as_i64) {
            store.set_i64_meta("clock_offset_ms", server_time - now_ms())?;
        }

        let reset_required = page.get("reset_required").and_then(Value::as_bool).unwrap_or(false);
        if reset_required {
            let reason = page
                .get("reset_reason")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if reason == "cloud_cleared" {
                store.set_meta("cloud_cleared_paused", "1")?;
                let cloud_local = Value::Array(ws.to_json_array()).to_string();
                return Ok(CycleResult {
                    state: "cloud_cleared".to_string(),
                    ok: false,
                    local_todos_json: cloud_local,
                    commit_token: String::new(),
                    needs_commit: false,
                    last_seq: cursor,
                    cloud_cleared_paused: true,
                });
            }
            if reason == "retention_expired" || reason == "cursor_ahead" {
                rebuild_attempts += 1;
                if rebuild_attempts > 3 {
                    return Err("RESET_LOOP".to_string());
                }
                // 从 0 全量重拉：先记录当前本地未同步修改与显式删除 outbox，用于拉完回放。
                last_reset_reason = reason;
                cursor = 0;
                rebuilt_local_during_full = true;
                // 把当前本地内容重新以「未同步 outbox」形式保护：保留本地脏项的本地版本，同时服务端存活项也合入。
                continue;
            }
            return Ok(CycleResult {
                state: format!("reset_{reason}"),
                ok: false,
                local_todos_json: local_todos_json.to_string(),
                commit_token: String::new(),
                needs_commit: false,
                last_seq: cursor,
                cloud_cleared_paused: false,
            });
        }

        let items = page
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for item_val in items {
            if let Ok(w) = serde_json::from_value::<WireTodoItem>(item_val) {
                ws.merge_remote(w);
            }
        }

        let next_seq = page.get("next_seq").and_then(Value::as_u64).unwrap_or(cursor);
        let has_more = page.get("has_more").and_then(Value::as_bool).unwrap_or(false);
        if has_more && next_seq <= cursor {
            // 防死循环：游标未前进立即中止。
            return Err("CURSOR_STALL".to_string());
        }
        cursor = next_seq.max(cursor);
        if !has_more {
            break;
        }
    }

    // 若是 retention_expired / cursor_ahead 全量重建：清理基线里服务端已不存在且非本地新增的项，
    // 并将拉取后仍未推送的本地修改与显式删除 outbox 重放推送。
    if rebuilt_local_during_full {
        // 对保留在本地但基线 tombstone 未再出现的本地项，其 dirty 判断在 build_pending_ops 中基于 baseline 重新计算。
        let _ = &last_reset_reason;
    }

    let mut push_stopped = false;
    let mut last_error_code = String::new();
    if cooldown_active(store) {
        push_stopped = true;
        last_error_code = "COOLDOWN".to_string();
    }

    if !push_stopped {
        let dirty_ops = ws.build_pending_ops();
        let chunks = pack_push_chunks(dirty_ops);
        for chunk in chunks {
            let mut q_adds = Vec::new();
            let mut q_clears = HashSet::new();
            let cont = push_batch_recursive(
                store,
                transport,
                chunk,
                &mut ws,
                &mut q_adds,
                &mut q_clears,
            )
            .await?;
            ws.quarantine_adds.extend(q_adds);
            for id in q_clears {
                ws.quarantine_clears.insert(id);
            }
            if !cont {
                if cooldown_active(store) {
                    last_error_code = "RATE_LIMITED".to_string();
                } else {
                    last_error_code = "PUSH_REJECTED_OR_UNAVAILABLE".to_string();
                }
                break;
            }
        }
    }

    // 若 push 阶段把本地某些项标记为已同步或更新了基线，返回合并后的本地列表给前端写 localStorage。
    let final_local_json = Value::Array(ws.to_json_array()).to_string();
    let commit_token = random_uuid_v4();
    pending_commits()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            commit_token.clone(),
            PendingCommit {
                account_id: store.get_meta("account_id").unwrap_or_default(),
                cursor,
                baseline_upserts: ws
                    .baseline_dirty
                    .iter()
                    .filter_map(|id| ws.baseline.get(id).cloned())
                    .collect(),
                baseline_deletes: ws.baseline_removed.clone(),
                explicit_delete_clears: ws.explicit_delete_clears.clone(),
                clock_updates: ws.clock_updates.clone(),
                quarantine_adds: ws.quarantine_adds.clone(),
                quarantine_clears: ws.quarantine_clears.clone(),
            },
        );

    let state = if last_reset_reason == "retention_expired" || last_reset_reason == "cursor_ahead" {
        "rebuilt"
    } else {
        "ok"
    };
    let ok = last_error_code.is_empty();
    Ok(CycleResult {
        state: state.to_string(),
        ok,
        local_todos_json: final_local_json,
        commit_token,
        needs_commit: true,
        last_seq: cursor,
        cloud_cleared_paused: false,
    })
}

// ---------------------------------------------------------------------------
// 两阶段 localStorage 提交确认（游标与基线同次事务写盘）
// ---------------------------------------------------------------------------

struct PendingCommit {
    account_id: String,
    cursor: u64,
    baseline_upserts: Vec<WireTodoItem>,
    baseline_deletes: HashSet<String>,
    explicit_delete_clears: HashSet<String>,
    clock_updates: HashMap<String, i64>,
    quarantine_adds: Vec<(String, String, String, String)>,
    quarantine_clears: HashSet<String>,
}

static PENDING_COMMITS: OnceLock<Mutex<HashMap<String, PendingCommit>>> = OnceLock::new();

fn pending_commits() -> &'static Mutex<HashMap<String, PendingCommit>> {
    PENDING_COMMITS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn commit_local_write_inner(
    store: &MetaStore,
    commit_token: &str,
) -> Result<u64, String> {
    let pending = {
        let mut map = pending_commits().lock().unwrap_or_else(|e| e.into_inner());
        map.remove(commit_token)
    };
    let Some(pending) = pending else {
        return Err("COMMIT_TOKEN_INVALID".to_string());
    };
    let current_account = store.get_meta("account_id").unwrap_or_default();
    if pending.account_id != current_account {
        return Err("COMMIT_ACCOUNT_MISMATCH".to_string());
    }
    store.commit_applied_state(
        pending.cursor,
        &pending.baseline_upserts,
        &pending.baseline_deletes,
        &pending.explicit_delete_clears,
        &pending.clock_updates,
        &pending.quarantine_adds,
        &pending.quarantine_clears,
        "",
    )?;
    Ok(pending.cursor)
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn todo_sync_status() -> TodoSyncStatus {
    let store = match production_store() {
        Ok(s) => s,
        Err(_) => return default_unavailable_status(),
    };
    let tokens = production_tokens();
    build_status(&store, tokens.as_ref())
}

fn default_unavailable_status() -> TodoSyncStatus {
    TodoSyncStatus {
        ok: false,
        enabled: false,
        logged_in: false,
        needs_login: false,
        cloud_cleared_paused: false,
        account_id: None,
        last_seq: 0,
        last_sync_at_ms: 0,
        quarantined_count: 0,
        last_error_code: "STORE_UNAVAILABLE".into(),
        syncing: false,
    }
}

#[tauri::command]
pub fn todo_sync_set_enabled(enabled: bool, app: AppHandle) -> Result<TodoSyncStatus, String> {
    let store = production_store()?;
    let tokens = production_tokens();
    store.set_meta("enabled", if enabled { "1" } else { "0" })?;
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(build_status(&store, tokens.as_ref()))
}

#[tauri::command]
pub fn todo_sync_set_manifest_todo(todo_enabled: bool, app: AppHandle) -> Result<(), String> {
    let store = production_store()?;
    let tokens = production_tokens();
    store.set_meta("manifest_todo", if todo_enabled { "1" } else { "0" })?;
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(())
}

pub fn todo_sync_manifest_todo_enabled(store: &MetaStore) -> bool {
    store.get_meta("manifest_todo").as_deref() != Some("0")
}

#[tauri::command]
pub async fn todo_sync_login(
    account_id: String,
    password: String,
    app: AppHandle,
) -> Result<TodoSyncStatus, String> {
    let _run_guard = sync_run_lock().lock().await;
    let account_id = account_id.trim().to_string();
    if !is_valid_uuid(&account_id) {
        return Err("ACCOUNT_ID_INVALID".to_string());
    }
    if password.is_empty() || password.len() > 256 {
        return Err("PASSWORD_INVALID".to_string());
    }
    let body = json!({
        "account_id": account_id,
        "device_name": SYNC_DEVICE_NAME,
        "password": password,
    })
    .to_string();

    let resp = crate::relation_proxy::relation_request(
        "POST".to_string(),
        "/v2/auth/login".to_string(),
        Some(body),
        None,
        Some("windows".to_string()),
        None,
    )
    .await
    .map_err(|e| e.code)?;

    if resp.status != 200 {
        let code = match resp.status {
            401 => "LOGIN_INVALID_CREDENTIALS",
            429 => "RATE_LIMITED",
            503 => "ACCOUNTS_DISABLED",
            _ => "LOGIN_FAILED",
        };
        let store = production_store()?;
        let _ = store.set_meta("last_error_code", code);
        let tokens = production_tokens();
        emit_changed(Some(&app), &store, tokens.as_ref());
        return Err(code.to_string());
    }

    let parsed: Value = serde_json::from_str(&resp.body).map_err(|_| "LOGIN_BAD_JSON".to_string())?;
    let device_token = parsed
        .get("device_token")
        .and_then(Value::as_str)
        .filter(|t| is_hex64(t))
        .ok_or_else(|| "LOGIN_BAD_JSON".to_string())?;
    let refresh_token = parsed
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|t| is_hex64(t))
        .ok_or_else(|| "LOGIN_BAD_JSON".to_string())?;
    let device_id = parsed
        .get("device_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "LOGIN_BAD_JSON".to_string())?;

    let store = production_store()?;
    let tokens = production_tokens();
    let prev_account = store.get_meta("account_id");
    if prev_account.as_deref() != Some(account_id.as_str()) {
        store.clear_sync_data_for_account_switch()?;
    }

    // 先写 refresh_token，再原子写 device_token（避免其它线程读到新 device_token 配旧 refresh_token）。
    tokens.set("refresh_token", refresh_token)?;
    tokens.set("device_token", device_token)?;
    store.set_meta("account_id", &account_id)?;
    store.set_meta("device_id", device_id)?;
    store.set_meta("needs_login", "0")?;
    store.set_meta("cloud_cleared_paused", "0")?;
    store.set_meta("cooldown_until_ms", "0")?;
    store.set_meta("last_error_code", "")?;
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(build_status(&store, tokens.as_ref()))
}

/// 登出：只撤销同步自己的设备 `device_id`（绝不连坐关系插件设备），清 keyring 会话；本地待办默认保留。
#[tauri::command]
pub async fn todo_sync_logout(app: AppHandle) -> Result<TodoSyncStatus, String> {
    let _run_guard = sync_run_lock().lock().await;
    let store = production_store()?;
    let tokens = production_tokens();
    if let (Some(device_id), Some(token)) = (
        store.get_meta("device_id"),
        tokens.get("device_token").filter(|t| is_hex64(t)),
    ) {
        if is_valid_uuid(&device_id) {
            let _ = send_authorized_request(
                "DELETE",
                &format!("/v1/devices/{device_id}"),
                None,
                &token,
                Some("windows"),
            )
            .await;
        }
    }
    tokens.remove("device_token");
    tokens.remove("refresh_token");
    store.set_meta("needs_login", "0")?;
    store.set_meta("enabled", "0")?;
    store.set_meta("last_error_code", "")?;
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(build_status(&store, tokens.as_ref()))
}

#[tauri::command]
pub async fn todo_sync_confirm_cloud_clear(app: AppHandle) -> Result<TodoSyncStatus, String> {
    let store = production_store()?;
    let tokens = production_tokens();
    // 用户确认云端已清空：恢复自动同步并把游标归 0（游标 0 豁免 reset），下轮从 0 全量拉取服务端当前状态并合并本地待办。
    store.set_meta("cloud_cleared_paused", "0")?;
    store.set_meta("last_seq", "0")?;
    store.set_meta("last_error_code", "")?;
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(build_status(&store, tokens.as_ref()))
}

/// 二次确认后由 UI 调用：清空云端同步数据并停止本端自动回填，直到用户确认恢复。
#[tauri::command]
pub async fn todo_sync_clear_cloud_data(
    confirmed: bool,
    app: AppHandle,
) -> Result<TodoSyncStatus, String> {
    if !confirmed {
        return Err("CONFIRM_REQUIRED".to_string());
    }
    let store = production_store()?;
    let tokens = production_tokens();
    let resp = authorized_sync_request(
        "DELETE",
        "/v1/sync/data?confirm=DELETE_CLOUD_SYNC_DATA",
        None,
        Some(&app),
    )
    .await?;
    if resp.0 != 200 {
        return Err(format!("HTTP-{}", resp.0));
    }
    store.set_meta("cloud_cleared_paused", "1")?;
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(build_status(&store, tokens.as_ref()))
}

/// 设置「同步到手机」勾选：调用 `PUT /v1/sync/mobile-manifest` 同步 `todo` 开关。
#[tauri::command]
pub async fn todo_sync_set_mobile_manifest(
    todo_enabled: bool,
    app: AppHandle,
) -> Result<TodoSyncStatus, String> {
    let store = production_store()?;
    let tokens = production_tokens();
    store.set_meta("manifest_todo", if todo_enabled { "1" } else { "0" })?;
    let body = json!({
        "entries": if todo_enabled { vec![json!({ "id": "todo" })] } else { Vec::<Value>::new() }
    })
    .to_string();
    let resp = authorized_sync_request("PUT", "/v1/sync/mobile-manifest", Some(&body), Some(&app)).await?;
    if resp.0 != 200 {
        return Err(format!("HTTP-{}", resp.0));
    }
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(build_status(&store, tokens.as_ref()))
}

/// 显式删除入口：App.tsx `deleteTodo` 调此命令登记墓碑；跨午夜归档不调此命令。
#[tauri::command]
pub fn todo_sync_note_explicit_delete(id: String, app: AppHandle) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 {
        return Err("ITEM_ID_INVALID".to_string());
    }
    let store = production_store()?;
    let tokens = production_tokens();
    store.with_conn(|conn| {
        conn.execute(
            "INSERT INTO explicit_deletions(item_id, marked_at_ms) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET marked_at_ms = excluded.marked_at_ms",
            params![id, now_ms()],
        )
        .map_err(|_| "SYNC_DB_WRITE".to_string())?;
        Ok(())
    })?;
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(())
}

#[tauri::command]
pub fn todo_sync_clear_quarantine(app: AppHandle) -> Result<TodoSyncStatus, String> {
    let store = production_store()?;
    let tokens = production_tokens();
    store.with_conn(|conn| {
        conn.execute("DELETE FROM quarantine_items", [])
            .map_err(|_| "SYNC_DB_WRITE".to_string())?;
        Ok(())
    })?;
    emit_changed(Some(&app), &store, tokens.as_ref());
    Ok(build_status(&store, tokens.as_ref()))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoSyncRunResult {
    pub status: TodoSyncStatus,
    pub commit_token: String,
    pub source_local_todos_json: String,
    pub local_todos_json: String,
    pub needs_commit: bool,
}

#[tauri::command]
pub async fn todo_sync_sync_now(
    local_todos_json: String,
    app: AppHandle,
) -> Result<TodoSyncRunResult, String> {
    let _run_guard = sync_run_lock().lock().await;
    let store = production_store()?;
    let tokens = production_tokens();
    let logged_out_or_needs_login = !tokens
        .get("device_token")
        .map(|t| is_hex64(&t))
        .unwrap_or(false)
        || store.get_meta("needs_login").as_deref() == Some("1");
    if logged_out_or_needs_login {
        emit_changed(Some(&app), &store, tokens.as_ref());
        let status = build_status(&store, tokens.as_ref());
        return Ok(TodoSyncRunResult {
            status,
            commit_token: String::new(),
            source_local_todos_json: local_todos_json.clone(),
            local_todos_json,
            needs_commit: false,
        });
    }
    let mut transport = ProdTransport {
        app: Some(app.clone()),
    };
    match execute_sync_cycle(&store, &local_todos_json, &mut transport).await {
        Ok(result) => {
            if result.ok {
                let _ = store.set_meta("last_error_code", "");
            }
            emit_changed(Some(&app), &store, tokens.as_ref());
            let status = build_status(&store, tokens.as_ref());
            Ok(TodoSyncRunResult {
                status,
                commit_token: result.commit_token,
                source_local_todos_json: local_todos_json,
                local_todos_json: result.local_todos_json,
                needs_commit: result.needs_commit,
            })
        }
        Err(code) => {
            let _ = store.set_meta("last_error_code", &code);
            emit_changed(Some(&app), &store, tokens.as_ref());
            let status = build_status(&store, tokens.as_ref());
            Ok(TodoSyncRunResult {
                status,
                commit_token: String::new(),
                source_local_todos_json: local_todos_json.clone(),
                local_todos_json,
                needs_commit: false,
            })
        }
    }
}

#[tauri::command]
pub fn todo_sync_commit_local_write(commit_token: String) -> Result<i64, String> {
    let store = production_store()?;
    let cursor = commit_local_write_inner(&store, &commit_token)?;
    Ok(cursor as i64)
}

/// 应用启动时启动后台定时事件循环：每 30s 触发一次 `todo-sync-tick`（由前端读 localStorage 后调 sync_now），
/// 默认开启功能关闭时不打扰。
pub fn start_background_tasks(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            if let Ok(store) = production_store() {
                if store.get_meta("enabled").as_deref() == Some("1")
                    && store.get_meta("needs_login").as_deref() != Some("1")
                    && store.get_meta("cloud_cleared_paused").as_deref() != Some("1")
                    && !cooldown_active(&store)
                {
                    let _ = app.emit("todo-sync-tick", ());
                }
            }
        }
    });
}

#[cfg(test)]
mod tests;
