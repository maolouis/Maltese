import assert from "node:assert/strict";
import test from "node:test";
import {
  PLUGIN_SETTINGS_EVENT,
  PLUGIN_SETTINGS_KEY,
  clearPluginSettingsNamespace,
  clearPluginUiSettings,
  emptyPluginSettings,
  getPluginSettingsDocument,
  getPluginSettingsRevision,
  mergePluginSettings,
  normalizePluginSettings,
  readPluginSettings,
  readPluginSettingsNamespace,
  setPluginSettingsValues,
  subscribePluginSettings,
  writePluginSettings,
  writePluginSettingsNamespace,
} from "../src/plugins/pluginSettingsStore.ts";
import {
  clearPluginSettingsRequests,
  consumePluginSettingsRequest,
  getPluginSettingsRequest,
  requestPluginSettings,
  resetPluginSettingsRequestStateForTests,
} from "../src/plugins/pluginSettingsRequest.ts";
import {
  LEGACY_ISLAND_SETTINGS_KEY,
  ORCA_BUBBLE_SETTING_KEYS,
  migrateLegacyOrcaBubbleSettings,
  readOrcaPluginBubbleSettings,
} from "../src/plugins/orca-monitor/orcaBubbleSettings.ts";

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

test("plugin settings document: malformed JSON falls back to empty and drops unsafe namespaces", () => {
  assert.deepEqual(normalizePluginSettings(null), emptyPluginSettings());
  assert.deepEqual(normalizePluginSettings([]), emptyPluginSettings());
  assert.deepEqual(normalizePluginSettings({ version: 2, plugins: {} }), emptyPluginSettings());
  assert.deepEqual(normalizePluginSettings({ version: 1, plugins: [] }), emptyPluginSettings());

  const held = JSON.parse(
    '{"version":1,"plugins":{"orca-monitor":{"orcaBubbleTaskDone":false,"__proto__":{"polluted":true}},"broken":[],"nullish":null}}',
  );
  const normalized = normalizePluginSettings(held);
  assert.deepEqual(Object.keys(normalized.plugins), ["orca-monitor"]);
  assert.deepEqual(normalized.plugins["orca-monitor"], { orcaBubbleTaskDone: false });
  assert.equal({}.polluted, undefined);
});

test("plugin settings namespace is isolated per plugin and uninstall clears only that namespace", () => {
  const storage = memoryStorage();
  writePluginSettingsNamespace("orca-monitor", { orcaBubbleTaskDone: false }, storage);
  writePluginSettingsNamespace("douyin-open-cli", { videoLimit: 50 }, storage);
  assert.deepEqual(readPluginSettingsNamespace("orca-monitor", storage), { orcaBubbleTaskDone: false });
  assert.deepEqual(readPluginSettingsNamespace("douyin-open-cli", storage), { videoLimit: 50 });

  const cleared = clearPluginSettingsNamespace(readPluginSettings(storage), "orca-monitor");
  assert.equal("orca-monitor" in cleared.plugins, false);
  assert.deepEqual(cleared.plugins["douyin-open-cli"], { videoLimit: 50 });
  writePluginSettings(cleared, storage);
  assert.equal(clearPluginSettingsNamespace(cleared, "unknown"), cleared);

  assert.equal(clearPluginUiSettings("douyin-open-cli", storage), true);
  assert.equal(clearPluginUiSettings("douyin-open-cli", storage), false);
  assert.deepEqual(readPluginSettings(storage), emptyPluginSettings());
  assert.equal(readPluginSettingsNamespace("orca-monitor", storage).orcaBubbleTaskDone, undefined);
});

test("mergePluginSettings only accepts values matching the default type", () => {
  const defaults = { enabled: true, count: 5, label: "x" };
  assert.deepEqual(
    mergePluginSettings(defaults, { enabled: "false", count: "7", label: 3, extra: 1 }),
    defaults,
  );
  assert.deepEqual(
    mergePluginSettings(defaults, { enabled: false, count: 10, label: "y" }),
    { enabled: false, count: 10, label: "y" },
  );
  assert.deepEqual(mergePluginSettings(defaults, undefined), defaults);
  assert.deepEqual(
    mergePluginSettings(defaults, { enabled: false, count: Number.NaN }),
    { enabled: false, count: 5, label: "x" },
  );
});

