// T-51 阶段 A：固定窗页面注册表纯逻辑单测。
//
// 直接用 Node 26 跑 TypeScript（原生 type stripping），不依赖 jsdom / Tauri：
// 覆盖 id 归一化、内置/host/iframe/special 描述、六类失效状态、台球策略、
// 自动回退快捷页与 pinned-window.json 的 schema 校验/序列化。
import assert from "node:assert/strict";
import test from "node:test";
import {
  BILLIARDS_OPEN_WINDOW_ACTION,
  BILLIARDS_PINNED_PAGE,
  BILLIARDS_PLUGIN_ID,
  BILLIARDS_UNSUPPORTED_REASON,
  BUILTIN_PINNED_PAGES,
  HOST_PINNED_PLUGIN_LABELS,
  LEGACY_RELATIONSHIP_PINNED_PAGE,
  LEGACY_RELATIONSHIP_PLUGIN_ID,
  PINNED_FALLBACK_NOTICE_MS,
  PINNED_FALLBACK_PAGE_ID,
  PINNED_IFRAME_SANDBOX,
  PINNED_WINDOW_SCHEMA_VERSION,
  buildHostPinnedPageDescriptor,
  buildPinnedPageTabs,
  createPinnedWindowState,
  decidePinnedFallback,
  getBuiltinPinnedPageDescriptor,
  isBuiltinPinnedPageId,
  isValidPinnedPluginId,
  normalizePinnedPageId,
  parsePinnedWindowJson,
  parsePinnedWindowState,
  pinnedPageIdOfPlugin,
  pinnedPluginIdOf,
  resolvePinnedPage,
  resolvePinnedPageForWindow,
  serializePinnedWindowState,
  shouldUnmountPinnedView,
  validateManifestUiPath,
} from "../src/pinnedPageRegistry.ts";

const HELLO_PLUGIN = {
  id: "hello-world",
  name: "Hello World",
  ui: "C:\\plugins\\hello-world\\index.html",
  path: "C:\\plugins\\hello-world",
};

test("normalizePinnedPageId migrates legacy bare values and keeps namespaces", () => {
  for (const key of ["chat", "todo", "music", "assistant"]) {
    assert.deepEqual(normalizePinnedPageId(key), {
      ok: true,
      id: `builtin:${key}`,
      legacy: true,
    });
  }
  assert.deepEqual(normalizePinnedPageId("  builtin:todo  "), {
    ok: true,
    id: "builtin:todo",
    legacy: false,
  });
  assert.deepEqual(normalizePinnedPageId("plugin:orca-monitor"), {
    ok: true,
    id: "plugin:orca-monitor",
    legacy: false,
  });
  assert.equal(normalizePinnedPageId("plugin:hello-world").ok, true);

  for (const bad of ["", "   ", "settings", "builtin:nope", "plugin:", "plugin:../evil", "plugin:a/b", 42, null]) {
    assert.equal(normalizePinnedPageId(bad).ok, false, `应拒绝 ${String(bad)}`);
  }
});

test("plugin id rules mirror the Rust valid_plugin_id", () => {
  assert.equal(isValidPinnedPluginId("hello-world"), true);
  assert.equal(isValidPinnedPluginId("orca_monitor.v2"), true);
  assert.equal(isValidPinnedPluginId(""), false);
  assert.equal(isValidPinnedPluginId(".hidden"), false);
  assert.equal(isValidPinnedPluginId("a..b"), false);
  assert.equal(isValidPinnedPluginId("a b"), false);
  assert.equal(isValidPinnedPluginId("插件"), false);
  assert.equal(isValidPinnedPluginId("a".repeat(65)), false);

  assert.equal(isBuiltinPinnedPageId("builtin:chat"), true);
  assert.equal(isBuiltinPinnedPageId("builtin:settings"), false);
  assert.equal(isBuiltinPinnedPageId("plugin:chat"), false);
  assert.equal(pinnedPluginIdOf("plugin:hello-world"), "hello-world");
  assert.equal(pinnedPluginIdOf("builtin:chat"), null);
  assert.equal(pinnedPageIdOfPlugin("hello-world"), "plugin:hello-world");
});

