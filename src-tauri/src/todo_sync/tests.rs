use super::*;
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_DB_COUNTER: AtomicU64 = AtomicU64::new(1);

fn temp_store(label: &str) -> (MetaStore, PathBuf) {
    let seq = TEST_DB_COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "maltese-t70-{label}-{}-{seq}-{}.sqlite",
        std::process::id(),
        random_hex(6)
    ));
    let store = MetaStore::open_at(&path).expect("open temp sync meta db");
    (store, path)
}

fn cleanup_store(store: MetaStore, path: &Path) {
    drop(store);
    let _ = fs::remove_file(path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

fn local_map(id: &str, title: &str, created_at: i64) -> Map<String, Value> {
    serde_json::from_value(json!({
        "id": id,
        "title": title,
        "completed": false,
        "createdAt": created_at,
        "completedAt": null,
        "startedAt": null,
        "activeSince": null,
        "elapsedMs": 0,
    }))
    .unwrap()
}

fn local_json(items: Vec<Map<String, Value>>) -> String {
    Value::Array(items.into_iter().map(Value::Object).collect()).to_string()
}

fn make_wire(id: &str, title: &str, updated_at: i64, deleted: bool) -> WireTodoItem {
    WireTodoItem {
        id: id.to_string(),
        title: title.to_string(),
        completed: false,
        created_at: updated_at - 100,
        completed_at: None,
        started_at: None,
        active_since: None,
        elapsed_ms: 0,
        updated_at_ms: updated_at,
        deleted,
        server_seq: 1,
        updated_by_device_id: None,
    }
}

/// 内存 mock 同步服务端：真实模拟 keyset 分页、LWW、墓碑、幂等、reset 与自定义拒绝规则。
#[derive(Default)]
struct MockServer {
    items: HashMap<String, WireTodoItem>,
    sync_seq: u64,
    min_retention_seq: u64,
    floor_seq: u64,
    cloud_cleared: bool,
    force_cursor_stall: bool,
    calls: Vec<(String, String, Option<String>)>,
}

impl MockServer {
    fn new() -> Self {
        Self::default()
    }

    fn put_row(&mut self, mut w: WireTodoItem) {
        self.sync_seq += 1;
        w.server_seq = self.sync_seq as i64;
        self.items.insert(w.id.clone(), w);
    }

    fn handle(&mut self, method: &str, path: &str, body: Option<String>) -> (u16, String, Option<u64>) {
        self.calls
            .push((method.to_string(), path.to_string(), body.clone()));

        if method == "POST" && path == "/v1/sync/push" {
            let raw = body.clone().unwrap_or_default();
            let parsed: Value = serde_json::from_str(&raw).unwrap();
            let ops = parsed.get("ops").and_then(Value::as_array).cloned().unwrap_or_default();

            // 模拟特定标题触发 400（二分隔离测试用）。
            let has_bad = ops.iter().any(|op| {
                op.pointer("/item/title")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.contains("BAD-INVALID-CHAR"))
            });
            if has_bad {
                return (400, json!({"error":{"code":"invalid_body","message":"static"}}).to_string(), None);
            }
            // 模拟多 ops 合并请求体 >6500B 报 413；拆半后每条 <4KB 的单条/小批量 <6500B 即可通过。
            if raw.len() > 6500 {
                return (413, json!({"error":{"code":"payload_too_large","message":"too large"}}).to_string(), None);
            }

            let mut results = Vec::new();
            for op in ops {
                let op_id = op.get("op_id").and_then(Value::as_str).unwrap_or("").to_string();
                let item_val = op.get("item").cloned().unwrap_or(Value::Null);
                let sent: WireTodoItem = serde_json::from_value(item_val).unwrap();
                let existing = self.items.get(&sent.id).cloned();
                let server_wins = existing
                    .as_ref()
                    .is_some_and(|cur| cur.updated_at_ms > sent.updated_at_ms);
                if server_wins {
                    results.push(json!({
                        "op_id": op_id,
                        "status": "stale",
                        "item": existing.unwrap(),
                    }));
                } else {
                    let mut canonical = sent.clone();
                    canonical.title = canonical.title.trim().to_string();
                    canonical.updated_by_device_id = None;
                    self.put_row(canonical.clone());
                    results.push(json!({
                        "op_id": op_id,
                        "status": "applied",
                        "item": canonical,
                    }));
                }
            }
            return (
                200,
                json!({"server_time_ms": now_ms(), "todo_seq": self.sync_seq, "results": results}).to_string(),
                None,
            );
        }

        if method == "GET" && path.starts_with("/v1/sync/pull") {
            let since = path
                .split("since_seq=")
                .nth(1)
                .and_then(|s| s.split('&').next())
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            if self.force_cursor_stall {
                return (
                    200,
                    json!({"server_time_ms": now_ms(), "items": [], "next_seq": 5, "has_more": true, "reset_required": false, "reset_reason": null}).to_string(),
                    None,
                );
            }
            if self.cloud_cleared && since > 0 {
                return (
                    200,
                    json!({"server_time_ms": now_ms(), "items": [], "next_seq": 0, "has_more": false, "reset_required": true, "reset_reason": "cloud_cleared"}).to_string(),
                    None,
                );
            }
            if since > self.sync_seq {
                return (
                    200,
                    json!({"server_time_ms": now_ms(), "items": [], "next_seq": 0, "has_more": false, "reset_required": true, "reset_reason": "cursor_ahead"}).to_string(),
                    None,
                );
            }
            if since > 0 && since < self.floor_seq {
                return (
                    200,
                    json!({"server_time_ms": now_ms(), "items": [], "next_seq": 0, "has_more": false, "reset_required": true, "reset_reason": "retention_expired"}).to_string(),
                    None,
                );
            }
            let mut rows: Vec<WireTodoItem> = self
                .items
                .values()
                .filter(|w| (w.server_seq as u64) > since)
                .cloned()
                .collect();
            rows.sort_by_key(|w| w.server_seq);
            rows.truncate(100);
            let next_seq = rows.last().map(|w| w.server_seq as u64).unwrap_or(since);
            let last_seq_in_page = rows.last().map(|w| w.server_seq).unwrap_or(-1);
            let max_seq = self.items.values().map(|w| w.server_seq).max().unwrap_or(0);
            let has_more = last_seq_in_page >= 0 && (max_seq > last_seq_in_page as i64 || rows.len() >= 100);
            let _ = &mut rows;
            return (
                200,
                json!({
                    "server_time_ms": now_ms(),
                    "items": rows,
                    "next_seq": next_seq,
                    "has_more": has_more,
                    "reset_required": false,
                    "reset_reason": null,
                })
                .to_string(),
                None,
            );
        }

        (404, "{}".into(), None)
    }
}

struct MockTransport {
    server: MockServer,
}

impl SyncTransport for MockTransport {
    fn request<'a>(
        &'a mut self,
        method: &'a str,
        path: &'a str,
        body: Option<String>,
    ) -> futures_util::future::BoxFuture<'a, Result<(u16, String, Option<u64>), String>> {
        Box::pin(async move { Ok(self.server.handle(method, path, body)) })
    }
}

