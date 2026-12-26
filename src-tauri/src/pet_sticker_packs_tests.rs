//! pet_sticker_packs 的定向单测（T-67 S1）。
//! 所有 fixture 都建在系统临时目录（std::env::temp_dir()），不依赖 F 盘、不触碰仓库 assets/pets。

use super::*;
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_root(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "maltese-sticker-pack-test-{tag}-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst),
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// 最小可校验 GIF：GIF89a + 逻辑屏幕描述（无全局色表）+ 一个极简图像块 + 结束符 0x3B。
fn minimal_gif(width: u16, height: u16) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"GIF89a");
    bytes.extend_from_slice(&width.to_le_bytes());
    bytes.extend_from_slice(&height.to_le_bytes());
    bytes.extend_from_slice(&[0x00, 0x00, 0x00]);
    bytes.extend_from_slice(&[0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 0, 0x3B]);
    bytes
}

fn write_file(dir: &Path, relative: &str, bytes: &[u8]) -> PathBuf {
    let path = join_relative(dir, relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&path, bytes).unwrap();
    path
}

fn plugin_dir(root: &Path, id: &str, capabilities: &[&str], ui: &str, actions: Value) -> PathBuf {
    let dir = root.join(id);
    fs::create_dir_all(&dir).unwrap();
    let manifest = json!({
        "id": id,
        "name": format!("Plugin {id}"),
        "version": "1.0.0",
        "ui": ui,
        "capabilities": capabilities,
        "actions": actions,
    });
    fs::write(
        dir.join(crate::plugins::MANIFEST_FILE),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    dir
}

fn sticker_plugin(root: &Path, id: &str) -> PathBuf {
    plugin_dir(root, id, &[CAPABILITY], "host", json!([]))
}

fn write_pack(dir: &Path, manifest: &Value) {
    fs::write(dir.join(PACK_FILE), serde_json::to_string_pretty(manifest).unwrap()).unwrap();
}

fn base_manifest(entries: Vec<Value>) -> Value {
    json!({
        "schemaVersion": 1,
        "name": "测试表情包",
        "license": "CC0-1.0",
        "source": "https://example.com/pack",
        "characters": ["xiaobai", "xiaojimao"],
        "entries": entries,
    })
}

fn issue_codes(issues: &[PackIssue]) -> Vec<&str> {
    issues.iter().map(|issue| issue.code.as_str()).collect()
}

fn find_issue<'a>(issues: &'a [PackIssue], code: &str) -> &'a PackIssue {
    issues
        .iter()
        .find(|issue| issue.code == code)
        .unwrap_or_else(|| panic!("missing issue {code}, got {:?}", issue_codes(issues)))
}

