use super::*;
use crate::dsh_launcher::{dsh_command, parse_batch_shim};
use crate::dsh_redact::{sanitize_line, stderr_lines, stderr_lines_for, MAX_LINE_CHARS};

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "maltese-dsh-diag-{tag}-{}-{}",
        std::process::id(),
        crate::usage::now_seconds()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("创建测试目录");
    dir
}

#[test]
fn sanitizes_paths_secrets_and_long_lines() {
    let root = Path::new(r"C:\Users\Someone\AppData\Local\Maltese\data");
    let raw = format!(
            "failed at {}\\dsh-chat\\headless-credentials.yml key=sk-abcdef1234567890 Bearer tok_ABC123456789 DEEPSEEK_API_KEY=plain-secret {}",
            root.display(),
            "x".repeat(400)
        );
    let line = sanitize_line(&raw, root);
    assert!(!line.contains("Someone"), "用户目录不能进日志：{line}");
    assert!(line.contains("<data>"), "数据目录应替换为占位：{line}");
    assert!(!line.contains("sk-abcdef"), "sk- 密钥应打码：{line}");
    assert!(
        !line.contains("tok_ABC123456789"),
        "Bearer token 应打码：{line}"
    );
    assert!(!line.contains("plain-secret"), "API key 应打码：{line}");
    assert!(line.chars().count() <= MAX_LINE_CHARS + 1, "行长度应受限");
}

