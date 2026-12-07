import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runNativeIslandReset, shouldResetOnLockCornerChange } from "../src/islandReset.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const libSource = fs.readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
const appSource = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");

test("跨屏复位展开窗必须按目标 monitor 裁剪，不能在移窗前用 current_monitor() 夹回旧屏", () => {
  const clampAt = libSource.indexOf("fn clamp_island_rect_to_taskbar(");
  assert.ok(clampAt > 0, "clamp_island_rect_to_taskbar should exist");
  const clampBlock = libSource.slice(clampAt, clampAt + 350);
  assert.match(clampBlock, /monitor:\s*&Monitor/);
  assert.doesNotMatch(clampBlock, /window\.current_monitor\(\)/);

  const stageAt = libSource.indexOf("fn apply_stage_geometry(");
  const stageEnd = libSource.indexOf("fn expanded_panel_vertical(", stageAt);
  const stageBlock = libSource.slice(stageAt, stageEnd);
  assert.match(stageBlock, /clamp_island_rect_to_taskbar\(\s*&monitor,/);
});

test("显式复位与锁角必须清理启动保护、浮层快照、缩边态与最小化快照", () => {
  const prepAt = libSource.indexOf("fn prepare_explicit_position_reset(");
  assert.ok(prepAt > 0);
  const prepBlock = libSource.slice(prepAt, prepAt + 500);
  assert.match(prepBlock, /STARTUP_RESTORED\.store\(false/);
  assert.match(prepBlock, /OVERLAY_ACTIVE\.store\(false/);
  assert.match(prepBlock, /OVERLAY_SNAPSHOT\.lock\(\)/);
  assert.match(prepBlock, /take_pre_minimize_island_rect\(\)/);

  const resetAt = libSource.indexOf("fn reset_island_position(");
  const resetBlock = libSource.slice(resetAt, resetAt + 400);
  assert.match(resetBlock, /prepare_explicit_position_reset\(&app\)/);
  assert.match(resetBlock, /state\.is_tucked\s*=\s*false/);

  const lockAt = libSource.indexOf("fn lock_island_corner(");
  const lockBlock = libSource.slice(lockAt, lockAt + 2200);
  assert.match(lockBlock, /prepare_explicit_position_reset\(&app\)/);
  assert.match(lockBlock, /state\.is_tucked\s*=\s*false/);
  assert.match(lockBlock, /remember_settled_island_rect\(&window\)/);
  assert.match(lockBlock, /"detached":\s*false/);
});

test("默认底部居中展开时不得把 settled_anchor 冻结进 custom_position", () => {
  const helperAt = libSource.indexOf("fn resolve_interaction_custom_position(");
  assert.ok(helperAt > 0);
  const helperBlock = libSource.slice(helperAt, helperAt + 550);
  assert.match(helperBlock, /if let Some\(prev\) = previous_custom_position/);
  assert.match(libSource, /resolve_interaction_custom_position\(/);
});

test("App.tsx 复位入口必须先解除缩边并用函数式更新保留其他设置", () => {
  const resetAt = appSource.indexOf("const resetIslandPosition = useCallback");
  assert.ok(resetAt > 0);
  const resetBlock = appSource.slice(resetAt, resetAt + 800);
  assert.match(resetBlock, /clearTuckState\(\)/);
  assert.match(resetBlock, /runNativeIslandReset\(/);
  assert.match(resetBlock, /setIsPositionDetached\(false\)/);
  assert.match(resetBlock, /setSettings\(\(current\)\s*=>/);
});

test("runNativeIslandReset 在不同 marginY 和 lockCorner 下调用顺序正确", async () => {
  const calls = [];
  await runNativeIslandReset({
    invoke: async (cmd, args) => {
      calls.push(["invoke", cmd, args ?? null]);
    },
    lockCorner: "",
    marginY: 0,
    defaultMarginY: 0,
    syncNativeLayout: async () => {
      calls.push(["layout"]);
    },
    clearStoredPosition: () => {
      calls.push(["clear"]);
    },
  });
  assert.deepEqual(calls, [["clear"], ["invoke", "reset_island_position", null]]);

  const cornerCalls = [];
  await runNativeIslandReset({
    invoke: async (cmd, args) => {
      cornerCalls.push(["invoke", cmd, args ?? null]);
    },
    lockCorner: "br",
    marginY: 32,
    defaultMarginY: 0,
    syncNativeLayout: async () => {
      cornerCalls.push(["layout"]);
    },
    clearStoredPosition: () => {
      cornerCalls.push(["clear"]);
    },
  });
  assert.deepEqual(cornerCalls, [
    ["layout"],
    ["clear"],
    ["invoke", "lock_island_corner", { corner: "br" }],
  ]);
});

test("shouldResetOnLockCornerChange 首次默认底部居中不复位，其余变更触发复位", () => {
  assert.equal(shouldResetOnLockCornerChange(null, ""), false);
  assert.equal(shouldResetOnLockCornerChange("", ""), false);
  assert.equal(shouldResetOnLockCornerChange(null, "br"), true);
  assert.equal(shouldResetOnLockCornerChange("br", ""), true);
  assert.equal(shouldResetOnLockCornerChange("tl", "br"), true);
});
