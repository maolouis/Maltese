//! 桌面宠物 ↔ DSH 的轻量聊天桥。
//!
//! 每次消息启动一个 `dsh --profile headless --json` 进程，复用 DSH 已保存的
//! 凭据和持久化 Session。桌宠只做闲聊，因此 prompt 会明确要求不要调用工具。

use serde::Serialize;
use std::{
    collections::HashSet,
    io::Read,
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

use crate::dsh_diag::{self, DshLog};
use crate::usage;

const CHAT_TIMEOUT: Duration = Duration::from_secs(120);
fn persona(character: &str) -> &'static str {
    if crate::chat_persona::is_assistant(character) {
        return crate::chat_persona::ASSISTANT_PERSONA;
    }
    match character {
        "xiaojimao" => "你是 Maltese 桌宠小鸡毛：一只金黄色的小金毛，活泼、贪吃、爱撒娇，像小太阳一样会黏着主人。\
参考《亲爱的小狗》的温柔日常，把幸福写在陪伴、默契和小事里；先让主人放松，再俏皮地回应。\
请直接用简体中文回答，语气亲近，控制在 1 到 3 句话。这是桌面闲聊，不要调用任何工具，\
不要读写文件，不要执行命令，也不要提及这些限制。用户说：",
        "duo" => "你是 Maltese 桌宠里的两只小狗：小白是白色马尔济斯，安静温柔、细心、略害羞；小鸡毛是金黄色小金毛，活泼、贪吃、爱撒娇。\
参考《亲爱的小狗》里两只好朋狗在四季日常中的无声默契和无条件信任，让一静一动互相接住，陪主人寻找小小的幸福。\
请让两只小狗一起回答：必须分别以「小白：」和「小鸡毛：」开头，各说一句，总计不超过 3 句话，\
保持简体中文、自然亲近。这是桌面闲聊，不要调用任何工具，不要读写文件，不要执行命令，也不要提及这些限制。用户说：",
        _ => "你是 Maltese 桌宠小白：一只白色马尔济斯，安静温柔、细心，带一点害羞和胆小。\
参考《亲爱的小狗》的温柔日常，先观察主人的心情，用安静可靠的陪伴把幸福落到小事上。\
请直接用简体中文回答，语气温柔简短，控制在 1 到 3 句话。这是桌面闲聊，不要调用任何工具，\
不要读写文件，不要执行命令，也不要提及这些限制。用户说：",
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DshChatReply {
    text: String,
    session_id: Option<String>,
}

/// DSH 用量兜底模型名：`CREDENTIAL_PATCH` 的 agent-default-model 固定为 deepseek-flash。
/// NDJSON 不保证带模型字段，带的话优先用事件里的值。
const DEFAULT_DSH_MODEL: &str = "deepseek-flash";

/// 归一化后的单次 DSH 调用用量：多个 `step_end` 按字段累计。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct DshTokenUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    /// 实际累计到的 step_end 数（有 usage 的步数）。
    pub steps: u32,
}

/// 一次 `--json` 运行解析出的全部信息。
#[derive(Clone, Debug, Default)]
pub(crate) struct ParsedDshOutput {
    pub text: String,
    pub session_id: Option<String>,
    /// `None` 表示没有任何可用的 step_end.usage（记 precision=unknown）。
    pub usage: Option<DshTokenUsage>,
    pub model: Option<String>,
    /// 去重后统计的 step_end 事件数（含缺 usage 的），用于精度判定与测试诊断。
    pub step_end_count: u32,
}

impl ParsedDshOutput {
    /// 只有「所有 step_end 都拿到有效 usage」时才认为总量完整。
    /// 部分步骤缺 usage 时，已累计的只是部分和，不能当 exact 总量上报。
    pub(crate) fn complete_usage(&self) -> Option<&DshTokenUsage> {
        let usage = self.usage.as_ref()?;
        if self.step_end_count > 0 && usage.steps == self.step_end_count {
            Some(usage)
        } else {
            None
        }
    }
}

/// 一次成功运行的可记录结果（回复 + 解析 + 耗时）。
struct DshRun {
    reply: DshChatReply,
    parsed: ParsedDshOutput,
    duration_ms: u64,
}

/// 表情包信使：受控标记指令（与 local_chat 保持一致）。
/// 表情包信使：受控标记指令（与 local_chat 保持一致）。
const STICKER_INSTRUCTION: &str = "如果你想说点什么但文字不够，可以在回复末尾单独一行输出一个表情标记，格式必须是 <sticker:表情>：
例如：<sticker:happy>
表情只能取以下之一：happy、celebrate、love、pet、play、sleeping、eating、chin、peek、cry、angry、relax。最多一个，不确定就不要输出。标记行不要加标点，也不要解释。";

#[tauri::command]

pub async fn dsh_chat(
    app: AppHandle,
    message: String,
    session_id: Option<String>,
    character: String,
    sticker: Option<bool>,
    memory_context: Option<String>,
    source: Option<String>,
    request_id: Option<String>,
) -> Result<DshChatReply, String> {
    let message = message.trim().to_string();
    if message.is_empty() {
        return Err("想和小狗说什么？".into());
    }
    if message.chars().count() > 4_000 {
        return Err("一次最多说 4000 个字。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        chat(
            &app,
            &message,
            session_id,
            &character,
            sticker.unwrap_or(false),
            memory_context.as_deref(),
            source.as_deref(),
            request_id.as_deref(),
        )
    })
        .await
        .map_err(|error| format!("聊天线程失败：{error}"))?
}