fn seed_baseline(store: &MetaStore, cursor: u64, items: &[WireTodoItem]) {
    store
        .commit_applied_state(cursor, items, &HashSet::new(), &HashSet::new(), &HashMap::new(), &[], &HashSet::new(), "")
        .unwrap();
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();
}

async fn run_cycle_and_commit(store: &MetaStore, local: &str, server: MockServer) -> (CycleResult, MockServer, String) {
    let mut tr = MockTransport { server };
    let res = execute_sync_cycle(store, local, &mut tr).await.unwrap();
    let server = tr.server;
    if res.needs_commit {
        // 模拟前端写 localStorage 成功后调用两阶段提交。
        let pending_map = pending_commits().lock().unwrap();
        assert!(pending_map.contains_key(&res.commit_token));
        drop(pending_map);
        commit_local_write_inner(store, &res.commit_token).unwrap();
    }
    let out_local = res.local_todos_json.clone();
    (res, server, out_local)
}

#[test]
fn uuid_and_hex_helpers_are_valid_and_unique() {
    assert!(is_hex64(&"a".repeat(64)));
    assert!(!is_hex64(&"g".repeat(64)));
    assert!(!is_hex64("abc"));
    assert!(is_valid_uuid("11111111-1111-4111-8111-111111111111"));
    assert!(!is_valid_uuid("11111111-1111-4111-8111-11111111111g"));
    let mut set = HashSet::new();
    for _ in 0..500 {
        let id = random_uuid_v4();
        assert!(is_valid_uuid(&id), "{id}");
        assert_eq!(id.chars().nth(14), Some('4'));
        assert!(set.insert(id), "uuid must be unique");
    }
}

