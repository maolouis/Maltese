import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const panelCss = read("src/PluginsPanel.css");
const quickBlock = panelCss.match(/\.plugin-card__quick-actions\s*\{([\s\S]*?)\}/)?.[1] ?? "";
const mainBlock = panelCss.match(/\.plugin-card__main\s*\{([\s\S]*?)\}/)?.[1] ?? "";
const actionsBlock = panelCss.match(/\.plugin-card__actions\s*\{([\s\S]*?)\}/)?.[1] ?? "";

const chromeCandidates = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);
const browser = chromeCandidates.find((path) => existsSync(path));

function cardMarkup() {
  return `<article class="plugin-card">
    <div class="plugin-card__quick-actions" role="group">
      <button type="button" class="plugin-card__quick-tab">加入标签栏</button>
      <button type="button" class="plugin-card__quick-settings">打开设置</button>
    </div>
    <div class="plugin-card__main">
      <strong class="plugin-card__name">关系（邀请制）</strong>
      <span class="plugin-card__badge">v1.0.0</span>
      <button type="button" class="plugin-card__help-toggle" aria-label="查看说明">?</button>
    </div>
    <div class="plugin-card__actions">
      <button type="button" class="plugin-card__primary">打开</button>
      <button type="button">自定义动作</button>
      <button type="button">停用</button>
      <button type="button">卸载</button>
    </div>
  </article>`;
}

