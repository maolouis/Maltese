import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const panelCss = read("src/PluginsPanel.css");
const quickBlock = panelCss.match(/\.plugin-card__quick-actions\s*\{([\s\S]*?)\}/)?.[1] ?? "";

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
  const widths = [619, 420, 280];
  return `<!doctype html><html><head><meta charset="utf-8"><style>${panelCss}
body{margin:0;padding:0;background:#202522;color:#fff;font-family:"Segoe UI","Microsoft YaHei",sans-serif}
.plugins-panel__list{display:flex;flex-direction:column;gap:8px;padding-right:0;overflow:visible}
</style></head><body>
${widths.map((width) => `<section data-width="${width}" style="width:${width}px;margin:8px">${cardMarkup()}</section>`).join("\n")}
<pre id="result"></pre>
<script>
const results = [];
for (const section of document.querySelectorAll("section[data-width]")) {
  const card = section.querySelector(".plugin-card");
  const quick = section.querySelector(".plugin-card__quick-actions");
  const quickButton = quick.querySelector("button");
  // 跳过 140ms 渐变，直接测量 focus 展开后的最终可见态。
  quick.style.transition = "none";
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
  // 模拟真实 hover/focus 展开态；布局本身必须已经不重叠。
  quick.style.opacity = "1";
  quick.style.pointerEvents = "auto";
  quick.style.transform = "none";
  const quickRect = quick.getBoundingClientRect();
  const overlaps = [];
  const clickables = [
    ["main", section.querySelector(".plugin-card__main")],
    ["name", section.querySelector(".plugin-card__name")],
    ["help", section.querySelector(".plugin-card__help-toggle")],
    ["actions", section.querySelector(".plugin-card__actions")],
    ...Array.from(section.querySelectorAll(".plugin-card__actions button")).map((el) => [el.textContent.trim(), el]),
  ];
  for (const [label, element] of clickables) {
    if (!element) continue;
    const rect = element.getBoundingClientRect();
    const intersects = !(
      quickRect.right <= rect.left ||
      quickRect.left >= rect.right ||
      quickRect.bottom <= rect.top ||
      quickRect.top >= rect.bottom
    );
    if (intersects) overlaps.push({ label, rect: rect.toJSON(), quick: quickRect.toJSON() });
  }
  const hits = [];
  for (const element of [
    section.querySelector(".plugin-card__primary"),
    section.querySelector(".plugin-card__help-toggle"),
    section.querySelector(".plugin-card__name"),
    ...Array.from(section.querySelectorAll(".plugin-card__actions button")),
    ...Array.from(section.querySelectorAll(".plugin-card__quick-actions button")),
  ]) {
    const rect = element.getBoundingClientRect();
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
    initial,
    focus,
    overlaps,
    hits,
    quick: quickRect.toJSON(),
  });
}
document.getElementById("result").textContent = JSON.stringify(results);
</script></body></html>`;
}

test("quick actions stay in normal flow and can never overlay card controls", () => {
  assert.ok(quickBlock.length > 0, "missing .plugin-card__quick-actions rule");
  assert.equal(/position\s*:\s*(absolute|fixed|sticky)/.test(quickBlock), false);
  assert.match(quickBlock, /order:\s*3/);
  assert.match(quickBlock, /flex:\s*none/);
  assert.match(quickBlock, /opacity:\s*0/);
  assert.match(quickBlock, /pointer-events:\s*none/);
  assert.match(panelCss, /\.plugin-card\s*\{[\s\S]*?flex-wrap:\s*wrap/);
  assert.match(panelCss, /\.plugin-card:hover \.plugin-card__quick-actions/);
});

test("real browser geometry: quick actions never intersect visible card controls", {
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
    assert.deepEqual(rows.map((row) => row.width), [619, 420, 280]);
    for (const row of rows) {
      assert.equal(row.cardWidth, row.width, `card width at ${row.width}px`);
      assert.deepEqual(row.initial, { opacity: "0", pointerEvents: "none" });
      assert.deepEqual(row.focus, { active: true, opacity: "1", pointerEvents: "auto" });
      assert.deepEqual(row.overlaps, [], `quick actions overlap at ${row.width}px`);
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