#[test]
fn wire_local_mapping_preserves_extra_fields_and_omits_server_fields_on_push() {
    let mut map = local_map("todo-1", "  保留额外字段  ", 1_700_000_000_000);
    map.insert("customMeta".into(), json!({"k": 42}));
    let w = WireTodoItem::from_local_map(&map, 1_700_000_000_500);
    let mut restored_map = w.write_into_local(Some(&map));
    assert_eq!(restored_map.get("customMeta").unwrap(), &json!({"k": 42}));
    assert_eq!(map_str(&restored_map, "title"), "  保留额外字段  ");
    restored_map.insert("customMeta".into(), json!({"k": 43}));

    let body = build_push_body(&[("op-1".to_string(), w)]);
    let v: Value = serde_json::from_str(&body).unwrap();
    let item = v.pointer("/ops/0/item").unwrap();
    assert!(item.get("created_at").is_some());
    assert!(item.get("updated_at_ms").is_some());
    assert!(item.get("server_seq").is_none(), "push 不得发送 server_seq");
    assert!(item.get("updated_by_device_id").is_none(), "push 不得发送 updated_by_device_id");
    assert!(item.get("createdAt").is_none(), "push 必须是 snake_case");
}

#[test]
fn monotonic_timestamps_strictly_increase_even_with_clock_backwards_and_restart() {
    let (store, path) = temp_store("clock");
    let t0 = 1_800_000_000_000i64;
    let a1 = store.assign_monotonic_timestamps(&["a".into()], t0).unwrap();
    let a2 = store.assign_monotonic_timestamps(&["a".into()], t0 - 50_000).unwrap();
    assert!(a2["a"] > a1["a"], "时钟回拨也必须严格递增");

    // 换不同 item 也必须大于上一个全局 lastLocal。
    let b1 = store.assign_monotonic_timestamps(&["b".into()], t0 - 100_000).unwrap();
    assert!(b1["b"] > a2["a"]);

    // 重开 SQLite 连接（sidecar 持久化）仍递增。
    let store2 = MetaStore::open_at(&path).unwrap();
    let a3 = store2.assign_monotonic_timestamps(&["a".into()], t0 - 500_000).unwrap();
    assert!(a3["a"] > b1["b"]);
    assert!(a3["a"] >= MIN_UPDATED_AT_MS);
    cleanup_store(store, &path);
}

#[test]
fn pack_push_chunks_respects_20_ops_and_12000_bytes() {
    let items: Vec<(String, WireTodoItem)> = (0..45)
        .map(|i| {
            let mut w = make_wire(&format!("item-{i}"), &"狗".repeat(150), 1_700_000_000_000 + i, false);
            w.title = format!("{i}-{}", "狗".repeat(150));
            (format!("00000000-0000-4000-8000-{i:012}"), w)
        })
        .collect();
    let total = items.len();
    let chunks = pack_push_chunks(items);
    assert!(chunks.len() > 1);
    let mut seen = 0;
    for chunk in &chunks {
        assert!(!chunk.is_empty());
        assert!(chunk.len() <= PUSH_MAX_OPS);
        let len = build_push_body(chunk).len();
        assert!(len <= PUSH_MAX_BYTES, "chunk body {len} > {PUSH_MAX_BYTES}");
        seen += chunk.len();
    }
    assert_eq!(seen, total);
}

#[test]
fn explicit_delete_creates_tombstone_but_rollover_archive_does_not() {
    let t0 = 1_760_000_000_000i64;
    let (store, path) = temp_store("rollover");
    seed_baseline(
        &store,
        10,
        &[make_wire("keep", "保留", t0, false), make_wire("gone", "跨午夜归档", t0, false)],
    );
    let offset = store.get_i64_meta("clock_offset_ms", 0);

    // 跨午夜归档：localStorage 里 gone 消失，但没有显式删除标记 → 绝不产生墓碑。
    let ws = LocalWorkspace::from_inputs(vec![local_map("keep", "保留", t0 - 100)], &store, now_ms() + offset);
    let ops = ws.build_pending_ops();
    assert!(ops.is_empty(), "跨午夜归档不得生成删除墓碑: {ops:?}");

    // 显式删除入口登记 gone → 产生 1 条 deleted=true 且 title='' 的墓碑。
    store.with_conn(|conn| {
        conn.execute("INSERT INTO explicit_deletions(item_id, marked_at_ms) VALUES ('gone', 1)", [])
            .unwrap();
        Ok(())
    }).unwrap();
    let ws2 = LocalWorkspace::from_inputs(vec![local_map("keep", "保留", t0 - 100)], &store, now_ms() + offset);
    let ops2 = ws2.build_pending_ops();
    assert_eq!(ops2.len(), 1);
    assert_eq!(ops2[0].1.id, "gone");
    assert!(ops2[0].1.deleted);
    assert_eq!(ops2[0].1.title, "");
    assert!(ops2[0].1.updated_at_ms > t0);

    cleanup_store(store, &path);
}

