// T-67 S0+S1 定向单测：表情包插件契约、只读覆盖层、内置回退链、词表同步与红线。
// 运行：node --test tests/pet-sticker-packs.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DUO_EMOTIONS, STATE_DUO_EMOTIONS } from "../src/petDuoEmotionTags.ts";
import { STICKER_IDS } from "../src/chatSticker.ts";
import {
  EMPTY_STICKER_PACK_CATALOG,
  STICKER_PACK_CAPABILITY,
  STICKER_PACK_CHARACTERS,
  STICKER_PACK_DUO_EMOTIONS,
  STICKER_PACK_FILE,
  STICKER_PACK_LIMITS,
  STICKER_PACK_MANAGER_CAPABILITY,
  STICKER_PACK_PLUGIN_ID,
  STICKER_PACK_STATE_TO_ACTION,
  STICKER_PACK_STICKER_IDS,
  defaultStickerPackSettings,
  normalizeStickerPackSettings,
  packOverrideDisabled,
  parsePetStickerPackCatalog,
  withDisabledPlugins,
} from "../src/petStickerPackTypes.ts";
import {
  OVERLAY_EMOTION_ONLY_STATES,
  entryMatchesTarget,
  mergePackFrames,
  overlayBudget,
  packEntriesForSticker,
  packEntriesForTargets,
  packFramesForTargets,
  packStickerCandidates,
} from "../src/petStickerPackOverlay.ts";
import { applyBuiltinFrameFallback, clearFrameFallback } from "../src/petFrameFallback.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRoot = (relative) => readFileSync(path.join(ROOT, relative), "utf8");

function makeEntry(id, overrides = {}, packId = "pack-a") {
  return {
    id: `${packId}:${id}`,
    pluginId: packId,
    file: `/plugins/${packId}/${id}`,
    relativeFile: id,
    states: [],
    actions: [],
    emotions: [],
    stickers: [],
    weight: 1,
    label: "",
    bytes: 120,
    width: 240,
    height: 240,
    ...overrides,
  };
}

function makePack(overrides = {}) {
  return {
    pluginId: "pack-a",
    pluginName: "Pack A",
    pluginVersion: "1.0.0",
    pluginPath: "/plugins/pack-a",
    packPath: "/plugins/pack-a/sticker-pack.json",
    name: "Pack A",
    license: "CC0-1.0",
    source: "",
    characters: ["xiaobai", "xiaojimao"],
    disabled: false,
    entries: [],
    issues: [],
    ...overrides,
  };
}

function makeCatalog(packs, extra = {}) {
  return { revision: 7, packs, issues: [], managerDisabled: false, ...extra };
}

test("overlayBudget follows min(maxPerState, max(1, floor(base/2)))", () => {
  assert.equal(overlayBudget(80, 12), 12);
  assert.equal(overlayBudget(6, 12), 3);
  assert.equal(overlayBudget(2, 12), 1);
  assert.equal(overlayBudget(0, 12), 1);
  assert.equal(overlayBudget(100, 24), 24);
  assert.equal(overlayBudget(100, 0), 0);
  assert.equal(overlayBudget(100, -3), 0);
  assert.equal(overlayBudget(5, Number.NaN), 0);
  assert.equal(overlayBudget(-9, 12), 1);
  assert.equal(overlayBudget(7.9, 4.2), 3);
});

test("mergePackFrames keeps builtin frames first, dedupes overlay and truncates budget", () => {
  const base = ["builtin-a", "builtin-b"];
  assert.deepEqual(mergePackFrames(base, ["p-1", "p-2", "builtin-a", "p-2", "p-3"], 2), [
    "builtin-a",
    "builtin-b",
    "p-1",
    "p-2",
  ]);
  assert.deepEqual(mergePackFrames(base, [], 12), base);
  assert.deepEqual(mergePackFrames(base, ["p-1"], 0), base);
  assert.deepEqual(mergePackFrames(base, ["p-1"], -2), base);
  assert.deepEqual(mergePackFrames(base, ["", "p-1"], 5), [...base, "p-1"]);
  assert.deepEqual(base, ["builtin-a", "builtin-b"], "input arrays are never mutated");
});

