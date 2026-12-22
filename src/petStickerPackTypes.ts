// 拓展表情包（T-67 S0）：数据型 stickerPack 插件的纯类型、常量与设置归一化。
// 本文件不依赖 React / Tauri / DOM，Node 单测（tests/pet-sticker-packs.test.mjs）可直接 import。
//
// 契约详见 docs/sticker-pack-plugin.md：Rust 侧扫描并校验磁盘上的包，前端只读消费目录 JSON，
// 覆盖层永不写回内置 assets/pets，也不改动用户已保存的轮播配置。

import { STICKER_IDS, type StickerId } from "./chatSticker.ts";
import { DUO_EMOTIONS, type DuoEmotion } from "./petDuoEmotionTags.ts";

export type PetStickerCharacterId = "xiaobai" | "xiaojimao" | "duo";

export const STICKER_PACK_PLUGIN_ID = "sticker-pack";
export const STICKER_PACK_CAPABILITY = "stickerPack";
export const STICKER_PACK_MANAGER_CAPABILITY = "stickerPackManager";
export const STICKER_PACK_FILE = "sticker-pack.json";
export const STICKER_PACK_SCHEMA_VERSION = 1;

/** 与 Rust pet_sticker_packs.rs 的配额常量一一对应（单测对照源码断言）。 */
export const STICKER_PACK_LIMITS = {
  maxGifBytes: 2 * 1024 * 1024,
  minGifDimension: 16,
  maxGifDimension: 512,
  maxEntriesPerPack: 120,
  maxPackBytes: 20 * 1024 * 1024,
  maxGlobalEntries: 360,
  maxGlobalBytes: 60 * 1024 * 1024,
  defaultMaxPerState: 12,
  maxPerStateLimit: 24,
} as const;

export const STICKER_PACK_CHARACTERS: readonly PetStickerCharacterId[] = [
  "xiaobai",
  "xiaojimao",
  "duo",
];

export const STICKER_PACK_DUO_EMOTIONS: readonly DuoEmotion[] = DUO_EMOTIONS;
export const STICKER_PACK_STICKER_IDS: readonly StickerId[] = STICKER_IDS;

/** 与 src/petCharacters.ts 的 STATE_TO_ACTION 同步（单测会读取源码逐项比对）。 */
export const STICKER_PACK_STATE_TO_ACTION: Readonly<Record<string, string>> = {
  idle: "idle",
  resting: "relax",
  listening: "peek",
  working: "work",
  attention: "paper",
  pet: "pet",
  eating: "eat",
  pickup: "pickup",
  scared: "scared",
  sleeping: "sleep",
  celebrate: "hop",
  happy: "happy",
  relax: "relax",
  chin: "chin",
  spin: "spin",
  play: "play",
  hide: "hide",
  chase: "chase",
  peek: "peek",
  angry: "angry",
  cry: "cry",
  love: "love",
  ride: "ride",
  bath: "bath",
  costume: "costume",
};

export type PetStickerPackIssue = {
  pluginId: string;
  code: string;
  message: string;
  severity: "error" | "warning" | string;
  entry?: string;
};

export type PetStickerPackEntry = {
  /** `<pluginId>:<relativeFile>`，全局唯一。 */
  id: string;
  pluginId: string;
  /** 绝对文件路径（由 Rust 返回，前端经 convertFileSrc 转成 asset URL）。 */
  file: string;
  relativeFile: string;
  states: string[];
  actions: string[];
  emotions: string[];
  stickers: string[];
  weight: number;
  label: string;
  bytes: number;
  width: number;
  height: number;
};

export type PetStickerPack = {
  pluginId: string;
  pluginName: string;
  pluginVersion: string;
  pluginPath: string;
  packPath: string;
  name: string;
  license: string;
  source: string;
  characters: PetStickerCharacterId[];
  disabled: boolean;
  entries: PetStickerPackEntry[];
  issues: PetStickerPackIssue[];
};

