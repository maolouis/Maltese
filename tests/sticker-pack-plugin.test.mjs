// T-67 S5：管理宿主插件 sticker-pack 面板定向单测。
// 运行：node --test tests/sticker-pack-plugin.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  DEFAULT_STICKER_PACK_SETTINGS,
  clearStickerPackOverride,
  normalizeStoredStickerPackSettings,
  readStickerPackSettings,
  resetStickerPackSettings,
  setStickerPackOverride,
  setStickerPackSetting,
} from "../src/plugins/sticker-pack/stickerPackSettings.ts";
import {
  STICKER_PACK_PREVIEW_INITIAL,
  computePackStats,
  entryTargetStates,
  estimateOverlayPercent,
  formatByteSize,
  issueCounts,
  packEffectiveStatus,
  summarizeStickerPacks,
  topStateCounts,
  withPackOverride,
} from "../src/plugins/sticker-pack/stickerPackPanelLogic.ts";
import { OVERLAY_EMOTION_ONLY_STATES } from "../src/petStickerPackOverlay.ts";
import {
  EMPTY_STICKER_PACK_CATALOG,
  STICKER_PACK_PLUGIN_ID,
  withDisabledPlugins,
} from "../src/petStickerPackTypes.ts";
import { TRANSLATIONS } from "../src/i18n/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRoot = (relative) => readFileSync(path.join(ROOT, relative), "utf8");

function makeEntry(overrides = {}) {
  return {
    id: "pack-a:demo/1.gif",
    pluginId: "pack-a",
    file: "C:/plugins/pack-a/demo/1.gif",
    relativeFile: "demo/1.gif",
    states: [],
    actions: [],
    emotions: [],
    stickers: [],
    weight: 1,
    label: "",
    bytes: 100,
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
    pluginPath: "C:/plugins/pack-a",
    packPath: "C:/plugins/pack-a/sticker-pack.json",
    name: "Pack A",
    license: "CC0-1.0",
    source: "self-drawn",
    characters: ["xiaobai"],
    disabled: false,
    entries: [makeEntry()],
    issues: [],
    ...overrides,
  };
}

function makeCatalog(overrides = {}) {
  return { revision: 1, packs: [], issues: [], managerDisabled: false, ...overrides };
}

