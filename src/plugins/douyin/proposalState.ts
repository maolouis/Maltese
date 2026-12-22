// T-61：抖音回复提案的纯展示逻辑（不依赖 React / Tauri，可在 Node 单测里直接跑）。

import type { ProposalState, ProposalSubmission } from "./types";

export const PENDING_PROPOSAL_STATES: ProposalState[] = ["proposed", "confirmed", "submitting"];
export const SUBMITTED_PROPOSAL_STATES: ProposalState[] = [
  "submitted_verified",
  "submitted_unverified",
  "submit_unknown",
];

export function isProposalPending(state: string): boolean {
  return (PENDING_PROPOSAL_STATES as string[]).includes(state);
}

export function isProposalSubmitted(state: string): boolean {
  return (SUBMITTED_PROPOSAL_STATES as string[]).includes(state);
}

export function proposalStateLabel(state: string): string {
  switch (state) {
    case "proposed":
      return "待确认";
    case "confirmed":
      return "已确认 · 待发送";
    case "submitting":
      return "提交中";
    case "submitted_verified":
      return "已提交 · 已回读";
    case "submitted_unverified":
      return "已提交 · 未回读确认";
    case "submit_unknown":
      return "提交结果未知";
    case "failed":
      return "发送失败";
    case "blocked":
      return "已拦截 · 未发送";
    case "cancelled":
      return "已取消";
    case "expired":
      return "已过期";
    default:
      return state;
  }
}

export function canCancelProposal(state: string): boolean {
  return state === "proposed" || state === "confirmed";
}

export function canSubmitConfirmedProposal(state: string): boolean {
  return state === "confirmed";
}

export function canReadbackProposal(state: string): boolean {
  return state === "submitted_verified" || state === "submitted_unverified" || state === "submit_unknown";
}

export function needsConfirmCheckbox(state: string): boolean {
  return state === "proposed";
}

/** 提交结果文案：与后端状态机/RESEARCH 5.5 的口径保持一致。 */
export function proposalResultMessage(
  state: string,
  submission?: ProposalSubmission | null,
  errorMessage?: string | null,
): string {
  switch (state) {
    case "proposed":
      return "等待你核对账号、目标评论和回复全文后确认；确认前不会发送。";
    case "confirmed":
      return "已确认，正在等待提交（确认后 120 秒内有效）。";
    case "submitting":
      return "正在提交并回读确认，请稍候，不要重复点击。";
    case "submitted_verified":
      return "已提交，并已在评论区回读到这条回复。";
    case "submitted_unverified":
      return "回复已提交，但暂时无法回读确认；请先到抖音查看，切勿重复发送。";
    case "submit_unknown":
      return "提交结果未知（超时或响应异常）；请先到抖音确认，不要重复发送。";
    case "failed": {
      const detail = submission?.errorMessage || errorMessage || "";
      if (detail.startsWith("未发送成功")) return detail;
      return detail ? `未发送成功：${detail}` : "未发送成功：抖音接口拒绝了这次回复。";
    }
    case "blocked": {
      const detail = submission?.errorMessage || errorMessage || "提交前复核未通过";
      const prefix =
        submission?.errorCode === "ACCOUNT_CHANGED"
          ? "账号已变化"
          : submission?.errorCode === "TARGET_CHANGED" || submission?.errorCode === "TARGET_NOT_FOUND"
            ? "目标评论已变化或不可见"
            : "提交前复核未通过";
      return `已拦截，未发送（${prefix}）：${detail}`;
    }
    case "cancelled":
      return "提案已取消，不会发送。";
    case "expired":
      return errorMessage?.trim() || "提案已过期，请重新生成。";
    default:
      return errorMessage?.trim() || "";
  }
}

/** 能力区/确认卡的拦截说明（例如 1.0.12 CLI 不支持 comment 命令）。 */
export function describeProposalBlock(code: string | null, message?: string | null): string {
  switch (code) {
    case "CLI_COMMENT_UNSUPPORTED":
      return "当前抖音 CLI 不支持 comment 命令（comment list / comment reply）；可以继续查看数据与待确认提案，真实回复需等待支持 comment 与真实确认回读的兼容版本 CLI。";
    case "PLUGIN_NOT_INSTALLED":
      return "还没有安装「抖音运营」插件。";
    case "PLUGIN_DISABLED":
      return "「抖音运营」插件已停用，请先在插件页重新启用。";
    case "CLI_NOT_INSTALLED":
      return "还没有安装抖音开放 CLI。";
    case "NOT_LOGGED_IN":
      return "还没有登录抖音账号，请先扫码登录。";
    case "AUTH_EXPIRED":
      return "登录已过期或需要重新授权，请重新扫码登录。";
    case "SCOPE_MISSING":
      return message?.trim() || "缺少授权权限，请重新授权。";
    default:
      return message?.trim() || "";
  }
}

/** 剩余有效时间（秒 → 面向用户的短文案）。 */
export function formatRemainingSeconds(expiresAtSeconds: number, nowMs: number): string {
  const remainingMs = expiresAtSeconds * 1000 - nowMs;
  if (!Number.isFinite(remainingMs)) return "";
  if (remainingMs <= 0) return "已过期";
  const totalSeconds = Math.floor(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `剩 ${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** 确认卡里「确认」按钮是否可用：必须勾选、仍在待确认状态、没有被能力门禁拦住。 */
export function canConfirmProposal(
  state: string,
  checked: boolean,
  busy: boolean,
  canSubmit: boolean | null,
): boolean {
  if (state !== "proposed") return false;
  if (!checked || busy) return false;
  if (canSubmit === false) return false;
  return true;
}