test("builtin descriptors keep the four fixed pages and are embeddable", () => {
  assert.deepEqual(
    BUILTIN_PINNED_PAGES.map((page) => page.id),
    ["builtin:chat", "builtin:todo", "builtin:music", "builtin:assistant"],
  );
  for (const page of BUILTIN_PINNED_PAGES) {
    assert.equal(page.kind, "builtin");
    assert.equal(page.embeddable, true);
    assert.ok(page.label.length > 0);
  }
  assert.equal(getBuiltinPinnedPageDescriptor("builtin:music").label, "音乐");
  assert.equal(getBuiltinPinnedPageDescriptor("builtin:assistant").id, PINNED_FALLBACK_PAGE_ID);

  const resolution = resolvePinnedPage({ pageId: "chat" });
  assert.equal(resolution.status, "ready");
  assert.equal(resolution.pageId, "builtin:chat");
  assert.equal(resolution.descriptor.kind, "builtin");
  assert.equal(resolution.plugin, null);
});

test("host plugins resolve through the shared registry mapping", () => {
  const expected = [
    "video-automation",
    "relation",
    "orca-monitor",
    "douyin-open-cli",
    "sticker-pack",
    "douyin-minigames",
  ];
  assert.deepEqual(Object.keys(HOST_PINNED_PLUGIN_LABELS).sort(), [...expected].sort());

  for (const pluginId of expected) {
    const descriptor = buildHostPinnedPageDescriptor(pluginId);
    assert.ok(descriptor, `缺少 host descriptor：${pluginId}`);
    assert.equal(descriptor.id, `plugin:${pluginId}`);
    assert.equal(descriptor.kind, "host");
    assert.equal(descriptor.pluginId, pluginId);
    assert.equal(descriptor.embeddable, true);
    assert.equal(descriptor.label, HOST_PINNED_PLUGIN_LABELS[pluginId]);

    const resolution = resolvePinnedPage({
      pageId: `plugin:${pluginId}`,
      plugins: [{ id: pluginId, name: "manifest name", ui: "host", path: `C:\\plugins\\${pluginId}` }],
    });
    assert.equal(resolution.status, "ready");
    assert.equal(resolution.descriptor.kind, "host");
    assert.equal(resolution.descriptor.label, HOST_PINNED_PLUGIN_LABELS[pluginId]);
  }
  assert.equal(buildHostPinnedPageDescriptor("unknown-plugin"), null);
});

test("legacy relationship is explicitly unsupported and never enters a missing host renderer", () => {
  assert.equal(buildHostPinnedPageDescriptor(LEGACY_RELATIONSHIP_PLUGIN_ID), null);
  assert.equal(LEGACY_RELATIONSHIP_PINNED_PAGE.kind, "special");
  assert.equal(LEGACY_RELATIONSHIP_PINNED_PAGE.embeddable, false);
  const resolution = resolvePinnedPage({
    pageId: "plugin:relationship",
    plugins: [{ id: "relationship", name: "关系（旧）", ui: "host", path: "C:\\plugins\\relationship" }],
  });
  assert.equal(resolution.status, "unsupported");
  assert.equal(resolution.descriptor.kind, "special");
  assert.equal(resolution.fallbackPageId, PINNED_FALLBACK_PAGE_ID);
});

test("third-party ui plugins resolve to a sandboxed iframe descriptor", () => {
  const resolution = resolvePinnedPage({
    pageId: "plugin:hello-world",
    plugins: [HELLO_PLUGIN],
  });
  assert.equal(resolution.status, "ready");
  assert.equal(resolution.descriptor.kind, "iframe");
  assert.equal(resolution.descriptor.label, "Hello World");
  assert.equal(resolution.descriptor.manifestPath, HELLO_PLUGIN.ui);
  assert.equal(resolution.descriptor.sandbox, PINNED_IFRAME_SANDBOX);
  assert.match(resolution.descriptor.sandbox, /allow-scripts/);
  assert.doesNotMatch(resolution.descriptor.sandbox, /allow-same-origin/);
  assert.equal(resolution.plugin.id, "hello-world");
});

