import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

// 1) 桌宠本体不再携带原生 hover tooltip 文案（T-27）
assert.equal(
  appSource.includes("单击切换下一张表情，双击打开互动面板，按住左键拖动换位置"),
  false,
  "桌宠悬停操作提示不应再出现在 src/App.tsx",
);

// 2) 定位桌宠 .maltese-pet 主元素的开标签
const petClassIndex = appSource.indexOf("className={`maltese-pet maltese-pet--large");
assert.notEqual(petClassIndex, -1, "应能定位到桌宠 .maltese-pet 主元素");
const openingTagStart = appSource.lastIndexOf("<span", petClassIndex);
const openingTagEnd = appSource.indexOf(">", petClassIndex);
assert.ok(openingTagStart !== -1 && openingTagEnd > petClassIndex, "应能截取桌宠主元素开标签");
const petOpeningTag = appSource.slice(openingTagStart, openingTagEnd + 1);

// 3) 主元素不得残留任何原生 title 悬停提示
assert.equal(/\btitle=/.test(petOpeningTag), false, "桌宠主元素不应保留原生 title 悬停提示");

// 4) 无障碍契约必须保留
assert.match(petOpeningTag, /aria-label=\{collapsedLabel\}/, "必须保留 aria-label={collapsedLabel}");
assert.match(petOpeningTag, /role="button"/, "必须保留 role=button");
assert.match(petOpeningTag, /tabIndex=\{0\}/, "必须保留 tabIndex=0");
assert.match(petOpeningTag, /data-pet-hit-box=/, "必须保留 data-pet-hit-box");

// 5) 单击切表情 / 双击互动面板 / 按住左键拖动 / 右键菜单的行为入口仍在桌宠区块内
const blockEndMatch = /\r?\n          <\/span>\r?\n        <\/div>/.exec(appSource.slice(openingTagEnd));
assert.ok(blockEndMatch, "应能定位桌宠区块结束位置");
const blockEnd = openingTagEnd + blockEndMatch.index;
const petBlock = appSource.slice(openingTagStart, blockEnd);
for (const contract of [
  "onPointerDown={(event) =>",
  "prepareWindowDrag(event)",
  "onPointerMove={(event) =>",
  "onPointerUp={cancelWindowDrag}",
  "onPointerCancel={cancelWindowDrag}",
  "onClick={(event) =>",
  "playNextExpression()",
  "onDoubleClick={(event) =>",
  "onPetHoverStart();",
  "onContextMenu={(event) =>",
]) {
  assert.ok(petBlock.includes(contract), `桌宠交互契约缺失: ${contract}`);
}

// 6) 同源重复的桌宠悬停提示一并兜底检查
assert.equal(/maltese-pet[^\n]*\btitle=/.test(appSource), false, "桌宠元素不应再有其它原生 title 悬停提示");

console.log("pet-hover-tooltip tests passed");