#[test]
fn qa_repro_has_no_absolute_paths_or_tokens() {
    let root = Path::new(r"E:\Maltese2\data");
    let raw = r#"DSH cli E:\dsh\resources\runtime\cli\bin\dsh.cmd failed project=E:\Maltese\Maltese\t19-s2-dsh-diag\src-tauri <home>\secret Authorization: Bearer ***.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature token=abc123 api_key=supersecret DEEPSEEK_API_KEY=***"#;
    let line = sanitize_line(raw, root);
    assert!(!line.contains(r"E:\"), "本机绝对路径不能进日志：{line}");
    assert!(!line.contains("Maltese"), "项目目录名不能进日志：{line}");
    assert!(!line.contains("abc123"), "token 值不能进日志：{line}");
    assert!(
        !line.contains("supersecret"),
        "api_key 值不能进日志：{line}"
    );
    assert!(!line.contains("eyJzdWIi"), "JWT 剩余段不能进日志：{line}");
    assert!(line.contains("<path>"), "绝对路径应换成占位：{line}");
}

#[test]
fn masks_jwt_anywhere_and_keeps_query_tail() {
    let root = Path::new(r"C:\Users\Someone\AppData\Local\Maltese\data");
    let line = sanitize_line(
        r#"jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig token=abc123&x=1"#,
        root,
    );
    assert!(!line.contains("eyJhbGci"), "裸 JWT 应打码：{line}");
    assert!(!line.contains("abc123"), "token 应打码：{line}");
    assert!(line.contains("&x=1"), "不能吞掉 query 的后续参数：{line}");

    let spaced = sanitize_line(
        r"C:\Program Files\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd failed",
        root,
    );
    assert!(
        !spaced.contains("Program Files"),
        "带空格的安装路径也要脱敏：{spaced}"
    );

    let url = sanitize_line(
        "model listing from https://api.deepseek.com/v1/models loaded 2 model(s)",
        root,
    );
    assert!(
        url.contains("https://api.deepseek.com/v1/models"),
        "URL 不能被误判成盘符路径：{url}"
    );
}

#[test]
fn log_switch_off_and_errors_only_gate_writes() {
    assert_eq!(DshLogMode::default(), DshLogMode::Errors);
    assert_eq!(DshLogMode::parse("off"), Some(DshLogMode::Off));
    assert_eq!(DshLogMode::parse("errors"), Some(DshLogMode::Errors));
    assert_eq!(DshLogMode::parse("all"), Some(DshLogMode::All));
    assert_eq!(DshLogMode::parse("wat"), None);

    let dir = temp_dir("mode");
    let mut entry = DshLogEntry {
        at: 1,
        kind: "selftest".into(),
        request_id: "req-mode".into(),
        exit_code: Some(0),
        code: "DSH_OK".into(),
        duration_ms: 1,
        session: false,
        retry: false,
        stderr: vec![],
    };
    assert!(!write_entry(&dir, DshLogMode::Off, &entry).expect("off 不写"));
    assert!(!dir.join(LOG_FILE).exists(), "off 后不能创建日志文件");
    assert!(!write_entry(&dir, DshLogMode::Errors, &entry).expect("成功不写"));
    assert!(!dir.join(LOG_FILE).exists(), "errors 模式成功路径不写");

    entry.code = "DSH_EXIT_1".into();
    entry.exit_code = Some(1);
    assert!(write_entry(&dir, DshLogMode::Errors, &entry).expect("失败要写"));
    assert_eq!(
        std::fs::read_to_string(dir.join(LOG_FILE))
            .expect("读取日志")
            .lines()
            .count(),
        1
    );
    entry.code = "DSH_OK".into();
    assert!(write_entry(&dir, DshLogMode::All, &entry).expect("all 成功要写"));
    assert_eq!(
        std::fs::read_to_string(dir.join(LOG_FILE))
            .expect("读取日志")
            .lines()
            .count(),
        2
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn batch_shim_runs_directly_and_cmd_fallback_validates_args() {
    let dir = temp_dir("launcher");
    let node = dir.join("node.exe");
    std::fs::write(&node, []).expect("假 node");
    let script = dir.join("cli.js");
    std::fs::write(&script, []).expect("假 cli");
    let shim = dir.join("dsh.cmd");
    std::fs::write(
            &shim,
            "@echo off\r\nset \"ELECTRON_RUN_AS_NODE=1\"\r\n\"%~dp0node.exe\" \"%~dp0cli.js\" %*\r\nexit /b %errorlevel%\r\n",
        )
        .expect("假 shim");
    let launcher = parse_batch_shim(&shim).expect("应解析出真实入口");
    assert_eq!(launcher.program, node);
    assert_eq!(
        launcher.args.first().map(String::as_str),
        Some(script.to_string_lossy().as_ref())
    );
    assert!(launcher
        .env
        .iter()
        .any(|(key, value)| key == "ELECTRON_RUN_AS_NODE" && value == "1"));
    assert!(
        dsh_command(&shim, &["a & b".to_string()]).is_ok(),
        "直接启动不经过 shell"
    );

    let weird = dir.join("weird.cmd");
    std::fs::write(&weird, "@echo off\r\necho hello\r\n").expect("不可解析 shim");
    assert!(parse_batch_shim(&weird).is_none());
    assert!(dsh_command(&weird, &["a & b".to_string()]).is_err());
    assert!(dsh_command(&weird, &["--version".to_string()]).is_ok());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn multi_line_prompt_parts_are_redacted() {
    let root = Path::new(r"E:\Maltese2\data");
    let prompt = "第一行记忆内容很长\n第二行敏感信息很多";
    let stderr = "error: 第一行记忆内容很长 和 第二行敏感信息很多";
    let lines = stderr_lines_for(stderr, root, Some(prompt));
    let joined = lines.join(" ");
    assert!(
        !joined.contains("第一行记忆"),
        "多行 prompt 片段不能进日志：{joined}"
    );
    assert!(
        !joined.contains("第二行敏感"),
        "多行 prompt 片段不能进日志：{joined}"
    );
    assert!(joined.contains("<prompt>"));
}

#[test]
fn stderr_summary_is_capped_to_four_sanitized_lines() {
    let root = Path::new(r"E:\Maltese2\data");
    let stderr = "dsh: MISSING_CREDENTIAL\r\n\nline2 E:\\Maltese2\\data\\dsh-chat\\x.yml\nline3\nline4\nline5\n";
    let lines = stderr_lines(stderr, root);
    assert_eq!(lines.len(), 4);
    assert!(!lines.join(" ").contains(r"E:\Maltese2\data"));
    assert!(lines[0].contains("MISSING_CREDENTIAL"));
}

#[test]
fn appends_one_sanitized_line_per_run() {
    let dir = temp_dir("log");
    let entry = DshLogEntry {
        at: 1_700_000_000,
        kind: "chat".into(),
        request_id: "req-1".into(),
        exit_code: Some(1),
        code: "DSH_MISSING_CREDENTIAL".into(),
        duration_ms: 1234,
        session: true,
        retry: false,
        stderr: vec!["dsh: MISSING_CREDENTIAL".into()],
    };
    append_entry(&dir, &entry).expect("写入日志");
    append_entry(&dir, &entry).expect("追加日志");
    let raw = std::fs::read_to_string(dir.join(LOG_FILE)).expect("读取日志");
    assert_eq!(raw.lines().count(), 2, "两次运行应各占一行");
    assert!(raw.contains("\"requestId\":\"req-1\""));
    assert!(raw.contains("\"code\":\"DSH_MISSING_CREDENTIAL\""));
    assert!(!raw.contains("prompt"), "日志结构里不应有 prompt 字段");
    assert!(!raw.contains("sk-"), "日志里不应出现密钥");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn stderr_summary_redacts_echoed_prompt() {
    let root = Path::new(r"E:\Maltese2\data");
    let prompt = "【关于主人的记忆】他喜欢打羽毛球";
    let stderr = format!("dsh: failed while reading {prompt} from argv");
    let lines = stderr_lines_for(&stderr, root, Some(prompt));
    assert_eq!(lines.len(), 1);
    assert!(
        !lines[0].contains("羽毛球"),
        "prompt 正文不能进日志：{lines:?}"
    );
    assert!(lines[0].contains("<prompt>"));
}

#[test]
fn classifies_known_dsh_failures() {
    assert_eq!(
        classify_failure(Some(1), "dsh: MISSING_CREDENTIAL for deepseek-official"),
        "DSH_MISSING_CREDENTIAL"
    );
    assert_eq!(
        classify_failure(Some(1), "error: session \"abc\" does not exist"),
        "DSH_SESSION_EXPIRED"
    );
    assert_eq!(
        classify_failure(Some(1), "failed to read overlay: ENOENT: no such file"),
        "DSH_PATCH_MISSING"
    );
    assert_eq!(
        classify_failure(Some(1), "EPERM: operation not permitted, open cordis.yml"),
        "DSH_PROFILE_UNWRITABLE"
    );
    assert_eq!(classify_failure(Some(7), "boom"), "DSH_EXIT_7");
    assert_eq!(classify_failure(None, ""), "DSH_UNKNOWN");
}

#[test]
fn migrates_legacy_dsh_command_and_args_without_manual_override() {
    let resolved = std::env::temp_dir().join("maltese-dsh-cli-test.cmd");
    std::fs::write(&resolved, "").expect("写假 CLI");
    let patch = Path::new(r"E:\Maltese2\data\dsh-chat\headless-credentials.yml");

    // 旧配置：裸 dsh.cmd + 无 --patch → 绝对路径 + 显式 patch。
    let mut command = "dsh.cmd".to_string();
    let mut args = vec![
        "--profile".to_string(),
        "headless".to_string(),
        "--json".to_string(),
        "{{prompt}}".to_string(),
    ];
    assert!(apply_dsh_launcher(
        &mut command,
        &mut args,
        &resolved,
        patch
    ));
    assert_eq!(command, resolved.display().to_string());
    assert_eq!(args[0], "--patch");
    assert_eq!(Path::new(&args[1]), patch);
    assert!(args.iter().any(|arg| arg == "--profile"));

    // 用户手动覆盖的绝对路径：command 不动，只补缺失的 --patch。
    let manual = r"D:\tools\my-dsh.cmd".to_string();
    let mut command = manual.clone();
    let mut args = vec!["--profile".to_string(), "headless".to_string()];
    assert!(apply_dsh_launcher(
        &mut command,
        &mut args,
        &resolved,
        patch
    ));
    assert_eq!(command, manual);
    assert_eq!(args[0], "--patch");

    // 已有 --patch 时不重复插入。
    let mut command = "dsh.cmd".to_string();
    let mut args = vec![
        "--patch".to_string(),
        "old.yml".to_string(),
        "--profile".to_string(),
    ];
    assert!(apply_dsh_launcher(
        &mut command,
        &mut args,
        &resolved,
        patch
    ));
    assert_eq!(args.iter().filter(|arg| *arg == "--patch").count(), 1);
    let _ = std::fs::remove_file(&resolved);
}

#[test]
fn selftest_codes_pass_through_for_failure_and_success() {
    // headless 自检：成功只认「退出 0 且有 final 文本」，其余按 DSH_* 码透传。
    assert_eq!(
        headless_status_code(Some(0), "", "{\"type\":\"final\",\"text\":\"在\"}"),
        "DSH_OK"
    );
    assert_eq!(headless_status_code(Some(0), "", ""), "DSH_EMPTY_FINAL");
    assert_eq!(
        headless_status_code(Some(1), "dsh: MISSING_CREDENTIAL", ""),
        "DSH_MISSING_CREDENTIAL"
    );
    assert_eq!(
        headless_status_code(Some(1), "EPERM cordis.yml", ""),
        "DSH_PROFILE_UNWRITABLE"
    );
    let failed = DshSelfTest {
        ok: false,
        version: "0.2.2-rc.5".into(),
        duration_ms: 900,
        code: classify_failure(Some(1), "dsh: MISSING_CREDENTIAL"),
        summary: vec!["--version exit=Some(0)".into()],
    };
    assert_eq!(failed.code, "DSH_MISSING_CREDENTIAL");
    assert!(!failed.ok);
}

/// 实机自检（手动触发，会消耗一次 DSH 模型调用）：
/// `cargo test --lib dsh_diag::tests::real_selftest_probe -- --ignored --nocapture`
#[test]
#[ignore]
fn real_selftest_probe() {
    let result = run_selftest();
    println!(
        "selftest code={} ok={} version={} duration={}ms summary={:?}",
        result.code, result.ok, result.version, result.duration_ms, result.summary
    );
    assert!(!result.code.is_empty());
}