function makeSettings(overrides = {}) {
  return { petRotation: true, chatStickers: false, maxPerState: 12, packOverrides: {}, ...overrides };
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

test("entry target resolution: explicit states, action reverse lookup, emotion-only derivation", () => {
  assert.deepEqual(entryTargetStates(makeEntry({ states: ["idle"], actions: ["hop"] })), ["celebrate", "idle"]);
  assert.deepEqual(
    entryTargetStates(makeEntry({ emotions: ["happy"] })),
    [...OVERLAY_EMOTION_ONLY_STATES.happy].sort(),
  );
  // 显式声明 state/action 后不再按 emotion 扩散（与覆盖层口径一致）。
  assert.deepEqual(entryTargetStates(makeEntry({ states: ["idle"], emotions: ["happy"] })), ["idle"]);
  assert.deepEqual(entryTargetStates(makeEntry({ states: ["unknown-state"], actions: ["unknown-action"] })), []);
  // 同一状态被 state 与 action 同时命中只计一次。
  assert.deepEqual(entryTargetStates(makeEntry({ states: ["relax"], actions: ["relax"] })), ["relax", "resting"]);
});

test("computePackStats aggregates bytes, per-state counts and chat-tagged entries", () => {
  const pack = makePack({
    entries: [
      makeEntry({ id: "a:1", states: ["idle", "happy"], bytes: 120, stickers: ["heart"] }),
      makeEntry({ id: "a:2", states: ["idle"], bytes: 80, actions: ["relax"] }),
    ],
  });
  const stats = computePackStats(pack);
  assert.equal(stats.entries, 2);
  assert.equal(stats.totalBytes, 200);
  assert.equal(stats.stickerTaggedEntries, 1);
  assert.deepEqual(stats.stateCounts.slice(0, 2), [
    { state: "idle", count: 2 },
    { state: "happy", count: 1 },
  ]);
  const relaxed = Object.fromEntries(stats.stateCounts.map(({ state, count }) => [state, count]));
  assert.equal(relaxed.relax, 1);
  assert.equal(relaxed.resting, 1);
  const top = topStateCounts(stats.stateCounts, 2);
  assert.equal(top.visible.length, 2);
  assert.equal(top.remaining, stats.stateCounts.length - 2);
  assert.equal(STICKER_PACK_PREVIEW_INITIAL, 24);
});

test("summarizeStickerPacks reflects active/disabled/override/settings/managerDisabled and issue counts", () => {
  const packA = makePack({ pluginId: "pack-a", entries: [makeEntry({ bytes: 100 })], issues: [{ pluginId: "pack-a", code: "w1", message: "warn", severity: "warning" }] });
  const packB = makePack({
    pluginId: "pack-b",
    name: "Pack B",
    disabled: true,
    entries: [makeEntry({ id: "pack-b:1", pluginId: "pack-b", bytes: 120 }), makeEntry({ id: "pack-b:2", pluginId: "pack-b", bytes: 180 })],
  });
  const catalog = makeCatalog({
    packs: [packA, packB],
    issues: [
      { pluginId: "", code: "bad", message: "bad", severity: "error" },
      { pluginId: "pack-c", code: "warn", message: "warn", severity: "warning" },
    ],
  });

  assert.deepEqual(summarizeStickerPacks(catalog, makeSettings()), {
    installedPacks: 2,
    activePacks: 1,
    activeEntries: 1,
    activeBytes: 100,
    totalBytes: 400,
    errorCount: 1,
    warningCount: 2,
  });

  // 关总开关 / 上限为 0 / 单包关闭 / 管理插件停用 → 生效帧数归零，但安装统计与占用保留。
  for (const [nextCatalog, nextSettings] of [
    [catalog, makeSettings({ petRotation: false })],
    [catalog, makeSettings({ maxPerState: 0 })],
    [catalog, makeSettings({ packOverrides: { "pack-a": false } })],
    [makeCatalog({ ...catalog, managerDisabled: true }), makeSettings()],
  ]) {
    const summary = summarizeStickerPacks(nextCatalog, nextSettings);
    assert.equal(summary.activePacks, 0);
    assert.equal(summary.activeEntries, 0);
    assert.equal(summary.activeBytes, 0);
    assert.equal(summary.installedPacks, 2);
    assert.equal(summary.totalBytes, 400);
  }

  // 前端停用镜像叠加后立即视为停用（withDisabledPlugins 与原目录双保险）。
  const disabledView = withDisabledPlugins(makeCatalog({ packs: [packA] }), ["pack-a"]);
  assert.equal(summarizeStickerPacks(disabledView, makeSettings()).activePacks, 0);
  assert.equal(summarizeStickerPacks(EMPTY_STICKER_PACK_CATALOG, makeSettings()).installedPacks, 0);
});

test("packEffectiveStatus distinguishes active and every fallback reason", () => {
  const pack = makePack();
  assert.equal(packEffectiveStatus(pack, makeSettings(), false), "active");
  assert.equal(packEffectiveStatus(pack, makeSettings(), true), "manager-disabled");
  assert.equal(packEffectiveStatus(makePack({ disabled: true }), makeSettings(), false), "plugin-disabled");
  assert.equal(packEffectiveStatus(makePack({ entries: [] }), makeSettings(), false), "empty");
  assert.equal(packEffectiveStatus(pack, makeSettings({ packOverrides: { "pack-a": false } }), false), "paused-override");
  assert.equal(packEffectiveStatus(pack, makeSettings({ petRotation: false }), false), "paused-settings");
  assert.equal(packEffectiveStatus(pack, makeSettings({ maxPerState: 0 }), false), "paused-settings");
});

test("withPackOverride and estimateOverlayPercent/formatByteSize/issueCounts pure behavior", () => {
  const base = makeSettings();
  const paused = withPackOverride(base, "pack-a", false);
  assert.deepEqual(paused.packOverrides, { "pack-a": false });
  assert.deepEqual(base.packOverrides, {}, "must not mutate input settings");
  assert.deepEqual(withPackOverride(paused, "pack-a", true).packOverrides, {});
  assert.deepEqual(withPackOverride(base, "  ", false).packOverrides, {});
  assert.deepEqual(withPackOverride(base, "__proto__", false).packOverrides, {});
  assert.equal({}.polluted, undefined);

  assert.equal(estimateOverlayPercent(0), 0);
  assert.equal(estimateOverlayPercent(12), 15);
  assert.equal(estimateOverlayPercent(24), 30);
  assert.equal(estimateOverlayPercent(30), 30);
  assert.equal(estimateOverlayPercent(12, 4), 50);
  assert.equal(estimateOverlayPercent(12, 0), 0);

  assert.equal(formatByteSize(0), "0 B");
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(1024), "1 KB");
  assert.equal(formatByteSize(1536), "1.5 KB");
  assert.equal(formatByteSize(1024 * 1024), "1 MB");
  assert.equal(formatByteSize(20 * 1024 * 1024), "20 MB");

  assert.deepEqual(issueCounts([{ pluginId: "a", code: "x", message: "", severity: "error" }, { pluginId: "a", code: "y", message: "", severity: "warning" }, { pluginId: "a", code: "z", message: "", severity: "warning" }]), { errors: 1, warnings: 2 });
});