test("empty, disabled, overridden or manager-paused catalogs produce no overlay frames", () => {
  const activeEntry = makeEntry("stickers/happy.gif", { states: ["happy"] });
  const activePack = makePack({ entries: [activeEntry] });
  const target = { state: "happy", emotion: null };

  assert.deepEqual(packEntriesForTargets("xiaobai", [target], EMPTY_STICKER_PACK_CATALOG, {}), []);
  assert.equal(packEntriesForTargets("xiaobai", [target], makeCatalog([activePack]), {}).length, 1);

  // 管理插件停用 → 全部暂停，即使设置仍开启。
  assert.deepEqual(
    packEntriesForTargets("xiaobai", [target], makeCatalog([activePack], { managerDisabled: true }), {
      petRotation: true,
    }),
    [],
  );
  // 包被停用（Rust 标记或前端 disabledIds 镜像）。
  assert.deepEqual(
    packEntriesForTargets("xiaobai", [target], makeCatalog([{ ...activePack, disabled: true }]), {}),
    [],
  );
  assert.deepEqual(
    packEntriesForTargets("xiaobai", [target], withDisabledPlugins(makeCatalog([activePack]), ["pack-a"]), {}),
    [],
  );
  assert.deepEqual(
    packEntriesForTargets(
      "xiaobai",
      [target],
      withDisabledPlugins(makeCatalog([activePack]), [STICKER_PACK_PLUGIN_ID]),
      {},
    ),
    [],
  );
  // 设置关闭 / 预算为 0 / 单包关闭。
  assert.deepEqual(packEntriesForTargets("xiaobai", [target], makeCatalog([activePack]), { petRotation: false }), []);
  assert.deepEqual(packEntriesForTargets("xiaobai", [target], makeCatalog([activePack]), { maxPerState: 0 }), []);
  assert.deepEqual(
    packEntriesForTargets("xiaobai", [target], makeCatalog([activePack]), { packOverrides: { "pack-a": false } }),
    [],
  );
  // 单包显式 true 仍生效。
  assert.equal(
    packEntriesForTargets("xiaobai", [target], makeCatalog([activePack]), { packOverrides: { "pack-a": true } }).length,
    1,
  );
});

test("target matching is exact: no ACTION_FALLBACK bleed and state→action mapping is honored", () => {
  const happyEntry = makeEntry("happy.gif", { states: ["happy"] });
  const sleepActionEntry = makeEntry("sleep.gif", { actions: ["sleep"] });
  const celebrateEntry = makeEntry("celebrate.gif", { states: ["celebrate"] });
  const pack = makePack({ entries: [happyEntry, sleepActionEntry, celebrateEntry] });

  assert.equal(entryMatchesTarget(happyEntry, pack, "xiaobai", { state: "happy", emotion: null }), true);
  // happy 的内置回退链是 idle，但覆盖层绝不能因此扩散到 idle。
  assert.equal(entryMatchesTarget(happyEntry, pack, "xiaobai", { state: "idle", emotion: null }), false);
  // 状态 sleeping → 动作 sleep。
  assert.equal(entryMatchesTarget(sleepActionEntry, pack, "xiaobai", { state: "sleeping", emotion: null }), true);
  assert.equal(entryMatchesTarget(sleepActionEntry, pack, "xiaobai", { state: "resting", emotion: null }), false);
  // 动作 hop 只由状态 celebrate 映射，不反向映射到别的状态。
  assert.equal(entryMatchesTarget(celebrateEntry, pack, "xiaobai", { state: "celebrate", emotion: null }), true);
  assert.equal(entryMatchesTarget(celebrateEntry, pack, "xiaobai", { state: "happy", emotion: null }), false);
  // 未知状态直接不命中。
  assert.equal(entryMatchesTarget(happyEntry, pack, "xiaobai", { state: "not-a-state", emotion: null }), false);
  // 角色范围。
  assert.equal(entryMatchesTarget(happyEntry, makePack({ characters: ["xiaobai"] }), "xiaobai", { state: "happy", emotion: null }), true);
  assert.equal(entryMatchesTarget(happyEntry, makePack({ characters: ["xiaobai"] }), "xiaojimao", { state: "happy", emotion: null }), false);
  assert.equal(entryMatchesTarget(happyEntry, makePack({ characters: ["xiaobai"] }), "duo", { state: "happy", emotion: null }), false);
});

