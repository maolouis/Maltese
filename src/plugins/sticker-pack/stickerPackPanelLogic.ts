// 拓展表情包（T-67 S5）：管理面板的纯计算函数，不依赖 React / Tauri / DOM。
//
// 与覆盖层共用同一套词表与设置归一化，保证面板上显示的「生效 / 已暂停 / 校验问题」
// 与桌宠实际选帧口径一致（单测直接 import 本文件）。
import {
  normalizeStickerPackSettings,
  packOverrideDisabled,
  STICKER_PACK_LIMITS,
  STICKER_PACK_STATE_TO_ACTION,
  type PetStickerPack,
  type PetStickerPackCatalog,
  type PetStickerPackEntry,
  type PetStickerPackIssue,
  type StickerPackSettings,
} from "../../petStickerPackTypes.ts";
import { OVERLAY_EMOTION_ONLY_STATES, overlayBudget } from "../../petStickerPackOverlay.ts";

/** 预览首屏最多渲染 24 张，其余点「显示更多」再挂载。 */
export const STICKER_PACK_PREVIEW_INITIAL = 24;

/** 单包状态：决定卡片上的徽标与提示文案。 */
export type StickerPackEffectiveStatus =
  | "active"
  | "manager-disabled"
  | "plugin-disabled"
  | "paused-override"
  | "paused-settings"
  | "empty";

export type StickerPackStats = {
  entries: number;
  totalBytes: number;
  /** 每个条目命中的界面状态计数（含 state 精确声明、action 反查、emotion 推导）。 */
  stateCounts: Array<{ state: string; count: number }>;
  /** 声明了聊天 `stickers` 白名单的条目数。 */
  stickerTaggedEntries: number;
};

export type StickerPackOverview = {
  installedPacks: number;
  activePacks: number;
  activeEntries: number;
  activeBytes: number;
  totalBytes: number;
  errorCount: number;
  warningCount: number;
};

export type StickerPackIssueCounts = {
  errors: number;
  warnings: number;
};

const ACTION_TO_STATES: Readonly<Record<string, readonly string[]>> = (() => {
  const map: Record<string, string[]> = {};
  for (const [state, action] of Object.entries(STICKER_PACK_STATE_TO_ACTION)) {
    (map[action] ??= []).push(state);
  }
  return map;
})();

const EMOTION_ONLY_STATES = OVERLAY_EMOTION_ONLY_STATES as Readonly<Record<string, readonly string[]>>;

/** 某条目可能命中的界面状态集合（仅用于面板展示，不替代覆盖层按角色/情绪的精算）。 */
export function entryTargetStates(entry: PetStickerPackEntry): string[] {
  const states = new Set<string>();
  for (const state of entry.states) {
    if (Object.prototype.hasOwnProperty.call(STICKER_PACK_STATE_TO_ACTION, state)) states.add(state);
  }
  for (const action of entry.actions) {
    for (const state of ACTION_TO_STATES[action] ?? []) states.add(state);
  }
  // 与覆盖层一致：显式声明了 state / action 的条目不按 emotion 扩散。
  if (entry.states.length === 0 && entry.actions.length === 0) {
    for (const emotion of entry.emotions) {
      for (const state of EMOTION_ONLY_STATES[emotion] ?? []) states.add(state);
    }
  }
  return Array.from(states).sort();
}

/** 汇总一个包的条目数、字节数、每状态帧数与聊天白名单覆盖数。 */
export function computePackStats(pack: PetStickerPack): StickerPackStats {
  const counts = new Map<string, number>();
  let totalBytes = 0;
  let stickerTaggedEntries = 0;
  for (const entry of pack.entries) {
    totalBytes += Math.max(0, Math.floor(Number.isFinite(entry.bytes) ? entry.bytes : 0));
    if (entry.stickers.length > 0) stickerTaggedEntries += 1;
    for (const state of entryTargetStates(entry)) {
      counts.set(state, (counts.get(state) ?? 0) + 1);
    }
  }
  const stateCounts = Array.from(counts.entries())
    .map(([state, count]) => ({ state, count }))
    .sort((left, right) => right.count - left.count || left.state.localeCompare(right.state));
  return { entries: pack.entries.length, totalBytes, stateCounts, stickerTaggedEntries };
}

