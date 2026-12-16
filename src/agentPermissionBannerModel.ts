// T-54 QA：豆包聊天权限红条的纯状态模型。
//
// 组件只负责渲染，所有判定（是否显示、红/绿/灰、role、哪个文案、按钮是否可点）
// 都收敛在这里，Node 单测可以直接断言行为，不必启动 React 或 WebView。
// 本模块不导入 Tauri，避免把 invoke 依赖带进单测。

import { probeIsAutoOnly, type ProbeViewLike } from "./agentPermissionProbe.ts";

export type BannerTier = "strict" | "read_only" | "read_write" | "all";

/** 红条只服务豆包聊天视图；DSH / 本地后端没有四档。 */
export const BANNER_CLI_ID = "doubao";

/** 一键降级固定落到严格档：只能收紧，不能扩权。 */
export const BANNER_DOWNGRADE_TIER: BannerTier = "strict";

/** 重启后 pending All 的「重新确认」入口，打开设置窗口重走确认链。 */
export const RECONFIRM_SOURCE = "agent-permission-reconfirm";

export type BannerTierKey = "bannerStrict" | "bannerReadOnly" | "bannerReadWrite" | "bannerAll";
export type BannerReconfirmationKey = "needsReconfirmation" | "bannerRestart";

export type BannerStatusLike = {
  tier: BannerTier;
  configuredTier: BannerTier;
  effectiveTier: BannerTier;
  needsReconfirmation: boolean;
  reason: string | null;
  probe: ProbeViewLike | null;
};

export type BannerView = {
  visible: boolean;
  tierKey: BannerTierKey;
  className: string;
  role: "alert" | "status";
  /** 配置里仍是 All：红条必须常驻，直到本轮确认或降级。 */
  all: boolean;
  /** configuredTier=all 但 effectiveTier!=all：必须明说「已保存，本轮未确认」。 */
  pendingAll: boolean;
  autoRisk: boolean;
  reconfirmationKey: BannerReconfirmationKey | null;
  /** 只有 pendingAll 才给「重新确认」入口，普通 All 会话里不多加误导按钮。 */
  showReconfirm: boolean;
  showDowngrade: boolean;
};

const HIDDEN: BannerView = {
  visible: false,
  tierKey: "bannerStrict",
  className: "",
  role: "status",
  all: false,
  pendingAll: false,
  autoRisk: false,
  reconfirmationKey: null,
  showReconfirm: false,
  showDowngrade: false,
};

export function bannerTierKey(tier: BannerTier): BannerTierKey {
  if (tier === "strict") return "bannerStrict";
  if (tier === "read_only") return "bannerReadOnly";
  if (tier === "read_write") return "bannerReadWrite";
  return "bannerAll";
}

/**
 * 豆包聊天视图的常驻提示条状态。
 *
 * 判定依据只有后端下发的当前策略与最近一次 effective-mode 事件，不看最后一条
 * 消息的 permissionMode（历史消息回放会导致误报/漏报）。
 */
export function bannerView(
  backend: string,
  status: BannerStatusLike | null,
  effectiveMode: string | null,
): BannerView {
  if (backend !== BANNER_CLI_ID || !status) return HIDDEN;

  const all = status.configuredTier === "all" || status.tier === "all";
  // 重启后 configuredTier 仍是 all，但本轮未确认时 effectiveTier 已回落到 strict；
  // 审计不可写等失效降级同理。两种情况都必须按「已保存，本轮未确认」说清楚。
  const pendingAll = all && status.effectiveTier !== "all";
  const autoRisk =
    effectiveMode === "auto" ||
    effectiveMode === "auto_only" ||
    status.reason === "auto_only" ||
    probeIsAutoOnly(status.probe);
  const className = all
    ? "agent-permission-banner agent-permission-banner--all"
    : status.tier === "strict"
      ? "agent-permission-banner agent-permission-banner--strict"
      : "agent-permission-banner agent-permission-banner--safe";
  const reconfirmationKey: BannerReconfirmationKey | null = !all
    ? null
    : pendingAll || status.needsReconfirmation
      ? "needsReconfirmation"
      : "bannerRestart";

  return {
    visible: true,
    tierKey: bannerTierKey(status.tier),
    className,
    role: all || autoRisk ? "alert" : "status",
    all,
    pendingAll,
    autoRisk,
    reconfirmationKey,
    showReconfirm: pendingAll,
    showDowngrade: all,
  };
}

export type DowngradeResult<S extends BannerStatusLike = BannerStatusLike> = {
  ok: boolean;
  status: S | null;
  error: string | null;
};

export type DowngradeHandlers<S extends BannerStatusLike = BannerStatusLike> = {
  setTier: (cliId: string, tier: BannerTier) => Promise<S>;
  setStatus: (status: S) => void;
  setBusy: (busy: boolean) => void;
  setError: (error: string | null) => void;
  cliId?: string;
};

/** 失败反馈只保留可读信息，Tauri 一般直接抛字符串。 */
export function formatDowngradeError(reason: unknown): string {
  if (reason instanceof Error && reason.message) return reason.message;
  const text = typeof reason === "string" ? reason : String(reason ?? "");
  return text.trim() || "unknown error";
}

/**
 * 一键降级：调用后端把豆包档位收紧到 strict，并在等待期间锁按钮（busy）。
 * 失败时保留红条与当前档位，只把错误显式展示出来，绝不乐观改 UI。
 */
export async function runDowngradeToStrict<S extends BannerStatusLike>(
  handlers: DowngradeHandlers<S>,
): Promise<DowngradeResult<S>> {
  const cliId = handlers.cliId ?? BANNER_CLI_ID;
  handlers.setBusy(true);
  handlers.setError(null);
  try {
    const next = await handlers.setTier(cliId, BANNER_DOWNGRADE_TIER);
    handlers.setStatus(next);
    return { ok: true, status: next, error: null };
  } catch (reason) {
    const error = formatDowngradeError(reason);
    handlers.setError(error);
    return { ok: false, status: null, error };
  } finally {
    handlers.setBusy(false);
  }
}