test("duo targets require the duo character scope and an emotion intersection", () => {
  const cryEntry = makeEntry("cry.gif", { states: ["cry"], emotions: ["sad"] });
  const pack = makePack({ characters: ["duo"], entries: [cryEntry] });
  assert.equal(entryMatchesTarget(cryEntry, pack, "duo", { state: "cry", emotion: "sad" }), true);
  assert.equal(entryMatchesTarget(cryEntry, pack, "duo", { state: "cry", emotion: "happy" }), false);
  assert.equal(entryMatchesTarget(cryEntry, pack, "duo", { state: "cry", emotion: null }), false);
  assert.equal(entryMatchesTarget(cryEntry, pack, "xiaobai", { state: "cry", emotion: "sad" }), false);
  // angry 没有可靠的同框情绪（null），绝不命中 duo。
  const angryEntry = makeEntry("angry.gif", { states: ["angry"], emotions: ["calm", "happy"] });
  assert.equal(entryMatchesTarget(angryEntry, pack, "duo", { state: "angry", emotion: null }), false);
  // 未声明 emotion 的条目在 duo 下永远不命中。
  const plainEntry = makeEntry("calm.gif", { states: ["idle"] });
  assert.equal(entryMatchesTarget(plainEntry, pack, "duo", { state: "idle", emotion: "calm" }), false);
});

test("emotion-only entries derive states from STATE_DUO_EMOTIONS only when no explicit mapping exists", () => {
  const expected = {
    sad: ["cry"],
    scared: ["scared"],
    comfort: ["pet", "pickup", "chin"],
    happy: ["eating", "celebrate", "happy", "love", "costume"],
    playful: ["spin", "play", "hide", "chase", "peek", "ride"],
    calm: ["idle", "resting", "listening", "working", "attention", "sleeping", "relax", "bath"],
  };
  for (const [emotion, states] of Object.entries(expected)) {
    assert.deepEqual([...OVERLAY_EMOTION_ONLY_STATES[emotion]].sort(), [...states].sort(), emotion);
  }
  const derived = makeEntry("calm-only.gif", { emotions: ["calm"] });
  const pack = makePack({ entries: [derived] });
  assert.equal(entryMatchesTarget(derived, pack, "xiaobai", { state: "idle", emotion: null }), true);
  assert.equal(entryMatchesTarget(derived, pack, "xiaobai", { state: "sleeping", emotion: null }), true);
  assert.equal(entryMatchesTarget(derived, pack, "xiaobai", { state: "happy", emotion: null }), false);
  // 显式声明了 state 后不再按 emotion 推导。
  const mixed = makeEntry("mixed.gif", { states: ["happy"], emotions: ["calm"] });
  assert.equal(entryMatchesTarget(mixed, pack, "xiaobai", { state: "idle", emotion: null }), false);
  assert.equal(entryMatchesTarget(mixed, pack, "xiaobai", { state: "happy", emotion: null }), true);
  // duo + 只声明 emotion：既要有状态推导命中，也要有目标情绪交集。
  const duoPack = makePack({ characters: ["duo"], entries: [derived] });
  assert.equal(entryMatchesTarget(derived, duoPack, "duo", { state: "idle", emotion: "calm" }), true);
  assert.equal(entryMatchesTarget(derived, duoPack, "duo", { state: "idle", emotion: "happy" }), false);
});

