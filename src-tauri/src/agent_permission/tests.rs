use super::*;
use serde_json::json;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn serial_lock() -> std::sync::MutexGuard<'static, ()> {
    epoch_test_lock()
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "maltese-t46-agent-{name}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn write_policy(root: &Path, value: Value) {
    fs::write(
        root.join(PERMISSIONS_FILE),
        serde_json::to_string_pretty(&value).unwrap(),
    )
    .unwrap();
}

fn workspace(root: &Path) -> PathBuf {
    let workspace = root.join("doubao-chat");
    fs::create_dir_all(&workspace).unwrap();
    workspace
}

#[test]
fn tier_parse_and_serialize_are_stable() {
    assert_eq!(AgentTier::parse("strict"), Some(AgentTier::Strict));
    assert_eq!(AgentTier::parse("read_only"), Some(AgentTier::ReadOnly));
    assert_eq!(AgentTier::parse("READ-WRITE"), Some(AgentTier::ReadWrite));
    assert_eq!(AgentTier::parse("all"), Some(AgentTier::All));
    assert_eq!(AgentTier::parse("bypass_permissions"), None);
    assert_eq!(serde_json::to_string(&AgentTier::ReadOnly).unwrap(), "\"read_only\"");
    assert!(AgentTier::ReadWrite.broader_than(AgentTier::ReadOnly));
    assert!(!AgentTier::ReadOnly.broader_than(AgentTier::ReadWrite));
}

#[test]
fn code_supported_tiers_fail_closed_for_dsh_and_local() {
    let doubao = code_supported_tiers("doubao");
    assert!(doubao.contains(&AgentTier::Strict));
    assert!(doubao.contains(&AgentTier::ReadOnly));
    assert!(doubao.contains(&AgentTier::ReadWrite));
    assert!(doubao.contains(&AgentTier::All));
    for cli in ["dsh", "local"] {
        assert_eq!(code_supported_tiers(cli), vec![AgentTier::Strict]);
    }
    assert_eq!(normalize_cli_id("DSH"), "dsh");
    assert_eq!(normalize_cli_id("anything"), "anything");
    assert_eq!(normalize_cli_id("unknown"), "unknown");
    assert_eq!(normalize_cli_id("  Future_CLI  "), "future_cli");
    assert_eq!(normalize_cli_id(""), "doubao");
}

#[test]
fn resolve_policy_falls_back_to_strict_on_every_bad_input() {
    let root = temp_dir("resolve");
    let ws = workspace(&root);
    let ws_text = ws.to_string_lossy().to_string();
    assert_eq!(resolve_policy_at("doubao", &root).tier, AgentTier::Strict);
    assert_eq!(
        resolve_policy_at("doubao", &root).reason.as_deref(),
        Some("default_strict")
    );

    fs::write(root.join(PERMISSIONS_FILE), "{not json").unwrap();
    assert_eq!(resolve_policy_at("doubao", &root).tier, AgentTier::Strict);
    assert_eq!(
        resolve_policy_at("doubao", &root).reason.as_deref(),
        Some("file_corrupt")
    );

    write_policy(&root, json!({ "version": 2, "defaultTier": "strict", "byCli": {} }));
    assert_eq!(
        resolve_policy_at("doubao", &root).reason.as_deref(),
        Some("version_unknown")
    );

    write_policy(&root, json!({ "version": 1, "byCli": {} }));
    assert_eq!(
        resolve_policy_at("doubao", &root).reason.as_deref(),
        Some("default_tier_invalid")
    );

    write_policy(
        &root,
        json!({ "version": 1, "defaultTier": "strict", "byCli": {} }),
    );
    assert_eq!(
        resolve_policy_at("doubao", &root).reason.as_deref(),
        Some("cli_not_configured")
    );

    write_policy(
        &root,
        json!({ "version": 1, "defaultTier": "strict", "byCli": { "doubao": { "tier": "read_only", "supportedTiers": [] } } }),
    );
    assert_eq!(
        resolve_policy_at("doubao", &root).reason.as_deref(),
        Some("supported_tiers_missing")
    );

    write_policy(
        &root,
        json!({ "version": 1, "defaultTier": "strict", "byCli": { "doubao": { "tier": "read_only", "supportedTiers": ["strict", "read_only"], "workspace": ws_text } } }),
    );
    let policy = resolve_policy_at("doubao", &root);
    assert_eq!(policy.tier, AgentTier::ReadOnly);
    assert_eq!(policy.workspace, ws);

    write_policy(
        &root,
        json!({ "version": 1, "defaultTier": "strict", "byCli": { "dsh": { "tier": "read_only", "supportedTiers": ["strict", "read_only"] } } }),
    );
    assert_eq!(resolve_policy_at("dsh", &root).tier, AgentTier::Strict);
    assert_eq!(
        resolve_policy_at("dsh", &root).reason.as_deref(),
        Some("tier_invalid")
    );
}

