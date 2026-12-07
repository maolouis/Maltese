// Orca 插件的前端客户端：负责 Tauri invoke、快照归一化与纯展示文案。
// 测试可以直接传入 invoke 替身，不依赖真实桌面环境。

import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  OrcaApprovals,
  OrcaHealth,
  OrcaHealthStatus,
  OrcaRateBucket,
  OrcaRateLimit,
  OrcaRateWindow,
  OrcaRunning,
  OrcaRunningAgent,
  OrcaSnapshot,
  OrcaTerminal,
  OrcaUsage,
} from "./types";

export const ORCA_CLI_MISSING = "未检测到 Orca CLI";
export const POLL_INTERVAL_MS = 60_000;

export type OrcaInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function booleanOf(value: unknown): boolean {
  return value === true;
}

function normalizeHealth(value: unknown): OrcaHealth {
  const raw = recordOf(value);
  const status: OrcaHealthStatus =
    raw.status === "ok" ||
    raw.status === "cli_missing" ||
    raw.status === "not_running" ||
    raw.status === "runtime_unreachable" ||
    raw.status === "starting" ||
    raw.status === "error"
      ? raw.status
      : "error";
  return {
    status,
    message: textOf(raw.message),
    appRunning: booleanOf(raw.appRunning),
    runtimeState: nullableText(raw.runtimeState),
    reachable: booleanOf(raw.reachable),
    connectionState: nullableText(raw.connectionState),
    graphState: nullableText(raw.graphState),
    appVersion: nullableText(raw.appVersion),
    cliPath: nullableText(raw.cliPath),
  };
}

function normalizeApprovals(value: unknown): OrcaApprovals {
  const raw = recordOf(value);
  const items = Array.isArray(raw.items) ? raw.items : [];
  return {
    items: items.map((item) => {
      const entry = recordOf(item);
      return {
        uid: textOf(entry.uid),
        number: nullableNumber(entry.number),
        botName: textOf(entry.botName),
        owner: nullableText(entry.owner),
        title: textOf(entry.title, "未命名条目"),
        description: nullableText(entry.description),
        status: nullableText(entry.status),
        chatId: nullableText(entry.chatId),
        chatTitle: nullableText(entry.chatTitle),
        chatKind: nullableText(entry.chatKind),
        waitText: nullableText(entry.waitText),
        waitAt: nullableNumber(entry.waitAt),
        updatedAt: nullableNumber(entry.updatedAt),
        createdAt: nullableNumber(entry.createdAt),
      };
    }),
    scannedBots: nullableNumber(raw.scannedBots) ?? 0,
    failedBots: nullableNumber(raw.failedBots) ?? 0,
    message: nullableText(raw.message),
  };
}

function normalizeTerminal(value: unknown): OrcaTerminal {
  const raw = recordOf(value);
  return {
    handle: textOf(raw.handle),
    title: nullableText(raw.title),
    connected: booleanOf(raw.connected),
    writable: booleanOf(raw.writable),
    worktreeId: textOf(raw.worktreeId),
  };
}

function normalizeAgent(value: unknown): OrcaRunningAgent {
  const raw = recordOf(value);
  return {
    orcaSessionId: textOf(raw.orcaSessionId),
    agent: textOf(raw.agent, "agent"),
    state: textOf(raw.state, "working"),
    worktreeId: textOf(raw.worktreeId),
    worktreeName: nullableText(raw.worktreeName),
    repo: nullableText(raw.repo),
    branch: nullableText(raw.branch),
    path: nullableText(raw.path),
    workspace: nullableText(raw.workspace),
    title: nullableText(raw.title),
    updatedAt: nullableNumber(raw.updatedAt),
    terminals: Array.isArray(raw.terminals) ? raw.terminals.map(normalizeTerminal) : [],
  };
}

