// 小狗右键/悬停气泡默认宽度回归：插件名（「关系（邀请制）」「Orca 监控」等）
// 必须整字显示，不出现半个字截断、按钮过窄换行，也不能在窄屏上伸出屏幕。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/PetBubble.css", import.meta.url), "utf8");
const appCss = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const factory = readFileSync(
  new URL("../src-tauri/src/window_factory.rs", import.meta.url),
  "utf8",
);

function ruleBlock(source, selector, marker) {
  const blocks = [...source.matchAll(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`, "g"))]
    .map((match) => match[1]);
  const block = blocks.find((body) => body.includes(marker));
  assert.ok(block, `应找到包含 ${marker} 的 ${selector} 规则`);
  return block;
}

function cssPx(block, property) {
  const match = block.match(new RegExp(`${property}:\\s*([\\d.]+)px`));
  assert.ok(match, `${property} 应为 px 常量`);
  return Number(match[1]);
}

// 面板宽度预算：窗口 400 -> 舞台左右各 24 -> 面板 352 -> 内容区 322。
const WINDOW_WIDTH = 400;
const STAGE_PADDING_X = 24;
const PANEL_PADDING_X = 15;
const LINK_GAP = 5;
const LINK_PADDING_X = 6;
const INPUT_FONT = 11.5;

function linkLayout(windowWidth) {
  const panelWidth = Math.min(
    windowWidth - STAGE_PADDING_X * 2,
    352,
  );
  const content = panelWidth - PANEL_PADDING_X * 2;
  const minCell = 96;
  const columns = Math.max(1, Math.floor((content + LINK_GAP) / (minCell + LINK_GAP)));
  const cell = (content - LINK_GAP * (columns - 1)) / columns;
  return { panelWidth, content, columns, cell, textWidth: cell - LINK_PADDING_X * 2 };
}

function labelWidth(label) {
  return [...label].reduce((sum, char) => {
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(char)) return sum + INPUT_FONT;
    if (char === " ") return sum + INPUT_FONT * 0.25;
    return sum + INPUT_FONT * 0.62;
  }, 0);
}

test("默认窗口与面板宽度按 400 → 352 的预算落位", () => {
  const panel = ruleBlock(css, ".pet-bubble-panel", "max-width");
  assert.ok(cssPx(panel, "max-width") >= 352, "互动面板最大宽度至少 352px");
  assert.match(panel, /width:\s*100%/, "面板应填满舞台可用宽度");

  const hover = lib.slice(lib.indexOf("async fn show_pet_bubble"), lib.indexOf("async fn resize_pet_bubble"));
  assert.match(hover, /"hover"\s*=>\s*\(\s*window_factory::BUBBLE_DEFAULT_WIDTH/, "hover 窗口宽度必须复用统一常量");
  const widthMatch = factory.match(/BUBBLE_DEFAULT_WIDTH:\s*f64\s*=\s*([\d.]+)/);
  assert.ok(widthMatch, "window_factory 应定义 BUBBLE_DEFAULT_WIDTH");
  assert.ok(Number(widthMatch[1]) >= 380, "气泡默认逻辑宽至少 380px（原 300 会截断插件名）");
  assert.match(factory, /BUBBLE_DEFAULT_WIDTH,\s*BUBBLE_DEFAULT_HEIGHT/, "bubble 建窗必须使用宽度常量");
});

test("快捷入口使用 auto-fit 最小 96px 网格，默认 3 列且长插件名整字放下", () => {
  const links = ruleBlock(css, ".pet-bubble-panel__links", "--pet-bubble-link-min");
  assert.match(links, /--pet-bubble-link-min:\s*96px/, "每格最小宽度 96px");
  assert.match(
    links,
    /repeat\(auto-fit,\s*minmax\(min\(var\(--pet-bubble-link-min\),\s*100%\),\s*1fr\)\)/,
    "极窄窗用 min(96px, 100%) 兜底，避免 minmax 算出负宽",
  );

  const labels = [
    "待办",
    "音乐",
    "剪贴板",
    "快捷入口",
    "聊天",
    "看视频",
    "消息",
    "快捷",
    "抖音运营",
    "抖音开放平台",
    "关系（邀请制）",
    "Orca 监控",
    "小狗刷视频",
    "桌面图标台球",
    "Hello World",
    "自动刷视频",
  ];
  const layout = linkLayout(WINDOW_WIDTH);
  assert.equal(layout.panelWidth, 352, "舞台内容宽应为 352px");
  assert.equal(layout.columns, 3, "400px 气泡默认 3 列");
  assert.ok(layout.textWidth >= 92, `单格文本宽 ${layout.textWidth}px 应 >= 92px`);
  for (const label of labels) {
    assert.ok(
      labelWidth(label) <= layout.textWidth,
      `「${label}」宽 ${labelWidth(label).toFixed(1)}px 超出 ${layout.textWidth}px 文本区`,
    );
  }

  // 8 个中文字符是当前插件名上界，必须整字放下。
  assert.ok(labelWidth("一二三四五六七八") <= layout.textWidth);
});

test("窄屏自动退列而不是挤压按钮：320 / 240 宽仍保持整字", () => {
  for (const windowWidth of [320, 240]) {
    const layout = linkLayout(windowWidth);
    assert.ok(layout.panelWidth <= 352);
    assert.ok(layout.columns >= 1, `${windowWidth}px 至少 1 列`);
    assert.ok(
      layout.textWidth >= 92,
      `${windowWidth}px 宽单格文本 ${layout.textWidth}px，仍应为长插件名留足空间`,
    );
  }
  // Rust 侧先按屏幕可用宽度夹窗口，CSS 再按容器宽度 auto-fit 退列。
  assert.match(
    lib,
    /fn clamp_bubble_width_to_safe\(desired_width: f64, safe_width_logical: f64\) -> f64/,
  );
  const placeStart = lib.indexOf("fn place_bubble_near_main(");
  const placeEnd = lib.indexOf("// 任务栏避让：气泡", placeStart);
  assert.ok(placeStart > 0 && placeEnd > placeStart, "应能截取 place_bubble_near_main");
  const place = lib.slice(placeStart, placeEnd);
  assert.match(place, /clamp_bubble_width_to_safe\(desired\.width, safe_width_logical\)/);
  assert.match(place, /set_window_rect_atomic\(bubble, x, y, desired_width, desired\.height, scale\)/);
});

test("主窗口内回退面板同步加宽，不把 340px 面板塞进旧 260px 窗口", () => {
  const overlay = ruleBlock(appCss, ".island-overlay .pet-bubble-panel", "max-width");
  assert.ok(cssPx(overlay, "max-width") >= 320, "回退面板最大宽度至少 320px");
  assert.match(overlay, /width:\s*clamp\(260px,\s*100%,\s*340px\)/, "回退面板保留 260px 下限，不放任窗口异常时塌成细条");
  assert.match(
    lib,
    /"hover"\s*=>\s*\(360\.0,\s*540\.0\)/,
    "非 Tauri 回退路径的 hover 面板预算应同步放大到 360",
  );
});

test("长名称保持单行，不靠换行挤压按钮", () => {
  assert.match(
    css,
    /\.pet-bubble-panel__actions button,[\s\S]{0,400}white-space:\s*nowrap/,
    "互动/快捷按钮必须单行显示",
  );
  const button = ruleBlock(css, ".pet-bubble-panel__links button", "box-sizing");
  assert.match(button, /box-sizing:\s*border-box/);
  assert.match(button, /min-width:\s*0/);
});
