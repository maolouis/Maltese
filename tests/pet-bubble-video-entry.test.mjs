// P1-8：气泡「看视频」入口必须遵守插件安装/停用状态。
//
// 视频插件已安装且未停用、又没进主 Tab 时，气泡才拿到独立窗口标记；
// 停用或卸载后主窗口不再下发标记，气泡与主窗口回退面板都不该渲染入口。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  bubbleAvailablePages,
  bubbleShowsVideoLink,
  showVideoWindowLink,
  VIDEO_WINDOW_PAGE,
} from "../src/petBubblePages.ts";
import { buildTabs, normalizeTabPreferences } from "../src/tabPreferences.ts";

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
const BUILTIN_IDS = ["todo", "music", "clipboard", "assistant", "chat", "plugins"];
const VIDEO_PLUGIN = { id: "video-automation", name: "小狗刷视频", ui: "host", builtin: false };

function islandTabs(visibility = {}, plugins = [VIDEO_PLUGIN], disabledIds = []) {
  return buildTabs({
    builtinLabels: BUILTIN_LABELS,
    plugins,
    disabledIds,
    preferences: normalizeTabPreferences({ version: 1, visibility }),
  });
}

test("已安装未停用、未进主 Tab：气泡下发独立窗口标记", () => {
  const tabs = islandTabs();
  const pages = bubbleAvailablePages(tabs, [VIDEO_PLUGIN], []);
  assert.deepEqual(pages.slice(0, BUILTIN_IDS.length), BUILTIN_IDS);
  assert.equal(pages.includes(VIDEO_WINDOW_PAGE), true);
  assert.equal(pages.filter((page) => page === VIDEO_WINDOW_PAGE).length, 1);
  assert.equal(showVideoWindowLink(tabs, [VIDEO_PLUGIN], []), true);
  assert.equal(bubbleShowsVideoLink(pages, []), true);
});

test("已停用：不发标记，气泡与主窗口回退面板都不渲染入口", () => {
  const disabledIds = ["video-automation"];
  const tabs = islandTabs({}, [VIDEO_PLUGIN], disabledIds);
  const pages = bubbleAvailablePages(tabs, [VIDEO_PLUGIN], disabledIds);
  assert.deepEqual(pages, BUILTIN_IDS);
  assert.equal(pages.includes(VIDEO_WINDOW_PAGE), false);
  assert.equal(showVideoWindowLink(tabs, [VIDEO_PLUGIN], disabledIds), false);
  assert.equal(bubbleShowsVideoLink(pages, []), false);
});

test("未安装（含无界面插件）：没有「看视频」死按钮", () => {
  const emptyPages = bubbleAvailablePages(islandTabs(), [], []);
  assert.deepEqual(emptyPages, BUILTIN_IDS);
  assert.equal(emptyPages.includes(VIDEO_WINDOW_PAGE), false);
  assert.equal(showVideoWindowLink(islandTabs(), [], []), false);
  assert.equal(bubbleShowsVideoLink(emptyPages, []), false);

  // ui 为空时插件窗口没有可渲染页面，按「不可打开」处理。
  const noUi = [{ id: "video-automation", name: "小狗刷视频", ui: null }];
  const noUiPages = bubbleAvailablePages(islandTabs({}, noUi), noUi, []);
  assert.equal(noUiPages.includes(VIDEO_WINDOW_PAGE), false);
  assert.equal(bubbleShowsVideoLink(noUiPages, []), false);
});

test("已加入主 Tab：只保留动态 plugin: 页签，不重复出兜底按钮", () => {
  const tabs = islandTabs({ "plugin:video-automation": true });
  const pages = bubbleAvailablePages(tabs, [VIDEO_PLUGIN], []);
  assert.equal(pages.includes("plugin:video-automation"), true);
  assert.equal(pages.includes(VIDEO_WINDOW_PAGE), false);
  assert.equal(showVideoWindowLink(tabs, [VIDEO_PLUGIN], []), false);

  const pluginPages = [{ id: "plugin:video-automation", label: "小狗刷视频" }];
  assert.equal(bubbleShowsVideoLink(pages, pluginPages), false);
  assert.equal(bubbleShowsVideoLink([VIDEO_WINDOW_PAGE], pluginPages), false);
});

test("旧 payload（availablePages 未传）保持默认显示", () => {
  assert.equal(bubbleShowsVideoLink(null, []), true);
  assert.equal(bubbleShowsVideoLink(undefined, null), true);
  assert.equal(bubbleShowsVideoLink([], []), false);
  assert.equal(bubbleShowsVideoLink([VIDEO_WINDOW_PAGE], null), true);
});

test("PetBubble 用统一判定渲染兜底按钮，App 透传标记且不再硬编码", () => {
  const bubble = src("PetBubble.tsx");
  assert.match(bubble, /import \{ bubbleShowsVideoLink \} from "\.\/petBubblePages\.ts"/);
  assert.match(bubble, /\{showVideoLink && \(/);
  assert.doesNotMatch(bubble, /\{!videoTabVisible && \(/);
  assert.doesNotMatch(bubble, /const VIDEO_TAB_ID = "plugin:video-automation"/);

  const app = src("App.tsx");
  assert.match(app, /const bubblePages = bubbleAvailablePages\(tabs, pluginCatalog\.plugins, pluginCatalog\.disabledIds\);/);
  assert.match(app, /availablePages: meta\.pages,/);
  assert.match(app, /showVideoWindowLink\(tabs, pluginCatalog\.plugins, pluginCatalog\.disabledIds\)/);
  assert.doesNotMatch(app, /availablePages: meta\.tabs\.map/);
  assert.doesNotMatch(app, /!tabs\.some\(\(tab\) => tab\.id === "plugin:video-automation"\)/);
});
