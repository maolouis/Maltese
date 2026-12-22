import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const lineCount = (path) => read(path).split("\n").length;

const panel = read("src/PluginsPanel.tsx");
const panelCss = read("src/PluginsPanel.css");
const tabPage = read("src/PluginTabPage.tsx");
const pluginWindow = read("src/plugins/PluginWindow.tsx");
const tauriConf = read("src-tauri/tauri.conf.json");
const billiardsTabPage = read("src/BilliardsTabPage.tsx");
const billiards = read("src/Billiards.tsx");
const billiardsSettings = read("src/BilliardsSettings.tsx");
const app = read("src/App.tsx");
const settingsWindow = read("src/SettingsWindow.tsx");
const pluginsRs = read("src-tauri/src/plugins.rs");
const libRs = read("src-tauri/src/lib.rs");
const orcaMonitor = read("src/plugins/orca-monitor/OrcaMonitor.tsx");
const orcaSettings = read("src/plugins/orca-monitor/OrcaMonitorSettings.tsx");
const douyin = read("src/plugins/douyin/DouyinOpenCliPlugin.tsx");
const douyinSettings = read("src/plugins/douyin/DouyinPluginSettings.tsx");
const video = read("src/plugins/video/VideoAutomationPlugin.tsx");

test("plugin cards expose two hover/focus quick actions for every UI plugin", () => {
  assert.match(panel, /className="plugin-card__quick-actions"/);
  assert.match(panel, /t\.plugins\.addToTabs/);
  assert.match(panel, /t\.plugins\.removeFromTabs/);
  assert.match(panel, /t\.plugins\.openSettings/);
  assert.match(panel, /aria-pressed=\{tabVisible\}/);
  // 旧的常驻 Tab 按钮与静态白名单都已下线。
  assert.equal(panel.includes("plugin-card__tab-toggle"), false);
  assert.equal(panel.includes("HOST_TAB_PLUGIN_IDS"), false);
  // 只有带 ui 的插件可操作；纯动作插件禁用并给提示。
  assert.match(panel, /const hasUi = typeof plugin\.ui === "string"/);
  assert.match(panel, /disabled=\{tabActionDisabled\}/);
  assert.match(panel, /disabled=\{settingsDisabled\}/);
  // 卸载时清理插件自己的 UI 偏好。
  assert.match(panel, /clearPluginUiSettings\(plugin\.id\)/);
});