#[test]
fn apply_tier_persists_and_gate_is_enforced() {
    let _guard = serial_lock();
    let root = temp_dir("apply");
    let policy = apply_tier_at("doubao", AgentTier::ReadWrite, false, None, &root).unwrap();
    assert_eq!(policy.tier, AgentTier::ReadWrite);
    assert!(root.join(PERMISSIONS_FILE).is_file());
    assert_eq!(resolve_policy_at("doubao", &root).tier, AgentTier::ReadWrite);

    let error = apply_tier_at("doubao", AgentTier::All, false, None, &root).unwrap_err();
    assert!(error.contains("不可用"));
    let error = apply_tier_at("dsh", AgentTier::ReadOnly, false, None, &root).unwrap_err();
    assert!(error.contains("暂无工具协议"), "{error}");
    let error = apply_tier_at("future_cli", AgentTier::Strict, false, None, &root).unwrap_err();
    assert!(error.contains("暂无工具协议"), "{error}");

    let error = apply_tier_at("doubao", AgentTier::All, true, None, &root).unwrap_err();
    assert!(error.contains("一次性确认令牌"));
    let (token, _) = issue_all_confirm_with_ttl(Duration::from_secs(30));
    let policy = apply_tier_at("doubao", AgentTier::All, true, Some(&token), &root).unwrap();
    assert_eq!(policy.tier, AgentTier::All);
    assert_eq!(resolve_policy_at("doubao", &root).tier, AgentTier::All);
    assert!(all_confirmed_this_run());
    apply_tier_at("doubao", AgentTier::Strict, true, None, &root).unwrap();
    assert!(!all_confirmed_this_run());
}

#[test]
fn confirm_token_is_single_use_and_expires() {
    let _guard = serial_lock();
    let (token, _) = issue_all_confirm_with_ttl(Duration::from_secs(30));
    assert!(consume_all_confirm(&token));
    assert!(!consume_all_confirm(&token), "同一 token 不能用两次");

    let (token, _) = issue_all_confirm_with_ttl(Duration::from_millis(10));
    std::thread::sleep(Duration::from_millis(25));
    assert!(!consume_all_confirm(&token), "过期 token 必须拒绝");
    assert!(!consume_all_confirm("not-a-token"));
}

#[test]
fn runtime_all_tier_requires_confirmation_each_run() {
    let _guard = serial_lock();
    ALL_CONFIRMED_THIS_RUN.store(false, Ordering::SeqCst);
    let policy = ResolvedPolicy {
        cli_id: "doubao".to_string(),
        tier: AgentTier::All,
        supported_tiers: vec![AgentTier::All],
        workspace: PathBuf::from("E:\\temp\\ws"),
        read_roots: Vec::new(),
        reason: None,
        updated_at: None,
    };
    assert!(runtime_tier(&policy).is_err());
    let status = status_from_policy(policy.clone(), None, true);
    assert_eq!(status.configured_tier, AgentTier::All);
    assert_eq!(status.effective_tier, AgentTier::Strict);
    assert!(status.needs_reconfirmation);
    mark_all_confirmed_this_run();
    assert_eq!(runtime_tier(&policy).unwrap(), AgentTier::All);
    ALL_CONFIRMED_THIS_RUN.store(false, Ordering::SeqCst);
}

#[test]
fn failed_all_save_revokes_confirmation() {
    let _guard = serial_lock();
    let root = temp_dir("failed-save");
    let blocked = root.join("not-a-directory");
    fs::write(&blocked, "x").unwrap();
    mark_all_confirmed_this_run();
    let epoch = tier_epoch();
    let (token, _) = issue_all_confirm();
    assert!(apply_tier_at("doubao", AgentTier::All, true, Some(&token), &blocked).is_err());
    assert!(!all_confirmed_this_run());
    assert!(tier_epoch() > epoch);
    assert!(!consume_all_confirm(&token));
}

#[test]
fn confirmation_requires_session_consent_and_elapsed_time_without_typing() {
    let _guard = serial_lock();
    let id = start_confirm_for(None).unwrap();
    assert!(finish_confirm_for(&id, true, None).is_err());
    {
        let mut session = session_store().lock().unwrap();
        session.as_mut().unwrap().started = Instant::now() - Duration::from_secs(6);
    }
    assert!(finish_confirm_for(&id, false, None).is_err());
    assert!(finish_confirm_for("wrong", true, None).is_err());
    let (token, _) = finish_confirm_for(&id, true, None).unwrap();
    assert!(finish_confirm_for(&id, true, None).is_err());
    let root = temp_dir("warning-confirm");
    let enabled = apply_tier_at("doubao", AgentTier::All, true, Some(&token), &root).unwrap();
    assert_eq!(enabled.tier, AgentTier::All);
    assert!(!mode_allowed(enabled.tier, "bypass_permissions"));
    assert!(!consume_all_confirm(&token));
    apply_tier_at("doubao", AgentTier::Strict, true, None, &root).unwrap();
}