test("manifest ui path must stay inside the plugin directory and be html", () => {
  assert.equal(validateManifestUiPath("index.html", "C:\\plugins\\a").ok, false);
  assert.equal(validateManifestUiPath("https://example.com/index.html", "C:\\plugins\\a").ok, false);
  assert.equal(validateManifestUiPath("C:\\plugins\\a\\..\\evil.html", "C:\\plugins\\a").ok, false);
  assert.equal(validateManifestUiPath("C:\\plugins\\b\\index.html", "C:\\plugins\\a").ok, false);
  assert.equal(validateManifestUiPath("C:\\plugins\\a\\index.txt", "C:\\plugins\\a").ok, false);
  assert.equal(validateManifestUiPath("", "C:\\plugins\\a").ok, false);
  assert.equal(validateManifestUiPath(null, "C:\\plugins\\a").ok, false);

  assert.deepEqual(validateManifestUiPath("C:\\plugins\\a\\index.htm", "C:\\plugins\\a"), {
    ok: true,
    path: "C:\\plugins\\a\\index.htm",
  });
  assert.equal(validateManifestUiPath("c:/PLUGINS/A/pages/main.HTML", "C:\\plugins\\a").ok, true);
  assert.equal(validateManifestUiPath("/opt/plugins/a/index.html", "/opt/plugins/a").ok, true);
  // 目录未知时至少要求绝对路径（历史数据兼容），仍不允许相对路径与 ..
  assert.equal(validateManifestUiPath("C:\\plugins\\a\\index.html", null).ok, true);
  assert.equal(validateManifestUiPath("C:\\plugins\\a\\..\\index.html", null).ok, false);
});

test("resolution distinguishes loading, missing, disabled, removed", () => {
  const loading = resolvePinnedPage({ pageId: "plugin:hello-world" });
  assert.equal(loading.status, "loading");
  assert.match(loading.message, /加载中/);

  const explicitLoading = resolvePinnedPage({
    pageId: "plugin:hello-world",
    loading: true,
    plugins: [],
  });
  assert.equal(explicitLoading.status, "loading");

  const missing = resolvePinnedPage({ pageId: "plugin:hello-world", plugins: [] });
  assert.equal(missing.status, "missing");
  assert.equal(missing.fallbackPageId, "builtin:assistant");
  assert.match(missing.message, /未安装/);
  assert.equal(missing.action, null);

  const disabled = resolvePinnedPage({
    pageId: "plugin:hello-world",
    plugins: [HELLO_PLUGIN],
    disabledIds: ["hello-world"],
  });
  assert.equal(disabled.status, "disabled");
  assert.equal(disabled.fallbackPageId, "builtin:assistant");
  assert.match(disabled.message, /已停用/);

  // 卸载状态优先于“列表里没有”：旧页面必须提示已卸载而不是未安装。
  const removed = resolvePinnedPage({
    pageId: "plugin:hello-world",
    plugins: [],
    removedPluginIds: ["hello-world"],
  });
  assert.equal(removed.status, "removed");
  assert.match(removed.message, /已卸载/);
});