function normalizeRunning(value: unknown): OrcaRunning {
  const raw = recordOf(value);
  return {
    agents: Array.isArray(raw.agents) ? raw.agents.map(normalizeAgent) : [],
    truncated: booleanOf(raw.truncated),
    message: nullableText(raw.message),
  };
}

function normalizeWindow(value: unknown): OrcaRateWindow | null {
  if (!value || typeof value !== "object") return null;
  const raw = recordOf(value);
  return {
    usedPercent: nullableNumber(raw.usedPercent),
    windowMinutes: nullableNumber(raw.windowMinutes),
    resetsAt: nullableNumber(raw.resetsAt),
    resetDescription: nullableText(raw.resetDescription),
  };
}

function normalizeBucket(value: unknown): OrcaRateBucket {
  const raw = recordOf(value);
  return {
    name: textOf(raw.name),
    group: nullableText(raw.group),
    windowName: nullableText(raw.windowName),
    usedPercent: nullableNumber(raw.usedPercent),
    windowMinutes: nullableNumber(raw.windowMinutes),
    resetsAt: nullableNumber(raw.resetsAt),
    resetDescription: nullableText(raw.resetDescription),
  };
}

function normalizeRateLimit(value: unknown): OrcaRateLimit {
  const raw = recordOf(value);
  return {
    provider: textOf(raw.provider, "unknown"),
    status: textOf(raw.status, "unavailable"),
    error: nullableText(raw.error),
    planType: nullableText(raw.planType),
    updatedAt: nullableNumber(raw.updatedAt),
    session: normalizeWindow(raw.session),
    weekly: normalizeWindow(raw.weekly),
    monthly: normalizeWindow(raw.monthly),
    buckets: Array.isArray(raw.buckets) ? raw.buckets.map(normalizeBucket) : [],
  };
}

function normalizeUsage(value: unknown): OrcaUsage {
  const raw = recordOf(value);
  return {
    providers: Array.isArray(raw.providers) ? raw.providers.map(normalizeRateLimit) : [],
    allUnavailable: booleanOf(raw.allUnavailable),
    message: nullableText(raw.message),
  };
}

