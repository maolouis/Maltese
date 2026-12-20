import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

const acp = read("src-tauri/src/doubao_acp.rs");
const perm = read("src-tauri/src/doubao_permission.rs");
const chat =
  read("src-tauri/src/doubao_chat.rs") +
  "\n" +
  read("src-tauri/src/doubao_chat/run.rs") +
  "\n" +
  read("src-tauri/src/doubao_chat/recovery.rs") +
  "\n" +
  read("src-tauri/src/doubao_chat/process.rs");
const cargo = read("src-tauri/Cargo.toml");

test("ACP 权限发现：无 flag 启动、default 优先、auto 单次回退、bypass 永不使用", () => {
  assert.match(acp, /pub fn spawn\(\s*cli: &Path,\s*workspace: &Path,\s*startup: Option<PermissionStartup>,?\s*\)/);
  assert.match(acp, /if let Some\(mode\) = startup \{/);
  assert.match(acp, /command\.arg\("--permission-mode"\)\.arg\(mode\.flag\(\)\)/);
  assert.doesNotMatch(acp, /arg\("-y"\)|arg\("\-\-dangerously/);
  assert.match(perm, /Self::Default\s*=>\s*"default"/);
  assert.match(perm, /Self::Auto\s*=>\s*"auto"/);
  assert.match(perm, /pub fn permission_action/);
  assert.match(perm, /RejectBypass/);
  assert.match(perm, /当前已是 default/);
  assert.match(perm, /没有 default、只有 auto/);
});

test("session/new / load 参数精确且不注入 mode", () => {
  assert.match(chat, /json!\(\{ "cwd": workspace, "mcpServers": \[\] \}\)/);
  assert.match(
    chat,
    /json!\(\{ "sessionId": session, "cwd": workspace, "mcpServers": \[\] \}\)/,
  );
  assert.match(chat, /"session\/set_mode"/);
  assert.match(chat, /json!\(\{ "sessionId": session_id, "modeId": mode_id \}\)/);
  assert.doesNotMatch(chat, /"session\/new",\s*json!\(\{\s*"cwd": workspace,\s*"mcpServers": \[\],\s*"mode"/);
});

test("权限重启硬上限 1 次，auto 风险提示/服务冲突引导已接好", () => {
  assert.match(chat, /let mut retried = false;/);
  assert.match(chat, /if !retried/);
  assert.match(chat, /权限模式重启已达到 1 次硬上限/);
  assert.match(chat, /PermissionStartup::Auto/);
  assert.match(chat, /PermissionStartup::Default/);
  assert.match(chat, /AUTO_PERMISSION_NOTICE/);
  assert.match(chat, /permission_mode: Some\(self\.permission_mode\.as_str\(\)\.to_string\(\)\)/);
  assert.match(acp, /请先退出所有豆包 CLI 进程/);
});

test("工具拦截 200ms + 高危 0ms + 三段 PromptWatch 常量", () => {
  assert.match(chat, /TOOL_CANCEL_GRACE: Duration = Duration::from_millis\(200\)/);
  assert.match(chat, /immediate_denial\(\)/);
  assert.match(chat, /Duration::ZERO/);
  assert.match(acp, /notify\("session\/cancel", json!\(\{ "sessionId": session \}\)\)/);
  assert.match(chat, /CHAT_TOOL_IDLE_TIMEOUT: Duration = Duration::from_secs\(120\)/);
  assert.match(chat, /post_content_idle: CHAT_POST_CONTENT_IDLE/);
  assert.match(chat, /post_content_idle_open: CHAT_POST_CONTENT_IDLE_OPEN/);
  assert.match(acp, /PromptTimeout::SoftDone/);
  assert.match(acp, /tool_in_flight/);
  assert.match(acp, /ToolFinished/);
  assert.match(chat, /SECURITY_PARTIAL_NOTICE/);
  assert.match(chat, /SOFT_DONE_NOTICE/);
});

test("P0-1 单进程收尾：不绑 Job Object、不按进程树杀、不误杀共享守护进程", () => {
  // 2.0.11 起 ACP 不再绑定 Job Object：KILL_ON_JOB_CLOSE 会被子进程继承，
  // 句柄一关就连带杀掉 CLI 全机共享的 `doubao.exe --type=service`。
  // T-58 uses a Job for its isolated experimental browser, never for ACP.
  assert.match(cargo, /Win32_System_JobObjects/);
  const computerUse = readdirSync(new URL('../src-tauri/src/computer_use/', import.meta.url))
    .filter(name => name.endsWith('.rs'))
    .map(name => read(`src-tauri/src/computer_use/${name}`)).join('\n') + read('src-tauri/src/computer_use.rs');
  assert.doesNotMatch(computerUse, /\b(?:SendInput|SetWindowsHookEx[AW]?|SetForegroundWindow|BringWindowToTop|SetFocus)\s*\(/);
  assert.doesNotMatch(acp, /CreateJobObjectW/, "不得再创建 Job Object");
  assert.doesNotMatch(acp, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/, "不得再设置 kill-on-close");
  assert.doesNotMatch(acp, /AssignProcessToJobObject/, "不得再把子进程塞进 Job");
  assert.doesNotMatch(acp, /TerminateJobObject/, "不得再用 TerminateJobObject 强杀");
  assert.doesNotMatch(acp, /attach_kill_on_close_job/, "旧的 Job 绑定函数必须移除");
  assert.doesNotMatch(acp, /fn job_attached/, "旧的 job_attached 探针必须移除");
  // Drop 仍然要有兜底，但只针对直接子进程。
  assert.match(acp, /impl Drop for AcpClient/);
  assert.match(acp, /fn taskkill_child\(child: &mut Child, pid: u32\)/);
  assert.match(acp, /taskkill_child\(&mut self\.child, pid\)/);
  // `/T` 只能出现在解释性注释里，绝不能作为参数出现。
  assert.doesNotMatch(acp, /"\/T"/, "taskkill 不得再带 /T");
  assert.doesNotMatch(chat, /"\/T"/, "taskkill 不得再带 /T");
});

test("P0-1 kill_child_process 只杀直接子进程且锁定 System32 无黑窗", () => {
  assert.match(chat, /pub\(crate\) fn kill_child_process\(child: &mut Child, pid: u32\)/);
  // 实现只有一份（acp），chat 侧只做委托，不能再长出第二套 taskkill 参数。
  assert.match(chat, /crate::doubao_acp::taskkill_child\(child, pid\)/);
  assert.match(acp, /pub\(crate\) fn taskkill_child\(child: &mut Child, pid: u32\)/);
  assert.match(acp, /\.args\(\["\/F", "\/PID", &pid\.to_string\(\)\]\)/);
  // 共享服务是 CLI 的，不该由桌宠按重启/超时/取消去回收。
  assert.match(chat, /--type=service/);
  assert.match(acp, /System32/);
  assert.match(acp, /taskkill\.exe/);
  assert.match(acp, /creation_flags\(0x0800_0000\)/);
  assert.match(acp, /system_root\.join\("System32"\)\.join\("taskkill\.exe"\)/);
  assert.match(acp, /let mut command = Command::new\(program\);/);
  assert.match(
    acp,
    /matches!\(self\.child\.try_wait\(\), Ok\(Some\(_\)\)\)/,
    "子进程已退出时跳过多余 taskkill",
  );
  assert.match(acp, /\.stdin\(Stdio::null\(\)\)/);
  // run.rs 的 kill 只调单进程收尾，不再额外 Job 强杀。
  assert.match(chat, /fn kill\(&mut self\) \{\s*\n\s*let pid = self\.client\.pid\(\);\s*\n\s*kill_child_process\(self\.client\.child_mut\(\), pid\);/);
  assert.doesNotMatch(chat, /terminate_job/);
});

test("P0-2 session/load 遇 -32602 自愈回退 session/new，且不吞 new/prompt 的错误", () => {
  assert.match(chat, /fn load_session_recoverable\(error: &str, last: Option<&AcpErrorInfo>\) -> bool/);
  // 判定必须同时排除权限模式类 -32602（那个要留给 mode_unavailable 走单次重启）。
  assert.match(chat, /info\.code == -32602 && !mode_unavailable\(info\)/);
  assert.match(chat, /if looks_like_missing_session\(error\) \{\s*\n\s*return true;/);
  // 回退只挂在 resume（session/load）分支上。
  assert.match(chat, /resume\.is_some\(\)[\s\S]{0,120}?load_session_recoverable\(&error, run\.last_error\.as_ref\(\)\)/);
  assert.match(chat, /stale_session_reset = true;/);
  assert.match(chat, /DOUBAO_ACP_SESSION_RESET reason=load_failed fallback=session\/new/);
  assert.match(chat, /let fallback_id = if stale_session_reset \{ None \} else \{ resume \};/);
  assert.match(chat, /STALE_SESSION_RESET_NOTICE/);
  // 判定函数只能有一个调用点（= session/load 分支），new/prompt 不得复用。
  assert.equal(
    (chat.match(/load_session_recoverable\(/g) || []).length,
    2,
    "load_session_recoverable 只允许定义 1 次 + session/load 分支调用 1 次",
  );
  // session/prompt 的错误仍然原样 Fatal 上抛。
  assert.match(chat, /let error = parse_acp_error\(error\);\s*\n\s*run\.kill\(\);\s*\n\s*return Err\(AttemptError::Fatal\(error\.message\)\);/);
  // set_config 的 -32602 仍然只降级成非阻断提示。
  assert.match(chat, /Err\(error\) if parameter_rejected\(&error\)/);
});

test("P0-2 工作目录大小写收敛只作用于交给 CLI 的 cwd", () => {
  assert.match(chat, /fn normalize_workspace_path\(path: &Path\) -> PathBuf/);
  assert.match(chat, /match std::fs::canonicalize\(path\) \{/);
  assert.match(chat, /fn strip_verbatim_prefix\(path: PathBuf\) -> PathBuf/);
  assert.match(chat, /Ok\(normalize_workspace_path\(&directory\)\)/);
  // 目录不存在时回退原路径，绝不因为规范化失败而阻断聊天。
  assert.match(chat, /Err\(_\) => path\.to_path_buf\(\)/);
});
