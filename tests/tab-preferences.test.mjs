import assert from "node:assert/strict";
import test from "node:test";
import {
  TAB_PREFERENCES_KEY,
  TAB_PREFERENCES_EVENT,
  applyTabVisibility,
  buildTabs,
  forgetPluginTab,
  getTabPreferencesSnapshot,
  initialPageFromPreferences,
  isTabVisible,
  normalizeTabPreferences,
  readTabPreferences,
  resolveFallbackTab,
  selectUiTabPlugins,
  setLastPage,
  setTabVisibility,
  shouldResetPage,
  subscribeTabPreferences,
  writeTabPreferences,
} from "../src/tabPreferences.ts";

const LABELS = {
  todo: "待办",
  music: "音乐",
  clipboard: "剪贴板",
  assistant: "快捷",
  chat: "聊天",
  plugins: "插件",
};

const PLUGINS = [
  { id: "video-automation", name: "小狗刷视频", ui: "host" },
  { id: "orca-monitor", name: "Orca 监控", ui: "host" },
  { id: "relation", name: "关系（邀请制）", ui: "host" },
  { id: "douyin-open-cli", name: "抖音运营", ui: "host" },
  { id: "relationship", name: "关系（旧）", ui: "host" },
  { id: "billiards", name: "桌面图标台球", ui: "host" },
  { id: "hello-world", name: "Hello World", ui: "index.html" },
  { id: "pure-cli", name: "纯命令行插件", ui: null },
];

function storageWith(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, value),
  };
}

function prefs(visibility = {}, lastPage) {
  return normalizeTabPreferences({ version: 1, visibility, lastPage });
}

test("defaults: builtin visible, plugin hidden, plugins fixed", () => {
  const empty = readTabPreferences(storageWith());
  assert.deepEqual(empty.visibility, {});
  for (const id of ["todo", "music", "clipboard", "assistant", "chat", "plugins"]) {
    assert.equal(isTabVisible(empty, id, "builtin"), true, id);
  }
  assert.equal(isTabVisible(empty, "plugin:video-automation", "plugin"), false);
  assert.equal(isTabVisible(prefs({ plugins: false }), "plugins", "builtin"), true);
  assert.equal(isTabVisible(prefs({ music: false }), "music", "builtin"), false);
});

test("malformed, old version or wrong visibility falls back to empty preferences", () => {
  for (const raw of [
    "{not json",
    "null",
    "[]",
    JSON.stringify({ version: 2, visibility: { todo: false } }),
    JSON.stringify({ version: 1, visibility: [] }),
    JSON.stringify({ version: 1, visibility: null }),
  ]) {
    const storage = storageWith({ [TAB_PREFERENCES_KEY]: raw });
    assert.deepEqual(readTabPreferences(storage), { version: 1, visibility: {}, lastPage: undefined }, raw);
  }
  assert.deepEqual(normalizeTabPreferences({ version: 1, visibility: {} }), {
    version: 1,
    visibility: { plugins: true },
    lastPage: undefined,
  });
});

test("write/read roundtrip keeps explicit visibility and valid lastPage", () => {
  const storage = storageWith();
  const saved = writeTabPreferences({
    version: 1,
    visibility: { todo: false, "plugin:video-automation": true, plugins: false },
    lastPage: "plugin:video-automation",
  }, storage);
  assert.equal(saved.visibility.plugins, true);
  const loaded = readTabPreferences(storage);
  assert.equal(isTabVisible(loaded, "todo", "builtin"), false);
  assert.equal(isTabVisible(loaded, "plugin:video-automation", "plugin"), true);
  assert.equal(loaded.lastPage, "plugin:video-automation");
  assert.deepEqual(JSON.parse(storage.values.get(TAB_PREFERENCES_KEY)).visibility.plugins, true);
});

test("fixed plugins tab cannot be hidden; unknown ids are ignored", () => {
  const current = prefs({ music: false });
  assert.equal(applyTabVisibility(current, "plugins", false), current);
  assert.equal(applyTabVisibility(current, "layout", true), current);
  const hidden = applyTabVisibility(current, "music", true);
  assert.notEqual(hidden, current);
  assert.equal(isTabVisible(hidden, "music", "builtin"), true);
});

