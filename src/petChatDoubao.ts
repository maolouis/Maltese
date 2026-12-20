// T-46：把 PetChat.tsx 里的豆包发送流程外迁到这里。
//
// 这里只负责 ACP 流式事件、前端总时长守卫和 invoke 参数拼装；权限门禁与
// 工具拦截仍在 Rust（doubao_acp / doubao_permission）。这样 PetChat.tsx
// 不再继续膨胀，也避免前端误以为可以靠 UI 放开权限。

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DoubaoChatReply, DoubaoStreamEvent } from "./petChatTypes";

export const DOUBAO_SESSION_KEY = "maltese-doubao-session-id";

export type DoubaoChatRequest = {
  message: string;
  sessionId: string | null;
  character: string;
  sticker: boolean;
  memoryContext: string | null;
  model: string | null;
  effort: string | null;
  requestId?: string | null;
  source?: string;
};

export function newDoubaoRequestId(): string {
  return `doubao-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function requestDoubaoChat(input: DoubaoChatRequest): Promise<DoubaoChatReply> {
  return invoke<DoubaoChatReply>("doubao_chat", {
    message: input.message,
    sessionId: input.sessionId,
    character: input.character,
    sticker: input.sticker,
    memoryContext: input.memoryContext,
    source: input.source ?? "chat",
    requestId: input.requestId ?? null,
    model: input.model,
    effort: input.effort,
  });
}

export type DoubaoStreamRun = {
  requestId: string;
  source?: string;
  message: string;
  sessionId: string | null;
  character: string;
  sticker: boolean;
  memoryContext: string | null;
  model: string | null;
  effort: string | null;
  totalMs: number;
  onDelta: (streamed: string) => void;
  onTool: (text: string) => void;
  onWarn?: (text: string) => void;
  onPhase: () => void;
  onError: (text: string) => void;
};

export async function streamDoubaoChat(
  input: DoubaoStreamRun,
): Promise<{ reply: DoubaoChatReply; toolNotes: string[] }> {
  const toolNotes: string[] = [];
  let streamed = "";
  const unlisten = await listen<DoubaoStreamEvent>("doubao-chat-stream", (event) => {
    if (event.payload.requestId !== input.requestId) return;
    if (event.payload.kind === "delta") {
      streamed += event.payload.text;
      input.onDelta(streamed);
    } else if (event.payload.kind === "tool") {
      // 只留痕；真正的阻断在 Rust 的 ACP 取消逻辑里。
      toolNotes.push(event.payload.text);
      input.onTool(event.payload.text);
    } else if (event.payload.kind === "warn") {
      // 迟到回执/模式违规等非致命告警：保留在 toolNotes 里随回复展示，不能被静默丢弃。
      toolNotes.push(event.payload.text);
      (input.onWarn ?? input.onTool)(event.payload.text);
    } else if (event.payload.kind === "phase") {
      input.onPhase();
    } else if (event.payload.kind === "error") {
      input.onError(event.payload.text);
    }
  });
  let guardTimer: number | null = null;
  try {
    // 前端也压一层总时长，避免 Rust 那侧线程异常时永远 busy。
    const guard = new Promise<never>((_, reject) => {
      guardTimer = window.setTimeout(
        () => {
          // 超时和「停止生成」走同一条收尾：通知 Rust 发 session/cancel 并回收进程树，
          // 否则前端已经报停、后台 ACP 进程还在跑，会话状态和下一次续聊对不上。
          void invoke("doubao_chat_cancel", { requestId: input.requestId }).catch(() => undefined);
          reject(new Error("模型没响应，已停止。"));
        },
        input.totalMs,
      );
    });
    const reply = await Promise.race([
      requestDoubaoChat({ ...input, requestId: input.requestId }),
      guard,
    ]);
    return { reply, toolNotes };
  } finally {
    if (guardTimer !== null) window.clearTimeout(guardTimer);
    unlisten();
  }
}
