import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DISABLED_PLUGINS_KEY,
  DISABLED_PLUGINS_MIGRATED_KEY,
  forgetPluginDisabled,
  getPluginCatalogSnapshot,
  isLegacyDisabledMigrated,
  loadDisabledPlugins,
  markLegacyDisabledMigrated,
  mergeDisabledPlugins,
  readLegacyDisabledPlugins,
  reconcileDisabledPluginIds,
  resolveAuthoritativeCatalogDisabled,
  saveDisabledPlugins,
  setPluginDisabled,
} from "../src/pluginCatalog.ts";
import { selectUiTabPlugins } from "../src/tabPreferences.ts";
import { resolvePinnedPageForWindow } from "../src/pinnedPageRegistry.ts";
import {
  applyInstalledCheckToWindow,
  applyPluginRemovedToWindow,
  isPluginBlockedInWindow,
  resolveVerifiedPluginWindowState,
} from "../src/plugins/pluginWindowState.ts";

function makeMemoryStorage(initialDisabled, options = {}) {
  const values = new Map();
  if (initialDisabled !== undefined) {
    values.set(DISABLED_PLUGINS_KEY, JSON.stringify(initialDisabled));
  }
  if (options.migrated) {
    values.set(DISABLED_PLUGINS_MIGRATED_KEY, "1");
  }
  return {
    getItem: (key) => {
      if (options.throwOnRead) throw new Error("SecurityError: read denied");
      return values.has(key) ? values.get(key) : null;
    },
    setItem: (key, value) => {
      if (options.throwOnWrite) throw new Error("QuotaExceededError");
      values.set(key, value);
    },
  };
}

function withMockWindow(initialDisabled, fn, options = {}) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const win = new EventTarget();
  win.localStorage = makeMemoryStorage(initialDisabled, options);
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  try {
    return fn(win.localStorage);
  } finally {
    const writableStorage = makeMemoryStorage(undefined);
    win.localStorage = writableStorage;
    for (const id of [...getPluginCatalogSnapshot().disabledIds]) {
      forgetPluginDisabled(id);
    }
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  }
}

test("P1-1: legacy disabled [A] + disable [B] keeps both locally and reports missing Rust ids", () => {
  withMockWindow(["plugin-a"], (storage) => {
    setPluginDisabled("plugin-b", true);
    assert.deepEqual(loadDisabledPlugins(storage), ["plugin-a", "plugin-b"]);
    assert.deepEqual(getPluginCatalogSnapshot().disabledIds, ["plugin-a", "plugin-b"]);

    assert.deepEqual(
      reconcileDisabledPluginIds([], loadDisabledPlugins(storage), false),
      { disabledIds: ["plugin-a", "plugin-b"], missingInRust: ["plugin-a", "plugin-b"] },
    );
    assert.deepEqual(
      reconcileDisabledPluginIds(["plugin-b"], loadDisabledPlugins(storage), false),
      { disabledIds: ["plugin-b", "plugin-a"], missingInRust: ["plugin-a"] },
    );
  });
});

test("P1-1 Astra 4-step sequence: enable A then uninstall B across independent WebView state keeps A enabled and pinned", () => {
  withMockWindow(["plugin-a", "plugin-b"], (storage) => {
    let rustDisabled = ["plugin-a", "plugin-b"];
    const step1 = reconcileDisabledPluginIds(
      rustDisabled,
      loadDisabledPlugins(storage),
      isLegacyDisabledMigrated(storage),
    );
    assert.deepEqual(step1.disabledIds, ["plugin-a", "plugin-b"]);
    assert.equal(markLegacyDisabledMigrated(storage).ok, true);
    assert.equal(isLegacyDisabledMigrated(storage), true);

    setPluginDisabled("plugin-a", false);
    rustDisabled = rustDisabled.filter((id) => id !== "plugin-a");
    assert.deepEqual(loadDisabledPlugins(storage), ["plugin-b"]);
    assert.deepEqual(rustDisabled, ["plugin-b"]);

    rustDisabled = rustDisabled.filter((id) => id !== "plugin-b");
    forgetPluginDisabled("plugin-b");
    assert.deepEqual(loadDisabledPlugins(storage), []);
    assert.deepEqual(rustDisabled, []);

    const step4 = reconcileDisabledPluginIds(
      rustDisabled,
      loadDisabledPlugins(storage),
      isLegacyDisabledMigrated(storage),
    );
    assert.deepEqual(step4, { disabledIds: [], missingInRust: [] });

    assert.deepEqual(
      reconcileDisabledPluginIds([], ["plugin-a"], true),
      { disabledIds: [], missingInRust: [] },
    );

    const outcome = resolvePinnedPageForWindow({
      pageId: "plugin:plugin-a",
      plugins: [{ id: "plugin-a", name: "Plugin A", ui: "C:\\plugins\\plugin-a\\index.html", path: "C:\\plugins\\plugin-a" }],
      disabledIds: step4.disabledIds,
    });
    assert.equal(outcome.activePageId, "plugin:plugin-a");
    assert.equal(outcome.fallback, null);

    assert.deepEqual(loadDisabledPlugins(storage), []);
    forgetPluginDisabled("plugin-b");
    assert.deepEqual(loadDisabledPlugins(storage), []);
  });
});

