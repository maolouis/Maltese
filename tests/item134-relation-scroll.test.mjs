// Item #134 热修：关系插件在「独立插件窗口」和「主面板标签页」两种宿主下
// 内容超出高度时必须能上下滚动，且页面/插件内层不能各出一条滚动条。
//
// 这里做 CSS 布局契约与宿主包裹结构的源码断言；真机滚轮/拖动/键盘滚动由 QA 实测。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

/** 取出某个顶层选择器的声明块（用于断言 overflow / 高度链）。 */
function rule(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `缺少选择器 ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.notEqual(close, -1, `选择器 ${selector} 的声明块未闭合`);
  return css.slice(open + 1, close);
}

const relationCss = read("src/plugins/relation/RelationPlugin.css");
const appCss = read("src/App.css");
const pluginWindowCss = read("src/plugins/PluginWindow.css");
const videoAutomationCss = read("src/plugins/video/VideoAutomationPlugin.css");
const pluginTabPage = read("src/PluginTabPage.tsx");
const relationPlugin = read("src/plugins/relation/RelationPlugin.tsx");

test("关系插件根节点是 .relation，注册页和关系面板都覆盖", () => {
  // T-56 起根节点的无障碍名称走 i18n（t.eyebrow），类名与结构保持不变。
  const root = /<section className="relation" aria-label=\{t\.eyebrow\}>/;
  assert.match(relationPlugin, root);
  assert.equal(
    (relationPlugin.match(new RegExp(root.source, "g")) ?? []).length,
    2,
    "注册页与关系面板两个分支都应以 .relation 作为根节点",
  );
});

test("关系容器自身可滚动：border-box 定高 + min-height 0 + overflow-y auto", () => {
  const block = rule(relationCss, ".relation");
  assert.match(block, /box-sizing:\s*border-box/);
  assert.match(block, /flex:\s*1/);
  assert.match(block, /min-height:\s*0/);
  assert.match(block, /overflow-y:\s*auto/);
});

test("主面板标签页高度链闭合，滚动交给唯一内容层", () => {
  const page = rule(appCss, ".plugin-tab-page");
  assert.match(page, /height:\s*100%/);
  assert.match(page, /min-height:\s*0/);
  assert.doesNotMatch(page, /overflow(-y)?:\s*auto/, "页面本身不滚动，避免与内容层双滚动条");

  const scroll = rule(appCss, ".plugin-tab-page__scroll");
  assert.match(scroll, /flex:\s*1/);
  assert.match(scroll, /min-height:\s*0/);
  assert.match(scroll, /overflow-y:\s*auto/);
});

test("PluginTabPage 用唯一滚动层包裹宿主内容，notice 不进入滚动层", () => {
  const scrollLayer = '<div className="plugin-tab-page__scroll">{content}</div>';
  assert.ok(pluginTabPage.includes(scrollLayer), "宿主内容应包在 plugin-tab-page__scroll 内");
  assert.ok(
    pluginTabPage.indexOf('className="plugin-tab-page__notice"') > pluginTabPage.indexOf(scrollLayer),
    "notice 应留在滚动层外，避免提示条被内容顶出可视区",
  );
});

test("独立插件窗口仍由 flex 定高 body 约束关系页，关系页内部滚动且无第二层滚动条", () => {
  const body = rule(pluginWindowCss, ".plugin-window__body");
  assert.match(body, /min-height:\s*0/);
  assert.match(body, /overflow:\s*hidden/);
  assert.doesNotMatch(body, /overflow-y:\s*auto/, "body 不滚动，滚动交给关系页自身");

  const child = rule(pluginWindowCss, ".plugin-window__body > *");
  assert.match(child, /flex:\s*1/);
  assert.match(child, /min-height:\s*0/);
});

test("视频插件独立窗闭合三级 flex 高度链，最小 520×420 也可内部滚动", () => {
  const page = rule(pluginWindowCss, ".plugin-window__body > .plugins-page");
  assert.match(page, /flex:\s*1/);
  assert.match(page, /min-height:\s*0/);
  assert.match(page, /display:\s*flex/);
  assert.match(page, /overflow:\s*hidden/);

  const card = rule(pluginWindowCss, ".plugin-window__body .plugin-video-card");
  assert.match(card, /box-sizing:\s*border-box/);
  assert.match(card, /flex:\s*1/);
  assert.match(card, /min-height:\s*0/);
  assert.match(card, /display:\s*flex/);
  assert.match(card, /overflow:\s*hidden/);

  const video = rule(pluginWindowCss, ".plugin-window__body .video-automation");
  assert.match(video, /box-sizing:\s*border-box/);
  assert.match(video, /flex:\s*1/);
  assert.match(video, /min-height:\s*0/);
  assert.match(video, /overflow-y:\s*auto/);

  // 小结/历史区块在插件窗和 Tab 页里不能再出内层滚动条。
  const section = rule(
    videoAutomationCss,
    ":is(.plugin-window, .plugin-tab-page) .video-automation .video-section__body",
  );
  assert.match(section, /max-height:\s*none/);
  assert.match(section, /overflow-y:\s*visible/);
});
