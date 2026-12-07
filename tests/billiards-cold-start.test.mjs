// P2-1 冷启动台球「设置」兜底：Rust 一次性 section 状态 + 前端挂载后补取。
//
// 这里做源码契约检查；状态写入/消费/普通清空由 lib.rs 的 Rust 单测
// `billiards_settings_section_is_one_shot_and_clears_on_normal_open` 覆盖。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

function lines(relative) {
  return read(relative).split("\n").length;
}

const libRs = read("src-tauri/src/lib.rs");
const billiards = read("src/Billiards.tsx");

test("Rust 维护一次性 ACTIVE_BILLIARDS_SECTION，并注册 get_active_billiards_section", () => {
  assert.match(libRs, /static ACTIVE_BILLIARDS_SECTION: std::sync::Mutex<Option<String>>/);
  assert.match(
    libRs,
    /fn store_active_billiards_section\(section: Option<&str>\)[\s\S]{0,180}?section == Some\("settings"\)[\s\S]{0,80}?"settings"\.to_string\(\)/,
  );
  assert.match(
    libRs,
    /fn take_active_billiards_section\(\) -> Option<String>[\s\S]{0,160}?and_then\(\|mut value\| value\.take\(\)\)/,
  );
  assert.match(libRs, /fn get_active_billiards_section\(\) -> Option<String> \{\s*take_active_billiards_section\(\)/);
  assert.match(libRs, /\bopen_billiards_window,\s*get_active_billiards_section/);
  assert.match(libRs, /billiards_settings_section_is_one_shot_and_clears_on_normal_open/);
});

test("open_billiards_window 先写状态再建窗；设置/普通打开分支与 warm emit 都保留", () => {
  const open = libRs.slice(
    libRs.indexOf("async fn open_billiards_window"),
    libRs.indexOf("/// 冷启动兜底：窗口 JS 挂载监听后调用"),
  );
  const storeAt = open.indexOf("store_active_billiards_section(section.as_deref())");
  const ensureAt = open.indexOf("window_factory::ensure(&app, \"billiards\")");
  assert.ok(storeAt > 0 && ensureAt > storeAt, "必须先写 section 状态再 ensure 建窗");
  assert.match(open, /Err\(error\) => \{[\s\S]{0,120}?store_active_billiards_section\(None\);[\s\S]{0,40}?return Err\(error\);/);
  assert.match(open, /window\.emit\("maltese-billiards-settings"/);
  assert.match(open, /window\.emit\("maltese-billiards-start"/);
  assert.match(open, /section\.as_deref\(\) == Some\("settings"\)/);
});

test("Billiards 挂载监听注册完成后补取 section；只开设置面板，不自动开局/搬图标", () => {
  const fallbackAt = billiards.indexOf('invoke<string | null>("get_active_billiards_section")');
  assert.ok(fallbackAt > 0, "Billiards 应调用 get_active_billiards_section");
  const settingsListenerAt = billiards.indexOf('listen("maltese-billiards-settings"');
  assert.ok(settingsListenerAt > 0 && fallbackAt > settingsListenerAt, "补取应在设置监听块内");

  const fallback = billiards.slice(
    fallbackAt,
    billiards.indexOf("    });", fallbackAt),
  );
  assert.match(fallback, /section === "settings"/);
  assert.match(fallback, /setSettingsOpen\(true\)/);
  assert.equal(fallback.includes("void start()"), false, "补取绝不能自动开局");
  assert.equal(fallback.includes("desktop_icons_move"), false, "补取绝不能搬桌面图标");
  assert.match(billiards, /\.billiards-settings button\[role="switch"\]/);
});

test("Billiards.tsx 保持 900 行以内", () => {
  assert.ok(lines("src/Billiards.tsx") <= 900, `Billiards.tsx=${lines("src/Billiards.tsx")}`);
});