test("unsupported and runtime-error cover billiards, ui-less plugins and bad paths", () => {
  const billiards = resolvePinnedPage({
    pageId: "plugin:billiards",
    plugins: [{ id: BILLIARDS_PLUGIN_ID, name: "桌面图标台球", ui: "host", path: "C:\\plugins\\billiards" }],
  });
  assert.equal(billiards.status, "unsupported");
  assert.equal(billiards.descriptor.kind, "special");
  assert.equal(billiards.descriptor.embeddable, false);
  assert.match(billiards.message, /全屏桌面窗口/);

  const noUi = resolvePinnedPage({
    pageId: "plugin:hello-world",
    plugins: [{ id: "hello-world", name: "Hello World", ui: null, path: "C:\\plugins\\hello-world" }],
  });
  assert.equal(noUi.status, "unsupported");
  assert.match(noUi.message, /没有自带界面/);

  const hostRuntimeError = resolvePinnedPage({
    pageId: "plugin:orca-monitor",
    plugins: [{ id: "orca-monitor", name: "Orca 监控", ui: "host", path: "C:\\plugins\\orca-monitor" }],
    runtimeErrorPluginIds: ["orca-monitor"],
  });
  assert.equal(hostRuntimeError.status, "runtime-error");
  assert.equal(hostRuntimeError.descriptor.kind, "host");
  assert.match(hostRuntimeError.message, /运行异常/);

  const badPath = resolvePinnedPage({
    pageId: "plugin:hello-world",
    plugins: [{ id: "hello-world", name: "Hello World", ui: "C:\\elsewhere\\index.html", path: "C:\\plugins\\hello-world" }],
  });
  assert.equal(badPath.status, "runtime-error");
  assert.match(badPath.message, /界面不可用/);

  const iframeRuntimeError = resolvePinnedPage({
    pageId: "plugin:hello-world",
    plugins: [HELLO_PLUGIN],
    runtimeErrorPluginIds: ["hello-world"],
  });
  assert.equal(iframeRuntimeError.status, "runtime-error");
  assert.equal(iframeRuntimeError.descriptor.kind, "iframe");

  // 第三方插件必须带目录才能校验“界面文件不出插件目录”，缺目录直接拒绝。
  const noDirectory = resolvePinnedPage({
    pageId: "plugin:hello-world",
    plugins: [{ id: "hello-world", name: "Hello World", ui: "C:\\plugins\\hello-world\\index.html" }],
  });
  assert.equal(noDirectory.status, "runtime-error");
  assert.match(noDirectory.message, /缺少目录信息/);
});

test("integrity non-ok third-party plugins are blocked before render and fall back safely", () => {
  for (const integrity of ["modified", "missing", "unknown"]) {
    const plugins = [{ ...HELLO_PLUGIN, integrity }];
    const resolution = resolvePinnedPage({ pageId: "plugin:hello-world", plugins });
    assert.equal(resolution.status, "runtime-error", integrity);
    assert.match(resolution.message, /校验异常/);
    assert.match(resolution.message, /阻止加载/);
    assert.equal(shouldUnmountPinnedView(resolution.status), true);

    const outcome = resolvePinnedPageForWindow({ pageId: "plugin:hello-world", plugins });
    assert.equal(outcome.activePageId, PINNED_FALLBACK_PAGE_ID);
    assert.equal(outcome.fallback.status, "runtime-error");
    assert.equal(outcome.fallback.unmountView, true);
  }
  // 篡改的预置插件：返回预置专属提示，不引导去插件中心重装。
  const presetTampered = resolvePinnedPage({
    pageId: "plugin:orca-monitor",
    plugins: [
      {
        id: "orca-monitor",
        name: "Orca 监控",
        ui: "host",
        path: "C:\\install\\plugins\\orca-monitor",
        builtin: false,
        locked: true,
        trust: "preset",
        integrity: "modified",
      },
    ],
  });
  assert.equal(presetTampered.status, "runtime-error");
  assert.match(presetTampered.message, /预置插件文件与发行基线不一致/);
  assert.match(presetTampered.message, /重新安装应用/);
  assert.doesNotMatch(presetTampered.message, /请在插件中心重新安装/);

  // 完整插件与旧快照（没有 integrity 字段）保持可用；内置插件不受此拦截。
  assert.equal(resolvePinnedPage({ pageId: "plugin:hello-world", plugins: [{ ...HELLO_PLUGIN, integrity: "ok" }] }).status, "ready");
  assert.equal(resolvePinnedPage({ pageId: "plugin:hello-world", plugins: [HELLO_PLUGIN] }).status, "ready");
  assert.equal(
    resolvePinnedPage({
      pageId: "plugin:orca-monitor",
      plugins: [{ id: "orca-monitor", name: "Orca 监控", ui: "host", path: "C:\\plugins\\orca-monitor", builtin: true, integrity: "modified" }],
    }).status,
    "ready",
  );
});

