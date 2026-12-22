// 拓展表情包（T-67 S1）：只读覆盖层与内置回退链的纯函数解析器。
//
// 规则（见 docs/sticker-pack-plugin.md「覆盖层与回退」）：
// - 覆盖层只在「某状态/动作精确匹配」时追加，不走内置 ACTION_FALLBACK 扩散；
// - 显式声明了 state/action 的条目不再按 emotion 推导状态，避免语义被放大；
// - 每个目标状态最多追加 overlayBudget(base.length, maxPerState) 张，内置帧永远排在前面；
// - 停用包 / 管理插件停用 / 设置关闭 / 目录为空或超时 → 返回空覆盖层，调用方原样使用内置帧；
// - 纯函数无副作用：不读写 localStorage、不写文件、不依赖 Tauri / F 盘。

import { STATE_DUO_EMOTIONS, type DuoEmotion } from "./petDuoEmotionTags.ts";
import type { DuoRotationTarget } from "./petDuoRotationPool.ts";
import {
  normalizeStickerPackSettings,
  packOverrideDisabled,
  STICKER_PACK_STATE_TO_ACTION,
  type PetStickerCharacterId,
  type PetStickerPack,
  type PetStickerPackCatalog,
  type PetStickerPackEntry,
  type StickerPackSettings,
} from "./petStickerPackTypes.ts";

/** 覆盖层输入：目录 + 设置（设置可传原始/部分对象，内部统一归一化）。 */
export type PetStickerPackOverlayInput = {
  catalog: PetStickerPackCatalog;
  settings?: Partial<StickerPackSettings> | StickerPackSettings;
};

/**
 * emotion → 可推导的状态列表（反向使用 STATE_DUO_EMOTIONS）。
 * 只给「只声明了 emotion、没写 state/action」的条目用；angry 没有可靠情绪，不参与推导。
 */
export const OVERLAY_EMOTION_ONLY_STATES: Readonly<Record<DuoEmotion, readonly string[]>> = (() => {
  const map: Record<DuoEmotion, string[]> = {
    sad: [],
    scared: [],
    comfort: [],
    happy: [],
    playful: [],
    calm: [],
  };
  for (const [state, emotion] of Object.entries(STATE_DUO_EMOTIONS)) {
    if (emotion) map[emotion].push(state);
  }
  return map;
})();

/** 每个状态追加的覆盖层预算：min(maxPerState, max(1, floor(baseCount / 2)))。 */
export function overlayBudget(baseCount: number, maxPerState: number): number {
  const max = Number.isFinite(maxPerState) ? Math.floor(maxPerState) : 0;
  if (max <= 0) return 0;
  const base = Number.isFinite(baseCount) && baseCount > 0 ? Math.floor(baseCount) : 0;
  return Math.min(max, Math.max(1, Math.floor(base / 2)));
}

/** 内置帧在前、覆盖帧在后；覆盖帧去重（含与内置帧重复）并截断到 budget 张。 */
export function mergePackFrames(
  base: readonly string[],
  overlayFrames: readonly string[],
  budget: number,
): string[] {
  const result = [...base];
  const limit = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0;
  if (limit <= 0 || overlayFrames.length === 0) return result;
  const seen = new Set(result);
  let added = 0;
  for (const frame of overlayFrames) {
    if (added >= limit) break;
    if (!frame || seen.has(frame)) continue;
    seen.add(frame);
    result.push(frame);
    added += 1;
  }
  return result;
}

/** 包是否参与覆盖（管理插件未停用、包未停用、未被设置单独关闭）。 */
export function isPackActive(pack: PetStickerPack, settings: StickerPackSettings): boolean {
  return !pack.disabled && !packOverrideDisabled(settings, pack.pluginId);
}

function activePacks(catalog: PetStickerPackCatalog, settings: StickerPackSettings): PetStickerPack[] {
  if (catalog.managerDisabled) return [];
  return catalog.packs
    .filter((pack) => isPackActive(pack, settings))
    .slice()
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId));
}

function sortedEntries(pack: PetStickerPack): PetStickerPackEntry[] {
  return pack.entries.slice().sort((left, right) => left.id.localeCompare(right.id));
}