export function issueCounts(issues: readonly PetStickerPackIssue[]): StickerPackIssueCounts {
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    if (issue.severity === "error") errors += 1;
    else warnings += 1;
  }
  return { errors, warnings };
}

/** 面板顶部概览：已装包数、实际生效包数/帧数/占用与告警计数。 */
export function summarizeStickerPacks(
  catalog: PetStickerPackCatalog,
  settings: StickerPackSettings,
): StickerPackOverview {
  const normalized = normalizeStickerPackSettings(settings);
  const rotationAllowed = !catalog.managerDisabled && normalized.petRotation && normalized.maxPerState > 0;
  let activePacks = 0;
  let activeEntries = 0;
  let activeBytes = 0;
  let totalBytes = 0;
  let errorCount = catalog.issues.filter((issue) => issue.severity === "error").length;
  let warningCount = catalog.issues.length - errorCount;
  for (const pack of catalog.packs) {
    const packCounts = issueCounts(pack.issues);
    errorCount += packCounts.errors;
    warningCount += packCounts.warnings;
    const packBytes = computePackStats(pack).totalBytes;
    totalBytes += packBytes;
    const active =
      rotationAllowed &&
      !pack.disabled &&
      !packOverrideDisabled(normalized, pack.pluginId) &&
      pack.entries.length > 0;
    if (!active) continue;
    activePacks += 1;
    activeEntries += pack.entries.length;
    activeBytes += packBytes;
  }
  return {
    installedPacks: catalog.packs.length,
    activePacks,
    activeEntries,
    activeBytes,
    totalBytes,
    errorCount,
    warningCount,
  };
}

/** 单个包当前为何生效 / 暂停；与 `isPackActive` 的过滤条件保持一致。 */
export function packEffectiveStatus(
  pack: PetStickerPack,
  settings: StickerPackSettings,
  managerDisabled: boolean,
): StickerPackEffectiveStatus {
  if (managerDisabled) return "manager-disabled";
  if (pack.disabled) return "plugin-disabled";
  if (pack.entries.length === 0) return "empty";
  if (packOverrideDisabled(settings, pack.pluginId)) return "paused-override";
  if (!settings.petRotation || settings.maxPerState <= 0) return "paused-settings";
  return "active";
}

/** 纯函数生成下一个 `packOverrides`：启用时删键（缺省 true），禁用时写 false。 */
export function withPackOverride(
  settings: StickerPackSettings,
  pluginId: string,
  enabled: boolean,
): StickerPackSettings {
  const id = pluginId.trim();
  if (!id) return settings;
  const nextOverrides: Record<string, boolean> = { ...settings.packOverrides };
  if (enabled) delete nextOverrides[id];
  else nextOverrides[id] = false;
  return normalizeStickerPackSettings({ ...settings, packOverrides: nextOverrides });
}

/** 估算「约 X% 候选来自插件」：以常见 80 张内置帧的状态为基准。 */
export function estimateOverlayPercent(maxPerState: number, baseCount = 80): number {
  if (!Number.isFinite(baseCount) || baseCount <= 0) return 0;
  const raw = Number.isFinite(maxPerState) ? Math.floor(maxPerState) : 0;
  const clamped = Math.min(STICKER_PACK_LIMITS.maxPerStateLimit, Math.max(0, raw));
  return Math.round((overlayBudget(baseCount, clamped) / baseCount) * 100);
}

/** 字节数展示：B / KB / MB（面板占用与单条目体积用）。 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${(kb >= 100 ? Math.round(kb) : Number(kb.toFixed(1)))} KB`;
  }
  const mb = bytes / 1024 / 1024;
  return `${Number(mb.toFixed(mb >= 10 ? 1 : 2))} MB`;
}

/** 卡片上最多列出几个状态计数，其余用「+N」折叠。 */
export function topStateCounts(
  stateCounts: readonly { state: string; count: number }[],
  limit = 4,
): { visible: Array<{ state: string; count: number }>; remaining: number } {
  const max = Math.max(0, Math.floor(limit));
  return {
    visible: stateCounts.slice(0, max),
    remaining: Math.max(0, stateCounts.length - max),
  };
}