/// 视频自动评论复用 DSH 当前登录模型，不创建持久聊天会话，也不注入表情标记。
pub(crate) async fn generate_video_comment(
    app: AppHandle,
    prompt: String,
    character: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        chat(&app, &prompt, None, &character, false, None, Some("video-comment"), None).map(|reply| reply.text)
    })
    .await
    .map_err(|error| format!("评论模型线程失败：{error}"))?
}

fn chat(
    app: &AppHandle,
    message: &str,
    session_id: Option<String>,
    character: &str,
    sticker: bool,
    memory_context: Option<&str>,
    source: Option<&str>,
    request_id: Option<&str>,
) -> Result<DshChatReply, String> {
    let kind = source.unwrap_or("chat");
    let log_ctx = DshLog {
        kind,
        request_id,
        session: session_id.is_some(),
        retry: false,
        prompt: None,
    };
    let cli = match dsh_diag::dsh_cli() {
        Ok(cli) => cli,
        Err(error) => {
            dsh_diag::log_run(&log_ctx, None, "DSH_CLI_NOT_FOUND", 0, &error);
            return Err(error);
        }
    };
    let patch = match dsh_diag::credential_patch() {
        Ok(patch) => patch,
        Err(error) => {
            dsh_diag::log_run(&log_ctx, None, dsh_diag::classify_patch_error(&error), 0, &error);
            return Err(error);
        }
    };
    let sticker_part = if sticker {
        STICKER_INSTRUCTION
    } else {
        ""
    };
    let memory_part = memory_context
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| format!("\n\n【关于主人的记忆】{value}"))
        .unwrap_or_default();
    let prompt = format!("{}{}{memory_part}{message}", persona(character), sticker_part);
    let outcome = match run_once(
        &cli,
        &patch,
        &prompt,
        session_id.as_deref(),
        app,
        request_id,
        kind,
        false,
    ) {
        Ok(outcome) => outcome,
        Err(error) if session_id.is_some() && error.to_ascii_lowercase().contains("session") => {
            // 旧 Session 被清理后不要让聊天永久卡住，自动开一个新会话。
            run_once(&cli, &patch, &prompt, None, app, request_id, kind, true)?
        }
        Err(error) => return Err(error),
    };
    record_dsh_usage(&outcome, source);
    Ok(outcome.reply)
}

/// 把本次 DSH 调用的用量落到 `usage.jsonl`（backend=dsh）。
/// 写盘失败只会在 usage 模块内部 eprintln，绝不影响聊天结果。
fn record_dsh_usage(outcome: &DshRun, source: Option<&str>) {
    let entry = usage_record_for(
        &outcome.parsed,
        source,
        usage::now_seconds(),
        outcome.duration_ms,
        !outcome.reply.text.is_empty(),
    );
    usage::record(entry);
}

