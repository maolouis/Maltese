//! T-71 hotfix：官方宿主插件 Preset 信任、无损迁移、预置优先与 Local 红线的回归测试。

use super::*;
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

const PRESET_IDS: [&str; 6] = [
    "video-automation",
    "relation",
    "orca-monitor",
    "douyin-open-cli",
    "sticker-pack",
    "douyin-minigames",
];

fn examples_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/plugins")
}

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "t71-preset-{label}-{}-{nanos}-{}",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("create dst dir");
    for entry in fs::read_dir(src).expect("read src dir") {
        let entry = entry.expect("dir entry");
        let path = entry.path();
        let target = dst.join(entry.file_name());
        if path.is_dir() {
            copy_dir_recursive(&path, &target);
        } else {
            fs::copy(&path, &target).expect("copy file");
        }
    }
}

fn seed_preset_root(preset_root: &Path, ids: &[&str]) {
    let _ = fs::remove_dir_all(preset_root);
    fs::create_dir_all(preset_root).expect("create preset root");
    for id in ids {
        copy_dir_recursive(&examples_root().join(id), &preset_root.join(id));
    }
    let baseline = plugin_package::compute_preset_baseline(preset_root, ids).expect("compute baseline");
    let json = serde_json::to_vec_pretty(&baseline).expect("serialize baseline");
    fs::write(preset_root.join(plugin_package::PRESET_BASELINE_FILE), json).expect("write baseline");
}

fn make_roots(base: &Path, preset_root: &Path) -> plugin_store::PluginRoots {
    let roots = plugin_store::PluginRoots::from_data_root(&base.join("data"), Some(preset_root.to_path_buf()));
    roots.ensure_layout().expect("ensure plugin roots layout");
    roots
}

fn sorted_ids<'a>(items: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut ids: Vec<String> = items.into_iter().map(str::to_string).collect();
    ids.sort();
    ids
}

fn collect_files(root: &Path) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    fn walk(base: &Path, current: &Path, out: &mut BTreeSet<String>) {
        if let Ok(entries) = fs::read_dir(current) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(base, &path, out);
                } else {
                    let rel = path
                        .strip_prefix(base)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/");
                    out.insert(rel);
                }
            }
        }
    }
    walk(root, root, &mut out);
    out
}

