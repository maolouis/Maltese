import type { OrcaNoticeKind } from "./orcaBubbleNotifications";

/** T-15 追加：Orca 两类提示的独立气泡开关（默认都开）。 */
export interface OrcaBubbleSwitchSettings {
  /** 「已完成」：task_done 与 task_failed。 */
  orcaBubbleTaskDone: boolean;
  /** 「Needs you」：approval 与 question（含无 question 的 wait 条目）。 */
  orcaBubbleNeedsYou: boolean;
}

export const DEFAULT_ORCA_BUBBLE_SWITCHES: OrcaBubbleSwitchSettings = {
  orcaBubbleTaskDone: true,
  orcaBubbleNeedsYou: true,
};

/**
 * 老设置没有这两个键，或值不是显式 false 时一律按开处理；
 * 只有用户明确关掉才为 false，升级后不会误伤默认体验。
 */
export function normalizeOrcaBubbleSwitches(raw: unknown): OrcaBubbleSwitchSettings {
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    orcaBubbleTaskDone: record.orcaBubbleTaskDone !== false,
    orcaBubbleNeedsYou: record.orcaBubbleNeedsYou !== false,
  };
}

export type OrcaBubbleGroup = "task" | "needs-you";

/** task_failed 与 task_done 同归「已完成」组；approval/question 归「Needs you」。 */
export function orcaBubbleGroup(kind: OrcaNoticeKind): OrcaBubbleGroup {
  return kind === "task_done" || kind === "task_failed" ? "task" : "needs-you";
}

export function shouldShowOrcaBubble(
  kind: OrcaNoticeKind,
  settings: OrcaBubbleSwitchSettings,
): boolean {
  return orcaBubbleGroup(kind) === "task"
    ? settings.orcaBubbleTaskDone
    : settings.orcaBubbleNeedsYou;
}

export const isOrcaBubbleEnabled = shouldShowOrcaBubble;