function fixtureHtml() {
  const widths = [426, 456, 619, 420, 280];
  return `<!doctype html><html><head><meta charset="utf-8"><style>${panelCss}
body{margin:0;padding:0;background:#202522;color:#fff;font-family:"Segoe UI","Microsoft YaHei",sans-serif}
.plugins-panel__list{display:flex;flex-direction:column;gap:8px;padding-right:0;overflow:visible}
</style></head><body>
${widths.map((width) => `<section data-width="${width}" style="width:${width}px;margin:8px">${cardMarkup()}</section>`).join("\n")}
<pre id="result"></pre>
<script>
const results = [];
const rectOf = (element) => element.getBoundingClientRect();
const intersects = (a, b) => !(
  a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom
);
for (const section of document.querySelectorAll("section[data-width]")) {
  const card = section.querySelector(".plugin-card");
  const quick = section.querySelector(".plugin-card__quick-actions");
  const quickButton = quick.querySelector("button");
  const main = section.querySelector(".plugin-card__main");
  const name = section.querySelector(".plugin-card__name");
  const help = section.querySelector(".plugin-card__help-toggle");
  const actions = section.querySelector(".plugin-card__actions");
  const primary = section.querySelector(".plugin-card__primary");
  const cardStyle = getComputedStyle(card);
  const innerWidth = card.clientWidth
    - parseFloat(cardStyle.paddingLeft)
    - parseFloat(cardStyle.paddingRight);

  // 跳过 140ms 渐变，直接测量 focus 展开后的最终可见态。
  quick.style.transition = "none";
  const baseCardHeight = rectOf(card).height;
  const baseMainHeight = rectOf(main).height;
  const baseQuickRect = rectOf(quick).toJSON();
  const initialStyle = getComputedStyle(quick);
  const initial = { opacity: initialStyle.opacity, pointerEvents: initialStyle.pointerEvents };
  quickButton.focus({ preventScroll: true });
  const focusStyle = getComputedStyle(quick);
  const focus = {
    active: document.activeElement === quickButton,
    opacity: focusStyle.opacity,
    pointerEvents: focusStyle.pointerEvents,
  };
  quickButton.blur();
  // 模拟真实 hover/focus 展开态；布局本身必须已经不重叠、不挤压首行。
  quick.style.opacity = "1";
  quick.style.pointerEvents = "auto";
  quick.style.transform = "none";
  const layoutStable = {
    cardHeightBefore: baseCardHeight,
    cardHeightAfter: rectOf(card).height,
    mainHeightBefore: baseMainHeight,
    mainHeightAfter: rectOf(main).height,
    quickRectBefore: baseQuickRect,
    quickRectAfter: rectOf(quick).toJSON(),
  };

  const nameRect = rectOf(name);
  const nameStyle = getComputedStyle(name);
  const nameInfo = {
    width: nameRect.width,
    clientWidth: name.clientWidth,
    scrollWidth: name.scrollWidth,
    text: name.textContent.trim(),
    display: nameStyle.display,
    visibility: nameStyle.visibility,
    opacity: nameStyle.opacity,
  };
  const helpRect = rectOf(help);
  const helpProbes = [-6, 0, 6].map((dx) => {
    const x = helpRect.left + helpRect.width / 2 + dx;
    const y = helpRect.top + helpRect.height / 2;
    const hit = document.elementFromPoint(x, y);
    const hitButton = hit?.closest("button") ?? null;
    return { dx, x, y, same: hitButton === help, hit: hitButton?.className || hit?.tagName || "" };
  });

  const controlEntries = [
    ...Array.from(section.querySelectorAll(".plugin-card__actions button")).map((el) => ({
      label: el.textContent.trim(),
      group: "action",
      element: el,
    })),
    ...Array.from(section.querySelectorAll(".plugin-card__quick-actions button")).map((el) => ({
      label: el.textContent.trim(),
      group: "quick",
      element: el,
    })),
  ];
  const overlaps = [];
  const addOverlap = (aLabel, aRect, bLabel, bRect) => {
    if (intersects(aRect, bRect)) {
      overlaps.push({ a: aLabel, b: bLabel, aRect: aRect.toJSON(), bRect: bRect.toJSON() });
    }
  };

  // 快捷动作组不得压住首行、?、操作区；操作区也不得压住首行。
  addOverlap("quick-group", rectOf(quick), "main", rectOf(main));
  addOverlap("quick-group", rectOf(quick), "name", nameRect);
  addOverlap("quick-group", rectOf(quick), "help", helpRect);
  addOverlap("quick-group", rectOf(quick), "actions", rectOf(actions));
  addOverlap("actions", rectOf(actions), "main", rectOf(main));
  addOverlap("actions", rectOf(actions), "name", nameRect);
  addOverlap("actions", rectOf(actions), "help", helpRect);

  // 所有按钮两两不相交，并且都不压住首行 / 标题 / ?。
  const controls = controlEntries.map((entry) => ({ ...entry, rect: rectOf(entry.element) }));
  const referenceBoxes = [
    ["main", rectOf(main)],
    ["name", nameRect],
    ["help", helpRect],
  ];
  for (const control of controls) {
    for (const [label, rect] of referenceBoxes) {
      addOverlap(control.label, control.rect, label, rect);
    }
  }
  for (let i = 0; i < controls.length; i += 1) {
    for (let j = i + 1; j < controls.length; j += 1) {
      addOverlap(controls[i].label, controls[i].rect, controls[j].label, controls[j].rect);
    }
  }

  const hits = [];
  for (const element of [
    primary,
    help,
    name,
    ...Array.from(section.querySelectorAll(".plugin-card__actions button")),
    ...Array.from(section.querySelectorAll(".plugin-card__quick-actions button")),
  ]) {
    const rect = rectOf(element);
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const hitElement = hit?.closest("button, .plugin-card__name") ?? null;
    hits.push({
      label: element.textContent.trim() || element.className,
      same: hitElement === element,
      hit: hitElement?.className || hitElement?.tagName || hit?.tagName || "",
    });
  }

  results.push({
    width: Number(section.dataset.width),
    cardWidth: card.getBoundingClientRect().width,
    innerWidth,
    mainWidth: rectOf(main).width,
    name: nameInfo,
    helpProbes,
    layoutStable,
    initial,
    focus,
    overlaps,
    hits,
    quick: rectOf(quick).toJSON(),
  });
}
document.getElementById("result").textContent = JSON.stringify(results);
</script></body></html>`;
}

