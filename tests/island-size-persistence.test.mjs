// T-44 / Item #134：展开会话框用户拖拽尺寸持久化静态门禁。
//
// 真实拖拽、回声过滤、350ms 落盘与重启恢复由 QA 在 Tauri 真机验证；这里锁住
// schema、几何纯函数调用点、事件意图判断、退出 flush 和 CSS 高度链，防止回退。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `缺少 ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `缺少结束标记 ${endMarker}`);
  return source.slice(start, end);
}

const libSource = read("src-tauri/src/lib.rs");
const storeSource = read("src-tauri/src/island_size_store.rs");
const appCss = read("src/App.css");
const appSource = read("src/App.tsx");
const petChatSource = read("src/PetChat.tsx");

test("island-size schema v2 只接受显式用户拖拽结果，legacy v1 不迁移", () => {
  assert.match(storeSource, /pub const PANEL_WIDTH_MIN: f64 = 200\.0/);
  assert.match(storeSource, /pub const PANEL_WIDTH_MAX: f64 = 2400\.0/);
  assert.match(storeSource, /pub const PANEL_HEIGHT_MIN: f64 = 220\.0/);
  assert.match(storeSource, /pub const PANEL_HEIGHT_MAX: f64 = 960\.0/);
  assert.match(storeSource, /pub version: u8/);
  assert.match(storeSource, /pub panel_width: f64/);
  assert.match(storeSource, /pub panel_height: f64/);
  assert.match(storeSource, /pub explicit: bool/);
  assert.match(storeSource, /version != Some\(2\) \|\| explicit != Some\(true\)/);
  assert.match(storeSource, /LoadOutcome::LegacyV1/);
  assert.match(storeSource, /pub fn panel_to_window/);
  assert.match(storeSource, /pub fn window_to_panel/);
  assert.match(storeSource, /pub fn clamp_panel_size/);
  assert.match(storeSource, /pub fn panel_size_is_accepted/);
});

test("lib.rs 已删除旧 USER_ISLAND_SIZE 与默认尺寸回写覆盖", () => {
  assert.doesNotMatch(libSource, /USER_ISLAND_SIZE/);
  assert.doesNotMatch(libSource, /fn user_island_size\(/);
  assert.doesNotMatch(
    libSource,
    /serde_json::json!\(\{ "width": width, "height": height, "updatedAt"/
  );
  const overlayClose = block(
    libSource,
    "// 只有浮层期间尺寸设置真的变了才重算几何",
    "let base_w = snapshot.map",
  );
  assert.doesNotMatch(overlayClose, /user_island_size|user_panel_width/);
  assert.match(libSource, /ISLAND_SIZE_IGNORE reason=legacy_v1/);
});

test("stage_dimensions 优先使用持久化的面板内容尺寸", () => {
  const stage = block(libSource, "fn stage_dimensions(", "fn interpolate_stage_position(");
  assert.match(stage, /state\.has_user_panel_size/);
  assert.match(stage, /island_size_store::panel_to_window/);
  assert.match(stage, /state\.user_panel_width/);
  assert.match(stage, /state\.user_panel_height/);
  assert.match(stage, /EXPANDED_PANEL_GAP/);
  assert.match(stage, /EXPANDED_PANEL_WIDTH/);
});

test("用户拖拽记账同时受 intent、EXPECTED_PHYS 与运行态门禁约束", () => {
  assert.match(
    libSource,
    /fn should_accept_user_resize\(\s*expanded: bool,\s*overlay: bool,\s*animating: bool,\s*minimized: bool,\s*tucked: bool,\s*intent: bool,\s*actual_phys: \(u32, u32\),\s*expected_phys: Option<\(u32, u32\)>/s,
  );
  const record = block(libSource, "fn record_user_island_size(", "/// 「固定在桌面的标签页」");
  assert.match(record, /USER_RESIZE_INTENT\.swap\(false/);
  assert.match(record, /expected_programmatic_phys\(\)/);
  assert.match(record, /should_accept_user_resize\(/);
  assert.match(record, /clear_expected_programmatic_phys\(\)/);
  assert.match(record, /island_size_store::window_to_panel/);
  assert.match(record, /panel_size_is_accepted/);
  assert.match(record, /dog_slot_now\(window\)/);
  assert.match(record, /schedule_user_island_size_save\(\)/);

  assert.match(
    libSource,
    /fn schedule_user_island_size_save\(\)[\s\S]*saturating_add\(350\)/,
  );
  assert.match(
    libSource,
    /fn maybe_dispatch_user_size_save\(app: &AppHandle\)[\s\S]*run_on_main_thread/,
  );
});

test("程序性 SetWindowPos / set_size 记录 EXPECTED_PHYS，Resized 只在左键按下时置 intent", () => {
  const atomic = block(libSource, "fn set_window_rect_atomic(", "/// 展开态面板当前是否长在小狗下方");
  assert.match(atomic, /note_programmatic_phys\(window, phys_w as u32, phys_h as u32\)/);

  const resized = block(libSource, "WindowEvent::Resized(_) => {", "WindowEvent::Focused(_) => {");
  assert.match(
    resized,
    /GetAsyncKeyState\(VK_LBUTTON\.0 as i32\)\s*\}\s*<\s*0/,
  );
  assert.match(resized, /USER_RESIZE_INTENT\.store\(true/);
  assert.doesNotMatch(
    resized,
    /\.set_size\(|\.set_position\(|set_window_rect_atomic\(/,
  );

  assert.match(libSource, /note_programmatic_phys\(window, size\.width, size\.height\)/);
  assert.match(
    libSource,
    /note_programmatic_phys\(\s*window,\s*rect\.width,\s*rect\.height\s*\)/,
  );
});

test("复位尺寸清内存与磁盘但不复位狗槽；退出强制 flush", () => {
  const reset = block(libSource, "fn reset_island_size(", "fn apply_stage_geometry(");
  assert.match(reset, /has_user_panel_size = false/);
  assert.match(reset, /remove_file\(island_size_path\(\)\)/);
  assert.doesNotMatch(reset, /custom_position = None/);
  assert.doesNotMatch(reset, /reset_island_position/);

  const exit = block(
    libSource,
    "// 退出前再落盘一次最终矩形",
    "// U10：退出应用时关掉刷视频专用的浏览器",
  );
  assert.match(exit, /persist_island_snapshot\(app\)/);
  assert.match(exit, /flush_user_island_size\(\)/);
});

test("面板朝下时 CSS 高度跟随原生窗口，不再写死 expanded-island-height", () => {
  const selector = ".island--panel-below .island__expanded {";
  const start = appCss.indexOf(selector);
  assert.notEqual(start, -1);
  const end = appCss.indexOf("}", start);
  const rule = appCss.slice(start, end + 1);
  assert.match(rule, /bottom:\s*0/);
  assert.match(rule, /height:\s*auto/);
  assert.doesNotMatch(rule, /height:\s*var\(--expanded-island-height/);
  assert.doesNotMatch(rule, /max-height:/);

  assert.ok(appSource.split(/\r?\n/).length < 9161);
  assert.ok(petChatSource.split(/\r?\n/).length <= 1200);
});