#[test]
fn path_normalization_blocks_traversal_unc_device_ads_and_trailing() {
    let root = temp_dir("paths");
    let ws = workspace(&root);
    let ws_text = ws.to_string_lossy().to_string();
    let outside = root.join("outside.txt");

    assert!(matches!(
        normalize_path(&format!("{ws_text}\\..\\outside.txt"), &ws),
        Err(PathIssue::Traversal)
    ));
    assert!(matches!(
        normalize_path("\\\\server\\share\\secret.txt", &ws),
        Err(PathIssue::Unc)
    ));
    assert!(matches!(
        normalize_path("\\\\.\\C:\\Windows\\win.ini", &ws),
        Err(PathIssue::Device)
    ));
    assert!(matches!(
        normalize_path(&format!("{ws_text}\\a.txt:evil"), &ws),
        Err(PathIssue::AlternateDataStream)
    ));
    assert!(matches!(
        normalize_path(&format!("{ws_text}\\a."), &ws),
        Err(PathIssue::TrailingDotOrSpace)
    ));
    assert!(matches!(
        normalize_path("%TEMP%\\x.txt", &ws),
        Err(PathIssue::EnvExpansion)
    ));

    let resolved = normalize_path(&format!("{ws_text}\\nested\\new.txt"), &ws).unwrap();
    assert!(path_within(&ws, &resolved));
    assert!(!path_within(&ws, &outside));
    // 大小写不敏感
    assert!(path_within(
        &PathBuf::from(ws_text.to_uppercase()),
        &resolved
    ));
}

#[cfg(windows)]
#[test]
fn junction_escape_is_resolved_before_containment_check() {
    let root = temp_dir("junction");
    let ws = workspace(&root);
    let outside = root.join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), "secret").unwrap();
    let link = ws.join("link");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&outside)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    let Ok(status) = status else { return };
    if !status.success() || !link.exists() {
        eprintln!("跳过 junction 测试：当前账户无法创建 junction");
        return;
    }
    let resolved = normalize_path(&format!("{}\\secret.txt", link.display()), &ws).unwrap();
    let decision = decide_tool(
        &PolicyContext {
            tier: AgentTier::ReadOnly,
            workspace: &ws,
            read_roots: &[],
            data_root: &root,
        },
        ToolKind::Read,
        &[format!("{}\\secret.txt", link.display())],
    );
    assert!(path_within(&outside, &resolved));
    assert!(!decision.allowed);
    // outside 位于 data_root 下，按敏感目录优先归类；仍是 fail-closed。
    assert_eq!(decision.reason, "sensitive_path");
}

#[test]
fn four_tier_tool_matrix_is_fail_closed() {
    let root = temp_dir("matrix");
    let ws = workspace(&root);
    let inside = format!("{}\\note.txt", ws.display());
    let outside = format!("{}\\outside.txt", root.display());
    let audit_target = format!("{}\\agent-audit\\audit.jsonl", root.display());
    let ctx = |tier| PolicyContext {
        tier,
        workspace: &ws,
        read_roots: &[],
        data_root: &root,
    };

    assert!(!decide_tool(&ctx(AgentTier::Strict), ToolKind::Read, &[inside.clone()]).allowed);

    let read = decide_tool(&ctx(AgentTier::ReadOnly), ToolKind::Read, &[inside.clone()]);
    assert!(read.allowed);
    assert_eq!(read.reason, "readonly_whitelist");
    assert!(!decide_tool(&ctx(AgentTier::ReadOnly), ToolKind::Read, &[outside.clone()]).allowed);
    assert!(!decide_tool(&ctx(AgentTier::ReadOnly), ToolKind::Read, &[]).allowed);
    assert_eq!(
        decide_tool(&ctx(AgentTier::ReadOnly), ToolKind::Edit, &[inside.clone()]).reason,
        "write_denied"
    );
    assert_eq!(
        decide_tool(&ctx(AgentTier::ReadOnly), ToolKind::Execute, &[]).reason,
        "execute_denied"
    );
    assert_eq!(
        decide_tool(&ctx(AgentTier::ReadOnly), ToolKind::Other, &[]).reason,
        "unknown_kind"
    );

    assert!(decide_tool(&ctx(AgentTier::ReadWrite), ToolKind::Edit, &[inside.clone()]).allowed);
    assert!(!decide_tool(&ctx(AgentTier::ReadWrite), ToolKind::Edit, &[outside.clone()]).allowed);
    assert_eq!(
        decide_tool(&ctx(AgentTier::ReadWrite), ToolKind::Edit, &[audit_target.clone()]).reason,
        "self_protected"
    );
    assert_eq!(
        decide_tool(&ctx(AgentTier::ReadWrite), ToolKind::Delete, &[inside.clone()]).reason,
        "delete_denied"
    );
    assert_eq!(
        decide_tool(&ctx(AgentTier::ReadWrite), ToolKind::Move, &[inside.clone()]).reason,
        "move_denied"
    );
    assert_eq!(
        decide_tool(&ctx(AgentTier::ReadWrite), ToolKind::Fetch, &[]).reason,
        "fetch_denied"
    );

    assert!(decide_tool(&ctx(AgentTier::All), ToolKind::Execute, &[]).allowed);
    assert!(decide_tool(&ctx(AgentTier::All), ToolKind::Edit, &[inside.clone()]).allowed);
    assert_eq!(decide_tool(&ctx(AgentTier::All), ToolKind::Move, &[inside.clone()]).reason, "path_unknown");
    assert_eq!(decide_tool(&ctx(AgentTier::All), ToolKind::Move, &[inside.clone(), inside.clone()]).reason, "path_unknown");
    assert_eq!(decide_tool(&ctx(AgentTier::All), ToolKind::Move, &[inside.clone(), audit_target.clone()]).reason, "self_protected");
    assert_eq!(decide_tool(&ctx(AgentTier::All), ToolKind::Execute, &[audit_target.clone()]).reason, "self_protected");
    assert_eq!(
        decide_tool(&ctx(AgentTier::All), ToolKind::Edit, &[audit_target]).reason,
        "self_protected"
    );
    // 全部档也不允许解析不了的路径（无法确认是否命中受保护目录）。
    assert!(!decide_tool(&ctx(AgentTier::All), ToolKind::Edit, &["%TEMP%\\x".into()]).allowed);
}