test("stickerPackSettings writes only its own namespace and clamps/cleans values", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const storage = memoryStorage();
  const win = new EventTarget();
  win.localStorage = storage;
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  try {
    resetStickerPackSettings();
    assert.deepEqual(readStickerPackSettings(), DEFAULT_STICKER_PACK_SETTINGS);

    setStickerPackSetting("maxPerState", 99);
    assert.equal(readStickerPackSettings().maxPerState, 24);
    setStickerPackSetting("maxPerState", -3);
    assert.equal(readStickerPackSettings().maxPerState, 0);
    setStickerPackSetting("maxPerState", 8.9);
    assert.equal(readStickerPackSettings().maxPerState, 8);

    setStickerPackSetting("petRotation", false);
    setStickerPackSetting("chatStickers", true);
    setStickerPackOverride("pack-a", false);
    assert.deepEqual(readStickerPackSettings(), {
      petRotation: false,
      chatStickers: true,
      maxPerState: 8,
      packOverrides: { "pack-a": false },
    });
    const persisted = JSON.parse(storage.getItem("maltese-plugin-ui-settings-v1"));
    assert.equal(persisted.plugins[STICKER_PACK_PLUGIN_ID].maxPerState, 8);
    assert.equal(persisted.plugins[STICKER_PACK_PLUGIN_ID].packOverrides["pack-a"], false);

    setStickerPackOverride("pack-a", true);
    assert.deepEqual(readStickerPackSettings().packOverrides, {});
    setStickerPackOverride("pack-b", false);
    clearStickerPackOverride("pack-b");
    assert.deepEqual(readStickerPackSettings().packOverrides, {});
    // 危险键在写入前被过滤，不会污染原型。
    setStickerPackOverride("__proto__", false);
    assert.deepEqual(readStickerPackSettings().packOverrides, {});
    assert.equal({}.polluted, undefined);

    // 归一化：坏类型回默认值、强转不会生效、越界钳制、原型链键被剔除。
    const polluted = JSON.parse(
      '{"petRotation":"no","chatStickers":1,"maxPerState":999,"packOverrides":{"ok":false,"bad":"false","__proto__":true}}',
    );
    assert.deepEqual(
      normalizeStoredStickerPackSettings(polluted),
      { petRotation: true, chatStickers: false, maxPerState: 24, packOverrides: { ok: false } },
    );
    assert.equal({}.polluted, undefined);

    // 其它插件命名空间不受「恢复默认」影响。
    setStickerPackSetting("maxPerState", 3);
    setStickerPackOverride("pack-a", false);
    resetStickerPackSettings();
    assert.deepEqual(readStickerPackSettings(), DEFAULT_STICKER_PACK_SETTINGS);
  } finally {
    resetStickerPackSettings();
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  }
});