test("quick actions CSS is keyboard/touch reachable and avoids hover-only interaction", () => {
  assert.match(panelCss, /\.plugin-card:hover \.plugin-card__quick-actions/);
  assert.match(panelCss, /\.plugin-card:focus-within \.plugin-card__quick-actions/);
  assert.match(panelCss, /\.plugin-card:focus-visible \.plugin-card__quick-actions/);
  assert.match(panelCss, /@media \(hover: none\), \(pointer: coarse\)/);
  assert.match(panelCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(panelCss, /pointer-events: none/);
  assert.match(panelCss, /pointer-events: auto/);
});

test("PluginTabPage renders host, billiards and third-party HTML branches with sandboxed settings hash", () => {
  assert.match(tabPage, /pluginId === "billiards"/);
  assert.match(tabPage, /<BilliardsTabPage \/>/);
  assert.match(tabPage, /<iframe/);
  assert.match(tabPage, /convertFileSrc\(pluginUi\)/);
  assert.match(tabPage, /#maltese-settings=1/);
  assert.match(tabPage, /sandbox=\{PLUGIN_IFRAME_SANDBOX\}/);
  assert.match(tabPage, /csp=\{PLUGIN_IFRAME_CSP\}/);
  assert.match(tabPage, /from "\.\/plugins\/pluginSandbox"/);
  assert.equal(tabPage.includes("allow-top-navigation"), false);
  assert.match(tabPage, /usePluginSettingsRequest\(pluginId\)/);
});

test("billiards tab page owns no game loop or desktop icon lifecycle", () => {
  assert.equal(/desktop_icons_/.test(billiardsTabPage), false);
  assert.equal(/<canvas/i.test(billiardsTabPage), false);
  assert.match(billiardsTabPage, /invoke\("open_billiards_window"\)/);
  assert.match(billiardsTabPage, /usePluginSettingsRequest\(BILLIARDS_PLUGIN_ID\)/);
  assert.match(billiardsSettings, /data-plugin-settings=\{BILLIARDS_PLUGIN_ID\}/);
  assert.match(billiardsSettings, /role="switch"/);
  assert.match(billiardsSettings, /CLEAR_HISTORY_KEY/);

  // 全屏游戏只做接线，并保持在 900 行以内。
  assert.ok(lineCount("src/Billiards.tsx") <= 900, `Billiards.tsx=${lineCount("src/Billiards.tsx")}`);
  assert.match(billiards, /maltese-billiards-settings/);
  assert.match(billiards, /useBilliardsSettings\(\)/);
  assert.match(billiards, /updateBilliardsSettings\(\{ showGuides: !showGuides \}\)/);
});

test("unified settings no longer owns Orca bubble switches; App reads the plugin namespace", () => {
  assert.equal(settingsWindow.includes("orcaBubbleTaskDone"), false);
  assert.equal(settingsWindow.includes("orcaBubbleNeedsYou"), false);
  assert.equal(settingsWindow.includes("normalizeOrcaBubbleSwitches"), false);
  assert.equal(app.includes("normalizeOrcaBubbleSwitches"), false);
  assert.equal(app.includes("...DEFAULT_ORCA_BUBBLE_SWITCHES"), false);
  assert.match(app, /useOrcaPluginBubbleSettings\(\)/);
  assert.match(app, /useOrcaBubbleNotifications\(bubbleQueue, \(\) => \{/);
  assert.match(orcaSettings, /data-plugin-settings=\{ORCA_MONITOR_PLUGIN_ID\}/);
  assert.match(orcaSettings, /setOrcaBubbleSwitch/);
  assert.match(orcaMonitor, /usePluginSettingsRequest\(ORCA_MONITOR_PLUGIN_ID\)/);
  assert.match(orcaMonitor, /aria-label="Orca 监控设置"/);
});

test("video, douyin and billiards settings intents are wired inside their panels", () => {
  assert.match(video, /usePluginSettingsRequest\("video-automation"\)/);
  assert.match(video, /node\.open = true/);
  assert.match(video, /data-plugin-settings="video-automation"/);
  assert.match(video, /scrollIntoView/);

  assert.match(douyin, /usePluginSettingsRequest\(DOUYIN_OPEN_CLI_PLUGIN_ID\)/);
  assert.match(douyin, /douyinApi\.videos\(videoLimitRef\.current\)/);
  assert.match(douyin, /document\.hidden/);
  assert.match(douyinSettings, /data-plugin-settings=\{DOUYIN_OPEN_CLI_PLUGIN_ID\}/);
  assert.match(douyinSettings, /videoLimit/);
  assert.match(douyinSettings, /autoRefreshMinutes/);
});

test("plugin window and Rust commands carry the optional settings section without starting games", () => {
  assert.match(pluginsRs, /section: Option<String>/);
  // 活动插件状态已合并成单把锁，分区在读取时被消费。
  assert.match(pluginsRs, /static ACTIVE_PLUGIN: Mutex<Option<ActivePluginState>>/);
  assert.equal(pluginsRs.includes("ACTIVE_PLUGIN_SECTION"), false);
  assert.match(pluginsRs, /section: state\.section\.take\(\)/);
  assert.match(pluginsRs, /"section": section/);
  assert.match(libRs, /section: Option<String>/);
  assert.match(libRs, /section\.as_deref\(\) == Some\("settings"\)/);
  assert.match(libRs, /maltese-billiards-settings/);
  const settingsBranch = libRs.slice(
    libRs.indexOf('section.as_deref() == Some("settings")'),
    libRs.indexOf("} else {", libRs.indexOf('section.as_deref() == Some("settings")')),
  );
  assert.match(settingsBranch, /maltese-billiards-settings/);
  assert.equal(settingsBranch.includes("maltese-billiards-start"), false);
});

test("third-party html iframes cannot read other asset-protocol files", () => {
  // 三个 iframe 共用同一个 sandbox 常量：不携带 allow-same-origin，页面落在 opaque origin；
  // 同时使用共享 CSP 禁网并禁止嵌套 frame。
  const pinnedHost = read("src/PinnedPluginHost.tsx");
  const sandboxModule = read("src/plugins/pluginSandbox.ts");
  for (const page of [tabPage, pluginWindow, pinnedHost]) {
    assert.match(page, /PLUGIN_IFRAME_SANDBOX/);
    assert.match(page, /PLUGIN_IFRAME_CSP/);
    assert.equal(/sandbox="[^"]*allow-same-origin/.test(page), false);
    assert.equal(page.includes("allow-top-navigation"), false);
  }
  assert.match(sandboxModule, /export const PLUGIN_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups"/);
  assert.equal(
    sandboxModule.match(/PLUGIN_IFRAME_SANDBOX = "([^"]*)"/)?.[1]?.split(" ").includes("allow-same-origin"),
    false,
  );
  assert.match(sandboxModule, /connect-src 'none'/);
  assert.match(sandboxModule, /frame-src 'none'/);
  assert.match(sandboxModule, /object-src 'none'/);
  assert.match(sandboxModule, /base-uri 'none'/);
  assert.match(sandboxModule, /form-action 'none'/);
  assert.match(sandboxModule, /default-src 'none'/);

  // 资产协议不再整盘放行 $RESOURCE，只保留静态资源子目录。
  assert.equal(tauriConf.includes('"$RESOURCE/**"'), false);
  assert.match(tauriConf, /"\$RESOURCE\/assets\/\*\*"/);
  assert.match(tauriConf, /"\$RESOURCE\/resources\/\*\*"/);
  // 运行时按 data_root 精确放行 plugins / pet-gifs / sounds。
  assert.match(libRs, /allow_runtime_asset_scope/);
  assert.match(libRs, /asset_protocol_scope\(\)/);
  assert.match(libRs, /\["plugins", "pet-gifs", "sounds"\]/);
});

test("resolve_ui_file rejects absolute, UNC and escaped plugin ui paths", () => {
  assert.match(pluginsRs, /relative\.is_absolute\(\)/);
  assert.ok(
    pluginsRs.includes("matches!(name.chars().next(), Some('/') | Some('\\\\'))"),
    "leading separator must be rejected",
  );
  assert.match(pluginsRs, /candidate_canonical\.starts_with\(&directory_canonical\)/);
});

test("plugin window refuses disabled third-party plugins and late snapshots", () => {
  assert.match(pluginWindow, /loadDisabledPlugins/);
  assert.match(pluginWindow, /插件已停用，请在插件中心启用。/);
  assert.match(pluginWindow, /if \(openedByEventRef\.current !== null\) return;/);
  assert.match(pluginWindow, /maltese-disabled-plugins|DISABLED_PLUGINS_KEY/);
});