#[test]
fn sensitive_paths_are_denied_even_for_readonly() {
    let root = temp_dir("sensitive");
    let ws = workspace(&root);
    let ctx = PolicyContext {
        tier: AgentTier::ReadOnly,
        workspace: &ws,
        read_roots: &[],
        data_root: &root,
    };
    let decision = decide_tool(
        &ctx,
        ToolKind::Read,
        &[format!("{}\\agent-permissions.json", root.display())],
    );
    assert!(!decision.allowed);
    assert_eq!(decision.reason, "sensitive_path");
}

#[test]
fn mode_matrix_matches_tier_scope() {
    assert!(mode_allowed(AgentTier::Strict, "default"));
    assert!(mode_allowed(AgentTier::Strict, "auto"));
    assert!(!mode_allowed(AgentTier::Strict, "plan"));
    assert!(!mode_allowed(AgentTier::Strict, "bypass_permissions"));
    assert!(mode_allowed(AgentTier::ReadOnly, "default"));
    assert!(!mode_allowed(AgentTier::ReadOnly, "auto"));
    assert!(mode_allowed(AgentTier::ReadWrite, "default"));
    assert!(!mode_allowed(AgentTier::ReadWrite, "auto"));
    assert!(mode_allowed(AgentTier::All, "default"));
    assert!(mode_allowed(AgentTier::All, "auto"));
    assert!(!mode_allowed(AgentTier::All, "bypass_permissions"));
    assert!(mode_requires_default(AgentTier::ReadOnly));
    assert!(!mode_requires_default(AgentTier::All));
}

#[test]
fn protected_paths_cover_audit_and_policy_files() {
    let root = temp_dir("protected");
    assert!(is_protected_path(
        &root.join("agent-audit").join("audit-1.jsonl"),
        &root
    ));
    assert!(is_protected_path(&root.join(PERMISSIONS_FILE), &root));
    assert!(is_protected_path(
        &root.join(format!("{PERMISSIONS_FILE}.bak")),
        &root
    ));
    assert!(!is_protected_path(&root.join("doubao-chat").join("a.txt"), &root));
    assert!(is_protected_path(&root.join("settings").join("config.json"), &root));
    assert!(is_protected_path(&root.join("credentials.json"), &root));
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    assert!(is_protected_path(&PathBuf::from(system_root).join("System32"), &root));
}

#[test]
fn tier_epoch_bumps_on_write() {
    let _serial = serial_lock();
    let root = temp_dir("epoch");
    let before = tier_epoch();
    apply_tier_at("doubao", AgentTier::Strict, false, None, &root).unwrap();
    assert!(tier_epoch() > before);
}

#[test]
fn read_roots_accept_existing_folders_and_reject_traversal() {
    let _serial = serial_lock();
    let root = temp_dir("roots");
    workspace(&root);
    let allowed = std::env::temp_dir().join(format!(
        "maltese-t46-readonly-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0)
    ));
    fs::create_dir_all(&allowed).unwrap();
    let policy = set_read_roots_at(
        "doubao",
        &[allowed.to_string_lossy().to_string()],
        &root,
    )
    .unwrap();
    assert_eq!(policy.read_roots.len(), 1);
    assert!(set_read_roots_at("doubao", &["..\\secret".to_string()], &root).is_err());
    assert!(set_read_roots_at("dsh", &[allowed.to_string_lossy().to_string()], &root).is_err());
    let _ = fs::remove_dir_all(&allowed);
    let _ = fs::remove_dir_all(&root);
}


