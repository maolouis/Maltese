// 抖音开放 CLI 的 invoke 封装。错误统一成 DouyinApiError，面板按 code 显示
// 不同的空态/下一步，不再把 Tauri 的字符串错误直接甩给用户。

import { invoke } from "@tauri-apps/api/core";
import type {
  AccountBook,
  AccountView,
  AuthStatus,
  CliEnv,
  CommentPage,
  DouyinErrorPayload,
  DouyinOpsCapabilities,
  InstallResult,
  LoginBegin,
  LoginComplete,
  Profile,
  ReplyProposal,
  UpdateCheck,
  VideoList,
} from "./types";

export class DouyinApiError extends Error {
  code: string;
  detail: string | null;

  constructor(payload: DouyinErrorPayload) {
    super(payload.message || "抖音 CLI 调用失败。");
    this.code = payload.code || "CLI_FAILED";
    this.detail = payload.detail ?? null;
  }
}

function isPayload(value: unknown): value is DouyinErrorPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string"
  );
}

function normalizeError(error: unknown): DouyinApiError {
  if (error instanceof DouyinApiError) return error;
  if (isPayload(error)) return new DouyinApiError(error);
  if (typeof error === "string") {
    return new DouyinApiError({ code: "CLI_FAILED", message: error });
  }
  if (error instanceof Error) {
    return new DouyinApiError({ code: "CLI_FAILED", message: error.message });
  }
  return new DouyinApiError({ code: "CLI_FAILED", message: "抖音 CLI 调用失败。" });
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw normalizeError(error);
  }
}

export const douyinApi = {
  env: () => call<CliEnv>("douyin_cli_env"),
  install: (confirmed: boolean) => call<InstallResult>("douyin_cli_install", { confirmed }),
  checkUpdate: () => call<UpdateCheck>("douyin_cli_check_update"),
  authStatus: () => call<AuthStatus>("douyin_cli_auth_status"),
  authBegin: (force = false) => call<LoginBegin>("douyin_cli_auth_begin", { force }),
  authComplete: () => call<LoginComplete>("douyin_cli_auth_complete"),
  authLogout: (confirmed: boolean) => call<void>("douyin_cli_auth_logout", { confirmed }),
  profile: () => call<Profile>("douyin_cli_profile"),
  videos: (count = 20) => call<VideoList>("douyin_cli_videos", { count }),
  comments: (videoId: string, pageSize = 20, pageToken?: string | null) =>
    call<CommentPage>("douyin_cli_comments", { videoId, pageSize, pageToken }),
  // T-61：旧的 douyin_cli_comment_reply（调用方自证 confirmed）已锁定为报错，
  // 这里不再暴露；回复一律先创建提案，再由主人在确认卡里确认提交。
  opsCapabilities: () => call<DouyinOpsCapabilities>("douyin_ops_capabilities"),
  proposeReply: (videoId: string, commentId: string, text: string) =>
    call<ReplyProposal>("douyin_ops_propose_reply", { videoId, commentId, text }),
  listProposals: () => call<ReplyProposal[]>("douyin_ops_list_proposals"),
  getProposal: (proposalId: string) => call<ReplyProposal>("douyin_ops_get_proposal", { proposalId }),
  confirmProposal: (proposalId: string, snapshotDigest: string) =>
    call<ReplyProposal>("douyin_ops_confirm_proposal", { proposalId, snapshotDigest }),
  submitProposal: (proposalId: string) => call<ReplyProposal>("douyin_ops_submit_proposal", { proposalId }),
  readbackProposal: (proposalId: string) => call<ReplyProposal>("douyin_ops_readback_proposal", { proposalId }),
  cancelProposal: (proposalId: string) => call<ReplyProposal>("douyin_ops_cancel_proposal", { proposalId }),
  accounts: () => call<AccountView>("douyin_cli_accounts"),
  rememberAccount: (loginEvent = false) =>
    call<AccountBook>("douyin_cli_account_remember", { loginEvent }),
  forgetAccount: (openId: string, confirmed: boolean) =>
    call<AccountBook>("douyin_cli_account_forget", { openId, confirmed }),
};

export function describeDouyinError(error: unknown): string {
  const normalized = normalizeError(error);
  switch (normalized.code) {
    case "CLI_NOT_INSTALLED":
      return "还没有安装抖音开放 CLI，点上面的「安装 CLI」即可。";
    case "NOT_LOGGED_IN":
      return "还没有登录抖音账号，请先扫码登录。";
    case "AUTH_PENDING":
      return "扫码还没有完成，请先在抖音里确认授权，再点「检查登录」。";
    case "AUTH_REFRESH_FAILED":
      return "登录凭据续期失败，稍后重试；仍然失败时可以重新扫码。";
    case "CONFIRMATION_REQUIRED":
      return "这次提交还没有经过确认，已拒绝、未发送。";
    case "LEGACY_WRITE_DISABLED":
      return "旧的评论回复入口已禁用，未发送任何内容；请在回复提案里核对并确认。";
    case "CLI_COMMENT_UNSUPPORTED":
      return "当前抖音 CLI 不支持 comment 命令；真实回复需等待支持 comment 与真实确认回读的兼容版本 CLI。";
    case "NON_INTERACTIVE_STRICT":
      return "只能在桌宠聊天或固定页里发起这个操作，已拒绝，未访问抖音。";
    case "ACTION_NOT_ALLOWED":
      return "AI 只能读取数据或生成待确认提案，不能确认、提交、发布或删除内容。";
    case "PLUGIN_NOT_INSTALLED":
      return "还没有安装「抖音运营」插件。";
    case "PLUGIN_DISABLED":
      return "「抖音运营」插件已停用，请先在插件页重新启用。";
    case "PROPOSAL_NOT_FOUND":
    case "PROPOSAL_EXPIRED":
    case "CONFIRM_WINDOW_EXPIRED":
    case "CONFIRMATION_MISMATCH":
    case "SUBMIT_IN_PROGRESS":
    case "ALREADY_SUBMITTED":
      return normalized.message;
    case "INVALID_ARGUMENT":
      return normalized.message;
    case "INSTALL_FAILED":
      return normalized.message;
    case "INSTALL_HASH_MISMATCH":
    case "INSTALL_SOURCE_REJECTED":
      return normalized.detail
        ? `${normalized.message}\n${normalized.detail}`
        : normalized.message;
    case "CLI_TIMEOUT":
      return "抖音 CLI 这次没有在限定时间内返回，请稍后重试。";
    default:
      return normalized.message;
  }
}