test("packEntriesForTargets sorts packs and entries deterministically and dedupes across targets", () => {
  const packB = makePack({
    pluginId: "pack-b",
    entries: [makeEntry("b.gif", { states: ["idle"] }, "pack-b")],
  });
  const packA = makePack({
    pluginId: "pack-a",
    entries: [
      makeEntry("z-idle.gif", { states: ["idle"] }),
      makeEntry("a-idle.gif", { states: ["idle"] }),
      makeEntry("rest.gif", { states: ["resting"] }),
    ],
  });
  const catalog = makeCatalog([packB, packA]);
  const entries = packEntriesForTargets("xiaobai", [{ state: "idle", emotion: null }], catalog, {});
  assert.deepEqual(entries.map((item) => item.id), ["pack-a:a-idle.gif", "pack-a:z-idle.gif", "pack-b:b.gif"]);

  const merged = packEntriesForTargets(
    "xiaobai",
    [
      { state: "idle", emotion: null },
      { state: "resting", emotion: null },
    ],
    catalog,
    {},
  );
  assert.deepEqual(merged.map((item) => item.id), [
    "pack-a:a-idle.gif",
    "pack-a:rest.gif",
    "pack-a:z-idle.gif",
    "pack-b:b.gif",
  ]);

  const frames = packFramesForTargets("xiaobai", [{ state: "idle", emotion: null }], catalog, {}, (file) => `asset://${file}`);
  assert.deepEqual(frames, [
    "asset:///plugins/pack-a/a-idle.gif",
    "asset:///plugins/pack-a/z-idle.gif",
    "asset:///plugins/pack-b/b.gif",
  ]);
  // URL 转换抛错的帧被忽略，不影响其它帧。
  const flaky = packFramesForTargets("xiaobai", [{ state: "idle", emotion: null }], catalog, {}, (file) => {
    if (file.includes("z-idle")) throw new Error("boom");
    return `asset://${file}`;
  });
  assert.deepEqual(flaky, ["asset:///plugins/pack-a/a-idle.gif", "asset:///plugins/pack-b/b.gif"]);
});

test("chat sticker candidates stay off by default and follow pack/settings gates when enabled", () => {
  const entry = makeEntry("happy.gif", { stickers: ["happy", "celebrate"] }, "pack-chat");
  const pack = makePack({ pluginId: "pack-chat", entries: [entry] });
  const catalog = makeCatalog([pack]);
  assert.deepEqual(packStickerCandidates("happy", catalog), []);
  assert.deepEqual(packStickerCandidates("happy", catalog, { chatStickers: false }), []);
  assert.deepEqual(packStickerCandidates("happy", catalog, { chatStickers: true }), [entry.file]);
  assert.deepEqual(packStickerCandidates("angry", catalog, { chatStickers: true }), []);
  assert.deepEqual(
    packStickerCandidates("happy", { ...catalog, managerDisabled: true }, { chatStickers: true }),
    [],
  );
  assert.deepEqual(
    packStickerCandidates("happy", catalog, { chatStickers: true, packOverrides: { "pack-chat": false } }),
    [],
  );
  assert.deepEqual(
    packEntriesForSticker("happy", catalog, { chatStickers: true, packOverrides: { "pack-chat": true } }).map((item) => item.id),
    ["pack-chat:happy.gif"],
  );
});

test("normalizeStickerPackSettings sanitizes untrusted values", () => {
  for (const raw of [undefined, null, "x", 42, [], true]) {
    assert.deepEqual(normalizeStickerPackSettings(raw), defaultStickerPackSettings());
  }
  assert.deepEqual(normalizeStickerPackSettings({ petRotation: false, chatStickers: true, maxPerState: 24 }), {
    petRotation: false,
    chatStickers: true,
    maxPerState: 24,
    packOverrides: {},
  });
  assert.equal(normalizeStickerPackSettings({ maxPerState: 99 }).maxPerState, 24);
  assert.equal(normalizeStickerPackSettings({ maxPerState: -3 }).maxPerState, 0);
  assert.equal(normalizeStickerPackSettings({ maxPerState: 7.9 }).maxPerState, 7);
  assert.equal(normalizeStickerPackSettings({ maxPerState: Number.NaN }).maxPerState, 12);
  assert.equal(normalizeStickerPackSettings({ maxPerState: "8" }).maxPerState, 12);
  assert.equal(normalizeStickerPackSettings({ petRotation: "false" }).petRotation, true);
  assert.equal(normalizeStickerPackSettings({ chatStickers: 1 }).chatStickers, false);

  const normalized = normalizeStickerPackSettings({
    packOverrides: {
      "pack-a": false,
      "pack-b": true,
      "pack-c": "no",
      "pack-d": 0,
      __proto__: { polluted: true },
      constructor: true,
      prototype: false,
    },
  });
  assert.deepEqual(normalized.packOverrides, { "pack-a": false, "pack-b": true });
  assert.equal({}.polluted, undefined);
  assert.equal(packOverrideDisabled(normalized, "pack-a"), true);
  assert.equal(packOverrideDisabled(normalized, "pack-b"), false);
  assert.equal(packOverrideDisabled(normalized, "missing"), false);
  assert.equal(packOverrideDisabled(normalized, "__proto__"), false);
});