fn status_policy(tier: AgentTier, supported_tiers: Vec<AgentTier>) -> ResolvedPolicy {
    let ws = PathBuf::from(r"C:\data\doubao-chat");
    ResolvedPolicy {
        cli_id: "doubao".to_string(),
        tier,
        supported_tiers,
        workspace: ws,
        read_roots: Vec::new(),
        reason: None,
        updated_at: None,
    }
}

#[test]
fn status_auto_only_converges_to_strict_and_marks_reason() {
    let policy = status_policy(
        AgentTier::ReadOnly,
        vec![AgentTier::Strict, AgentTier::ReadOnly, AgentTier::ReadWrite],
    );
    let probe = ProbeView {
        current_mode: "auto".to_string(),
        available_modes: vec!["auto".to_string()],
        probed_at: "2026-12-10T00:00:00Z".to_string(),
    };
    let status = status_from_policy(policy, Some(probe.clone()), true);
    assert_eq!(status.tier, AgentTier::Strict);
    assert_eq!(status.supported_tiers, vec![AgentTier::Strict]);
    assert_eq!(status.reason.as_deref(), Some("auto_only"));
    assert_eq!(status.probe.as_ref().map(|view| view.current_mode.as_str()), Some("auto"));
    assert!(probe.auto_only());

    let default_probe = ProbeView {
        current_mode: "default".to_string(),
        available_modes: vec!["default".to_string(), "auto".to_string()],
        probed_at: "2026-12-10T00:00:00Z".to_string(),
    };
    let policy = status_policy(
        AgentTier::ReadOnly,
        vec![AgentTier::Strict, AgentTier::ReadOnly, AgentTier::ReadWrite],
    );
    let status = status_from_policy(policy, Some(default_probe), true);
    assert_eq!(status.tier, AgentTier::ReadOnly);
    assert_eq!(
        status.supported_tiers,
        vec![AgentTier::Strict, AgentTier::ReadOnly, AgentTier::ReadWrite]
    );
    assert_eq!(status.reason, None);
}

#[test]
fn status_audit_unwritable_forces_strict() {
    let policy = status_policy(
        AgentTier::ReadWrite,
        vec![AgentTier::Strict, AgentTier::ReadOnly, AgentTier::ReadWrite],
    );
    let status = status_from_policy(policy, None, false);
    assert_eq!(status.tier, AgentTier::Strict);
    assert_eq!(status.supported_tiers, vec![AgentTier::Strict]);
    assert_eq!(status.reason.as_deref(), Some("audit_unwritable"));

    let policy = status_policy(AgentTier::ReadOnly, vec![AgentTier::Strict, AgentTier::ReadOnly]);
    let status = status_from_policy(policy, None, true);
    assert_eq!(status.tier, AgentTier::ReadOnly);
}