test("P1-1 Astra 6e3b13a #1: fallback WebView2 profile before migration preserves primary [A] and migrates once back on primary", () => {
  const primaryStorage = makeMemoryStorage(["plugin-a"]);
  const fallbackStorage = makeMemoryStorage(undefined);
  const pluginA = {
    id: "plugin-a",
    name: "Plugin A",
    builtin: false,
    ui: "C:\\plugins\\plugin-a\\index.html",
    path: "C:\\plugins\\plugin-a",
  };

  // 1. 首次升级命中备用 WebView2 配置目录（读得 []，Rust disabled_migrated=false）。
  const fallbackRead = readLegacyDisabledPlugins(fallbackStorage);
  assert.deepEqual(fallbackRead, { ok: true, ids: [], error: null });
  const fallbackCatalog = resolveAuthoritativeCatalogDisabled({
    rustState: { disabledIds: [], migrated: false, fallbackProfile: true },
    localRead: fallbackRead,
    currentSnapshotDisabled: [],
    localMigrated: isLegacyDisabledMigrated(fallbackStorage),
    saveMirror: (ids) => saveDisabledPlugins(ids, fallbackStorage),
    markMigrated: () => markLegacyDisabledMigrated(fallbackStorage),
  });
  assert.equal(fallbackCatalog.migrated, false);
  assert.equal(fallbackCatalog.fallbackProfile, true);
  assert.match(fallbackCatalog.repairError ?? "", /备用配置/);
  assert.equal(isLegacyDisabledMigrated(fallbackStorage), false);
  // 主配置存储里的 ["plugin-a"] 绝对未被清空。
  assert.deepEqual(readLegacyDisabledPlugins(primaryStorage).ids, ["plugin-a"]);

  // 2. 切回主 WebView2 配置：成功读出 ["plugin-a"]，一次性迁入 Rust 并置 migrated=true。
  const primaryRead = readLegacyDisabledPlugins(primaryStorage);
  assert.deepEqual(primaryRead, { ok: true, ids: ["plugin-a"], error: null });
  const rustMigratedState = {
    disabledIds: primaryRead.ids,
    migrated: true,
    fallbackProfile: false,
  };
  const backOnPrimary = resolveAuthoritativeCatalogDisabled({
    rustState: rustMigratedState,
    localRead: primaryRead,
    currentSnapshotDisabled: [],
    localMigrated: isLegacyDisabledMigrated(primaryStorage),
    saveMirror: (ids) => saveDisabledPlugins(ids, primaryStorage),
    markMigrated: () => markLegacyDisabledMigrated(primaryStorage),
  });
  assert.equal(backOnPrimary.migrated, true);
  assert.deepEqual(backOnPrimary.disabledIds, ["plugin-a"]);
  assert.equal(isLegacyDisabledMigrated(primaryStorage), true);

  // 主窗、固定窗与独立窗均持续拦截 A（即使后续再次切回备用配置）。
  assert.deepEqual(selectUiTabPlugins([pluginA], backOnPrimary.disabledIds), []);
  const pinnedOutcome = resolvePinnedPageForWindow({
    pageId: "plugin:plugin-a",
    plugins: [pluginA],
    disabledIds: backOnPrimary.disabledIds,
  });
  assert.equal(pinnedOutcome.resolution.status, "disabled");
  assert.equal(pinnedOutcome.activePageId, "builtin:assistant");

  const standaloneOnLaterFallback = resolveVerifiedPluginWindowState({
    targetId: "plugin-a",
    section: "settings",
    installedPlugins: [pluginA],
    rustDisabledIds: rustMigratedState.disabledIds,
    rustMigrated: true,
    localDisabledIds: [],
    fallbackDisabledIds: [],
  });
  assert.equal(standaloneOnLaterFallback.blocked, true);
});