test("panel source contract: settings intent, switches, refresh, preview lazy loading and fallback actions", () => {
  const main = readRoot("src/plugins/sticker-pack/StickerPackPlugin.tsx");
  const card = readRoot("src/plugins/sticker-pack/StickerPackCard.tsx");
  const actions = readRoot("src/plugins/sticker-pack/stickerPackPluginActions.ts");
  const css = readRoot("src/plugins/sticker-pack/StickerPackPlugin.css");
  const registry = readRoot("src/plugins/pluginHostRegistry.tsx");
  const settingsWindow = readRoot("src/SettingsWindow.tsx");
  const gifSettings = readRoot("src/PetGifRotationSettings.tsx");

  assert.match(registry, /import \{ StickerPackPlugin \} from "\.\/sticker-pack\/StickerPackPlugin"/);
  assert.match(registry, /"sticker-pack": \(onNotice\) => <StickerPackPlugin onNotice=\{onNotice\} \/>/);

  assert.match(main, /usePluginSettingsRequest\(STICKER_PACK_PLUGIN_ID\)/);
  assert.match(main, /consumePluginSettingsRequest\(STICKER_PACK_PLUGIN_ID, settingsRequest\.nonce\)/);
  assert.match(main, /data-plugin-settings="sticker-pack"/);
  assert.match(main, /scrollIntoView\(\{ block: "nearest" \}\)/);
  assert.match(main, /querySelector<HTMLElement>\("button\[role='switch'\]"\)\?\.focus\(\)/);
  assert.match(main, /aria-expanded=\{settingsOpen\}/);
  assert.match(main, /aria-controls="sticker-pack-settings"/);
  assert.match(main, /role="switch"/);
  assert.match(main, /setStickerPackSetting\("petRotation"/);
  assert.match(main, /setStickerPackSetting\("chatStickers"/);
  assert.match(main, /setStickerPackSetting\("maxPerState"/);
  assert.match(main, /resetStickerPackSettings\(\)/);
  assert.match(main, /setStickerPackOverride\(pack\.pluginId, enabled\)/);
  assert.match(main, /refreshPetStickerPackCatalog\(\), refreshPluginCatalog\(\)/);
  assert.match(main, /invoke\("open_plugins_directory"\)/);
  assert.match(main, /usePetStickerPackCatalog\(\)/);
  assert.match(main, /usePluginCatalog\(\)/);
  assert.match(main, /withDisabledPlugins\(catalog, pluginCatalog\.disabledIds\)/);
  assert.match(main, /petAssetTotalCount\(\)/);
  assert.match(main, /type="range"/);
  assert.match(main, /max=\{STICKER_PACK_LIMITS\.maxPerStateLimit\}/);

  // 卡片：来源/license/author、校验问题、预览懒加载、启用/停用/卸载回调。
  assert.match(card, /plugin\?\.author/);
  assert.match(card, /pack\.license/);
  assert.match(card, /pack\.source/);
  assert.match(card, /pack\.issues\.map/);
  assert.match(card, /loading="lazy"/);
  assert.match(card, /STICKER_PACK_PREVIEW_INITIAL/);
  assert.match(card, /onError=\{\(\) => setFailed\(true\)\}/);
  assert.match(card, /role="switch"/);
  assert.match(card, /onToggleOverride/);
  assert.match(card, /onTogglePlugin/);
  assert.match(card, /onRemove/);
  assert.match(card, /copy\.enablePlugin/);
  assert.match(card, /copy\.disablePlugin/);

  // 插件级停用/卸载复用既有命令并触发目录重扫（即时回退内置）。
  assert.match(actions, /invoke\("set_plugin_enabled"/);
  assert.match(actions, /invoke\("remove_plugin"/);
  assert.match(actions, /notifyPluginsChanged\(\)/);
  assert.match(actions, /refreshPluginCatalog\(\), refreshPetStickerPackCatalog\(\)/);
  assert.match(actions, /clearStickerPackOverride\(pluginId\)/);
  assert.match(actions, /forgetPluginDisabled\(pluginId\)/);
  assert.match(actions, /forgetPluginTabPreference\(pluginId\)/);

  // 滚动布局：Tab 页不套第二层滚动，独立插件窗口根节点自己滚动。
  assert.match(css, /\.plugin-window__body > \.sticker-pack-page \{[^}]*overflow-y: auto;/);
  assert.doesNotMatch(css.match(/^\.sticker-pack-page \{[^}]*\}/m)?.[0] ?? "", /overflow-y\s*:/);

  // 插件设置只在插件内部：统一设置窗口与表情轮播设置页不出现任何表情包开关。
  for (const forbidden of ["stickerPack", "sticker-pack", "packOverrides", "maxPerState"]) {
    assert.equal(settingsWindow.includes(forbidden), false, `SettingsWindow.tsx must not mention ${forbidden}`);
    assert.equal(gifSettings.includes(forbidden), false, `PetGifRotationSettings.tsx must not mention ${forbidden}`);
  }
});

test("example plugin is a host-rendered sticker pack manager with a valid CC0 demo pack", () => {
  const pluginDir = path.join(ROOT, "examples/plugins/sticker-pack");
  const plugin = JSON.parse(readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  assert.equal(plugin.id, "sticker-pack");
  assert.equal(plugin.ui, "host");
  assert.equal(plugin.name.trim().length > 0, true);
  // T-71：sticker-pack 作为 v2 Preset 随包分发，能力仅声明数据型 stickerPack；
  // 管理器身份按 id === "sticker-pack" 识别，不再声明 v2 不支持的 stickerPackManager。
  assert.equal(plugin.schemaVersion, 2);
  assert.equal(typeof plugin.license, "string");
  assert.ok(plugin.license.trim().length > 0);
  assert.deepEqual(plugin.capabilities, ["stickerPack"]);
  assert.equal(plugin.capabilities.includes("process"), false);
  assert.deepEqual(plugin.actions ?? [], []);

  const pack = JSON.parse(readFileSync(path.join(pluginDir, "sticker-pack.json"), "utf8"));
  assert.equal(pack.schemaVersion, 1);
  assert.equal(pack.license, "CC0-1.0");
  assert.ok(pack.source.trim().length > 0);
  assert.ok(Array.isArray(pack.characters) && pack.characters.length > 0);
  assert.ok(pack.characters.every((item) => ["xiaobai", "xiaojimao", "duo"].includes(item)));
  assert.ok(Array.isArray(pack.entries) && pack.entries.length >= 1 && pack.entries.length <= 120);
  for (const entry of pack.entries) {
    assert.equal(path.isAbsolute(entry.file), false);
    assert.equal(entry.file.includes(".."), false);
    assert.ok(entry.file.endsWith(".gif"));
    const gifPath = path.join(pluginDir, entry.file);
    assert.ok(existsSync(gifPath), `missing demo gif ${entry.file}`);
    const bytes = readFileSync(gifPath);
    assert.ok(bytes.length > 0 && bytes.length <= 2 * 1024 * 1024);
    const magic = bytes.subarray(0, 6).toString("ascii");
    assert.ok(magic === "GIF87a" || magic === "GIF89a");
    const width = bytes[6] | (bytes[7] << 8);
    const height = bytes[8] | (bytes[9] << 8);
    assert.ok(width >= 16 && width <= 512 && height >= 16 && height <= 512);
    assert.equal(bytes[bytes.length - 1], 0x3b, "GIF must end with trailer 0x3B");
    assert.equal("states" in entry, false, "entry mapping must use singular state, not states");
    assert.ok(
      ["state", "action", "emotion", "sticker"].some((key) => entry[key] !== undefined),
      `entry must map to at least one state/action/emotion/sticker: ${JSON.stringify(entry)}`,
    );
  }
  // 示例包不能引用内置素材目录。
  const rawPack = readFileSync(path.join(pluginDir, "sticker-pack.json"), "utf8");
  assert.equal(rawPack.includes("assets/pets"), false);
  assert.equal(rawPack.includes("assets\\pets"), false);
});

test("i18n stickerPack namespace covers both locales and docs track S5", () => {
  const zh = TRANSLATIONS["zh-CN"].stickerPack;
  const en = TRANSLATIONS.en.stickerPack;
  assert.ok(zh && en && typeof zh === "object" && typeof en === "object");
  assert.deepEqual(Object.keys(zh), Object.keys(en));
  for (const key of ["title", "settingsTitle", "petRotation", "chatStickers", "maxPerState", "uninstall", "previewShow", "validationTitle"]) {
    assert.ok(typeof zh[key] === "string" || typeof zh[key] === "function", `zh missing ${key}`);
    assert.ok(typeof en[key] === "string" || typeof en[key] === "function", `en missing ${key}`);
  }
  assert.match(zh.builtinNote(789), /789/);
  assert.match(en.maxPerStateEstimate(15), /15%/);
  assert.match(en.previewShow(3), /3/);

  const contractDoc = readRoot("docs/sticker-pack-plugin.md");
  for (const keyword of ["S5", 'data-plugin-settings="sticker-pack"', "sticker-pack.zip", "src/plugins/sticker-pack"]) {
    assert.ok(contractDoc.includes(keyword), `contract doc missing S5 keyword: ${keyword}`);
  }
  assert.ok(readRoot("docs/plugins.md").includes("sticker-pack.zip"));
  assert.ok(readRoot("docs/TODO.md").includes("S5"));
  assert.ok(readRoot("tests/release-plugin-scope.test.mjs").includes("sticker-pack.zip"));
});