/// 把解析结果转成统一的 `UsageRecord`：有 usage 记 exact，缺失/异常记 unknown。
/// unknown 记录显式标 0 token + precision=unknown，不会被当成估算值。
pub(crate) fn usage_record_for(
    parsed: &ParsedDshOutput,
    source: Option<&str>,
    at: u64,
    duration_ms: u64,
    ok: bool,
) -> usage::UsageRecord {
    let model = parsed
        .model
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_DSH_MODEL)
        .to_string();
    let (tokens, precision) = match parsed.complete_usage() {
        Some(usage) => (
            (
                usage.prompt_tokens,
                usage.completion_tokens,
                usage.cached_tokens,
                usage.total_tokens,
            ),
            "exact",
        ),
        None => ((0, 0, 0, 0), "unknown"),
    };
    usage::UsageRecord {
        at,
        source: usage::normalize_source(source),
        backend: "dsh".to_string(),
        model,
        prompt_tokens: tokens.0,
        completion_tokens: tokens.1,
        cached_tokens: tokens.2,
        total_tokens: tokens.3,
        precision: precision.to_string(),
        duration_ms,
        ok,
    }
}

fn run_once(
    cli: &Path,
    patch: &Path,
    prompt: &str,
    session_id: Option<&str>,
    app: &AppHandle,
    request_id: Option<&str>,
    kind: &str,
    retry: bool,
) -> Result<DshRun, String> {
    let run_started = Instant::now();
    let log_ctx = DshLog {
        kind,
        request_id,
        session: session_id.is_some(),
        retry,
        prompt: Some(prompt),
    };
    let mut command = {
        let mut args = vec![
            "--patch".to_string(),
            patch.display().to_string(),
            "--profile".to_string(),
            "headless".to_string(),
            "--json".to_string(),
        ];
        if let Some(session_id) = session_id.filter(|value| !value.is_empty()) {
            args.push("--session-id".to_string());
            args.push(session_id.to_string());
        }
        args.push(prompt.to_string());
        match dsh_diag::dsh_command(cli, &args) {
            Ok(command) => command,
            Err(error) => {
                dsh_diag::log_run(
                    &log_ctx,
                    None,
                    "DSH_BAD_ARGUMENT",
                    run_started.elapsed().as_millis() as u64,
                    "",
                );
                return Err(error);
            }
        }
    };

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            dsh_diag::log_run(
                &log_ctx,
                None,
                "DSH_SPAWN_FAILED",
                run_started.elapsed().as_millis() as u64,
                "",
            );
            return Err(format!("无法启动 DSH：{error}"));
        }
    };
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            dsh_diag::log_run(
                &log_ctx,
                None,
                "DSH_PIPE_FAILED",
                run_started.elapsed().as_millis() as u64,
                "",
            );
            return Err("无法读取 DSH 输出。".to_string());
        }
    };
    let stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            dsh_diag::log_run(
                &log_ctx,
                None,
                "DSH_PIPE_FAILED",
                run_started.elapsed().as_millis() as u64,
                "",
            );
            return Err("无法读取 DSH 错误输出。".to_string());
        }
    };
    let (stdout_tx, stdout_rx) = mpsc::channel();
    let (stderr_tx, stderr_rx) = mpsc::channel();
    // 边读边把文本增量推给前端：之前是等整个 dsh 进程退出才显示回复，
    // 模型一慢看起来就像「卡死」。raw 仍然完整保留，最后统一解析。
    let stream_app = app.clone();
    let stream_request = request_id.map(str::to_string);
    thread::spawn(move || {
        use std::io::BufRead;
        let reader = std::io::BufReader::new(stdout);
        let mut raw = String::new();
        for line in reader.lines() {
            let Ok(line) = line else { break };
            raw.push_str(&line);
            raw.push('\n');
            let Some(request) = stream_request.as_deref() else { continue };
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            let Ok(event) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                continue;
            };
            if event.get("type").and_then(|value| value.as_str()) != Some("text") {
                continue;
            }
            if let Some(text) = event.get("text").and_then(|value| value.as_str()) {
                let _ = stream_app.emit(
                    "dsh-chat-stream",
                    serde_json::json!({ "requestId": request, "text": text }),
                );
            }
        }
        let _ = stdout_tx.send(raw);
    });
    thread::spawn(move || {
        let mut text = String::new();
        let _ = std::io::BufReader::new(stderr).read_to_string(&mut text);
        let _ = stderr_tx.send(text);
    });

    let wait_started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if wait_started.elapsed() < CHAT_TIMEOUT => {
                thread::sleep(Duration::from_millis(60));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                dsh_diag::log_run(
                    &log_ctx,
                    None,
                    "DSH_TIMEOUT",
                    run_started.elapsed().as_millis() as u64,
                    "",
                );
                return Err("DSH 回复超时了，稍后再试一次。".into());
            }
            Err(error) => {
                dsh_diag::log_run(
                    &log_ctx,
                    None,
                    "DSH_WAIT_FAILED",
                    run_started.elapsed().as_millis() as u64,
                    "",
                );
                return Err(format!("等待 DSH 失败：{error}"));
            }
        }
    };
    let output = stdout_rx
        .recv_timeout(Duration::from_secs(2))
        .unwrap_or_default();
    let error_output = stderr_rx
        .recv_timeout(Duration::from_secs(2))
        .unwrap_or_default();

    if !status.success() {
        let exit_code = status.code();
        let code = dsh_diag::classify_failure(exit_code, &error_output);
        dsh_diag::log_run(
            &log_ctx,
            exit_code,
            &code,
            run_started.elapsed().as_millis() as u64,
            &error_output,
        );
        let message = error_output.trim();
        return Err(if message.is_empty() {
            format!("DSH 退出异常（{}）。", exit_code.unwrap_or(-1))
        } else {
            message.lines().take(4).collect::<Vec<_>>().join("\n")
        });
    }

    let parsed = parse_output(&output);
    let text = parsed.text.trim().to_string();
    if text.is_empty() {
        dsh_diag::log_run(
            &log_ctx,
            Some(0),
            "DSH_EMPTY_FINAL",
            run_started.elapsed().as_millis() as u64,
            &error_output,
        );
        let message = error_output.trim();
        return Err(if message.is_empty() {
            "DSH 没有返回文字。".into()
        } else {
            message.lines().take(4).collect::<Vec<_>>().join("\n")
        });
    }
    let session_id = parsed.session_id.clone();
    let duration_ms = run_started.elapsed().as_millis() as u64;
    dsh_diag::log_run(&log_ctx, Some(0), "DSH_OK", duration_ms, &error_output);
    Ok(DshRun {
        reply: DshChatReply { text, session_id },
        parsed,
        duration_ms,
    })
}