test("billiards policy: special, not embeddable, fullscreen exit only", () => {
  assert.equal(BILLIARDS_PINNED_PAGE.kind, "special");
  assert.equal(BILLIARDS_PINNED_PAGE.embeddable, false);
  assert.equal(BILLIARDS_PINNED_PAGE.unsupportedReason, BILLIARDS_UNSUPPORTED_REASON);
  assert.match(BILLIARDS_PINNED_PAGE.action.id, /fullscreen/);
  assert.deepEqual(BILLIARDS_PINNED_PAGE.action, BILLIARDS_OPEN_WINDOW_ACTION);
  assert.equal(BILLIARDS_OPEN_WINDOW_ACTION.command, "open_billiards_window");

  // 未安装台球插件也保持同样的产品策略：提示 + 打开全屏入口，不回退成“未安装”。
  for (const plugins of [[], [{ id: BILLIARDS_PLUGIN_ID, name: "桌面图标台球", ui: "host", path: "C:\\plugins\\billiards" }]]) {
    const resolution = resolvePinnedPage({ pageId: "plugin:billiards", plugins });
    assert.equal(resolution.status, "unsupported");
    assert.equal(resolution.action.command, "open_billiards_window");
    assert.equal(resolution.descriptor.embeddable, false);
  }

  const disabled = resolvePinnedPage({
    pageId: "plugin:billiards",
    plugins: [],
    disabledIds: [BILLIARDS_PLUGIN_ID],
  });
  assert.equal(disabled.status, "disabled");
  assert.equal(disabled.descriptor.kind, "special");

  const removed = resolvePinnedPage({
    pageId: "plugin:billiards",
    plugins: [],
    removedPluginIds: [BILLIARDS_PLUGIN_ID],
  });
  assert.equal(removed.status, "removed");
});

test("fallback decision always lands on builtin:assistant with a multi-second notice", () => {
  assert.equal(decidePinnedFallback(resolvePinnedPage({ pageId: "chat" })), null);
  assert.equal(decidePinnedFallback(resolvePinnedPage({ pageId: "plugin:hello-world", loading: true })), null);

  const failing = resolvePinnedPage({ pageId: "plugin:hello-world", plugins: [] });
  const plan = decidePinnedFallback(failing);
  assert.equal(plan.pageId, PINNED_FALLBACK_PAGE_ID);
  assert.equal(plan.fromPageId, "plugin:hello-world");
  assert.equal(plan.status, "missing");
  assert.equal(plan.unmountView, true);
  assert.match(plan.message, /已切回快捷页/);
  assert.equal(plan.noticeMs, PINNED_FALLBACK_NOTICE_MS);
  assert.ok(plan.noticeMs >= 5000 && plan.noticeMs <= 8000);

  assert.equal(shouldUnmountPinnedView("ready"), false);
  assert.equal(shouldUnmountPinnedView("loading"), false);
  for (const status of ["missing", "disabled", "removed", "unsupported", "runtime-error"]) {
    assert.equal(shouldUnmountPinnedView(status), true, status);
  }
});

