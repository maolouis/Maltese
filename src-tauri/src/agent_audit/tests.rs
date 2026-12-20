use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "maltese-t46-audit-{name}-{}-{}",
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

#[test]
fn computer_event_never_records_action_payload() {
    let dir = temp_dir("computer-canary");
    let canary = "SENSITIVE_CANARY_9XQ_page_input_cookie_url";
    let raw = format!(r#"{{"action":"insert_text","text":"{canary}"}}"#);
    let _: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let mut writer = AuditWriter::new(dir.clone()).unwrap();
    writer.write_computer_event(ComputerAuditAction::InsertText, ComputerAuditResult::Denied).unwrap();
    let report = verify_dir(&dir);
    assert!(report.ok);
    for file in fs::read_dir(dir).unwrap() {
        let file = file.unwrap().path();
        if file.is_file() {
            let data = fs::read_to_string(file).unwrap();
            assert!(!data.contains(canary));
            assert!(!data.contains("args_hash"));
            assert!(!data.contains("path_hash"));
        }
    }
}

fn audit_for<'a>(
    tool_name: &'a str,
    args_summary: &'a str,
    locations: &'a [String],
    decision: &'a str,
    reason: &'a str,
    result: &'a str,
) -> ToolAudit<'a> {
    ToolAudit {
        cli_id: "doubao",
        backend: "doubao",
        tier: AgentTier::ReadWrite,
        effective_mode: "default",
        mode_source: "session_declared",
        session_id: Some("session-abcdefghijklmnop"),
        request_id: Some("req-1"),
        tool_call_id: "call-1",
        tool_name,
        kind: "read",
        locations,
        args_summary,
        args_hash: "0123456789abcdef",
        decision,
        reason_code: reason,
        result,
        duration_ms: Some(12),
        risk_flags: &[],
        user_confirm: None,
    }
}

#[test]
fn jsonl_hash_chain_verifies() {
    let dir = temp_dir("chain");
    let mut writer = AuditWriter::with_limits(dir.clone(), 8 * 1024 * 1024, 30, 200 * 1024 * 1024).unwrap();
    let locations = vec!["<workspace>\\a.txt".to_string()];
    for (index, decision) in ["allow", "deny", "allow"].iter().enumerate() {
        let args = format!("path=<workspace>\\a{index}.txt");
        writer
            .write_tool_event(
                if *decision == "allow" { "tool_decision" } else { "tool_result" },
                &audit_for("Read（read）", &args, &locations, decision, "readonly_whitelist", "completed"),
            )
            .unwrap();
    }
    let report = verify_dir(&dir);
    assert!(report.ok, "{report:?}");
    assert_eq!(report.records, 3);
    assert!(report.head_ok);
    let text = fs::read_to_string(dir.join("audit-head.json")).unwrap();
    assert!(text.contains("lastHash"));
}

#[test]
fn tampered_line_breaks_hash_chain() {
    let dir = temp_dir("tampe");
    let mut writer = AuditWriter::new(dir.clone()).unwrap();
    let locations = Vec::new();
    writer
        .write_tool_event(
            "tool_decision",
            &audit_for("Read", "", &locations, "allow", "readonly_whitelist", "completed"),
        )
        .unwrap();
    let file = {
        let mut files: Vec<PathBuf> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.extension().map(|ext| ext == "jsonl").unwrap_or(false))
            .collect();
        files.sort();
        files.remove(0)
    };
    let text = fs::read_to_string(&file).unwrap();
    fs::write(&file, text.replace("\"allow\"", "\"deny\"")).unwrap();
    let report = verify_dir(&dir);
    assert!(!report.ok);
    assert!(report.broken_at.is_some(), "{report:?}");
    assert!(report.detail.contains("hash"));
}

