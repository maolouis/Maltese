import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const css = fs.readFileSync("src/PinnedAssistantPanel.css", "utf8");
const component = fs.readFileSync("src/PinnedAssistantPanel.tsx", "utf8");

test("pinned assistant uses readable responsive layout", () => {
  for (const token of ["min-width: 0", "min-height: 0", "overflow-y: auto", "overflow-x: hidden", "box-sizing: border-box", "rgb(248 251 253 / 97%)", "font-size: 14px", "font-size: 12px"]) {
    assert.ok(css.includes(token), `missing CSS contract: ${token}`);
  }
  assert.match(css, /repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /max-width: 399px/);
  assert.match(css, /\.pinned-assistant__search:focus-within\s*\{[^}]*outline: 3px solid #0f766e/);
  assert.match(component, /aria-label="搜索快捷入口"/);
  assert.match(component, /拖拽排序/);
  assert.match(component, /role="status"/);
});