#[tokio::test]
async fn sync_pulls_before_push_and_committed_state_is_echo_free() {
    let t0 = 1_800_000_000_000i64;
    let (store, path) = temp_store("basic-sync");
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();
    let mut server = MockServer::new();
    server.put_row(make_wire("srv1", "手机待办", t0, false));

    let local = local_json(vec![local_map("loc1", "电脑待办", t0)]);
    let (res, server_after, out_local) = run_cycle_and_commit(&store, &local, server).await;

    assert!(res.ok, "state={} needs_commit={}", res.state, res.needs_commit);
    let first_get = server_after.calls.iter().position(|(m, _, _)| m == "GET").unwrap();
    let first_post = server_after.calls.iter().position(|(m, _, _)| m == "POST");
    if let Some(p) = first_post {
        assert!(first_get < p, "必须先拉取再推送");
    }
    assert_eq!(server_after.items.len(), 2, "两端各 1 条合并后服务端应有 2 条");
    assert_eq!(store.get_i64_meta("last_seq", 0), 1, "push 的新 server_seq 不直接推进拉取游标");

    let parsed_local: Vec<Value> = serde_json::from_str(&out_local).unwrap();
    assert_eq!(parsed_local.len(), 2);

    // 第二轮：已提交基线与 localStorage 一致 → 绝不产生 echo push。
    let calls_before = server_after.calls.len();
    let (res2, server_after2, out_local2) = run_cycle_and_commit(&store, &out_local, server_after).await;
    assert!(res2.ok);
    let post_count_after = server_after2.calls[calls_before..].iter().filter(|(m, _, _)| m == "POST").count();
    assert_eq!(post_count_after, 0, "无本地改动不得产生 echo push");
    assert_eq!(parsed_local_len(&out_local2), 2);
    assert_eq!(store.get_i64_meta("last_seq", 0), 2, "下轮拉取合并自身 push 后推进游标");
    cleanup_store(store, &path);
}

fn parsed_local_len(json_text: &str) -> usize {
    serde_json::from_str::<Vec<Value>>(json_text).map(|v| v.len()).unwrap_or(0)
}

#[tokio::test]
async fn commit_refused_on_account_mismatch_or_bad_token() {
    let (store, path) = temp_store("commit-guard");
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();
    let server = MockServer::new();
    let mut tr = MockTransport { server };
    let res = execute_sync_cycle(&store, "[]", &mut tr).await.unwrap();
    assert!(res.needs_commit);

    assert_eq!(
        commit_local_write_inner(&store, "bad-token"),
        Err("COMMIT_TOKEN_INVALID".to_string())
    );
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000099").unwrap();
    assert_eq!(
        commit_local_write_inner(&store, &res.commit_token),
        Err("COMMIT_ACCOUNT_MISMATCH".to_string())
    );
    assert_eq!(store.get_i64_meta("last_seq", 0), 0, "拒绝提交时游标不得前进");
    cleanup_store(store, &path);
}

