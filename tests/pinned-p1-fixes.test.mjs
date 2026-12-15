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

function withMockWindow(initialDisabled, fn, options = {}) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const values = new Map();
  if (initialDisabled !== undefined) {
    values.set(DISABLED_PLUGINS_KEY, JSON.stringify(initialDisabled));
  }
  if (options.migrated) {
    values.set(DISABLED_PLUGINS_MIGRATED_KEY, "1");
  }
  const win = new EventTarget();
  win.localStorage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => {
      if (options.throwOnWrite) throw new Error("QuotaExceededError");
      values.set(key, value);
    },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  try {
    return fn(win.localStorage, values);
  } finally {
    const writableValues = new Map();
    win.localStorage = {
      getItem: (key) => (writableValues.has(key) ? writableValues.get(key) : null),
      setItem: (key, value) => writableValues.set(key, value),
    };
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

test("P1-1: storage unavailable or persistent write failure never returns ok and keeps Rust authority across reloads", () => {
  // 1. storage 不可获取时写操作绝不伪报成功。
  const unavailableSave = saveDisabledPlugins(["plugin-a"], null);
  assert.equal(unavailableSave.ok, false);
  assert.match(unavailableSave.error, /不可用/);
  const unavailableMark = markLegacyDisabledMigrated(null);
  assert.equal(unavailableMark.ok, false);
  assert.match(unavailableMark.error, /不可用/);

  // 2. 已迁移状态下 localStorage 写入及修复持续失败，停用已入主栏且独立窗已打开的 A：
  //    分别验证独立窗重载/恢复、主窗重载刷新、重启三条路径持续拦截 A 直至显式启用。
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

    // 路径一：独立窗同进程重载后通过 get_active_plugin 恢复，本地镜像为空但 Rust 权威表含 A。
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

    // 路径二 & 三：主窗重载刷新 / 应用重启后，即使内存变量重置且修复 localStorage 继续失败，
    // 仍以 Rust 权威停用表为准，主栏 tab 与 PluginsPanel 均持续拦截 A。
    const mainReload = resolveAuthoritativeCatalogDisabled({
      rustState: { disabledIds: ["orca-monitor"], migrated: true },
      localDisabled: loadDisabledPlugins(storage),
      currentSnapshotDisabled: [],
      localMigrated: true,
      saveMirror: (ids) => saveDisabledPlugins(ids, storage),
      markMigrated: () => markLegacyDisabledMigrated(storage),
    });
    assert.deepEqual(mainReload.disabledIds, ["orca-monitor"]);
    assert.match(mainReload.repairError ?? "", /本地镜像修复失败/);
    assert.deepEqual(selectUiTabPlugins([pluginA], mainReload.disabledIds), []);

    // 显式启用 A 后，Rust 清空，主窗和独立窗恢复可用。
    const afterEnableMain = resolveAuthoritativeCatalogDisabled({
      rustState: { disabledIds: [], migrated: true },
      localDisabled: loadDisabledPlugins(storage),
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
      localDisabledIds: [],
      fallbackDisabledIds: ["orca-monitor"],
    });
    assert.equal(afterEnableWindow.blocked, false);
    assert.equal(afterEnableWindow.shouldRequestSettings, true);
  }, { migrated: true, throwOnWrite: true });
});

test("P1-1: local migration flag write failure followed by enable A never lets PinnedPanel re-submit stale A", () => {
  withMockWindow(["plugin-a"], (storage) => {
    // 模拟本地标记写入失败，本地旧镜像仍保留 ["plugin-a"]，但 Rust 已记录 migrated=true 并已显式启用 A（disabledIds=[]）。
    const markFailed = markLegacyDisabledMigrated(storage);
    assert.equal(markFailed.ok, false);
    assert.equal(isLegacyDisabledMigrated(storage), false);
    assert.deepEqual(loadDisabledPlugins(storage), ["plugin-a"]);

    // 固定窗后续刷新拿到 Rust { disabledIds: [], migrated: true } 时，不得再将旧 A 提交/写回 Rust。
    const pinnedReconciled = reconcileDisabledPluginIds(
      [],
      loadDisabledPlugins(storage),
      true,
    );
    assert.deepEqual(pinnedReconciled, { disabledIds: [], missingInRust: [] });

    const catalogResolved = resolveAuthoritativeCatalogDisabled({
      rustState: { disabledIds: [], migrated: true },
      localDisabled: loadDisabledPlugins(storage),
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

  const removeStart = pluginsPanel.indexOf("const remove = async");
  const toggleStart = pluginsPanel.indexOf("const toggle = async");
  const removeBody = pluginsPanel.slice(removeStart, toggleStart);
  const invokePos = removeBody.indexOf('invoke("remove_plugin"');
  const forgetPos = removeBody.indexOf("forgetPluginDisabled(plugin.id)");
  assert.ok(invokePos > 0 && forgetPos > invokePos, "forgetPluginDisabled 只能在 remove_plugin 之后调用");

  assert.match(pluginsPanel, /setPluginDisabled\(plugin\.id,\s*wasDisabled\)/);
  assert.match(pluginsPanel, /!localSave\.ok/);
  assert.match(pluginsPanel, /catalog\.disabledError/);

  assert.doesNotMatch(pinnedPanel, /forgetPluginDisabled/);
  assert.match(pinnedPanel, /get_disabled_plugin_state/);
  assert.match(pinnedPanel, /reconcileDisabledPluginIds\(rustState\.disabledIds,\s*legacy,\s*migrated\)/);
  assert.match(pinnedPanel, /payload\.state === "removed" \|\| payload\.persisted === false/);

  assert.match(pluginCatalog, /get_disabled_plugin_state/);
  assert.match(pluginCatalog, /resolveAuthoritativeCatalogDisabled/);

  assert.match(pluginWindow, /verifyAndOpenPlugin/);
  assert.match(pluginWindow, /get_disabled_plugin_state/);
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