test("resolvePinnedPageForWindow returns the active page and fallback in one call", () => {
  const ready = resolvePinnedPageForWindow({
    pageId: "plugin:orca-monitor",
    plugins: [{ id: "orca-monitor", name: "Orca 监控", ui: "host", path: "C:\\plugins\\orca-monitor" }],
  });
  assert.equal(ready.activePageId, "plugin:orca-monitor");
  assert.equal(ready.fallback, null);

  const loading = resolvePinnedPageForWindow({ pageId: "plugin:hello-world", loading: true });
  assert.equal(loading.activePageId, "plugin:hello-world");
  assert.equal(loading.fallback, null);

  const failed = resolvePinnedPageForWindow({
    pageId: "plugin:hello-world",
    plugins: [HELLO_PLUGIN],
    disabledIds: ["hello-world"],
  });
  assert.equal(failed.activePageId, PINNED_FALLBACK_PAGE_ID);
  assert.equal(failed.fallback.status, "disabled");
  assert.equal(failed.fallback.action, null);

  const billiards = resolvePinnedPageForWindow({
    pageId: "plugin:billiards",
    plugins: [{ id: BILLIARDS_PLUGIN_ID, name: "桌面图标台球", ui: "host", path: "C:\\plugins\\billiards" }],
  });
  assert.equal(billiards.activePageId, "plugin:billiards");
  assert.equal(billiards.fallback, null);
  assert.equal(billiards.resolution.action.command, "open_billiards_window");
});

test("special card stays visible while invalid pages fall back", () => {
  const cases = [
    { pageId: "plugin:demo", plugins: [], expected: "missing" },
    { pageId: "plugin:demo", plugins: [], disabledIds: ["demo"], expected: "disabled" },
    { pageId: "plugin:demo", plugins: [], removedPluginIds: ["demo"], expected: "removed" },
    { pageId: "plugin:relationship", plugins: [], expected: "unsupported" },
  ];
  for (const input of cases) {
    const result = resolvePinnedPageForWindow(input);
    assert.equal(result.resolution.status, input.expected);
    assert.equal(result.activePageId, "builtin:assistant");
    assert.match(result.fallback.message, /已切回快捷页/);
  }
  const result = resolvePinnedPageForWindow({ pageId: "plugin:billiards", plugins: [] });
  assert.equal(result.activePageId, "plugin:billiards");
  assert.equal(result.fallback, null);
  assert.equal(result.resolution.action.label, "打开全屏窗口");
});

test("buildPinnedPageTabs keeps builtins first and filters unusable plugins", () => {
  const tabs = buildPinnedPageTabs({
    plugins: [
      { id: "video-automation", name: "小狗刷视频", ui: "host", path: "C:\\plugins\\video-automation" },
      HELLO_PLUGIN,
      { id: "disabled-one", name: "停用插件", ui: "host", path: "C:\\plugins\\disabled-one" },
      { id: "no-ui", name: "无界面", ui: null, path: "C:\\plugins\\no-ui" },
      { id: "outside", name: "越界界面", ui: "C:\\elsewhere\\index.html", path: "C:\\plugins\\outside" },
      { id: "no-dir", name: "缺目录", ui: "C:\\plugins\\no-dir\\index.html" },
      { id: BILLIARDS_PLUGIN_ID, name: "桌面图标台球", ui: "host", path: "C:\\plugins\\billiards" },
    ],
    disabledIds: ["disabled-one"],
    extraPageIds: ["plugin:relation", "builtin:chat", "plugin:missing", "not-a-page"],
  });

  assert.deepEqual(
    tabs.map((tab) => tab.id),
    [
      "builtin:chat",
      "builtin:todo",
      "builtin:music",
      "builtin:assistant",
      "plugin:video-automation",
      "plugin:hello-world",
      "plugin:billiards",
      "plugin:relation",
    ],
  );
  const billiards = tabs.find((tab) => tab.id === "plugin:billiards");
  assert.equal(billiards.kind, "special");
  assert.equal(billiards.embeddable, false);
});

