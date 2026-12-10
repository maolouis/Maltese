import type { StickerId } from "./chatSticker";

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: number;
  imageCount?: number;
  thumbnails?: string[];
  toolNote?: string;
  reasoning?: string;
  sticker?: StickerId;
  kind?: "text" | "sticker";
  /** 产生这条回复时的豆包权限模式；懒渲染 Auto 风险横幅用。 */
  permissionMode?: "Default" | "Auto";
};

export type DshChatReply = { text: string; sessionId: string | null };

/** 豆包 CLI 后端的返回：text + 会话 id（下一轮用 `--resume` 续接）+ 非阻断提示。 */
export type DoubaoChatReply = {
  text: string;
  sessionId: string | null;
  /** 模型/强度按 CLI 实际能力自动回退时的说明，聊天照常继续。 */
  notice?: string | null;
  /** 当前会话实际权限模式；Auto 时前端必须显眼提示风险。 */
  permissionMode?: "Default" | "Auto" | null;
  /** T-46：本轮生效的 Agent 权限档位。 */
  permissionTier?: "strict" | "read_only" | "read_write" | "all" | null;
  /** T-46：CLI 实际运行模式（default / auto / ...）。 */
  effectiveMode?: string | null;
  /** T-46：模式来源（session_declared / assumed）。 */
  modeSource?: string | null;
  /** 工具被拦截但正文保留：用醒目样式说明可能副作用。 */
  securityDenied?: boolean;
};

/** `doubao-chat-stream` 事件：delta 正文增量、tool 工具调用提示、phase 工具收尾。 */
export type DoubaoStreamEvent = {
  requestId: string;
  kind: "delta" | "done" | "error" | "tool" | "phase" | "warn";
  text: string;
};

/** 豆包 CLI 的登录态（2.0.9.1：区分企业账号 / 存储故障 / 未知，避免一律显示未登录）。 */
export type DoubaoAuthState =
  | "loggedIn"
  | "loginRequired"
  | "enterpriseRequired"
  | "authUnavailable"
  | "unknown";

/** `doubao_cli_probe`：设置页「检查 CLI」的结果。 */
export type DoubaoCliInfo = {
  installed: boolean;
  path: string | null;
  version: string | null;
  loggedIn: boolean | null;
  authState: DoubaoAuthState;
  /** 仅 authUnavailable 时给出：可复制的 icacls 修复命令（应用不会自动执行）。 */
  fixCommand?: string | null;
  message: string;
};

/** `doubao_cli_login`：真实启动返回 started；已弹出登录窗口时 started=false + message。 */
export type DoubaoLoginStart = {
  started: boolean;
  message: string;
};

export type LocalChatStreamEvent = {
  requestId: string;
  kind: "delta" | "done" | "error" | "reasoning";
  text: string;
};
