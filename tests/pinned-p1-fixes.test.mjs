import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DISABLED_PLUGINS_KEY,
  forgetPluginDisabled,
  getPluginCatalogSnapshot,
  loadDisabledPlugins,
  mergeDisabledPlugins,
  reconcileDisabledPluginIds,
  setPluginDisabled,
} from "../src/pluginCatalog.ts";

function withMockWindow(initialDisabled, fn) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const values = new Map();
  if (initialDisabled !== undefined) {
    values.set(DISABLED_PLUGINS_KEY, JSON.stringify(initialDisabled));
  }
  const win = new EventTarget();
  win.localStorage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, value),
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  try {
    return fn(win.localStorage, values);
  } finally {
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

    // 即使 Rust 只收到了 B 或为空，合并对账也保留 A 且标出需要补同步给 Rust 的 id。
    assert.deepEqual(
      reconcileDisabledPluginIds([], loadDisabledPlugins(storage)),
      { disabledIds: ["plugin-a", "plugin-b"], missingInRust: ["plugin-a", "plugin-b"] },
    );
    assert.deepEqual(
      reconcileDisabledPluginIds(["plugin-b"], loadDisabledPlugins(storage)),
      { disabledIds: ["plugin-b", "plugin-a"], missingInRust: ["plugin-a"] },
    );
  });
});

test("P1-1: sync failure rollback restores pre-toggle disabled state", () => {
  withMockWindow(["plugin-a"], (storage) => {
    const wasDisabled = getPluginCatalogSnapshot().disabledIds.includes("plugin-b");
    assert.equal(wasDisabled, false);

    // 模拟 optimistic 写入后 Rust 同步失败并回滚。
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

test("P1-1: PluginsPanel and PinnedPanel wire full sync, uninstall cleanup and rollback", () => {
  const pluginsPanel = readFileSync(new URL("../src/PluginsPanel.tsx", import.meta.url), "utf8");
  const pinnedPanel = readFileSync(new URL("../src/PinnedPanel.tsx", import.meta.url), "utf8");

  assert.match(pluginsPanel, /disabledIds:\s*nextDisabledIds/);
  assert.match(pluginsPanel, /setPluginDisabled\(plugin\.id,\s*wasDisabled\)/);
  assert.match(pluginsPanel, /if\s*\(wasDisabled\)\s*forgetPluginDisabled\(plugin\.id\)/);
  assert.match(pluginsPanel, /if\s*\(wasDisabled\)\s*setPluginDisabled\(plugin\.id,\s*true\)/);

  assert.match(pinnedPanel, /reconcileDisabledPluginIds\(disabled,\s*legacyDisabledIds\(\)\)/);
  assert.match(pinnedPanel, /sync_disabled_plugins/);
  assert.match(pinnedPanel, /payload\.state === "removed"/);
  assert.match(pinnedPanel, /forgetPluginDisabled\(changedId\)/);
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
