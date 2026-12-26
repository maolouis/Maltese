// T-69 macOS 首版平台能力表与前端入口裁剪契约测试。
// 纯函数测试显式注入 mac=true / false，不依赖运行测试机器的 navigator.platform。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MAC_UNSUPPORTED_REASONS,
  WINDOWS_ONLY_PLUGIN_IDS,
  buildPlatformCapabilities,
  detectPlatformKind,
  isBuiltinTabSupportedOnPlatform,
  isMac,
  isPluginSupportedOnPlatform,
  platformCapabilities,
} from "../src/platformCapabilities.ts";
import {
  buildTabs,
  initialPageFromPreferences,
  normalizeTabPreferences,
  selectUiTabPlugins,
  shouldResetPage,
} from "../src/tabPreferences.ts";
import {
  VIDEO_WINDOW_PAGE,
  bubbleAvailablePages,
  bubbleShowsVideoLink,
  showVideoWindowLink,
} from "../src/petBubblePages.ts";

const root = new URL("../", import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), "utf8");

const BUILTIN_LABELS = {
  todo: "待办",
  music: "音乐",
  clipboard: "剪贴板",
  assistant: "快捷",
  chat: "聊天",
  plugins: "插件",
};

const VIDEO_PLUGIN = { id: "video-automation", name: "小狗刷视频", ui: "host", builtin: false };
const ORCA_PLUGIN = { id: "orca-monitor", name: "Orca Monitor", ui: "host", builtin: true };
const BILLIARDS_PLUGIN = { id: "billiards", name: "桌面台球", ui: "host", builtin: false };
const RELATION_PLUGIN = { id: "relation", name: "关系图谱", ui: "host", builtin: true };
const DOUYIN_PLUGIN = { id: "douyin-open-cli", name: "抖音开放 CLI", ui: "host", builtin: false };
const PLUGINS = [VIDEO_PLUGIN, ORCA_PLUGIN, BILLIARDS_PLUGIN, RELATION_PLUGIN, DOUYIN_PLUGIN];

test("平台识别兼容 Apple Silicon WKWebView（platform=MacIntel / UA 含 Mac OS X）与 Windows", () => {
  assert.equal(
    detectPlatformKind({
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    }),
    "macos",
  );
  assert.equal(detectPlatformKind({ platform: "MacIntel", userAgent: "" }), "macos");
  assert.equal(detectPlatformKind({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }), "windows");
  assert.equal(detectPlatformKind({ platform: "Win64", userAgent: "" }), "windows");
  assert.equal(detectPlatformKind(null), "linux");
  assert.equal(detectPlatformKind({}), "linux");

  // Node / Windows 测试环境下运行时默认实例不是 mac，保证既有 Windows 行为不变。
  assert.equal(isMac, false);
  assert.equal(platformCapabilities.supportsMusicSession, true);
});

test("Windows 能力表保持原能力，macOS 能力表关闭未适配能力且不伪造 AppleScript/监听成功", () => {
  const win = buildPlatformCapabilities(false);
  for (const [key, value] of Object.entries(win)) {
    if (key === "supportsAppleScriptMusicControl") {
      assert.equal(value, false, "AppleScript 音乐控制在首版未实现，任何平台都不应伪造为支持");
    } else {
      assert.equal(value, true, `Windows ${key} 应保持支持`);
    }
  }

  const mac = buildPlatformCapabilities(true);
  const expectedOff = [
    "supportsNativePetRenderer",
    "supportsMusicSession",
    "supportsAppleScriptMusicControl",
    "supportsVideoBrowser",
    "supportsOrcaMonitor",
    "supportsComputerUse",
    "supportsDesktopIcons",
    "supportsBilliards",
    "supportsMessengerNotifications",
    "supportsClipboardHistory",
    "supportsClipboardBubble",
    "supportsBongoKeyboard",
    "supportsFollowCursor",
    "supportsForegroundActivity",
    "supportsFullscreenAvoid",
    "supportsStartAppsScan",
    "supportsAgentStatusHooks",
    "supportsDouyinAutoInstall",
  ];
  for (const key of expectedOff) {
    assert.equal(mac[key], false, `macOS ${key} 应为 false`);
    assert.equal(typeof MAC_UNSUPPORTED_REASONS[key], "string");
    assert.ok(MAC_UNSUPPORTED_REASONS[key].length > 0, `${key} 应有可读降级原因`);
  }
  // 跨平台保留且标注为可选/实验的入口：
  assert.equal(mac.supportsQQMail, true);
});

