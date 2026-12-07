import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DISABLED_PLUGINS_KEY,
  forgetPluginDisabled,
  getPluginCatalogSnapshot,
  loadDisabledPlugins,
  setPluginDisabled,
} from "../src/pluginCatalog.ts";

test("uninstall clears disabled flag so reinstall starts enabled", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const values = new Map();
  const win = new EventTarget();
  win.localStorage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, value),
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  try {
    // 停用 -> 卸载清理 -> 重装读回：同一插件不再带 disabled id。
    setPluginDisabled("p2-1-demo", true);
    assert.deepEqual(getPluginCatalogSnapshot().disabledIds, ["p2-1-demo"]);
    assert.deepEqual(loadDisabledPlugins(win.localStorage), ["p2-1-demo"]);
    assert.deepEqual(JSON.parse(values.get(DISABLED_PLUGINS_KEY)), ["p2-1-demo"]);

    forgetPluginDisabled("p2-1-demo");
    assert.deepEqual(getPluginCatalogSnapshot().disabledIds, []);
    assert.deepEqual(loadDisabledPlugins(win.localStorage), []);
    assert.deepEqual(JSON.parse(values.get(DISABLED_PLUGINS_KEY)), []);

    // 模拟重装后目录重新读取：没有残留的停用标记，默认就是启用。
    assert.equal(getPluginCatalogSnapshot().disabledIds.includes("p2-1-demo"), false);

    // 已经启用/未停用的插件再调用是无副作用的。
    const before = getPluginCatalogSnapshot();
    forgetPluginDisabled("p2-1-demo");
    assert.equal(getPluginCatalogSnapshot(), before);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  }
});

test("plugin center clears disabled state on uninstall", () => {
  const panel = readFileSync(new URL("../src/PluginsPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /forgetPluginDisabled\(plugin\.id\)/);
});
