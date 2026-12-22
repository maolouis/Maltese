import { useEffect, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { builtinAssetRelative, PET_ASSET_PREFIX, petAssetUrl } from "./petAssetBase";
import {
  characterFramePaths,
  characterFramesForState,
  loadPetCharacter,
  type PetCharacterId,
} from "./petCharacters";
import { PET_CHARACTER_ASSETS } from "./petCharacterAssets.generated";
import {
  duoFrameEmotions,
  type DuoEmotion,
} from "./petDuoEmotionTags";
import {
  duoRotationTargets,
  filterRotationItemsByEmotion,
  type DuoRotationTarget,
} from "./petDuoRotationPool";
import {
  mergePackFrames,
  overlayBudget,
  packEntriesForTargets,
  type PetStickerPackOverlayInput,
} from "./petStickerPackOverlay";
import { normalizeStickerPackSettings } from "./petStickerPackTypes";

/** 内置素材的真实清单（磁盘上确实存在、能被加载的路径）。
 *  素材库多次归位后，旧配置里还留着已移动/已删除文件的路径：这些条目在设置页
 *  计入「共 N 张」却永远加载不出来，数量自然对不上。读取时直接剔除，不改 UI。
 *  注意：清单里是百分号编码路径，存储里可能是解码后的中文名，必须统一成
 *  「解码后的相对路径」再比较，否则会把有效的中文名 GIF 误判成失效。 */
const BUILTIN_ASSET_PATHS = new Set(
  Object.values(PET_CHARACTER_ASSETS)
    .flatMap((actions) => Object.values(actions).flat())
    .map((path) => builtinAssetRelative(path) ?? path),
);

/** 同一个 GIF 在清单 / 存储里的可比键：解码后的相对路径。 */
function builtinKey(path: string | undefined): string | null {
  if (!path) return null;
  return builtinAssetRelative(path);
}

/** 旧版按状态存的配置键，读取时迁移到小白。 */
const LEGACY_STORAGE_KEY = "maltese-pet-gif-rotation";
export const PET_GIF_ROTATION_STORAGE_PREFIX = "maltese-pet-gif-rotation:";
export const PET_GIF_ROTATION_UPDATED_EVENT = "maltese-pet-gif-rotation-updated";
export const PET_GIF_ROTATION_STATES_KEY = "maltese-pet-gif-rotation-states";
export const PET_GIF_ROTATION_STATES_EVENT = "maltese-pet-gif-rotation-states-updated";
/** 轮播范围默认值的一次性迁移标记：旧版默认只勾「待机」。 */
const SCOPE_MIGRATION_KEY = "maltese-pet-gif-rotation-scope-v2";

export type PetGifRotationItem = {
  id: string;
  /** 内置素材路径；自定义素材使用 path。 */
  src?: string;
  /** 自定义 GIF 在应用数据目录中的绝对路径。 */
  path?: string;
  name: string;
  custom?: boolean;
};

export type PetGifRotationConfig = Record<string, PetGifRotationItem[]>;

export function petGifRotationKey(character: PetCharacterId): string {
  return `${PET_GIF_ROTATION_STORAGE_PREFIX}${character}`;
}

export const PET_STATE_LABELS: Record<string, string> = {
  idle: "待机",
  resting: "休息",
  listening: "聆听",
  working: "工作",
  attention: "注意",
  pet: "摸摸",
  eating: "吃东西",
  pickup: "抱起",
  scared: "害怕",
  sleeping: "睡觉",
  celebrate: "庆祝",
  happy: "开心",
  relax: "放松",
  chin: "托腮",
  spin: "转圈",
  play: "玩耍",
  hide: "躲藏",
  chase: "追逐",
  peek: "偷看",
  angry: "生气",
  cry: "委屈",
  love: "比心",
  ride: "兜风",
  bath: "泡澡",
  costume: "装扮",
};

export function petGifFileName(path: string) {
  const normalized = path.replace(/\\/g, "/");
  const tail = normalized.slice(normalized.lastIndexOf("/") + 1) || path;
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

export function defaultPetGifItems(
  state: string,
  character: PetCharacterId = "xiaobai",
): PetGifRotationItem[] {
  // 存原始路径而不是已经转换好的 asset URL：装到哪个目录都能重新解析。
  const frames = characterFramePaths(character, state);
  return frames.map((src) => ({
    id: src,
    src,
    name: petGifFileName(src),
    custom: false,
  }));
}

export function defaultPetGifRotationConfig(
  character: PetCharacterId = "xiaobai",
): PetGifRotationConfig {
  const config: PetGifRotationConfig = {};
  for (const state of Object.keys(PET_STATE_LABELS)) {
    config[state] = defaultPetGifItems(state, character);
  }
  return config;
}

function normalizeItem(value: unknown): PetGifRotationItem | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  const src = typeof item.src === "string" && item.src ? item.src : undefined;
  const path = typeof item.path === "string" && item.path ? item.path : undefined;
  if (!src && !path) return null;
  // 历史数据里内置素材是用 path 记的（甚至是旧版存下的 asset.localhost 绝对地址），
  // 统一还原成 `/assets/pets/...` 原始路径，否则外置之后一律 404。
  const builtinRelative = builtinAssetRelative(path ?? src ?? "");
  if (builtinRelative !== null) {
    const canonical = `${PET_ASSET_PREFIX}${builtinRelative}`;
    return {
      id: canonical,
      src: canonical,
      name: petGifFileName(canonical),
      custom: false,
    };
  }
  return {
    id:
      typeof item.id === "string" && item.id
        ? item.id
        : path ?? src ?? `${Date.now()}-${Math.random()}`,
    src,
    path,
    name:
      typeof item.name === "string" && item.name
        ? item.name
        : petGifFileName(path ?? src ?? "GIF"),
    custom: item.custom === true || Boolean(path),
  };
}

/** 读取时按素材路径去重：历史 bug 曾把同一批 GIF 重复追加（29 张变 713 张），
 *  只在保存时去重会让旧配置里的重复项继续撑大「共 N 张」和实际轮播。 */
function dedupeRotationItems(items: PetGifRotationItem[]): PetGifRotationItem[] {
  const seen = new Set<string>();
  const next: PetGifRotationItem[] = [];
  for (const item of items) {
    const key = builtinKey(item.src ?? item.path) ?? item.src ?? item.path ?? item.id;
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(item);
  }
  return next;
}

function readConfig(key: string): unknown {  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

export function loadPetGifRotationConfig(
  character: PetCharacterId = loadPetCharacter(),
): PetGifRotationConfig {
  const defaults = defaultPetGifRotationConfig(character);
  // 小白沿用旧版按状态保存的配置；其他形象第一次使用时直接用素材默认值。
  const saved =
    readConfig(petGifRotationKey(character)) ??
    (character === "xiaobai" ? readConfig(LEGACY_STORAGE_KEY) : null);
  if (typeof saved !== "object" || saved === null) return defaults;
  const table = saved as Record<string, unknown>;
  for (const state of Object.keys(defaults)) {
    const list = table[state];
    if (!Array.isArray(list)) continue;
    // 显式保存空数组是合法的：用户删光后，主狗会退回默认顺序显示。
    defaults[state] = dedupeRotationItems(
      list
        .map(normalizeItem)
        .filter((item): item is PetGifRotationItem => item !== null)
        .filter((item) => {
          if (item.custom === true) return true;
          const key = builtinKey(item.src ?? item.path);
          // 非内置路径（自定义 URL 等）保留；内置但清单里已不存在的才剔除。
          return key === null || BUILTIN_ASSET_PATHS.has(key);
        })
        // 单角色（小白 / 小鸡毛）不播双狗同框图：已存列表里的 shared 条目一并剔除。
        .filter((item) => character === "duo" || !item.src?.includes("/chars/shared/")),
    );
  }
  return defaults;
}

export function savePetGifRotationConfig(
  config: PetGifRotationConfig,
  character: PetCharacterId = loadPetCharacter(),
) {
  try {
    window.localStorage.setItem(petGifRotationKey(character), JSON.stringify(config));
    window.dispatchEvent(new Event(PET_GIF_ROTATION_UPDATED_EVENT));
  } catch {
    // localStorage 不可用时仍让当前会话继续运行。
  }
}

export function loadPetGifRotationStates(): string[] {
  const valid = Object.keys(PET_STATE_LABELS);
  const allStates = valid;
  try {
    const raw = window.localStorage.getItem(PET_GIF_ROTATION_STATES_KEY);
    if (!raw) {
      window.localStorage.setItem(SCOPE_MIGRATION_KEY, "1");
      return allStates;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return allStates;
    const states = [...new Set(parsed.filter((value): value is string =>
      typeof value === "string" && valid.includes(value),
    ))];
    // 旧默认是「只轮播待机」，素材扩充后大部分时间只看到 idle。升级一次到全状态，
    // 用户之后在设置页里手动改动会原样保留。
    if (window.localStorage.getItem(SCOPE_MIGRATION_KEY) !== "1") {
      window.localStorage.setItem(SCOPE_MIGRATION_KEY, "1");
      if (states.length <= 1) {
        window.localStorage.setItem(PET_GIF_ROTATION_STATES_KEY, JSON.stringify(allStates));
        return allStates;
      }
    }
    return states.length > 0 ? states : allStates;
  } catch {
    return allStates;
  }
}

export function savePetGifRotationStates(states: string[]) {
  const valid = new Set(Object.keys(PET_STATE_LABELS));
  const normalized = [...new Set(states.filter((state) => valid.has(state)))];
  const next = normalized.length > 0 ? normalized : ["idle"];
  try {
    window.localStorage.setItem(PET_GIF_ROTATION_STATES_KEY, JSON.stringify(next));
    window.dispatchEvent(new Event(PET_GIF_ROTATION_STATES_EVENT));
  } catch {
    // localStorage 不可用时保持当前会话行为。
  }
  return next;
}

/** 设置窗口保存后，主窗口/陪玩狗/跟随狗通过 storage 事件同步。 */
export function usePetGifRotationStates(): string[] {
  const [states, setStates] = useState<string[]>(loadPetGifRotationStates);

  useEffect(() => {
    const update = () => setStates(loadPetGifRotationStates());
    const handleStorage = (event: StorageEvent) => {
      if (event.key === PET_GIF_ROTATION_STATES_KEY || event.key === null) {
        update();
      }
    };
    window.addEventListener("storage", handleStorage);
    window.addEventListener(PET_GIF_ROTATION_STATES_EVENT, update);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(PET_GIF_ROTATION_STATES_EVENT, update);
    };
  }, []);

  return states;
}

export function petGifItemSrc(item: PetGifRotationItem): string {
  // 内置素材（含历史数据里的原始路径 / 旧 asset URL）走资源目录解析；
  // 只有用户自选的外置文件才用 convertFileSrc。
  if (item.src) {
    const resolved = petAssetUrl(item.src);
    if (resolved) return resolved;
  }
  if (item.path) {
    if (builtinAssetRelative(item.path) !== null) return petAssetUrl(item.path);
    try {
      return convertFileSrc(item.path);
    } catch {
      return item.path;
    }
  }
  return "";
}

/** 内置同框条目的情绪标签；非 shared 条目返回 null（保持原样）。 */
function builtinSharedEmotions(item: PetGifRotationItem): readonly DuoEmotion[] | null {
  const relative = builtinAssetRelative(item.src ?? item.path ?? "");
  if (relative === null) return null;
  const parts = relative.split("/");
  if (parts[0] !== "chars" || parts[1] !== "shared" || parts.length < 4) return null;
  return duoFrameEmotions(parts[2], parts[3]);
}

/** 插件表情包的绝对文件路径 → WebView 可加载的 asset URL；转换失败返回空串（忽略该帧）。 */
function packFrameUrl(path: string): string {
  try {
    return convertFileSrc(path);
  } catch {
    return "";
  }
}

/**
 * 某状态（或待机勾选的多个状态）实际要轮播的帧列表。
 *
 * T-67：可选 `overlay` 传入只读表情包目录 + 设置。无插件 / 包被停用 / 管理插件停用 /
 * 文件缺失（由 img onError 回退内置）时结果与旧实现逐字节一致；有覆盖时内置帧永远在前，
 * 每个目标状态最多追加 `overlayBudget(base.length, maxPerState)` 张插件帧。
 */
export function rotationFramesForState(
  config: PetGifRotationConfig,
  state: string,
  rotationStates?: string[],
  character: PetCharacterId = loadPetCharacter(),
  duoEmotion?: DuoEmotion,
  overlay?: PetStickerPackOverlayInput,
): string[] {
  // 待机勾选多个状态时逐个状态取帧：每个状态用自己的动作/情绪语义，
  // 只有 idle 自己用 calm；旧版把 idle 的 calm 套给所有勾选状态，摸头/吃东西/转圈
  // 都会被 calm 安全帧顶掉。这里统一交给 duoRotationTargets 计算目标。
  const targets = duoRotationTargets(state, rotationStates, duoEmotion);
  const overlaySettings = overlay ? normalizeStickerPackSettings(overlay.settings) : null;

  const framesFor = (target: DuoRotationTarget): string[] => {
    // duo 的已存配置可能是旧版「整个同框池」：读取时按该目标状态的情绪再筛一遍，
    // 否则用户以前保存的全量列表会绕过 T-18 的同情绪规则。
    const targetEmotion = character === "duo" ? target.emotion : null;
    const items = filterRotationItemsByEmotion(
      config[target.state] ?? [],
      targetEmotion,
      builtinSharedEmotions,
    );
    const configured = items
      .map(petGifItemSrc)
      .filter((src) => Boolean(src));
    // 用户把某一类表情删空时，不要显示破图，退回该形象的内置素材。
    const base =
      configured.length > 0
        ? configured
        : characterFramesForState(character, target.state, {
            duoEmotion: targetEmotion ?? undefined,
          });
    if (!overlay || !overlaySettings) return base;
    const entries = packEntriesForTargets(character, [target], overlay.catalog, overlaySettings);
    if (entries.length === 0) return base;
    const budget = overlayBudget(base.length, overlaySettings.maxPerState);
    if (budget <= 0) return base;
    const pluginFrames = entries
      .map((entry) => packFrameUrl(entry.file))
      .filter((url) => Boolean(url));
    return mergePackFrames(base, pluginFrames, budget);
  };

  // 动作/情绪表情仍优先显示自己的 GIF；只有待机轮播会合并用户勾选的状态。
  if (targets.length === 1) return framesFor(targets[0]);

  const merged = targets.flatMap(framesFor);
  return [...new Set(merged)];
}

/** 设置窗口保存后，主窗口/陪玩狗/跟随狗通过 storage 事件同步。 */
export function usePetGifRotationConfig(
  character: PetCharacterId = loadPetCharacter(),
): PetGifRotationConfig {
  const [config, setConfig] = useState<PetGifRotationConfig>(() =>
    loadPetGifRotationConfig(character),
  );

  useEffect(() => {
    setConfig(loadPetGifRotationConfig(character));
    const update = () => setConfig(loadPetGifRotationConfig(character));
    const handleStorage = (event: StorageEvent) => {
      if (
        event.key === petGifRotationKey(character) ||
        event.key === LEGACY_STORAGE_KEY ||
        event.key === null
      ) {
        update();
      }
    };
    window.addEventListener("storage", handleStorage);
    window.addEventListener(PET_GIF_ROTATION_UPDATED_EVENT, update);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(PET_GIF_ROTATION_UPDATED_EVENT, update);
    };
  }, [character]);

  return config;
}