fn tree_snapshot(root: &Path) -> Vec<(String, u64)> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, u64)>) {
        let mut entries: Vec<PathBuf> = fs::read_dir(dir)
            .map(|iter| iter.flatten().map(|entry| entry.path()).collect())
            .unwrap_or_default();
        entries.sort();
        for path in entries {
            let relative = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .to_string();
            if path.is_dir() {
                out.push((relative, 0));
                walk(root, &path, out);
            } else if let Ok(metadata) = fs::metadata(&path) {
                out.push((relative, metadata.len()));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out
}

#[test]
fn valid_pack_is_scanned_with_sorted_entries_and_stable_revision() {
    let root = temp_root("valid");
    let dir = sticker_plugin(&root, "pack-neko");
    write_file(&dir, "stickers/happy.gif", &minimal_gif(240, 240));
    write_file(&dir, "stickers/sleep.gif", &minimal_gif(120, 160));
    write_pack(
        &dir,
        &json!({
            "schemaVersion": 1,
            "name": "猫咪表情包",
            "license": "CC0-1.0",
            "source": "https://example.com/neko",
            "characters": ["xiaojimao", "xiaobai", "xiaobai"],
            "entries": [
                {"file": "stickers/sleep.gif", "state": "sleeping", "weight": 2.5, "label": "睡觉"},
                {"file": "stickers/happy.gif", "action": "happy", "emotion": ["happy", "playful"], "sticker": ["happy", "celebrate"]}
            ]
        }),
    );
    let before = tree_snapshot(&root);

    let catalog = scan_packs(&root, None, &[]);
    assert!(catalog.issues.is_empty(), "{:?}", catalog.issues);
    assert!(!catalog.manager_disabled);
    assert!(catalog.revision != 0);
    assert_eq!(catalog.packs.len(), 1);
    let pack = &catalog.packs[0];
    assert_eq!(pack.plugin_id, "pack-neko");
    assert_eq!(pack.plugin_name, "Plugin pack-neko");
    assert_eq!(pack.name, "猫咪表情包");
    assert_eq!(pack.license, "CC0-1.0");
    assert_eq!(pack.source, "https://example.com/neko");
    // 角色按固定顺序输出并去重。
    assert_eq!(pack.characters, vec!["xiaobai", "xiaojimao"]);
    assert!(!pack.disabled);
    assert!(pack.issues.is_empty(), "{:?}", pack.issues);
    assert_eq!(pack.entries.len(), 2);
    // 条目按 id（相对路径）字典序输出。
    assert_eq!(pack.entries[0].id, "pack-neko:stickers/happy.gif");
    assert_eq!(pack.entries[1].id, "pack-neko:stickers/sleep.gif");

    let happy = &pack.entries[0];
    assert_eq!(happy.relative_file, "stickers/happy.gif");
    assert_eq!(happy.file, dir.join("stickers").join("happy.gif").to_string_lossy());
    assert!(happy.states.is_empty());
    assert_eq!(happy.actions, vec!["happy"]);
    assert_eq!(happy.emotions, vec!["happy", "playful"]);
    assert_eq!(happy.stickers, vec!["happy", "celebrate"]);
    assert_eq!(happy.weight, 1.0);
    assert_eq!((happy.width, happy.height), (240, 240));
    assert_eq!(happy.bytes, minimal_gif(240, 240).len() as u64);

    let sleep = &pack.entries[1];
    assert_eq!(sleep.states, vec!["sleeping"]);
    assert!(sleep.actions.is_empty());
    assert_eq!(sleep.weight, 2.5);
    assert_eq!(sleep.label, "睡觉");
    assert_eq!((sleep.width, sleep.height), (120, 160));

    // 只读：扫描后目录内容与大小完全一致。
    assert_eq!(tree_snapshot(&root), before);

    // 相同内容 revision 稳定；停用后 disabled 标记保留且 revision 变化。
    let again = scan_packs(&root, None, &[]);
    assert_eq!(again.revision, catalog.revision);
    let disabled = scan_packs(&root, None, &["pack-neko".to_string()]);
    assert!(disabled.packs[0].disabled);
    assert_ne!(disabled.revision, catalog.revision);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn actions_or_process_capability_rejects_the_whole_pack() {
    let root = temp_root("v7");
    let action = json!([{"id": "run", "label": "运行", "command": "powershell.exe"}]);
    for (id, caps, actions) in [
        ("pack-actions", vec![CAPABILITY, "process"], action.clone()),
        ("pack-process", vec![CAPABILITY, "process"], json!([])),
    ] {
        let dir = plugin_dir(&root, id, &caps, "host", actions);
        write_file(&dir, "a.gif", &minimal_gif(64, 64));
        write_pack(&dir, &base_manifest(vec![json!({"file": "a.gif", "state": "happy"})]));
    }
    // actions 但没声明 process：read_manifest 本身就会拒绝，记 invalid-plugin-manifest。
    let bad = plugin_dir(&root, "pack-bad-action", &[CAPABILITY], "host", action);
    write_file(&bad, "a.gif", &minimal_gif(64, 64));
    write_pack(&bad, &base_manifest(vec![json!({"file": "a.gif", "state": "happy"})]));

    let catalog = scan_packs(&root, None, &[]);
    assert!(catalog.packs.is_empty(), "no pack may survive: {:?}", catalog.packs);
    let unsupported: Vec<&PackIssue> = catalog
        .issues
        .iter()
        .filter(|issue| issue.code == "unsupported-capability")
        .collect();
    assert_eq!(unsupported.len(), 2);
    assert_eq!(unsupported[0].severity, "error");
    assert!(catalog.issues.iter().any(|issue| issue.code == "invalid-plugin-manifest"
        && issue.plugin_id == "pack-bad-action"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn malformed_manifests_are_rejected_with_explicit_codes() {
    let root = temp_root("manifest");
    // 缺 sticker-pack.json
    let missing = sticker_plugin(&root, "pack-missing");
    let _ = missing;
    // 非法 JSON
    let bad_json = sticker_plugin(&root, "pack-json");
    fs::write(bad_json.join(PACK_FILE), "{not json").unwrap();
    // 顶层不是对象
    let not_object = sticker_plugin(&root, "pack-array");
    fs::write(not_object.join(PACK_FILE), "[]").unwrap();
    // schemaVersion 错误
    let schema = sticker_plugin(&root, "pack-schema");
    write_file(&schema, "a.gif", &minimal_gif(64, 64));
    write_pack(&schema, &json!({"schemaVersion": 2, "license": "CC0", "entries": [{"file": "a.gif", "state": "happy"}]}));
    // 缺 license
    let no_license = sticker_plugin(&root, "pack-license");
    write_file(&no_license, "a.gif", &minimal_gif(64, 64));
    write_pack(&no_license, &json!({"schemaVersion": 1, "name": "x", "entries": [{"file": "a.gif", "state": "happy"}]}));
    // license 过长
    let long_license = sticker_plugin(&root, "pack-long-license");
    write_file(&long_license, "a.gif", &minimal_gif(64, 64));
    write_pack(&long_license, &json!({"schemaVersion": 1, "license": "x".repeat(81), "entries": [{"file": "a.gif", "state": "happy"}]}));
    // entries 为空
    let empty = sticker_plugin(&root, "pack-empty");
    write_pack(&empty, &base_manifest(vec![]));
    // characters 非法
    let chars = sticker_plugin(&root, "pack-chars");
    write_file(&chars, "a.gif", &minimal_gif(64, 64));
    write_pack(&chars, &json!({"schemaVersion": 1, "license": "CC0", "characters": ["cat"], "entries": [{"file": "a.gif", "state": "happy"}]}));
    // 非 host ui 只警告不丢包
    let non_host = plugin_dir(&root, "pack-ui", &[CAPABILITY], "index.html", json!([]));
    write_file(&non_host, "a.gif", &minimal_gif(64, 64));
    write_pack(&non_host, &base_manifest(vec![json!({"file": "a.gif", "state": "happy"})]));

    let catalog = scan_packs(&root, None, &[]);
    assert_eq!(catalog.packs.len(), 1, "only pack-ui survives: {:?}", issue_codes(&catalog.issues));
    assert_eq!(catalog.packs[0].plugin_id, "pack-ui");
    assert!(catalog.packs[0].issues.iter().any(|issue| issue.code == "non-host-ui"));

    let codes = issue_codes(&catalog.issues);
    for expected in [
        "missing-pack-file",
        "invalid-json",
        "invalid-manifest",
        "unsupported-schema",
        "missing-license",
        "invalid-license",
        "empty-entries",
        "invalid-characters",
    ] {
        assert!(codes.contains(&expected), "missing code {expected} in {codes:?}");
    }
    for issue in &catalog.issues {
        assert_eq!(issue.severity, "error", "{issue:?}");
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn path_traversal_and_unsafe_paths_are_rejected() {
    let root = temp_root("path");
    let dir = sticker_plugin(&root, "pack-evil");
    // 诱饵：插件目录、插件根目录之外各放一份合法 GIF。
    write_file(&root, "evil.gif", &minimal_gif(64, 64));
    write_file(&root.join("outside"), "evil.gif", &minimal_gif(64, 64));
    write_file(&dir, "stickers/ok.gif", &minimal_gif(64, 64));
    write_file(&dir, "note.png", b"\x89PNG\r\n\x1a\n0123456789");
    fs::create_dir_all(dir.join("folder.gif")).unwrap();

    let bad_paths = [
        "../evil.gif",
        "stickers/../../evil.gif",
        "C:\\evil.gif",
        "\\\\server\\share\\evil.gif",
        "/etc/evil.gif",
        "stickers/./ok.gif",
        "stickers\\ok.gif",
        "folder.gif/",
    ];
    let mut entries: Vec<Value> = bad_paths
        .iter()
        .map(|file| json!({"file": file, "state": "happy"}))
        .collect();
    entries.push(json!({"file": "note.png", "state": "happy"}));
    entries.push(json!({"file": "missing.gif", "state": "happy"}));
    entries.push(json!({"file": "folder.gif", "state": "happy"}));
    entries.push(json!({"file": "stickers/ok.gif", "state": "happy"}));
    write_pack(&dir, &base_manifest(entries));

    let catalog = scan_packs(&root, None, &[]);
    assert_eq!(catalog.packs.len(), 1);
    let pack = &catalog.packs[0];
    assert_eq!(pack.entries.len(), 1);
    assert_eq!(pack.entries[0].id, "pack-evil:stickers/ok.gif");
    assert_eq!(pack.entries[0].relative_file, "stickers/ok.gif");
    assert!(!pack.entries.iter().any(|entry| entry.relative_file.contains("evil")));
    let codes = issue_codes(&pack.issues);
    // 以 `/` 结尾的 `folder.gif/` 先被 `.gif` 后缀检查拦下（not-gif-extension），其余全部是 unsafe-path。
    let expected_unsafe = bad_paths.iter().filter(|path| !path.ends_with('/')).count();
    assert_eq!(codes.iter().filter(|code| **code == "unsafe-path").count(), expected_unsafe, "{codes:?}");
    assert!(codes.contains(&"not-gif-extension"));
    assert!(codes.contains(&"missing-file"));
    assert!(codes.contains(&"not-a-file"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn symlinks_and_directory_junctions_cannot_escape_the_plugin_directory() {
    let root = temp_root("link");
    let dir = sticker_plugin(&root, "pack-link");
    write_file(&root.join("outside"), "secret.gif", &minimal_gif(64, 64));
    write_file(&dir, "own.gif", &minimal_gif(64, 64));
    let mut entries = vec![json!({"file": "own.gif", "state": "happy"})];

    // 目录 junction：Windows 下普通用户可建，canonicalize 会解析到插件目录外 → path-escape。
    let junction = dir.join("linked");
    let mut mklink = std::process::Command::new("cmd");
    mklink
        .args(["/C", "mklink", "/J"])
        .arg(&junction)
        .arg(root.join("outside"))
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        mklink.creation_flags(0x0800_0000);
    }
    let created = mklink
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false);
    if created {
        entries.push(json!({"file": "linked/secret.gif", "state": "happy"}));
    }
    // 文件符号链接：无权限创建时跳过该断言。
    let link = dir.join("secret-link.gif");
    #[cfg(windows)]
    let symlink_created =
        std::os::windows::fs::symlink_file(root.join("outside").join("secret.gif"), &link).is_ok();
    #[cfg(unix)]
    let symlink_created = std::os::unix::fs::symlink(
        root.join("outside").join("secret.gif"),
        &link,
    )
    .is_ok();
    if symlink_created {
        entries.push(json!({"file": "secret-link.gif", "state": "happy"}));
    }
    assert!(created || symlink_created, "fixture must create at least one link");
    write_pack(&dir, &base_manifest(entries));

    let catalog = scan_packs(&root, None, &[]);
    assert_eq!(catalog.packs.len(), 1);
    let pack = &catalog.packs[0];
    assert_eq!(pack.entries.len(), 1);
    assert_eq!(pack.entries[0].relative_file, "own.gif");
    if created {
        let issue = find_issue(&pack.issues, "path-escape");
        assert_eq!(issue.entry.as_deref(), Some("linked/secret.gif"));
    }
    if symlink_created {
        let issue = find_issue(&pack.issues, "symlink-rejected");
        assert_eq!(issue.entry.as_deref(), Some("secret-link.gif"));
    }
    if created {
        let _ = fs::remove_dir(&junction);
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn gif_validation_and_vocab_errors_are_scoped_to_entries() {
    let root = temp_root("entries");
    let dir = sticker_plugin(&root, "pack-vet");
    write_file(&dir, "png.gif", b"\x89PNG\r\n\x1a\n0123456789abcdef");
    write_file(&dir, "empty.gif", b"");
    write_file(&dir, "huge.gif", &minimal_gif(65535, 65535));
    write_file(&dir, "wide.gif", &minimal_gif(513, 32));
    write_file(&dir, "tiny.gif", &minimal_gif(8, 32));
    let mut truncated = minimal_gif(240, 240);
    truncated.pop();
    write_file(&dir, "truncated.gif", &truncated);
    let mut big = minimal_gif(240, 240);
    big.resize(MAX_GIF_BYTES as usize + 1, 0);
    *big.last_mut().unwrap() = 0x3B;
    write_file(&dir, "big.gif", &big);
    for name in [
        "good.gif", "badstate.gif", "badaction.gif", "badmotion.gif", "badsticker.gif",
        "unmapped.gif", "polar.gif", "badweight.gif", "clamp.gif", "clamp_low.gif", "longlabel.gif",
    ] {
        write_file(&dir, name, &minimal_gif(64, 64));
    }
    let entries = vec![
        json!({"file": "png.gif", "state": "happy"}),
        json!({"file": "empty.gif", "state": "happy"}),
        json!({"file": "huge.gif", "state": "happy"}),
        json!({"file": "wide.gif", "state": "happy"}),
        json!({"file": "tiny.gif", "state": "happy"}),
        json!({"file": "truncated.gif", "state": "happy"}),
        json!({"file": "big.gif", "state": "happy"}),
        json!({"file": "good.gif", "state": "happy"}),
        json!({"file": "badstate.gif", "state": "flying"}),
        json!({"file": "badaction.gif", "action": "jump"}),
        json!({"file": "badmotion.gif", "emotion": ["angry"]}),
        json!({"file": "badsticker.gif", "sticker": ["dance"]}),
        json!({"file": "unmapped.gif", "label": "无映射"}),
        json!({"file": "polar.gif", "emotion": ["happy", "sad"]}),
        json!({"file": "badweight.gif", "state": "happy", "weight": "heavy"}),
        json!({"file": "clamp.gif", "state": "happy", "weight": 9}),
        json!({"file": "clamp_low.gif", "state": "happy", "weight": 0.01}),
        json!({"file": "longlabel.gif", "state": "happy", "label": "x".repeat(50)}),
        json!("oops"),
        json!({"state": "happy"}),
        json!({"file": "missing.gif", "state": "happy"}),
    ];
    write_pack(&dir, &base_manifest(entries));

    let catalog = scan_packs(&root, None, &[]);
    assert_eq!(catalog.packs.len(), 1);
    let pack = &catalog.packs[0];
    let ids: Vec<&str> = pack.entries.iter().map(|entry| entry.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "pack-vet:badweight.gif",
            "pack-vet:clamp.gif",
            "pack-vet:clamp_low.gif",
            "pack-vet:good.gif",
            "pack-vet:longlabel.gif",
        ]
    );
    let by_rel = |relative: &str| {
        pack.entries
            .iter()
            .find(|entry| entry.relative_file == relative)
            .unwrap()
    };
    assert_eq!(by_rel("badweight.gif").weight, 1.0);
    assert_eq!(by_rel("clamp.gif").weight, MAX_WEIGHT);
    assert_eq!(by_rel("clamp_low.gif").weight, MIN_WEIGHT);
    assert_eq!(by_rel("longlabel.gif").label.chars().count(), MAX_LABEL_CHARS);

    let codes = issue_codes(&pack.issues);
    for expected in [
        "invalid-gif",
        "invalid-gif-dimensions",
        "gif-too-large",
        "unknown-state",
        "unknown-action",
        "unknown-emotion",
        "unknown-sticker",
        "unmapped-entry",
        "emotion-polarity-mix",
        "invalid-entry",
        "missing-file",
        "invalid-weight",
        "weight-clamped",
        "label-truncated",
    ] {
        assert!(codes.contains(&expected), "missing {expected} in {codes:?}");
    }
    // invalid-gif: png / empty / truncated 三条；invalid-gif-dimensions: huge / wide / tiny 三条。
    assert_eq!(codes.iter().filter(|code| **code == "invalid-gif").count(), 3, "{codes:?}");
    assert_eq!(codes.iter().filter(|code| **code == "invalid-gif-dimensions").count(), 3, "{codes:?}");
    assert_eq!(codes.iter().filter(|code| **code == "weight-clamped").count(), 2);
    let warning = find_issue(&pack.issues, "invalid-weight");
    assert_eq!(warning.severity, "warning");
    assert_eq!(warning.entry.as_deref(), Some("badweight.gif"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn too_many_entries_are_truncated_with_warning() {
    let root = temp_root("cap");
    let dir = sticker_plugin(&root, "pack-many");
    let gif = minimal_gif(32, 32);
    let mut entries = Vec::new();
    for index in 0..121 {
        let relative = format!("gifs/f{index:03}.gif");
        write_file(&dir, &relative, &gif);
        entries.push(json!({"file": relative, "state": "happy"}));
    }
    write_pack(&dir, &base_manifest(entries));

    let catalog = scan_packs(&root, None, &[]);
    assert_eq!(catalog.packs.len(), 1);
    let pack = &catalog.packs[0];
    assert_eq!(pack.entries.len(), MAX_ENTRIES_PER_PACK);
    let issue = find_issue(&pack.issues, "too-many-entries");
    assert_eq!(issue.severity, "warning");
    assert_eq!(pack.entries[0].id, "pack-many:gifs/f000.gif");
    assert_eq!(pack.entries[119].id, "pack-many:gifs/f119.gif");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn pack_over_20mb_is_skipped_as_a_whole() {
    let root = temp_root("pack-size");
    let dir = sticker_plugin(&root, "pack-fat");
    let mut body = minimal_gif(64, 64);
    body.resize(1_950_000, 0);
    *body.last_mut().unwrap() = 0x3B;
    let mut entries = Vec::new();
    for index in 0..11 {
        let relative = format!("big/{index}.gif");
        write_file(&dir, &relative, &body);
        entries.push(json!({"file": relative, "state": "happy"}));
    }
    assert!(body.len() as u64 <= MAX_GIF_BYTES);
    assert!((body.len() as u64) * 11 > MAX_PACK_BYTES);
    write_pack(&dir, &base_manifest(entries));

    let catalog = scan_packs(&root, None, &[]);
    assert!(catalog.packs.is_empty());
    let issue = find_issue(&catalog.issues, "pack-too-large");
    assert_eq!(issue.plugin_id, "pack-fat");
    assert_eq!(issue.severity, "error");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn duplicate_files_keep_the_first_entry_with_warning() {
    let root = temp_root("dup");
    let dir = sticker_plugin(&root, "pack-dup");
    write_file(&dir, "a.gif", &minimal_gif(64, 64));
    write_pack(
        &dir,
        &base_manifest(vec![
            json!({"file": "a.gif", "state": "happy", "label": "first"}),
            json!({"file": "a.gif", "action": "play", "label": "second"}),
            json!({"file": "./a.gif", "state": "happy"}),
        ]),
    );
    let catalog = scan_packs(&root, None, &[]);
    let pack = &catalog.packs[0];
    assert_eq!(pack.entries.len(), 1);
    assert_eq!(pack.entries[0].label, "first");
    let issue = find_issue(&pack.issues, "duplicate-entry");
    assert_eq!(issue.severity, "warning");
    assert_eq!(issue.entry.as_deref(), Some("a.gif"));
    assert!(pack.issues.iter().any(|issue| issue.code == "unsafe-path"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn global_cap_keeps_earlier_packs_and_skips_disabled_from_budget() {
    let root = temp_root("global");
    let gif = minimal_gif(32, 32);
    for pack_index in 0..4 {
        let id = format!("pack-{}", ['a', 'b', 'c', 'd'][pack_index]);
        let dir = sticker_plugin(&root, &id);
        let mut entries = Vec::new();
        for index in 0..120 {
            let relative = format!("g{index:03}.gif");
            write_file(&dir, &relative, &gif);
            entries.push(json!({"file": relative, "state": "happy"}));
        }
        write_pack(&dir, &base_manifest(entries));
    }

    let catalog = scan_packs(&root, None, &[]);
    let ids: Vec<&str> = catalog.packs.iter().map(|pack| pack.plugin_id.as_str()).collect();
    assert_eq!(ids, vec!["pack-a", "pack-b", "pack-c"]);
    let issue = find_issue(&catalog.issues, "global-cap-limit");
    assert_eq!(issue.plugin_id, "pack-d");
    assert_eq!(issue.severity, "error");

    // 停用 pack-a 后它仍返回（带 disabled 标记）且不占全局配额，b/c/d 都能保留。
    let with_disabled = scan_packs(&root, None, &["pack-a".to_string()]);
    let ids: Vec<&str> = with_disabled.packs.iter().map(|pack| pack.plugin_id.as_str()).collect();
    assert_eq!(ids, vec!["pack-a", "pack-b", "pack-c", "pack-d"]);
    assert!(with_disabled.packs[0].disabled);
    assert!(!with_disabled.issues.iter().any(|issue| issue.code == "global-cap-limit"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn manager_capability_rules_and_manager_disabled_flag() {
    let root = temp_root("manager");
    let gif = minimal_gif(64, 64);
    // 合法管理插件 id = sticker-pack 且 ui = host。
    let manager = plugin_dir(&root, MANAGER_PLUGIN_ID, &[CAPABILITY, MANAGER_CAPABILITY], "host", json!([]));
    write_file(&manager, "a.gif", &gif);
    write_pack(&manager, &base_manifest(vec![json!({"file": "a.gif", "state": "happy"})]));
    // 别的 id 声明 stickerPackManager：记 warning，能力被忽略。
    let impostor = plugin_dir(&root, "pack-mgr", &[MANAGER_CAPABILITY], "host", json!([]));
    let _ = impostor;
    // 非 host ui 的 sticker-pack：同样记 manager-capability-ignored。
    let wrong_ui = plugin_dir(&root, "sticker-pack-alt", &[CAPABILITY, MANAGER_CAPABILITY], "index.html", json!([]));
    write_file(&wrong_ui, "a.gif", &gif);
    write_pack(&wrong_ui, &base_manifest(vec![json!({"file": "a.gif", "state": "happy"})]));

    let catalog = scan_packs(&root, None, &[]);
    assert!(!catalog.manager_disabled);
    let ignored: Vec<&PackIssue> = catalog
        .issues
        .iter()
        .filter(|issue| issue.code == "manager-capability-ignored")
        .collect();
    assert_eq!(ignored.len(), 2, "{:?}", issue_codes(&catalog.issues));
    assert!(ignored.iter().all(|issue| issue.severity == "warning"));
    assert!(!catalog.issues.iter().any(|issue| issue.code == "manager-capability-ignored"
        && issue.plugin_id == MANAGER_PLUGIN_ID));

    let disabled = scan_packs(&root, None, &[MANAGER_PLUGIN_ID.to_string()]);
    assert!(disabled.manager_disabled);
    let manager_pack = disabled
        .packs
        .iter()
        .find(|pack| pack.plugin_id == MANAGER_PLUGIN_ID)
        .expect("manager pack kept for UI");
    assert!(manager_pack.disabled);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn state_and_action_tables_match_pet_characters() {
    use std::collections::HashSet;
    assert_eq!(STATES.len(), 25);
    assert_eq!(ACTIONS.len(), 27);
    assert_eq!(STATES.iter().collect::<HashSet<_>>().len(), 25);
    assert_eq!(ACTIONS.iter().collect::<HashSet<_>>().len(), 27);
    for (state, action) in STATE_TO_ACTION {
        assert!(STATES.contains(&state), "state {state} not in STATES");
        assert!(ACTIONS.contains(&action), "action {action} not in ACTIONS");
        assert_eq!(
            crate::pet_characters::state_to_action(state),
            action,
            "state {state} drifted from pet_characters::state_to_action"
        );
        assert_eq!(state_to_action_exact(state), Some(action));
    }
    for extra in ["groom", "nervous", "deep", "walk"] {
        assert!(ACTIONS.contains(&extra), "missing fallback action {extra}");
    }
    for state in STATES {
        assert!(STATE_TO_ACTION.iter().any(|(key, _)| *key == state));
    }
    assert_eq!(state_to_action_exact("not-a-state"), None);

    // 同框情绪词表 = pet_characters::duo_emotion_for_state 的全部取值。
    let emotions: HashSet<&str> = STATES
        .iter()
        .filter_map(|state| crate::pet_characters::duo_emotion_for_state(state))
        .collect();
    let expected: HashSet<&str> = DUO_EMOTIONS.iter().copied().collect();
    assert_eq!(emotions, expected);
}

#[test]
fn inspect_gif_handles_boundaries_and_real_builtin_assets() {
    assert_eq!(inspect_gif(&minimal_gif(16, 16)), Ok((16, 16)));
    assert_eq!(inspect_gif(&minimal_gif(512, 512)), Ok((512, 512)));
    assert_eq!(inspect_gif(&minimal_gif(15, 16)), Err("invalid-gif-dimensions"));
    assert_eq!(inspect_gif(&minimal_gif(513, 16)), Err("invalid-gif-dimensions"));
    assert_eq!(inspect_gif(&minimal_gif(65535, 65535)), Err("invalid-gif-dimensions"));
    assert_eq!(inspect_gif(&minimal_gif(240, 240)[..13]), Err("invalid-gif"));
    assert_eq!(inspect_gif(b"GIF87a\x10\x00\x10\x00\x00\x00\x00abc\x3b"), Ok((16, 16)));

    // 真实内置素材必须全部能通过校验（只读，绝不改动）。
    let weibo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets/stickers/weibo");
    if weibo.is_dir() {
        let mut pending = vec![weibo.clone()];
        let mut checked = 0;
        while let Some(dir) = pending.pop() {
            for entry in fs::read_dir(&dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    pending.push(path);
                    continue;
                }
                if !path.extension().map(|ext| ext.eq_ignore_ascii_case("gif")).unwrap_or(false) {
                    continue;
                }
                let bytes = fs::read(&path).unwrap();
                let (width, height) = inspect_gif(&bytes).unwrap_or_else(|code| panic!("{}: {code}", path.display()));
                assert!((MIN_GIF_DIMENSION..=MAX_GIF_DIMENSION).contains(&width));
                assert!((MIN_GIF_DIMENSION..=MAX_GIF_DIMENSION).contains(&height));
                assert_eq!(bytes.last(), Some(&0x3B), "{} must end with trailer", path.display());
                checked += 1;
            }
        }
        assert!(checked > 0, "expected real builtin gifs under assets/pets/stickers/weibo, found {checked}");
    }
}

#[test]
fn missing_plugin_root_reports_issue_without_panicking() {
    let missing = std::env::temp_dir().join(format!(
        "maltese-sticker-pack-missing-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    let catalog = scan_packs(&missing, None, &["sticker-pack".to_string()]);
    assert!(catalog.packs.is_empty());
    assert!(catalog.manager_disabled);
    let issue = find_issue(&catalog.issues, "plugins-dir-unavailable");
    assert_eq!(issue.severity, "error");
    assert!(catalog.revision != 0);
}

fn make_pack_dir(root: &Path, id: &str) -> PathBuf {
    let dir = plugin_dir(root, id, &[CAPABILITY], "", json!([]));
    write_file(&dir, "a.gif", &minimal_gif(64, 64));
    write_pack(&dir, &base_manifest(vec![json!({"file": "a.gif", "state": "happy"})]));
    dir
}

#[test]
fn hidden_dirs_and_manifest_id_mismatch_are_rejected() {
    let root = temp_root("dirs");
    let hidden = make_pack_dir(&root.join(".staging"), "pack-hidden");
    let _ = hidden;
    let spoof = make_pack_dir(&root, "aaa-spoof");
    let mut manifest: Value =
        serde_json::from_str(&fs::read_to_string(spoof.join(crate::plugins::MANIFEST_FILE)).unwrap()).unwrap();
    manifest["id"] = json!("pack-victim");
    fs::write(
        spoof.join(crate::plugins::MANIFEST_FILE),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    let real = make_pack_dir(&root, "pack-victim");

    let catalog = scan_packs(&root, None, &[]);
    assert_eq!(catalog.packs.len(), 1, "only the real dir may survive: {:?}", issue_codes(&catalog.issues));
    assert_eq!(catalog.packs[0].plugin_id, "pack-victim");
    assert!(Path::new(&catalog.packs[0].plugin_path).ends_with(&real));
    assert!(catalog.packs.iter().all(|pack| pack.plugin_id != "pack-hidden"));
    let mismatch = find_issue(&catalog.issues, "manifest-id-mismatch");
    assert_eq!(mismatch.plugin_id, "aaa-spoof");
    assert_eq!(mismatch.severity, "error");
    assert!(!catalog.issues.iter().any(|issue| issue.plugin_id == "pack-hidden"));
    let _ = fs::remove_dir_all(&root);
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        let target = dst.join(entry.file_name());
        if path.is_dir() {
            copy_dir_recursive(&path, &target);
        } else {
            fs::copy(&path, &target).unwrap();
        }
    }
}

fn write_preset_baseline(preset_root: &Path, ids: &[&str]) {
    let baseline = crate::plugin_package::compute_preset_baseline(preset_root, ids).unwrap();
    fs::write(
        preset_root.join(crate::plugin_package::PRESET_BASELINE_FILE),
        serde_json::to_vec_pretty(&baseline).unwrap(),
    )
    .unwrap();
}

#[test]
fn production_scan_enforces_registry_integrity_and_blocks_preset_fallback() {
    let root = temp_root("registry");
    let data = root.join("data");
    let preset = root.join("preset");
    let roots = crate::plugin_store::PluginRoots::from_data_root(&data, Some(preset.clone()));
    roots.ensure_layout().unwrap();
    fs::create_dir_all(&preset).unwrap();

    // 已登记且完整：正常返回。
    let good_source = make_pack_dir(&root.join("sources"), "pack-good");
    crate::plugin_store::install_plugin_from_source_with_id(&roots, &good_source.to_string_lossy()).unwrap();

    // 未登记目录：即使清单与 pack 都合法也整包跳过并报 plugin-not-installed。
    let _rogue = make_pack_dir(&roots.plugins_root, "pack-rogue");

    // 已登记但被篡改：整包跳过并报 plugin-modified。
    let tampered_source = make_pack_dir(&root.join("sources"), "pack-tampered");
    crate::plugin_store::install_plugin_from_source_with_id(&roots, &tampered_source.to_string_lossy()).unwrap();
    fs::write(
        roots.plugins_root.join("pack-tampered").join("a.gif"),
        &minimal_gif(32, 32),
    )
    .unwrap();

    // 预置优先于本地：合法预置（带基线）不被用户目录同名未登记残留遮蔽。
    let preset_ok = make_pack_dir(&preset, "pack-preset-ok");
    let _user_shadow = make_pack_dir(&roots.plugins_root, "pack-preset-ok");

    // 预置自身被篡改时 fail-closed，绝不回退到同名已登记本地目录。
    let preset_tampered = make_pack_dir(&preset, "pack-preset-tampered");
    let local_fallback_src = make_pack_dir(&root.join("sources"), "pack-preset-tampered");
    crate::plugin_store::install_plugin_from_source_with_id(&roots, &local_fallback_src.to_string_lossy()).unwrap();

    write_preset_baseline(&preset, &["pack-preset-ok", "pack-preset-tampered"]);
    fs::write(preset_tampered.join("a.gif"), &minimal_gif(32, 32)).unwrap();

    // .staging 内的陈旧目录不可被扫描（T-49 事务目录）。
    let _hidden = make_pack_dir(&roots.plugins_root.join(".staging"), "pack-hidden");

    let catalog = scan_packs_in_roots(&roots, &[]);
    let pack_ids: Vec<&str> = catalog.packs.iter().map(|pack| pack.plugin_id.as_str()).collect();
    assert_eq!(pack_ids, vec!["pack-good", "pack-preset-ok"]);
    let loaded_preset = catalog
        .packs
        .iter()
        .find(|pack| pack.plugin_id == "pack-preset-ok")
        .expect("valid preset pack must not be shadowed by local leftover");
    assert!(
        Path::new(&loaded_preset.plugin_path).ends_with(&preset_ok),
        "expected preset path {}, got {}",
        preset_ok.display(),
        loaded_preset.plugin_path
    );
    assert!(catalog.issues.iter().any(|issue| {
        issue.code == "plugin-not-installed" && issue.plugin_id == "pack-rogue" && issue.severity == "error"
    }));
    assert!(catalog.issues.iter().any(|issue| {
        issue.code == "plugin-modified" && issue.plugin_id == "pack-tampered" && issue.severity == "error"
    }));
    assert!(catalog.issues.iter().any(|issue| {
        issue.code == "plugin-modified" && issue.plugin_id == "pack-preset-tampered" && issue.severity == "error"
    }));
    assert!(!catalog.issues.iter().any(|issue| issue.plugin_id == "pack-preset-ok"));
    assert!(!catalog.issues.iter().any(|issue| issue.plugin_id == "pack-hidden"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn preset_pack_without_baseline_is_blocked_fail_closed() {
    let root = temp_root("preset-no-baseline");
    let empty_user_root = root.join("user-plugins");
    let preset_root = root.join("preset");
    fs::create_dir_all(&empty_user_root).unwrap();
    let _pack = make_pack_dir(&preset_root, "pack-no-baseline");

    // 缺少 preset-baseline.json 时必须 fail-closed 拦截，绝不能放行预置目录。
    let catalog = scan_packs(&empty_user_root, Some(&preset_root), &[]);
    assert!(catalog.packs.is_empty(), "missing baseline must block preset pack");
    assert!(catalog.issues.iter().any(|issue| {
        issue.code == "plugin-modified"
            && issue.plugin_id == "pack-no-baseline"
            && issue.severity == "error"
    }));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn official_sticker_pack_example_scans_cleanly() {
    let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/plugins");
    // T-71：官方 sticker-pack 随包以 Preset 身份分发（v2 ui="host"），测试夹具生成匹配的 preset-baseline.json。
    let root = temp_root("official-sticker-preset");
    let empty_user_root = root.join("user-plugins");
    let preset_root = root.join("preset");
    fs::create_dir_all(&empty_user_root).unwrap();
    copy_dir_recursive(&examples.join(MANAGER_PLUGIN_ID), &preset_root.join(MANAGER_PLUGIN_ID));
    write_preset_baseline(&preset_root, &[MANAGER_PLUGIN_ID]);

    let catalog = scan_packs(&empty_user_root, Some(&preset_root), &[]);
    let pack = catalog
        .packs
        .iter()
        .find(|pack| pack.plugin_id == MANAGER_PLUGIN_ID)
        .expect("official sticker-pack example must load");
    assert!(!pack.entries.is_empty());
    assert!(pack.issues.is_empty(), "{:?}", issue_codes(&pack.issues));
    assert!(
        catalog.issues.iter().all(|issue| issue.plugin_id != MANAGER_PLUGIN_ID),
        "{:?}",
        issue_codes(&catalog.issues)
    );
    let wave = pack
        .entries
        .iter()
        .find(|entry| entry.relative_file == "demo/wave.gif")
        .expect("official example entry");
    assert_eq!(wave.states, vec!["happy"]);
    assert!((MIN_GIF_DIMENSION..=MAX_GIF_DIMENSION).contains(&wave.width));
    assert!((MIN_GIF_DIMENSION..=MAX_GIF_DIMENSION).contains(&wave.height));
    let _ = fs::remove_dir_all(&root);
}