test("P1-1 Astra 6e3b13a #2: first localStorage.getItem error blocks premature migration until storage recovers", () => {
  const brokenReadStorage = makeMemoryStorage(["plugin-a"], { throwOnRead: true });
  const brokenRead = readLegacyDisabledPlugins(brokenReadStorage);
  assert.equal(brokenRead.ok, false);
  assert.match(brokenRead.error ?? "", /SecurityError/);

  // 读取异常时禁止将 Rust 置为 migrated=true。
  const pendingCatalog = resolveAuthoritativeCatalogDisabled({
    rustState: { disabledIds: [], migrated: false, fallbackProfile: false },
    localRead: brokenRead,
    currentSnapshotDisabled: [],
    localMigrated: false,
    saveMirror: (ids) => saveDisabledPlugins(ids, brokenReadStorage),
    markMigrated: () => markLegacyDisabledMigrated(brokenReadStorage),
  });
  assert.equal(pendingCatalog.migrated, false);
  assert.match(pendingCatalog.repairError ?? "", /读取失败/);

  // 恢复可读后，原 [A] 正常读出并迁入 Rust。
  const recoveredStorage = makeMemoryStorage(["plugin-a"]);
  const recoveredRead = readLegacyDisabledPlugins(recoveredStorage);
  assert.deepEqual(recoveredRead, { ok: true, ids: ["plugin-a"], error: null });
  const finalized = resolveAuthoritativeCatalogDisabled({
    rustState: { disabledIds: recoveredRead.ids, migrated: true, fallbackProfile: false },
    localRead: recoveredRead,
    currentSnapshotDisabled: pendingCatalog.disabledIds,
    localMigrated: false,
    saveMirror: (ids) => saveDisabledPlugins(ids, recoveredStorage),
    markMigrated: () => markLegacyDisabledMigrated(recoveredStorage),
  });
  assert.equal(finalized.migrated, true);
  assert.deepEqual(finalized.disabledIds, ["plugin-a"]);
});

test("P1-1: storage unavailable or persistent write failure never returns ok and keeps Rust authority across reloads", () => {
  const unavailableRead = readLegacyDisabledPlugins(null);
  assert.equal(unavailableRead.ok, false);
  const unavailableSave = saveDisabledPlugins(["plugin-a"], null);
  assert.equal(unavailableSave.ok, false);
  assert.match(unavailableSave.error, /不可用/);
  const unavailableMark = markLegacyDisabledMigrated(null);
  assert.equal(unavailableMark.ok, false);
  assert.match(unavailableMark.error, /不可用/);

  withMockWindow([], (storage) => {
    const pluginA = {
      id: "orca-monitor",
      name: "Orca 监控",
      builtin: false,
      ui: "host",
      section: "settings",
    };

    const writeErr = saveDisabledPlugins(["orca-monitor"], storage);
    assert.equal(writeErr.ok, false);
    const toggleResult = setPluginDisabled("orca-monitor", true);
    assert.equal(toggleResult.ok, false);
    assert.deepEqual(loadDisabledPlugins(storage), []);

    const standaloneReload = resolveVerifiedPluginWindowState({
      targetId: "orca-monitor",
      section: "settings",
      installedPlugins: [pluginA],
      rustDisabledIds: ["orca-monitor"],
      rustMigrated: true,
      localDisabledIds: loadDisabledPlugins(storage),
      fallbackDisabledIds: [],
    });
    assert.equal(standaloneReload.blocked, true);
    assert.equal(standaloneReload.shouldRequestSettings, false);
    assert.deepEqual(standaloneReload.disabledIds, ["orca-monitor"]);

    const mainReload = resolveAuthoritativeCatalogDisabled({
      rustState: { disabledIds: ["orca-monitor"], migrated: true, fallbackProfile: false },
      localRead: readLegacyDisabledPlugins(storage),
      currentSnapshotDisabled: [],
      localMigrated: true,
      saveMirror: (ids) => saveDisabledPlugins(ids, storage),
      markMigrated: () => markLegacyDisabledMigrated(storage),
    });
    assert.deepEqual(mainReload.disabledIds, ["orca-monitor"]);
    assert.match(mainReload.repairError ?? "", /本地镜像修复失败/);
    assert.deepEqual(selectUiTabPlugins([pluginA], mainReload.disabledIds), []);

    // 显式启用 A 后，即使本地存储仍包含陈旧值，已迁移状态下也不得重新停用 A。
    const afterEnableMain = resolveAuthoritativeCatalogDisabled({
      rustState: { disabledIds: [], migrated: true, fallbackProfile: false },
      localRead: { ok: true, ids: ["orca-monitor"], error: null },
      currentSnapshotDisabled: mainReload.disabledIds,
      localMigrated: true,
      saveMirror: (ids) => saveDisabledPlugins(ids, storage),
      markMigrated: () => markLegacyDisabledMigrated(storage),
    });
    assert.deepEqual(afterEnableMain.disabledIds, []);
    assert.equal(selectUiTabPlugins([pluginA], afterEnableMain.disabledIds).length, 1);

    const afterEnableWindow = resolveVerifiedPluginWindowState({
      targetId: "orca-monitor",
      section: "settings",
      installedPlugins: [pluginA],
      rustDisabledIds: [],
      rustMigrated: true,
      localDisabledIds: ["orca-monitor"],
      fallbackDisabledIds: ["orca-monitor"],
    });
    assert.equal(afterEnableWindow.blocked, false);
    assert.equal(afterEnableWindow.shouldRequestSettings, true);
  }, { migrated: true, throwOnWrite: true });
});