fn write_legacy_user_plugin(dir: &Path, id: &str, marker: &[u8]) {
    fs::create_dir_all(dir.join("bin")).expect("create legacy dir");
    let manifest = serde_json::json!({
        "id": id,
        "name": format!("Legacy {id}"),
        "version": "0.1.0",
        "ui": "index.html",
        "capabilities": ["process"]
    });
    fs::write(
        dir.join(plugin_package::MANIFEST_FILE),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(dir.join("index.html"), b"<html>legacy</html>").unwrap();
    fs::write(dir.join("bin").join("custom-note.txt"), marker).unwrap();
}

fn write_v2_local_plugin(dir: &Path, id: &str) {
    fs::create_dir_all(dir).unwrap();
    let manifest = serde_json::json!({
        "schemaVersion": 2,
        "id": id,
        "name": format!("Third {id}"),
        "version": "1.0.0",
        "description": "third party test plugin",
        "author": "qa",
        "homepage": "https://example.com",
        "license": "MIT",
        "minHostVersion": "2.1.1",
        "ui": "index.html",
        "capabilities": ["process"],
        "actions": [{
            "id": "run-echo",
            "label": "Echo",
            "command": "powershell.exe",
            "args": ["-NoProfile", "-Command", "Write-Output ok"]
        }]
    });
    fs::write(
        dir.join(plugin_package::MANIFEST_FILE),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(dir.join("index.html"), b"<html><body>third party</body></html>").unwrap();
}

fn read_all_audit_lines(roots: &plugin_store::PluginRoots) -> Vec<Value> {
    let mut lines = Vec::new();
    if let Ok(entries) = fs::read_dir(&roots.audit_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().map(|ext| ext == "jsonl").unwrap_or(false) {
                if let Ok(text) = fs::read_to_string(&path) {
                    for line in text.lines().filter(|line| !line.trim().is_empty()) {
                        lines.push(serde_json::from_str::<Value>(line).expect("valid audit json line"));
                    }
                }
            }
        }
    }
    lines
}

#[test]
fn preset_baseline_matches_committed_repo_baseline() {
    let preset_root = examples_root();
    // 仓库内基线单独存放在 examples/preset-baseline/，经 tauri.conf.json bundle.resources 映射为安装目录的 plugins/preset-baseline.json。
    let baseline_path = preset_root
        .parent()
        .unwrap()
        .join("preset-baseline")
        .join(plugin_package::PRESET_BASELINE_FILE);
    let baseline: plugin_package::PresetBaseline = serde_json::from_slice(
        &fs::read(&baseline_path).expect("read committed preset-baseline.json"),
    )
    .expect("parse committed preset-baseline.json");
    assert_eq!(baseline.version, 1);
    let expected_ids = sorted_ids(PRESET_IDS);
    assert_eq!(
        baseline.plugins.keys().cloned().collect::<Vec<_>>(),
        expected_ids
    );
    for id in PRESET_IDS {
        let dir = preset_root.join(id);
        let validated = plugin_package::validate_manifest_in_dir(&dir, PluginTrust::Preset)
            .unwrap_or_else(|error| panic!("preset {id} manifest invalid: {error}"));
        assert_eq!(validated.manifest.id, id);
        assert_eq!(validated.manifest.schema_version, 2);
        assert_eq!(validated.manifest.ui.as_str(), "host");
        assert!(!validated.manifest.license.trim().is_empty());
        assert!(validated
            .manifest
            .capabilities
            .iter()
            .all(|cap| matches!(cap.as_str(), "process" | "ui.html" | "stickerPack")));
        let entry = baseline.plugins.get(id).unwrap();
        assert!(
            plugin_package::verify_preset_entry(&dir, entry),
            "preset baseline hash mismatch for {id} (check LF line endings / baseline sync)"
        );
    }
}

#[test]
fn boss_site_old_dirs_migrate_losslessly_idempotently_and_presets_win() {
    let base = temp_dir("boss-site");
    let preset_root = base.join("install/plugins");
    seed_preset_root(&preset_root, &PRESET_IDS);
    let roots = make_roots(&base, &preset_root);

    // 1. 复刻老板现场：data/plugins 下 6 个无 installed.json 的旧官方目录 + hello-world 测试目录。
    let legacy_ids = [
        "billiards",
        "douyin-open-cli",
        "orca-monitor",
        "relation",
        "relationship",
        "video-automation",
        "hello-world",
    ];
    let mut sentinels = std::collections::BTreeMap::new();
    for (idx, id) in legacy_ids.iter().enumerate() {
        let marker = format!("LEGACY-SENTINEL-{id}-{idx}-不要丢数据").into_bytes();
        let dir = roots.plugin_dir(id);
        write_legacy_user_plugin(&dir, id, &marker);
        sentinels.insert(*id, (marker.clone(), dir.join("bin/custom-note.txt")));
        // 用户目录下还有散装 zip / 额外素材文件，也必须随目录原样保留。
        fs::write(dir.join("extra-asset.bin"), marker.iter().map(|b| !b).collect::<Vec<u8>>()).unwrap();
    }

    // .staging / .backup 等非普通插件目录绝不被当成官方旧插件搬走。
    fs::create_dir_all(roots.plugins_root.join(".staging")).unwrap();
    fs::write(roots.plugins_root.join(".staging/keep.txt"), b"staging-marker").unwrap();
    fs::create_dir_all(roots.plugins_root.join(".backup")).unwrap();
    fs::write(roots.plugins_root.join(".backup/keep.txt"), b"backup-marker").unwrap();

    // 普通第三方目录（非保留 ID）绝不迁移；未登记的手工目录仍按 fail-closed 处理。
    write_v2_local_plugin(&roots.plugin_dir("rogue-third"), "rogue-third");
    fs::write(roots.plugin_dir("rogue-third/owner.txt"), b"third-party-untouched").unwrap();

    // plugin-data/<id> 用户数据（含 relationship 与 relation 各自独立数据）原样保留。
    fs::create_dir_all(roots.plugin_data_dir("relationship")).unwrap();
    fs::write(roots.plugin_data_dir("relationship/secret.json"), b"{\"rel\":\"keep-me\"}").unwrap();
    fs::create_dir_all(roots.plugin_data_dir("relation")).unwrap();
    fs::write(roots.plugin_data_dir("relation/keep.json"), b"{\"r\":\"also-keep\"}").unwrap();
    fs::create_dir_all(roots.plugin_data_dir("billiards")).unwrap();
    fs::write(roots.plugin_data_dir("billiards/score.json"), b"{\"best\":108}").unwrap();

    // installed.json 预置：一条正常第三方已安装记录（绝不可丢）+ 旧的官方孤立记录。
    let third_src = base.join("third-src");
    write_v2_local_plugin(&third_src, "demo-third");
    let third_record = plugin_store::install_plugin_from_source(&roots, &third_src.to_string_lossy())
        .expect("install legitimate third-party v2 plugin");
    let mut state = plugin_store::read_installed_state(&roots).unwrap();
    assert!(state.plugins.contains_key("demo-third"));
    for orphan in ["billiards", "relation", "relationship"] {
        let mut orphan_record = third_record.clone();
        orphan_record.installed_version = "0.1.0".to_string();
        state.plugins.insert(orphan.to_string(), orphan_record);
    }
    plugin_store::write_installed_state(&roots, &state).unwrap();
    let third_record_before = state.plugins.get("demo-third").cloned().unwrap();
    let installed_json_before = fs::read(roots.installed_path()).unwrap();

    // 2. 执行官方旧目录无损迁移。
    let summary = plugin_store::migrate_official_user_plugins(&roots).expect("migration runs");

    let mut expected_migrated = sorted_ids(legacy_ids);
    assert_eq!(sorted_ids(summary.migrated.iter().map(String::as_str)), expected_migrated);
    assert!(summary.migrated_relationship);
    assert!(summary.migrated_billiards);
    assert!(summary
        .warnings
        .iter()
        .any(|w| w.contains("relationship") && w.contains("原样保留")));
    assert!(summary
        .warnings
        .iter()
        .any(|w| w.contains("billiards") && w.contains("台球")));

    // 原目录已不在 data/plugins 下直接占位；备份目录完整保留全部原始字节与迁移标记文件。
    for id in legacy_ids {
        assert!(
            !roots.plugin_dir(id).exists(),
            "legacy dir {id} should be moved out of data/plugins"
        );
    }
    let backup_root = roots.plugins_root.join(plugin_store::MIGRATED_BACKUP_DIR);
    let backup_entries: Vec<PathBuf> = fs::read_dir(&backup_root)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    assert_eq!(backup_entries.len(), legacy_ids.len(), "one backup per migrated id");
    for (id, (marker, _)) in &sentinels {
        let matched: Vec<&PathBuf> = backup_entries
            .iter()
            .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with(&format!("{id}-")))
            .collect();
        assert_eq!(matched.len(), 1, "exactly one backup folder for {id}");
        let backup_dir = matched[0];
        assert_eq!(
            fs::read(backup_dir.join("bin/custom-note.txt")).unwrap(),
            *marker,
            "custom bytes preserved for {id}"
        );
        let marker_json: Value = serde_json::from_slice(
            &fs::read(backup_dir.join(".maltese-migration.json")).unwrap(),
        )
        .expect("migration marker json");
        assert_eq!(marker_json["pluginId"].as_str(), Some(*id));
        assert!(marker_json["migratedAt"].is_string() || marker_json["migrated_at"].is_string() || marker_json["timestamp"].is_u64() || marker_json.get("reason").is_some());
    }

    // .staging / .backup / 第三方目录原地不动。
    assert_eq!(
        fs::read(roots.plugins_root.join(".staging/keep.txt")).unwrap(),
        b"staging-marker"
    );
    assert_eq!(
        fs::read(roots.plugins_root.join(".backup/keep.txt")).unwrap(),
        b"backup-marker"
    );
    assert_eq!(
        fs::read(roots.plugin_dir("rogue-third/owner.txt")).unwrap(),
        b"third-party-untouched"
    );

    // plugin-data 完全未动，relationship 与 relation 未互相合并。
    assert_eq!(
        fs::read(roots.plugin_data_dir("relationship/secret.json")).unwrap(),
        b"{\"rel\":\"keep-me\"}"
    );
    assert_eq!(
        fs::read(roots.plugin_data_dir("relation/keep.json")).unwrap(),
        b"{\"r\":\"also-keep\"}"
    );
    assert_eq!(
        fs::read(roots.plugin_data_dir("billiards/score.json")).unwrap(),
        b"{\"best\":108}"
    );

    // installed.json：第三方记录原样保留；被迁移官方孤立记录被清理。
    let state_after = plugin_store::read_installed_state(&roots).unwrap();
    assert_eq!(state_after.plugins.get("demo-third"), Some(&third_record_before));
    for id in ["billiards", "relation", "relationship"] {
        assert!(!state_after.plugins.contains_key(id));
    }

    // 审计：包含 event="migrate"，reason 只记标识与备份名、不含绝对路径。
    let audit_lines = read_all_audit_lines(&roots);
    let base_str = base.to_string_lossy().to_string();
    let migrate_events: Vec<&Value> = audit_lines
        .iter()
        .filter(|line| line["event"].as_str() == Some("migrate"))
        .collect();
    assert!(migrate_events.len() >= legacy_ids.len(), "migrate audit entries recorded");
    for line in &migrate_events {
        assert_eq!(line["outcome"].as_str(), Some("ok"));
        let reason = line["reason"].as_str().unwrap_or("");
        assert!(!reason.contains(&base_str), "audit reason must not leak absolute path: {reason}");
        assert!(!reason.contains("--"), "audit reason must not contain raw args: {reason}");
    }

    // 3. 列表与可用性：6 个预置各恰好一张卡，Preset/locked/integrity=ok，可打开运行、不可卸载。
    for _ in 0..2 {
        let list = list_plugins_in_roots(&roots);
        assert!(
            !list.errors.iter().any(|e| e.contains("plugin_modified")),
            "no fake plugin_modified errors after migration: {:?}",
            list.errors
        );
        for id in PRESET_IDS {
            let matches: Vec<&PluginInfo> = list.plugins.iter().filter(|p| p.id == id).collect();
            assert_eq!(matches.len(), 1, "exactly one card for preset {id}");
            let card = matches[0];
            assert!(!card.builtin);
            assert!(card.locked);
            assert_eq!(card.trust, "preset");
            assert_eq!(card.integrity, "ok");
            assert_eq!(card.schema_version, 2);
            assert_eq!(card.ui.as_deref(), Some("host"));
        }
        for retired in ["billiards", "relationship", "hello-world"] {
            assert!(
                !list.plugins.iter().any(|p| p.id == retired),
                "retired plugin {retired} must not get a preset card"
            );
        }
        for card in &list.plugins {
            assert_ne!(card.integrity, "missing");
            assert_ne!(card.integrity, "modified");
        }
    }

    for id in PRESET_IDS {
        let usable = ensure_plugin_usable(&roots, id, &[]).expect("preset usable");
        assert_eq!(usable.trust, PluginTrust::Preset);
        assert!(usable.preset);
        assert_eq!(usable.integrity, PluginIntegrity::Ok);
        assert!(usable.directory.starts_with(&preset_root));

        // 启停仍可用：在停用名单内返回 plugin_disabled，不在名单内正常可用。
        let disabled = vec![id.to_string()];
        assert_eq!(
            ensure_plugin_usable(&roots, id, &disabled).unwrap_err().code,
            "plugin_disabled"
        );

        // 卸载被后端拒绝且绝不删除 plugin-data。
        let err = plugin_store::remove_plugin_by_id(&roots, id, true).unwrap_err();
        assert_eq!(err.code, "plugin_locked");
    }
    assert!(roots.plugin_data_dir("relation/keep.json").is_file());

    // 普通未登记第三方仍 fail-closed（plugin_not_installed），绝不借预置放宽 Local 红线。
    assert_eq!(
        ensure_plugin_usable(&roots, "rogue-third", &[]).unwrap_err().code,
        "plugin_not_installed"
    );

    // 4. 幂等：重复启动对账与重复列表不重复迁移、不改动 installed.json、不新增备份目录。
    let installed_after_first = fs::read(roots.installed_path()).unwrap();
    let backups_after_first: Vec<String> = fs::read_dir(&backup_root)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    for _ in 0..2 {
        let report = plugin_store::reconcile_plugin_state(&roots).expect("reconcile idempotent");
        assert!(report.migrated.is_empty(), "second run must not migrate again");
        assert!(
            report.migration_warnings.is_empty(),
            "one-shot migration notices must not repeat on later runs: {:?}",
            report.migration_warnings
        );
        let _ = list_plugins_in_roots(&roots);
    }
    assert_eq!(fs::read(roots.installed_path()).unwrap(), installed_after_first);
    assert_ne!(installed_json_before, installed_after_first); // 首次迁移清理了官方孤立记录
    let backups_after_second: Vec<String> = fs::read_dir(&backup_root)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(backups_after_first, backups_after_second);

    // 预置可由 pet_sticker_packs 以预置根身份正常加载（CC0 示例包 wave.gif）。
    let catalog = crate::pet_sticker_packs::scan_packs(&roots.plugins_root, Some(&preset_root), &[]);
    assert!(!catalog.manager_disabled);
    let sticker_pack = catalog
        .packs
        .iter()
        .find(|pack| pack.plugin_id == "sticker-pack")
        .expect("preset sticker-pack pack should load");
    assert!(sticker_pack
        .entries
        .iter()
        .any(|entry| entry.relative_file.ends_with("wave.gif")));
    assert!(
        !catalog.issues.iter().any(|issue| issue.plugin_id == "sticker-pack"),
        "unexpected preset sticker-pack issues: {:?}",
        catalog.issues
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn fresh_install_lists_six_presets_without_installed_json() {
    let base = temp_dir("fresh-install");
    let preset_root = base.join("install/resources/plugins");
    seed_preset_root(&preset_root, &PRESET_IDS);
    let roots = make_roots(&base, &preset_root);
    assert!(!roots.installed_path().exists());

    let list = list_plugins_in_roots(&roots);
    let listed: Vec<&str> = list.plugins.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(listed, sorted_ids(PRESET_IDS));
    assert!(list.errors.is_empty(), "fresh install has no list errors: {:?}", list.errors);
    for card in &list.plugins {
        assert_eq!(card.trust, "preset");
        assert_eq!(card.integrity, "ok");
        assert!(card.locked);
        assert!(!card.builtin);
        assert!(ensure_plugin_usable(&roots, &card.id, &[]).is_ok());
    }
    assert!(plugin_store::read_installed_state(&roots).unwrap().plugins.is_empty());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn preset_plugins_root_resolves_three_layouts_and_rejects_loose_or_overlapping_dirs() {
    let base = temp_dir("resolve-layouts");
    let data_plugins_root = base.join("user-data/plugins");
    fs::create_dir_all(&data_plugins_root).unwrap();

    // 布局 1：NSIS / cargo tauri-build 平铺布局 <install>/plugins。
    let nsis_root = base.join("nsis");
    fs::create_dir_all(&nsis_root).unwrap();
    seed_preset_root(&nsis_root.join("plugins"), &PRESET_IDS[..1]);
    let resolved = resolve_preset_plugins_root(Some(&nsis_root), Some(&nsis_root), &data_plugins_root);
    assert_eq!(
        resolved.map(|p| p.canonicalize().unwrap()),
        nsis_root.join("plugins").canonicalize().ok()
    );

    // 布局 2：便携 / SOP 布局 <install>/resources/plugins，优先于平铺 <install>/plugins。
    let portable_root = base.join("portable");
    fs::create_dir_all(&portable_root).unwrap();
    seed_preset_root(&portable_root.join("resources/plugins"), &PRESET_IDS[..2]);
    seed_preset_root(&portable_root.join("plugins"), &PRESET_IDS);
    let resolved = resolve_preset_plugins_root(Some(&portable_root), Some(&portable_root), &data_plugins_root);
    assert_eq!(
        resolved.map(|p| p.canonicalize().unwrap()),
        portable_root.join("resources/plugins").canonicalize().ok()
    );

    // 只提供 exe_dir 时同样命中。
    let resolved_exe_only = resolve_preset_plugins_root(None, Some(&portable_root), &data_plugins_root);
    assert_eq!(
        resolved_exe_only.map(|p| p.canonicalize().unwrap()),
        portable_root.join("resources/plugins").canonicalize().ok()
    );

    // 负向：旧的散装 <install>/plugins（只有 zip 或没有 preset-baseline.json 的子目录）不算预置根。
    let loose_root = base.join("loose");
    fs::create_dir_all(loose_root.join("plugins/video-automation")).unwrap();
    fs::write(loose_root.join("plugins/video-automation.zip"), b"PK fake zip").unwrap();
    fs::write(loose_root.join("plugins/billiards.zip"), b"PK fake zip").unwrap();
    fs::write(loose_root.join("plugins/hello-world.zip"), b"PK fake zip").unwrap();
    copy_dir_recursive(
        &examples_root().join("video-automation"),
        &loose_root.join("plugins/video-automation"),
    );
    assert!(resolve_preset_plugins_root(Some(&loose_root), Some(&loose_root), &data_plugins_root).is_none());

    // 负向：预置候选目录与 data_root/plugins 重叠（防止把用户可写目录当只读预置）。
    let overlap_base = base.join("overlap-user/plugins");
    seed_preset_root(&overlap_base, &PRESET_IDS[..1]);
    // candidate 位于 data_plugins_root 内部：
    seed_preset_root(&data_plugins_root.join("nested-preset"), &PRESET_IDS[..1]);
    assert!(resolve_preset_plugins_root(
        Some(&data_plugins_root),
        None,
        &data_plugins_root
    )
    .is_none());
    // data_plugins_root 位于候选内部（candidate = <data_root> 父级形态，候选为 data_plugins_root 祖先）：
    let ancestor_install = base.join("ancestor-data");
    fs::create_dir_all(ancestor_install.join("plugins")).unwrap();
    let nested_data_plugins = ancestor_install.join("plugins/data-sub/plugins");
    seed_preset_root(&nested_data_plugins, &PRESET_IDS[..1]);
    assert!(resolve_preset_plugins_root(
        Some(&ancestor_install),
        None,
        &nested_data_plugins
    )
    .is_none());

    // 负向：候选目录不存在。
    assert!(resolve_preset_plugins_root(Some(&base.join("missing-install")), None, &data_plugins_root).is_none());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn preset_tamper_and_local_shadowing_are_blocked_fail_closed() {
    let base = temp_dir("tamper-shadow");
    let preset_root = base.join("install/plugins");
    seed_preset_root(&preset_root, &PRESET_IDS);
    let roots = make_roots(&base, &preset_root);

    // 迁移窗口期前 user_dir 已有残留同名官方目录（甚至是坏内容）：预置仍然优先且绝不回退。
    write_legacy_user_plugin(&roots.plugin_dir("relation"), "relation", b"fake-local-relation");
    let usable = ensure_plugin_usable(&roots, "relation", &[]).expect("preset wins before migration");
    assert_eq!(usable.trust, PluginTrust::Preset);
    assert!(usable.directory.starts_with(&preset_root));
    let list = list_plugins_in_roots(&roots); // list 会顺手触发无损迁移
    let relation_cards: Vec<&PluginInfo> = list.plugins.iter().filter(|p| p.id == "relation").collect();
    assert_eq!(relation_cards.len(), 1);
    assert_eq!(relation_cards[0].trust, "preset");

    // 1) 修改预置 plugin.json（合法 v2 JSON 仅描述变化 → 基线哈希不符）→ integrity=modified + plugin_modified。
    let manifest_path = preset_root.join("relation/plugin.json");
    let original_manifest = fs::read(&manifest_path).unwrap();
    let mut manifest_value: Value = serde_json::from_slice(&original_manifest).unwrap();
    manifest_value["description"] = Value::String("tampered preset description".to_string());
    fs::write(&manifest_path, serde_json::to_vec_pretty(&manifest_value).unwrap()).unwrap();
    // 同时在 user_dir 手工塞入同名目录，试图在预置损坏时上位——必须被 seen_ids/预置优先拦截。
    write_legacy_user_plugin(&roots.plugin_dir("relation"), "relation", b"shadow-attempt");

    let list = list_plugins_in_roots(&roots);
    let relation_cards: Vec<&PluginInfo> = list.plugins.iter().filter(|p| p.id == "relation").collect();
    assert_eq!(relation_cards.len(), 1, "shadowed local dir must not duplicate card");
    assert_eq!(relation_cards[0].trust, "preset");
    assert_eq!(relation_cards[0].integrity, "modified");
    assert!(relation_cards[0].locked);
    assert_eq!(
        ensure_plugin_usable(&roots, "relation", &[]).unwrap_err().code,
        "plugin_modified"
    );

    // 恢复预置 relation。
    fs::write(&manifest_path, &original_manifest).unwrap();
    assert_eq!(list_plugins_in_roots(&roots).plugins.iter().find(|p| p.id == "relation").unwrap().integrity, "ok");

    // 2) 修改非清单资源文件（sticker-pack 的 GIF 字节）→ plugin_modified 且表情包整包跳过。
    let gif_path = preset_root.join("sticker-pack/demo/wave.gif");
    let original_gif = fs::read(&gif_path).unwrap();
    let mut modified_gif = original_gif.clone();
    modified_gif.push(0x00);
    fs::write(&gif_path, modified_gif).unwrap();
    assert_eq!(
        ensure_plugin_usable(&roots, "sticker-pack", &[]).unwrap_err().code,
        "plugin_modified"
    );
    let sticker_catalog =
        crate::pet_sticker_packs::scan_packs(&roots.plugins_root, Some(&preset_root), &[]);
    assert!(!sticker_catalog.packs.iter().any(|pack| pack.plugin_id == "sticker-pack"));
    assert!(sticker_catalog
        .issues
        .iter()
        .any(|issue| issue.plugin_id == "sticker-pack" && issue.code == "plugin-modified"));
    fs::write(&gif_path, original_gif).unwrap();

    // 3) 基线条目缺失 / 基线文件损坏 → 全部按 Modified 拦截。
    let baseline_path = preset_root.join(plugin_package::PRESET_BASELINE_FILE);
    let original_baseline = fs::read(&baseline_path).unwrap();
    let mut baseline_json: Value = serde_json::from_slice(&original_baseline).unwrap();
    baseline_json["plugins"].as_object_mut().unwrap().remove("video-automation");
    fs::write(&baseline_path, serde_json::to_vec(baseline_json.as_object().unwrap()).unwrap()).unwrap();
    assert_eq!(
        ensure_plugin_usable(&roots, "video-automation", &[]).unwrap_err().code,
        "plugin_modified"
    );
    fs::write(&baseline_path, b"{ not valid json").unwrap();
    assert_eq!(
        ensure_plugin_usable(&roots, "video-automation", &[]).unwrap_err().code,
        "plugin_modified"
    );
    assert!(verify_preset_root_integrity(&preset_root).is_err());
    fs::write(&baseline_path, &original_baseline).unwrap();

    // 4) 预置清单本身违反 Preset 契约（未知 capability）→ 拒绝，且绝不回退到 user_dir 同名目录。
    fs::remove_file(&baseline_path).unwrap(); // 无基线时仅靠 Preset 契约校验
    let mut bad_manifest: Value = serde_json::from_slice(&original_manifest).unwrap();
    bad_manifest["capabilities"] = serde_json::json!(["notARealCapability"]);
    fs::write(&manifest_path, serde_json::to_vec_pretty(&bad_manifest).unwrap()).unwrap();
    write_v2_local_plugin(&roots.plugin_dir("relation"), "relation");
    assert!(ensure_plugin_usable(&roots, "relation", &[]).is_err());
    let list = list_plugins_in_roots(&roots);
    assert!(!list.plugins.iter().any(|p| p.id == "relation"), "invalid preset must not fall back to user_dir");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn local_v2_security_red_lines_and_official_preset_install_rejection_hold() {
    let base = temp_dir("local-redlines");
    let preset_root = base.join("install/plugins");
    seed_preset_root(&preset_root, &PRESET_IDS);
    let roots = make_roots(&base, &preset_root);

    // 1) Local v2 非保留 ID + ui:"host" → host_ui_reserved；同样清单按 Preset 校验则通过。
    let host_non_reserved = serde_json::json!({
        "schemaVersion": 2,
        "id": "third-host-window",
        "name": "Third Host",
        "version": "1.0.0",
        "license": "MIT",
        "ui": "host",
        "capabilities": []
    });
    let local_manifest_dir = base.join("local-manifest-probe");
    fs::create_dir_all(&local_manifest_dir).unwrap();
    fs::write(
        local_manifest_dir.join("plugin.json"),
        serde_json::to_vec(&host_non_reserved).unwrap(),
    )
    .unwrap();
    assert_eq!(
        plugin_package::validate_manifest_in_dir(&local_manifest_dir, PluginTrust::Local)
            .unwrap_err()
            .code,
        "host_ui_reserved"
    );
    assert!(plugin_package::validate_manifest_in_dir(&local_manifest_dir, PluginTrust::Preset).is_ok());

    // 2) Local v2 保留 ID 与 maltese 前缀（ui:"index.html" 避开 host 分支以专测 reserved_plugin_id）→ reserved_plugin_id。
    for bad_id in [
        "video-automation",
        "relation",
        "relationship",
        "orca-monitor",
        "douyin-open-cli",
        "billiards",
        "sticker-pack",
        "douyin-minigames",
        "maltese.custom",
        "maltese-evil",
    ] {
        let dir = base.join(format!("reserved-{bad_id}"));
        write_v2_local_plugin(&dir, bad_id);
        assert_eq!(
            plugin_package::validate_manifest_in_dir(&dir, PluginTrust::Local)
                .unwrap_err()
                .code,
            "reserved_plugin_id",
            "id {bad_id} must be reserved for Local"
        );
    }

    // 3) 能力白名单：v1 非 v2 能力词报 unknown_capability；保留未开放能力报 unsupported_capability。
    let mut cap_manifest = host_non_reserved.clone();
    cap_manifest["ui"] = Value::String("index.html".to_string());
    cap_manifest["capabilities"] = serde_json::json!(["douyinOpenCli"]);
    fs::write(
        local_manifest_dir.join("plugin.json"),
        serde_json::to_vec(&cap_manifest).unwrap(),
    )
    .unwrap();
    fs::write(local_manifest_dir.join("index.html"), b"ok").unwrap();
    assert_eq!(
        plugin_package::validate_manifest_in_dir(&local_manifest_dir, PluginTrust::Local)
            .unwrap_err()
            .code,
        "unknown_capability"
    );

    for cap in ["storage.local", "clipboard.read", "notifications", "pet.bubble"] {
        cap_manifest["capabilities"] = serde_json::json!([cap]);
        fs::write(
            local_manifest_dir.join("plugin.json"),
            serde_json::to_vec(&cap_manifest).unwrap(),
        )
        .unwrap();
        assert_eq!(
            plugin_package::validate_manifest_in_dir(&local_manifest_dir, PluginTrust::Local)
                .unwrap_err()
                .code,
            "unsupported_capability",
            "capability {cap}"
        );
    }

    // 4) v2 license 缺失或空白 → manifest_invalid。
    for bad_license in [Value::Null, serde_json::json!("   ")] {
        let mut m = host_non_reserved.clone();
        m["ui"] = Value::String("index.html".to_string());
        if bad_license.is_null() {
            m.as_object_mut().unwrap().remove("license");
        } else {
            m["license"] = bad_license;
        }
        fs::write(
            local_manifest_dir.join("plugin.json"),
            serde_json::to_vec(&m).unwrap(),
        )
        .unwrap();
        assert_eq!(
            plugin_package::validate_manifest_in_dir(&local_manifest_dir, PluginTrust::Local)
                .unwrap_err()
                .code,
            "manifest_invalid"
        );
    }

    // 5) 命令红线：cmd.exe、绝对路径、v2 ${pluginDir} 占位符全部 command_not_allowed；白名单解释器通过。
    let cmd_probe = base.join("cmd-probe");
    fs::create_dir_all(cmd_probe.join("bin")).unwrap();
    fs::write(cmd_probe.join("bin/tool.exe"), b"MZ").unwrap();
    for bad_cmd in [
        "cmd.exe",
        "wscript.exe",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        "${pluginDir}\\bin\\tool.exe",
        "${pluginDir}\\bin\\tool.ps1",
    ] {
        assert_eq!(
            plugin_package::validate_action_command(bad_cmd, &cmd_probe, false)
                .unwrap_err()
                .code,
            "command_not_allowed",
            "command {bad_cmd} must be rejected in v2"
        );
    }
    assert!(plugin_package::validate_action_command("powershell.exe", &cmd_probe, false).is_ok());
    assert!(plugin_package::validate_action_command("node.exe", &cmd_probe, false).is_ok());
    assert!(plugin_package::validate_action_command("bin/tool.exe", &cmd_probe, false).is_ok());

    // 6) 本地安装链实测：拿官方预置目录去本地安装必须失败，不产生 data/plugins/<id> 可用条目。
    for official_id in ["video-automation", "relation"] {
        let src_copy = base.join(format!("local-install-try-{official_id}"));
        copy_dir_recursive(&examples_root().join(official_id), &src_copy);
        let err = plugin_store::install_plugin_from_source(&roots, &src_copy.to_string_lossy())
            .expect_err("official preset directory must not be installable as Local");
        assert!(
            err.code == "reserved_plugin_id" || err.code == "host_ui_reserved",
            "unexpected error code {} for {official_id}",
            err.code
        );
        assert!(!roots.plugin_dir(official_id).exists());
        assert!(!plugin_store::read_installed_state(&roots)
            .unwrap()
            .plugins
            .contains_key(official_id));
    }

    // 伪造非保留 ID 但 ui:"host" 的包也过不了 Local 安装链。
    let forged_host = base.join("forged-host-pkg");
    write_v2_local_plugin(&forged_host, "forged-host");
    let mut forged_manifest: Value = serde_json::from_slice(
        &fs::read(forged_host.join("plugin.json")).unwrap(),
    )
    .unwrap();
    forged_manifest["ui"] = Value::String("host".to_string());
    fs::write(
        forged_host.join("plugin.json"),
        serde_json::to_vec_pretty(&forged_manifest).unwrap(),
    )
    .unwrap();
    assert_eq!(
        plugin_store::install_plugin_from_source(&roots, &forged_host.to_string_lossy())
            .unwrap_err()
            .code,
        "host_ui_reserved"
    );
    assert!(!roots.plugin_dir("forged-host").exists());

    // 7) 对照组：合规第三方本地 v2 插件（如 hello-world）仍可正常本地安装与运行，Local 安装链未被破坏。
    let hello_copy = base.join("hello-world-local-copy");
    copy_dir_recursive(&examples_root().join("hello-world"), &hello_copy);
    let installed = plugin_store::install_plugin_from_source(&roots, &hello_copy.to_string_lossy())
        .expect("legitimate local v2 plugin should still install");
    let hello_manifest: Value = serde_json::from_slice(
        &fs::read(hello_copy.join("plugin.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(installed.installed_version, hello_manifest["version"].as_str().unwrap());
    let usable = ensure_plugin_usable(&roots, "hello-world", &[]).expect("installed local plugin usable");
    assert_eq!(usable.trust, PluginTrust::Local);
    assert!(!usable.preset);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn migration_skips_symlink_like_or_invalid_state_and_keeps_installed_on_corrupt_state() {
    let base = temp_dir("migration-safety");
    let preset_root = base.join("install/plugins");
    seed_preset_root(&preset_root, &PRESET_IDS);
    let roots = make_roots(&base, &preset_root);

    // installed.json 损坏时迁移直接中止：不搬目录、不改 installed.json、返回 Err 由上层降级处理。
    write_legacy_user_plugin(&roots.plugin_dir("relation"), "relation", b"must-stay");
    let corrupt_installed = b"{ this is not valid installed.json";
    fs::create_dir_all(roots.state_root.clone()).unwrap();
    fs::write(roots.installed_path(), corrupt_installed).unwrap();

    assert!(plugin_store::migrate_official_user_plugins(&roots).is_err());
    assert!(roots.plugin_dir("relation").is_dir());
    assert_eq!(fs::read(roots.installed_path()).unwrap(), corrupt_installed);
    assert!(!roots.plugins_root.join(plugin_store::MIGRATED_BACKUP_DIR).exists());

    // 列表接口在损坏 installed.json 下降级不 panic，写入错误提示且预置卡片仍正常列出（不受 user_dir 遮蔽）。
    let list = list_plugins_in_roots(&roots);
    assert!(
        !list.errors.is_empty(),
        "corrupt installed.json should surface a degraded error message"
    );
    for id in PRESET_IDS {
        let cards: Vec<&PluginInfo> = list.plugins.iter().filter(|p| p.id == id).collect();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].trust, "preset");
    }
    assert!(ensure_plugin_usable(&roots, "relation", &[]).is_ok());
    assert!(ensure_plugin_enable_allowed_in_roots(&roots, "relation").is_ok());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn preset_enable_allowed_ignores_local_shadow_and_corrupt_state_and_blocks_tampered_preset() {
    let base = temp_dir("enable-allowed");
    let preset_root = base.join("install/plugins");
    seed_preset_root(&preset_root, &PRESET_IDS);
    let roots = make_roots(&base, &preset_root);

    // 1) 合法预置 + 用户目录同名残留 + installed.json 登记哈希不匹配：预置分支直接返回 Ok，绝不穿透 Local 校验。
    write_legacy_user_plugin(&roots.plugin_dir("relation"), "relation", b"local-shadow");
    let fake_installed = serde_json::json!({
        "schemaVersion": 1,
        "plugins": {
            "relation": {
                "id": "relation",
                "installedVersion": "0.1.0",
                "installedAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:00Z",
                "sourceType": "folder",
                "sourceHint": "legacy",
                "trust": "local",
                "manifestSha256": "0000000000000000000000000000000000000000000000000000000000000000",
                "treeSha256": "0000000000000000000000000000000000000000000000000000000000000000",
                "manifest": { "id": "relation", "name": "Legacy", "version": "0.1.0" }
            }
        }
    });
    fs::write(
        roots.installed_path(),
        serde_json::to_vec_pretty(&fake_installed).unwrap(),
    )
    .unwrap();
    assert!(
        ensure_plugin_enable_allowed_in_roots(&roots, "relation").is_ok(),
        "valid preset must pass enable check despite mismatched local shadow"
    );

    // 2) installed.json 损坏时，合法预置仍允许启用（不穿透读取 Local 状态）。
    fs::write(roots.installed_path(), b"{ corrupt json").unwrap();
    assert!(
        ensure_plugin_enable_allowed_in_roots(&roots, "relation").is_ok(),
        "valid preset must pass enable check despite corrupt installed.json"
    );

    // 3) 预置文件被篡改 → 立即拒绝 [plugin_modified]。
    fs::write(preset_root.join("relation/tamper.txt"), b"evil").unwrap();
    let tampered_err = ensure_plugin_enable_allowed_in_roots(&roots, "relation")
        .expect_err("tampered preset must be rejected");
    assert!(
        tampered_err.contains("[plugin_modified]"),
        "expected [plugin_modified], got: {tampered_err}"
    );

    // 4) 预置目录缺少 plugin.json → 立即拒绝 [manifest_invalid]，不回退 Local。
    fs::remove_file(preset_root.join("video-automation").join(plugin_package::MANIFEST_FILE)).unwrap();
    let missing_manifest_err = ensure_plugin_enable_allowed_in_roots(&roots, "video-automation")
        .expect_err("preset missing plugin.json must be rejected");
    assert!(
        missing_manifest_err.contains("[manifest_invalid]"),
        "expected [manifest_invalid], got: {missing_manifest_err}"
    );

    // 5) 对照组：本地第三方已安装插件被篡改，启用校验保持原有拦截不放松。
    fs::remove_file(roots.installed_path()).unwrap();
    let third_src = base.join("third-enable-src");
    write_v2_local_plugin(&third_src, "third-enable");
    plugin_store::install_plugin_from_source(&roots, &third_src.to_string_lossy()).unwrap();
    assert!(ensure_plugin_enable_allowed_in_roots(&roots, "third-enable").is_ok());
    fs::write(roots.plugin_dir("third-enable").join("index.html"), b"tampered").unwrap();
    let local_tampered_err = ensure_plugin_enable_allowed_in_roots(&roots, "third-enable")
        .expect_err("tampered local plugin must still be blocked");
    assert!(
        local_tampered_err.contains("[plugin_modified]"),
        "expected [plugin_modified], got: {local_tampered_err}"
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn preset_integrity_and_usability_fail_closed_without_baseline() {
    let base = temp_dir("missing-baseline");
    let preset_root = base.join("install/plugins");
    fs::create_dir_all(&preset_root).unwrap();
    for id in PRESET_IDS {
        copy_dir_recursive(&examples_root().join(id), &preset_root.join(id));
    }
    // 故意不写入 preset-baseline.json，验证所有预置入口严格 fail-closed。
    assert!(!preset_root.join(plugin_package::PRESET_BASELINE_FILE).exists());
    let roots = make_roots(&base, &preset_root);

    assert_eq!(
        preset_integrity_for(&preset_root, &preset_root.join("relation"), "relation"),
        PluginIntegrity::Modified
    );
    assert_eq!(
        ensure_plugin_usable(&roots, "relation", &[]).unwrap_err().code,
        "plugin_modified"
    );
    let enable_err = ensure_plugin_enable_allowed_in_roots(&roots, "relation")
        .expect_err("missing preset baseline must reject enable");
    assert!(
        enable_err.contains("[plugin_modified]"),
        "expected [plugin_modified], got: {enable_err}"
    );
    let list = list_plugins_in_roots(&roots);
    for id in PRESET_IDS {
        let info = list.plugins.iter().find(|p| p.id == id).expect("preset card present");
        assert_eq!(
            info.integrity, "modified",
            "preset {id} without baseline must be marked modified"
        );
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn t71_packed_preset_root_passes_preset_contract_and_baseline() {
    let Some(dir) = std::env::var_os("T71_PRESET_CHECK_DIR").map(PathBuf::from) else {
        eprintln!("T71_PRESET_CHECK_DIR not set; skipping packaged preset gate assertions");
        return;
    };
    assert!(dir.is_dir(), "T71_PRESET_CHECK_DIR must be an existing directory: {dir:?}");

    let ids = verify_preset_root_integrity(&dir)
        .unwrap_or_else(|errors| panic!("verify_preset_root_integrity failed: {errors:?}"));
    assert_eq!(sorted_ids(ids.iter().map(String::as_str)), sorted_ids(PRESET_IDS));

    for id in PRESET_IDS {
        let validated = plugin_package::validate_manifest_in_dir(&dir.join(id), PluginTrust::Preset)
            .unwrap_or_else(|error| panic!("packed preset {id} Preset validation failed: {error}"));
        assert_eq!(validated.manifest.id, id);
        assert_eq!(validated.manifest.schema_version, 2);
        assert_eq!(validated.manifest.ui.as_str(), "host");
    }

    for excluded in ["billiards", "hello-world", "relationship"] {
        assert!(
            !dir.join(excluded).exists(),
            "excluded/retired plugin {excluded} must not appear in packaged preset root"
        );
    }

    fn assert_no_zip(current: &Path) {
        for entry in fs::read_dir(current).expect("read packed dir") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                assert_no_zip(&path);
            } else {
                let is_zip = path
                    .extension()
                    .map(|ext| ext.to_string_lossy().eq_ignore_ascii_case("zip"))
                    .unwrap_or(false);
                assert!(!is_zip, "packaged preset output must not contain .zip files: {path:?}");
            }
        }
    }
    assert_no_zip(&dir);
    let _ = collect_files(&dir);
}
