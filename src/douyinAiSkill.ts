// T-61：桌宠聊天里的抖音 AI 只读指令入口。
//
// 独立成文件，避免撑大 petSkills.ts 的模块预算。协议固定为
// `maltese.douyin-ops/1`，ingress 必须带 pet-chat 的 requestId；这里只发送
// 白名单命令（videos.list / comments.list / reply.propose），绝不携带
// confirmed / autoSubmit 之类的写开关。确认与发送只在插件面板确认卡里完成。

import { invoke } from "@tauri-apps/api/core";

/** 技能调用来源：抖音 AI 只读指令要求带可校验的交互来源与请求 ID（缺失即拒绝）。 */
export type SkillIngress = { source: "pet-chat"; requestId: string };

export type DouyinAiCommandResult = {
  ok: boolean;
  protocol?: string;
  action?: string;
  status?: string;
  message?: string;
  videos?: Array<{ id: string; title: string; commentCount?: number }>;
  comments?: Array<{ commentId: string; author: string; text: string }>;
  proposal?: {
    id: string;
    commentAuthor: string;
    replyText: string;
    videoTitle?: string;
  };
};

function describeInvokeError(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown };
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    if (typeof record.code === "string" && record.code.trim()) return `抖音指令未执行（${record.code}）。`;
  }
  return String(error);
}

/**
 * AI 只读指令统一入口。command 只允许白名单字段（action/视频/评论/文本），
 * 永远不携带 confirmed / autoSubmit 之类的写开关；确认与提交只能由主人在插件面板里点。
 */
export async function invokeDouyinAiCommand(
  command: Record<string, unknown>,
  ingress?: SkillIngress,
): Promise<{ ok: boolean; message: string }> {
  const payload = {
    protocol: "maltese.douyin-ops/1",
    ingress: {
      source: "pet-chat",
      requestId: ingress?.source === "pet-chat" ? ingress.requestId : "",
    },
    command,
  };
  try {
    const result = await invoke<DouyinAiCommandResult>("douyin_ops_ai_command", { payload });
    const lines: string[] = [result.message?.trim() || "已读取抖音数据（只读）。"];
    if (result.videos?.length) {
      lines.push(
        ...result.videos
          .slice(0, 10)
          .map((video, index) => `${index + 1}. 《${video.title}》（videoId ${video.id}，评论 ${video.commentCount ?? 0}）`),
      );
    }
    if (result.comments?.length) {
      lines.push(
        ...result.comments
          .slice(0, 20)
          .map((comment, index) => `${index + 1}. @${comment.author}（commentId ${comment.commentId}）：${comment.text}`),
      );
    }
    if (result.status === "awaiting_confirmation" && result.proposal) {
      lines.push(
        `待确认提案：回复 @${result.proposal.commentAuthor}「${result.proposal.replyText}」；请到「抖音运营」面板核对并点确认，我没有直接发送。`,
      );
    }
    return { ok: result.ok !== false, message: lines.join("\n") };
  } catch (error) {
    return { ok: false, message: describeInvokeError(error) };
  }
}

/** 执行抖音相关的只读/提案技能；其它 action 返回 null 交给 petSkills 处理。 */
export async function runDouyinSkill(
  action: string,
  args: Record<string, unknown>,
  ingress?: SkillIngress,
): Promise<{ ok: boolean; message: string } | null> {
  if (action === "douyin_ops_read") {
    const target = String(args.target ?? args.what ?? "videos").trim().toLowerCase();
    if (target === "comments") {
      const command: Record<string, unknown> = {
        action: "comments.list",
        video: typeof args.video === "string" && args.video.trim() ? args.video.trim() : "latest",
      };
      if (typeof args.pageSize === "number" && Number.isFinite(args.pageSize)) command.pageSize = args.pageSize;
      if (typeof args.pageToken === "string" && args.pageToken.trim()) command.pageToken = args.pageToken.trim();
      return invokeDouyinAiCommand(command, ingress);
    }
    const command: Record<string, unknown> = { action: "videos.list" };
    if (typeof args.count === "number" && Number.isFinite(args.count)) command.count = args.count;
    return invokeDouyinAiCommand(command, ingress);
  }
  if (action === "douyin_reply_propose") {
    const text = typeof args.text === "string" ? args.text : "";
    if (!text.trim()) return { ok: false, message: "没有给出回复内容（text）。" };
    const command: Record<string, unknown> = { action: "reply.propose", text };
    if (typeof args.video === "string" && args.video.trim()) command.video = args.video.trim();
    if (typeof args.commentId === "string" && args.commentId.trim()) command.commentId = args.commentId.trim();
    if (typeof args.commentAuthor === "string" && args.commentAuthor.trim()) {
      command.commentAuthor = args.commentAuthor.trim();
    }
    return invokeDouyinAiCommand(command, ingress);
  }
  return null;
}