#[cfg(windows)]
#[test]
fn dangling_junction_is_rejected_but_missing_child_under_real_parent_is_allowed() {
    let root = temp_dir("junction");
    let target = root.join("missing-target");
    let link = root.join("dangling");
    let output = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&target)
        .stdin(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .expect("run mklink");
    assert!(
        output.status.success(),
        "mklink failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!target.exists(), "target must stay missing");
    assert!(fs::symlink_metadata(&link).is_ok());

    let dangling_file = link.join("escape.txt");
    assert_eq!(
        normalize_path(&dangling_file.to_string_lossy(), &root),
        Err(PathIssue::ParentMissing)
    );
    assert!(!path_within(&root, &dangling_file));

    let normal_file = root.join("new-dir").join("nested").join("file.txt");
    assert!(normalize_path(&normal_file.to_string_lossy(), &root).is_ok());
    assert!(path_within(&root, &normal_file));

    let _ = fs::remove_dir(&link);
    let _ = fs::remove_dir_all(&root);
}


#[test]
fn namespace_and_drive_relative_paths_are_rejected_in_every_tier() {
    let root = temp_dir("namespace-redteam");
    let ws = workspace(&root);
    let payloads = [
        r"\\?\GLOBALROOT\Device\HarddiskVolume3\Windows\win.ini",
        r"\\?\Volume{00000000-0000-0000-0000-000000000001}\Users\a\.ssh\id_rsa",
        r"\\?\PIPE\foo",
        r"\??\C:\Windows\win.ini",
        r"//?/C:/Windows/win.ini",
        r"C:Windows\win.ini",
    ];
    for payload in payloads {
        assert!(
            normalize_path(payload, &ws).is_err(),
            "外部 Agent 输入不得被规范化放行：{payload}"
        );
        for tier in [AgentTier::Strict, AgentTier::ReadOnly, AgentTier::ReadWrite] {
            let ctx = PolicyContext {
                tier,
                workspace: &ws,
                read_roots: &[],
                data_root: &root,
            };
            let decision = decide_tool(&ctx, ToolKind::Read, &[payload.to_string()]);
            assert!(
                !decision.allowed,
                "{tier:?} 放行了命名空间/盘符相对路径：{payload}"
            );
        }
    }
}

#[test]
fn protected_path_covers_policy_backups_and_data_root_itself() {
    let root = temp_dir("protected-paths");
    let policy = root.join(PERMISSIONS_FILE);
    fs::write(&policy, "{}").unwrap();
    fs::create_dir_all(root.join("agent-audit")).unwrap();
    assert!(is_protected_path(&root, &root));
    assert!(is_protected_path(&policy, &root));
    for suffix in [".tmp", ".bak", ".old"] {
        assert!(
            is_protected_path(&root.join(format!("{PERMISSIONS_FILE}{suffix}")), &root),
            "{suffix} 必须受保护"
        );
    }
    assert!(is_protected_path(
        &root.join("agent-audit").join("audit-1.jsonl"),
        &root
    ));
    assert!(!is_protected_path(
        &root.join("doubao-chat").join("a.txt"),
        &root
    ));
}

#[test]
fn tampered_workspace_falls_back_to_strict_and_is_sensitive() {
    let root = temp_dir("tampered-workspace");
    let ws = workspace(&root);
    write_policy(
        &root,
        json!({
            "version": 1,
            "defaultTier": "strict",
            "byCli": {
                "doubao": {
                    "tier": "read_write",
                    "supportedTiers": ["strict", "read_only", "read_write"],
                    "workspace": "C:\\"
                }
            }
        }),
    );
    let policy = resolve_policy_at("doubao", &root);
    assert_eq!(policy.tier, AgentTier::Strict);
    assert_eq!(policy.reason.as_deref(), Some("workspace_tampered"));
    assert!(is_sensitive_path(Path::new("C:\\"), &ws, &root));
    assert!(crate::agent_permission::is_sensitive_path(
        Path::new("C:\\"),
        &ws,
        &root
    ));
}


#[test]
fn forced_strict_overrides_read_write_for_video_comments() {
    let policy = ResolvedPolicy {
        cli_id: "doubao".to_string(),
        tier: AgentTier::ReadWrite,
        supported_tiers: vec![AgentTier::Strict, AgentTier::ReadOnly, AgentTier::ReadWrite],
        workspace: PathBuf::from(r"C:\\Users\\a\\doubao-chat"),
        read_roots: Vec::new(),
        reason: None,
        updated_at: None,
    };
    assert_eq!(runtime_tier(&policy).unwrap(), AgentTier::ReadWrite);
    assert_eq!(effective_chat_tier(&policy, true).unwrap(), AgentTier::Strict);
}

#[test]
fn downgrade_invalidates_original_epoch_before_action() {
    let _serial = serial_lock();
    let root = temp_dir("snapshot-revoke");
    let epoch = { let _guard = POLICY_LOCK.lock().unwrap(); tier_epoch() };
    let thread = std::thread::spawn(move || apply_tier_at("doubao", AgentTier::Strict, true, None, &root).unwrap());
    thread.join().unwrap();
    let ran = std::sync::atomic::AtomicBool::new(false);
    assert!(with_current_epoch(epoch, || ran.store(true, Ordering::SeqCst)).is_err());
    assert!(!ran.load(Ordering::SeqCst));
}

#[test]
fn settings_confirmation_is_bound_to_window_instance_and_all_target() {
    let _serial = serial_lock();
    for label in ["main", "plugin", "panel", "translation", "settings-evil"] {
        assert!(!is_authorized_settings_label(label));
    }
    for label in ["settings", "settings-retry-1", "settings-retry-2"] {
        assert!(is_authorized_settings_label(label));
    }
    let a = SettingsIdentity { label: "settings".into(), generation: 10001, hwnd: 10 };
    let b = SettingsIdentity { label: "settings".into(), generation: 10002, hwnd: 10 };
    settings_owners().lock().unwrap().insert(a.label.clone(), a.clone());
    let id = start_confirm_for(Some(&a)).unwrap();
    session_store().lock().unwrap().as_mut().unwrap().started = Instant::now() - Duration::from_secs(6);
    assert!(finish_confirm_for(&id, true, Some(&b)).is_err());
    let (token, _) = finish_confirm_for(&id, true, Some(&a)).unwrap();
    assert!(!consume_confirm_for(&token, Some(&b)));
    invalidate_settings_window(&a, false);
    assert!(!consume_confirm_for(&token, Some(&a)));
    let id = start_confirm_for(Some(&a)).unwrap();
    session_store().lock().unwrap().as_mut().unwrap().started = Instant::now() - Duration::from_secs(6);
    let (token, _) = finish_confirm_for(&id, true, Some(&a)).unwrap();
    invalidate_settings_window(&a, true);
    settings_owners().lock().unwrap().insert(b.label.clone(), b.clone());
    assert!(ensure_owner_current(&a).is_err());
    assert!(!consume_confirm_for(&token, Some(&b)));
    let root = temp_dir("unauthorized-main");
    assert!(apply_tier_inner("doubao", AgentTier::ReadWrite, true, None, &root, Some(&TierCaller::Main), |_,_,_,_| Ok(())).is_err());
    assert_eq!(resolve_policy_at("doubao", &root).tier, AgentTier::Strict);
    assert!(apply_tier_inner("doubao", AgentTier::Strict, true, None, &root, Some(&TierCaller::Main), |_,_,_,_| Ok(())).is_ok());
    invalidate_settings_window(&b, true);
}

#[test]
fn audit_failure_does_not_publish_elevation_or_block_downgrade() {
    let _serial = serial_lock();
    let root = temp_dir("tier-audit-failure");
    let (token, _) = issue_all_confirm();
    let result = apply_tier_inner("doubao", AgentTier::All, true, Some(&token), &root, None, |_, old, new, hash| {
        assert_eq!(old, AgentTier::Strict);
        assert_eq!(new, AgentTier::All);
        assert!(hash.is_some());
        assert!(!all_confirmed_this_run());
        Err("injected audit failure".into())
    });
    assert!(result.is_err());
    assert_eq!(resolve_policy_at("doubao", &root).tier, AgentTier::Strict);
    assert!(!all_confirmed_this_run());
    let (token, _) = issue_all_confirm();
    let enabled = apply_tier_inner("doubao", AgentTier::All, true, Some(&token), &root, None, |_, _, _, hash| {
        assert!(hash.is_some());
        assert!(!all_confirmed_this_run());
        Ok(())
    }).unwrap();
    assert_eq!(enabled.tier, AgentTier::All);
    assert!(all_confirmed_this_run());
    let downgraded = apply_tier_inner("doubao", AgentTier::Strict, true, None, &root, Some(&TierCaller::Main), |_, _, _, _| {
        assert!(!all_confirmed_this_run());
        assert_eq!(resolve_policy_at("doubao", &root).tier, AgentTier::Strict);
        Err("injected audit failure".into())
    }).unwrap();
    assert_eq!(downgraded.tier, AgentTier::Strict);
    assert!(!all_confirmed_this_run());
}

#[test]
fn slow_downgrade_audit_does_not_hold_policy_lock() {
    let _serial = serial_lock();
    let root = temp_dir("slow-downgrade-audit");
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let downgrade = std::thread::spawn(move || {
        apply_tier_inner("doubao", AgentTier::Strict, true, None, &root, Some(&TierCaller::Main), |_,_,_,_| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            Err("audit unavailable".into())
        }).unwrap()
    });
    entered_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    let (checked_tx, checked_rx) = std::sync::mpsc::channel();
    let checker = std::thread::spawn(move || {
        let result = with_current_epoch(tier_epoch(), || ());
        checked_tx.send(result).unwrap();
    });
    let checked = checked_rx.recv_timeout(Duration::from_secs(2));
    release_tx.send(()).unwrap();
    downgrade.join().unwrap();
    checker.join().unwrap();
    assert!(checked.unwrap().is_ok());
}