test("plugin card main row and quick actions use non-compressing layout", () => {
  assert.ok(quickBlock.length > 0, "missing .plugin-card__quick-actions rule");
  assert.ok(mainBlock.length > 0, "missing .plugin-card__main rule");
  assert.ok(actionsBlock.length > 0, "missing .plugin-card__actions rule");
  assert.equal(/position\s*:\s*(absolute|fixed|sticky)/.test(quickBlock), false);
  assert.match(quickBlock, /order:\s*3/);
  assert.match(quickBlock, /flex:\s*none/);
  assert.match(quickBlock, /margin-left:\s*auto/);
  assert.match(quickBlock, /opacity:\s*0/);
  assert.match(quickBlock, /pointer-events:\s*none/);
  assert.match(mainBlock, /flex:\s*1 0 100%/);
  assert.match(mainBlock, /min-width:\s*0/);
  assert.match(actionsBlock, /flex:\s*1 1 auto/);
  assert.match(actionsBlock, /min-width:\s*0/);
  assert.match(actionsBlock, /flex-wrap:\s*wrap/);
  assert.match(panelCss, /\.plugin-card\s*\{[\s\S]*?flex-wrap:\s*wrap/);
  assert.match(panelCss, /\.plugin-card:hover \.plugin-card__quick-actions/);
});

test("real browser geometry: title, help and all buttons stay separate at real card widths", {
  skip: browser ? false : "Chrome/Edge not installed",
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "maltese-plugin-card-"));
  try {
    const file = join(dir, "fixture.html");
    writeFileSync(file, fixtureHtml());
    const result = spawnSync(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--disable-extensions",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--window-size=1000,1200",
        `--user-data-dir=${join(dir, "chrome-profile")}`,
        "--allow-file-access-from-files",
        "--virtual-time-budget=1000",
        "--dump-dom",
        `file:///${file.replace(/\\/g, "/")}`,
      ],
      { encoding: "utf8", timeout: 30000, maxBuffer: 20 * 1024 * 1024 },
    );
    const match = result.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/);
    assert.ok(match, `browser did not return geometry (status=${result.status})`);
    const rows = JSON.parse(match[1]);
    assert.deepEqual(rows.map((row) => row.width), [426, 456, 619, 420, 280]);
    for (const row of rows) {
      assert.equal(row.cardWidth, row.width, `card width at ${row.width}px`);
      assert.ok(row.innerWidth > 0, `inner width at ${row.width}px`);
      assert.ok(row.name.width >= 60, `name width at ${row.width}px: ${row.name.width}`);
      assert.ok(
        row.name.scrollWidth <= row.name.clientWidth
          || (row.name.display !== "none" && row.name.visibility !== "hidden" && row.name.opacity !== "0"),
        `name text must be visible at ${row.width}px`,
      );
      for (const probe of row.helpProbes) {
        assert.equal(
          probe.same,
          true,
          `? hit at dx=${probe.dx} (${row.width}px) expected help button, got ${probe.hit}`,
        );
      }
      assert.equal(row.layoutStable.cardHeightBefore, row.layoutStable.cardHeightAfter);
      assert.equal(row.layoutStable.mainHeightBefore, row.layoutStable.mainHeightAfter);
      assert.equal(row.layoutStable.quickRectBefore.width, row.layoutStable.quickRectAfter.width);
      assert.equal(row.layoutStable.quickRectBefore.height, row.layoutStable.quickRectAfter.height);
      assert.deepEqual(row.initial, { opacity: "0", pointerEvents: "none" });
      assert.deepEqual(row.focus, { active: true, opacity: "1", pointerEvents: "auto" });
      assert.deepEqual(row.overlaps, [], `card controls overlap at ${row.width}px`);
      for (const hit of row.hits) {
        assert.equal(
          hit.same,
          true,
          `elementFromPoint at ${hit.label} center (${row.width}px) expected its own control, got ${hit.hit}`,
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