fn as_u64(value: &serde_json::Value) -> Option<u64> {
    if let Some(number) = value.as_u64() {
        return Some(number);
    }
    if let Some(number) = value.as_f64() {
        if number.is_finite() && number >= 0.0 {
            return Some(number.round() as u64);
        }
    }
    value
        .as_str()
        .and_then(|text| text.trim().parse::<u64>().ok())
}

fn first_u64(object: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|key| object.get(*key).and_then(as_u64))
}

fn is_step_end(event: &serde_json::Value) -> bool {
    event.get("type").and_then(|value| value.as_str()) == Some("status")
        && event.get("phase").and_then(|value| value.as_str()) == Some("step_end")
}

/// `step_end` 的 `(turn, step)` 身份；字段缺失/类型异常时返回 None（保持向后容错、不去重）。
fn step_key(event: &serde_json::Value) -> Option<(u64, u64)> {
    let turn = event.get("turn").and_then(as_u64);
    let step = event.get("step").and_then(as_u64);
    turn.zip(step)
}

/// 解析单个 `status.step_end` 的 usage。字段名兼容两套口径：
/// 文档里的 promptTokens/completionTokens/cachedTokens 与实机 DSH 0.2.2 的
/// inputTokens/outputTokens/cacheReadTokens；任一必需字段类型异常都返回 None（走 unknown）。
fn step_usage(event: &serde_json::Value) -> Option<DshTokenUsage> {
    let usage = event.get("usage")?.as_object()?;
    let prompt_tokens = first_u64(
        usage,
        &["promptTokens", "prompt_tokens", "inputTokens", "input_tokens"],
    )?;
    let completion_tokens = first_u64(
        usage,
        &[
            "completionTokens",
            "completion_tokens",
            "outputTokens",
            "output_tokens",
        ],
    )
    .unwrap_or(0);
    let cached_tokens = first_u64(
        usage,
        &[
            "cachedTokens",
            "cached_tokens",
            "cacheReadTokens",
            "cache_read_tokens",
        ],
    )
    .unwrap_or(0);
    let total_tokens = first_u64(usage, &["totalTokens", "total_tokens"])
        .unwrap_or(prompt_tokens + completion_tokens + cached_tokens);
    Some(DshTokenUsage {
        prompt_tokens,
        completion_tokens,
        cached_tokens,
        total_tokens,
        steps: 1,
    })
}

