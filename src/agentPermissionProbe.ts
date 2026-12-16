// T-46：探针/权限状态的纯函数守卫。
//
// 独立成不依赖 Tauri 的模块，便于 Node 直接做单元测试：
// 后端即使误返回只有 `currentMode/availableModes/probedAt` 的 ProbeSnapshot，
// 也只能合并 probe，绝不能把残缺对象当成完整 AgentPermissionStatus。

export type ProbeViewLike = {
  currentMode: string;
  availableModes: string[];
  probedAt?: string;
};

export type PermissionStatusLike = {
  supportedTiers: string[];
  readRoots: string[];
  allTierEnabled: boolean;
  probe: ProbeViewLike | null;
};

export function isAgentProbeView(value: unknown): value is ProbeViewLike {
  if (!value || typeof value !== "object") return false;
  const probe = value as Partial<ProbeViewLike>;
  return typeof probe.currentMode === "string" && Array.isArray(probe.availableModes);
}

export function isAgentPermissionStatus<T extends PermissionStatusLike>(
  value: unknown,
): value is T {
  if (!value || typeof value !== "object") return false;
  const status = value as Partial<T> & { cliId?: unknown; tier?: unknown; allTierEnabled?: unknown };
  return (
    typeof status.cliId === "string" &&
    typeof status.tier === "string" &&
    Array.isArray(status.supportedTiers) &&
    Array.isArray(status.readRoots) &&
    typeof status.allTierEnabled === "boolean"
  );
}

/**
 * 兼容旧后端/异常返回：如果只拿到 ProbeSnapshot（没有 supportedTiers/readRoots），
 * 只把 probe 合并进现有状态，绝不直接 setStatus 造成整页崩溃。
 */
export function applyProbeResult<T extends PermissionStatusLike>(
  current: T | null,
  result: unknown,
): T | null {
  if (isAgentPermissionStatus<T>(result)) return result;
  if (current && isAgentProbeView(result)) return { ...current, probe: result };
  return current;
}

export function probeIsAutoOnly(probe: ProbeViewLike | null | undefined): boolean {
  return Boolean(
    probe &&
      Array.isArray(probe.availableModes) &&
      probe.availableModes.length > 0 &&
      !probe.availableModes.some((mode) => mode.toLowerCase() === "default"),
  );
}


/** 前端按钮是否可用，以后端支持列表和探测结果为准。 */
export function tierSupported(status: PermissionStatusLike | null, tier: string): boolean {
  if (!status) return tier === "strict";
  const supported = status.supportedTiers ?? [];
  if (!supported.includes(tier)) return false;
  if (probeIsAutoOnly(status.probe) && (tier === "read_only" || tier === "read_write")) return false;
  if (tier === "all" && !status.allTierEnabled) return false;
  return true;
}