#[test]
fn unidentified_capabilities_are_denied_even_with_raw_input() {
    let root = temp_dir("unidentified");
    let workspace = workspace(&root);
    let policy = PolicyContext { tier: AgentTier::All, workspace: &workspace, read_roots: &[], data_root: &root };
    for name in ["strange_tool", "other"] {
        for raw in [json!({}), json!({"kind":"read", "path":"secret"}), json!({"command":"whoami"})] {
            let kind = effective_kind(name, Some(&raw));
            assert!(!decide_tool(&policy, kind, &[]).allowed);
        }
    }
}
#[test]
fn roots_require_current_settings_and_audit_before_expansion() {
    let _serial = serial_lock();
    let base = temp_dir("roots-authority");
    let root = base.join("data");
    let permitted = base.join("permitted");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&permitted).unwrap();
    let a = SettingsIdentity { label: "settings".into(), generation: 21001, hwnd: 10 };
    let b = SettingsIdentity { label: "settings".into(), generation: 21002, hwnd: 10 };
    settings_owners().lock().unwrap().insert(a.label.clone(), a.clone());
    let roots = vec![permitted.to_string_lossy().to_string()];
    assert!(set_read_roots_inner("doubao", &roots, &root, Some(&b), || Ok(())).is_err());
    fs::write(root.join(AUDIT_DIR_NAME), b"blocked").unwrap();
    assert!(set_read_roots_inner("doubao", &roots, &root, Some(&a), || crate::agent_audit::AuditWriter::new(root.join(AUDIT_DIR_NAME)).and_then(|mut writer| writer.write_audit_event("read_roots_changed", "expanded"))).is_err());
    assert!(resolve_policy_at("doubao", &root).read_roots.is_empty());
    fs::remove_file(root.join(AUDIT_DIR_NAME)).unwrap();
    assert!(set_read_roots_inner("doubao", &roots, &root, Some(&a), || Ok(())).is_ok());
    settings_owners().lock().unwrap().insert(b.label.clone(), b.clone());
    assert!(set_read_roots_inner("doubao", &[], &root, Some(&a), || Ok(())).is_err());
    assert!(set_read_roots_inner("doubao", &[], &root, Some(&b), || Ok(())).is_ok());
    invalidate_settings_window(&b, true);
}