test("插件与内置页签平台过滤仅对 mac 生效", () => {
  for (const id of WINDOWS_ONLY_PLUGIN_IDS) {
    assert.equal(isPluginSupportedOnPlatform(id, true), false);
    assert.equal(isPluginSupportedOnPlatform(id, false), true);
  }
  for (const id of ["relation", "douyin-open-cli", "custom-user-plugin"]) {
    assert.equal(isPluginSupportedOnPlatform(id, true), true, `${id} 属于降级保留而非硬隐藏`);
  }
  assert.deepEqual(WINDOWS_ONLY_PLUGIN_IDS, ["video-automation", "orca-monitor", "billiards"]);

  assert.equal(isBuiltinTabSupportedOnPlatform("music", true), false);
  assert.equal(isBuiltinTabSupportedOnPlatform("clipboard", true), false);
  assert.equal(isBuiltinTabSupportedOnPlatform("todo", true), true);
  assert.equal(isBuiltinTabSupportedOnPlatform("chat", true), true);
  assert.equal(isBuiltinTabSupportedOnPlatform("music", false), true);
  assert.equal(isBuiltinTabSupportedOnPlatform("clipboard", false), true);
});

test("mac 下 buildTabs / selectUiTabPlugins / 上次页面恢复同时过滤隐藏页签与插件", () => {
  const preferences = normalizeTabPreferences({
    version: 1,
    visibility: {
      "plugin:video-automation": true,
      "plugin:orca-monitor": true,
      "plugin:billiards": true,
      "plugin:relation": true,
      "plugin:douyin-open-cli": true,
    },
    lastPage: "music",
  });
  const plugins = PLUGINS.map((plugin, idx) => ({
    ...plugin,
    // 偏好里只显式勾选了部分插件；全量可见性在 visibility 中给出。
    id: plugin.id,
    name: PLUGINS[idx].name,
  }));

  const macSelected = selectUiTabPlugins(plugins, [], true).map((p) => p.id);
  assert.deepEqual(macSelected, ["relation", "douyin-open-cli"]);

  const macTabs = buildTabs({ builtinLabels: BUILTIN_LABELS, plugins, preferences, mac: true });
  assert.deepEqual(
    macTabs.map((t) => t.id),
    ["todo", "assistant", "chat", "plugins", "plugin:relation", "plugin:douyin-open-cli"],
  );
  assert.equal(macTabs.some((t) => t.id === "music"), false);
  assert.equal(macTabs.some((t) => t.id === "clipboard"), false);
  assert.equal(macTabs.some((t) => t.id === "plugin:video-automation"), false);

  // Windows 分支完全不变：music/clipboard 与显式启用的插件页签照常出现。
  const winTabs = buildTabs({ builtinLabels: BUILTIN_LABELS, plugins, preferences, mac: false });
  for (const id of ["todo", "music", "clipboard", "assistant", "chat", "plugins", "plugin:video-automation", "plugin:orca-monitor"]) {
    assert.equal(winTabs.some((t) => t.id === id), true, `Windows 页签 ${id} 应保留`);
  }

  // 上次页面恢复遇到 Mac 不支持的目标时返回 null，交给现有 resolveFallbackTab 回退。
  assert.equal(initialPageFromPreferences({ ...preferences, lastPage: "music" }, true), null);
  assert.equal(initialPageFromPreferences({ ...preferences, lastPage: "clipboard" }, true), null);
  assert.equal(initialPageFromPreferences({ ...preferences, lastPage: "plugin:video-automation" }, true), null);
  assert.equal(initialPageFromPreferences({ ...preferences, lastPage: "music" }, false), "music");
  assert.equal(initialPageFromPreferences({ ...preferences, lastPage: "plugin:video-automation" }, false), "plugin:video-automation");

  assert.equal(shouldResetPage("music", macTabs, { catalogLoaded: true }), true);
  assert.equal(shouldResetPage("plugin:video-automation", macTabs, { catalogLoaded: true }), true);
  assert.equal(shouldResetPage("todo", macTabs, { catalogLoaded: true }), false);
});

