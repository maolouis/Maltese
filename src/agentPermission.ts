// T-46：Agent 四档权限与可审计日志的前端 API。
//
// 只做类型收敛和 invoke 封装，不在这里做权限判断：真正的 fail-closed 决策
// 全在 Rust（agent_permission / doubao_permission）。前端传参不能扩大档位。

import { invoke } from "@tauri-apps/api/core";

export {
  applyProbeResult,
  isAgentPermissionStatus,
  isAgentProbeView,
  probeIsAutoOnly,
  tierSupported,
} from "./agentPermissionProbe";

export const AGENT_PERMISSION_EVENT = "maltese-agent-permissions";
export const AGENT_EFFECTIVE_MODE_EVENT = "maltese-agent-effective-mode";
export const AGENT_PERMISSION_CONFIRM_PHRASE = "全部权限";
export const AGENT_PERMISSION_CONFIRM_TTL_SECONDS = 60;

export type AgentTier = "strict" | "read_only" | "read_write" | "all";

export type AgentProbeView = {
  currentMode: string;
  availableModes: string[];
  probedAt: string;
};

export type AgentPermissionStatus = {
  cliId: string;
  tier: AgentTier;
  configuredTier: AgentTier;
  effectiveTier: AgentTier;
  needsReconfirmation: boolean;
  supportedTiers: AgentTier[];
  allTierEnabled: boolean;
  workspace: string;
  readRoots: string[];
  reason: string | null;
  updatedAt: string | null;
  probe: AgentProbeView | null;
};

export type AllConfirmSessionView = {
  sessionId: string;
  phrase: string;
};

export type AgentAuditStatus = {
  dir: string;
  files: number;
  records: number;
  sizeBytes: number;
  writable: boolean;
  headOk: boolean;
};

export type AgentAuditVerify = {
  ok: boolean;
  files: number;
  records: number;
  headOk: boolean;
  brokenAt: string | null;
  detail: string;
};

export type AgentAuditRecord = {
  v: number;
  id: string;
  ts: string;
  seq: number;
  event: string;
  backend: string;
  cli_id: string;
  tier: AgentTier;
  effective_mode?: string;
  mode_source?: string;
  session_id?: string;
  request_id?: string;
  tool_call_id?: string;
  tool_name?: string;
  kind?: string;
  locations?: string[];
  path_hash?: string;
  args_summary?: string;
  args_hash?: string;
  decision?: string;
  reason_code?: string;
  result?: string;
  duration_ms?: number;
  risk_flags?: string[];
  old_tier?: AgentTier;
  new_tier?: AgentTier;
  user_confirm?: string;
  prev: string;
  hash: string;
};

export type AgentAuditQuery = {
  limit?: number;
  tier?: AgentTier | "";
  decision?: string;
  date?: string;
};

export async function loadAgentPermissionStatus(cliId = "doubao"): Promise<AgentPermissionStatus> {
  return invoke<AgentPermissionStatus>("agent_permission_status", { cliId });
}

export async function probeAgentPermission(
  force = false,
  cliId = "doubao",
): Promise<AgentPermissionStatus | AgentProbeView> {
  // 后端应返回完整状态；保留 ProbeSnapshot 联合类型，调用方必须先经
  // applyProbeResult，绝不能直接 setStatus。
  return invoke<AgentPermissionStatus | AgentProbeView>("agent_permission_probe", { cliId, force });
}

export async function setAgentTier(
  cliId: string,
  tier: AgentTier,
  options: { confirmToken?: string | null } = {},
): Promise<AgentPermissionStatus> {
  return invoke<AgentPermissionStatus>("agent_permission_set_tier", {
    cliId,
    tier,
    confirmToken: options.confirmToken ?? null,
  });
}

export async function setAgentReadRoots(
  paths: string[],
  cliId = "doubao",
): Promise<AgentPermissionStatus> {
  return invoke<AgentPermissionStatus>("agent_permission_set_read_roots", { cliId, paths });
}

export async function startAllTierConfirm(): Promise<AllConfirmSessionView> {
  return invoke<AllConfirmSessionView>("agent_permission_start_all_confirm");
}

export async function requestAllTierConfirm(sessionId: string, agreed: boolean, phrase: string): Promise<{ token: string }> {
  return invoke("agent_permission_request_all_confirm", { sessionId, agreed, phrase });
}

export async function loadAgentAuditStatus(): Promise<AgentAuditStatus> {
  return invoke<AgentAuditStatus>("agent_audit_status");
}

export async function queryAgentAudit(query: AgentAuditQuery = {}): Promise<AgentAuditRecord[]> {
  return invoke<AgentAuditRecord[]>("agent_audit_query", {
    limit: query.limit ?? 200,
    tier: query.tier || null,
    decision: query.decision || null,
    date: query.date || null,
  });
}

export async function verifyAgentAudit(): Promise<AgentAuditVerify> {
  return invoke<AgentAuditVerify>("agent_audit_verify");
}

export async function exportAgentAudit(): Promise<string> {
  return invoke<string>("agent_audit_export");
}

export async function clearAgentAudit(): Promise<void> {
  return invoke("agent_audit_clear", { confirmed: true });
}

/** 档位展示顺序固定：严格 → 只读 → 读写 → 全部。 */
export const AGENT_TIERS: AgentTier[] = ["strict", "read_only", "read_write", "all"];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
