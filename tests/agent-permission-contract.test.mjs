import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

const perm = read("src-tauri/src/agent_permission.rs");
const permPaths = read("src-tauri/src/agent_permission/permission_paths.rs");
const audit = read("src-tauri/src/agent_audit.rs");
const gate = read("src-tauri/src/doubao_permission.rs");
const probe = read("src-tauri/src/doubao_permission_probe.rs");
const acp = read("src-tauri/src/doubao_acp.rs");
const lib = read("src-tauri/src/lib.rs");
const api = read("src/agentPermission.ts");
const settings = read("src/AgentPermissionSettings.tsx");
const auditUi = read("src/AgentAuditLog.tsx");
const run = read("src-tauri/src/doubao_chat/run.rs");
const types = read("src/i18n/types.ts");
const zh = read("src/i18n/locales/zh-CN.ts");
const en = read("src/i18n/locales/en.ts");

test("T-54 策略内核：四档、按 CLI 分键、豆包支持全部档", () => {
  assert.match(perm, /pub enum AgentTier \{[\s\S]*?Strict,[\s\S]*?ReadOnly,[\s\S]*?ReadWrite,[\s\S]*?All,/);
  assert.match(perm, /pub const ALL_TIER_ENABLED: bool = true;/);
  assert.match(perm, /pub struct PermissionFile[\s\S]*?by_cli/);
  assert.match(perm, /rename_all = "camelCase"/);
  assert.match(perm, /pub fn code_supported_tiers/);
  assert.match(perm, /"doubao" => \{[\s\S]*?Strict, AgentTier::ReadOnly, AgentTier::ReadWrite/);
  assert.match(perm, /_ => vec!\[AgentTier::Strict\]/);
});

test("T-46 老用户零漂移：缺失/损坏/未知版本一律 fail-closed 回 strict", () => {
  for (const reason of [
    "default_strict",
    "file_corrupt",
    "version_unknown",
    "default_tier_invalid",
    "cli_not_configured",
    "tier_missing",
    "supported_tiers_missing",
  ]) {
    assert.match(perm, new RegExp(`"${reason}"`), `缺少回退原因 ${reason}`);
  }
  assert.match(perm, /pub fn resolve_policy_at/);
  assert.match(perm, /AgentTier::Strict/);
});

test("T-46 路径安全：.. / UNC / 设备 / ADS / 敏感目录 / 自保护", () => {
  assert.match(permPaths, /fn normalize_path/);
  assert.match(permPaths, /PathIssue::Traversal/);
  assert.match(permPaths, /PathIssue::Unc/);
  assert.match(permPaths, /PathIssue::Device/);
  assert.match(permPaths, /PathIssue::AlternateDataStream/);
  assert.match(permPaths, /fn is_sensitive_path/);
  assert.match(permPaths, /\.ssh/);
  assert.match(permPaths, /\.aws/);
  assert.match(permPaths, /\.orca/);
  assert.match(permPaths, /doubao_cli/);
  assert.match(permPaths, /fn is_protected_path/);
  assert.match(perm, /AUDIT_DIR_NAME/);
  assert.match(perm, /PERMISSIONS_FILE/);
});

test("T-46 决策矩阵：只读/读写/全部各自边界，未知一律拒绝", () => {
  assert.match(perm, /pub fn decide_tool/);
  for (const reason of [
    "strict_all_denied",
    "readonly_whitelist",
    "write_scope",
    "execute_denied",
    "fetch_denied",
    "delete_denied",
    "move_denied",
    "switch_mode_denied",
    "unknown_kind",
    "path_unknown",
    "path_outside",
    "sensitive_path",
    "self_protected",
  ]) {
    assert.match(perm, new RegExp(`"${reason}"`), `缺少决策原因 ${reason}`);
  }
  assert.match(perm, /pub fn mode_allowed/);
  assert.match(perm, /pub fn mode_requires_default/);
});

test("T-46 全部档：二次确认 token + 重启后必须重新确认", () => {
  assert.doesNotMatch(perm, /CONFIRM_PHRASE|phrase:/);
  assert.match(perm, /CONFIRM_TTL: Duration = Duration::from_secs\(60\)/);
  assert.match(perm, /pub fn issue_all_confirm/);
  assert.match(perm, /pub fn consume_all_confirm/);
  assert.match(perm, /pub fn runtime_tier/);
  assert.match(perm, /重启后需要重新确认/);
  assert.match(probe, /agent_permission_set_tier/);
  assert.match(perm, /pub const ALL_TIER_ENABLED: bool = true;/);
  assert.match(perm, /settings_caller\(&window\)/);
  assert.match(perm, /consume_confirm_for\(token, owner\)/);
  assert.match(perm, /self_protected/);
  assert.match(perm, /record_tier_changed/);
  assert.match(read("src-tauri/src/doubao_chat.rs"), /force_strict \|\| source != Some\("chat"\)/);
  assert.match(perm, /if force_strict \{\s*Ok\(AgentTier::Strict\)/);
});

test("T-46 审计：JSONL/8MB 分片/30 天/200MB/哈希链，且不落 prompt 正文", () => {
  assert.match(audit, /AUDIT_SCHEMA_VERSION: u32 = 1/);
  assert.match(audit, /MAX_AUDIT_BYTES: u64 = 8 \* 1024 \* 1024/);
  assert.match(audit, /MAX_AUDIT_TOTAL_BYTES: u64 = 200 \* 1024 \* 1024/);
  assert.match(audit, /RETENTION_DAYS: i64 = 30/);
  assert.match(audit, /format!\("audit-\{date\}\.jsonl"\)/);
  assert.match(audit, /audit-head\.json/);
  assert.match(audit, /Sha256::new\(\)/);
  assert.match(audit, /pub fn verify_dir/);
  assert.match(audit, /pub fn ensure_available/);
  assert.match(audit, /pub fn write_tier_changed/);
  assert.doesNotMatch(audit, /raw_input\s*:/);
  assert.doesNotMatch(audit, /prompt\s*:\s*String/);
  assert.match(audit, /exports/);
  assert.match(audit, /explorer/);
  assert.match(audit, /confirmed: bool/);
});

test("T-46 G1/G2/G3：迟到回执、模式越界、用户可见摘要脱敏", () => {
  assert.match(gate, /late_violation/);
  assert.match(gate, /mode_violation/);
  assert.match(gate, /pub fn on_tool_update|UpdateDecision/);
  assert.match(gate, /pub fn on_mode_update|mode_violation/);
  assert.match(acp, /LateViolation/);
  assert.match(acp, /ModeViolation/);
  assert.match(acp, /session\/cancel/);
  assert.match(acp, /pub fn summary/);
  assert.doesNotMatch(acp, /summary[\s\S]{0,400}raw_input/);
});

test("T-46 命令注册与前端 API 一一对应", () => {
  for (const command of [
    "agent_permission_status",
    "agent_permission_request_all_confirm",
    "agent_permission_set_tier",
    "agent_permission_set_read_roots",
    "agent_permission_probe",
    "agent_audit_status",
    "agent_audit_query",
    "agent_audit_verify",
    "agent_audit_export",
    "agent_audit_clear",
  ]) {
    assert.match(lib, new RegExp(command), `lib.rs 未注册 ${command}`);
  }
  for (const fn of [
    "loadAgentPermissionStatus",
    "probeAgentPermission",
    "setAgentTier",
    "setAgentReadRoots",
    "requestAllTierConfirm",
    "loadAgentAuditStatus",
    "queryAgentAudit",
    "verifyAgentAudit",
    "exportAgentAudit",
    "clearAgentAudit",
  ]) {
    assert.match(api, new RegExp(`export (async )?function ${fn}`), `前端缺少 ${fn}`);
  }
  assert.match(api, /AGENT_PERMISSION_EVENT = "maltese-agent-permissions"/);
  assert.match(api, /AGENT_EFFECTIVE_MODE_EVENT = "maltese-agent-effective-mode"/);
});

test("T-46 设置页：全部档置灰锁定、四档、审计面板、导出与二次确认清空", () => {
  assert.match(settings, /allTierEnabled/);
  assert.match(settings, /disabled/);
  assert.match(settings, /allConfirm/);
  assert.match(settings, /copy\.allRisk4/);
  assert.doesNotMatch(settings, /confirm\.phrase|allConfirmPhrase|setChecked/);
  assert.match(settings, /AgentAuditLog/);
  assert.match(auditUi, /verifyAgentAudit/);
  assert.match(auditUi, /exportAgentAudit/);
  assert.match(auditUi, /clearAgentAudit/);
  assert.match(auditUi, /clearArmed/);
});

test("T-46 i18n：agentPermission 命名空间三处同步", () => {
  assert.match(types, /agentPermission: \{/);
  assert.match(zh, /agentPermission: \{/);
  assert.match(en, /agentPermission: \{/);
  for (const key of ["tierStrict", "tierReadOnly", "tierReadWrite", "tierAll", "allLocked", "auditTitle"]) {
    assert.match(types, new RegExp(`${key}:`), `types 缺少 ${key}`);
    assert.match(zh, new RegExp(`${key}:`), `zh-CN 缺少 ${key}`);
    assert.match(en, new RegExp(`${key}:`), `en 缺少 ${key}`);
  }
});

test("QA P1/P2: probe merge, auto-only convergence, audit unwritable, idempotent kill", () => {
  assert.match(perm, /fn cached_probe/);
  assert.match(perm, /pub fn status_from_policy/);
  assert.match(perm, /"auto_only"/);
  assert.match(perm, /"audit_unwritable"/);
  assert.match(perm, /is_some_and\(\|snapshot\| snapshot\.auto_only\(\)\)/);
  assert.match(api, /applyProbeResult/);
  assert.match(api, /isAgentPermissionStatus/);
  assert.match(probe, /agent_permission_probe[\s\S]{0,500}AgentPermissionStatus/);
  assert.match(api, /probeAgentPermission[\s\S]{0,160}cliId/);
  assert.match(settings, /CLI_IDS/);
  assert.match(settings, /applyProbeResult/);
  assert.match(settings, /probeIsAutoOnly/);
  assert.match(settings, /readRoots \?\? \[\]/);
  assert.match(auditUi, /Promise\.all/);
  assert.match(acp, /matches!\(child\.try_wait\(\), Ok\(Some\(_\)\)\)/);
  assert.match(run, /finish_reply[\s\S]{0,900}try_wait/);
});
