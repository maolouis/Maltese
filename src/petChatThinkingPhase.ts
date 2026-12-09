// 聊天忙碌态的纯函数：把「总等待时长」和「距离上次正文」拆开。
// PetChat.tsx 已贴近 1200 行预算，所有新增判断/文案都放这里，View 与 StateBar 共用同一份。

export type ChatThinkingPhase =
  | "model-loading"
  | "queued"
  | "queueing"
  | "post-content"
  | "tool"
  | "first-event";

export type ChatThinkingInput = {
  busy: boolean;
  hasReply: boolean;
  modelLoading: boolean;
  queueLength: number;
  queueing: boolean;
  toolActive: boolean;
  waitSeconds: number;
  lastDeltaAt: number | null;
  now?: number;
  thinkingOn: boolean;
  thinkingFallback: string;
  /** 当前界面语言（如 `zh-CN` / `en`）；只影响收尾等忙碌态文案。 */
  locale?: string;
};

/** 距离最后一段正文的秒数；还没收到正文时退回本轮总等待秒数。 */
export function sinceLastDeltaSeconds(
  lastDeltaAt: number | null,
  now: number,
  fallbackSeconds: number,
): number {
  if (!lastDeltaAt || !Number.isFinite(lastDeltaAt)) return Math.max(0, Math.round(fallbackSeconds));
  return Math.max(0, Math.floor((now - lastDeltaAt) / 1000));
}

export function chatThinkingPhase(input: ChatThinkingInput): ChatThinkingPhase | null {
  if (!input.busy) return null;
  if (input.modelLoading) return "model-loading";
  if (input.queueLength > 0) return "queued";
  if (input.queueing) return "queueing";
  if (input.hasReply) return "post-content";
  if (input.toolActive) return "tool";
  return "first-event";
}

/** 气泡、Header 与 StateBar 都调用这一个函数，避免三处文案/计时分叉。 */
export function chatThinkingText(input: ChatThinkingInput): string {
  if (!input.busy) return "";
  const phase = chatThinkingPhase(input);
  const total = Math.max(0, Math.round(input.waitSeconds));
  const en = (input.locale ?? "").toLowerCase().startsWith("en");
  if (phase === "model-loading") {
    return en
      ? `Loading local model... (${total}s, first run takes 1–4 min)`
      : `正在加载本地模型…（已 ${total}s，首次约 1–4 分钟）`;
  }
  if (phase === "queued") {
    return en
      ? `Queued ${input.queueLength}; sending after the current reply...`
      : `已排队 ${input.queueLength} 条，等前面回答完就发…`;
  }
  if (phase === "queueing") {
    return en ? `Waiting in queue... (${total}s)` : `前面还有请求，排队中…（已 ${total}s）`;
  }
  if (phase === "post-content") {
    const since = sinceLastDeltaSeconds(input.lastDeltaAt, input.now ?? Date.now(), total);
    if (en) {
      return since >= 1
        ? `Reply received, finishing up... (${since}s)`
        : "Reply received, finishing up...";
    }
    return since >= 1 ? `已收到回复，正在结束对话…（${since}s）` : "已收到回复，正在结束对话…";
  }
  if (phase === "tool") {
    if (en) {
      return total >= 1
        ? `Looking up memory / running an internal tool... (${total}s)`
        : "Looking up memory / running an internal tool...";
    }
    return total >= 1
      ? `正在查找记忆 / 执行内部工具…（${total}s）`
      : "正在查找记忆 / 执行内部工具…";
  }
  // 首正文阶段沿用既有文案，但只在这里出现；收到正文后永远走不到这条。
  if (en) {
    if (total >= 3) return `The dog is loading the model or thinking, one moment (${total}s)`;
    if (total >= 1) return `The dog is thinking... (${total}s)`;
    return input.thinkingOn ? "The dog is thinking..." : input.thinkingFallback;
  }
  if (total >= 3) return `小狗在加载模型或思考，稍等（${total}s）`;
  if (total >= 1) return `${input.thinkingOn ? "小狗正在思考" : "小狗在想"}…（${total}s）`;
  return input.thinkingOn ? "小狗正在思考…" : input.thinkingFallback;
}