test("P1-1: local migration flag write failure followed by enable A never lets PinnedPanel re-submit stale A", () => {
  withMockWindow(["plugin-a"], (storage) => {
    const markFailed = markLegacyDisabledMigrated(storage);
    assert.equal(markFailed.ok, false);
    assert.equal(isLegacyDisabledMigrated(storage), false);
    assert.deepEqual(loadDisabledPlugins(storage), ["plugin-a"]);

    const pinnedReconciled = reconcileDisabledPluginIds(
      [],
      loadDisabledPlugins(storage),
      true,
    );
    assert.deepEqual(pinnedReconciled, { disabledIds: [], missingInRust: [] });

    const catalogResolved = resolveAuthoritativeCatalogDisabled({
      rustState: { disabledIds: [], migrated: true, fallbackProfile: false },
      localRead: readLegacyDisabledPlugins(storage),
      currentSnapshotDisabled: [],
      localMigrated: isLegacyDisabledMigrated(storage),
      saveMirror: (ids) => saveDisabledPlugins(ids, storage),
      markMigrated: () => markLegacyDisabledMigrated(storage),
    });
    assert.deepEqual(catalogResolved.disabledIds, []);
    assert.match(catalogResolved.repairError ?? "", /迁移标记写入失败/);
  }, { throwOnWrite: true });
});

test("P1-1: sync failure rollback restores pre-toggle disabled state", () => {
  withMockWindow(["plugin-a"], (storage) => {
    const wasDisabled = getPluginCatalogSnapshot().disabledIds.includes("plugin-b");
    assert.equal(wasDisabled, false);

    setPluginDisabled("plugin-b", true);
    assert.deepEqual(loadDisabledPlugins(storage), ["plugin-a", "plugin-b"]);
    setPluginDisabled("plugin-b", wasDisabled);
    assert.deepEqual(loadDisabledPlugins(storage), ["plugin-a"]);
    assert.deepEqual(getPluginCatalogSnapshot().disabledIds, ["plugin-a"]);

    assert.deepEqual(mergeDisabledPlugins(["plugin-a"], ["plugin-a", "", "plugin-c"]), [
      "plugin-a",
      "plugin-c",
    ]);
  });
});

