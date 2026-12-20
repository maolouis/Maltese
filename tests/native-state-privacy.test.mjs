import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("原生迁移只读取指定键，中文草稿文案无问号乱码", () => {
  const migration = readFileSync("src/nativeState.ts", "utf8");
  assert.doesNotMatch(migration, /localStorage\.(?:length|key\()/);
  assert.match(migration, /focusd-island-position/);
  assert.match(migration, /focusd-island-locale/);
  const chinese = readFileSync("src/i18n/locales/zh-CN.ts", "utf8");
  const draft = chinese.split("\n").find((line) => line.includes("panelDraft:"));
  assert.ok(draft);
  assert.doesNotMatch(draft, /\?\?/);
  assert.doesNotMatch(readFileSync("README.md", "utf8"), /\?\?\?/);
});