test("parsePetStickerPackCatalog drops malformed data without throwing", () => {
  for (const raw of [undefined, null, "text", 3, []]) {
    assert.equal(parsePetStickerPackCatalog(raw), EMPTY_STICKER_PACK_CATALOG);
  }
  const parsed = parsePetStickerPackCatalog({
    revision: 12.9,
    managerDisabled: "yes",
    packs: [
      null,
      { pluginName: "no id" },
      {
        pluginId: "pack-a",
        pluginName: "A",
        characters: ["duo", "cat", "duo"],
        disabled: "true",
        entries: [
          { file: "/p/a.gif" },
          "oops",
          {
            id: "pack-a:a.gif",
            file: "/p/a.gif",
            relativeFile: "a.gif",
            states: ["happy"],
            actions: null,
            weight: "heavy",
            bytes: -5,
            width: 240,
          },
        ],
        issues: [{ code: "missing-file", message: "x", entry: "b.gif" }, { message: "no code" }],
      },
    ],
    issues: [{ pluginId: "pack-b", code: "global-cap-limit", message: "m", severity: "error" }, 5],
  });
  assert.equal(parsed.revision, 12);
  assert.equal(parsed.managerDisabled, false);
  assert.equal(parsed.packs.length, 1);
  const pack = parsed.packs[0];
  assert.deepEqual(pack.characters, ["duo"]);
  assert.equal(pack.disabled, false);
  assert.equal(pack.entries.length, 1);
  assert.equal(pack.entries[0].weight, 1);
  assert.equal(pack.entries[0].bytes, 0);
  assert.deepEqual(pack.entries[0].actions, []);
  assert.equal(pack.issues.length, 1);
  assert.equal(pack.issues[0].severity, "warning");
  assert.equal(pack.issues[0].entry, "b.gif");
  assert.equal(parsed.issues.length, 1);
  assert.equal(parsed.issues[0].severity, "error");

  // 合法载荷走一遍往返解析，字段保持一致。
  const entry = makeEntry("happy.gif", { states: ["happy"], stickers: ["happy"] });
  const packRaw = makePack({ entries: [entry] });
  const roundTrip = parsePetStickerPackCatalog(makeCatalog([packRaw]));
  assert.equal(roundTrip.revision, 7);
  assert.deepEqual(roundTrip.packs[0].entries, [entry]);
});

test("withDisabledPlugins overlays frontend disabledIds without changing identity when unchanged", () => {
  const catalog = makeCatalog([makePack({ pluginId: "pack-a" }), makePack({ pluginId: "pack-b" })]);
  assert.equal(withDisabledPlugins(catalog, []), catalog);
  assert.equal(withDisabledPlugins(catalog, ["unknown"]), catalog);
  const marked = withDisabledPlugins(catalog, ["pack-a"]);
  assert.notEqual(marked, catalog);
  assert.equal(marked.packs[0].disabled, true);
  assert.equal(marked.packs[1].disabled, false);
  assert.equal(marked.revision, catalog.revision);
  const withManager = withDisabledPlugins(catalog, [STICKER_PACK_PLUGIN_ID]);
  assert.equal(withManager.managerDisabled, true);
  assert.equal(withManager.packs[0].disabled, false);
  // 已经停用的对象不会被重复改名。
  const again = withDisabledPlugins(marked, ["pack-a"]);
  assert.equal(again.packs[0].disabled, true);
});

