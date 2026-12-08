# 2.0.9 桌宠复位修复（2026-12-07）

分支 `maolouis/total-209-candidate`，基线 `6caf964`。只修 2.0.9 桌宠复位问题，不改版本号、不推送。

## 根因

1. **跨屏复位被裁回旧屏（`apply_stage_geometry`）**：展开态任务栏避让调用 `clamp_island_rect_to_taskbar(window, ...)`，在移窗前读取 `window.current_monitor()`。当桌宠在副屏展开并点击「复位」回主屏时，目标主屏坐标会被旧副屏工作区裁剪，直接夹回副屏边缘。
2. **显式复位 / 锁角被保护状态拦截或回滚（`reset_island_position` / `lock_island_corner`）**：
   - 启动 3 秒内 `STARTUP_RESTORED` 未清除，被 `STARTUP_SKIP_RECALC` 静默跳过（尺寸不符时甚至把旧坐标写回 `custom_position`）；
   - `OVERLAY_SNAPSHOT` 激活时 `apply_stage_geometry` 直接早退，浮层关闭时仍按旧快照回位；
   - `is_tucked == true`（缩边睡觉）时复位/锁角未退出缩边，导致 `LAST_SETTLED_ISLAND_RECT` 不更新或与 `enforce_slot_invariant` 相互拉扯；
   - `PRE_MINIMIZE_ISLAND_RECT` 未清空，随后最小化还原可能回滚到复位前坐标；
   - 拖拽结束（`start_island_drag`）未刷新 `LAST_SETTLED_ISLAND_RECT`。
3. **默认底部居中在展开后被冻结成固定坐标（`set_island_interaction`）**：`collapsing_to_expanded` 在 `previous_state.custom_position` 为 `None` 时仍把 `settled_anchor` 写入 `state.custom_position`，导致展开过一次后不再响应默认居中与 `marginY` 调整。
4. **前端 `resetIslandPosition`（`src/App.tsx` + `src/islandReset.ts`）**：复位前未解除 React 缩边状态、锁角 `lock_island_corner` 回传 `island-position-changed` 把复位按钮重新标灰为 detached、且异步 `await` 后 `setSettings(nextSettings)` 可能覆盖并发设置修改。

## 修复

- `src-tauri/src/lib.rs`：
  - `clamp_island_rect_to_taskbar` 改为接收目标 `&Monitor`，`apply_stage_geometry` 直接传入已解析的目标 `monitor`，消除跨屏复位夹回旧屏；
  - 新增 `prepare_explicit_position_reset` 并在 `reset_island_position`、`lock_island_corner` 调用：清除 `STARTUP_RESTORED`、`OVERLAY_ACTIVE`/`OVERLAY_SNAPSHOT`、隐藏残留气泡、丢弃 `PRE_MINIMIZE_ISLAND_RECT`，并将 `is_tucked`/`is_dragging` 置为 `false`；`lock_island_corner` 在校验不变量后刷新 `remember_settled_island_rect` 并带 `"detached": false` 发送位置事件；
  - `set_monitor_preferences` 主动切屏时同步清除 `STARTUP_RESTORED`；
  - `start_island_drag` 结束时刷新 `remember_settled_island_rect`；
  - 抽出 `resolve_interaction_custom_position`，保持原本 `None`（默认底部居中）展开时不冻结 `custom_position`。
- `src/islandReset.ts` + `src/App.tsx`：
  - 抽出 `runNativeIslandReset` 与 `shouldResetOnLockCornerChange`，`App.tsx` 新增 `clearTuckState`，复位前先退出缩边、仅在 `marginY` 变化时同步布局、使用函数式 `setSettings` 更新。

## 验证

- `.\node_modules\.bin\tsc.cmd --noEmit`：通过。
- `E:\node.js\node.exe --test tests\*.test.mjs`：425/425 通过（含新增 `tests/island-reset-geometry.test.mjs` 6 条）。
- Cargo 单测二进制（`CARGO_TARGET_DIR=F:\temp\maltese-reset-check`，加 ComCtl v6 manifest 运行 `tests::reset_interaction_keeps_default_bottom_center_unfrozen`、`tests::cross_monitor_reset_clamp_targets_destination_safe_area` 等 7 项几何/复位核心单测）：7/7 通过；已按规范清理 `F:\temp` 临时构建目录。