test("mac 下气泡页列表与「看视频」链接（含旧 payload）全部关闭，Windows 不受影响", () => {
  const winPrefs = normalizeTabPreferences({ version: 1, visibility: {} });
  const winTabs = buildTabs({ builtinLabels: BUILTIN_LABELS, plugins: [VIDEO_PLUGIN], preferences: winPrefs, mac: false });
  assert.equal(showVideoWindowLink(winTabs, [VIDEO_PLUGIN], [], false), true);
  assert.equal(bubbleAvailablePages(winTabs, [VIDEO_PLUGIN], [], false).includes(VIDEO_WINDOW_PAGE), true);
  assert.equal(bubbleShowsVideoLink([VIDEO_WINDOW_PAGE], [], false), true);
  assert.equal(bubbleShowsVideoLink(null, null, false), true);

  const macPrefs = normalizeTabPreferences({ version: 1, visibility: {} });
  const macTabs = buildTabs({ builtinLabels: BUILTIN_LABELS, plugins: [VIDEO_PLUGIN], preferences: macPrefs, mac: true });
  assert.equal(showVideoWindowLink(macTabs, [VIDEO_PLUGIN], [], true), false);
  const macPages = bubbleAvailablePages(macTabs, [VIDEO_PLUGIN], [], true);
  assert.equal(macPages.includes(VIDEO_WINDOW_PAGE), false);
  assert.equal(macPages.includes("plugin:video-automation"), false);
  assert.equal(macPages.includes("music"), false);
  assert.equal(macPages.includes("clipboard"), false);
  assert.deepEqual(macPages, ["todo", "assistant", "chat", "plugins"]);
  assert.equal(bubbleShowsVideoLink(null, null, true), false);
  assert.equal(bubbleShowsVideoLink([VIDEO_WINDOW_PAGE], [], true), false);
});

test("源码集成契约：入口裁剪接线与手动 CI 约束保持一致", () => {
  const app = read("src/App.tsx");
  assert.match(app, /from "\.\/platformCapabilities"/);
  assert.match(app, /supportsMusicSession && page === "music"/);
  assert.match(app, /supportsClipboardHistory && page === "clipboard"/);
  assert.match(app, /isPluginSupportedOnPlatform\(page\.slice\(PLUGIN_TAB_PREFIX\.length\)\)/);

  // 禁止引入新的 npm 依赖来探测平台。
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.dependencies?.["@tauri-apps/plugin-os"], undefined);
  assert.equal(pkg.devDependencies?.["@tauri-apps/plugin-os"], undefined);
  // 版本一致性而非写死版本号：三处版本字段始终相同。
  const tauriConf = JSON.parse(read("src-tauri/tauri.conf.json"));
  const cargoToml = read("src-tauri/Cargo.toml");
  const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  assert.ok(cargoVersion, "Cargo.toml 应有 package version");
  assert.equal(tauriConf.version ?? pkg.version, pkg.version);
  assert.equal(cargoVersion, pkg.version);

  // 手动 CI 工作流关键文本约束（YAML 结构由独立 PyYAML 校验脚本验证）。
  const workflow = read(".github/workflows/macos-demo-build.yml");
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s{2}push:/m);
  assert.doesNotMatch(workflow, /^\s{2}pull_request:/m);
  assert.doesNotMatch(workflow, /^\s{2}schedule:/m);
  assert.match(workflow, /runs-on:\s*macos-latest/);
  assert.match(workflow, /tauri build/);
  assert.match(workflow, /--target\s+aarch64-apple-darwin/);
  assert.match(workflow, /--ci\b/);
  assert.equal(workflow.includes("--no-sign"), false, "禁止传 --no-sign（Tauri 已明确废弃该参数）");
  assert.equal(workflow.includes("TAURI_SIGNING_PRIVATE_KEY"), false, "内部演示构建不得依赖 updater 签名私钥");
});