#[test]
fn unconfirmed_all_to_read_write_requires_settings_and_successful_audit() {
    let _serial = serial_lock();
    let root = temp_dir("restart-all-audit");
    let (token, _) = issue_all_confirm();
    apply_tier_inner("doubao", AgentTier::All, true, Some(&token), &root, None, |_,_,_,_| Ok(())).unwrap();
    set_all_confirmation_for_test(false);
    assert!(apply_tier_inner("doubao", AgentTier::ReadWrite, true, None, &root, Some(&TierCaller::Main), |_,_,_,_| Ok(())).is_err());
    let owner = SettingsIdentity { label: "settings".into(), generation: 22001, hwnd: 10 };
    settings_owners().lock().unwrap().insert(owner.label.clone(), owner.clone());
    assert!(apply_tier_inner("doubao", AgentTier::ReadWrite, true, None, &root, Some(&TierCaller::Settings(owner.clone())), |_,_,_,_| Err("injected".into())).is_err());
    assert_eq!(resolve_policy_at("doubao", &root).tier, AgentTier::All);
    assert!(apply_tier_inner("doubao", AgentTier::ReadWrite, true, None, &root, Some(&TierCaller::Settings(owner.clone())), |_,_,_,_| Ok(())).is_ok());
    invalidate_settings_window(&owner, true);
}

#[test]
fn effective_kind_requires_unambiguous_declaration() {
    let cases = [
        (json!({}), ToolKind::Unknown),
        (json!({"name":"think"}), ToolKind::Unknown),
        (json!({"locations":[{"path":"x"}]}), ToolKind::Unknown),
        (json!({"kind":" ","name":"think"}), ToolKind::Unknown),
        (json!({"kind":"other","name":"think"}), ToolKind::Other),
        (json!({"kind":"read","tool":"edit"}), ToolKind::Other),
        (json!({"kind":"read","toolName":"read_file"}), ToolKind::Read),
        (json!({"tool":"think"}), ToolKind::Think),
    ];
    for (raw, expected) in cases {
        assert_eq!(effective_kind("", Some(&raw)), expected, "{raw}");
    }
}

#[test]
fn root_expansion_interleaves_with_tier_and_tool_audits() {
    let _serial = serial_lock();
    use std::cell::RefCell;
    let root = temp_dir("roots-chain");
    workspace(&root);
    let allowed = std::env::temp_dir().join(format!("maltese-allowed-{}", std::process::id()));
    fs::create_dir_all(&allowed).unwrap();
    let dir = root.join(AUDIT_DIR_NAME);
    let writer = RefCell::new(crate::agent_audit::AuditWriter::new(dir.clone()).unwrap());
    let tier = |next| apply_tier_inner("doubao", next, false, None, &root, None,
        |cli, old, new, hash| writer.borrow_mut().write_tier_changed(cli, old, new, hash)).unwrap();
    tier(AgentTier::ReadOnly);
    let audit = crate::agent_audit::ToolAudit {
        cli_id: "doubao", backend: "doubao", tier: AgentTier::ReadOnly,
        effective_mode: "default", mode_source: "session_declared", session_id: None,
        request_id: None, tool_call_id: "call-1", tool_name: "read", kind: "read",
        locations: &[], args_summary: "", args_hash: "", decision: "allow",
        reason_code: "readonly_whitelist", result: "observed", duration_ms: None,
        risk_flags: &[], user_confirm: None,
    };
    writer.borrow_mut().write_tool_event("tool_requested", &audit).unwrap();
    set_read_roots_inner("doubao", &[allowed.to_string_lossy().into_owned()], &root, None,
        || writer.borrow_mut().write_audit_event("read_roots_changed", "expanded")).unwrap();
    writer.borrow_mut().write_tool_event("tool_decision", &audit).unwrap();
    tier(AgentTier::ReadWrite);
    let report = crate::agent_audit::verify_dir(&dir);
    assert!(report.ok && report.head_ok, "{report:?}");
    assert_eq!(report.records, 5);
}

#[test]
fn audit_failure_blocks_root_expansion_but_not_narrowing() {
    let _serial = serial_lock();
    let root = temp_dir("roots-audit-failure");
    workspace(&root);
    let allowed = std::env::temp_dir().join(format!("maltese-narrow-{}", std::process::id()));
    fs::create_dir_all(&allowed).unwrap();
    let value = allowed.to_string_lossy().into_owned();
    assert!(set_read_roots_inner("doubao", &[value.clone()], &root, None, || Err("unwritable".into())).is_err());
    assert!(resolve_policy_at("doubao", &root).read_roots.is_empty());
    set_read_roots_inner("doubao", &[value], &root, None, || Ok(())).unwrap();
    set_read_roots_inner("doubao", &[], &root, None, || Err("unwritable".into())).unwrap();
    assert!(resolve_policy_at("doubao", &root).read_roots.is_empty());
}
