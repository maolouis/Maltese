//! T-19-S2：DSH 唯一启动器。桌宠聊天、Agent Hub、自检都调用这里的
//! `dsh_command`；`.cmd` 优先解析 shim 直接启动真实程序，回退 cmd.exe 时
//! 统一做元字符校验，避免三套入口行为分叉。

use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use crate::dsh_redact::replace_ci;
/// 所有 DSH 调用（桌宠聊天、Agent Hub、自检）唯一的启动入口。
/// `.cmd/.bat` 优先解析 shim 直接拉起真实程序（DSH 的 Electron），避免 `cmd.exe`
/// 二次解析引号和元字符；解析不了才回退 `cmd.exe /C`，两种走 shell 的路径都做同一套
/// 元字符校验。`.ps1` 同理走 `powershell -File`，其余直接启动。
pub(crate) fn dsh_command(cli: &Path, args: &[String]) -> Result<Command, String> {
    let extension = cli
        .extension()
        .map(|value| value.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let mut command = if extension == "cmd" || extension == "bat" {
        match parse_batch_shim(cli) {
            Some(launcher) => {
                let mut command = base_command(&launcher.program);
                for arg in launcher.args {
                    command.arg(arg);
                }
                for (key, value) in launcher.env {
                    command.env(key, value);
                }
                command
            }
            None => {
                validate_dsh_args(args)?;
                let mut command = base_command(&comspec());
                command.arg("/C").arg(cli);
                command
            }
        }
    } else if extension == "ps1" {
        validate_dsh_args(args)?;
        let mut command = base_command(&powershell_exe());
        command
            .arg("-NoProfile")
            .arg("-ExecutionPolicy")
            .arg("Bypass")
            .arg("-File")
            .arg(cli);
        command
    } else {
        base_command(cli)
    };
    for arg in args {
        command.arg(arg);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(command)
}

const SHELL_METACHARS: &[char] = &[
    '&', '|', '<', '>', '^', '%', '!', '"', '\'', ';', '`', '\r', '\n', '$',
];

fn validate_dsh_args(args: &[String]) -> Result<(), String> {
    for arg in args {
        if arg.chars().any(|ch| SHELL_METACHARS.contains(&ch)) {
            return Err(
                "这段内容包含 shell 元字符（& | < > ^ % ! 引号等），为安全起见已拒绝；\
请换一种说法，或把 DSH CLI 换成真正的 .exe（不经过 cmd.exe）。"
                    .into(),
            );
        }
    }
    Ok(())
}

pub(crate) struct BatchLauncher {
    pub(crate) program: PathBuf,
    pub(crate) args: Vec<String>,
    pub(crate) env: Vec<(String, String)>,
}

/// 解析 `dsh.cmd` 这类转发 shim：读取 `set "K=V"`，再从以 `%*` 结尾的启动行
/// 拆出真实 exe 与前置参数。解析不出就返回 None，交给 cmd.exe 兜底。
pub(crate) fn parse_batch_shim(shim: &Path) -> Option<BatchLauncher> {
    let text = std::fs::read_to_string(shim).ok()?;
    if text.len() > 64 * 1024 {
        return None;
    }
    let dir = shim.parent()?;
    let mut env = Vec::new();
    for raw in text.lines() {
        let trimmed = raw.trim();
        let Some(rest) = trimmed.strip_prefix("set ") else {
            continue;
        };
        let rest = rest.trim();
        let inner = rest
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'));
        if let Some((key, value)) = inner.and_then(|value| value.split_once('=')) {
            if !key.trim().is_empty() {
                env.push((key.trim().to_string(), value.to_string()));
            }
        }
    }
    for raw in text.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('@') || trimmed.starts_with(':') {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("set ") || lower.starts_with("rem ") || lower.starts_with("exit ") {
            continue;
        }
        if !trimmed.ends_with("%*") {
            continue;
        }
        let prefix = trimmed[..trimmed.len() - 2].trim_end();
        let tokens = split_windows_args(prefix, dir);
        let Some(program) = tokens.first() else {
            continue;
        };
        let program = PathBuf::from(program);
        if program.is_file() {
            return Some(BatchLauncher {
                program,
                args: tokens.into_iter().skip(1).collect(),
                env,
            });
        }
    }
    None
}

fn split_windows_args(text: &str, dir: &Path) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut token = String::new();
    let mut quoted = false;
    for ch in text.chars() {
        if ch == '"' {
            quoted = !quoted;
            continue;
        }
        if ch.is_whitespace() && !quoted {
            if !token.is_empty() {
                tokens.push(expand_shim_token(&token, dir));
                token.clear();
            }
            continue;
        }
        token.push(ch);
    }
    if !token.is_empty() {
        tokens.push(expand_shim_token(&token, dir));
    }
    tokens
}

fn expand_shim_token(token: &str, dir: &Path) -> String {
    let mut dir = dir.display().to_string();
    // `%~dp0` 自带结尾反斜杠；测试/临时目录的 display 不一定有，补上再拼。
    if !dir.ends_with('\\') && !dir.ends_with('/') {
        dir.push('\\');
    }
    let expanded = replace_ci(token, "%~dp0", &dir);
    replace_ci(&expanded, "%dp0%", &dir)
}

fn base_command(program: &Path) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command
}

fn comspec() -> PathBuf {
    std::env::var_os("COMSPEC")
        .map(PathBuf::from)
        .filter(|path| path.is_file())
        .unwrap_or_else(|| PathBuf::from("cmd.exe"))
}

fn powershell_exe() -> PathBuf {
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let candidate = system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    if candidate.is_file() {
        candidate
    } else {
        PathBuf::from("powershell.exe")
    }
}