export function normalizeSnapshot(value: unknown): OrcaSnapshot {
  const raw = recordOf(value);
  return {
    health: normalizeHealth(raw.health),
    approvals: normalizeApprovals(raw.approvals),
    running: normalizeRunning(raw.running),
    usage: normalizeUsage(raw.usage),
    fetchedAt: nullableNumber(raw.fetchedAt) ?? Date.now(),
    errors: Array.isArray(raw.errors)
      ? raw.errors.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

export function createMissingCliSnapshot(
  message = ORCA_CLI_MISSING,
  fetchedAt = Date.now(),
): OrcaSnapshot {
  return {
    health: {
      status: "cli_missing",
      message,
      appRunning: false,
      runtimeState: null,
      reachable: false,
      connectionState: null,
      graphState: null,
      appVersion: null,
      cliPath: null,
    },
    approvals: { items: [], scannedBots: 0, failedBots: 0, message: ORCA_CLI_MISSING },
    running: { agents: [], truncated: false, message: ORCA_CLI_MISSING },
    usage: { providers: [], allUnavailable: true, message: "未登录/额度不可用" },
    fetchedAt,
    errors: [message],
  };
}

export function isTauriRuntime(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

export async function fetchOrcaSnapshot(
  refresh = false,
  invokeImpl?: OrcaInvoke,
): Promise<OrcaSnapshot> {
  const caller = invokeImpl ?? (isTauriRuntime() ? (invoke as OrcaInvoke) : null);
  if (!caller) {
    return createMissingCliSnapshot(`${ORCA_CLI_MISSING}（当前不是桌面环境）`);
  }
  const raw = await caller("orca_snapshot", { refresh });
  return normalizeSnapshot(raw);
}

async function callAction(
  command: string,
  args: Record<string, unknown> | undefined,
  invokeImpl?: OrcaInvoke,
): Promise<void> {
  const caller = invokeImpl ?? (isTauriRuntime() ? (invoke as OrcaInvoke) : null);
  if (!caller) throw new Error("仅桌面版可调用 Orca");
  await caller(command, args);
}

export async function orcaOpen(invokeImpl?: OrcaInvoke): Promise<void> {
  await callAction("orca_open", undefined, invokeImpl);
}

export async function orcaActivateWorktree(
  worktreeId: string,
  invokeImpl?: OrcaInvoke,
): Promise<void> {
  await callAction("orca_activate_worktree", { worktreeId }, invokeImpl);
}

// 打开工作区统一走 orca_open_worktree：folder 工作区由后端先解析成真实
// git worktree id，解析不到返回明确错误；不要把 folder id 直接传给 activate。
export async function orcaOpenWorktree(
  worktreeId: string,
  invokeImpl?: OrcaInvoke,
): Promise<void> {
  await callAction("orca_open_worktree", { worktreeId }, invokeImpl);
}

export async function orcaSwitchTerminal(
  handle: string,
  invokeImpl?: OrcaInvoke,
): Promise<void> {
  await callAction("orca_switch_terminal", { handle }, invokeImpl);
}

export interface HealthDescription {
  tone: "ok" | "warn" | "error";
  title: string;
  detail: string;
  action: "open" | "retry" | null;
}

export function describeHealth(health: OrcaHealth): HealthDescription {
  switch (health.status) {
    case "ok":
      return {
        tone: "ok",
        title: "Orca 运行正常",
        detail: health.appVersion ? `Orca ${health.appVersion}` : health.message,
        action: null,
      };
    case "not_running":
      return {
        tone: "warn",
        title: "Orca 未运行",
        detail: "点击「启动 Orca」后再刷新。",
        action: "open",
      };
    case "runtime_unreachable":
      return {
        tone: "warn",
        title: "Orca 运行时不可达",
        detail: "Orca 窗口可能正在重启，点「启动 Orca」唤出。",
        action: "open",
      };
    case "starting":
      return {
        tone: "warn",
        title: "Orca 正在启动",
        detail: "稍等几秒后刷新。",
        action: "retry",
      };
    case "cli_missing":
      return {
        tone: "error",
        title: ORCA_CLI_MISSING,
        detail: "安装 Orca 后重试，或设置 ORCA_CLI 指向 orca.exe。",
        action: "retry",
      };
    default:
      return {
        tone: "error",
        title: "Orca 状态读取失败",
        detail: health.message || "请检查 Orca 是否正常。",
        action: "retry",
      };
  }
}

export function formatClock(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const date = new Date(value);
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${hour}:${minute}`;
}

export function formatAge(value: number | null, now = Date.now()): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const diff = Math.max(0, now - value);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export function approvalHeadline(approvals: OrcaApprovals): string {
  if (approvals.failedBots > 0 && approvals.message) return approvals.message;
  if (approvals.items.length > 0) return `${approvals.items.length} 条待审批`;
  if (approvals.message) return approvals.message;
  return "暂无待审批";
}

export function approvalsUnavailable(approvals: OrcaApprovals): boolean {
  return approvals.failedBots > 0 || approvals.message === "无法读取 bot 清单，待审批数量未知";
}

export function runningHeadline(running: OrcaRunning): string {
  if (running.agents.length > 0) {
    return `${running.agents.length} 个 Agent 运行中${running.truncated ? "（工作区已截断）" : ""}`;
  }
  return running.message ?? "暂无运行中的 Agent";
}

export function usageHeadline(usage: OrcaUsage): string {
  if (usage.allUnavailable) return usage.message ?? "未登录/额度不可用";
  const available = availableUsageProviders(usage).length;
  return available > 0 ? `${available} 个额度可用` : "暂无可用额度";
}

/** 额度列只展示可用项；不可用账号不进入列表，避免把面板撑长。 */
export function availableUsageProviders(usage: OrcaUsage): OrcaRateLimit[] {
  return usage.providers.filter((provider) => provider.status === "ok");
}

export function formatWindow(window: { usedPercent: number | null } | null): string {
  if (!window || window.usedPercent === null) return "—";
  return `${Math.round(window.usedPercent)}%`;
}

/** 把 windowMinutes 归一成中文窗口名：300 → 5 小时、10080 → 本周、43200 → 本月。 */
export function formatWindowMinutes(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) return "额度";
  if (minutes >= 43200) return "本月";
  if (minutes >= 10080) {
    const weeks = Math.round(minutes / 10080);
    return weeks === 1 ? "本周" : `${weeks} 周`;
  }
  if (minutes >= 1440) {
    const days = Math.round(minutes / 1440);
    return days === 1 ? "每日" : `${days} 天`;
  }
  if (minutes >= 60) return `${Math.round(minutes / 60)} 小时`;
  return `${Math.round(minutes)} 分钟`;
}

/** 分组桶文案：模型组 + 窗口；group 缺失时退回 bucket.name。 */
export function bucketLabel(bucket: OrcaRateBucket): string {
  const group = bucket.group?.trim() || bucket.name.trim() || "额度";
  return `${group} · ${formatWindowMinutes(bucket.windowMinutes)}`;
}

/** 同组窗口从短到长排，组之间保持首次出现顺序；只影响展示，不改后端数据。 */
export function sortBucketsForDisplay(buckets: OrcaRateBucket[]): OrcaRateBucket[] {
  const groupOrder = new Map<string, number>();
  const groupOf = (bucket: OrcaRateBucket) => bucket.group?.trim() || bucket.name.trim();
  for (const bucket of buckets) {
    const group = groupOf(bucket);
    if (!groupOrder.has(group)) groupOrder.set(group, groupOrder.size);
  }
  return buckets
    .map((bucket, index) => ({ bucket, index }))
    .sort((left, right) => {
      const order =
        (groupOrder.get(groupOf(left.bucket)) ?? 0) - (groupOrder.get(groupOf(right.bucket)) ?? 0);
      if (order !== 0) return order;
      const leftWindow = left.bucket.windowMinutes ?? Number.MAX_SAFE_INTEGER;
      const rightWindow = right.bucket.windowMinutes ?? Number.MAX_SAFE_INTEGER;
      if (leftWindow !== rightWindow) return leftWindow - rightWindow;
      return left.index - right.index;
    })
    .map(({ bucket }) => bucket);
}

export function formatRateReset(
  resetsAt: number | null,
  resetDescription: string | null,
): string {
  const described = resetDescription?.trim();
  if (described) return described;
  return resetsAt ? `${formatClock(resetsAt)} 重置` : "—";
}

// Orca 的 folder 工作区 id 是 `folder:<uuid>`；`orca worktree activate`
// 不接受这种 id，必须由后端先经 `worktree show` + `worktree list` 解析成
// 真实 git worktree id。这个 helper 只用于判断前端是否需要走解析入口。
export function isFolderWorkspace(worktreeId: string | null | undefined): boolean {
  return typeof worktreeId === "string" && worktreeId.trim().toLowerCase().startsWith("folder:");
}

export function findTerminalForAgent(agent: OrcaRunningAgent): OrcaTerminal | null {
  if (agent.terminals.length === 0) return null;
  return (
    agent.terminals.find((terminal) => terminal.connected && terminal.writable) ??
    agent.terminals.find((terminal) => terminal.connected) ??
    agent.terminals.find((terminal) => terminal.writable) ??
    agent.terminals[0]
  );
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "操作失败";
}

export function terminalLabel(agent: OrcaRunningAgent): string {
  const terminal = findTerminalForAgent(agent);
  if (!terminal) return "无终端可切";
  return terminal.title?.trim() || terminal.handle;
}