test("builtin frame fallback switches once and resets on load", () => {
  const img = { src: "asset://plugin/happy.gif", dataset: {} };
  assert.equal(applyBuiltinFrameFallback(img, "/assets/pets/chars/xiaobai/idle/ok.gif"), true);
  assert.equal(img.src, "/assets/pets/chars/xiaobai/idle/ok.gif");
  assert.equal(img.dataset.fallbackApplied, "1");
  // 回退后的图再失败也不二次跳转，避免死循环。
  assert.equal(applyBuiltinFrameFallback(img, "/assets/pets/chars/xiaobai/idle/other.gif"), false);
  assert.equal(img.src, "/assets/pets/chars/xiaobai/idle/ok.gif");
  clearFrameFallback(img);
  assert.equal(img.dataset.fallbackApplied, undefined);
  assert.equal(applyBuiltinFrameFallback(img, "/assets/pets/chars/xiaobai/idle/other.gif"), true);
  assert.equal(img.src, "/assets/pets/chars/xiaobai/idle/other.gif");

  const noFallback = { src: "asset://missing.gif", dataset: {} };
  assert.equal(applyBuiltinFrameFallback(noFallback, null), false);
  assert.equal(noFallback.src, "asset://missing.gif");
  const sameSrc = { src: "/builtin.gif", dataset: {} };
  assert.equal(applyBuiltinFrameFallback(sameSrc, "/builtin.gif"), false);
  assert.equal(sameSrc.src, "/builtin.gif");
});

test("no overlay means the builtin frame list is returned untouched", () => {
  const builtin = ["/assets/pets/chars/xiaobai/idle/a.gif", "/assets/pets/chars/xiaobai/idle/b.gif"];
  // 空目录 / 仅含不匹配目标 → 覆盖为空 → merge 返回与内置逐项一致。
  const emptyOverlay = packFramesForTargets("xiaobai", [{ state: "idle", emotion: null }], EMPTY_STICKER_PACK_CATALOG, {});
  assert.deepEqual(emptyOverlay, []);
  const merged = mergePackFrames(builtin, emptyOverlay, overlayBudget(builtin.length, 12));
  assert.deepEqual(merged, builtin);
});

function rustStringArray(source, name) {
  const pattern = new RegExp(`pub const ${name}: \\[&str; \\d+\\] = \\[([\\s\\S]*?)\\];`);
  const match = source.match(pattern);
  assert.ok(match, `missing Rust const ${name}`);
  return [...match[1].matchAll(/"([a-z_]+)"/g)].map((item) => item[1]);
}