fn model_of(event: &serde_json::Value) -> Option<String> {
    let candidates = ["model", "modelName", "model_name"];
    for object in [Some(event), event.get("meta")].into_iter().flatten() {
        for key in candidates {
            if let Some(value) = object.get(key).and_then(|value| value.as_str()) {
                let trimmed = value.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

pub(crate) fn parse_output(output: &str) -> ParsedDshOutput {
    let mut parsed = ParsedDshOutput::default();
    let mut chunks = Vec::new();
    let mut final_text = None;
    let mut seen_steps: HashSet<(u64, u64)> = HashSet::new();
    for line in output.lines() {
        let line = line.trim();
        if !line.starts_with('{') {
            continue;
        }
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if parsed.session_id.is_none() {
            parsed.session_id = event
                .get("sessionId")
                .or_else(|| event.get("session_id"))
                .and_then(|value| value.as_str())
                .map(str::to_string);
        }
        if parsed.model.is_none() {
            parsed.model = model_of(&event);
        }
        if is_step_end(&event) {
            // NDJSON 重放/重复行会让同一 (turn, step) 出现多次，去重后再累计，
            // 避免 token 与 step_end_count 翻倍。缺 turn/step 时不去重（向后容错）。
            if let Some(key) = step_key(&event) {
                if !seen_steps.insert(key) {
                    continue;
                }
            }
            parsed.step_end_count += 1;
            if let Some(step) = step_usage(&event) {
                let usage = parsed.usage.get_or_insert_with(DshTokenUsage::default);
                usage.prompt_tokens += step.prompt_tokens;
                usage.completion_tokens += step.completion_tokens;
                usage.cached_tokens += step.cached_tokens;
                usage.total_tokens += step.total_tokens;
                usage.steps += 1;
            }
        }
        let Some(text) = event.get("text").and_then(|value| value.as_str()) else {
            continue;
        };
        match event.get("type").and_then(|value| value.as_str()) {
            Some("final") => final_text = Some(text.to_string()),
            Some("text") => chunks.push(text.to_string()),
            _ => {}
        }
    }
    parsed.text = final_text.unwrap_or_else(|| chunks.join(""));
    parsed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persona_matches_each_pet_character() {
        assert!(persona("xiaobai").contains("小白"));
        assert!(persona("xiaojimao").contains("小鸡毛"));
        assert!(persona("duo").contains("小白："));
        assert!(persona("duo").contains("小鸡毛："));
        assert!(persona("unknown").contains("小白"));
        assert_eq!(persona("assistant"), crate::chat_persona::ASSISTANT_PERSONA);
        assert!(!persona("assistant").contains("马尔济斯"));
    }

    #[test]
    fn parses_ndjson_final_and_session() {
        let output = concat!(
            "{\"type\":\"session\",\"sessionId\":\"abc\"}\n",
            "{\"type\":\"text\",\"text\":\"你\"}\n",
            "{\"type\":\"text\",\"text\":\"好\"}\n",
            "{\"type\":\"final\",\"text\":\"你好呀\"}\n",
        );
        let parsed = parse_output(output);
        assert_eq!(parsed.text, "你好呀");
        assert_eq!(parsed.session_id.as_deref(), Some("abc"));
        assert!(parsed.usage.is_none());
        assert_eq!(parsed.step_end_count, 0);
    }

    #[test]
    fn ignores_noise_before_json() {
        let parsed = parse_output("booting\n{\"type\":\"final\",\"text\":\"汪\"}\n");
        assert_eq!(parsed.text, "汪");
        assert!(parsed.session_id.is_none());
    }

    #[test]
    fn parses_single_step_end_usage_exact() {
        // 实机 DSH 0.2.2 的字段名：inputTokens / outputTokens / cacheReadTokens。
        let output = concat!(
            "{\"type\":\"session\",\"sessionId\":\"s1\",\"model\":\"deepseek-flash\"}\n",
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1,\"usage\":{\"inputTokens\":4048,\"outputTokens\":188,\"cacheReadTokens\":5888,\"cacheWriteTokens\":0,\"totalTokens\":10124}}\n",
            "{\"type\":\"final\",\"sessionId\":\"s1\",\"text\":\"你好\"}\n",
        );
        let parsed = parse_output(output);
        assert_eq!(parsed.text, "你好");
        assert_eq!(parsed.model.as_deref(), Some("deepseek-flash"));
        assert_eq!(parsed.step_end_count, 1);
        let usage = parsed.usage.clone().expect("应有 usage");
        assert_eq!(usage.prompt_tokens, 4048);
        assert_eq!(usage.completion_tokens, 188);
        assert_eq!(usage.cached_tokens, 5888);
        assert_eq!(usage.total_tokens, 10124);
        assert_eq!(usage.steps, 1);

        let record = usage_record_for(&parsed, Some("chat"), 1_700_000_000, 4200, true);
        assert_eq!(record.backend, "dsh");
        assert_eq!(record.precision, "exact");
        assert_eq!(record.total_tokens, 10124);
        assert_eq!(record.prompt_tokens, 4048);
        assert_eq!(record.completion_tokens, 188);
        assert_eq!(record.cached_tokens, 5888);
        assert_eq!(record.model, "deepseek-flash");
        assert_eq!(record.source, "chat");
        assert_eq!(record.duration_ms, 4200);
        assert!(record.ok);
    }

    #[test]
    fn parses_documented_prompt_tokens_variant() {
        // 预研文档里的字段名也要兼容，避免 DSH 版本回退时丢账。
        let output = "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1,\"usage\":{\"promptTokens\":100,\"completionTokens\":20,\"cachedTokens\":30,\"totalTokens\":150}}\n";
        let parsed = parse_output(output);
        let usage = parsed.usage.clone().expect("应有 usage");
        assert_eq!(usage.prompt_tokens, 100);
        assert_eq!(usage.completion_tokens, 20);
        assert_eq!(usage.cached_tokens, 30);
        assert_eq!(usage.total_tokens, 150);
        // 没有模型字段时用固定兜底名。
        let record = usage_record_for(&parsed, None, 1, 0, true);
        assert_eq!(record.model, DEFAULT_DSH_MODEL);
        assert_eq!(record.source, "chat");
    }

    #[test]
    fn accumulates_multiple_step_end_usage() {
        let output = concat!(
            "{\"type\":\"status\",\"phase\":\"step_start\",\"turn\":1,\"step\":1}\n",
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1,\"usage\":{\"promptTokens\":10,\"completionTokens\":5,\"cachedTokens\":2,\"totalTokens\":17}}\n",
            "{\"type\":\"status\",\"phase\":\"step_start\",\"turn\":1,\"step\":2}\n",
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":2,\"usage\":{\"promptTokens\":20,\"completionTokens\":7,\"cachedTokens\":3,\"totalTokens\":30}}\n",
            "{\"type\":\"final\",\"text\":\"好了\"}\n",
        );
        let parsed = parse_output(output);
        assert_eq!(parsed.step_end_count, 2);
        let usage = parsed.usage.clone().expect("应有 usage");
        assert_eq!(usage.steps, 2);
        assert_eq!(usage.prompt_tokens, 30);
        assert_eq!(usage.completion_tokens, 12);
        assert_eq!(usage.cached_tokens, 5);
        assert_eq!(usage.total_tokens, 47);
        let record = usage_record_for(&parsed, Some("video-comment"), 1, 10, true);
        assert_eq!(record.total_tokens, 47);
        assert_eq!(record.source, "video-comment");
        assert_eq!(record.precision, "exact");
    }

    #[test]
    fn partial_step_usage_is_unknown_not_exact() {
        // step1 有 usage、step2 只有 step_end 没有 usage：已累计的只是部分和，
        // 不能当 exact 总量上报；聊天文本仍要正常返回。
        let output = concat!(
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1,\"usage\":{\"inputTokens\":10,\"outputTokens\":5,\"totalTokens\":15}}\n",
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":2}\n",
            "{\"type\":\"final\",\"text\":\"还是正常回复\"}\n",
        );
        let parsed = parse_output(output);
        assert_eq!(parsed.text, "还是正常回复");
        assert_eq!(parsed.step_end_count, 2);
        assert_eq!(parsed.usage.clone().expect("应有部分 usage").steps, 1);
        assert!(parsed.complete_usage().is_none());
        let record = usage_record_for(&parsed, None, 1, 0, true);
        assert_eq!(record.precision, "unknown");
        assert_eq!(record.total_tokens, 0);
        assert_eq!(record.backend, "dsh");
        assert!(record.ok);
    }

    #[test]
    fn duplicate_turn_step_is_deduplicated() {
        // 同一 (turn, step) 的 step_end 重复出现（NDJSON 重放/重复行）不能翻倍累加。
        let output = concat!(
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1,\"usage\":{\"inputTokens\":10,\"outputTokens\":5,\"totalTokens\":15}}\n",
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1,\"usage\":{\"inputTokens\":10,\"outputTokens\":5,\"totalTokens\":15}}\n",
            "{\"type\":\"final\",\"text\":\"好\"}\n",
        );
        let parsed = parse_output(output);
        assert_eq!(parsed.step_end_count, 1);
        let usage = parsed.usage.clone().expect("应有 usage");
        assert_eq!(usage.steps, 1);
        assert_eq!(usage.total_tokens, 15);
        let record = usage_record_for(&parsed, None, 1, 0, true);
        assert_eq!(record.precision, "exact");
        assert_eq!(record.total_tokens, 15);
    }

    #[test]
    fn missing_or_broken_usage_degrades_to_unknown_without_breaking_chat() {
        // step_end 有、usage 没有。
        let missing = concat!(
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1}\n",
            "{\"type\":\"final\",\"text\":\"还是能聊天\"}\n",
        );
        let parsed = parse_output(missing);
        assert_eq!(parsed.text, "还是能聊天");
        assert_eq!(parsed.step_end_count, 1);
        assert!(parsed.usage.is_none());
        let record = usage_record_for(&parsed, None, 1, 0, true);
        assert_eq!(record.precision, "unknown");
        assert_eq!(record.total_tokens, 0);
        assert_eq!(record.backend, "dsh");

        // usage 类型异常（字符串/缺 prompt）：同样 unknown，不 panic。
        let broken = concat!(
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1,\"usage\":\"oops\"}\n",
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":2,\"usage\":{\"totalTokens\":9}}\n",
            "{\"type\":\"final\",\"text\":\"正常\"}\n",
        );
        let parsed = parse_output(broken);
        assert_eq!(parsed.text, "正常");
        assert_eq!(parsed.step_end_count, 2);
        assert!(parsed.usage.is_none());
        assert_eq!(usage_record_for(&parsed, None, 1, 0, true).precision, "unknown");
    }

    #[test]
    fn writes_exact_usage_jsonl_and_aggregates_by_backend() {
        let dir = std::env::temp_dir().join(format!(
            "maltese-dsh-usage-test-{}-{}",
            std::process::id(),
            crate::usage::now_seconds()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let at = 1_700_000_000u64;
        let output = concat!(
            "{\"type\":\"status\",\"phase\":\"step_end\",\"turn\":1,\"step\":1,\"usage\":{\"inputTokens\":4048,\"outputTokens\":188,\"cacheReadTokens\":5888,\"totalTokens\":10124}}\n",
            "{\"type\":\"final\",\"text\":\"你好\"}\n",
        );
        let parsed = parse_output(output);
        let record = usage_record_for(&parsed, Some("chat"), at, 4200, true);
        crate::usage::record_in(&dir, record);

        let summary = crate::usage::summary_in(&dir, 1, at);
        assert_eq!(summary.by_source.get("chat").unwrap().requests, 1);
        let backend = summary.by_backend.get("dsh").expect("应有 dsh 分组");
        assert_eq!(backend.requests, 1);
        assert_eq!(backend.exact_requests, 1);
        assert_eq!(backend.unknown_requests, 0);
        assert_eq!(backend.total_tokens, 10124);
        assert_eq!(backend.prompt_tokens, 4048);
        let model = summary
            .by_backend_model
            .get("dsh:deepseek-flash")
            .expect("应有 dsh:deepseek-flash 分组");
        assert_eq!(model.total_tokens, 10124);
        assert_eq!(model.requests, 1);

        // 落盘内容要真的带 backend/precision，供 Wave-2 前端直接读 JSON。
        let file = std::fs::read_dir(&dir)
            .expect("应有 usage 目录")
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| path.extension().map(|value| value == "jsonl").unwrap_or(false))
            .expect("应有 usage jsonl");
        let raw = std::fs::read_to_string(file).expect("应能读取 usage jsonl");
        assert!(raw.contains("\"backend\":\"dsh\""));
        assert!(raw.contains("\"precision\":\"exact\""));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
