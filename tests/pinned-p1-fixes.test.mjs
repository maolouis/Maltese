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
  saveDisabledPlugins,
  setPluginDisabled,
} from "../src/pluginCatalog.ts";
import { resolvePinnedPageForWindow } from "../src/pinnedPageRegistry.ts";
import {
  applyInstalledCheckToWindow,
  applyPluginRemovedToWindow,
  isPluginBlockedInWindow,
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
    // Clear in-memory snapshot without letting cleanup fail on throwOnWrite mocks.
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

    // 未完成迁移前，即使 Rust 只收到了 B 或为空，合并对账也保留 A 且标出需要补同步给 Rust 的 id。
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
    // 1. 首次打开固定窗，初始停用 A、B，完成一次性 Rust 迁移标记。
    let rustDisabled = ["plugin-a", "plugin-b"];
    const step1 = reconcileDisabledPluginIds(
      rustDisabled,
      loadDisabledPlugins(storage),
      isLegacyDisabledMigrated(storage),
    );
    assert.deepEqual(step1.disabledIds, ["plugin-a", "plugin-b"]);
    assert.equal(markLegacyDisabledMigrated(storage), true);
    assert.equal(isLegacyDisabledMigrated(storage), true);

    // 2. 主窗启用 A 并固定 A：模拟主窗模块快照先存在 [A,B]，启用 A 后两端只剩 B。
    setPluginDisabled("plugin-a", false);
    rustDisabled = rustDisabled.filter((id) => id !== "plugin-a");
    assert.deepEqual(loadDisabledPlugins(storage), ["plugin-b"]);
    assert.deepEqual(rustDisabled, ["plugin-b"]);

    // 3. 主窗确认卸载 B：Rust 与本地依次移除 B。
    rustDisabled = rustDisabled.filter((id) => id !== "plugin-b");
    forgetPluginDisabled("plugin-b");
    assert.deepEqual(loadDisabledPlugins(storage), []);
    assert.deepEqual(rustDisabled, []);

    // 4. 固定窗处理 removed(B) 并刷新：即使存在旧存储差异，迁移已完成不再反向复活 A，
    // 且固定窗不再调用 forgetPluginDisabled 拿旧快照回写 localStorage。
    const step4 = reconcileDisabledPluginIds(
      rustDisabled,
      loadDisabledPlugins(storage),
      isLegacyDisabledMigrated(storage),
    );
    assert.deepEqual(step4, { disabledIds: [], missingInRust: [] });

    // 验证即使本地残留未清理的 A（例如另一窗口写盘失败），迁移完成后仍以 Rust 已提交态为准。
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

    // 额外校验：forgetPluginDisabled 在本地只剩 [] 时不会把旧模块快照里的 plugin-a 写回 localStorage。
    assert.deepEqual(loadDisabledPlugins(storage), []);
    forgetPluginDisabled("plugin-b");
    assert.deepEqual(loadDisabledPlugins(storage), []);
  });
});

test("P1-1: localStorage write failure returns explicit error instead of silently swallowing", () => {
  withMockWindow(["plugin-a"], (storage) => {
    const failed = saveDisabledPlugins(["plugin-a", "plugin-b"], storage);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /QuotaExceededError/);

    const toggleResult = setPluginDisabled("plugin-b", true);
    assert.equal(toggleResult.ok, false);
    assert.deepEqual(getPluginCatalogSnapshot().disabledIds, ["plugin-a", "plugin-b"]);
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

  // 卸载前绝不能调用 forgetPluginDisabled；必须放在 invoke("remove_plugin") 之后。
  const removeStart = pluginsPanel.indexOf("const remove = async");
  const toggleStart = pluginsPanel.indexOf("const toggle = async");
  const removeBody = pluginsPanel.slice(removeStart, toggleStart);
  const invokePos = removeBody.indexOf('invoke("remove_plugin"');
  const forgetPos = removeBody.indexOf("forgetPluginDisabled(plugin.id)");
  assert.ok(invokePos > 0 && forgetPos > invokePos, "forgetPluginDisabled 只能在 remove_plugin 之后调用");

  assert.match(pluginsPanel, /setPluginDisabled\(plugin\.id,\s*wasDisabled\)/);
  assert.match(pluginsPanel, /!localSave\.ok/);

  // 固定窗不得再调用 forgetPluginDisabled 拿未订阅快照回写共享存储。
  assert.doesNotMatch(pinnedPanel, /forgetPluginDisabled/);
  assert.match(pinnedPanel, /reconcileDisabledPluginIds\(disabled,\s*legacyDisabledIds\(\),\s*migrated\)/);
  assert.match(pinnedPanel, /markLegacyDisabledMigrated/);
  assert.match(pinnedPanel, /payload\.state === "removed" \|\| payload\.persisted === false/);

  // 独立插件窗必须监听卸载事件并核实安装态。
  assert.match(pluginWindow, /maltese-plugin-state-changed/);
  assert.match(pluginWindow, /PLUGINS_CHANGED_EVENT/);
  assert.match(pluginWindow, /get_disabled_plugins/);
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