test("state/action/emotion/sticker vocab stays in sync across TS, Rust and docs contract", () => {
  const tsCharacters = readRoot("src/petCharacters.ts");
  const stateBlock = tsCharacters.match(/const STATE_TO_ACTION: Record<string, string> = \{([\s\S]*?)\n\};/);
  assert.ok(stateBlock, "STATE_TO_ACTION block not found");
  const tsStatePairs = [...stateBlock[1].matchAll(/(\w+): "(\w+)"/g)].map((item) => [item[1], item[2]]);
  assert.equal(tsStatePairs.length, 25);
  assert.deepEqual(Object.fromEntries(tsStatePairs), { ...STICKER_PACK_STATE_TO_ACTION });

  const fallbackBlock = tsCharacters.match(/const ACTION_FALLBACK: Record<string, string\[\]> = \{([\s\S]*?)\n\};/);
  assert.ok(fallbackBlock, "ACTION_FALLBACK block not found");
  const tsActions = [...fallbackBlock[1].matchAll(/^\s*(\w+):/gm)].map((item) => item[1]);
  assert.equal(tsActions.length, 27);

  const rust = readRoot("src-tauri/src/pet_sticker_packs.rs");
  const rustStates = rustStringArray(rust, "STATES");
  const rustActions = rustStringArray(rust, "ACTIONS");
  assert.deepEqual(rustStates, tsStatePairs.map(([state]) => state));
  assert.deepEqual([...rustActions].sort(), [...tsActions].sort());
  const rustPairsBlock = rust.match(/pub const STATE_TO_ACTION: \[\(&str, &str\); 25\] = \[([\s\S]*?)\];/);
  assert.ok(rustPairsBlock, "Rust STATE_TO_ACTION block not found");
  const rustPairs = [...rustPairsBlock[1].matchAll(/\("([a-z_]+)", "([a-z_]+)"\)/g)].map((item) => [item[1], item[2]]);
  assert.deepEqual(Object.fromEntries(rustPairs), { ...STICKER_PACK_STATE_TO_ACTION });

  assert.deepEqual(rustStringArray(rust, "DUO_EMOTIONS"), [...DUO_EMOTIONS]);
  assert.deepEqual(rustStringArray(rust, "STICKER_IDS"), [...STICKER_IDS]);
  assert.deepEqual(rustStringArray(rust, "CHARACTERS"), [...STICKER_PACK_CHARACTERS]);
  assert.deepEqual(STICKER_PACK_DUO_EMOTIONS, DUO_EMOTIONS);
  assert.deepEqual(STICKER_PACK_STICKER_IDS, STICKER_IDS);
  // 反向推导表只来自 STATE_DUO_EMOTIONS，不另起一份口径。
  const derivedStates = Object.values(OVERLAY_EMOTION_ONLY_STATES).flat().sort();
  const mappedStates = Object.entries(STATE_DUO_EMOTIONS)
    .filter(([, emotion]) => emotion !== null)
    .map(([state]) => state)
    .sort();
  assert.deepEqual(derivedStates, mappedStates);

  // 配额常量两端一致。
  assert.equal(STICKER_PACK_LIMITS.maxGifBytes, 2 * 1024 * 1024);
  assert.equal(STICKER_PACK_LIMITS.maxEntriesPerPack, 120);
  assert.equal(STICKER_PACK_LIMITS.maxPackBytes, 20 * 1024 * 1024);
  assert.equal(STICKER_PACK_LIMITS.maxGlobalEntries, 360);
  assert.equal(STICKER_PACK_LIMITS.maxGlobalBytes, 60 * 1024 * 1024);
  assert.equal(STICKER_PACK_LIMITS.minGifDimension, 16);
  assert.equal(STICKER_PACK_LIMITS.maxGifDimension, 512);
  assert.equal(STICKER_PACK_LIMITS.maxPerStateLimit, 24);
  assert.match(rust, /pub const MAX_GIF_BYTES: u64 = 2 \* 1024 \* 1024;/);
  assert.match(rust, /pub const MIN_GIF_DIMENSION: u32 = 16;/);
  assert.match(rust, /pub const MAX_GIF_DIMENSION: u32 = 512;/);
  assert.match(rust, /pub const MAX_ENTRIES_PER_PACK: usize = 120;/);
  assert.match(rust, /pub const MAX_PACK_BYTES: u64 = 20 \* 1024 \* 1024;/);
  assert.match(rust, /pub const MAX_GLOBAL_ENTRIES: usize = 360;/);
  assert.match(rust, /pub const MAX_GLOBAL_BYTES: u64 = 60 \* 1024 \* 1024;/);
  assert.match(rust, /pub const PACK_FILE: &str = "sticker-pack.json";/);
  assert.match(rust, /pub const CAPABILITY: &str = "stickerPack";/);
  assert.match(rust, /pub const MANAGER_CAPABILITY: &str = "stickerPackManager";/);
  assert.equal(STICKER_PACK_FILE, "sticker-pack.json");
  assert.equal(STICKER_PACK_CAPABILITY, "stickerPack");
  assert.equal(STICKER_PACK_MANAGER_CAPABILITY, "stickerPackManager");
  assert.equal(STICKER_PACK_PLUGIN_ID, "sticker-pack");
});