test("pinned-window schema creates v2 state with pluginId derived from pageId", () => {
  const created = createPinnedWindowState("plugin:orca-monitor", {
    now: new Date("2026-12-13T08:30:00.000Z"),
  });
  assert.equal(created.ok, true);
  assert.deepEqual(created.state, {
    schemaVersion: PINNED_WINDOW_SCHEMA_VERSION,
    pinned: true,
    pageId: "plugin:orca-monitor",
    pluginId: "orca-monitor",
    updatedAt: "2026-12-13T08:30:00.000Z",
  });
  assert.deepEqual(created.warnings, []);
  assert.equal(created.migrated, false);

  const builtin = createPinnedWindowState("builtin:chat", {
    pinned: false,
    now: "2026-12-13T09:00:00.000Z",
  });
  assert.equal(builtin.ok, true);
  assert.equal(builtin.state.pinned, false);
  assert.equal("pluginId" in builtin.state, false);

  const legacy = createPinnedWindowState("todo", {
    now: new Date("2026-12-13T08:00:00.000Z"),
  });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.state.pageId, "builtin:todo");
  assert.equal(legacy.migrated, true);
  assert.equal(legacy.state.updatedAt, "2026-12-13T08:00:00.000Z");

  assert.equal(createPinnedWindowState("settings").ok, false);
  assert.equal(createPinnedWindowState("chat", { now: "not-a-date" }).ok, false);
});

test("pinned-window schema accepts v1/legacy input and reports migration", () => {
  const legacy = parsePinnedWindowState({
    schemaVersion: 1,
    pinned: true,
    pageId: "chat",
    updatedAt: "2026-12-12T10:00:00.000Z",
  });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.migrated, true);
  assert.equal(legacy.state.schemaVersion, 2);
  assert.equal(legacy.state.pageId, "builtin:chat");
  assert.equal(legacy.state.pluginId, undefined);
  assert.ok(legacy.warnings.some((warning) => warning.includes("旧版裸值")));

  const v1NoPinned = parsePinnedWindowState({
    schemaVersion: 1,
    pageId: "plugin:hello-world",
    updatedAt: "2026-12-12T10:00:00.000Z",
  });
  assert.equal(v1NoPinned.ok, true);
  assert.equal(v1NoPinned.state.pinned, true);
  assert.equal(v1NoPinned.state.pluginId, "hello-world");
  assert.ok(v1NoPinned.warnings.some((warning) => warning.includes("按已固定处理")));

  const unknownField = parsePinnedWindowState({
    schemaVersion: 2,
    pinned: false,
    pageId: "builtin:music",
    updatedAt: "2026-12-12T10:00:00.000Z",
    window: { x: 1 },
  });
  assert.equal(unknownField.ok, true);
  assert.equal(unknownField.state.pinned, false);
  assert.ok(unknownField.warnings.some((warning) => warning.includes("window")));
});