export type PetStickerPackCatalog = {
  /** 内容指纹（Rust 扫描结果的 52 位哈希）；0 表示空/未加载。 */
  revision: number;
  packs: PetStickerPack[];
  issues: PetStickerPackIssue[];
  /** `sticker-pack` 管理插件已安装且被停用：暂停全部表情包（Q3）。 */
  managerDisabled: boolean;
};

export const EMPTY_STICKER_PACK_CATALOG: PetStickerPackCatalog = Object.freeze({
  revision: 0,
  packs: [],
  issues: [],
  managerDisabled: false,
});

/** 插件设置命名空间 `sticker-pack` 的键与默认值（S5 管理面板 UI 复用同一归一化）。 */
export type StickerPackSettings = {
  /** 桌宠轮播是否追加表情包覆盖帧，默认开。 */
  petRotation: boolean;
  /** 聊天贴纸是否追加表情包候选，默认关（不改变默认聊天链路）。 */
  chatStickers: boolean;
  /** 每个状态最多追加多少张，0 表示暂停覆盖层；默认 12，上限 24。 */
  maxPerState: number;
  /** 单包开关：false 表示该包不生效；缺省视为 true。 */
  packOverrides: Record<string, boolean>;
};

export function defaultStickerPackSettings(): StickerPackSettings {
  return {
    petRotation: true,
    chatStickers: false,
    maxPerState: STICKER_PACK_LIMITS.defaultMaxPerState,
    packOverrides: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

const UNSAFE_OVERRIDE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** 把任意 localStorage / 目录输入归一化成合法设置，非法值回退默认值，不抛异常。 */
export function normalizeStickerPackSettings(raw: unknown): StickerPackSettings {
  const source = isRecord(raw) ? raw : {};
  const maxRaw = finiteNumber(source.maxPerState, STICKER_PACK_LIMITS.defaultMaxPerState);
  const maxPerState = Math.min(
    STICKER_PACK_LIMITS.maxPerStateLimit,
    Math.max(0, Math.floor(maxRaw)),
  );
  const packOverrides: Record<string, boolean> = {};
  if (isRecord(source.packOverrides)) {
    for (const [key, value] of Object.entries(source.packOverrides)) {
      if (typeof value !== "boolean" || UNSAFE_OVERRIDE_KEYS.has(key)) continue;
      packOverrides[key] = value;
    }
  }
  return {
    petRotation: typeof source.petRotation === "boolean" ? source.petRotation : true,
    chatStickers: typeof source.chatStickers === "boolean" ? source.chatStickers : false,
    maxPerState,
    packOverrides,
  };
}

export function packOverrideDisabled(settings: StickerPackSettings, pluginId: string): boolean {
  return (
    hasOwn(settings.packOverrides, pluginId) && settings.packOverrides[pluginId] === false
  );
}

function parseIssue(raw: unknown): PetStickerPackIssue | null {
  if (!isRecord(raw)) return null;
  const code = typeof raw.code === "string" ? raw.code : "";
  if (!code) return null;
  const issue: PetStickerPackIssue = {
    pluginId: typeof raw.pluginId === "string" ? raw.pluginId : "",
    code,
    message: typeof raw.message === "string" ? raw.message : "",
    severity: typeof raw.severity === "string" ? raw.severity : "warning",
  };
  if (typeof raw.entry === "string" && raw.entry) issue.entry = raw.entry;
  return issue;
}

function parseIssueList(raw: unknown): PetStickerPackIssue[] {
  if (!Array.isArray(raw)) return [];
  const result: PetStickerPackIssue[] = [];
  for (const item of raw) {
    const issue = parseIssue(item);
    if (issue) result.push(issue);
  }
  return result;
}

function parseEntry(raw: unknown, pluginId: string): PetStickerPackEntry | null {
  if (!isRecord(raw)) return null;
  const file = typeof raw.file === "string" ? raw.file : "";
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!file || !id) return null;
  return {
    id,
    pluginId: typeof raw.pluginId === "string" ? raw.pluginId : pluginId,
    file,
    relativeFile: typeof raw.relativeFile === "string" ? raw.relativeFile : "",
    states: stringList(raw.states),
    actions: stringList(raw.actions),
    emotions: stringList(raw.emotions),
    stickers: stringList(raw.stickers),
    weight: finiteNumber(raw.weight, 1),
    label: typeof raw.label === "string" ? raw.label : "",
    bytes: Math.max(0, Math.floor(finiteNumber(raw.bytes, 0))),
    width: Math.max(0, Math.floor(finiteNumber(raw.width, 0))),
    height: Math.max(0, Math.floor(finiteNumber(raw.height, 0))),
  };
}

function parsePack(raw: unknown): PetStickerPack | null {
  if (!isRecord(raw)) return null;
  const pluginId = typeof raw.pluginId === "string" ? raw.pluginId : "";
  if (!pluginId) return null;
  const characters = stringList(raw.characters).filter(
    (item): item is PetStickerCharacterId =>
      (STICKER_PACK_CHARACTERS as readonly string[]).includes(item),
  );
  const entries: PetStickerPackEntry[] = [];
  if (Array.isArray(raw.entries)) {
    for (const item of raw.entries) {
      const entry = parseEntry(item, pluginId);
      if (entry) entries.push(entry);
    }
  }
  return {
    pluginId,
    pluginName: typeof raw.pluginName === "string" ? raw.pluginName : "",
    pluginVersion: typeof raw.pluginVersion === "string" ? raw.pluginVersion : "",
    pluginPath: typeof raw.pluginPath === "string" ? raw.pluginPath : "",
    packPath: typeof raw.packPath === "string" ? raw.packPath : "",
    name: typeof raw.name === "string" ? raw.name : "",
    license: typeof raw.license === "string" ? raw.license : "",
    source: typeof raw.source === "string" ? raw.source : "",
    characters: Array.from(new Set(characters)),
    disabled: raw.disabled === true,
    entries,
    issues: parseIssueList(raw.issues),
  };
}

/** 防御性解析 `list_pet_sticker_packs` 的返回值：坏数据静默丢弃，绝不抛异常。 */
export function parsePetStickerPackCatalog(raw: unknown): PetStickerPackCatalog {
  if (!isRecord(raw)) return EMPTY_STICKER_PACK_CATALOG;
  const packs: PetStickerPack[] = [];
  if (Array.isArray(raw.packs)) {
    for (const item of raw.packs) {
      const pack = parsePack(item);
      if (pack) packs.push(pack);
    }
  }
  return {
    revision: Math.max(0, Math.floor(finiteNumber(raw.revision, 0))),
    packs,
    issues: parseIssueList(raw.issues),
    managerDisabled: raw.managerDisabled === true,
  };
}

/**
 * 把前端插件目录里的 disabledIds 镜像叠加到目录上（与 Rust `disabled` 字段双保险）：
 * 命中停用包或 `sticker-pack` 管理插件时返回新对象；无变化时保持原引用，避免 useMemo 抖动。
 */
export function withDisabledPlugins(
  catalog: PetStickerPackCatalog,
  disabledIds: readonly string[],
): PetStickerPackCatalog {
  if (disabledIds.length === 0) return catalog;
  const disabled = new Set(disabledIds);
  let packsChanged = false;
  const packs = catalog.packs.map((pack) => {
    if (pack.disabled || !disabled.has(pack.pluginId)) return pack;
    packsChanged = true;
    return { ...pack, disabled: true };
  });
  const managerDisabled = catalog.managerDisabled || disabled.has(STICKER_PACK_PLUGIN_ID);
  if (!packsChanged && managerDisabled === catalog.managerDisabled) return catalog;
  return { ...catalog, packs, managerDisabled };
}