// Item #130 Track 2 收口：关系插件设置意图 + 气泡可见页 P2-2/#131 动态插件入口。
//
// 本文件只做源码契约与行数门禁；UI 行为由 tsc / vite / 实机验收覆盖。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

function lines(relative) {
  return read(relative).split("\n").length;
}

const app = read("src/App.tsx");
const petBubble = read("src/PetBubble.tsx");
const petBubbleCss = read("src/PetBubble.css");
const appCss = read("src/App.css");
const libRs = read("src-tauri/src/lib.rs");
const relation = read("src/plugins/relation/RelationPlugin.tsx");
const adminSettings = read("src/plugins/relation/AdminSettings.tsx");
const remindersPanel = read("src/plugins/relation/RemindersPanel.tsx");

test("App 把当前可见 tabs 与插件页签透传给 Rust show_pet_bubble", () => {
  assert.match(app, /const bubbleMetaRef = useRef\(\{/);
  assert.match(app, /bubbleDurationMs: settings\.bubbleDurationMs,\s*activeTodoTitle,\s*page,\s*pageLabel,\s*tabs,/);
  assert.match(app, /bubbleMetaRef\.current = \{ \.\.\.bubbleMetaRef\.current, bubbleDurationMs: settings\.bubbleDurationMs, activeTodoTitle, page, pageLabel, tabs, pages: bubblePages \};/);
  assert.match(app, /const bubblePages = bubbleAvailablePages\(tabs, pluginCatalog\.plugins, pluginCatalog\.disabledIds\);/);
  assert.match(app, /availablePages: meta\.pages/);
  assert.match(app, /pluginPages: meta\.tabs\.filter\(\(tab\) => tab\.kind === "plugin"\)\.map\(\(tab\) => \(\{ id: tab\.id, label: tab\.label \}\)\)/);
});

test("Rust show_pet_bubble 将 availablePages/pluginPages 原样写进气泡 payload", () => {
  assert.match(libRs, /available_pages: Option<Vec<String>>/);
  assert.match(libRs, /plugin_pages: Option<Vec<BubblePluginPage>>/);
  assert.match(libRs, /"availablePages": available_pages/);
  assert.match(libRs, /"pluginPages": plugin_pages/);
  assert.match(libRs, /struct BubblePluginPage \{\s*id: String,\s*label: String,\s*\}/);
});

test("PetBubble 按 availablePages 过滤内置页，未传字段时保持旧口径", () => {
  assert.match(petBubble, /availablePages\?: string\[\] \| null/);
  assert.match(petBubble, /pluginPages\?: \{ id: string; label: string \}\[\] \| null/);
  assert.match(petBubble, /const visiblePages = Array\.isArray\(availablePages\) \? new Set\(availablePages\) : null/);
  assert.match(petBubble, /const isPageVisible = \(page: string\) => visiblePages === null \|\| visiblePages\.has\(page\)/);
  assert.match(petBubble, /if \(page !== "layout" && !isPageVisible\(page\)\) return;/);

  const builtinStart = petBubble.indexOf("const BUILTIN_LINKS");
  const builtinEnd = petBubble.indexOf("] as const;", builtinStart);
  const builtinLinks = petBubble.slice(builtinStart, builtinEnd + "] as const;".length);
  for (const page of ["todo", "music", "clipboard", "chat", "qq", "assistant"]) {
    assert.match(builtinLinks, new RegExp(`page: "${page}"`), `BUILTIN_LINKS 应包含 ${page}`);
  }
  assert.match(petBubble, /BUILTIN_LINKS\.filter\(\(link\) => isPageVisible\(link\.page\)\)/);
  assert.match(petBubble, /isPageVisible\("assistant"\) &&/);
  // 不允许再回到硬编码快捷栏直出；assistant 仅允许在带可见性守卫的菜单里出现。
  for (const page of ["todo", "music", "clipboard", "chat", "qq"]) {
    assert.equal(petBubble.includes(`openPage("${page}")`), false, `不应硬编码 openPage("${page}")`);
  }
  const assistantMenu = petBubble.indexOf('isPageVisible("assistant") &&');
  const assistantOpen = petBubble.indexOf('openPage("assistant")');
  assert.ok(assistantMenu > 0 && assistantOpen > assistantMenu, "assistant 菜单必须带可见性守卫");
});

test("PetBubble 动态渲染可见插件按钮，视频兜底入口遵守 P1-8 安装/停用态", () => {
  assert.match(petBubble, /import \{ bubbleShowsVideoLink \} from "\.\/petBubblePages\.ts"/);
  assert.match(petBubble, /const showVideoLink = bubbleShowsVideoLink\(payload\?\.availablePages, pluginPages\)/);
  assert.match(petBubble, /\{showVideoLink && \(/);
  assert.match(petBubble, /void invoke\("open_plugin_window", \{ id: "video-automation" \}\)/);
  assert.match(petBubble, /\{pluginPages\.map\(\(link\) => \(/);
  assert.match(petBubble, /onClick=\{\(\) => openPage\(link\.id\)\}/);
  assert.match(petBubble, /\{link\.label\}/);
});

test("主窗口 fallback 快捷入口同样只消费当前 tabs，不额外硬编码隐藏页", () => {
  assert.match(app, /tabs\.filter\(\(tab\) => tab\.id !== "plugins"\)\.map\(\(tab\) =>/);
  assert.equal(app.includes('onOpenPage("qq")'), false, "fallback 不应再硬编码消息页");
  // P1-8：视频兜底入口改为「已安装且未停用」才渲染，不再假定插件永远可打开。
  assert.match(app, /showVideoWindowLink\(tabs, pluginCatalog\.plugins, pluginCatalog\.disabledIds\)/);
  assert.match(app, /open_plugin_window", \{ id: "video-automation" \}/);
});

test("极窄窗 CSS 用 min(96px, 100%) 兜底，并在 280px 级单列", () => {
  assert.match(
    petBubbleCss,
    /grid-template-columns: repeat\(auto-fit, minmax\(min\(var\(--pet-bubble-link-min\), 100%\), 1fr\)\)/,
  );
  assert.match(
    appCss,
    /\.island-overlay \.pet-bubble-panel__links \{[\s\S]{0,160}?minmax\(min\(96px, 100%\), 1fr\)/,
  );
  assert.match(petBubbleCss, /@media \(max-width: 300px\)[\s\S]{0,140}?grid-template-columns: 1fr/);
  assert.match(appCss, /@media \(max-width: 300px\)[\s\S]{0,180}?grid-template-columns: 1fr/);
});

test("RelationPlugin 收到设置意图只展开管理员入口并聚焦安全按钮", () => {
  assert.match(relation, /usePluginSettingsRequest\("relation"\)/);
  assert.match(relation, /consumePluginSettingsRequest\("relation", settingsRequest\.nonce\)/);
  assert.match(relation, /setSettingsOpen\(true\)/);
  assert.match(relation, /adminEntryRef\.current\?\.scrollIntoView\(\{ block: "nearest" \}\)/);
  assert.match(relation, /adminEntryRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(relation, /ref=\{adminEntryRef\} type="button" onClick=\{\(\) => setSettingsOpen/);
  assert.match(adminSettings, /data-plugin-settings="relation" data-plugin-settings-section="admin"/);
  assert.match(remindersPanel, /data-plugin-settings-section="reminders"/);
});

test("关系插件隐身红线：未解锁端不渲染端点与地址输入，口令门禁完整", () => {
  assert.equal(relation.includes("endpointDraft"), false, "RelationPlugin 不应出现端点草稿");
  assert.equal(relation.includes("value={endpoint}"), false, "RelationPlugin 不应渲染端点");
  assert.equal(relation.includes('type="url"'), false, "RelationPlugin 不应恢复地址输入框");

  const unlockedStart = adminSettings.indexOf('{stage === "unlocked"');
  const unlockedEnd = adminSettings.indexOf("{error &&");
  assert.ok(unlockedStart > 0 && unlockedEnd > unlockedStart, "应能截取 AdminSettings 解锁分支");
  const beforeUnlocked = adminSettings.slice(0, unlockedStart);
  const unlocked = adminSettings.slice(unlockedStart, unlockedEnd);
  const afterUnlocked = adminSettings.slice(unlockedEnd);
  assert.equal(beforeUnlocked.includes("value={endpoint}"), false, "未解锁分支不得渲染端点");
  assert.equal(afterUnlocked.includes("value={endpoint}"), false, "解锁分支外不得残留端点");
  assert.ok(unlocked.includes("value={endpoint}"), "解锁后才允许渲染只读端点");
  assert.match(adminSettings, /adminUnlock\(password\)/);
  assert.match(adminSettings, /ticketRef\.current = view\.ticket/);
  assert.match(adminSettings, /deadlineRef\.current = Date\.now\(\) \+ view\.expiresInSeconds \* 1000/);
  assert.match(adminSettings, /void adminLock\(ticket\)/);
});

test("新增/改动业务模块保持 900 行以内", () => {
  for (const relative of [
    "src/PetBubble.tsx",
    "src/PetBubble.css",
    "src/plugins/relation/RelationPlugin.tsx",
    "src/plugins/relation/AdminSettings.tsx",
    "src/plugins/relation/RemindersPanel.tsx",
  ]) {
    assert.ok(lines(relative) <= 900, `${relative}=${lines(relative)} 行，超过 900`);
  }
});

test("App.tsx 相对 38ffa0b8 与 6caf964 净增不超过 30", () => {
  for (const base of ["38ffa0b8", "6caf964"]) {
    let output = "";
    try {
      output = execFileSync("git", ["diff", "--numstat", base, "--", "src/App.tsx"], {
        cwd: ROOT,
        encoding: "utf8",
      }).trim();
    } catch (error) {
      assert.fail(`无法比较 App.tsx 与 ${base}：${error.message}`);
    }
    if (!output) continue;
    const [additions, deletions] = output.split("\t").slice(0, 2).map(Number);
    assert.ok(
      // Item #188 P2-01: split App.tsx incrementally after integration.
      additions - deletions <= 30,
      `App.tsx 相对 ${base} 净增 ${additions - deletions} 行（+${additions}/-${deletions}），要求 <= 30`,
    );
  }
});