#[tokio::test]
async fn push_400_and_413_bisect_and_quarantine_bad_item_without_blocking_others() {
    let t0 = 1_800_000_000_000i64;
    let (store, path) = temp_store("quarantine");
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();

    let maps = vec![
        local_map("good-1", "好任务1", t0),
        local_map("bad-1", "BAD-INVALID-CHAR-坏标题", t0),
        local_map("good-2", "好任务2", t0),
        local_map("big-1", &"长".repeat(1000), t0), // 单条约 3KB，多 ops 合并包 >6500B 触发 413 拆包
        local_map("good-3", "好任务3", t0),
    ];
    let local = local_json(maps);
    let mut server = MockServer::new();
    // big-1 标题超长在真实服务端也会 400，本 mock 允许通过但受 6000B body 上限约束。
    let (res, server_after, out_local) = run_cycle_and_commit(&store, &local, server).await;

    assert_eq!(store.quarantine_count(), 1, "只有 bad-1 应进隔离队列");
    assert!(server_after.items.contains_key("good-1"));
    assert!(server_after.items.contains_key("good-2"));
    assert!(server_after.items.contains_key("good-3"));
    assert!(!server_after.items.contains_key("bad-1"));
    assert!(out_local.contains("BAD-INVALID-CHAR-坏标题"), "隔离绝不能删本地待办正文");
    assert!(res.needs_commit);

    // 第二轮：隔离中且内容未变 → 不再重推 bad-1；其余已完成 → 0 push 或 0 包含 bad-1 的 push。
    let mut tr2 = MockTransport { server: server_after };
    let calls_before2 = tr2.server.calls.len();
    let res2 = execute_sync_cycle(&store, &out_local, &mut tr2).await.unwrap();
    for (_, _, body) in &tr2.server.calls[calls_before2..] {
        if let Some(b) = body {
            assert!(!b.contains("BAD-INVALID-CHAR"), "隔离相同内容不得重复推送");
        }
    }
    let _ = res2;
    cleanup_store(store, &path);
}

#[tokio::test]
async fn cloud_cleared_pauses_auto_push_until_user_confirms() {
    let (store, path) = temp_store("cloud-clear");
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();
    store.set_meta("last_seq", "10").unwrap();
    let mut server = MockServer::new();
    server.cloud_cleared = true;
    server.sync_seq = 20;
    server.floor_seq = 21;

    let local = local_json(vec![local_map("local-keep", "本地待办保留", 1_760_000_000_000)]);
    let mut tr = MockTransport { server };
    let r1 = execute_sync_cycle(&store, &local, &mut tr).await.unwrap();
    assert_eq!(r1.state, "cloud_cleared");
    assert!(!r1.needs_commit);
    assert_eq!(store.get_meta("cloud_cleared_paused").as_deref(), Some("1"));
    assert!(!r1.local_todos_json.is_empty());
    assert_eq!(tr.server.calls.iter().filter(|(m, _, _)| m == "POST").count(), 0);

    // 已暂停期间即使外部继续触发同步也零网络请求。
    let calls_before = tr.server.calls.len();
    let r2 = execute_sync_cycle(&store, &local, &mut tr).await.unwrap();
    assert_eq!(r2.state, "cloud_cleared");
    assert_eq!(tr.server.calls.len(), calls_before);

    cleanup_store(store, &path);
}

#[tokio::test]
async fn cursor_ahead_triggers_rebuild_from_zero_and_replays_local_outbox() {
    let t0 = 1_800_000_000_000i64;
    let (store, path) = temp_store("rebuild");
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();
    store.set_meta("last_seq", "999").unwrap();
    seed_baseline(&store, 999, &[]);
    store.set_meta("last_seq", "999").unwrap();

    let mut server = MockServer::new();
    server.put_row(make_wire("srv-existing", "服务端已有", t0, false));

    let local = local_json(vec![
        local_map("srv-existing", "服务端已有", t0 - 100),
        local_map("local-outbox", "本地未推送新项", t0 - 50),
    ]);
    let (res, server_after, out_local) = run_cycle_and_commit(&store, &local, server).await;
    assert!(res.ok);
    assert_eq!(res.state, "rebuilt");
    assert!(server_after.items.contains_key("local-outbox"), "本地 outbox 必须在全量重拉后重放");
    assert!(server_after.items.contains_key("srv-existing"));
    assert!(out_local.contains("local-outbox") && out_local.contains("srv-existing"));
    cleanup_store(store, &path);
}

#[tokio::test]
async fn cursor_stall_is_detected_and_aborted() {
    let (store, path) = temp_store("stall");
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();
    store.set_meta("last_seq", "5").unwrap();
    let mut server = MockServer::new();
    server.force_cursor_stall = true;
    let mut tr = MockTransport { server };
    let err = execute_sync_cycle(&store, "[]", &mut tr).await.unwrap_err();
    assert_eq!(err, "CURSOR_STALL");
    assert!(tr.server.calls.len() <= 2);
    cleanup_store(store, &path);
}

