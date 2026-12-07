# 2.0.9 右键小狗闪动 / 复位漂移修复（2026-12-06）

分支 `maolouis/bug-rightclick-stability`，基线 `maolouis/209-stage @ a599c96`，工作树
`E:\Maltese\Maltese\bug-rightclick`。只修 2.0.9，不改 main/staging、不升版本、不 push。

## 根因

`apply_stage_geometry` 展开/收起时先 `window.set_size`、再 `window.set_position`，两次
Win32 几何写入之间有一帧窗口已在旧左上角变大/变小，小狗按底边锚定，于是：

- 展开：窗口先在旧原点变成 619×520，小狗随底边向下跳 390px；下一帧才把窗口上移。
  右侧翻边时还会先向右扩 468px 再跳回左侧。
- 收起：窗口先在展开位缩成 151×130，再挪回狗槽，表现为“先缩回再弹开”。
- 旧位图在中间帧被贴到新窗口左上角，形成残影；连续开合时两次几何写入还可能竞争。

修复前实测（`GetWindowRect`，1ms 轮询，2560×1440@100%）：

| 阶段 | t | left,top,right,bottom | 说明 |
|---|---:|---|---|
| R0 | 0ms | 2304,1254,2455,1384 | 收起态狗槽 |
| 中间帧 | 6ms | 2304,1254,2923,1774 | 只改了尺寸，狗锚点右移 468、下移 390 |
| R1 | 12ms | 1836,864,2455,1384 | 位置补齐，狗回到原槽 |

## 修复

只改 `src-tauri/src/lib.rs` 的 `apply_stage_geometry`：

1. 先按最终模式算好目标 `x/y/width/height`，不再提前 `set_size`。
2. 非动画展开/收起改用已有的 `set_window_rect_atomic`：一次
   `SetWindowPos(SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOCOPYBITS)`
   同时写位置和尺寸，`SWP_NOCOPYBITS` 阻止旧位图复制。
3. 保留缩边/唤醒位移动画的旧路径（逐帧 `set_position` 无法与尺寸合成一次写）。
4. 同位置但尺寸变化时也走原子写，避免只比较位置而漏掉 resize。
5. `App.tsx` 增加 `directExpandRef`：从收起态直接展开（右键/气泡打开聊天页）时显式传
   `animatePosition=false`，避免从缩边/唤醒/闲逛过渡帧动画到终点（曾见一次 250ms 从
   `2304,1267` 漂到 `1836,864`，即“先缩回再弹开”）。只改动画标志，不改右键打开聊天页行为。
6. 任务栏避让改为按「目标展开尺寸」夹取（`clamp_island_rect_to_taskbar`），不再读
   `window.inner_size()` 的旧收起尺寸；若高度真的放不下，在同一次原子写里一并缩小。

未改 `App.css`、未改 T-15 插件页面。

## 验收证据

修复后实测（同一窗口、右边缘翻左面板）：

| 阶段 | t | left,top,right,bottom |
|---|---:|---|
| R0 | 1ms | 2304,1254,2455,1384 |
| R1 | 12ms | 1836,864,2455,1384 |
| 关闭 | 0ms | 2304,1254,2455,1384 |
| R2（稳定 500ms 后） | — | 2304,1254,2455,1384 |

- 展开/收起全程只有 R0、R1 两个窗口 rect，无中间尺寸帧；狗槽右/下边始终为
  2455/1384，与 R0 偏差 0px。
- 连续 10 次右键开合，每次 R2 均为 `2304,1254,2455,1384`，与 R0 四边偏差 0px；
  另一侧（面板向右）10 次同样 R2 精确回 `1204,1254,1355,1384`。最终源码重建版
  复测 10/10 次同样精确回 R0，无累积漂移。
- 5 次开合后窗口恢复 151×130 狗槽尺寸，无半透明矩形/旧面板像素/空白块；打开未裁切，
  GIF 正常（截图见下）。
- 展开/收起截图：`docs/evidence/rightclick-2026-12-06/`，rect 明细
  `geometry.csv`；最终源码（含 `directExpandRef`）重建后的截图另存
  `final-R1.png`（展开）、`final-R0-context.png`（关闭后收起）。

![R0 收起态](evidence/rightclick-2026-12-06/R0-collapsed-right-edge.png)

![R1 展开态，面板翻左](evidence/rightclick-2026-12-06/R1-expanded-panel-left.png)

![R2 关闭后回原槽](evidence/rightclick-2026-12-06/R2-restored-right-edge.png)

![最终版 R1](evidence/rightclick-2026-12-06/final-R1.png)

## 测试

- 新增 `tests/island-rightclick-atomic-geometry.test.mjs`（4 条）与夹具
  `tests/fixtures/rightclick-atomic-geometry.json`：
  - 静态闸口：锚点算完前不得 `set_size`；非动画路径必须
    `set_window_rect_atomic`；原子写必须带 `SWP_NOCOPYBITS`。
  - 右键直接展开必须置 `directExpandRef` 并以 `animatePosition=false` 同步，
    防止从缩边/唤醒过渡帧动画到终点。
  - 逐帧几何：fixed 开/关只能出现 R0/R1 两帧，狗锚点偏差 ≤2px，R2 四边 ≤2px。
  - 夹具保留 baseline 的 6ms 中间帧，并断言它会触发“狗锚点漂移”，证明回归用例能抓到原 bug。
- `pnpm exec tsc --noEmit`：0。
- Node 26 全量：406/406 通过（基线 402 + 新增 4）。
- `pnpm tauri build --debug --no-bundle`：成功，产物
  `F:\temp\bug-rightclick-target\debug\maltese-assistant.exe`。
- `pnpm tauri build --no-bundle`（release）：成功，产物
  `F:\temp\bug-rightclick-release-target\release\maltese-assistant.exe`；隔离数据目录启动正常，
  右键开合 R0/R1/R2 与 debug 版一致（R1 77ms 一次到位，R2 精确回 R0）。
  构建期间 `E:\temp` 磁盘满，改用 `F:\temp` 构建，记入已知 P2。
- `cargo check --target x86_64-pc-windows-msvc`：exit 0，仅既有 warning。

## 已知 P2

1. 只在 2560×1440@100%、单屏实测；125%/150% DPI、混合 DPI 多屏未逐项点验。
2. 既有 320ms `maltese-page-opening` 遮罩仍会在右键展开瞬间先隐藏小狗、等面板首帧后
   显示。本修复未动它：实测移除遮罩会让 WebView 旧画面在左上角露出一只重影狗，
   属于页面首帧渲染问题，需要独立做“旧帧快照/独立宠物窗”方案；当前遮罩是既有
   防残影策略，且不再叠加几何跳动。
3. 冷启动第一次打开聊天页，面板淡入约 150ms，属于既有页面挂载/淡入，不是窗口复位。
4. 环境无 ffmpeg，未产出 5 秒录屏；以 1ms 轮询的 R0/R1/R2 时间戳、窗口 rect 和截图
   作为等价几何证据。
5. 构建时 `E:\temp` 被并行任务写满（0 字节可用），最终 debug/release 改用 `F:\temp`；
   代码与产物不受影响，但发布机/CI 需保留至少数 GB 余量，避免 pnpm copyfile 失败。