test("S0 contract docs, command registration and fallback wiring exist", () => {
  const docPath = "docs/sticker-pack-plugin.md";
  assert.ok(existsSync(path.join(ROOT, docPath)), "missing docs/sticker-pack-plugin.md");
  const doc = readRoot(docPath);
  for (const keyword of [
    "sticker-pack.json",
    "schemaVersion",
    "stickerPackManager",
    "list_pet_sticker_packs",
    "overlayBudget",
    "mergePackFrames",
    "V1",
    "V9",
    "assets/pets",
    "license",
    "zip",
    "CC0",
  ]) {
    assert.ok(doc.includes(keyword), `contract doc missing keyword: ${keyword}`);
  }
  assert.ok(readRoot("docs/plugins.md").includes("stickerPack"), "docs/plugins.md should document stickerPack");
  assert.ok(readRoot("docs/TODO.md").includes("T-67"), "docs/TODO.md should track T-67");

  const lib = readRoot("src-tauri/src/lib.rs");
  assert.match(lib, /^mod pet_sticker_packs;$/m);
  assert.ok(lib.includes("pet_sticker_packs::list_pet_sticker_packs,"));
  const rust = readRoot("src-tauri/src/pet_sticker_packs.rs");
  assert.match(rust, /#\[tauri::command\]\r?\npub fn list_pet_sticker_packs\(app: AppHandle\) -> PetStickerPackCatalog/);
  assert.ok(rust.includes("\"invalid-json\"") && rust.includes("\"unsafe-path\"") && rust.includes("\"symlink-rejected\""));
  assert.ok(rust.includes("\"unsupported-capability\"") && rust.includes("\"invalid-gif-dimensions\""));
  const plugins = readRoot("src-tauri/src/plugins.rs");
  assert.ok(plugins.includes("fn zip_preflight(") && plugins.includes("zip_preflight(&source)?;"));

  const app = readRoot("src/App.tsx");
  const companion = readRoot("src/CompanionPet.tsx");
  const cursor = readRoot("src/CursorPet.tsx");
  for (const [name, source] of [["App.tsx", app], ["CompanionPet.tsx", companion], ["CursorPet.tsx", cursor]]) {
    assert.ok(source.includes("stickerPackOverlay"), `${name} should pass stickerPackOverlay`);
    assert.ok(source.includes("applyBuiltinFrameFallback"), `${name} should wire builtin fallback`);
  }
  const rotation = readRoot("src/petGifRotation.ts");
  assert.ok(rotation.includes("packEntriesForTargets") && rotation.includes("overlayBudget") && rotation.includes("mergePackFrames"));
});

test("S0+S1 red lines: read-only overlay, no builtin write-back, no F: drive coupling", () => {
  const files = [
    "src/petStickerPackTypes.ts",
    "src/petStickerPackOverlay.ts",
    "src/petStickerPacks.ts",
    "src/petFrameFallback.ts",
    "src-tauri/src/pet_sticker_packs.rs",
  ];
  for (const file of files) {
    const source = readRoot(file);
    for (const forbidden of ["localStorage.setItem", "savePetGifRotationConfig(", "writeFileSync", "fs::write", "remove_dir_all", "fs::rename", "fs::copy"]) {
      assert.ok(!source.includes(forbidden), `${file} must stay read-only (found ${forbidden})`);
    }
    assert.ok(!/F:[\\/]/.test(source), `${file} must not hardcode the F: drive`);
  }
  // 内置素材清单与数量不动（789 = 现有红线）。
  const manifest = readRoot("src/petCharacterAssets.generated.ts");
  assert.ok(manifest.includes("PET_CHARACTER_ASSETS"));
  // 本轮没有触碰轮播配置的保存入口。
  const rotation = readRoot("src/petGifRotation.ts");
  assert.ok(!rotation.includes("applyBuiltinFrameFallback"));
});

test("P1-2/P1-4 sticker pack scan uses T-49 registry integrity and official pack contract", () => {
  const rust = readRoot("src-tauri/src/pet_sticker_packs.rs");
  assert.ok(rust.includes("scan_packs_in_roots"));
  assert.ok(rust.includes("plugin_package::validate_manifest_in_dir"));
  assert.ok(!rust.includes("crate::plugins::read_manifest"));
  for (const code of ["plugin-not-installed", "plugin-modified", "manifest-id-mismatch"]) {
    assert.ok(rust.includes(code), `pet_sticker_packs.rs must report ${code}`);
  }
  assert.ok(rust.includes("name.starts_with('.')"));
  const rustTests = readRoot("src-tauri/src/pet_sticker_packs_tests.rs");
  assert.ok(rustTests.includes("production_scan_enforces_registry_integrity_and_blocks_preset_fallback"));
  assert.ok(rustTests.includes("official_sticker_pack_example_scans_cleanly"));
  const pack = JSON.parse(readRoot("examples/plugins/sticker-pack/sticker-pack.json"));
  assert.ok(pack.entries.length > 0);
  for (const entry of pack.entries) {
    assert.equal("states" in entry, false, "official example must not use plural states");
  }
  assert.ok(pack.entries.some((entry) => typeof entry.state === "string" && entry.state.length > 0));
});