#[tokio::test]
async fn lww_merge_respects_timestamps_for_clean_and_dirty_local_items() {
    let t0 = now_ms() - 1_000_000;
    let (store, path) = temp_store("lww");
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();
    seed_baseline(
        &store,
        3,
        &[
            make_wire("clean-x", "旧clean", t0, false),
            make_wire("dirty-y", "旧dirty", t0, false),
        ],
    );
    store.set_meta("last_seq", "3").unwrap();

    let mut server = MockServer::new();
    server.sync_seq = 5;
    let mut srv_clean = make_wire("clean-x", "远端新clean", t0 + 100, false);
    srv_clean.server_seq = 4;
    server.items.insert("clean-x".into(), srv_clean);
    let mut srv_dirty = make_wire("dirty-y", "远端改dirty", t0 + 100, false);
    srv_dirty.server_seq = 5;
    server.items.insert("dirty-y".into(), srv_dirty);
    server.sync_seq = 5;

    let local = local_json(vec![
        local_map("clean-x", "旧clean", t0 - 100),
        local_map("dirty-y", "本地刚改的dirty", t0 - 100),
    ]);
    let (res, server_after, out_local) = run_cycle_and_commit(&store, &local, server).await;
    assert!(res.ok, "state={}", res.state);
    assert!(out_local.contains("远端新clean"), "干净项应接受远端较新版本: {out_local}");
    assert!(out_local.contains("本地刚改的dirty"), "本地较新修改应保留: {out_local}");
    assert_eq!(server_after.items.get("dirty-y").unwrap().title, "本地刚改的dirty");
    cleanup_store(store, &path);
}

#[tokio::test]
async fn quarantined_local_item_is_protected_from_remote_overwrite_and_auto_repush() {
    let t0 = 1_800_000_000_000i64;
    let (store, path) = temp_store("q-protect");
    store.set_meta("account_id", "00000000-0000-4000-8000-000000000001").unwrap();
    seed_baseline(&store, 2, &[make_wire("q1", "基线旧标题", t0, false)]);
    store.set_meta("last_seq", "2").unwrap();

    // 预置隔离记录，content_sig 与当前本地一致。
    let local_map_q = local_map("q1", "本地被隔离的正文", t0 - 100);
    let q_wire = WireTodoItem::from_local_map(&local_map_q, 0);
    store.with_conn(|conn| {
        conn.execute(
            "INSERT INTO quarantine_items(item_id, payload, content_sig, reason, failed_at_ms) VALUES ('q1', '{}', ?, 'HTTP-400', 1)",
            params![q_wire.content_sig()],
        ).unwrap();
        Ok(())
    }).unwrap();

    let mut server = MockServer::new();
    let mut srv = make_wire("q1", "云端新版本", t0 + 500, false);
    srv.server_seq = 3;
    server.items.insert("q1".into(), srv);
    server.sync_seq = 3;

    let local = local_json(vec![local_map_q]);
    let (_res, server_after, out_local) = run_cycle_and_commit(&store, &local, server).await;
    assert!(out_local.contains("本地被隔离的正文"), "隔离项本地正文不得被远端覆盖: {out_local}");
    assert_eq!(server_after.items.get("q1").unwrap().title, "云端新版本");
    assert!(server_after.calls.iter().filter(|(m, _, _)| m == "POST").all(|(_, _, b)| {
        !b.as_deref().unwrap_or("").contains("q1")
    }));
    cleanup_store(store, &path);
}

struct MemoryTokens {
    inner: Mutex<HashMap<String, String>>,
}

impl TokenStore for MemoryTokens {
    fn get(&self, user: &str) -> Option<String> {
        self.inner.lock().unwrap().get(user).cloned()
    }
    fn set(&self, user: &str, value: &str) -> Result<(), String> {
        self.inner.lock().unwrap().insert(user.to_string(), value.to_string());
        Ok(())
    }
    fn remove(&self, user: &str) {
        self.inner.lock().unwrap().remove(user);
    }
}

#[test]
fn status_and_needs_login_reflect_token_store_without_exposing_tokens() {
    let (store, path) = temp_store("status");
    let tokens = MemoryTokens { inner: Mutex::new(HashMap::new()) };
    assert!(!build_status(&store, &tokens).logged_in);
    assert!(!build_status(&store, &tokens).enabled);

    tokens.set("device_token", &"a".repeat(64)).unwrap();
    store.set_meta("enabled", "1").unwrap();
    let s1 = build_status(&store, &tokens);
    assert!(s1.logged_in && s1.enabled);

    enter_needs_login(None, &store, &tokens);
    let s2 = build_status(&store, &tokens);
    assert!(s2.needs_login && !s2.logged_in);
    assert!(tokens.get("device_token").is_none(), "NEEDS_LOGIN 必须清掉 token");
    cleanup_store(store, &path);
}
