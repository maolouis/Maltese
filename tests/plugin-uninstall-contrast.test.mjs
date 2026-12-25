import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const panelCss = read("src/PluginsPanel.css").replace(/\/\*[\s\S]*?\*\//g, "");
const panelTsx = read("src/PluginsPanel.tsx");
const appCss = read("src/App.css");

function parseRules(source) {
  const parsed = [];
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim();
    if (!selector || selector.startsWith("@")) continue;
    const declarations = new Map();
    for (const part of match[2].split(";")) {
      const colon = part.indexOf(":");
      if (colon < 0) continue;
      declarations.set(
        part.slice(0, colon).trim(),
        part.slice(colon + 1).trim().replace(/\s*!important$/i, ""),
      );
    }
    parsed.push({ selector, declarations });
  }
  return parsed;
}

const rules = parseRules(panelCss);
const findRule = (selector) => rules.find((rule) => rule.selector === selector);

function parseColor(value) {
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1].length === 3 ? hex[1].split("").map((part) => part + part).join("") : hex[1];
    return [0, 2, 4].map((index) => parseInt(raw.slice(index, index + 2), 16)).concat(1);
  }
  const rgba = value.match(/rgba?\(([^)]+)\)/i);
  if (!rgba) throw new Error(`无法解析颜色：${value}`);
  const parts = rgba[1].split(",").map((part) => Number(part.trim()));
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

function composite(foreground, background) {
  const alpha = foreground[3];
  return [0, 1, 2]
    .map((index) => foreground[index] * alpha + background[index] * (1 - alpha))
    .concat(1);
}

function luminance(rgb) {
  const channel = (value) => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

function contrastRatio(foreground, background) {
  const first = luminance(foreground);
  const second = luminance(background);
  const [high, low] = first >= second ? [first, second] : [second, first];
  return (high + 0.05) / (low + 0.05);
}

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(tsx|ts)$/.test(entry.name) ? [path] : [];
  });
}

test("插件卸载二次确认锁定在卡片内的 armed 状态", () => {
  assert.match(panelTsx, /className=\{removeArmed === plugin\.id \? "plugin-card__danger plugin-card__danger--armed"/);
  assert.match(panelTsx, /removeArmed === plugin\.id \? t\.plugins\.removeConfirm : t\.plugins\.remove/);
  assert.match(read("src/i18n/locales/zh-CN.ts"), /removeConfirm:\s*"再点一次卸载"/);

  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const users = sourceFiles(join(repoRoot, "src"))
    .filter((absPath) => readFileSync(absPath, "utf8").includes("plugin-card__danger--armed"))
    .map((absPath) => relative(repoRoot, absPath).replace(/\\/g, "/"));
  assert.deepEqual(users, ["src/PluginsPanel.tsx"], "卸载确认样式不应扩散到其他确认弹窗");
});

test("卸载确认在深色主题保持 ≥4.5:1，并在浅色云朵面板使用显式深红字", () => {
  const armed = findRule(".plugin-card__danger--armed");
  assert.ok(armed, "缺少 .plugin-card__danger--armed 规则");
  const armedColor = armed.declarations.get("color");
  const armedBackground = armed.declarations.get("background");
  assert.ok(armedColor, "卸载确认必须显式声明文字颜色");
  assert.ok(armedBackground, "卸载确认必须显式声明背景色");

  const islandBackground = appCss.match(/--island-background-color:\s*(#[0-9a-f]{3,6})/i)?.[1];
  assert.ok(islandBackground, "找不到 --island-background-color 基准色");
  const card = findRule(".plugin-card");
  assert.ok(card, "缺少 .plugin-card 规则");
  const cardBackground = composite(
    parseColor(card.declarations.get("background")),
    parseColor(islandBackground),
  );
  const darkBackground = composite(parseColor(armedBackground), cardBackground);
  const darkContrast = contrastRatio(parseColor(armedColor), darkBackground);
  assert.ok(darkContrast >= 4.5, `深色主题对比度 ${darkContrast.toFixed(2)}:1 < 4.5:1`);

  const light = findRule(".island__expanded .plugin-card button.plugin-card__danger--armed");
  assert.ok(light, "缺少浅色云朵面板的卸载确认高对比覆盖");
  const lightColor = light.declarations.get("color");
  const lightBackground = light.declarations.get("background");
  assert.ok(lightColor, "浅色面板卸载确认必须显式声明文字颜色");
  assert.ok(lightBackground, "浅色面板卸载确认必须显式声明背景色");
  assert.equal(parseColor(lightBackground)[3], 1, "浅色面板背景必须是不透明实底，避免白卡稀释红色叠层");

  const lightContrast = contrastRatio(parseColor(lightColor), parseColor(lightBackground));
  assert.ok(lightContrast >= 4.5, `浅色面板对比度 ${lightContrast.toFixed(2)}:1 < 4.5:1`);
});