/** 条目是否命中某个轮播目标（状态/动作精确匹配；duo 额外要求情绪交集）。 */
export function entryMatchesTarget(
  entry: PetStickerPackEntry,
  pack: PetStickerPack,
  character: PetStickerCharacterId,
  target: DuoRotationTarget,
): boolean {
  if (!pack.characters.includes(character)) return false;
  const action = STICKER_PACK_STATE_TO_ACTION[target.state];
  if (!action) return false;
  if (character === "duo") {
    const emotion = target.emotion;
    if (!emotion || !entry.emotions.includes(emotion)) return false;
  }
  if (entry.states.includes(target.state)) return true;
  if (entry.actions.includes(action)) return true;
  // 只声明 emotion 的条目：仅当没有显式 state/action 时才按情绪推导状态。
  if (entry.states.length === 0 && entry.actions.length === 0 && entry.emotions.length > 0) {
    return entry.emotions.some((emotion) => {
      const states = OVERLAY_EMOTION_ONLY_STATES[emotion as DuoEmotion];
      return states ? states.includes(target.state) : false;
    });
  }
  return false;
}

function settingsFor(settings?: Partial<StickerPackSettings> | StickerPackSettings): StickerPackSettings {
  return normalizeStickerPackSettings(settings);
}

/**
 * 为给定角色与目标状态挑选覆盖条目（已排序、按 entry.id 去重）。
 * 同一状态同时声明 state 与 action 时都算命中；不同目标合并时保留首次出现顺序。
 */
export function packEntriesForTargets(
  character: PetStickerCharacterId,
  targets: readonly DuoRotationTarget[],
  catalog: PetStickerPackCatalog,
  settings?: Partial<StickerPackSettings> | StickerPackSettings,
): PetStickerPackEntry[] {
  const normalized = settingsFor(settings);
  if (!normalized.petRotation || normalized.maxPerState <= 0) return [];
  if (targets.length === 0) return [];
  const result: PetStickerPackEntry[] = [];
  const seen = new Set<string>();
  for (const pack of activePacks(catalog, normalized)) {
    for (const entry of sortedEntries(pack)) {
      if (seen.has(entry.id)) continue;
      if (targets.some((target) => entryMatchesTarget(entry, pack, character, target))) {
        seen.add(entry.id);
        result.push(entry);
      }
    }
  }
  return result;
}

/** 覆盖层帧（由调用方注入路径 → URL 转换；默认原样返回绝对路径，方便单测）。 */
export function packFramesForTargets(
  character: PetStickerCharacterId,
  targets: readonly DuoRotationTarget[],
  catalog: PetStickerPackCatalog,
  settings?: Partial<StickerPackSettings> | StickerPackSettings,
  toUrl: (absolutePath: string) => string = (path) => path,
): string[] {
  return packEntriesForTargets(character, targets, catalog, settings)
    .map((entry) => {
      try {
        return toUrl(entry.file);
      } catch {
        return "";
      }
    })
    .filter((url) => Boolean(url));
}

/**
 * 聊天贴纸候选（T-67 S6 契约，本轮只提供纯函数，不改默认聊天链路）。
 * 默认 `chatStickers: false` → 空；开启后按包/条目排序返回声明白名单 sticker id 的条目。
 */
export function packEntriesForSticker(
  stickerId: string,
  catalog: PetStickerPackCatalog,
  settings?: Partial<StickerPackSettings> | StickerPackSettings,
): PetStickerPackEntry[] {
  const normalized = settingsFor(settings);
  if (!normalized.chatStickers) return [];
  const result: PetStickerPackEntry[] = [];
  const seen = new Set<string>();
  for (const pack of activePacks(catalog, normalized)) {
    for (const entry of sortedEntries(pack)) {
      if (seen.has(entry.id)) continue;
      if (!entry.stickers.includes(stickerId)) continue;
      seen.add(entry.id);
      result.push(entry);
    }
  }
  return result;
}

export function packStickerCandidates(
  stickerId: string,
  catalog: PetStickerPackCatalog,
  settings?: Partial<StickerPackSettings> | StickerPackSettings,
  toUrl: (absolutePath: string) => string = (path) => path,
): string[] {
  return packEntriesForSticker(stickerId, catalog, settings)
    .map((entry) => {
      try {
        return toUrl(entry.file);
      } catch {
        return "";
      }
    })
    .filter((url) => Boolean(url));
}