test("store notifies same window, persists per namespace and refreshes on cross-window storage events", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const values = new Map();
  const win = new EventTarget();
  win.localStorage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  try {
    let notifications = 0;
    const unsubscribe = subscribePluginSettings(() => {
      notifications += 1;
    });
    const before = getPluginSettingsRevision();
    setPluginSettingsValues("orca-monitor", { orcaBubbleTaskDone: false });
    assert.equal(getPluginSettingsDocument().plugins["orca-monitor"].orcaBubbleTaskDone, false);
    assert.equal(values.has(PLUGIN_SETTINGS_KEY), true);
    assert.equal(notifications, 1);
    assert.ok(getPluginSettingsRevision() > before);

    setPluginSettingsValues("douyin-open-cli", { videoLimit: 50 });
    assert.deepEqual(Object.keys(getPluginSettingsDocument().plugins), ["orca-monitor", "douyin-open-cli"]);

    // 另一个窗口直接改 localStorage：storage 事件应重新读盘，而不是继续用内存快照。
    values.set(
      PLUGIN_SETTINGS_KEY,
      JSON.stringify({ version: 1, plugins: { billiards: { showGuides: false } } }),
    );
    const storageEvent = new Event("storage");
    Object.defineProperty(storageEvent, "key", { value: PLUGIN_SETTINGS_KEY });
    win.dispatchEvent(storageEvent);
    assert.equal(getPluginSettingsDocument().plugins["orca-monitor"], undefined);
    assert.deepEqual(getPluginSettingsDocument().plugins.billiards, { showGuides: false });

    assert.equal(clearPluginUiSettings("billiards"), true);
    assert.deepEqual(getPluginSettingsDocument(), emptyPluginSettings());
    unsubscribe();
    assert.equal(win.dispatchEvent(new CustomEvent(PLUGIN_SETTINGS_EVENT)), true);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  }
});

test("plugin settings request bus: nonce increments, per-plugin isolation and consume semantics", () => {
  resetPluginSettingsRequestStateForTests();
  const first = requestPluginSettings("orca-monitor");
  assert.deepEqual(first, { pluginId: "orca-monitor", section: "settings", nonce: 1 });
  const second = requestPluginSettings("orca-monitor", "advanced");
  assert.equal(second.nonce, 2);
  assert.equal(second.section, "advanced");
  assert.deepEqual(getPluginSettingsRequest("orca-monitor"), second);

  const other = requestPluginSettings("douyin-open-cli", "  ");
  assert.equal(other.nonce, 3);
  assert.equal(other.section, "settings");

  // 旧 nonce 不能误消费新请求。
  assert.equal(consumePluginSettingsRequest("orca-monitor", first.nonce), false);
  assert.deepEqual(getPluginSettingsRequest("orca-monitor"), second);
  assert.equal(consumePluginSettingsRequest("orca-monitor", second.nonce), true);
  assert.equal(getPluginSettingsRequest("orca-monitor"), null);
  assert.equal(consumePluginSettingsRequest("orca-monitor", second.nonce), false);
  assert.deepEqual(getPluginSettingsRequest("douyin-open-cli"), other);
  assert.equal(requestPluginSettings("  "), null);

  clearPluginSettingsRequests();
  assert.equal(getPluginSettingsRequest("douyin-open-cli"), null);
});

test("legacy Orca bubble switch migration keeps explicit false and never overwrites new values", () => {
  const legacy = memoryStorage({
    [LEGACY_ISLAND_SETTINGS_KEY]: JSON.stringify({
      orcaBubbleTaskDone: false,
      orcaBubbleNeedsYou: true,
    }),
  });
  assert.equal(migrateLegacyOrcaBubbleSettings(legacy), true);
  assert.deepEqual(
    readPluginSettingsNamespace("orca-monitor", legacy),
    { orcaBubbleTaskDone: false, orcaBubbleNeedsYou: true },
  );
  assert.deepEqual(readOrcaPluginBubbleSettings(legacy), {
    orcaBubbleTaskDone: false,
    orcaBubbleNeedsYou: true,
  });
  // 再跑一次不会重复写入。
  assert.equal(migrateLegacyOrcaBubbleSettings(legacy), false);

  // 新命名空间已有显式值时不覆盖；缺的键仍可从旧设置补齐。
  const preset = memoryStorage({
    [PLUGIN_SETTINGS_KEY]: JSON.stringify({
      version: 1,
      plugins: { "orca-monitor": { orcaBubbleTaskDone: true } },
    }),
    [LEGACY_ISLAND_SETTINGS_KEY]: JSON.stringify({
      orcaBubbleTaskDone: false,
      orcaBubbleNeedsYou: false,
    }),
  });
  assert.equal(migrateLegacyOrcaBubbleSettings(preset), true);
  assert.deepEqual(readOrcaPluginBubbleSettings(preset), {
    orcaBubbleTaskDone: true,
    orcaBubbleNeedsYou: false,
  });

  // 没有旧字段的新用户保持默认全开，且不会凭空写命名空间。
  const fresh = memoryStorage();
  assert.equal(migrateLegacyOrcaBubbleSettings(fresh), false);
  assert.deepEqual(readOrcaPluginBubbleSettings(fresh), {
    orcaBubbleTaskDone: true,
    orcaBubbleNeedsYou: true,
  });
  assert.equal(fresh.values.has(PLUGIN_SETTINGS_KEY), false);

  // 损坏的旧 JSON 不写入。
  const broken = memoryStorage({ [LEGACY_ISLAND_SETTINGS_KEY]: "{oops" });
  assert.equal(migrateLegacyOrcaBubbleSettings(broken), false);
  assert.equal(broken.values.has(PLUGIN_SETTINGS_KEY), false);
});

test("orca bubble setting keys stay the legacy names in the plugin namespace", () => {
  assert.deepEqual(ORCA_BUBBLE_SETTING_KEYS, ["orcaBubbleTaskDone", "orcaBubbleNeedsYou"]);
});
