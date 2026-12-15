import type { ChannelState } from "./types";

const CHANNEL: Record<string, string> = { cdp: "CDP", extension: "扩展", uia: "UIA", smtc: "SMTC", windowTitle: "窗口标题" };
const CAPABILITY: Record<string, string> = { full: "完整", enhanced: "增强", basic: "基础" };

export function channelMatrixLabel(channel: Pick<ChannelState, "type" | "capability">): string {
  return `${CHANNEL[channel.type] ?? channel.type}：${CAPABILITY[channel.capability] ?? "能力未知"}`;
}