test("buildTabs follows fixed order, hides builtin, filters legacy/no-ui/disabled and hides plugins by default", () => {
  const defaults = buildTabs({ builtinLabels: LABELS, plugins: PLUGINS, preferences: prefs() });
  assert.deepEqual(defaults.map((tab) => tab.id), [
    "todo", "music", "clipboard", "assistant", "chat", "plugins",
  ]);
  assert.equal(defaults.at(-1).fixed, true);

  const custom = buildTabs({
    builtinLabels: LABELS,
    plugins: PLUGINS,
    disabledIds: ["orca-monitor"],
    preferences: prefs({
      todo: false,
      plugins: false,
      "plugin:video-automation": true,
      "plugin:orca-monitor": true,
      "plugin:billiards": true,
      "plugin:hello-world": true,
    }),
  });
  assert.deepEqual(custom.map((tab) => tab.id), [
    "music", "clipboard", "assistant", "chat", "plugins",
    "plugin:video-automation", "plugin:billiards", "plugin:hello-world",
  ]);
  assert.equal(custom.at(-3).label, "小狗刷视频");
  assert.equal(custom.at(-3).hostPluginId, "video-automation");
  assert.equal(custom.at(-3).pluginUi, "host");
  assert.equal(custom.at(-1).pluginUi, "index.html");

  const filtered = selectUiTabPlugins(PLUGINS, ["relation"]);
  assert.deepEqual(filtered, [
    { id: "video-automation", name: "小狗刷视频", ui: "host" },
    { id: "orca-monitor", name: "Orca 监控", ui: "host" },
    { id: "douyin-open-cli", name: "抖音运营", ui: "host" },
    { id: "billiards", name: "桌面图标台球", ui: "host" },
    { id: "hello-world", name: "Hello World", ui: "index.html" },
  ]);
  assert.equal(filtered.some((plugin) => plugin.id === "relationship"), false);
  assert.equal(filtered.some((plugin) => plugin.id === "pure-cli"), false);
});

test("all plugins with a ui path can enter the main tab, including billiards and third-party HTML", () => {
  const tabs = buildTabs({
    builtinLabels: LABELS,
    plugins: PLUGINS,
    preferences: prefs({
      "plugin:billiards": true,
      "plugin:hello-world": true,
      "plugin:pure-cli": true,
      "plugin:relationship": true,
    }),
  });
  assert.deepEqual(tabs.map((tab) => tab.id), [
    "todo", "music", "clipboard", "assistant", "chat", "plugins",
    "plugin:billiards", "plugin:hello-world",
  ]);
  assert.equal(selectUiTabPlugins(PLUGINS).length, 6);
});

test("plugin tab hides with no disabled/uninstall side effects and disabled keeps preference", () => {
  const visible = prefs({ "plugin:video-automation": true });
  assert.equal(isTabVisible(visible, "plugin:video-automation", "plugin"), true);
  // 停用只是过滤生成列表，偏好仍在；启用后恢复可见。
  const disabledTabs = buildTabs({
    builtinLabels: LABELS,
    plugins: PLUGINS,
    disabledIds: ["video-automation"],
    preferences: visible,
  });
  assert.equal(disabledTabs.some((tab) => tab.id === "plugin:video-automation"), false);
  assert.equal(isTabVisible(visible, "plugin:video-automation", "plugin"), true);
});

test("fallback and page reset use visible tabs and tolerate catalog loading/transient pages", () => {
  const tabs = buildTabs({
    builtinLabels: LABELS,
    plugins: PLUGINS,
    preferences: prefs({ todo: false, music: false, "plugin:video-automation": true }),
  });
  assert.equal(resolveFallbackTab(tabs), "clipboard");
  assert.equal(resolveFallbackTab([{ id: "plugin:orca-monitor", label: "Orca", kind: "plugin" }]), "plugin:orca-monitor");
  assert.equal(resolveFallbackTab([]), "plugins");
  assert.equal(shouldResetPage("chat", tabs), false);
  assert.equal(shouldResetPage("todo", tabs), true);
  assert.equal(shouldResetPage("layout", tabs), false);
  assert.equal(shouldResetPage("plugin:orca-monitor", tabs, { catalogLoaded: false }), false);
  assert.equal(shouldResetPage("plugin:orca-monitor", tabs, { catalogLoaded: true }), true);
});