#[test]
fn rotation_splits_at_size_limit_and_still_verifies() {
    let dir = temp_dir("rotate");
    let mut writer = AuditWriter::with_limits(dir.clone(), 260, 30, 200 * 1024 * 1024).unwrap();
    let locations = Vec::new();
    for index in 0..8 {
        let args = format!("path=<workspace>\\very-long-name-{index}.txt");
        writer
            .write_tool_event(
                "tool_decision",
                &audit_for("Read", &args, &locations, "allow", "readonly_whitelist", "completed"),
            )
            .unwrap();
    }
    let files: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().map(|ext| ext == "jsonl").unwrap_or(false))
        .collect();
    assert!(files.len() > 1, "8MB 分片机制应可按更小上限触发：{files:?}");
    let report = verify_dir(&dir);
    assert!(report.ok, "{report:?}");
    assert_eq!(report.records, 8);
}

#[test]
fn retention_removes_old_named_files() {
    let dir = temp_dir("retention");
    fs::write(dir.join("audit-20200101.jsonl"), b"{}\n").unwrap();
    let _writer = AuditWriter::new(dir.clone()).unwrap();
    assert!(!dir.join("audit-20200101.jsonl").exists());
}

#[test]
fn secrets_are_redacted_before_disk() {
    let dir = temp_dir("redact");
    let mut writer = AuditWriter::new(dir.clone()).unwrap();
    let locations = Vec::new();
    writer
        .write_tool_event(
            "tool_decision",
            &audit_for(
                "Fetch sk-live-1234567890",
                "command=curl -H 'Authorization: Bearer eyJhbGciOiJI.eyJzdWIiOiIxMjM0.SflKxwRJ password=super-secret",
                &locations,
                "deny",
                "fetch_denied",
                "not_run",
            ),
        )
        .unwrap();
    let mut text = String::new();
    for entry in fs::read_dir(&dir).unwrap().flatten() {
        if entry
            .path()
            .extension()
            .map(|ext| ext == "jsonl")
            .unwrap_or(false)
        {
            text.push_str(&fs::read_to_string(entry.path()).unwrap());
        }
    }
    assert!(!text.contains("sk-live-1234567890"));
    assert!(!text.contains("eyJhbGciOiJI.eyJzdWIiOiIxMjM0.SflKxwRJ"));
    assert!(!text.contains("super-secret"));
    assert!(text.contains("<redacted>"));
}

#[test]
fn ensure_available_reports_unwritable_path() {
    let dir = temp_dir("unwritable");
    let blocked = dir.join("agent-audit");
    fs::write(&blocked, b"i am a file").unwrap();
    assert!(ensure_available_at(&blocked).is_err());
    let ok = dir.join("audit-ok");
    assert!(ensure_available_at(&ok).is_ok());
}

#[test]
fn status_counts_records_and_size() {
    let dir = temp_dir("status");
    let mut writer = AuditWriter::new(dir.clone()).unwrap();
    let locations = Vec::new();
    writer
        .write_tool_event(
            "tool_decision",
            &audit_for("Read", "", &locations, "allow", "readonly_whitelist", "completed"),
        )
        .unwrap();
    let status = status_for_dir(&dir);
    assert_eq!(status.files, 1);
    assert_eq!(status.records, 1);
    assert!(status.size_bytes > 0);
    assert!(status.writable);
}


#[test]
fn first_shard_first_record_with_non_empty_prev_is_broken() {
    let dir = temp_dir("first-prev");
    fs::create_dir_all(&dir).unwrap();
    let writer = AuditWriter::with_limits(dir.clone(), 8 * 1024 * 1024, 30, 200 * 1024 * 1024).unwrap();
    let mut record = writer.base_record(
        "tool_decision",
        "doubao",
        "doubao",
        AgentTier::Strict,
        "default",
        "assumed",
    );
    record.seq = 1;
    record.prev = "bogus-prev".to_string();
    record.hash = record.compute_hash();
    let path = dir.join(format!("audit-{}.jsonl", today_compact()));
    fs::write(&path, format!("{}\n", serde_json::to_string(&record).unwrap())).unwrap();
    let report = verify_dir(&dir);
    assert!(!report.ok);
    assert!(report.broken_at.unwrap_or_default().contains("prev"));
}
