// Orca 监控前端类型：与 `src-tauri/src/orca_cli_data.rs` 的 camelCase 序列化一一对应。

export type OrcaHealthStatus =
  | "ok"
  | "cli_missing"
  | "not_running"
  | "runtime_unreachable"
  | "starting"
  | "error";

export interface OrcaHealth {
  status: OrcaHealthStatus;
  message: string;
  appRunning: boolean;
  runtimeState: string | null;
  reachable: boolean;
  connectionState: string | null;
  graphState: string | null;
  appVersion: string | null;
  cliPath: string | null;
}

export interface OrcaApprovalItem {
  uid: string;
  number: number | null;
  botName: string;
  owner: string | null;
  title: string;
  description: string | null;
  status: string | null;
  chatId: string | null;
  chatTitle: string | null;
  chatKind: string | null;
  waitText: string | null;
  waitAt: number | null;
  updatedAt: number | null;
  createdAt: number | null;
}

export interface OrcaApprovals {
  items: OrcaApprovalItem[];
  scannedBots: number;
  failedBots: number;
  message: string | null;
}

export interface OrcaTerminal {
  handle: string;
  title: string | null;
  connected: boolean;
  writable: boolean;
  worktreeId: string;
}

export interface OrcaRunningAgent {
  orcaSessionId: string;
  agent: string;
  state: string;
  worktreeId: string;
  worktreeName: string | null;
  repo: string | null;
  branch: string | null;
  path: string | null;
  workspace: string | null;
  title: string | null;
  updatedAt: number | null;
  terminals: OrcaTerminal[];
}

export interface OrcaRunning {
  agents: OrcaRunningAgent[];
  truncated: boolean;
  message: string | null;
}

export interface OrcaRateWindow {
  usedPercent: number | null;
  windowMinutes: number | null;
  resetsAt: number | null;
  resetDescription: string | null;
}

export interface OrcaRateBucket {
  name: string;
  group: string | null;
  windowName: string | null;
  usedPercent: number | null;
  windowMinutes: number | null;
  resetsAt: number | null;
  resetDescription: string | null;
}

export interface OrcaRateLimit {
  provider: string;
  status: string;
  error: string | null;
  planType: string | null;
  updatedAt: number | null;
  session: OrcaRateWindow | null;
  weekly: OrcaRateWindow | null;
  monthly: OrcaRateWindow | null;
  buckets: OrcaRateBucket[];
}

export interface OrcaUsage {
  providers: OrcaRateLimit[];
  allUnavailable: boolean;
  message: string | null;
}

export interface OrcaSnapshot {
  health: OrcaHealth;
  approvals: OrcaApprovals;
  running: OrcaRunning;
  usage: OrcaUsage;
  fetchedAt: number;
  errors: string[];
}
