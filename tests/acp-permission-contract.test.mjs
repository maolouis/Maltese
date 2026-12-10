import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

const acp = read("src-tauri/src/doubao_acp.rs");
const perm = read("src-tauri/src/doubao_permission.rs");
const chat =
  read("src-tauri/src/doubao_chat.rs") + "\n" + read("src-tauri/src/doubao_chat/run.rs");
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

test("Job Object KILL_ON_JOB_CLOSE + Drop/kill 双保险", () => {
  assert.match(cargo, /Win32_System_JobObjects/);
  assert.match(cargo, /Win32_Security/);
  assert.match(acp, /CreateJobObjectW/);
  assert.match(acp, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);
  assert.match(acp, /AssignProcessToJobObject/);
  assert.match(acp, /TerminateJobObject/);
  assert.match(acp, /impl Drop for AcpClient/);
  assert.match(acp, /self\.job\.take\(\)/);
  assert.match(acp, /taskkill_tree\(&mut self\.child, pid\)/);
});

test("P1-3 taskkill 锁定 System32 且无黑窗，Drop 正常退出不再重复拉起", () => {
  assert.match(acp, /System32/);
  assert.match(acp, /taskkill\.exe/);
  assert.match(acp, /0x0800_0000/);
  assert.match(acp, /creation_flags\(0x0800_0000\)/);
  assert.doesNotMatch(acp, /Command::new\("taskkill"\)/);
  assert.match(acp, /let had_job = self\.job\.take\(\)\.is_some\(\);/, "Drop 必须先记录 Job 是否存在");
  assert.match(acp, /matches!\(self\.child\.try_wait\(\), Ok\(Some\(_\)\)\)/, "子进程已退出时跳过多余 taskkill");
  assert.match(acp, /\.stdin\(Stdio::null\(\)\)/);
});
