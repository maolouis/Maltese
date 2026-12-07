import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import {
  buildTabs,
  normalizeTabPreferences,
} from "../src/tabPreferences.ts";

const root = new URL("../", import.meta.url);
const src = (path) => readFileSync(new URL(`src/${path}`, root), "utf8");

const BUILTIN_LABELS = {
  todo: "待办",
  music: "音乐",
  clipboard: "剪贴板",
  assistant: "快捷",
  chat: "聊天",
  plugins: "插件",
};

const examplePlugins = readdirSync(new URL("examples/plugins/", root), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => {
    const manifest = JSON.parse(readFileSync(new URL(`examples/plugins/${entry.name}/plugin.json`, root), "utf8"));
    return { id: manifest.id, name: manifest.name, ui: manifest.ui ?? null, builtin: false };
  });

function tabs(visibility = {}, disabledIds = []) {
  return buildTabs({
    builtinLabels: BUILTIN_LABELS,
    plugins: examplePlugins,
    disabledIds,
    preferences: normalizeTabPreferences({ version: 1, visibility }),
  });
}

test("video-automation is a dynamic plugin tab, hidden by default and toggleable", () => {
  assert.deepEqual(tabs().map((tab) => tab.id), [
    "todo", "music", "clipboard", "assistant", "chat", "plugins",
  ]);
  assert.deepEqual(tabs({ "plugin:video-automation": true }).map((tab) => tab.id).slice(-1), [
    "plugin:video-automation",
  ]);
  assert.equal(tabs({ "plugin:video-automation": true }).at(-1).label, "小狗刷视频");
  // 停用后 Tab 消失，偏好本身仍保留；重新启用即恢复。
  assert.equal(tabs({ "plugin:video-automation": true }, ["video-automation"]).some((tab) => tab.id === "plugin:video-automation"), false);
  assert.deepEqual(tabs({ "plugin:video-automation": true }, []).map((tab) => tab.id).includes("plugin:video-automation"), true);
});

test("only the first-party host whitelist can become a tab; old relationship/billiards/html stay out", () => {
  const allVisible = {};
  for (const plugin of examplePlugins) allVisible[`plugin:${plugin.id}`] = true;
  const ids = tabs(allVisible).map((tab) => tab.id);
  assert.deepEqual(ids.slice(-4), [
    "plugin:video-automation",
    "plugin:orca-monitor",
    "plugin:relation",
    "plugin:douyin-open-cli",
  ]);
  for (const excluded of ["plugin:relationship", "plugin:billiards", "plugin:hello-world"]) {
    assert.equal(ids.includes(excluded), false, excluded);
  }
});

test("video page only renders the automation panel and the plugin center no longer embeds video", () => {
  const videoPage = src("VideoPage.tsx");
  assert.match(videoPage, /VideoAutomationPanel/);
  assert.doesNotMatch(videoPage, /PluginsPanel/);
  assert.doesNotMatch(videoPage, /import\s*\{\s*PluginsPanel/);

  const pluginsPanel = src("PluginsPanel.tsx");
  assert.doesNotMatch(pluginsPanel, /VideoAutomationPanel|VideoPage|plugin-video-card/);
  assert.match(pluginsPanel, /plugin\.id !== "relationship"/);
  assert.match(pluginsPanel, /t\.plugins\.showInTabs/);
  assert.match(pluginsPanel, /t\.plugins\.hideFromTabs/);
  assert.match(pluginsPanel, /setTabVisibility/);
});

test("App uses the extracted tab bar and renders plugin:<id> inline without a builtin video tab", () => {
  const app = src("App.tsx");
  assert.match(app, /<IslandTabBar/);
  assert.match(app, /tabs=\{tabs\}/);
  assert.match(app, /page === "plugins" && <PluginsPanel \/>/);
  assert.match(app, /page\.startsWith\(PLUGIN_TAB_PREFIX\)/);
  assert.match(app, /<PluginTabPage/);
  assert.doesNotMatch(app, /page === "video"/);
  assert.doesNotMatch(app, /<VideoPage/);
  assert.match(app, /t\.island\.shortcuts/);
});

test("plugin window and plugin tab share the host registry", () => {
  assert.match(src("plugins/PluginWindow.tsx"), /renderHostPlugin/);
  const registry = src("plugins/pluginHostRegistry.tsx");
  assert.match(registry, /"video-automation"/);
  assert.match(registry, /"orca-monitor"/);
  assert.match(registry, /relation/);
  assert.match(registry, /"douyin-open-cli"/);
  assert.doesNotMatch(registry, /relationship\/RelationshipPlugin/);
});