test("P1-1: PluginsPanel keeps disabled during remove_plugin and PluginWindow invalidates on removal", () => {
  const pluginsPanel = readFileSync(new URL("../src/PluginsPanel.tsx", import.meta.url), "utf8");
  const pinnedPanel = readFileSync(new URL("../src/PinnedPanel.tsx", import.meta.url), "utf8");
  const pluginWindow = readFileSync(new URL("../src/plugins/PluginWindow.tsx", import.meta.url), "utf8");
  const pluginCatalog = readFileSync(new URL("../src/pluginCatalog.ts", import.meta.url), "utf8");
  const pinnedWindowRs = readFileSync(new URL("../src-tauri/src/pinned_window.rs", import.meta.url), "utf8");
  const guardRs = readFileSync(new URL("../src-tauri/src/webview_profile_guard.rs", import.meta.url), "utf8");

  const removeStart = pluginsPanel.indexOf("const remove = async");
  const toggleStart = pluginsPanel.indexOf("const toggle = async");
  const removeBody = pluginsPanel.slice(removeStart, toggleStart);
  const invokePos = removeBody.indexOf('invoke("remove_plugin"');
  const forgetPos = removeBody.indexOf("forgetPluginDisabled(plugin.id)");
  assert.ok(invokePos > 0 && forgetPos > invokePos, "forgetPluginDisabled 只能在 remove_plugin 之后调用");

  assert.match(pluginsPanel, /setPluginDisabled\(plugin\.id,\s*wasDisabled\)/);
  assert.match(pluginsPanel, /!localSave\.ok/);
  assert.match(pluginsPanel, /catalog\.disabledError/);
  assert.match(pluginsPanel, /finalizeMigration/);

  assert.doesNotMatch(pinnedPanel, /forgetPluginDisabled/);
  assert.match(pinnedPanel, /fetchRustDisabledState/);
  assert.match(pinnedPanel, /reconcileDisabledPluginIds\(rustState\.disabledIds,\s*legacyRead\.ids,\s*migrated\)/);
  assert.match(pinnedPanel, /!rustState\.migrated && !fallbackProfile && legacyRead\.ok/);
  assert.match(pinnedPanel, /payload\.state === "removed" \|\| payload\.persisted === false/);

  assert.match(pluginCatalog, /get_disabled_plugin_state/);
  assert.match(pluginCatalog, /readLegacyDisabledPlugins/);
  assert.match(pluginCatalog, /!rustState\.migrated && !rustState\.fallbackProfile && localRead\.ok/);

  assert.match(guardRs, /pub fn is_fallback_webview_profile\(\) -> bool/);
  assert.match(pinnedWindowRs, /is_fallback_webview_profile\(\)/);
  assert.match(pinnedWindowRs, /pub fallback_profile: bool/);

  assert.match(pluginWindow, /verifyAndOpenPlugin/);
  assert.match(pluginWindow, /fetchRustDisabledState/);
  assert.match(pluginWindow, /maltese-plugin-state-changed/);
  assert.match(pluginWindow, /PLUGINS_CHANGED_EVENT/);
  assert.match(pluginWindow, /applyPluginRemovedToWindow/);
  assert.match(pluginWindow, /applyInstalledCheckToWindow/);

  const openPlugin = {
    id: "orca-monitor",
    name: "Orca 监控",
    builtin: false,
    ui: "host",
    section: null,
  };
  assert.equal(isPluginBlockedInWindow(openPlugin, ["orca-monitor"]), true);
  assert.deepEqual(applyPluginRemovedToWindow(openPlugin, "other-plugin"), {
    plugin: openPlugin,
    invalidated: false,
  });
  assert.deepEqual(applyPluginRemovedToWindow(openPlugin, "orca-monitor"), {
    plugin: null,
    invalidated: true,
  });
  assert.deepEqual(applyInstalledCheckToWindow(openPlugin, ["relation"]), {
    plugin: null,
    invalidated: true,
  });
  assert.deepEqual(applyInstalledCheckToWindow(openPlugin, ["orca-monitor"]), {
    plugin: openPlugin,
    invalidated: false,
  });
});

test("P1-2: pluginHostRegistry and PinnedPanel use null-prototype lookups and error boundaries", () => {
  const hostRegistry = readFileSync(
    new URL("../src/plugins/pluginHostRegistry.tsx", import.meta.url),
    "utf8",
  );
  const pinnedPanel = readFileSync(new URL("../src/PinnedPanel.tsx", import.meta.url), "utf8");

  assert.match(hostRegistry, /Object\.create\(null\)/);
  assert.match(hostRegistry, /Object\.prototype\.hasOwnProperty\.call\(HOST_PLUGIN_RENDERERS,\s*id\)/);
  assert.match(hostRegistry, /typeof renderer === "function"/);
  assert.doesNotMatch(hostRegistry, /\bid in HOST_PLUGIN_RENDERERS\b/);

  assert.match(pinnedPanel, /class PinnedTabsBoundary extends Component/);
  assert.match(pinnedPanel, /class PinnedPanelBoundary extends Component/);
  assert.match(pinnedPanel, /typeof value === "string"/);
  assert.match(pinnedPanel, /BUILTIN_PINNED_PAGES\.map/);
});