test("pinned-window schema rejects malformed documents with precise errors", () => {
  const invalidCases = [
    null,
    [],
    { schemaVersion: 3, pinned: true, pageId: "builtin:chat", updatedAt: "2026-12-12T10:00:00.000Z" },
    { schemaVersion: 2, pinned: "yes", pageId: "builtin:chat", updatedAt: "2026-12-12T10:00:00.000Z" },
    { schemaVersion: 2, pinned: true, pageId: "settings", updatedAt: "2026-12-12T10:00:00.000Z" },
    { schemaVersion: 2, pinned: true, pageId: "builtin:chat", updatedAt: "not-a-date" },
    { schemaVersion: 2, pinned: true, pageId: "builtin:chat", pluginId: "chat", updatedAt: "2026-12-12T10:00:00.000Z" },
    { schemaVersion: 2, pinned: true, pageId: "plugin:hello-world", pluginId: "other", updatedAt: "2026-12-12T10:00:00.000Z" },
    { schemaVersion: 2, pinned: true, pageId: "plugin:hello-world", pluginId: "../evil", updatedAt: "2026-12-12T10:00:00.000Z" },
  ];
  for (const raw of invalidCases) {
    const result = parsePinnedWindowState(raw);
    assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(raw)}`);
    assert.ok(result.errors.length > 0);
  }

  const emptyJson = parsePinnedWindowJson("");
  assert.equal(emptyJson.ok, false);

  const brokenJson = parsePinnedWindowJson("{");
  assert.equal(brokenJson.ok, false);
  assert.match(brokenJson.errors[0], /不是合法 JSON/);
});

test("pinned-window serialization is stable and round-trips", () => {
  const created = createPinnedWindowState("plugin:douyin-open-cli", {
    now: new Date("2026-12-13T10:00:00.000Z"),
  });
  assert.equal(created.ok, true);

  const serialized = serializePinnedWindowState(created.state);
  assert.equal(serialized.ok, true);
  assert.match(serialized.json, /^\{\n  "schemaVersion": 2,/);
  assert.match(serialized.json, /"pluginId": "douyin-open-cli"/);
  assert.ok(serialized.json.endsWith("\n"));

  const parsed = parsePinnedWindowJson(serialized.json);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.state, created.state);
  assert.equal(parsed.migrated, false);

  const unpinned = { ...created.state, pinned: false };
  const roundTrip = parsePinnedWindowJson(serializePinnedWindowState(unpinned).json);
  assert.equal(roundTrip.ok, true);
  assert.equal(roundTrip.state.pinned, false);

  const invalid = serializePinnedWindowState({ ...created.state, schemaVersion: 9 });
  assert.equal(invalid.ok, false);
});

test("prototype keys and unregistered ui=host plugins never resolve as host or non-string labels", () => {
  const protoKeys = ["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty"];
  for (const key of protoKeys) {
    assert.equal(buildHostPinnedPageDescriptor(key), null, `应拒绝原型键 ${key}`);

    const resolution = resolvePinnedPage({
      pageId: `plugin:${key}`,
      plugins: [{ id: key, name: `Plugin ${key}`, ui: "host", path: `C:\\plugins\\${key}` }],
    });
    assert.equal(resolution.status, "unsupported");
    assert.equal(resolution.descriptor.kind, "special");
    assert.equal(resolution.descriptor.embeddable, false);
    assert.equal(typeof resolution.descriptor.label, "string");
    assert.equal(resolution.descriptor.label, `Plugin ${key}`);

    const outcome = resolvePinnedPageForWindow({
      pageId: `plugin:${key}`,
      plugins: [{ id: key, name: `Plugin ${key}`, ui: "host", path: `C:\\plugins\\${key}` }],
    });
    assert.equal(outcome.activePageId, PINNED_FALLBACK_PAGE_ID);
    assert.equal(outcome.fallback?.status, "unsupported");
  }

  const unregistered = resolvePinnedPage({
    pageId: "plugin:custom_host_plugin",
    plugins: [{ id: "custom_host_plugin", name: "Custom Host", ui: "host", path: "C:\\plugins\\custom" }],
  });
  assert.equal(unregistered.status, "unsupported");
  assert.equal(unregistered.descriptor.embeddable, false);

  const tabs = buildPinnedPageTabs({
    plugins: [
      ...protoKeys.map((key) => ({ id: key, name: `Proto ${key}`, ui: "host", path: `C:\\plugins\\${key}` })),
      { id: "custom_host_plugin", name: "Custom Host", ui: "host", path: "C:\\plugins\\custom" },
      { id: "orca-monitor", name: "Orca 监控", ui: "host", path: "C:\\plugins\\orca-monitor" },
    ],
    extraPageIds: ["plugin:__proto__", "plugin:constructor", "plugin:toString", "plugin:custom_host_plugin"],
  });
  assert.deepEqual(
    tabs.map((tab) => tab.id),
    ["builtin:chat", "builtin:todo", "builtin:music", "builtin:assistant", "plugin:orca-monitor"],
  );
  for (const tab of tabs) {
    assert.equal(typeof tab.label, "string");
    assert.ok(tab.label.length > 0);
  }
});