test("lastPage restores only visible pages and invalid values are dropped", () => {
  assert.equal(initialPageFromPreferences(prefs({}, "todo")), "todo");
  assert.equal(initialPageFromPreferences(prefs({ music: false }, "music")), null);
  assert.equal(initialPageFromPreferences(prefs({ "plugin:video-automation": true }, "plugin:video-automation")), "plugin:video-automation");
  assert.equal(initialPageFromPreferences(prefs({}, "plugin:video-automation")), null);
  assert.equal(initialPageFromPreferences(prefs({}, "layout")), null);
  assert.equal(normalizeTabPreferences({ version: 1, visibility: {}, lastPage: "onboarding" }).lastPage, undefined);
});

test("uninstall forgets plugin tab visibility and clears matching lastPage only", () => {
  const before = prefs({ "plugin:orca-monitor": true, "plugin:video-automation": true, music: false }, "plugin:orca-monitor");
  const after = forgetPluginTab(before, "orca-monitor");
  assert.equal(after.visibility["plugin:orca-monitor"], undefined);
  assert.equal(after.visibility["plugin:video-automation"], true);
  assert.equal(after.visibility.music, false);
  assert.equal(after.lastPage, undefined);
  const otherPage = forgetPluginTab(prefs({ "plugin:orca-monitor": true }, "chat"), "orca-monitor");
  assert.equal(otherPage.lastPage, "chat");
  assert.equal(forgetPluginTab(before, "unknown"), before);
});

test("store notifies same window and reloads on cross-window storage events", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const values = new Map();
  const win = new EventTarget();
  win.localStorage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, value),
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  try {
    let notifications = 0;
    const unsubscribe = subscribeTabPreferences(() => {
      notifications += 1;
    });
    assert.equal(isTabVisible(getTabPreferencesSnapshot(), "todo", "builtin"), true);
    setTabVisibility("todo", false);
    assert.equal(isTabVisible(getTabPreferencesSnapshot(), "todo", "builtin"), false);
    assert.equal(notifications, 1);
    assert.equal(win.dispatchEvent(new Event(TAB_PREFERENCES_EVENT)), true);
    assert.equal(notifications, 2);
    setLastPage("music");
    assert.equal(getTabPreferencesSnapshot().lastPage, "music");

    // 另一个窗口改了 localStorage：storage 事件应重新读盘，而不是继续用内存快照。
    values.set(TAB_PREFERENCES_KEY, JSON.stringify({ version: 1, visibility: { music: false }, lastPage: "music" }));
    const storageEvent = new Event("storage");
    Object.defineProperty(storageEvent, "key", { value: TAB_PREFERENCES_KEY });
    win.dispatchEvent(storageEvent);
    assert.equal(isTabVisible(getTabPreferencesSnapshot(), "music", "builtin"), false);
    unsubscribe();
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  }
});

test("integrity non-ok plugins are skipped from UI tabs while legacy snapshots stay compatible", () => {
  const plugins = [
    { id: "bad-pack", name: "Bad", ui: "host", integrity: "modified" },
    { id: "missing-pack", name: "Missing", ui: "index.html", integrity: "missing" },
    { id: "ok-pack", name: "OK", ui: "host", integrity: "ok" },
    { id: "legacy-pack", name: "Legacy", ui: "index.html" },
  ];
  assert.deepEqual(selectUiTabPlugins(plugins).map((plugin) => plugin.id), ["ok-pack", "legacy-pack"]);
  const tabs = buildTabs({
    builtinLabels: LABELS,
    plugins,
    preferences: prefs({ "plugin:bad-pack": true, "plugin:ok-pack": true }),
  });
  assert.equal(tabs.some((tab) => tab.id === "plugin:bad-pack"), false);
  assert.equal(tabs.some((tab) => tab.id === "plugin:ok-pack"), true);
});
